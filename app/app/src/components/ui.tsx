import React from 'react';
import { View, Text, StyleSheet, Pressable, ActivityIndicator } from 'react-native';
import { theme, palette, PHOTO_OVERLAY, type Palette } from '../theme';

/* ────────────────────── 骨架屏 ────────────────────── */

/**
 * 加载占位。比 spinner 更高级，感知上也更快——
 * 用户看到「形状即将出现」比看到「转圈」更愿意等。
 */
export function Skeleton({
  width = '100%',
  height = 16,
  radius = 8,
  dark = false,
  style,
}: {
  width?: number | `${number}%`;
  height?: number;
  radius?: number;
  dark?: boolean;
  style?: object;
}) {
  const p = palette(dark);
  return (
    <View
      style={[
        {
          width,
          height,
          borderRadius: radius,
          backgroundColor: dark ? '#2E2920' : '#EFEBE5',
        },
        style,
      ]}
    />
  );
}

/* ────────────────────── 按钮 ────────────────────── */

export function PrimaryButton({
  label,
  onPress,
  disabled,
  loading,
  dark = false,
  style,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  loading?: boolean;
  dark?: boolean;
  style?: object;
}) {
  const p = palette(dark);
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled || loading}
      style={({ pressed }) => [
        styles.primaryBtn,
        {
          backgroundColor: disabled ? (dark ? '#3A342A' : '#E7E2DB') : p.primary,
          opacity: pressed ? 0.85 : 1,
        },
        style,
      ]}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      {loading ? (
        <ActivityIndicator color="#FFF" />
      ) : (
        <Text
          style={{
            color: disabled ? (dark ? '#6B6156' : '#A8A29E') : '#FFF',
            fontSize: 16,
            fontWeight: '600',
          }}
        >
          {label}
        </Text>
      )}
    </Pressable>
  );
}

export function GhostButton({
  label,
  onPress,
  dark = false,
  danger = false,
  disabled = false,
  style,
}: {
  label: string;
  onPress: () => void;
  dark?: boolean;
  danger?: boolean;
  disabled?: boolean;
  style?: object;
}) {
  const p = palette(dark);
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [
        styles.ghostBtn,
        { opacity: disabled ? 0.4 : pressed ? 0.6 : 1, borderColor: p.border },
        style,
      ]}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
    >
      <Text style={{ color: danger ? p.danger : p.text, fontSize: 15, fontWeight: '500' }}>
        {label}
      </Text>
    </Pressable>
  );
}

/* ────────────────────── 空状态 ────────────────────── */

/**
 * 空状态绝不放白屏。一句人话 + 一个很淡的图标，
 * 比「暂无数据」有温度得多，也顺手告诉用户下一步做什么。
 */
export function EmptyState({
  icon,
  title,
  hint,
  dark = false,
  action,
}: {
  icon: string;
  title: string;
  hint?: string;
  dark?: boolean;
  action?: { label: string; onPress: () => void };
}) {
  const p = palette(dark);
  return (
    <View style={styles.empty}>
      <Text style={{ fontSize: 44, opacity: 0.25, marginBottom: 12 }}>{icon}</Text>
      <Text style={{ color: p.text, fontSize: 16, fontWeight: '500', textAlign: 'center' }}>
        {title}
      </Text>
      {hint ? (
        <Text
          style={{
            color: p.textMuted,
            fontSize: 13,
            textAlign: 'center',
            marginTop: 6,
            lineHeight: 19,
            paddingHorizontal: 32,
          }}
        >
          {hint}
        </Text>
      ) : null}
      {action ? (
        <GhostButton label={action.label} onPress={action.onPress} dark={dark} style={{ marginTop: 18 }} />
      ) : null}
    </View>
  );
}

/* ────────────────────── 置信度条 ────────────────────── */

/**
 * 显示 AI 的确定程度。
 * 用圆点而不是数字：0.87 和 0.83 对用户没有区别，
 * 但「四点vs三点」一眼就能看出高低。
 */
export function ConfidenceDots({ value, dark = false }: { value: number; dark?: boolean }) {
  const filled = Math.max(1, Math.min(5, Math.round(value * 5)));
  const low = value < 0.6;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3 }}>
      {[1, 2, 3, 4, 5].map((i) => (
        <View
          key={i}
          style={{
            width: 5,
            height: 5,
            borderRadius: 3,
            backgroundColor:
              i <= filled
                ? low
                  ? theme.color.warning
                  : dark
                    ? '#6B6156'
                    : '#C7C1B8'
                : dark
                  ? '#2E2920'
                  : '#EDE9E4',
          }}
        />
      ))}
      {low ? (
        <Text style={{ fontSize: 10, color: theme.color.warning, marginLeft: 3 }}>请确认</Text>
      ) : null}
    </View>
  );
}

/* ────────────────────── 路径面包屑 ────────────────────── */

/**
 * 位置路径永远用人话展示：家 › 卧室 › 衣柜 › 蓝盒
 * 不用扁平列表，不用 ID。人认名字，不认编号。
 */
export function PathText({
  chain,
  dark = false,
  size = 13,
  onLight = false,
}: {
  chain: { id: string; name: string }[];
  dark?: boolean;
  size?: number;
  onLight?: boolean;
}) {
  const p = palette(dark);
  const color = onLight ? 'rgba(255,255,255,0.92)' : p.textMuted;
  return (
    <Text style={{ fontSize: size, color }} numberOfLines={2}>
      {chain.map((c, i) => (
        <React.Fragment key={c.id}>
          {i > 0 ? <Text style={{ opacity: 0.55 }}> › </Text> : null}
          <Text style={{ fontWeight: i === chain.length - 1 ? '500' : '400' }}>{c.name}</Text>
        </React.Fragment>
      ))}
    </Text>
  );
}

/* ────────────────────── 分隔线 ────────────────────── */

export function Divider({ dark = false, style }: { dark?: boolean; style?: object }) {
  const p = palette(dark);
  return <View style={[{ height: StyleSheet.hairlineWidth, backgroundColor: p.border }, style]} />;
}

/* ────────────────────── 章节标题 ────────────────────── */

export function SectionTitle({ children, dark = false, right }: { children: string; dark?: boolean; right?: React.ReactNode }) {
  const p = palette(dark);
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
      <Text style={{ fontSize: 13, fontWeight: '600', color: p.textMuted, letterSpacing: 0.3 }}>
        {children}
      </Text>
      {right}
    </View>
  );
}

const styles = StyleSheet.create({
  primaryBtn: {
    height: 52,
    borderRadius: theme.radius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ghostBtn: {
    height: 44,
    paddingHorizontal: 18,
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  empty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 56,
  },
});
