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
  // 拉取成功但推送失败（state='error'、lastError 有值）时也要让用户看见，
  // 否则「离线录入没同步上去」这件事完全静默，用户以为已经存好了。
  const showError = state === 'error' && !!lastError;

  if (!showPending && !showOffline && !showError) return null;

  // 先展示错误：推送失败时往往 pending > 0，如果按“有待同步”先返回，
  // 用户只能看到「N 项等着同步」，永远看不到 lastError 里到底卡在哪一条。
  if (showError) {
    return (
      <View style={[styles.bar, { backgroundColor: dark ? '#3A2A1A' : '#FDF0E4' }]}>
        <Text style={{ fontSize: 12, color: theme.color.danger, flex: 1 }} numberOfLines={1}>
          {lastError}
        </Text>
        <Pressable onPress={onRetry} hitSlop={8}>
          <Text style={{ fontSize: 12, color: theme.color.danger, fontWeight: '600' }}>重试</Text>
        </Pressable>
      </View>
    );
  }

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
