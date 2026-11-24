import React from 'react';
import { View, Text, Pressable, StyleSheet, Platform } from 'react-native';
import { useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { theme, palette } from '../theme';

/**
 * 底部导航
 *
 * 只有三个：记录 / AI 查找 / 我的。
 *
 * 为什么 AI 查找必须是一级入口而不是搜索框的附属功能：
 * 「问 AI 东西在哪」是这个 App 的核心卖点，不是补充手段。
 * 藏进搜索框的第二个入口，用户永远学不会这样用。
 *
 * 拍照和打字不做成 tab：它们是两个不同的动作，
 * 用首页那个悬浮圆角按钮承载，一次点到位，不用切页面再点。
 */
export type TabKey = 'home' | 'chat' | 'settings';

const TABS: { key: TabKey; label: string; icon: string; href: '/home' | '/chat' | '/settings' }[] = [
  { key: 'home', label: '记录', icon: '📦', href: '/home' },
  { key: 'chat', label: 'AI 查找', icon: '🔎', href: '/chat' },
  { key: 'settings', label: '我的', icon: '⚙︎', href: '/settings' },
];

export function TabBar({ active, dark = false }: { active: TabKey; dark?: boolean }) {
  const p = palette(dark);
  const router = useRouter();

  return (
    <View
      style={[
        styles.bar,
        { backgroundColor: p.card, borderTopColor: p.border },
      ]}
    >
      {TABS.map((t) => {
        const on = t.key === active;
        return (
          <Pressable
            key={t.key}
            onPress={() => {
              if (on) return;
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
              // 用 navigate 而非 replace：从首页 push 进聊天/设置后，
              // replace 会把“首页”这一页替换掉，栈里仍留着原来的首页，
              // 于是返回时看到两个首页。navigate 会优先回到栈里已有的目标页，
              // 没有时才新建。
              router.navigate(t.href);
            }}
            style={({ pressed }) => [styles.tab, { opacity: pressed ? 0.55 : 1 }]}
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
            accessibilityLabel={t.label}
          >
            <Text style={{ fontSize: 19, opacity: on ? 1 : 0.45 }}>{t.icon}</Text>
            <Text
              style={{
                fontSize: 10.5,
                marginTop: 3,
                fontWeight: on ? '700' : '400',
                color: on ? p.primary : p.textMuted,
              }}
            >
              {t.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 8,
    paddingBottom: Platform.OS === 'ios' ? 26 : 10,
  },
  tab: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 2,
  },
});
