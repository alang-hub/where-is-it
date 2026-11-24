import React, { useCallback, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  Pressable,
  StyleSheet,
  useColorScheme,
  ActivityIndicator,
} from 'react-native';
import { useRouter, useFocusEffect } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { theme, palette } from './src/theme';
import { EmptyState, SectionTitle, GhostButton } from './src/components/ui';
import { api } from './src/api';

interface Insights {
  total_items: number;
  ai_assisted: number;
  ai_accepted: number;
  ai_edited: number;
  acceptance_rate: number | null;
  corrections: {
    ai_name: string | null;
    final_name: string | null;
    ai_category: string | null;
    final_category: string | null;
    created_at: number;
  }[];
  category_confusion: { ai_category: string; final_category: string; n: number }[];
}

function relTime(ts: number): string {
  const d = Math.floor((Date.now() - ts) / 86_400_000);
  if (d === 0) return '今天';
  if (d === 1) return '昨天';
  if (d < 30) return `${d} 天前`;
  return `${Math.floor(d / 30)} 个月前`;
}

/**
 * AI 洞察
 *
 * 这个页面的目的不是"炫数据"，而是回答一个实际问题：
 * 「AI 到底靠不靠谱，我该不该继续用它？」
 *
 * 所以重点展示：
 *  - 识别后没改就收下的比例（真实准确率）
 *  - 具体错在哪（哪些分类总认错，认成了什么）
 *  - 最近学到什么（纠错样本）
 */
export default function AiInsightsScreen() {
  const dark = useColorScheme() === 'dark';
  const p = palette(dark);
  const router = useRouter();

  const [data, setData] = useState<Insights | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    setErr(null);
    setLoading(true);
    try {
      const r = await api.aiInsights();
      setData(r);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '加载失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  const rate = data?.acceptance_rate ?? null;

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: p.bg }} edges={['top']}>
      <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 8 }}>
        <Pressable onPress={() => router.back()} hitSlop={12} style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}>
          <Text style={{ fontSize: 22, color: p.text }}>‹</Text>
        </Pressable>
        <Text style={{ fontSize: 17, fontWeight: '600', color: p.text, marginLeft: 6 }}>AI 学得怎么样</Text>
      </View>

      <ScrollView contentContainerStyle={{ paddingBottom: 40 }}>
        {loading ? (
          <View style={{ alignItems: 'center', paddingVertical: 60 }}>
            <ActivityIndicator color={p.primary} />
          </View>
        ) : err ? (
          <View style={{ paddingHorizontal: 20, marginTop: 20 }}>
            <Text style={{ color: p.danger, fontSize: 14 }}>{err}</Text>
            <GhostButton label="重试" onPress={load} dark={dark} style={{ marginTop: 12, alignSelf: 'flex-start' }} />
          </View>
        ) : !data || data.ai_assisted === 0 ? (
          <EmptyState
            dark={dark}
            icon="🤖"
            title="还没有 AI 识别的记录"
            hint="用相机拍几次抽屉，AI 会让你修改它的建议。改得越多，这里的数据越有意义。"
          />
        ) : (
          <>
            {/* 核心数字 */}
            <View style={{ paddingHorizontal: 20, marginTop: 8 }}>
              <View style={[styles.heroCard, { backgroundColor: p.card, borderColor: p.border }]}>
                <Text style={{ fontSize: 12, color: p.textMuted, letterSpacing: 0.3 }}>没改就收下的比例</Text>
                <View style={{ flexDirection: 'row', alignItems: 'flex-end', marginTop: 6 }}>
                  <Text
                    style={{
                      fontSize: 44,
                      fontWeight: '700',
                      color: rate !== null && rate >= 0.7 ? p.success : rate !== null && rate >= 0.4 ? p.warning : p.danger,
                      letterSpacing: -1.5,
                      fontVariant: ['tabular-nums'],
                    }}
                  >
                    {rate !== null ? Math.round(rate * 100) : '—'}
                  </Text>
                  <Text style={{ fontSize: 18, color: p.textMuted, marginBottom: 8, marginLeft: 2 }}>%</Text>
                </View>
                <Text style={{ fontSize: 12, color: p.textMuted, marginTop: 6, lineHeight: 18 }}>
                  AI 一共参与识别 {data.ai_assisted} 件，其中 {data.ai_accepted} 件你直接接受了，{data.ai_edited} 件你改过。
                </Text>
              </View>
            </View>

            {/* 分类混淆 */}
            {data.category_confusion.length > 0 ? (
              <View style={{ paddingHorizontal: 20, marginTop: 26 }}>
                <SectionTitle dark={dark}>它总把什么认错</SectionTitle>
                <View style={[styles.card, { backgroundColor: p.card, borderColor: p.border }]}>
                  {data.category_confusion.slice(0, 8).map((c, i) => (
                    <View
                      key={`${c.ai_category}-${c.final_category}-${i}`}
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        padding: 13,
                        borderTopWidth: i === 0 ? 0 : StyleSheet.hairlineWidth,
                        borderTopColor: p.border,
                      }}
                    >
                      <Text style={{ fontSize: 13, color: p.textMuted }} numberOfLines={1}>
                        {c.ai_category}
                      </Text>
                      <Text style={{ fontSize: 13, color: p.textFaint, marginHorizontal: 7 }}>→</Text>
                      <Text style={{ fontSize: 13, color: p.text, flex: 1 }} numberOfLines={1}>
                        {c.final_category}
                      </Text>
                      <Text style={{ fontSize: 12, color: p.textMuted, fontVariant: ['tabular-nums'] }}>
                        {c.n} 次
                      </Text>
                    </View>
                  ))}
                </View>
                <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 8, lineHeight: 17 }}>
                  这些改法已经作为示例喂给了识别提示词。理论上同类错误会越来越少。
                </Text>
              </View>
            ) : null}

            {/* 最近纠错 */}
            {data.corrections.length > 0 ? (
              <View style={{ paddingHorizontal: 20, marginTop: 26 }}>
                <SectionTitle dark={dark}>最近学到的</SectionTitle>
                <View style={[styles.card, { backgroundColor: p.card, borderColor: p.border }]}>
                  {data.corrections.slice(0, 12).map((c, i) => (
                    <View
                      key={i}
                      style={{
                        padding: 13,
                        borderTopWidth: i === 0 ? 0 : StyleSheet.hairlineWidth,
                        borderTopColor: p.border,
                      }}
                    >
                      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                        <Text
                          style={{ fontSize: 13, color: p.textFaint, flex: 1 }}
                          numberOfLines={1}
                          // 原来的（AI 给的）用删除线感传达"这是错的"
                        >
                          {c.ai_name ?? '—'}
                        </Text>
                        <Text style={{ fontSize: 11, color: p.textMuted, marginLeft: 8 }}>{relTime(c.created_at)}</Text>
                      </View>
                      <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 3 }}>
                        <Text style={{ fontSize: 13, color: p.success, marginRight: 6 }}>→</Text>
                        <Text style={{ fontSize: 14, color: p.text, fontWeight: '500', flex: 1 }} numberOfLines={1}>
                          {c.final_name ?? '—'}
                        </Text>
                        {c.ai_category !== c.final_category && c.final_category ? (
                          <Text style={{ fontSize: 11, color: p.warning }}>{c.final_category}</Text>
                        ) : null}
                      </View>
                    </View>
                  ))}
                </View>
              </View>
            ) : null}

            {/* 说明 */}
            <View style={{ paddingHorizontal: 20, marginTop: 28 }}>
              <View style={[styles.noteBox, { backgroundColor: dark ? '#2A251D' : '#F5F1EB' }]}>
                <Text style={{ fontSize: 12, color: p.textMuted, lineHeight: 19 }}>
                  这套机制的工作方式：每次你改动 AI 的建议，系统记下「它说了什么、你改成了什么」。
                  下次识别时，最近 12 条会作为示例注入提示词。所以用得越多，它越贴合你家的叫法。
                  {'\n\n'}
                  全部在本地完成，不额外花钱。
                </Text>
              </View>
            </View>
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  heroCard: {
    borderRadius: theme.radius.xl,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 20,
  },
  card: {
    borderRadius: theme.radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  noteBox: {
    borderRadius: theme.radius.md,
    padding: 14,
  },
});
