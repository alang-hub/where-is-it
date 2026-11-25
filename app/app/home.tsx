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
  ActivityIndicator,
} from 'react-native';
import { useRouter, useFocusEffect } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { theme, palette } from './src/theme';
import { PlaceCard } from './src/components/ItemCard';
import { ItemRow } from './src/components/ItemRow';
import { EmptyState, Skeleton, SectionTitle, PrimaryButton, GhostButton } from './src/components/ui';
import { SyncBar } from './src/components/SyncBar';
import { TabBar } from './src/components/TabBar';
import { api, type Item, type PlaceNode } from './src/api';
import { useSync } from './src/sync';

/**
 * 首页
 *
 * 信息层级按「打开 App 最可能想干什么」排：
 *   ① 问一句（搜索 / AI 对话）—— 找已有的东西
 *   ② 记一笔（打字 + 拍照）—— 放新的东西
 *   ③ 浏览（位置、全部记录）—— 没有明确目标时的兜底
 *
 * 全部记录按时间倒序铺开，缩略图 + 名字 + 位置三件套，
 * 行尾 ⋯ 就地改/换图/删——录错了不用绕去详情页。
 */
export default function HomeScreen() {
  const dark = useColorScheme() === 'dark';
  const p = palette(dark);
  const router = useRouter();
  const { loadItems, loadPlaces, sync } = useSync();

  const [tree, setTree] = useState<PlaceNode[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 翻页专用的错误：和顶部 error 分开，因为它要显示在列表底部 */
  const [moreError, setMoreError] = useState<string | null>(null);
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

  /**
   * 请求代号：刷新/重进页面时 +1，作废在途的 load 和 loadMore。
   * 二者都会 setCursor，交叠时旧请求用旧游标覆盖新游标会漏段/重复请求。
   */
  const genRef = useRef(0);

  useEffect(() => {
    const text = q.trim();
    if (text.length === 0) {
      setSuggestions(null);
      return;
    }
    // 输入框变化后，旧请求可能还在路上：它回来时不能再把
    // 上一次关键词的候选显示在当前输入下（看着像搜错了）。
    let alive = true;
    if (suggestTimer.current) clearTimeout(suggestTimer.current);
    suggestTimer.current = setTimeout(async () => {
      try {
        const r = await api.suggest(text);
        if (alive) setSuggestions(r);
      } catch {
        if (alive) setSuggestions(null);
      }
    }, 300);
    return () => {
      alive = false;
      if (suggestTimer.current) clearTimeout(suggestTimer.current);
    };
  }, [q]);

  const load = useCallback(async (resetPage = false) => {
    const myGen = ++genRef.current;
    setError(null);
    // 下拉刷新/切页回来都是全新加载，底部那条旧的翻页错误该清掉
    setMoreError(null);
    try {
      // 在线优先，失败自动回落本地缓存。
      // 这里只要一次 items 请求：缓存层和列表用的是同一份数据，
      // 之前 loadItems 和 api.items 各发一次，等于每次进首页双倍流量。
      const [treeData, page, st] = await Promise.all([
        loadPlaces(),
        api.items({ limit: 30 }).catch(() => null),
        api.stats().catch(() => null),
      ]);
      if (myGen !== genRef.current) return; // 已经被更新的一次加载取代

      setTree(treeData);
      if (page) {
        setItems(page.items);
        setCursor(page.next_cursor);
      } else {
        // 接口不通 → 走本地缓存，至少还能看见东西在哪
        const cached = await loadItems({ limit: 30 });
        if (myGen !== genRef.current) return;
        setItems(cached.items);
        setCursor(null);
      }
      if (st) setStats({ items: st.items, places: st.places, open_lends: st.open_lends });
    } catch (e) {
      if (myGen !== genRef.current) return;
      setError(e instanceof Error ? e.message : '加载失败');
    } finally {
      if (myGen === genRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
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
    try {
      await sync();
      await load();
    } catch (e) {
      // sync() 期间可能 401 跳登录、或网络彻底不通。
      // 不能让它变成未处理的 Promise 异常，也不该把用户困在刷新态。
      if (e instanceof Error && e.message) setError(e.message);
    } finally {
      // refreshing 必须在自己的 finally 里清，不能依赖 load() 内的代号判断：
      // 下拉刷新期间切走再切回，useFocusEffect 会触发新的 load() 让 genRef 递增，
      // 旧 load() 的 finally 被跳过，RefreshControl 就永远转圈。
      setRefreshing(false);
    }
  }

  async function loadMore() {
    if (!cursor || loadingMore) return;
    const myGen = genRef.current; // 记住这次翻页基于哪一代列表
    setLoadingMore(true);
    try {
      const r = await api.items({ limit: 30, cursor });
      // 期间刷新/切页了：这次翻页属于旧列表，整批丢弃
      if (myGen !== genRef.current) return;
      setItems((prev) => {
        // 服务端可能因为别人的改动返回重复项，按 id 去重
        const seen = new Set(prev.map((x) => x.id));
        return [...prev, ...r.items.filter((x) => !seen.has(x.id))];
      });
      setCursor(r.next_cursor);
    } catch (e) {
      if (myGen !== genRef.current) return;
      /*
        翻页失败要让人看见，不能默默吞掉。

        之前这里是空 catch，于是两种情况在界面上完全一样：
          · 真的没有更早的记录了
          · 游标坏了 / 网络断了，其实还有很多
        用户会以为库就这么多东西，然后放弃往下翻。

        这里清掉游标并提示一句：清掉是为了避免他反复点同一个坏游标。
      */
      setCursor(null);
      const msg = e instanceof Error ? e.message : '没能加载更早的记录';
      // 显示在按钮原地，不要写到页面顶部的 error 里——
      // 用户这时已经在列表底部，顶部那条他根本看不到。
      setMoreError(msg);
    } finally {
      if (myGen === genRef.current) setLoadingMore(false);
    }
  }

  function submitSearch() {
    const text = q.trim();
    if (!text) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    // 搜索框问的是「东西在哪」，这正好是 AI 对话最擅长的事，
    // 直接带去对话页，问完还能接着追问
    router.push({ pathname: '/chat', params: { q: text } });
    setQ('');
  }

  // 首页只展示顶层位置（家/房间），深入靠点击
  const topPlaces = tree.slice(0, 8);

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: p.bg }} edges={['top']}>
      <ScrollView
        contentContainerStyle={{ paddingBottom: 170 }}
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
                accessibilityLabel="设置"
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
                    router.push({ pathname: '/chat', params: { q: name } });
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
                    router.push({ pathname: '/chat', params: { q: c.category } });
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
          <SyncBar
            dark={dark}
            onRetry={() => {
              sync()
                .then(() => load())
                .catch((e) => setError(e instanceof Error ? e.message : '同步没成功，稍后再试'));
            }}
          />
        </View>

        {error ? (
          <View style={{ marginHorizontal: 20, marginTop: 16, padding: 14, borderRadius: theme.radius.md, backgroundColor: dark ? '#3A1F1F' : '#FEF2F2' }}>
            <Text style={{ color: p.danger, fontSize: 13, lineHeight: 19 }}>{error}</Text>
            <Pressable onPress={() => load()} style={{ marginTop: 8 }}>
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
                onPress={() => router.push('/settings')}
                style={({ pressed }) => [
                  styles.newPlaceHint,
                  { borderColor: p.border, opacity: pressed ? 0.6 : 1 },
                ]}
              >
                <Text style={{ fontSize: 13, color: p.textMuted }}>+ 先在设置里建一个房间</Text>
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

        {/* 全部记录：时间倒序，缩略图 + 名字 + 位置 */}
        <View style={{ marginTop: 28, paddingHorizontal: 20 }}>
          <SectionTitle
            dark={dark}
            right={
              items.length > 0 ? (
                <Text style={{ fontSize: 12, color: p.textMuted }}>
                  {items.length} 条
                </Text>
              ) : undefined
            }
          >
            全部记录
          </SectionTitle>

          {loading ? (
            <View style={{ gap: 9 }}>
              {[0, 1, 2, 3].map((i) => (
                <Skeleton key={i} width="100%" height={82} radius={theme.radius.md} dark={dark} />
              ))}
            </View>
          ) : items.length === 0 ? (
            <View>
              <EmptyState
                dark={dark}
                icon="📦"
                title="还什么都没放进去"
                hint="先打字写清楚是什么、放哪里，再拍一张照片留底"
              />
              <View style={{ flexDirection: 'row', gap: 10, marginTop: 4 }}>
                <PrimaryButton
                  label="✏️ 打字录入"
                  onPress={() => router.push('/add-text')}
                  dark={dark}
                  style={{ flex: 1 }}
                />
                <GhostButton
                  label="📷 拍照识别"
                  onPress={() => router.push('/scan')}
                  dark={dark}
                  style={{ flex: 1 }}
                />
              </View>
            </View>
          ) : (
            <View style={{ gap: 9 }}>
              {items.map((it) => (
                <ItemRow
                  key={it.id}
                  item={it}
                  dark={dark}
                  onPress={() => router.push(`/item/${it.id}`)}
                  onChanged={(next) =>
                    setItems((prev) => prev.map((x) => (x.id === next.id ? next : x)))
                  }
                  onDeleted={(id) => setItems((prev) => prev.filter((x) => x.id !== id))}
                />
              ))}

              {/* 继续往下翻 */}
              {cursor ? (
                <Pressable
                  onPress={loadMore}
                  disabled={loadingMore}
                  style={({ pressed }) => [
                    styles.moreBtn,
                    { borderColor: p.border, opacity: pressed ? 0.6 : 1 },
                  ]}
                >
                  {loadingMore ? (
                    <ActivityIndicator size="small" color={p.primary} />
                  ) : (
                    <Text style={{ fontSize: 13, color: p.textMuted }}>看更早的记录</Text>
                  )}
                </Pressable>
              ) : null}

              {/*
                翻页失败时在按钮原地给一句提示。
                顶部的 error 条在页面最上面，而用户这时已经滚到底部了，
                写在那里等于没写。
              */}
              {moreError ? (
                <Pressable
                  onPress={() => {
                    setMoreError(null);
                    void load(true);
                  }}
                  style={({ pressed }) => [styles.moreBtn, { borderColor: p.border, opacity: pressed ? 0.6 : 1 }]}
                >
                  <Text style={{ fontSize: 12, color: p.danger, textAlign: 'center', lineHeight: 18 }}>
                    {moreError}
                    {'\n'}点这里从头重新加载
                  </Text>
                </Pressable>
              ) : null}
            </View>
          )}
        </View>
      </ScrollView>

      {/* 底部主操作：默认先打字，拍照识别放次要位置 */}
      <View style={styles.fabWrap} pointerEvents="box-none">
        <View
          style={[
            styles.fabGroup,
            { backgroundColor: p.card, borderColor: p.border, shadowColor: '#1C1917' },
          ]}
        >
          <Pressable
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
              router.push('/add-text');
            }}
            style={({ pressed }) => [
              styles.fabPrimary,
              {
                backgroundColor: p.primary,
                transform: [{ scale: pressed ? 0.95 : 1 }],
              },
            ]}
            accessibilityRole="button"
            accessibilityLabel="打字录入"
          >
            <Text style={{ fontSize: 17 }}>✏️</Text>
            <Text style={{ color: '#FFF', fontSize: 14, fontWeight: '600', marginLeft: 6 }}>录入</Text>
          </Pressable>

          <View style={{ width: StyleSheet.hairlineWidth, height: 26, backgroundColor: p.border }} />

          <Pressable
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              router.push('/scan');
            }}
            style={({ pressed }) => [
              styles.fabSecondary,
              { opacity: pressed ? 0.6 : 1 },
            ]}
            accessibilityRole="button"
            accessibilityLabel="拍照识别"
          >
            <Text style={{ fontSize: 17 }}>📷</Text>
            <Text style={{ color: p.text, fontSize: 14, fontWeight: '500', marginLeft: 6 }}>拍照识别</Text>
          </Pressable>
        </View>
      </View>

      <TabBar active="home" dark={dark} />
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
  moreBtn: {
    height: 46,
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderStyle: 'dashed',
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 2,
  },
  fabWrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 78,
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
