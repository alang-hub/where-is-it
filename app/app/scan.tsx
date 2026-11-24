import React, { useRef, useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  Pressable,
  StyleSheet,
  ScrollView,
  useColorScheme,
  ActivityIndicator,
  Modal,
  Animated,
  Dimensions,
  Platform,
  Image,
  Alert,
} from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as ImageManipulator from 'expo-image-manipulator';
import * as ImagePicker from 'expo-image-picker';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { theme, palette } from './src/theme';
import { PrimaryButton, GhostButton } from './src/components/ui';
import { DraftItemRow } from './src/components/DraftItemRow';
import { useDraft, useAuth, usePlaces } from './src/store';
import AsyncStorage from '@react-native-async-storage/async-storage';

const { height: SCREEN_H } = Dimensions.get('window');

/** 上次入库用的位置，跨会话记住 */
const LAST_PLACE_KEY = 'scan.last_place_id';

/** 本地压到 1600px：上传快、省钱、不占 NAS 磁盘 */
async function shrink(uri: string): Promise<{ uri: string; name: string; type: string }> {
  const manipulated = await ImageManipulator.manipulateAsync(
    uri,
    [{ resize: { width: 1600 } }],
    { compress: 0.8, format: ImageManipulator.SaveFormat.WEBP },
  );
  return {
    uri: manipulated.uri,
    name: `scan-${Date.now()}.webp`,
    type: 'image/webp',
  };
}

/**
 * 拍照入库 —— 整个应用最关键的页面。
 *
 * 设计要点：
 * 1. 快门后不跳页。相机保持活着，结果以底部抽屉滑上来。
 *    这样可以连续拍一个房间的多个抽屉，不用反复进出。
 * 2. 抽屉里每条记录 = 照片 + 名称 + 详细说明 + 位置。
 *    AI 只填「名称和分类」；「长什么样、放哪一格」永远由人来写——
 *    这件事模型根本看不见，猜出来的比空着更误导。
 * 3. 永远有「跳过 AI」「手动添加」「从相册选」三个出口。
 */
export default function ScanScreen() {
  const dark = useColorScheme() === 'dark';
  const p = palette(dark);
  const router = useRouter();
  const { place_id: placeParam } = useLocalSearchParams<{ place_id?: string }>();
  /**
   * 从某个位置页点「拍照」进来时，必须落在这个位置。
   *
   * 之前位置页只 push('/scan')，扫码页按「上次用的位置」兜底，
   * 于是从「第三层抽屉」进去拍的东西，可能被默默存进昨天的卧室——
   * 这是最不能接受的数据错误。现在路由参数优先；只有参数缺失/失效时
   * 才退回上次位置。用一个 ref 保证只应用一次，用户进来后手动改位置
   * 不会被这个参数再拽回去。
   */
  const requestedPlaceId = typeof placeParam === 'string' && placeParam ? placeParam : null;
  const placeParamApplied = useRef(false);
  const [permission, requestPermission] = useCameraPermissions();
  const cameraRef = useRef<CameraView>(null);

  const { aiEnabled } = useAuth();
  const { flat, refresh: refreshPlaces, tree } = usePlaces();
  const {
    drafts,
    placeId,
    photo,
    recognizing,
    aiUnavailableReason,
    setPlace,
    startRecognition,
    renameDraft,
    recategorizeDraft,
    annotateDraft,
    removeDraft,
    addManualDraft,
    skipAi,
    reset,
    submit,
  } = useDraft();

  const [sheetOpen, setSheetOpen] = useState(false);
  const [placePickerOpen, setPlacePickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [flash, setFlash] = useState(false);
  /** 快门/相册的同步锁：setBusy 是异步 state，连点两下会在同一渲染批次里都放行 */
  const captureLock = useRef(false);
  /** 提交锁：同上，入库按钮连点会让同一批草稿提交两次 */
  const submitLock = useRef(false);

  const slide = useRef(new Animated.Value(SCREEN_H)).current;

  // 进入时刷新位置列表
  useEffect(() => {
    refreshPlaces();
  }, []);

  // 同一个扫码页被再次 push 到另一个位置时，允许新的 place_id 再生效一次。
  useEffect(() => {
    placeParamApplied.current = false;
  }, [requestedPlaceId]);

  /**
   * 默认位置：优先用「上次入库用过的位置」。
   *
   * 拍照入库是高频操作，而且通常是「打开一个抽屉 → 连拍几件 → 关上 → 下一个」。
   * 每次都让用户重新选位置是最大的摩擦点。
   * 之前这里取的是「第一个 container/furniture」，跟用户上次用什么毫无关系，
   * 会导致东西被默默放进错误的盒子里——这是很严重的数据错误来源。
   */
  useEffect(() => {
    if (flat.length === 0) return;

    // 路由参数只应用一次；失效/被删的位置不阻塞后面的「上次位置」兜底。
    if (requestedPlaceId && !placeParamApplied.current) {
      placeParamApplied.current = true;
      if (flat.some((f) => f.id === requestedPlaceId)) {
        setPlace(requestedPlaceId);
        return;
      }
    }

    // 草稿 store 里的 placeId 可能是上次会话留下的，那个位置可能已经被删了。
    // 之前只判断 `if (placeId) return`，会一直卡在一个不存在的位置：
    // 页面显示「选位置」，入库却请求到一个 404 的 place_id。
    if (placeId && flat.some((f) => f.id === placeId)) return;

    let cancelled = false;
    (async () => {
      const saved = await AsyncStorage.getItem(LAST_PLACE_KEY);
      if (cancelled) return;

      // 上次的位置可能已被删除，要确认还在列表里
      if (saved && flat.some((f) => f.id === saved)) {
        setPlace(saved);
        return;
      }
      // 没有记录就选第一个非根位置（根是「家」，通常不会直接往里放）
      const fallback = flat.find((f) => f.parent_id) ?? flat[0];
      if (fallback) setPlace(fallback.id);
    })();

    return () => {
      cancelled = true;
    };
  }, [flat, placeId, requestedPlaceId, setPlace]);

  // 用户选了位置就记住，下次直接用
  useEffect(() => {
    if (placeId) AsyncStorage.setItem(LAST_PLACE_KEY, placeId).catch(() => {});
  }, [placeId]);

  const openSheet = useCallback(() => {
    setSheetOpen(true);
    Animated.timing(slide, {
      toValue: 0,
      duration: theme.motion.drawer,
      useNativeDriver: true,
    }).start();
  }, [slide]);

  const closeSheet = useCallback(() => {
    Animated.timing(slide, {
      toValue: SCREEN_H,
      duration: theme.motion.drawer,
      useNativeDriver: true,
    }).start(() => setSheetOpen(false));
  }, [slide]);

  async function takePicture() {
    if (captureLock.current || !cameraRef.current) return;
    captureLock.current = true;
    setErr(null);
    try {
      await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      setFlash(true);
      setTimeout(() => setFlash(false), 120);

      const shot = await cameraRef.current.takePictureAsync({ quality: 0.85 });
      if (!shot) return;

      const file = await shrink(shot.uri);

      openSheet();
      // 不 await 识别：用户可以马上开始手填，也可以继续拍下一格。
      // stop 由 recognizeGen 保证旧结果不会盖掉新照片。
      void startRecognition(file, aiEnabled);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '拍照失败');
      closeSheet();
    } finally {
      captureLock.current = false;
    }
  }

  /**
   * 从相册选
   *
   * 存在的理由：东西已经收好了才想起来要记，这时候再摆回去拍一张很别扭。
   * 相册里往往正好有当初拍的照片。
   */
  async function pickFromLibrary() {
    if (captureLock.current) return;
    captureLock.current = true;
    setErr(null);
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        setErr('没有相册权限，去系统设置里打开一下');
        return;
      }

      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        quality: 0.9,
        allowsMultipleSelection: false,
      });
      if (result.canceled || !result.assets[0]) return;

      const file = await shrink(result.assets[0].uri);
      openSheet();
      void startRecognition(file, aiEnabled);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '选照片失败');
    } finally {
      captureLock.current = false;
    }
  }

  async function doSubmit() {
    if (submitLock.current) return;
    // 草稿里的位置可能在上次会话之后被家人删了。入库前按当前位置树再验一次，
    // 否则会一直拿着一个 404 的 place_id 提交，用户只看到一句「入库失败」。
    if (!placeId || !flat.some((f) => f.id === placeId)) {
      Alert.alert('位置已失效', '这个位置可能被删掉了，请重新选一个再入库。');
      setPlacePickerOpen(true);
      return;
    }

    submitLock.current = true;
    setErr(null);
    setBusy(true);
    try {
      const created = await submit();
      closeSheet();

      if (created.length === 0) {
        /*
          离线入队：文字进了本地队列，但照片没存下来。

          这里必须弹窗明说，不能只给个成功震动就跳走——
          用户会以为照片也一起存好了，等联网同步完才发现只剩文字，
          那时候早就不记得拍的是什么了。
        */
        // 从 store 直接读最新值：submit 内部刚 set，本次渲染的闭包还是旧的 null
        const warning = useDraft.getState().lastSubmitWarning;
        if (warning) {
          await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
          Alert.alert('先记下了，但照片没存', warning, [{ text: '知道了' }]);
        } else {
          await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        }
        // 关掉扫码页，回到进来时的首页/位置页；push 一个 /home 会在栈里
        // 叠出第二个首页，用户再按返回又回到已经清空的相机页。
        router.back();
        return;
      }

      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);

      if (created.length === 1) {
        router.push(`/item/${created[0]!.id}`);
      } else {
        // 一批多件：回到进来的首页/位置页，那里会立刻显示刚入库的东西。
        router.back();
      }
    } catch (e) {
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      setErr(e instanceof Error ? e.message : '入库失败');
    } finally {
      submitLock.current = false;
      setBusy(false);
    }
  }

  function cancelAll() {
    reset();
    closeSheet();
  }

  const currentPlace = flat.find((f) => f.id === placeId);
  const validCount = drafts.filter((d) => d.name.trim()).length;

  /* ── 权限未授予 ── */
  if (!permission) {
    return (
      <View style={{ flex: 1, backgroundColor: '#000', alignItems: 'center', justifyContent: 'center' }}>
        <ActivityIndicator color="#FFF" />
      </View>
    );
  }

  if (!permission.granted) {
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: p.bg, alignItems: 'center', justifyContent: 'center', padding: 30 }}>
        <Text style={{ fontSize: 40, marginBottom: 16 }}>📷</Text>
        <Text style={{ fontSize: 17, fontWeight: '600', color: p.text, textAlign: 'center' }}>
          需要相机权限
        </Text>
        <Text style={{ fontSize: 14, color: p.textMuted, textAlign: 'center', marginTop: 8, lineHeight: 21 }}>
          没有相机权限也能用：先改用打字录入，或者去授权后再拍照。
        </Text>
        <PrimaryButton label="去授权" onPress={requestPermission} dark={dark} style={{ marginTop: 24, paddingHorizontal: 40 }} />
        <GhostButton
          label="改用打字录入"
          onPress={() =>
            router.replace(
              placeId && currentPlace
                ? { pathname: '/add-text', params: { place_id: placeId } }
                : '/add-text',
            )
          }
          dark={dark}
          style={{ marginTop: 12 }}
        />
        <GhostButton label="返回" onPress={() => router.back()} dark={dark} style={{ marginTop: 12 }} />
      </SafeAreaView>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: '#000' }}>
      <CameraView ref={cameraRef} style={StyleSheet.absoluteFill} facing="back" />

      {/* 快门白闪反馈 */}
      {flash ? <View style={[StyleSheet.absoluteFill, { backgroundColor: '#FFF', opacity: 0.7 }]} /> : null}

      <SafeAreaView style={{ flex: 1 }} edges={['top', 'bottom']}>
        {/* 顶栏 */}
        <View style={styles.topBar}>
          <Pressable
            onPress={() => router.back()}
            hitSlop={14}
            style={({ pressed }) => [styles.roundBtn, { opacity: pressed ? 0.6 : 1 }]}
          >
            <Text style={{ color: '#FFF', fontSize: 17 }}>✕</Text>
          </Pressable>

          <View style={{ flex: 1 }} />

          {/* 当前目标位置：随时可见，避免放错地方 */}
          <Pressable
            onPress={() => setPlacePickerOpen(true)}
            style={({ pressed }) => [
              styles.placePill,
              { opacity: pressed ? 0.7 : 1 },
            ]}
          >
            <Text style={{ color: '#FFF', fontSize: 12, fontWeight: '500' }} numberOfLines={1}>
              {currentPlace ? currentPlace.path : '选位置'}
            </Text>
            <Text style={{ color: 'rgba(255,255,255,0.7)', fontSize: 9, marginLeft: 5 }}>▾</Text>
          </Pressable>
        </View>

        {err ? (
          <View style={{ marginHorizontal: 20, marginTop: 8, backgroundColor: 'rgba(220,38,38,0.92)', padding: 12, borderRadius: 10 }}>
            <Text style={{ color: '#FFF', fontSize: 13 }}>{err}</Text>
          </View>
        ) : null}

        {/* 底部快门区：拇指正下方 */}
        <View style={{ flex: 1 }} />
        <View style={styles.shutterArea}>
          {!aiEnabled ? (
            <Text style={{ color: 'rgba(255,255,255,0.6)', fontSize: 12, marginBottom: 12 }}>
              已关闭 AI 识别，拍照后手动填写
            </Text>
          ) : null}
          <Pressable
            onPress={takePicture}
            style={({ pressed }) => [
              styles.shutter,
              { transform: [{ scale: pressed ? 0.93 : 1 }] },
            ]}
            accessibilityRole="button"
            accessibilityLabel="拍照"
          >
            <View style={styles.shutterInner} />
          </Pressable>

          {/*
            相册入口放在快门左边，和快门同一水平线。
            不塞进角落的小图标：东西已经收好了才想记录时，
            这条路径和拍照一样常用。
          */}
          <Pressable
            onPress={pickFromLibrary}
            style={({ pressed }) => [styles.libBtn, { opacity: pressed ? 0.6 : 1 }]}
            accessibilityRole="button"
            accessibilityLabel="从相册选照片"
          >
            <Text style={{ fontSize: 20 }}>🖼️</Text>
          </Pressable>

          <Text style={{ color: 'rgba(255,255,255,0.55)', fontSize: 11, marginTop: 14 }}>
            对着抽屉或柜子拍一张
          </Text>
        </View>
      </SafeAreaView>

      {/* ── 结果抽屉 ── */}
      {sheetOpen ? (
        <Modal transparent visible animationType="none" onRequestClose={cancelAll}>
          <View style={{ flex: 1 }}>
            {/* 半透明遮罩，点击关闭 */}
            <Pressable style={{ flex: 1 }} onPress={cancelAll} />

            <Animated.View
              style={{
                transform: [{ translateY: slide }],
                backgroundColor: p.card,
                borderTopLeftRadius: theme.radius.xl,
                borderTopRightRadius: theme.radius.xl,
                maxHeight: SCREEN_H * 0.82,
                paddingBottom: Platform.OS === 'ios' ? 30 : 16,
              }}
            >
              {/* 拖拽把手 */}
              <View style={{ alignItems: 'center', paddingTop: 10, paddingBottom: 4 }}>
                <View style={{ width: 36, height: 4, borderRadius: 2, backgroundColor: p.border }} />
              </View>

              {/* 抽屉标题 */}
              <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 20, paddingVertical: 10 }}>
                <Text style={{ fontSize: 17, fontWeight: '600', color: p.text, flex: 1 }}>
                  {recognizing
                    ? '正在认…'
                    : drafts.length > 0
                      ? `这一格记 ${drafts.length} 件`
                      : '这一格里有什么？'}
                </Text>
                <Pressable onPress={cancelAll} hitSlop={12}>
                  <Text style={{ fontSize: 17, color: p.textMuted }}>✕</Text>
                </Pressable>
              </View>

              {/*
                照片 + 位置并排放在最上面。
                这两个是「这条记录讲的是哪里」的锚点，必须先确认；
                顺序换成「先填东西再选位置」的话，人容易一边填一边忘了自己拍的是哪个格子。
              */}
              <View style={styles.anchorRow}>
                {photo ? (
                  <Image source={{ uri: photo.uri }} style={styles.anchorPhoto} resizeMode="cover" />
                ) : (
                  <View
                    style={[
                      styles.anchorPhoto,
                      { backgroundColor: p.border, alignItems: 'center', justifyContent: 'center' },
                    ]}
                  >
                    <Text style={{ fontSize: 18, opacity: 0.3 }}>📷</Text>
                  </View>
                )}

                <Pressable
                  onPress={() => setPlacePickerOpen(true)}
                  style={({ pressed }) => [
                    styles.anchorPlace,
                    { backgroundColor: dark ? '#2A251D' : '#F5F1EB', opacity: pressed ? 0.7 : 1 },
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel="选择存放位置"
                >
                  <Text style={{ fontSize: 11, color: p.textMuted, fontWeight: '600', letterSpacing: 0.5 }}>
                    放在哪
                  </Text>
                  <Text
                    style={{
                      fontSize: 14,
                      color: currentPlace ? p.text : p.danger,
                      fontWeight: '600',
                      marginTop: 4,
                    }}
                    numberOfLines={2}
                  >
                    {currentPlace ? currentPlace.path : '点这里选位置'}
                  </Text>
                  <Text style={{ fontSize: 11, color: p.primary, marginTop: 6 }}>换一个 ›</Text>
                </Pressable>
              </View>

              <ScrollView
                style={{ maxHeight: SCREEN_H * 0.42 }}
                contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: 8, gap: 8 }}
                keyboardShouldPersistTaps="handled"
              >
                {/* AI 状态提示 */}
                {recognizing ? (
                  <View style={[styles.aiHint, { backgroundColor: p.primarySoft }]}>
                    <ActivityIndicator size="small" color={p.primary} />
                    <Text style={{ fontSize: 12, color: p.primary, marginLeft: 8, flex: 1 }}>
                      AI 在识别，可以直接在下面手动填，不冲突
                    </Text>
                    <Pressable onPress={skipAi} hitSlop={8}>
                      <Text style={{ fontSize: 12, color: p.primary, fontWeight: '600' }}>不等了</Text>
                    </Pressable>
                  </View>
                ) : aiUnavailableReason ? (
                  <View style={[styles.aiHint, { backgroundColor: dark ? '#2A251D' : '#F5F1EB' }]}>
                    <Text style={{ fontSize: 12, color: p.textMuted, flex: 1 }}>
                      {aiUnavailableReason}
                    </Text>
                  </View>
                ) : null}

                {/* 可编辑的预填行：名称 + 分类 + 详细说明 */}
                {drafts.map((d, i) => (
                  <DraftItemRow
                    key={`${i}-${d.source}`}
                    draft={d}
                    index={i}
                    photoUri={photo?.uri ?? null}
                    dark={dark}
                    onChangeName={renameDraft}
                    onChangeCategory={recategorizeDraft}
                    onChangeNote={annotateDraft}
                    onRemove={removeDraft}
                  />
                ))}

                {drafts.length === 0 && !recognizing ? (
                  <View style={{ paddingVertical: 26, alignItems: 'center' }}>
                    <Text style={{ fontSize: 13, color: p.textMuted, textAlign: 'center', lineHeight: 20 }}>
                      还没有条目。{'\n'}点下面的「手动添加」开始填。
                    </Text>
                  </View>
                ) : null}

                {/* 三个出口永远都在 */}
                <View style={{ flexDirection: 'row', gap: 8, marginTop: 4 }}>
                  <Pressable
                    onPress={addManualDraft}
                    style={({ pressed }) => [
                      styles.addBtn,
                      { borderColor: p.border, opacity: pressed ? 0.6 : 1 },
                    ]}
                  >
                    <Text style={{ fontSize: 13, color: p.textMuted }}>+ 再加一件</Text>
                  </Pressable>

                  {recognizing ? (
                    <Pressable
                      onPress={skipAi}
                      style={({ pressed }) => [
                        styles.addBtn,
                        { borderColor: p.border, opacity: pressed ? 0.6 : 1 },
                      ]}
                    >
                      <Text style={{ fontSize: 13, color: p.textMuted }}>⏭ 跳过 AI</Text>
                    </Pressable>
                  ) : null}
                </View>
              </ScrollView>

              {/*
                提交条
                位置已经在上面「照片 + 放在哪」那块选过了，这里不再重复一遍，
                只留一句实时摘要，让用户在按下之前确认「记几件、记到哪里」。
              */}
              <View style={{ paddingHorizontal: 20, paddingTop: 12, gap: 10 }}>
                <Text style={{ fontSize: 12, color: p.textMuted }}>
                  {validCount > 0 && currentPlace
                    ? `把 ${validCount} 件记到「${currentPlace.path}」`
                    : validCount === 0
                      ? '还没填东西的名字'
                      : '还没选位置'}
                </Text>

                <PrimaryButton
                  label={validCount > 0 ? `入库 ${validCount} 件` : '入库'}
                  onPress={doSubmit}
                  disabled={validCount === 0 || !placeId}
                  loading={busy}
                  dark={dark}
                />
              </View>
            </Animated.View>
          </View>
        </Modal>
      ) : null}

      {/* ── 位置选择器 ── */}
      <Modal visible={placePickerOpen} transparent animationType="slide" onRequestClose={() => setPlacePickerOpen(false)}>
        <Pressable style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'flex-end' }} onPress={() => setPlacePickerOpen(false)}>
          <Pressable
            style={{
              backgroundColor: p.card,
              borderTopLeftRadius: theme.radius.xl,
              borderTopRightRadius: theme.radius.xl,
              maxHeight: SCREEN_H * 0.7,
              paddingBottom: Platform.OS === 'ios' ? 34 : 20,
            }}
            onPress={(e) => e.stopPropagation()}
          >
            <View style={{ padding: 20, paddingBottom: 10 }}>
              <Text style={{ fontSize: 17, fontWeight: '600', color: p.text }}>放在哪里</Text>
            </View>
            <ScrollView contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: 10 }}>
              {flat.map((f) => {
                const active = f.id === placeId;
                const depth = f.path.split(' › ').length;
                return (
                  <Pressable
                    key={f.id}
                    onPress={() => {
                      setPlace(f.id);
                      setPlacePickerOpen(false);
                    }}
                    style={({ pressed }) => ({
                      paddingVertical: 13,
                      paddingLeft: (depth - 1) * 14,
                      flexDirection: 'row',
                      alignItems: 'center',
                      opacity: pressed ? 0.6 : 1,
                      borderBottomWidth: StyleSheet.hairlineWidth,
                      borderBottomColor: p.border,
                    })}
                  >
                    <Text style={{ fontSize: 14, color: active ? p.primary : p.text, fontWeight: active ? '600' : '400', flex: 1 }}>
                      {f.name}
                    </Text>
                    {active ? <Text style={{ color: p.primary, fontSize: 14 }}>✓</Text> : null}
                  </Pressable>
                );
              })}
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingTop: 6,
    gap: 10,
  },
  roundBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: 'rgba(0,0,0,0.45)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  placePill: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 32,
    paddingHorizontal: 12,
    borderRadius: theme.radius.full,
    backgroundColor: 'rgba(0,0,0,0.45)',
    maxWidth: '62%',
  },
  shutterArea: {
    alignItems: 'center',
    paddingBottom: 30,
  },
  libBtn: {
    position: 'absolute',
    right: 34,
    bottom: 42,
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: 'rgba(0,0,0,0.45)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  anchorRow: {
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: 20,
    paddingBottom: 10,
  },
  anchorPhoto: {
    width: 74,
    height: 74,
    borderRadius: theme.radius.md,
  },
  anchorPlace: {
    flex: 1,
    borderRadius: theme.radius.md,
    paddingHorizontal: 13,
    paddingVertical: 10,
    justifyContent: 'center',
  },
  shutter: {
    width: 74,
    height: 74,
    borderRadius: 37,
    borderWidth: 3,
    borderColor: 'rgba(255,255,255,0.92)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  shutterInner: {
    width: 58,
    height: 58,
    borderRadius: 29,
    backgroundColor: '#FFF',
  },
  aiHint: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 10,
    borderRadius: theme.radius.sm,
  },
  addBtn: {
    flex: 1,
    height: 42,
    borderRadius: theme.radius.sm,
    borderWidth: 1,
    borderStyle: 'dashed',
    alignItems: 'center',
    justifyContent: 'center',
  },
  placeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 44,
    paddingHorizontal: 13,
    borderRadius: theme.radius.md,
  },
});
