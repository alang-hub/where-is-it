import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import { theme, palette } from '../theme';

/**
 * 位置贴纸
 *
 * 打印出来贴在盒子/抽屉上，以后不用打开 App 找，扫一下直达。
 *
 * 设计上刻意做得「像一张标签」而不是「像一屏 UI」：
 * 白底、黑码、粗体大字的位置名、细的位置路径。
 * 这样打印出来剪开贴上去才自然。
 */
export function PlaceLabel({
  name,
  path,
  payload,
  shortCode,
  itemCount,
  size = 132,
  dark = false,
}: {
  name: string;
  path: string;
  payload: string;
  shortCode: string;
  itemCount?: number;
  size?: number;
  dark?: boolean;
}) {
  return (
    <View style={[styles.label, { backgroundColor: '#FFFFFF', borderColor: '#E5E5E5' }]}>
      <QRCode
        value={payload}
        size={size}
        backgroundColor="#FFFFFF"
        color="#111111"
        // 中等级别容错：贴在盒子上会有磨损和反光，M 比 L 更稳
        ecl="M"
      />
      <Text style={styles.name} numberOfLines={1}>
        {name}
      </Text>
      <Text style={styles.path} numberOfLines={1}>
        {path}
      </Text>
      <View style={styles.metaRow}>
        <Text style={styles.meta}>#{shortCode}</Text>
        {itemCount !== undefined ? <Text style={styles.meta}>{itemCount} 件</Text> : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  label: {
    alignItems: 'center',
    paddingVertical: 14,
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1,
    // 打印友好：固定宽度，A4 上能整齐排开
    minWidth: 170,
  },
  name: {
    fontSize: 15,
    fontWeight: '700',
    color: '#111',
    marginTop: 10,
    maxWidth: 170,
    textAlign: 'center',
  },
  path: {
    fontSize: 10,
    color: '#777',
    marginTop: 3,
    maxWidth: 170,
    textAlign: 'center',
  },
  metaRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 5,
  },
  meta: {
    fontSize: 9,
    color: '#AAA',
    fontVariant: ['tabular-nums'],
  },
});
