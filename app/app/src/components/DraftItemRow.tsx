import React, { useState } from 'react';
import {
  View,
  Text,
  TextInput,
  Pressable,
  StyleSheet,
  Modal,
  ScrollView,
  Platform,
} from 'react-native';
import { theme, palette, CATEGORIES } from '../theme';
import { ConfidenceDots } from './ui';
import type { DraftItem } from '../api';

/**
 * 预填可编辑的行 —— 本项目最重要的组件。
 *
 * AI 候选和手动添加共用同一个组件，所以「改 AI 的结果」
 * 和「自己手填」在行为上完全一致，不存在两套逻辑打补丁的问题。
 *
 * 每个字段都可直接编辑：
 *  - 名称：文本框
 *  - 分类：点开选择器
 *  - 删除：右侧 ✕
 *  - 置信度：只在来自 AI 时显示，低置信度标黄提醒确认
 */
export function DraftItemRow({
  draft,
  index,
  onChangeName,
  onChangeCategory,
  onRemove,
  dark = false,
}: {
  draft: DraftItem;
  index: number;
  onChangeName: (idx: number, name: string) => void;
  onChangeCategory: (idx: number, category: string) => void;
  onRemove: (idx: number) => void;
  dark?: boolean;
}) {
  const p = palette(dark);
  const [pickerOpen, setPickerOpen] = useState(false);
  const isAi = draft.source === 'ai';

  return (
    <View
      style={[
        styles.row,
        { backgroundColor: dark ? '#1F1B15' : '#FCFAF7', borderColor: p.border },
      ]}
    >
      {/* 序号 */}
      <View style={[styles.numBadge, { backgroundColor: isAi ? p.primarySoft : p.border }]}>
        <Text style={{ fontSize: 11, fontWeight: '600', color: isAi ? p.primary : p.textMuted }}>
          {index + 1}
        </Text>
      </View>

      <View style={{ flex: 1 }}>
        {/* 名称：直接可编辑，不用点「编辑」再改 */}
        <TextInput
          value={draft.name}
          onChangeText={(t) => onChangeName(index, t)}
          placeholder="东西叫什么"
          placeholderTextColor={p.textMuted}
          style={{
            fontSize: 15,
            fontWeight: '500',
            color: p.text,
            paddingVertical: 4,
            paddingHorizontal: 0,
          }}
          returnKeyType="done"
          accessibilityLabel={`第 ${index + 1} 件物品名称`}
        />

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 2 }}>
          {/* 分类：点开底部选择器 */}
          <Pressable
            onPress={() => setPickerOpen(true)}
            style={({ pressed }) => [
              styles.catChip,
              { borderColor: p.border, backgroundColor: p.card, opacity: pressed ? 0.6 : 1 },
            ]}
            accessibilityRole="button"
            accessibilityLabel={`分类：${draft.category}`}
          >
            <Text style={{ fontSize: 12, color: p.textMuted }}>{draft.category}</Text>
            <Text style={{ fontSize: 9, color: p.textMuted, marginLeft: 3 }}>▾</Text>
          </Pressable>

          {/* 只对 AI 来源显示置信度；手动填的没必要 */}
          {isAi ? <ConfidenceDots value={draft.confidence} dark={dark} /> : null}
          {isAi && draft.aiRaw && draft.aiRaw.name !== draft.name ? (
            <Text style={{ fontSize: 10, color: p.primary }}>已改</Text>
          ) : null}
        </View>
      </View>

      {/* 删除这一行 */}
      <Pressable
        onPress={() => onRemove(index)}
        hitSlop={12}
        style={({ pressed }) => [styles.removeBtn, { opacity: pressed ? 0.4 : 1 }]}
        accessibilityRole="button"
        accessibilityLabel={`删除第 ${index + 1} 件`}
      >
        <Text style={{ fontSize: 17, color: p.textMuted }}>✕</Text>
      </Pressable>

      {/* 分类选择器 */}
      <Modal visible={pickerOpen} transparent animationType="fade" onRequestClose={() => setPickerOpen(false)}>
        <Pressable style={styles.modalBackdrop} onPress={() => setPickerOpen(false)}>
          <Pressable
            style={[styles.pickerSheet, { backgroundColor: p.card }]}
            onPress={(e) => e.stopPropagation()}
          >
            <Text style={{ fontSize: 15, fontWeight: '600', color: p.text, marginBottom: 14 }}>
              选择分类
            </Text>
            <ScrollView style={{ maxHeight: 380 }}>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                {CATEGORIES.map((c) => {
                  const active = c === draft.category;
                  return (
                    <Pressable
                      key={c}
                      onPress={() => {
                        onChangeCategory(index, c);
                        setPickerOpen(false);
                      }}
                      style={({ pressed }) => ({
                        paddingHorizontal: 16,
                        paddingVertical: 10,
                        borderRadius: theme.radius.sm,
                        backgroundColor: active ? p.primary : dark ? '#2A251D' : '#F5F1EB',
                        opacity: pressed ? 0.7 : 1,
                      })}
                    >
                      <Text
                        style={{
                          fontSize: 14,
                          color: active ? '#FFF' : p.text,
                          fontWeight: active ? '600' : '400',
                        }}
                      >
                        {c}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    padding: 12,
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  numBadge: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 3,
  },
  catChip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  removeBtn: {
    padding: 4,
    marginTop: 1,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.4)',
    justifyContent: 'flex-end',
  },
  pickerSheet: {
    borderTopLeftRadius: theme.radius.xl,
    borderTopRightRadius: theme.radius.xl,
    padding: 22,
    paddingBottom: Platform.OS === 'ios' ? 40 : 22,
  },
});
