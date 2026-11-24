import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  TextInput,
  ScrollView,
  Pressable,
  StyleSheet,
  useColorScheme,
  ActivityIndicator,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { theme, palette } from './src/theme';
import { ItemCard, LocationBanner } from './src/components/ItemCard';
import { EmptyState, Skeleton } from './src/components/ui';
import { api, type Item } from './src/api';

/**
 * 问答页
 *
 * 回答用大字号直接说出「在哪」，下面才是命中卡片。
 * 用户九成情况下看完第一行就够了，不用再往下扫。
 */
export default function SearchScreen() {
  const dark = useColorScheme() === 'dark';
  const p = palette(dark);
  const router = useRouter();
  const params = useLocalSearchParams<{ q?: string }>();

  const [input, setInput] = useState(params.q ?? '');
  const [asked, setAsked] = useState(params.q ?? '');
  const [answer, setAnswer] = useState<string | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [suggestions, setSuggestions] = useState<Item[]>([]);
  const [degraded, setDegraded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [plainList, setPlainList] = useState(false);

  const ask = useCallback(async (question: string) => {
    setLoading(true);
    setErr(null);
    setAnswer(null);
    setItems([]);
    setSuggestions([]);
    setPlainList(false);

    // 空问题 = 浏览全部
    if (!question.trim()) {
      try {
        const r = await api.items({ limit: 60 });
        setItems(r.items);
        setPlainList(true);
      } catch (e) {
        setErr(e instanceof Error ? e.message : '加载失败');
      } finally {
        setLoading(false);
      }
      return;
    }

    try {
      const r = await api.ask(question);
      setAnswer(r.answer);
      setItems(r.items ?? []);
      setSuggestions(r.suggestions ?? []);
      setDegraded(!!r.degraded);
    } catch (e) {
      // 问答接口失败时，退回普通搜索，保证还能找到东西
      try {
        const r = await api.items({ q: question, limit: 60 });
        setItems(r.items);
        setPlainList(true);
        setAnswer(r.items.length > 0 ? null : '没找到。要不换个说法？');
      } catch (e2) {
        setErr(e2 instanceof Error ? e2.message : '搜索失败');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (params.q !== undefined) {
      setAsked(params.q);
      setInput(params.q);
      ask(params.q);
    }
  }, [params.q, ask]);

  function submit() {
    const t = input.trim();
    setAsked(t);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    ask(t);
  }

  const showCards = items.length > 0;
  const topItem = items[0];

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: p.bg }} edges={['top']}>
      {/* 搜索栏 */}
      <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 8, gap: 10 }}>
        <Pressable onPress={() => router.back()} hitSlop={12} style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}>
          <Text style={{ fontSize: 22, color: p.text }}>‹</Text>
        </Pressable>

        <View
          style={[
            styles.searchBar,
            { backgroundColor: p.card, borderColor: p.border },
          ]}
        >
          <TextInput
            value={input}
            onChangeText={setInput}
            placeholder="问一句，比如「我的护照在哪」"
            placeholderTextColor={p.textMuted}
            style={{ flex: 1, fontSize: 15, color: p.text, paddingVertical: 0 }}
            returnKeyType="search"
            onSubmitEditing={submit}
            autoFocus={!params.q}
          />
          {input.trim() ? (
            <Pressable onPress={submit} hitSlop={10}>
              <Text style={{ fontSize: 13, fontWeight: '600', color: p.primary }}>问</Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      <ScrollView contentContainerStyle={{ paddingBottom: 40 }} keyboardShouldPersistTaps="handled">
        {loading ? (
          <View style={{ padding: 20, gap: 12 }}>
            <Skeleton width="80%" height={22} dark={dark} />
            <Skeleton width="55%" height={22} dark={dark} />
            <Skeleton width="100%" height={88} radius={theme.radius.lg} dark={dark} style={{ marginTop: 12 }} />
            <View style={{ flexDirection: 'row', gap: 9, marginTop: 8 }}>
              {[0, 1, 2].map((i) => (
                <View key={i} style={{ flex: 1 }}>
                  <Skeleton width="100%" height={0} radius={theme.radius.sm} dark={dark} style={{ aspectRatio: 1 }} />
                </View>
              ))}
            </View>
          </View>
        ) : err ? (
          <View style={{ padding: 20 }}>
            <Text style={{ color: p.danger, fontSize: 14, lineHeight: 21 }}>{err}</Text>
            <Pressable onPress={submit} style={{ marginTop: 12 }}>
              <Text style={{ color: p.primary, fontSize: 14, fontWeight: '600' }}>重试</Text>
            </Pressable>
          </View>
        ) : (
          <>
            {/* 回答：大字号，一眼看完 */}
            {answer ? (
              <View style={{ paddingHorizontal: 20, paddingTop: 10 }}>
                <Text style={{ fontSize: 18, lineHeight: 27, color: p.text, fontWeight: '500' }}>
                  {answer}
                </Text>
                {degraded ? (
                  <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 8 }}>
                    （AI 暂时不可用，这是关键词检索的结果）
                  </Text>
                ) : null}
              </View>
            ) : null}

            {/* 最匹配那件的位置大卡 */}
            {topItem && topItem.place_chain.length > 0 ? (
              <View style={{ paddingHorizontal: 20, marginTop: 16 }}>
                <LocationBanner
                  chain={topItem.place_chain}
                  photo={null}
                  dark={dark}
                  onPress={() => router.push(`/item/${topItem.id}`)}
                />
              </View>
            ) : null}

            {/* 命中卡片 */}
            {showCards ? (
              <View style={{ paddingHorizontal: 20, marginTop: 22 }}>
                <Text style={{ fontSize: 13, fontWeight: '600', color: p.textMuted, marginBottom: 10 }}>
                  {plainList ? `共 ${items.length} 件` : `找到 ${items.length} 件`}
                </Text>
                <View style={styles.grid}>
                  {items.map((it) => (
                    <View key={it.id} style={styles.gridItem}>
                      <ItemCard item={it} dark={dark} onPress={() => router.push(`/item/${it.id}`)} />
                    </View>
                  ))}
                </View>
              </View>
            ) : null}

            {/* 兜底：给几张照片让人眼认，比一句「没找到」有用得多 */}
            {!showCards && suggestions.length > 0 ? (
              <View style={{ paddingHorizontal: 20, marginTop: 22 }}>
                <Text style={{ fontSize: 13, fontWeight: '600', color: p.textMuted, marginBottom: 10 }}>
                  这几个像吗
                </Text>
                <View style={styles.grid}>
                  {suggestions.map((it) => (
                    <View key={it.id} style={styles.gridItem}>
                      <ItemCard item={it} dark={dark} onPress={() => router.push(`/item/${it.id}`)} />
                    </View>
                  ))}
                </View>
              </View>
            ) : null}

            {!showCards && !suggestions.length && !answer && !loading ? (
              <EmptyState
                dark={dark}
                icon="🔍"
                title="没找到"
                hint="换个说法试试，比如只说关键特征：颜色、用途、大致在哪"
              />
            ) : null}
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  searchBar: {
    flex: 1,
    height: 44,
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 13,
  },
  grid: { flexDirection: 'row', flexWrap: 'wrap', marginHorizontal: -4.5 },
  gridItem: { width: '33.333%', paddingHorizontal: 4.5, marginBottom: 9 },
});
