import React, { useCallback, useRef, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  Image,
  Pressable,
  StyleSheet,
  useColorScheme,
  ActivityIndicator,
  Modal,
  TextInput,
  Alert,
} from 'react-native';
import * as ImageManipulator from 'expo-image-manipulator';
import * as ImagePicker from 'expo-image-picker';
import { useLocalSearchParams, useRouter, useFocusEffect } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { theme, palette, CATEGORIES } from '../src/theme';
import { LocationBanner } from '../src/components/ItemCard';
import { Skeleton, PrimaryButton, GhostButton, Divider } from '../src/components/ui';
import { api, ApiError, photoUrl, type Item, type HistoryEntry } from '../src/api';
import { cacheItems, getCachedItem } from '../src/offline';
import { usePlaces } from '../src/store';
import { writeOrQueue } from '../src/sync';

/** 本地压到 1600px，与录入时一致 */
async function shrink(uri: string): Promise<{ uri: string; name: string; type: string }> {
  const m = await ImageManipulator.manipulateAsync(
    uri,
    [{ resize: { width: 1600 } }],
    { compress: 0.8, format: ImageManipulator.SaveFormat.WEBP },
  );
  return { uri: m.uri, name: `item-${Date.now()}.webp`, type: 'image/webp' };
}

/** 事件类型 → 人话 + 圆点颜色 */
function describeEvent(e: HistoryEntry): { label: string; icon: string; color: string } {
  const t = e.type;
  if (t === 'place') return { label: `放进 ${e.path_to}`, icon: '●', color: theme.color.success };
  if (t === 'move') return { label: `移到 ${e.path_to}`, icon: '●', color: theme.color.primary };
  if (t === 'lend') return { label: `借给 ${e.note ?? '某人'}`, icon: '●', color: theme.color.warning };
  if (t === 'return') return { label: '归还了', icon: '●', color: theme.color.success };
  if (t === 'lost') return { label: '标记为丢了', icon: '●', color: theme.color.danger };
  if (t === 'found') return { label: '又找到了', icon: '●', color: theme.color.success };
  if (t === 'discard') return { label: '丢弃了', icon: '●', color: theme.color.textFaint };
  return { label: t, icon: '●', color: theme.color.textMuted };
}

/** 相对时间：比 "2026-11-24 11:20" 好读得多 */
function relTime(ts: number): string {
  const diff = Date.now() - ts;
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day === 1) return '昨天';
  if (day < 30) return `${day} 天前`;
  const mon = Math.floor(day / 30);
  if (mon < 12) return `${mon} 个月前`;
  return `${Math.floor(mon / 12)} 年前`;
}

function lastActionText(type: string | null, at: number): string {
  const t = relTime(at);
  switch (type) {
    case 'move':
      return `${t}移动`;
    case 'lend':
      return `${t}借出`;
    case 'return':
      return `${t}归还`;
    case 'lost':
      return `${t}标记丢失`;
    case 'found':
      return `${t}找回`;
    case 'discard':
      return `${t}丢弃`;
    default:
      return `${t}放入`;
  }
}

/** 从扁平位置表拼出某个位置的完整链，用于离线移动后的乐观更新 */
function placeChainFor(
  id: string,
  places: { id: string; parent_id: string | null; name: string }[],
): { id: string; name: string }[] {
  const byId = new Map(places.map((p) => [p.id, p]));
  const chain: { id: string; name: string }[] = [];
  const seen = new Set<string>();
  let cur = byId.get(id);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.unshift({ id: cur.id, name: cur.name });
    cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
  }
  return chain;
}

export default function ItemDetail() {
  const dark = useColorScheme() === 'dark';
  const p = palette(dark);
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { flat } = usePlaces();

  const [item, setItem] = useState<Item | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [imgUrl, setImgUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [fromCache, setFromCache] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const [moveOpen, setMoveOpen] = useState(false);
  const [lendOpen, setLendOpen] = useState(false);
  const [lendTo, setLendTo] = useState('');
  const [busy, setBusy] = useState(false);

  // 编辑信息
  const [editOpen, setEditOpen] = useState(false);
  const [editName, setEditName] = useState('');
  const [editNote, setEditNote] = useState('');
  const [editCategory, setEditCategory] = useState('其他');
  const [saving, setSaving] = useState(false);
  const [photoBusy, setPhotoBusy] = useState(false);

  const loadGen = useRef(0);
  /** 移动/借出/归还共用一把同步锁，防连点产生重复事件 */
  const actionLock = useRef(false);
  /** 编辑/换图各自一把锁，防弹窗按钮连点 */
  const saveLock = useRef(false);
  const photoLock = useRef(false);

  const load = useCallback(async () => {
    if (!id) return;
    const gen = ++loadGen.current;
    setErr(null);
    try {
      const r = await api.item(id);
      if (gen !== loadGen.current) return; // 已被更新的一次加载取代
      setItem(r.item);
      setHistory(r.history);
      setFromCache(false);
      setErr(null); // 旧请求失败留下的错误不能盖住这次成功
      photoUrl(r.item.photo).then((url) => {
        if (gen === loadGen.current) setImgUrl(url);
      });
    } catch (e) {
      if (gen !== loadGen.current) return;
      /**
       * 断网时首页还能列出缓存，点进来却直接报错，等于「能看目录、看不了正文」。
       * 这里回落到本地副本：基本信息和位置都能看，改动仍走离线队列。
       * 时间线没有缓存，只能空着——不编造。
       *
       * 只对网络错误/服务端 5xx 回落。服务端明确说 404（东西被家人删了），
       * 不能拿旧副本继续显示，否则用户会以为它还在。
       */
      const status = e instanceof ApiError ? e.status : 0;
      const cached = status === 0 || status >= 500 ? await getCachedItem(id) : null;
      if (gen !== loadGen.current) return;
      if (cached) {
        setItem(cached);
        setHistory([]);
        setFromCache(true);
        setErr(null);
        photoUrl(cached.photo).then((url) => {
          if (gen === loadGen.current) setImgUrl(url);
        });
      } else {
        setFromCache(false);
        setErr(e instanceof Error ? e.message : '加载失败');
      }
    } finally {
      if (gen === loadGen.current) setLoading(false);
    }
  }, [id]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  /** 打开编辑框，用当前值预填 */
  function openEdit() {
    if (!item) return;
    setEditName(item.name);
    setEditNote(item.note ?? '');
    setEditCategory(item.category);
    setEditOpen(true);
  }

  async function saveEdit() {
    const n = editName.trim();
    if (!n) {
      Alert.alert('名字不能空', '写一个能认出来的名字。');
      return;
    }
    if (!item || saveLock.current) return;
    saveLock.current = true;
    setSaving(true);
    const note = editNote.trim() ? editNote.trim() : null;
    try {
      // 改名/改分类/改备注走离线队列：服务端的 rename_item 操作早就有了，
      // 但之前这里直接调 api.updateItem，断网时会直接失败，离线队列形同虚设。
      const r = await writeOrQueue(
        () => api.updateItem(id!, { name: n, category: editCategory, note }),
        'rename_item',
        { item_id: id!, name: n, category: editCategory, note },
      );
      if (r.queued) {
        const next: Item = { ...item, name: n, category: editCategory, note };
        setItem(next);
        await cacheItems([next]);
        setEditOpen(false);
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        Alert.alert('已改好', '现在连不上服务器，改动已存本地，联网后自动同步。');
      } else {
        setItem(r.result.item);
        setEditOpen(false);
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
    } catch (e) {
      Alert.alert('没改成', e instanceof Error ? e.message : '未知错误');
    } finally {
      saveLock.current = false;
      setSaving(false);
    }
  }

  /** 换照片：直接从相册挑，服务端按内容哈希去重 */
  async function pickNewPhoto() {
    if (photoLock.current) return;
    photoLock.current = true;
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        Alert.alert('没有相册权限', '去系统设置里给「东西放哪了」打开相册权限。');
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        quality: 0.9,
      });
      if (result.canceled || !result.assets[0]) return;

      setPhotoBusy(true);
      const file = await shrink(result.assets[0].uri);
      const r = await api.replacePhoto(id!, file);
      setItem(r.item);
      const url = await photoUrl(r.item.photo);
      setImgUrl(url);
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch (e) {
      Alert.alert('换不了', e instanceof Error ? e.message : '未知错误');
    } finally {
      photoLock.current = false;
      setPhotoBusy(false);
    }
  }

  async function doMove(toPlaceId: string) {
    // 弹窗里连续快点两个位置：没有这层同步锁会并发两次 moveItem /
    // 两次离线入队，时间线和缓存都会乱。busy 是 state，同一批次里挡不住。
    if (!item || actionLock.current) return;
    actionLock.current = true;
    setBusy(true);
    try {
      const r = await writeOrQueue(
        (requestId) => api.moveItem(id!, toPlaceId, undefined, requestId),
        'move_item',
        { item_id: id!, to_place_id: toPlaceId },
      );
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setMoveOpen(false);
      if (r.queued) {
        // 离线时服务端拿不到新位置，如果页面还显示旧位置，
        // 用户会以为没记上又点一次。这里直接乐观更新，并落本地缓存。
        const target = flat.find((f) => f.id === toPlaceId);
        const next: Item = {
          ...item,
          place_id: toPlaceId,
          path: target?.path ?? item.path,
          place_chain: target ? placeChainFor(toPlaceId, flat) : item.place_chain,
          last_type: 'move',
          last_at: Date.now(),
        };
        setItem(next);
        await cacheItems([next]);
        Alert.alert('已记下', '现在连不上服务器，这个移动操作已存本地，联网后自动生效。');
      } else {
        await load();
      }
    } catch (e) {
      Alert.alert('移动失败', e instanceof Error ? e.message : '未知错误');
    } finally {
      actionLock.current = false;
      setBusy(false);
    }
  }

  async function doLend() {
    const who = lendTo.trim();
    if (!who || !item || actionLock.current) return;
    actionLock.current = true;
    setBusy(true);
    try {
      const r = await writeOrQueue(
        (requestId) => api.itemEvent(id!, { type: 'lend', to_person: who }, requestId),
        'lend',
        { item_id: id!, to_person: who },
      );
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setLendOpen(false);
      setLendTo('');
      if (r.queued) {
        // 不乐观更新的话，页面仍显示“没借出”，用户会再借一次，
        // 离线队列里就会多出一条注定失败的 lend。
        const next: Item = {
          ...item,
          is_lent: true,
          lent_to: who,
          last_type: 'lend',
          last_at: Date.now(),
        };
        setItem(next);
        await cacheItems([next]);
        Alert.alert('已记下', `借给${who}的记录已存本地，联网后自动生效。`);
      } else {
        await load();
      }
    } catch (e) {
      Alert.alert('借出失败', e instanceof Error ? e.message : '未知错误');
    } finally {
      actionLock.current = false;
      setBusy(false);
    }
  }

  async function doReturn() {
    if (!item || actionLock.current) return;
    actionLock.current = true;
    setBusy(true);
    try {
      const r = await writeOrQueue(
        (requestId) => api.itemEvent(id!, { type: 'return' }, requestId),
        'return',
        { item_id: id! },
      );
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      if (r.queued) {
        const next: Item = {
          ...item,
          is_lent: false,
          lent_to: null,
          last_type: 'return',
          last_at: Date.now(),
        };
        setItem(next);
        await cacheItems([next]);
        Alert.alert('已记下', '归还记录已存本地，联网后自动生效。');
      } else {
        await load();
      }
    } catch (e) {
      Alert.alert('操作失败', e instanceof Error ? e.message : '未知错误');
    } finally {
      actionLock.current = false;
      setBusy(false);
    }
  }

  function confirmDelete() {
    Alert.alert('删掉这件东西？', '30 天内可以在设置里找回。', [
      { text: '算了', style: 'cancel' },
      {
        text: '删掉',
        style: 'destructive',
        onPress: async () => {
          try {
            await api.deleteItem(id!);
            await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            router.back();
          } catch (e) {
            Alert.alert('删除失败', e instanceof Error ? e.message : '未知错误');
          }
        },
      },
    ]);
  }

  /**
   * 标记丢弃
   *
   * 和"删除记录"是两件不同的事：
   *  - 删除：这条记录不要了（录错了、重复了）
   *  - 丢弃：东西真的被扔了/送人了，记录留着当历史
   *
   * 丢弃后不再出现在列表、搜索、位置里，但时间线还在，
   * 能查到"当初有这么个东西，后来扔了"。
   */
  function confirmDiscard() {
    Alert.alert(
      '东西不要了？',
      '标记为已丢弃后，它不会再出现在列表和搜索里，但历史记录会保留。',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '已丢弃',
          style: 'destructive',
          onPress: async () => {
            try {
              const requestId = `discard-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
              await api.itemEvent(id!, { type: 'discard' }, requestId);
              await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
              router.back();
            } catch (e) {
              Alert.alert('操作失败', e instanceof Error ? e.message : '未知错误');
            }
          },
        },
      ],
    );
  }

  if (loading) {
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: p.bg }} edges={['top']}>
        <View style={{ padding: 20, gap: 14 }}>
          <Skeleton width="100%" height={220} radius={theme.radius.xl} dark={dark} />
          <Skeleton width="60%" height={24} dark={dark} />
          <Skeleton width="40%" height={16} dark={dark} />
          <Skeleton width="100%" height={88} radius={theme.radius.lg} dark={dark} style={{ marginTop: 8 }} />
        </View>
      </SafeAreaView>
    );
  }

  if (err || !item) {
    // 物品可能已被家人删掉，这种"打开时才发现没了"的情况要给明确提示，
    // 而不是一句笼统的"找不到"让人以为是网络问题
    const notFound = !err || /不存在|404/.test(err);
    return (
      <SafeAreaView
        style={{ flex: 1, backgroundColor: p.bg, alignItems: 'center', justifyContent: 'center', padding: 30 }}
        edges={['top']}
      >
        <Text style={{ fontSize: 42, opacity: 0.25, marginBottom: 14 }}>{notFound ? '🗑️' : '⚠️'}</Text>
        <Text style={{ fontSize: 16, fontWeight: '500', color: p.text, textAlign: 'center' }}>
          {notFound ? '这件东西已经不在了' : '没能打开'}
        </Text>
        <Text
          style={{
            fontSize: 13,
            color: p.textMuted,
            textAlign: 'center',
            marginTop: 8,
            lineHeight: 20,
            paddingHorizontal: 20,
          }}
        >
          {notFound
            ? '可能被删掉了，也可能是跟随别人的改动。回上一页刷新看看。'
            : err}
        </Text>
        <GhostButton label="返回" onPress={() => router.back()} dark={dark} style={{ marginTop: 20 }} />
      </SafeAreaView>
    );
  }

  // 当前位置自己的照片（如果有的话），用于位置卡背景
  const currentPlaceId = item.place_chain[item.place_chain.length - 1]?.id;
  const placePhoto = currentPlaceId
    ? (flat.find((f) => f.id === currentPlaceId)?.photo ?? null)
    : null;

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: p.bg }} edges={['top']}>
      <ScrollView contentContainerStyle={{ paddingBottom: 40 }}>
        {/* 顶栏 */}
        <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 8 }}>
          <Pressable onPress={() => router.back()} hitSlop={12} style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}>
            <Text style={{ fontSize: 22, color: p.text }}>‹</Text>
          </Pressable>
          <View style={{ flex: 1 }} />
          <Pressable
            onPress={openEdit}
            hitSlop={12}
            style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1, marginRight: 18 })}
          >
            <Text style={{ fontSize: 15, color: p.primary }}>修改</Text>
          </Pressable>
          <Pressable
            onPress={confirmDiscard}
            hitSlop={12}
            style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1, marginRight: 18 })}
          >
            <Text style={{ fontSize: 15, color: p.textMuted }}>丢弃</Text>
          </Pressable>
          <Pressable onPress={confirmDelete} hitSlop={12} style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}>
            <Text style={{ fontSize: 15, color: p.danger }}>删除</Text>
          </Pressable>
        </View>

        {fromCache ? (
          <View
            style={{
              marginHorizontal: 16,
              marginBottom: 8,
              paddingHorizontal: 12,
              paddingVertical: 8,
              borderRadius: theme.radius.md,
              backgroundColor: dark ? '#2A251D' : '#F2EEE8',
            }}
          >
            <Text style={{ fontSize: 12, color: p.textMuted, lineHeight: 18 }}>
              离线·显示的是上次同步的副本。移动、借还和改信息会先存本机；换图、丢弃和删除需要联网。
            </Text>
          </View>
        ) : null}

        {/* 大图：照片是主角。点图可以换一张 */}
        <Pressable onPress={pickNewPhoto} disabled={photoBusy} style={({ pressed }) => ({ opacity: pressed ? 0.88 : 1 })}>
          {imgUrl ? (
            <Image
              source={{ uri: imgUrl }}
              style={{ width: '100%', aspectRatio: 4 / 3, backgroundColor: p.border }}
              resizeMode="cover"
            />
          ) : (
            <View style={{ width: '100%', aspectRatio: 4 / 3, backgroundColor: dark ? '#2A251D' : '#EDE9E4', alignItems: 'center', justifyContent: 'center' }}>
              <Text style={{ fontSize: 44, opacity: 0.2 }}>📦</Text>
              <Text style={{ fontSize: 12, color: p.textMuted, marginTop: 10 }}>点一下，从相册选张图</Text>
            </View>
          )}

          {/* 换图入口一直在，不藏在菜单里 */}
          <View style={[styles.photoHint, { backgroundColor: 'rgba(0,0,0,0.5)' }]}>
            {photoBusy ? (
              <ActivityIndicator size="small" color="#FFF" />
            ) : (
              <Text style={{ fontSize: 11, color: '#FFF' }}>{imgUrl ? '换一张' : '加一张照片'}</Text>
            )}
          </View>
        </Pressable>

        <View style={{ paddingHorizontal: 20, marginTop: 18 }}>
          {/* 名称 + 元信息 */}
          <Text style={{ fontSize: 25, fontWeight: '700', color: p.text, letterSpacing: -0.4 }}>
            {item.name}
          </Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 6, gap: 8 }}>
            <Text style={{ fontSize: 13, color: p.textMuted }}>{item.category}</Text>
            <Text style={{ fontSize: 13, color: p.textFaint }}>·</Text>
            <Text style={{ fontSize: 13, color: p.textMuted }}>
              {item.last_at ? lastActionText(item.last_type, item.last_at) : '还没有位置记录'}
            </Text>
            <Text style={{ fontSize: 13, color: p.textFaint }}>·</Text>
            <Text style={{ fontSize: 12, color: p.textMuted }}>{item.creator_name}记的</Text>
            {item.name_source !== 'manual' ? (
              <>
                <Text style={{ fontSize: 13, color: p.textFaint }}>·</Text>
                <Text style={{ fontSize: 11, color: p.primary }}>
                  {item.name_source === 'ai_edited' ? 'AI 识别后修改' : 'AI 识别'}
                </Text>
              </>
            ) : null}
          </View>

          {/* 借出状态：非常重要的信息，放在最显眼处 */}
          {item.is_lent ? (
            <View style={[styles.lentBanner, { backgroundColor: dark ? '#3A2A12' : '#FEF6E7' }]}>
              <Text style={{ fontSize: 14, color: theme.color.warning, fontWeight: '600' }}>
                已借给 {item.lent_to}
              </Text>
              <Pressable onPress={doReturn} disabled={busy} hitSlop={8}>
                <Text style={{ fontSize: 13, color: theme.color.warning }}>标记归还</Text>
              </Pressable>
            </View>
          ) : null}

          {/* 位置大卡 */}
          <View style={{ marginTop: 16 }}>
            <LocationBanner
              chain={item.place_chain}
              photo={placePhoto}
              dark={dark}
              onPress={() => {
                const last = item.place_chain[item.place_chain.length - 1];
                if (last) router.push(`/place/${last.id}`);
              }}
            />
          </View>

          {/* 备注 */}
          {item.note ? (
            <Text style={{ fontSize: 14, color: p.textMuted, marginTop: 14, lineHeight: 21 }}>
              {item.note}
            </Text>
          ) : null}

          {/* 时间线 */}
          <View style={{ marginTop: 28 }}>
            <Text style={{ fontSize: 13, fontWeight: '600', color: p.textMuted, marginBottom: 14, letterSpacing: 0.3 }}>
              它经历过什么
            </Text>
            {history.length === 0 ? (
              <Text style={{ fontSize: 13, color: p.textMuted }}>
                {fromCache ? '离线时看不到时间线，联网后再看。' : '还没有记录'}
              </Text>
            ) : (
              history.map((e, i) => {
                const d = describeEvent(e);
                const last = i === history.length - 1;
                return (
                  <View key={e.id} style={{ flexDirection: 'row' }}>
                    {/* 竖线 + 圆点 */}
                    <View style={{ width: 20, alignItems: 'center' }}>
                      <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: d.color, marginTop: 6 }} />
                      {!last ? (
                        <View style={{ width: 1, flex: 1, backgroundColor: p.border, marginVertical: 3 }} />
                      ) : null}
                    </View>
                    <View style={{ flex: 1, paddingBottom: last ? 0 : 18 }}>
                      <Text style={{ fontSize: 14, color: p.text, lineHeight: 20 }}>{d.label}</Text>
                      <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 2 }}>
                        {relTime(e.at)}
                      </Text>
                    </View>
                  </View>
                );
              })
            )}
          </View>
        </View>
      </ScrollView>

      {/* 底部操作条：拇指可达 */}
      <View style={[styles.actionBar, { backgroundColor: p.card, borderTopColor: p.border }]}>
        <GhostButton
          label="移动位置"
          onPress={() => setMoveOpen(true)}
          dark={dark}
          style={{ flex: 1 }}
        />
        {!item.is_lent ? (
          <PrimaryButton
            label="借出"
            onPress={() => setLendOpen(true)}
            dark={dark}
            style={{ flex: 1 }}
          />
        ) : (
          <PrimaryButton label="归还" onPress={doReturn} loading={busy} dark={dark} style={{ flex: 1 }} />
        )}
      </View>

      {/* ── 移动位置 ── */}
      <Modal visible={moveOpen} transparent animationType="slide" onRequestClose={() => setMoveOpen(false)}>
        <Pressable style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'flex-end' }} onPress={() => setMoveOpen(false)}>
          <Pressable
            style={{ backgroundColor: p.card, borderTopLeftRadius: theme.radius.xl, borderTopRightRadius: theme.radius.xl, maxHeight: '72%', paddingBottom: 30 }}
            onPress={(e) => e.stopPropagation()}
          >
            <View style={{ padding: 20, paddingBottom: 8 }}>
              <Text style={{ fontSize: 17, fontWeight: '600', color: p.text }}>移到哪里</Text>
            </View>
            <ScrollView contentContainerStyle={{ paddingHorizontal: 20 }}>
              {flat.map((f) => {
                const depth = f.path.split(' › ').length;
                const isCurrent = f.id === item.place_id;
                return (
                  <Pressable
                    key={f.id}
                    disabled={isCurrent || busy}
                    onPress={() => doMove(f.id)}
                    style={({ pressed }) => ({
                      paddingVertical: 13,
                      paddingLeft: (depth - 1) * 14,
                      flexDirection: 'row',
                      alignItems: 'center',
                      opacity: isCurrent ? 0.4 : pressed ? 0.6 : 1,
                      borderBottomWidth: StyleSheet.hairlineWidth,
                      borderBottomColor: p.border,
                    })}
                  >
                    <Text style={{ fontSize: 14, color: p.text, flex: 1 }}>
                      {f.name}
                      {isCurrent ? '（现在就在这）' : ''}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>

      {/* ── 借出 ── */}
      <Modal visible={lendOpen} transparent animationType="fade" onRequestClose={() => setLendOpen(false)}>
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', alignItems: 'center', justifyContent: 'center', padding: 30 }}>
          <View style={{ backgroundColor: p.card, borderRadius: theme.radius.xl, padding: 22, width: '100%' }}>
            <Text style={{ fontSize: 17, fontWeight: '600', color: p.text, marginBottom: 14 }}>
              借给谁了
            </Text>
            <TextInput
              value={lendTo}
              onChangeText={setLendTo}
              placeholder="名字"
              placeholderTextColor={p.textMuted}
              autoFocus
              style={{
                height: 46,
                borderRadius: theme.radius.md,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.border,
                paddingHorizontal: 13,
                fontSize: 15,
                color: p.text,
                backgroundColor: dark ? '#2A251D' : '#FAF8F5',
              }}
            />
            <View style={{ flexDirection: 'row', gap: 10, marginTop: 16 }}>
              <GhostButton label="取消" onPress={() => setLendOpen(false)} dark={dark} style={{ flex: 1 }} />
              <PrimaryButton label="确定" onPress={doLend} loading={busy} disabled={!lendTo.trim()} dark={dark} style={{ flex: 1 }} />
            </View>
          </View>
        </View>
      </Modal>

      {/* ── 修改信息 ── */}
      <Modal visible={editOpen} transparent animationType="slide" onRequestClose={() => setEditOpen(false)}>
        <Pressable
          style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'flex-end' }}
          onPress={() => setEditOpen(false)}
        >
          <Pressable
            style={{
              backgroundColor: p.card,
              borderTopLeftRadius: theme.radius.xl,
              borderTopRightRadius: theme.radius.xl,
              paddingHorizontal: 22,
              paddingTop: 20,
              paddingBottom: 30,
              maxHeight: '88%',
            }}
            onPress={(e) => e.stopPropagation()}
          >
            <ScrollView keyboardShouldPersistTaps="handled">
              <Text style={{ fontSize: 17, fontWeight: '600', color: p.text, marginBottom: 16 }}>
                修改信息
              </Text>

              <Text style={{ fontSize: 12, color: p.textMuted, marginBottom: 7 }}>名字</Text>
              <TextInput
                value={editName}
                onChangeText={setEditName}
                placeholder="东西叫什么"
                placeholderTextColor={p.textMuted}
                style={[styles.editInput, { color: p.text, borderColor: p.border, backgroundColor: dark ? '#2A251D' : '#FAF8F5' }]}
              />

              <Text style={{ fontSize: 12, color: p.textMuted, marginTop: 14, marginBottom: 7 }}>
                补充说明
              </Text>
              <TextInput
                value={editNote}
                onChangeText={setEditNote}
                placeholder="什么颜色、什么型号、放在哪一格"
                placeholderTextColor={p.textMuted}
                multiline
                textAlignVertical="top"
                style={[
                  styles.editInput,
                  {
                    height: 84,
                    paddingTop: 11,
                    color: p.text,
                    borderColor: p.border,
                    backgroundColor: dark ? '#2A251D' : '#FAF8F5',
                  },
                ]}
              />

              <Text style={{ fontSize: 12, color: p.textMuted, marginTop: 14, marginBottom: 9 }}>
                分类
              </Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                {CATEGORIES.map((c) => {
                  const active = c === editCategory;
                  return (
                    <Pressable
                      key={c}
                      onPress={() => setEditCategory(c)}
                      style={({ pressed }) => ({
                        paddingHorizontal: 14,
                        paddingVertical: 9,
                        borderRadius: theme.radius.sm,
                        backgroundColor: active ? p.primary : dark ? '#2A251D' : '#F5F1EB',
                        opacity: pressed ? 0.7 : 1,
                      })}
                    >
                      <Text style={{ fontSize: 13, color: active ? '#FFF' : p.text, fontWeight: active ? '600' : '400' }}>
                        {c}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <View style={{ flexDirection: 'row', gap: 10, marginTop: 22 }}>
                <GhostButton label="取消" onPress={() => setEditOpen(false)} dark={dark} style={{ flex: 1 }} />
                <PrimaryButton label="保存" onPress={saveEdit} loading={saving} dark={dark} style={{ flex: 1 }} />
              </View>
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  lentBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 13,
    borderRadius: theme.radius.md,
    marginTop: 14,
  },
  actionBar: {
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: 20,
    paddingTop: 12,
    paddingBottom: 26,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  photoHint: {
    position: 'absolute',
    right: 12,
    bottom: 12,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: theme.radius.full,
    minWidth: 52,
    alignItems: 'center',
  },
  editInput: {
    height: 46,
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 13,
    fontSize: 15,
  },
});
