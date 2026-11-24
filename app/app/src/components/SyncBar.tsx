import React from 'react';
import { View, Text, Pressable, StyleSheet, ActivityIndicator } from 'react-native';
import { theme, palette } from '../theme';
import { useSync } from '../sync';

/**
 * 离线状态条
 *
 * 只在「离线」或「有待同步」时出现，正常的时候完全不占地方。
 * 离线时明确告诉用户：能看什么、不能做什么，而不是静默失败。
 */
export function SyncBar({ dark = false, onRetry }: { dark?: boolean; onRetry?: () => void }) {
  const p = palette(dark);
  const { state, pending, offlineMode, lastError } = useSync();

  const showPending = pending > 0;
  const showOffline = offlineMode || state === 'offline';

  if (!showPending && !showOffline) return null;

  if (showPending && !showOffline) {
    return (
      <View style={[styles.bar, { backgroundColor: dark ? '#3A2A12' : '#FEF6E7' }]}>
        <Text style={{ fontSize: 12, color: theme.color.warning, flex: 1 }}>
          {pending} 项改动等着同步
        </Text>
        <Pressable onPress={onRetry} hitSlop={8}>
          <Text style={{ fontSize: 12, color: theme.color.warning, fontWeight: '600' }}>现在同步</Text>
        </Pressable>
      </View>
    );
  }

  if (showOffline) {
    return (
      <View style={[styles.bar, { backgroundColor: dark ? '#2A251D' : '#F0ECE6' }]}>
        {state === 'syncing' ? (
          <ActivityIndicator size="small" color={p.textMuted} style={{ marginRight: 7 }} />
        ) : null}
        <Text style={{ fontSize: 12, color: p.textMuted, flex: 1 }} numberOfLines={1}>
          {state === 'syncing'
            ? '正在重新连接…'
            : showPending
              ? `离线中，${pending} 项改动已存本地，联网后自动补发`
              : '离线中，显示的是本地缓存'}
        </Text>
        <Pressable onPress={onRetry} hitSlop={8}>
          <Text style={{ fontSize: 12, color: p.primary, fontWeight: '600' }}>重试</Text>
        </Pressable>
      </View>
    );
  }

  return null;
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: theme.radius.sm,
  },
});
