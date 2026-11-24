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
} from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as ImageManipulator from 'expo-image-manipulator';
import { useRouter } from 'expo-router';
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

/**
 * 拍照入库 —— 整个应用最关键的页面。
 *
 * 设计要点：
 * 1. 快门后不跳页。相机保持活着，识别结果以底部抽屉滑上来。
 *    这样可以连续拍一个房间的多个抽屉，不用反复进出。
 * 2. 抽屉里是「可编辑的预填表单」，AI 只是填好初稿，人确认过才算数。
 * 3. 永远有「跳过 AI」和「手动添加一件」两个出口。
 */
export default function ScanScreen() {
  const dark = useColorScheme() === 'dark';
  const p = palette(dark);
  const router = useRouter();
  const [permission, requestPermission] = useCameraPermissions();
  const cameraRef = useRef<CameraView>(null);

  const { aiEnabled } = useAuth();
  const { flat, refresh: refreshPlaces, tree } = usePlaces();
  const {
    drafts,
    placeId,
    recognizing,
    aiUnavailableReason,
    setPlace,
    startRecognition,
    renameDraft,
    recategorizeDraft,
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

  const slide = useRef(new Animated.Value(SCREEN_H)).current;

  // 进入时刷新位置列表
  useEffect(() => {
    refreshPlaces();
  }, []);

  /**
   * 默认位置：优先用「上次入库用过的位置」。
   *
   * 拍照入库是高频操作，而且通常是「打开一个抽屉 → 连拍几件 → 关上 → 下一个」。
   * 每次都让用户重新选位置是最大的摩擦点。
   * 之前这里取的是「第一个 container/furniture」，跟用户上次用什么毫无关系，
   * 会导致东西被默默放进错误的盒子里——这是很严重的数据错误来源。
   */
  useEffect(() => {
    if (placeId || flat.length === 0) return;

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
  }, [flat, placeId]);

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
    if (!cameraRef.current) return;
    setErr(null);
    await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    setFlash(true);
    setTimeout(() => setFlash(false), 120);

    try {
      const shot = await cameraRef.current.takePictureAsync({ quality: 0.85 });
      if (!shot) return;

      // 本地压到 1600px，体积降到几百 KB：上传快、省钱、不占 NAS 磁盘
      const manipulated = await ImageManipulator.manipulateAsync(
        shot.uri,
        [{ resize: { width: 1600 } }],
        { compress: 0.8, format: ImageManipulator.SaveFormat.WEBP },
      );

      const file = {
        uri: manipulated.uri,
        name: `scan-${Date.now()}.webp`,
        type: 'image/webp',
      };

      openSheet();
      await startRecognition(file, aiEnabled);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '拍照失败');
      closeSheet();
    }
  }

  async function doSubmit() {
    setErr(null);
    setBusy(true);
    try {
      const created = await submit();
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      closeSheet();

      if (created.length === 0) {
        // 断网：已经排进本地队列，回首页让用户看到「待同步」提示
        router.push('/home');
        return;
      }

      if (created.length === 1) {
        router.push(`/item/${created[0]!.id}`);
      } else {
        router.push({ pathname: '/search', params: { q: '' } });
      }
    } catch (e) {
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      setErr(e instanceof Error ? e.message : '入库失败');
    } finally {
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
          拍照入库是这个应用的核心。没有相机权限就没法用。
        </Text>
        <PrimaryButton label="去授权" onPress={requestPermission} dark={dark} style={{ marginTop: 24, paddingHorizontal: 40 }} />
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
                  {recognizing ? '正在认…' : drafts.length > 0 ? `识别到 ${drafts.length} 件` : '放进什么？'}
                </Text>
                <Pressable onPress={cancelAll} hitSlop={12}>
                  <Text style={{ fontSize: 17, color: p.textMuted }}>✕</Text>
                </Pressable>
              </View>

              <ScrollView
                style={{ maxHeight: SCREEN_H * 0.46 }}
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

                {/* 可编辑的预填行 */}
                {drafts.map((d, i) => (
                  <DraftItemRow
                    key={`${i}-${d.source}`}
                    draft={d}
                    index={i}
                    dark={dark}
                    onChangeName={renameDraft}
                    onChangeCategory={recategorizeDraft}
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

                {/* 两个出口永远都在 */}
                <View style={{ flexDirection: 'row', gap: 8, marginTop: 4 }}>
                  <Pressable
                    onPress={addManualDraft}
                    style={({ pressed }) => [
                      styles.addBtn,
                      { borderColor: p.border, opacity: pressed ? 0.6 : 1 },
                    ]}
                  >
                    <Text style={{ fontSize: 13, color: p.textMuted }}>+ 手动添加一件</Text>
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

              {/* 位置 + 提交 */}
              <View style={{ paddingHorizontal: 20, paddingTop: 12, gap: 10 }}>
                <Pressable
                  onPress={() => setPlacePickerOpen(true)}
                  style={({ pressed }) => [
                    styles.placeRow,
                    { backgroundColor: dark ? '#2A251D' : '#F5F1EB', opacity: pressed ? 0.7 : 1 },
                  ]}
                >
                  <Text style={{ fontSize: 12, color: p.textMuted, marginRight: 8 }}>放进</Text>
                  <Text style={{ fontSize: 14, color: p.text, fontWeight: '500', flex: 1 }} numberOfLines={1}>
                    {currentPlace ? currentPlace.path : '选择位置'}
                  </Text>
                  <Text style={{ fontSize: 11, color: p.textMuted }}>▾</Text>
                </Pressable>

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
