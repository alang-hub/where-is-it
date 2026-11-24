import React, { useCallback, useRef, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  Pressable,
  StyleSheet,
  useColorScheme,
  ActivityIndicator,
  Linking,
} from 'react-native';
import { useRouter, useFocusEffect } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { theme, palette } from './src/theme';
import { ItemCard } from './src/components/ItemCard';
import { EmptyState, GhostButton, SectionTitle } from './src/components/ui';
import { api, getServerConfig, type Item } from './src/api';

type StaleItem = Item & { idle_days: number | null };

/**
 * 超期未动
 *
 * 一年没碰过的东西，大概率你已经忘了它在。
 * 这个页面是断舍离的入口，不是「所有物品」列表。
 */
export default function StaleScreen() {
  const dark = useColorScheme() === 'dark';
  const p = palette(dark);
  const router = useRouter();

  const [items, setItems] = useState<StaleItem[]>([]);
  const [days, setDays] = useState(365);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const genRef = useRef(0);

  const load = useCallback(async (d: number) => {
    // 快速连点「半年/一年/两年」时，只认最后一次的结果
    const gen = ++genRef.current;
    setErr(null);
    setLoading(true);
    try {
      const r = await api.staleItems(d, 100);
      if (gen !== genRef.current) return;
      setItems(r.items);
    } catch (e) {
      if (gen !== genRef.current) return;
      setErr(e instanceof Error ? e.message : '加载失败');
    } finally {
      if (gen === genRef.current) setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      load(days);
    }, [load, days]),
  );

  const options = [
    { d: 180, label: '半年' },
    { d: 365, label: '一年' },
    { d: 730, label: '两年' },
  ];

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: p.bg }} edges={['top']}>
      <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 8 }}>
        <Pressable onPress={() => router.back()} hitSlop={12} style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}>
          <Text style={{ fontSize: 22, color: p.text }}>‹</Text>
        </Pressable>
        <Text style={{ fontSize: 17, fontWeight: '600', color: p.text, marginLeft: 6 }}>长期没动过</Text>
      </View>

      <ScrollView contentContainerStyle={{ paddingBottom: 40 }}>
        <View style={{ paddingHorizontal: 20 }}>
          <Text style={{ fontSize: 13, color: p.textMuted, lineHeight: 20 }}>
            超过选定时间没有任何变动的东西。这些东西你可能已经忘了它们的存在——该留的留，该处理的处理。
          </Text>

          <View style={{ flexDirection: 'row', gap: 8, marginTop: 14 }}>
            {options.map((o) => {
              const active = o.d === days;
              return (
                <Pressable
                  key={o.d}
                  onPress={() => setDays(o.d)}
                  style={({ pressed }) => [
                    styles.chip,
                    {
                      backgroundColor: active ? p.primary : dark ? '#2A251D' : '#F0ECE6',
                      opacity: pressed ? 0.7 : 1,
                    },
                  ]}
                >
                  <Text style={{ fontSize: 13, color: active ? '#FFF' : p.text, fontWeight: active ? '600' : '400' }}>
                    {o.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {loading ? (
          <View style={{ alignItems: 'center', paddingVertical: 60 }}>
            <ActivityIndicator color={p.primary} />
          </View>
        ) : err ? (
          <View style={{ paddingHorizontal: 20, marginTop: 20 }}>
            <Text style={{ color: p.danger, fontSize: 14, lineHeight: 21 }}>{err}</Text>
            <GhostButton label="重试" onPress={() => load(days)} dark={dark} style={{ marginTop: 12, alignSelf: 'flex-start' }} />
          </View>
        ) : items.length === 0 ? (
          <EmptyState
            dark={dark}
            icon="🌿"
            title="没有长期闲置的东西"
            hint="要么你经常在整理，要么东西还太少。都挺好。"
          />
        ) : (
          <View style={{ paddingHorizontal: 20, marginTop: 22 }}>
            <SectionTitle dark={dark} right={<Text style={{ fontSize: 13, color: p.textMuted }}>{items.length} 件</Text>}>
              清单
            </SectionTitle>
            <View style={styles.grid}>
              {items.map((it) => (
                <View key={it.id} style={styles.gridItem}>
                  <View>
                    <ItemCard item={it} dark={dark} onPress={() => router.push(`/item/${it.id}`)} />
                    {it.idle_days !== null ? (
                      <View style={[styles.badge, { backgroundColor: dark ? '#3A2A12' : '#FEF6E7' }]}>
                        <Text style={{ fontSize: 9, color: theme.color.warning, fontWeight: '600' }}>
                          {it.idle_days >= 365
                            ? `${Math.floor(it.idle_days / 365)} 年没动`
                            : `${Math.floor(it.idle_days / 30)} 个月没动`}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                </View>
              ))}
            </View>
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  chip: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: theme.radius.sm,
  },
  grid: { flexDirection: 'row', flexWrap: 'wrap', marginHorizontal: -4.5 },
  gridItem: { width: '33.333%', paddingHorizontal: 4.5, marginBottom: 12 },
  badge: {
    position: 'absolute',
    top: 6,
    left: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
  },
});
