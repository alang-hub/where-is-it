import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  Pressable,
  StyleSheet,
  TextInput,
  useColorScheme,
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  Image,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import * as ImagePicker from 'expo-image-picker';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { theme, palette, CATEGORIES } from './src/theme';
import { PrimaryButton, GhostButton, Divider, SectionTitle } from './src/components/ui';
import { api } from './src/api';
import { usePlaces, useAuth } from './src/store';
import { preparePhoto } from './src/photo';
import { useSpeech, splitSpokenItems, guessCategory } from './src/speech';

/**
 * 文字优先录入，可选拍照留底
 *
 * 用户要的顺序是：先写清楚「什么东西、放在哪里」，再拍一张现场照片。
 * 所以这个页面不经过 AI 相机，先把名称和位置写下来，最后一步才打开系统相机。
 *
 * 同时它仍然是不需要相机权限的纯文字入口：
 *  - 东西已经在手上，只想记一句「备用钥匙在玄关鞋柜」
 *  - 相机坏了、没权限、或者不想给权限
 *  - 批量录清单时一行行打字比拍几十张照片快
 */

const LAST_PLACE_KEY = 'scan.last_place_id';

interface Row {
  key: string;
  name: string;
  category: string;
  note: string;
}

function newRow(): Row {
  return {
    key: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: '',
    category: '其他',
    note: '',
  };
}

export default function AddTextScreen() {
  const dark = useColorScheme() === 'dark';
  const p = palette(dark);
  const router = useRouter();
  const params = useLocalSearchParams<{ place_id?: string }>();
  const { flat, refresh: refreshPlaces } = usePlaces();
  const { aiEnabled } = useAuth();

  const [rows, setRows] = useState<Row[]>([newRow()]);
  const [placeId, setPlaceId] = useState<string | null>(params.place_id ?? null);
  const [placePickerOpen, setPlacePickerOpen] = useState(false);
  const [catPickerFor, setCatPickerFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [photo, setPhoto] = useState<{ uri: string; name: string; type: string } | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  /** 提交锁：setBusy 是异步 state，连点两下会在同一渲染批次里都放行 */
  const submitLock = useRef(false);

  useEffect(() => {
    refreshPlaces().finally(() => setLoaded(true));
  }, []);

  // 默认位置：优先用传进来的，其次上次用的，最后第一个非根位置
  useEffect(() => {
    if (!loaded || flat.length === 0) return;
    // 传进来的 place_id 可能已经被删了（从旧深链/旧页面进来），
    // 不能因为 placeId 非空就永远跳过兜底，否则提交会一直打向一个不存在的位置。
    if (placeId && flat.some((f) => f.id === placeId)) return;

    let alive = true;
    (async () => {
      const saved = await AsyncStorage.getItem(LAST_PLACE_KEY);
      if (!alive) return;
      if (saved && flat.some((f) => f.id === saved)) {
        setPlaceId(saved);
        return;
      }
      const fallback = flat.find((f) => f.parent_id) ?? flat[0];
      if (fallback) setPlaceId(fallback.id);
    })();
    return () => {
      alive = false;
    };
  }, [flat, loaded, placeId]);

  useEffect(() => {
    if (placeId) AsyncStorage.setItem(LAST_PLACE_KEY, placeId).catch(() => {});
  }, [placeId]);

  const update = useCallback((key: string, patch: Partial<Row>) => {
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  }, []);

  /**
   * 语音识别
   *
   * 每识别出一句完整的话，就把它拆成物品并逐行填入。
   * 拆分的启发式很保守——宁可多一行让用户删，也不要漏掉东西。
   */
  const speech = useSpeech({
    lang: 'zh-CN',
    onResult: (text) => {
      const parts = splitSpokenItems(text);
      if (parts.length === 0) return;

      setRows((rs) => {
        // 先清掉全空的占位行，避免留下空行
        const kept = rs.filter((r) => r.name.trim() || r.note.trim());
        const added: Row[] = parts.map((p) => ({
          key: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          name: p,
          category: guessCategory(p),
          note: '',
        }));
        const merged = [...kept, ...added];
        return merged.length > 0 ? merged : [newRow()];
      });

      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    },
  });

  const validRows = rows.filter((r) => r.name.trim());
  const currentPlace = flat.find((f) => f.id === placeId);

  /**
   * 打字之后再拍照留底。
   *
   * 这里用系统相机而不是自建扫码页：用户已经知道自己要记什么，
   * 只需要一张现场照片，不需要 AI 识别和连续拍一柜子东西。
   */
  async function takePhoto() {
    if (photoBusy) return;
    setPhotoBusy(true);
    try {
      const perm = await ImagePicker.requestCameraPermissionsAsync();
      if (!perm.granted) {
        Alert.alert('没有相机权限', '去系统设置里允许「东西放哪了」使用相机，或者先不拍照直接入库。');
        return;
      }
      const result = await ImagePicker.launchCameraAsync({
        mediaTypes: ['images'],
        quality: 0.9,
        allowsEditing: false,
      });
      if (result.canceled || !result.assets[0]) return;
      const file = await preparePhoto(result.assets[0].uri, 'record');
      setPhoto(file);
      await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } catch (e) {
      Alert.alert('拍照失败', e instanceof Error ? e.message : '可以重试，或者先不拍照入库');
    } finally {
      setPhotoBusy(false);
    }
  }

  async function submit() {
    if (submitLock.current) return;
    if (!placeId || !flat.some((f) => f.id === placeId)) {
      Alert.alert('位置已失效', '这个位置可能被删掉了，请重新选一个再入库。');
      setPlacePickerOpen(true);
      return;
    }
    if (validRows.length === 0) {
      Alert.alert('还没填名字', '至少写一件东西叫什么。');
      return;
    }

    const count = validRows.length;
    const hasPhoto = Boolean(photo);
    // 一次提交一个批次幂等键：在线请求超时/切备用地址时服务端据此去重；
    // 如果请求实际上已经成功、只是响应丢了，转进离线队列后也能凭它认领已建的物品。
    const requestId = `text-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const payload = validRows.map((r, index) => ({
      name: r.name.trim(),
      category: r.category,
      note: r.note.trim() ? r.note.trim() : null,
      name_source: 'manual',
      category_source: 'manual',
      client_request_id: requestId,
      client_item_index: index,
    }));

    submitLock.current = true;
    setBusy(true);
    try {
      try {
        await api.createItems({
          items: payload,
          place_id: placeId,
          photo: photo ?? undefined,
          request_id: requestId,
        });
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);

        // 连续录入：清空但保留位置，方便接着记下一批
        setRows([newRow()]);
        setPhoto(null);
        Alert.alert('记下了', `已把 ${count} 件放进「${currentPlace?.path ?? ''}」。`, [
          { text: '继续记', style: 'default' },
          { text: '回首页', onPress: () => router.back() },
        ]);
        return;
      } catch (e) {
        const { isNetworkError } = await import('./src/sync');
        if (!isNetworkError(e)) throw e;

        // 断网：文字录入和拍照录入一样，必须能进本地队列，
        // 不能只弹一句「没存上」让用户重打一遍。
        const { enqueueOps } = await import('./src/offline');
        await enqueueOps(
          payload.map((p) => ({
            kind: 'create_item' as const,
            payload: {
              name: p.name,
              category: p.category,
              note: p.note,
              place_id: placeId,
              name_source: p.name_source,
              category_source: p.category_source,
              client_request_id: p.client_request_id,
              client_item_index: p.client_item_index,
            },
          })),
        );
        const { useSync } = await import('./src/sync');
        await useSync.getState().refreshPending();

        setRows([newRow()]);
        setPhoto(null);
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
        Alert.alert(
          '已记下了',
          `现在连不上服务器，这 ${count} 件已经存到本机，联网后会自动同步。` +
            (hasPhoto ? '\n\n照片需要联网上传，这一张没有保存；联网后可以到物品详情里补拍。' : ''),
          [
            { text: '继续记', style: 'default' },
            { text: '回首页', onPress: () => router.back() },
          ],
        );
        return;
      }
    } catch (e) {
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      Alert.alert('没存上', e instanceof Error ? e.message : '未知错误');
    } finally {
      submitLock.current = false;
      setBusy(false);
    }
  }

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: p.bg }} edges={['top']}>
      {/* 顶栏 */}
      <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 8 }}>
        <Pressable onPress={() => router.back()} hitSlop={12} style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}>
          <Text style={{ fontSize: 22, color: p.text }}>‹</Text>
        </Pressable>
        <Text style={{ fontSize: 17, fontWeight: '600', color: p.text, marginLeft: 6 }}>记东西</Text>
        <View style={{ flex: 1 }} />
        <Text style={{ fontSize: 12, color: p.textMuted }}>先写是什么、放哪，再拍照</Text>
      </View>

      <ScrollView contentContainerStyle={{ paddingBottom: 130 }} keyboardShouldPersistTaps="handled">
        {/* 位置选择 */}
        <View style={{ paddingHorizontal: 20, marginTop: 8 }}>
          <SectionTitle dark={dark}>放进哪里</SectionTitle>
          <Pressable
            onPress={() => setPlacePickerOpen(true)}
            style={({ pressed }) => [
              styles.placeRow,
              { backgroundColor: p.card, borderColor: p.border, opacity: pressed ? 0.7 : 1 },
            ]}
          >
            <Text style={{ fontSize: 15, color: currentPlace ? p.text : p.textMuted, flex: 1 }} numberOfLines={1}>
              {currentPlace ? currentPlace.path : '选一个位置'}
            </Text>
            <Text style={{ fontSize: 12, color: p.textMuted }}>▾</Text>
          </Pressable>
        </View>

        {/* 逐行输入 */}
        <View style={{ paddingHorizontal: 20, marginTop: 24 }}>
          <SectionTitle
            dark={dark}
            right={
              <Text style={{ fontSize: 12, color: p.textMuted }}>
                {validRows.length > 0 ? `${validRows.length} 件` : '还没填'}
              </Text>
            }
          >
            要记什么
          </SectionTitle>

          {/* 语音状态条：只在听或出错时出现 */}
          {speech.listening || speech.partial || speech.error ? (
            <View
              style={[
                styles.voiceBar,
                {
                  backgroundColor: speech.error
                    ? dark
                      ? '#3A1F1F'
                      : '#FEF2F2'
                    : p.primarySoft,
                  borderColor: speech.error ? p.danger : p.primary,
                },
              ]}
            >
              {speech.listening ? (
                <View style={styles.pulseDot} />
              ) : (
                <Text style={{ fontSize: 13 }}>{speech.error ? '⚠️' : '🎤'}</Text>
              )}
              <Text
                style={{
                  flex: 1,
                  fontSize: 14,
                  color: speech.error ? p.danger : p.primary,
                  lineHeight: 20,
                }}
                numberOfLines={3}
              >
                {speech.error
                  ? speech.error
                  : speech.partial || '在听…说完一件会自动加一行'}
              </Text>
              {speech.error ? (
                <Pressable onPress={speech.reset} hitSlop={8}>
                  <Text style={{ fontSize: 12, color: p.danger, fontWeight: '600' }}>知道了</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {rows.map((r, i) => (
            <View
              key={r.key}
              style={[styles.rowCard, { backgroundColor: p.card, borderColor: p.border }]}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                <View style={[styles.numBadge, { backgroundColor: p.primarySoft }]}>
                  <Text style={{ fontSize: 11, fontWeight: '600', color: p.primary }}>{i + 1}</Text>
                </View>

                <TextInput
                  value={r.name}
                  onChangeText={(t) => update(r.key, { name: t })}
                  placeholder="东西叫什么？比如「备用钥匙」"
                  placeholderTextColor={p.textMuted}
                  style={{ flex: 1, fontSize: 16, color: p.text, paddingVertical: 6, paddingHorizontal: 0 }}
                  returnKeyType="next"
                  accessibilityLabel={`第 ${i + 1} 件物品名称`}
                />

                {rows.length > 1 ? (
                  <Pressable
                    onPress={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}
                    hitSlop={12}
                    style={({ pressed }) => ({ opacity: pressed ? 0.4 : 1, padding: 4 })}
                  >
                    <Text style={{ fontSize: 16, color: p.textMuted }}>✕</Text>
                  </Pressable>
                ) : null}
              </View>

              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 6, paddingLeft: 32 }}>
                <Pressable
                  onPress={() => setCatPickerFor(r.key)}
                  style={({ pressed }) => [
                    styles.catChip,
                    { borderColor: p.border, backgroundColor: dark ? '#2A251D' : '#F7F3ED', opacity: pressed ? 0.6 : 1 },
                  ]}
                >
                  <Text style={{ fontSize: 12, color: p.textMuted }}>{r.category}</Text>
                  <Text style={{ fontSize: 9, color: p.textMuted, marginLeft: 3 }}>▾</Text>
                </Pressable>

                <TextInput
                  value={r.note}
                  onChangeText={(t) => update(r.key, { note: t })}
                  placeholder="补充说明（选填）：什么颜色、放在哪一格"
                  placeholderTextColor={p.textMuted}
                  style={{ flex: 1, fontSize: 13, color: p.textMuted, paddingVertical: 4 }}
                />
              </View>
            </View>
          ))}

          <Pressable
            onPress={() => setRows((rs) => [...rs, newRow()])}
            style={({ pressed }) => [
              styles.addRow,
              { borderColor: p.border, opacity: pressed ? 0.6 : 1 },
            ]}
          >
            <Text style={{ fontSize: 14, color: p.textMuted }}>+ 再加一件</Text>
          </Pressable>

          {/* 语音入口 */}
          {speech.available ? (
            <Pressable
              onPress={() => {
                if (speech.listening) {
                  speech.stop();
                } else {
                  speech.start();
                }
              }}
              style={({ pressed }) => [
                styles.voiceBtn,
                {
                  backgroundColor: speech.listening ? p.danger : dark ? '#2A251D' : '#F5F1EB',
                  opacity: pressed ? 0.75 : 1,
                  transform: [{ scale: speech.listening ? 1.02 : 1 }],
                },
              ]}
              accessibilityRole="button"
              accessibilityLabel={speech.listening ? '停止语音输入' : '语音输入'}
            >
              <Text style={{ fontSize: 16 }}>{speech.listening ? '⏹' : '🎤'}</Text>
              <Text
                style={{
                  fontSize: 14,
                  fontWeight: '500',
                  color: speech.listening ? '#FFF' : p.text,
                  marginLeft: 8,
                }}
              >
                {speech.listening
                  ? '停下'
                  : speech.requesting
                    ? '准备中…'
                    : '说一句，自动拆成多行'}
              </Text>
            </Pressable>
          ) : null}

          <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 14, lineHeight: 17 }}>
            {speech.available
              ? '语音用系统自带识别，不上传音频。可以说「护照、户口本、身份证」，会自动拆成三行。'
              : '这台设备不支持语音识别，直接打字也一样。'}
            {aiEnabled ? ' 手动或语音录入都不调用 AI，不产生费用。' : ''}
          </Text>
        </View>

        {/* 文字填完之后再拍照留底，符合「先说清楚，再补一张现场图」的录入手感 */}
        <View style={{ paddingHorizontal: 20, marginTop: 24 }}>
          <SectionTitle
            dark={dark}
            right={
              <Text style={{ fontSize: 12, color: p.textMuted }}>
                {photo ? '已附照片' : '选填'}
              </Text>
            }
          >
            拍照记录
          </SectionTitle>

          <Pressable
            onPress={takePhoto}
            disabled={photoBusy}
            style={({ pressed }) => [
              styles.photoBox,
              { backgroundColor: p.card, borderColor: p.border, opacity: photoBusy ? 0.6 : pressed ? 0.75 : 1 },
            ]}
            accessibilityRole="button"
            accessibilityLabel={photo ? '重拍照片' : '拍照记录'}
          >
            {photo ? (
              <Image source={{ uri: photo.uri }} style={styles.photoPreview} resizeMode="cover" />
            ) : (
              <View style={{ alignItems: 'center', justifyContent: 'center', paddingVertical: 26 }}>
                {photoBusy ? (
                  <ActivityIndicator size="small" color={p.primary} />
                ) : (
                  <Text style={{ fontSize: 26 }}>📷</Text>
                )}
                <Text style={{ fontSize: 14, color: p.text, marginTop: 7 }}>
                  {photoBusy ? '正在打开相机…' : '拍一张现场照片'}
                </Text>
                <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 4 }}>
                  先填好上面的名称和位置，再拍这里
                </Text>
              </View>
            )}
            {photoBusy && photo ? (
              <View style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0.25)' }]}>
                <ActivityIndicator color="#FFF" />
              </View>
            ) : null}
          </Pressable>

          {photo ? (
            <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
              <GhostButton label="重拍" onPress={takePhoto} disabled={photoBusy} dark={dark} style={{ flex: 1, height: 44 }} />
              <GhostButton label="移除照片" onPress={() => setPhoto(null)} disabled={photoBusy} dark={dark} style={{ flex: 1, height: 44 }} />
            </View>
          ) : (
            <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 8, lineHeight: 17 }}>
              照片会附给这一批的每一件；不拍也能直接入库。
            </Text>
          )}
        </View>
      </ScrollView>

      {/* 底部提交 */}
      <View style={[styles.bottomBar, { backgroundColor: p.card, borderTopColor: p.border }]}>
        <PrimaryButton
          label={validRows.length > 0 ? `入库 ${validRows.length} 件` : '入库'}
          onPress={submit}
          disabled={validRows.length === 0 || !placeId}
          loading={busy}
          dark={dark}
        />
      </View>

      {/* 位置选择器 */}
      <Modal visible={placePickerOpen} transparent animationType="slide" onRequestClose={() => setPlacePickerOpen(false)}>
        <Pressable
          style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'flex-end' }}
          onPress={() => setPlacePickerOpen(false)}
        >
          <Pressable
            style={{
              backgroundColor: p.card,
              borderTopLeftRadius: theme.radius.xl,
              borderTopRightRadius: theme.radius.xl,
              maxHeight: '70%',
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
                      setPlaceId(f.id);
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
                    <Text
                      style={{
                        fontSize: 14,
                        color: active ? p.primary : p.text,
                        fontWeight: active ? '600' : '400',
                        flex: 1,
                      }}
                    >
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

      {/* 分类选择器 */}
      <Modal
        visible={catPickerFor !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setCatPickerFor(null)}
      >
        <Pressable
          style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'flex-end' }}
          onPress={() => setCatPickerFor(null)}
        >
          <Pressable
            style={{
              backgroundColor: p.card,
              borderTopLeftRadius: theme.radius.xl,
              borderTopRightRadius: theme.radius.xl,
              padding: 22,
              paddingBottom: Platform.OS === 'ios' ? 40 : 22,
            }}
            onPress={(e) => e.stopPropagation()}
          >
            <Text style={{ fontSize: 15, fontWeight: '600', color: p.text, marginBottom: 14 }}>
              选择分类
            </Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {CATEGORIES.map((c) => {
                const row = rows.find((x) => x.key === catPickerFor);
                const active = row?.category === c;
                return (
                  <Pressable
                    key={c}
                    onPress={() => {
                      if (catPickerFor) update(catPickerFor, { category: c });
                      setCatPickerFor(null);
                    }}
                    style={({ pressed }) => ({
                      paddingHorizontal: 16,
                      paddingVertical: 10,
                      borderRadius: theme.radius.sm,
                      backgroundColor: active ? p.primary : dark ? '#2A251D' : '#F5F1EB',
                      opacity: pressed ? 0.7 : 1,
                    })}
                  >
                    <Text style={{ fontSize: 14, color: active ? '#FFF' : p.text, fontWeight: active ? '600' : '400' }}>
                      {c}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  placeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 50,
    paddingHorizontal: 15,
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  rowCard: {
    padding: 12,
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 9,
  },
  numBadge: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 10,
  },
  catChip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  addRow: {
    height: 46,
    borderRadius: theme.radius.md,
    borderWidth: 1,
    borderStyle: 'dashed',
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 2,
  },
  voiceBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    height: 50,
    borderRadius: theme.radius.md,
    marginTop: 10,
  },
  voiceBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    padding: 12,
    borderRadius: theme.radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 10,
  },
  photoBox: {
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    minHeight: 120,
  },
  photoPreview: {
    width: '100%',
    height: 190,
  },
  pulseDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: theme.color.danger,
  },
  bottomBar: {
    paddingHorizontal: 20,
    paddingTop: 12,
    paddingBottom: 26,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
});
