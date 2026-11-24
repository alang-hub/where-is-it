import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  Pressable,
  StyleSheet,
  useColorScheme,
  RefreshControl,
  TextInput,
} from 'react-native';
import { useRouter, useFocusEffect } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { theme, palette } from './src/theme';
import { ItemCard, PlaceCard } from './src/components/ItemCard';
import { EmptyState, Skeleton, SectionTitle, PrimaryButton, GhostButton } from './src/components/ui';
import { SyncBar } from './src/components/SyncBar';
import { api, type Item, type PlaceNode } from './src/api';
import { useAuth } from './src/store';
import { useSync } from './src/sync';

export default function HomeScreen() {
  const dark = useColorScheme() === 'dark';
  const p = palette(dark);
  const router = useRouter();
  const { user, logout } = useAuth();
  const { loadItems, loadPlaces, sync } = useSync();

  const [tree, setTree] = useState<PlaceNode[]>([]);
  const [recent, setRecent] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [stats, setStats] = useState<{ items: number; places: number; open_lends: number } | null>(null);

  /**
   * 搜索建议
   *
   * 打字时就给候选，比让用户完整输入再回车快得多。
   * 300ms 防抖，键盘每敲一下就发请求会打爆服务端。
   */
  const [suggestions, setSuggestions] = useState<{
    items: string[];
    categories: { category: string; c: number }[];
    places: { id: string; name: string }[];
  } | null>(null);
  const suggestTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const text = q.trim();
    if (text.length === 0) {
      setSuggestions(null);
      return;
    }
    if (suggestTimer.current) clearTimeout(suggestTimer.current);
    suggestTimer.current = setTimeout(async () => {
      try {
        const r = await api.suggest(text);
        setSuggestions(r);
      } catch {
        setSuggestions(null);
      }
    }, 300);
    return () => {
      if (suggestTimer.current) clearTimeout(suggestTimer.current);
    };
  }, [q]);

  const load = useCallback(async () => {
    setError(null);
    try {
      // 在线优先，失败自动回落本地缓存
      const [treeData, itemsRes, st] = await Promise.all([
        loadPlaces(),
        loadItems({ limit: 12 }),
        api.stats().catch(() => null),
      ]);
      setTree(treeData);
      setRecent(itemsRes.items);
      if (st) setStats({ items: st.items, places: st.places, open_lends: st.open_lends });
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载失败');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [loadPlaces, loadItems]);

  // 每次回到首页都刷新：别处入库后这里要立刻能看到
  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  async function onRefresh() {
    setRefreshing(true);
    await sync();
    await load();
  }

  function submitSearch() {
    const text = q.trim();
    if (!text) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    router.push({ pathname: '/search', params: { q: text } });
    setQ('');
  }

  // 首页只展示顶层位置（房间/家），深入靠点击
  const topPlaces = tree.flatMap((node) => [node, ...node.children.slice(0, 0)]).slice(0, 8);

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: p.bg }} edges={['top']}>
      <ScrollView
        contentContainerStyle={{ paddingBottom: 110 }}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={p.primary} />
        }
        keyboardShouldPersistTaps="handled"
      >
        {/* 标题区 */}
        <View style={{ paddingHorizontal: 20, paddingTop: 8, paddingBottom: 4 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text style={{ fontSize: 28, fontWeight: '700', color: p.text, letterSpacing: -0.6 }}>
              东西放哪了
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <Pressable
                onPress={() => router.push('/scan-label')}
                hitSlop={12}
                style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1, padding: 6 })}
                accessibilityLabel="扫位置贴纸"
              >
                <Text style={{ fontSize: 18 }}>🏷️</Text>
              </Pressable>
              <Pressable
                onPress={() => router.push('/settings')}
                hitSlop={12}
                style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1, padding: 6 })}
              >
                <Text style={{ fontSize: 19 }}>⚙︎</Text>
              </Pressable>
            </View>
          </View>
        </View>

        {/* 搜索框：首页最显眼的元素，像 Spotlight */}
        <View style={{ paddingHorizontal: 20, marginTop: 14 }}>
          <View
            style={[
              styles.searchBar,
              { backgroundColor: p.card, borderColor: p.border, shadowColor: dark ? '#000' : '#1C1917' },
            ]}
          >
            <Text style={{ fontSize: 16, marginRight: 8, opacity: 0.4 }}>🔍</Text>
            <TextInput
              value={q}
              onChangeText={setQ}
              placeholder="问一句，帮你找"
              placeholderTextColor={p.textMuted}
              style={{ flex: 1, fontSize: 16, color: p.text, paddingVertical: 0 }}
              returnKeyType="search"
              onSubmitEditing={submitSearch}
              accessibilityLabel="搜索物品"
            />
            {q.trim() ? (
              <Pressable onPress={submitSearch} hitSlop={10}>
                <Text style={{ fontSize: 13, fontWeight: '600', color: p.primary }}>问</Text>
              </Pressable>
            ) : null}
          </View>

          {/* 搜索建议下拉：打字时实时给候选 */}
          {suggestions &&
          q.trim() &&
          (suggestions.items.length > 0 ||
            suggestions.categories.length > 0 ||
            suggestions.places.length > 0) ? (
            <View
              style={[
                styles.suggestBox,
                { backgroundColor: p.card, borderColor: p.border, shadowColor: '#1C1917' },
              ]}
            >
              {suggestions.items.slice(0, 4).map((name) => (
                <Pressable
                  key={`i-${name}`}
                  onPress={() => {
                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                    router.push({ pathname: '/search', params: { q: name } });
                    setQ('');
                    setSuggestions(null);
                  }}
                  style={({ pressed }) => [styles.suggestRow, { opacity: pressed ? 0.6 : 1 }]}
                >
                  <Text style={{ fontSize: 15, color: p.text, flex: 1 }} numberOfLines={1}>
                    {name}
                  </Text>
                  <Text style={{ fontSize: 11, color: p.textFaint }}>物品</Text>
                </Pressable>
              ))}

              {suggestions.places.slice(0, 3).map((pl) => (
                <Pressable
                  key={`p-${pl.id}`}
                  onPress={() => {
                    router.push(`/place/${pl.id}`);
                    setQ('');
                    setSuggestions(null);
                  }}
                  style={({ pressed }) => [styles.suggestRow, { opacity: pressed ? 0.6 : 1 }]}
                >
                  <Text style={{ fontSize: 15, color: p.text, flex: 1 }} numberOfLines={1}>
                    {pl.name}
                  </Text>
                  <Text style={{ fontSize: 11, color: p.textFaint }}>位置</Text>
                </Pressable>
              ))}

              {suggestions.categories.slice(0, 2).map((c) => (
                <Pressable
                  key={`c-${c.category}`}
                  onPress={() => {
                    router.push({ pathname: '/search', params: { q: c.category } });
                    setQ('');
                    setSuggestions(null);
                  }}
                  style={({ pressed }) => [styles.suggestRow, { opacity: pressed ? 0.6 : 1 }]}
                >
                  <Text style={{ fontSize: 15, color: p.text, flex: 1 }}>
                    所有「{c.category}」
                  </Text>
                  <Text style={{ fontSize: 11, color: p.textFaint }}>{c.c} 件</Text>
                </Pressable>
              ))}
            </View>
          ) : null}
        </View>

        {/* 离线/待同步状态：正常时不占位置 */}
        <View style={{ paddingHorizontal: 20, marginTop: 10 }}>
          <SyncBar dark={dark} onRetry={() => { sync().then(load); }} />
        </View>

        {error ? (
          <View style={{ marginHorizontal: 20, marginTop: 16, padding: 14, borderRadius: theme.radius.md, backgroundColor: dark ? '#3A1F1F' : '#FEF2F2' }}>
            <Text style={{ color: p.danger, fontSize: 13, lineHeight: 19 }}>{error}</Text>
            <Pressable onPress={load} style={{ marginTop: 8 }}>
              <Text style={{ color: p.danger, fontSize: 13, fontWeight: '600' }}>重试</Text>
            </Pressable>
          </View>
        ) : null}

        {/* 概览：三个数字，借出未还的能点进去 */}
        {stats && !loading ? (
          <View style={{ paddingHorizontal: 20, marginTop: 16 }}>
            <View style={[styles.statBar, { backgroundColor: p.card, borderColor: p.border }]}>
              <View style={styles.statCell}>
                <Text style={{ fontSize: 19, fontWeight: '700', color: p.text, fontVariant: ['tabular-nums'] }}>
                  {stats.items}
                </Text>
                <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 1 }}>件东西</Text>
              </View>
              <View style={[styles.statSep, { backgroundColor: p.border }]} />
              <View style={styles.statCell}>
                <Text style={{ fontSize: 19, fontWeight: '700', color: p.text, fontVariant: ['tabular-nums'] }}>
                  {stats.places}
                </Text>
                <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 1 }}>个位置</Text>
              </View>
              <View style={[styles.statSep, { backgroundColor: p.border }]} />
              <Pressable
                onPress={() => router.push('/settings')}
                disabled={stats.open_lends === 0}
                style={({ pressed }) => [styles.statCell, { opacity: pressed ? 0.6 : 1 }]}
              >
                <Text
                  style={{
                    fontSize: 19,
                    fontWeight: '700',
                    color: stats.open_lends > 0 ? p.warning : p.text,
                    fontVariant: ['tabular-nums'],
                  }}
                >
                  {stats.open_lends}
                </Text>
                <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 1 }}>借出未还</Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {/* 常用位置 */}
        <View style={{ marginTop: 26 }}>
          <View style={{ paddingHorizontal: 20 }}>
            <SectionTitle dark={dark}>常去的地方</SectionTitle>
          </View>
          {loading ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 20, gap: 10 }}>
              {[0, 1, 2, 3].map((i) => (
                <Skeleton key={i} width={104} height={120} radius={theme.radius.md} dark={dark} />
              ))}
            </ScrollView>
          ) : topPlaces.length === 0 ? (
            <View style={{ paddingHorizontal: 20 }}>
              <Pressable
                onPress={() => router.push('/places')}
                style={({ pressed }) => [
                  styles.newPlaceHint,
                  { borderColor: p.border, opacity: pressed ? 0.6 : 1 },
                ]}
              >
                <Text style={{ fontSize: 13, color: p.textMuted }}>+ 先建一个房间或柜子</Text>
              </Pressable>
            </View>
          ) : (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ paddingHorizontal: 20, gap: 10 }}
            >
              {topPlaces.map((pl) => (
                <PlaceCard
                  key={pl.id}
                  name={pl.name}
                  count={pl.item_count}
                  photo={pl.photo}
                  dark={dark}
                  onPress={() => router.push(`/place/${pl.id}`)}
                />
              ))}
            </ScrollView>
          )}
        </View>

        {/* 最近放进去 */}
        <View style={{ marginTop: 28, paddingHorizontal: 20 }}>
          <SectionTitle
            dark={dark}
            right={
              recent.length > 0 ? (
                <Pressable onPress={() => router.push({ pathname: '/search', params: { q: '' } })}>
                  <Text style={{ fontSize: 13, color: p.primary, fontWeight: '500' }}>全部</Text>
                </Pressable>
              ) : undefined
            }
          >
            刚放进去的
          </SectionTitle>

          {loading ? (
            <View style={styles.grid}>
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <View key={i} style={styles.gridItem}>
                  <Skeleton width="100%" height={0} radius={theme.radius.sm} dark={dark} style={{ aspectRatio: 1 }} />
                </View>
              ))}
            </View>
          ) : recent.length === 0 ? (
            <View style={{ paddingHorizontal: 20 }}>
              <EmptyState
                dark={dark}
                icon="📦"
                title="还什么都没放进去"
                hint="拍照最快，但也可以直接打字——随便选一个开始"
              />
              <View style={{ flexDirection: 'row', gap: 10, marginTop: 4 }}>
                <PrimaryButton
                  label="📷 拍一张"
                  onPress={() => router.push('/scan')}
                  dark={dark}
                  style={{ flex: 1 }}
                />
                <GhostButton
                  label="✏️ 打字录入"
                  onPress={() => router.push('/add-text')}
                  dark={dark}
                  style={{ flex: 1 }}
                />
              </View>
            </View>
          ) : (
            <View style={styles.grid}>
              {recent.map((it) => (
                <View key={it.id} style={styles.gridItem}>
                  <ItemCard item={it} dark={dark} onPress={() => router.push(`/item/${it.id}`)} />
                </View>
              ))}
            </View>
          )}
        </View>
      </ScrollView>

      {/* 底部主操作：拍照和打字并列，不强迫用户先拍照 */}
      <View style={styles.fabWrap} pointerEvents="box-none">
        <View
          style={[
            styles.fabGroup,
            { backgroundColor: p.card, borderColor: p.border, shadowColor: '#1C1917' },
          ]}
        >
          <Pressable
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              router.push('/add-text');
            }}
            style={({ pressed }) => [
              styles.fabSecondary,
              { opacity: pressed ? 0.6 : 1 },
            ]}
            accessibilityRole="button"
            accessibilityLabel="手动输入"
          >
            <Text style={{ fontSize: 17 }}>✏️</Text>
            <Text style={{ color: p.text, fontSize: 14, fontWeight: '500', marginLeft: 6 }}>打字</Text>
          </Pressable>

          <View style={{ width: StyleSheet.hairlineWidth, height: 26, backgroundColor: p.border }} />

          <Pressable
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
              router.push('/scan');
            }}
            style={({ pressed }) => [
              styles.fabPrimary,
              {
                backgroundColor: p.primary,
                transform: [{ scale: pressed ? 0.95 : 1 }],
              },
            ]}
            accessibilityRole="button"
            accessibilityLabel="拍照入库"
          >
            <Text style={{ fontSize: 17 }}>📷</Text>
            <Text style={{ color: '#FFF', fontSize: 14, fontWeight: '600', marginLeft: 6 }}>拍照</Text>
          </Pressable>
        </View>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  searchBar: {
    height: 54,
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 15,
    shadowOpacity: 0.05,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
  },
  suggestBox: {
    marginTop: 6,
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    shadowOpacity: 0.1,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
  },
  suggestRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 15,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: 'rgba(0,0,0,0.05)',
  },
  statBar: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: theme.radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 12,
  },
  statCell: {
    flex: 1,
    alignItems: 'center',
  },
  statSep: {
    width: StyleSheet.hairlineWidth,
    height: 26,
  },
  newPlaceHint: {
    height: 64,
    borderRadius: theme.radius.md,
    borderWidth: 1,
    borderStyle: 'dashed',
    alignItems: 'center',
    justifyContent: 'center',
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginHorizontal: -4.5,
  },
  gridItem: {
    width: '33.333%',
    paddingHorizontal: 4.5,
    marginBottom: 9,
  },
  fabWrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 26,
    alignItems: 'center',
  },
  fabGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: theme.radius.full,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 6,
    paddingVertical: 6,
    gap: 4,
    shadowOpacity: 0.16,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
  },
  fabSecondary: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 44,
    paddingHorizontal: 18,
    borderRadius: theme.radius.full,
  },
  fabPrimary: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 44,
    paddingHorizontal: 22,
    borderRadius: theme.radius.full,
  },
});
