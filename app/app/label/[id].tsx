import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  Pressable,
  StyleSheet,
  useColorScheme,
  ActivityIndicator,
  Alert,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { theme, palette } from '../src/theme';
import { PlaceLabel } from '../src/components/PlaceLabel';
import { EmptyState, PrimaryButton, GhostButton, SectionTitle } from '../src/components/ui';
import { api } from '../src/api';

interface LabelData {
  place_id: string;
  name: string;
  path: string;
  payload: string;
  short_code: string;
  item_count: number;
}

/**
 * 贴纸页
 *
 * 给一个位置生成二维码贴纸。可以只生成单个，
 * 也可以把整个房间的容器一次性生成，打印成一页剪开贴。
 *
 * 说明：真正的「打印」交给系统（截图 / 分享到打印 App）。
 * 不做内嵌打印，因为 TrollStore 环境下打印对话框不稳定，
 * 而且直接截图贴到 Word 里排版更自由。
 */
export default function LabelScreen() {
  const dark = useColorScheme() === 'dark';
  const p = palette(dark);
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id?: string }>();

  const [labels, setLabels] = useState<LabelData[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [includeDescendants, setIncludeDescendants] = useState(true);
  const genRef = useRef(0);

  const load = useCallback(async () => {
    if (!id) return;
    // 快速反复切换「含子容器」时，只认最后一次的结果
    const gen = ++genRef.current;
    setErr(null);
    setLoading(true);
    try {
      const base = await api.placeLabel(id);
      if (gen !== genRef.current) return;
      const list: LabelData[] = [base];

      if (includeDescendants) {
        // 取该位置下所有子容器，一并生成贴纸
        const tree = await api.placeTree();
        if (gen !== genRef.current) return;
        const collect = (nodes: typeof tree.tree, under: string, acc: LabelData[]) => {
          for (const n of nodes) {
            if (n.id === under) {
              const walk = (children: typeof nodes) => {
                for (const c of children) {
                  acc.push({
                    place_id: c.id,
                    name: c.name,
                    path: '',
                    payload: `whereisit://place/${c.id}`,
                    short_code: c.id.replace(/^pl_/, ''),
                    item_count: c.item_count,
                  });
                  walk(c.children);
                }
              };
              walk(n.children);
            } else {
              collect(n.children, under, acc);
            }
          }
        };
        collect(tree.tree, id, list);

        // 补全子容器的完整路径
        if (list.length > 1) {
          const full = await api.placeLabels(list.map((l) => l.place_id));
          if (gen !== genRef.current) return;
          const byId = new Map(full.labels.map((l) => [l.place_id, l]));
          setLabels(list.map((l) => byId.get(l.place_id) ?? l));
          setLoading(false);
          return;
        }
      }

      if (gen !== genRef.current) return;
      setLabels(list);
    } catch (e) {
      if (gen !== genRef.current) return;
      setErr(e instanceof Error ? e.message : '生成贴纸失败');
    } finally {
      if (gen === genRef.current) setLoading(false);
    }
  }, [id, includeDescendants]);

  useEffect(() => {
    load();
  }, [load]);

  function showPrintTip() {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    Alert.alert(
      '怎么打印',
      '1. 截图这一页（或长截图）\n2. 贴到 Word / 备忘录里排好\n3. 打印后剪开，用透明胶贴在盒子正面\n\n建议每个贴纸不小于 4cm×4cm，手机扫得动。',
      [{ text: '知道了' }],
    );
  }

  if (!id) {
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: p.bg }} edges={['top']}>
        <EmptyState dark={dark} icon="🏷️" title="先从位置页进来说" />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: p.bg }} edges={['top']}>
      <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 8 }}>
        <Pressable onPress={() => router.back()} hitSlop={12} style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}>
          <Text style={{ fontSize: 22, color: p.text }}>‹</Text>
        </Pressable>
        <Text style={{ fontSize: 17, fontWeight: '600', color: p.text, marginLeft: 6 }}>位置贴纸</Text>
      </View>

      <ScrollView contentContainerStyle={{ padding: 20, paddingBottom: 40 }}>
        <Text style={{ fontSize: 13, color: p.textMuted, lineHeight: 20 }}>
          打印出来贴在盒子或抽屉上。以后不用打开 App 翻，扫码直接进到这个容器里看有什么。
        </Text>

        <View style={{ flexDirection: 'row', gap: 8, marginTop: 14 }}>
          <GhostButton
            label={includeDescendants ? '含子容器 ✓' : '仅这一个'}
            onPress={() => setIncludeDescendants((v) => !v)}
            dark={dark}
            style={{ flex: 1 }}
          />
          <GhostButton label="怎么打印" onPress={showPrintTip} dark={dark} style={{ flex: 1 }} />
        </View>

        {loading ? (
          <View style={{ alignItems: 'center', paddingVertical: 50 }}>
            <ActivityIndicator color={p.primary} />
          </View>
        ) : err ? (
          <Text style={{ color: p.danger, fontSize: 14, marginTop: 20, lineHeight: 21 }}>{err}</Text>
        ) : labels.length === 0 ? (
          <EmptyState dark={dark} icon="🏷️" title="没有可生成的贴纸" hint="这个位置下还没有容器" />
        ) : (
          <>
            <View style={{ marginTop: 20 }}>
              <SectionTitle dark={dark}>
                {labels.length > 1 ? `${labels.length} 张贴纸` : '一张贴纸'}
              </SectionTitle>
              <View style={styles.grid}>
                {labels.map((l) => (
                  <View key={l.place_id} style={{ marginBottom: 12 }}>
                    <PlaceLabel
                      name={l.name}
                      path={l.path}
                      payload={l.payload}
                      shortCode={l.short_code}
                      itemCount={l.item_count}
                      size={120}
                    />
                  </View>
                ))}
              </View>
            </View>

            <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 16, lineHeight: 17 }}>
              提示：扫码需要 App 已安装。关掉 App 时扫也能唤起。
              贴纸上的 #短码 是备用方案，手动搜这个码也能定位。
            </Text>
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
});
