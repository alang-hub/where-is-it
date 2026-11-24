import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  Pressable,
  StyleSheet,
  useColorScheme,
  ActivityIndicator,
  Modal,
  TextInput,
  Alert,
} from 'react-native';
import { useLocalSearchParams, useRouter, useFocusEffect } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { theme, palette } from '../src/theme';
import { ItemCard, PlaceCard } from '../src/components/ItemCard';
import { EmptyState, Skeleton, PrimaryButton, GhostButton, SectionTitle } from '../src/components/ui';
import { api, ApiError, type Item, type PlaceNode } from '../src/api';
import { getCachedItemsInPlace } from '../src/offline';
import { usePlaces } from '../src/store';

/** 在树里找某个节点 */
function findNode(nodes: PlaceNode[], id: string): PlaceNode | null {
  for (const n of nodes) {
    if (n.id === id) return n;
    const hit = findNode(n.children, id);
    if (hit) return hit;
  }
  return null;
}

export default function PlaceScreen() {
  const dark = useColorScheme() === 'dark';
  const p = palette(dark);
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { tree, flat, refresh: refreshPlaces } = usePlaces();

  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreErr, setMoreErr] = useState<string | null>(null);
  const [fromCache, setFromCache] = useState(false);
  const [cacheCapped, setCacheCapped] = useState(false);
  // 位置页用同一个组件渲染不同位置：快速返回/切换时，旧请求的结果
  // 可能在新位置的数据之后才回来，把 A 的东西追加到 B 的列表里。
  const reqGen = useRef(0);

  const load = useCallback(async () => {
    if (!id) return;
    const gen = ++reqGen.current;
    setErr(null);
    setMoreErr(null);
    // 位置树刷新失败（断网）不该挡住下面读缓存物品
    await refreshPlaces().catch(() => {});
    if (gen !== reqGen.current) return;
    try {
      const r = await api.placeItems(id, true);
      if (gen !== reqGen.current) return;
      setItems(r.items);
      setNextCursor(r.next_cursor);
      setFromCache(false);
      setCacheCapped(false);
    } catch (e) {
      if (gen !== reqGen.current) return;
      const status = e instanceof ApiError ? e.status : 0;
      // 只有网络/5xx 才拿缓存兜底；404 说明位置被删了，不能装作还在
      const cached = status === 0 || status >= 500 ? await getCachedItemsInPlace(id, true) : [];
      if (gen !== reqGen.current) return;
      if (cached.length > 0) {
        setItems(cached);
        setNextCursor(null);
        setFromCache(true);
        setCacheCapped(cached.length >= 200);
        setErr(null);
      } else {
        setFromCache(false);
        setCacheCapped(false);
        setErr(e instanceof Error ? e.message : '加载失败');
      }
    } finally {
      if (gen === reqGen.current) setLoading(false);
    }
  }, [id, refreshPlaces]);

  /** 位置里超过 200 件时继续翻，别让用户以为「就只有这些」 */
  async function loadMore() {
    if (!id || !nextCursor || loadingMore) return;
    const gen = reqGen.current;
    setLoadingMore(true);
    setMoreErr(null);
    try {
      const r = await api.placeItems(id, true, 200, nextCursor);
      // 期间切了位置或重新加载过：这批结果已经不属于当前页面
      if (gen !== reqGen.current) return;
      setItems((prev) => {
        const seen = new Set(prev.map((it) => it.id));
        return [...prev, ...r.items.filter((it) => !seen.has(it.id))];
      });
      setNextCursor(r.next_cursor);
    } catch (e) {
      if (gen !== reqGen.current) return;
      setMoreErr(e instanceof Error ? e.message : '没加载出来，点一下重试');
    } finally {
      // 切到别的位置后，旧翻页请求结束不能去清新页面的 loadingMore，
      // 否则新页面会以为空闲、允许同一个游标再发一遍。
      if (gen === reqGen.current) setLoadingMore(false);
    }
  }

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  const node = id ? findNode(tree, id) : null;
  const here = flat.find((f) => f.id === id);

  async function addPlace() {
    if (!newName.trim() || !id) return;
    setBusy(true);
    try {
      await api.createPlace({ parent_id: id, name: newName.trim(), kind: 'container' });
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setAddOpen(false);
      setNewName('');
      await load();
    } catch (e) {
      Alert.alert('建不了', e instanceof Error ? e.message : '未知错误');
    } finally {
      setBusy(false);
    }
  }

  /**
   * 删除当前位置。
   *
   * 服务端会拒绝删除非空位置（有子位置或物品），并把具体数量告诉客户端。
   * 这里必须把这个原因原样展示出来，否则用户只会看到"删除失败"，
   * 不知道要先做什么。
   */
  function confirmDelete() {
    if (!id) return;
    if (!node) {
      // 位置树还在加载/刷新失败时点删除，之前直接静默 return，
      // 按钮看起来像坏了。明确告诉用户现在还不能删。
      Alert.alert('位置还没加载好', '等位置树刷新完再试一次。');
      return;
    }

    const childCount = node.children.length;
    const itemCount = node.item_count ?? 0;
    if (childCount > 0 || itemCount > 0) {
      Alert.alert(
        '还不能删',
        [
          childCount > 0 ? `里面还有 ${childCount} 个子位置` : null,
          itemCount > 0 ? `还有 ${itemCount} 件东西` : null,
        ]
          .filter(Boolean)
          .join('，') + '。\n\n先把它们移走或删掉，再删这个位置。',
      );
      return;
    }

    Alert.alert(`删掉「${node.name}」？`, '位置本身会消失，但里面已经是空的了。', [
      { text: '算了', style: 'cancel' },
      {
        text: '删掉',
        style: 'destructive',
        onPress: async () => {
          try {
            await api.deletePlace(id);
            await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            router.back();
          } catch (e) {
            // 服务端的前置检查比本地更权威，直接把它的原因显示出来
            Alert.alert('删不掉', e instanceof Error ? e.message : '未知错误');
          }
        },
      },
    ]);
  }

  const breadcrumb = here?.path ?? '';
  const breadcrumbSegments = breadcrumb ? breadcrumb.split(' › ') : [];

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: p.bg }} edges={['top']}>
      <ScrollView contentContainerStyle={{ paddingBottom: 40 }}>
        {/* 顶栏 + 面包屑 */}
        <View style={{ paddingHorizontal: 16, paddingVertical: 8 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center' }}>
            <Pressable onPress={() => router.back()} hitSlop={12} style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}>
              <Text style={{ fontSize: 22, color: p.text }}>‹</Text>
            </Pressable>
            <View style={{ flex: 1 }} />
            <Pressable
              onPress={() => router.push({ pathname: '/add-text', params: { place_id: id } })}
              hitSlop={10}
              style={{ marginRight: 18 }}
            >
              <Text style={{ fontSize: 15, color: p.primary, fontWeight: '500' }}>+ 记一笔</Text>
            </Pressable>
            <Pressable onPress={() => router.push(`/label/${id}`)} hitSlop={10} style={{ marginRight: 18 }}>
              <Text style={{ fontSize: 15, color: p.textMuted }}>贴纸</Text>
            </Pressable>
            <Pressable onPress={confirmDelete} hitSlop={10}>
              <Text style={{ fontSize: 15, color: p.textMuted }}>删除</Text>
            </Pressable>
          </View>

          <Text style={{ fontSize: 25, fontWeight: '700', color: p.text, marginTop: 8, letterSpacing: -0.4 }}>
            {node?.name ?? here?.name ?? '位置'}
          </Text>
          {/*
            面包屑：只在有上级时显示，并且去掉最后一层（就是当前页标题）。
            之前「家」页会重复显示一次「家」，看起来像 bug。
          */}
          {breadcrumbSegments.length > 1 ? (
            <Text style={{ fontSize: 12, color: p.textMuted, marginTop: 4 }} numberOfLines={2}>
              {breadcrumbSegments.slice(0, -1).join(' › ')}
            </Text>
          ) : null}
        </View>

        {err ? (
          <View style={{ margin: 20, padding: 14, borderRadius: theme.radius.md, backgroundColor: dark ? '#3A1F1F' : '#FEF2F2' }}>
            <Text style={{ color: p.danger, fontSize: 13 }}>{err}</Text>
          </View>
        ) : null}

        {/* 子位置 */}
        <View style={{ marginTop: 18 }}>
          <View style={{ paddingHorizontal: 20 }}>
            <SectionTitle
              dark={dark}
              right={
                <Pressable onPress={() => setAddOpen(true)} hitSlop={10}>
                  <Text style={{ fontSize: 13, color: p.primary }}>+ 新建容器</Text>
                </Pressable>
              }
            >
              里面的容器
            </SectionTitle>
          </View>
          {node && node.children.length > 0 ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 20, gap: 10 }}>
              {node.children.map((c) => (
                <PlaceCard
                  key={c.id}
                  name={c.name}
                  count={c.item_count}
                  photo={c.photo}
                  dark={dark}
                  width={92}
                  onPress={() => router.push(`/place/${c.id}`)}
                />
              ))}
            </ScrollView>
          ) : (
            <View style={{ paddingHorizontal: 20 }}>
              <Pressable
                onPress={() => setAddOpen(true)}
                style={({ pressed }) => [
                  {
                    height: 52,
                    borderRadius: theme.radius.md,
                    borderWidth: 1,
                    borderStyle: 'dashed',
                    borderColor: p.border,
                    alignItems: 'center',
                    justifyContent: 'center',
                    opacity: pressed ? 0.6 : 1,
                  },
                ]}
              >
                <Text style={{ fontSize: 13, color: p.textMuted }}>+ 在这里建一个抽屉 / 盒子</Text>
              </Pressable>
            </View>
          )}
        </View>

        {/* 物品栅格 */}
        <View style={{ paddingHorizontal: 20, marginTop: 24 }}>
          <SectionTitle
            dark={dark}
            right={
              items.length > 0 ? (
                <Text style={{ fontSize: 13, color: p.textMuted }}>
                  {items.length}
                  {nextCursor || cacheCapped ? '+' : ''} 件
                </Text>
              ) : undefined
            }
          >
            这里的东西
          </SectionTitle>

          {fromCache ? (
            <Text style={{ fontSize: 12, color: p.textMuted, lineHeight: 18, marginBottom: 10 }}>
              离线·显示的是上次同步的副本{ cacheCapped ? '（仅前 200 件）' : ''}。
            </Text>
          ) : null}

          {loading ? (
            <View style={styles.grid}>
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <View key={i} style={styles.gridItem}>
                  <Skeleton width="100%" height={0} radius={theme.radius.sm} dark={dark} style={{ aspectRatio: 1 }} />
                </View>
              ))}
            </View>
          ) : items.length === 0 ? (
            <View>
              <EmptyState dark={dark} icon="📦" title="这里还空着" hint="拍一张，或者直接把名字打进来" />
              <View style={{ flexDirection: 'row', gap: 10 }}>
                <PrimaryButton
                  label="📷 拍照"
                  onPress={() => router.push({ pathname: '/scan', params: { place_id: id } })}
                  dark={dark}
                  style={{ flex: 1 }}
                />
                <GhostButton
                  label="✏️ 打字录入"
                  onPress={() => router.push({ pathname: '/add-text', params: { place_id: id } })}
                  dark={dark}
                  style={{ flex: 1 }}
                />
              </View>
            </View>
          ) : (
            <>
              <View style={styles.grid}>
                {items.map((it) => (
                  <View key={it.id} style={styles.gridItem}>
                    <ItemCard item={it} dark={dark} onPress={() => router.push(`/item/${it.id}`)} />
                  </View>
                ))}
              </View>

              {nextCursor ? (
                <Pressable
                  onPress={loadMore}
                  disabled={loadingMore}
                  style={{
                    marginTop: 14,
                    paddingVertical: 13,
                    borderRadius: theme.radius.md,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: p.border,
                    alignItems: 'center',
                    opacity: loadingMore ? 0.6 : 1,
                  }}
                >
                  {loadingMore ? (
                    <ActivityIndicator size="small" color={p.primary} />
                  ) : (
                    <Text style={{ fontSize: 13, color: moreErr ? p.danger : p.textMuted }}>
                      {moreErr ?? '加载更多'}
                    </Text>
                  )}
                </Pressable>
              ) : null}
            </>
          )}
        </View>
      </ScrollView>

      <Modal visible={addOpen} transparent animationType="fade" onRequestClose={() => setAddOpen(false)}>
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', alignItems: 'center', justifyContent: 'center', padding: 30 }}>
          <View style={{ backgroundColor: p.card, borderRadius: theme.radius.xl, padding: 22, width: '100%' }}>
            <Text style={{ fontSize: 17, fontWeight: '600', color: p.text, marginBottom: 14 }}>
              在「{node?.name ?? '这里'}」里新建容器
            </Text>
            <TextInput
              value={newName}
              onChangeText={setNewName}
              placeholder="比如：第三层抽屉"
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
              <GhostButton label="取消" onPress={() => setAddOpen(false)} dark={dark} style={{ flex: 1 }} />
              <PrimaryButton label="建" onPress={addPlace} loading={busy} disabled={!newName.trim()} dark={dark} style={{ flex: 1 }} />
            </View>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  grid: { flexDirection: 'row', flexWrap: 'wrap', marginHorizontal: -4.5 },
  gridItem: { width: '33.333%', paddingHorizontal: 4.5, marginBottom: 9 },
});
