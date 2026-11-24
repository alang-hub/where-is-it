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
  Image,
} from 'react-native';
import { theme, palette, CATEGORIES } from '../theme';
import { ConfidenceDots } from './ui';
import type { DraftItem } from '../api';

/**
 * 一条待入库的记录 —— 本项目最重要的组件。
 *
 * 结构按「人回忆一件东西时真实的思维顺序」排：
 *   照片  →  叫什么  →  什么样子 / 放在哪一格  →  哪个位置
 * 前两项是必填（名称、位置由外层选），中间的说明是可选的，
 * 但它往往才是真正让人找到东西的那句话
 * （"白色那个，插头是折叠的，压在说明书下面"）。
 *
 * AI 候选和手动添加共用同一个组件，所以「改 AI 的结果」
 * 和「自己手填」在行为上完全一致，不存在两套逻辑打补丁的问题。
 */
export function DraftItemRow({
  draft,
  index,
  photoUri,
  onChangeName,
  onChangeCategory,
  onChangeNote,
  onRemove,
  dark = false,
}: {
  draft: DraftItem;
  index: number;
  /** 这一批记录对应的照片（一张抽屉照可挂多件） */
  photoUri?: string | null;
  onChangeName: (idx: number, name: string) => void;
  onChangeCategory: (idx: number, category: string) => void;
  onChangeNote: (idx: number, note: string) => void;
  onRemove: (idx: number) => void;
  dark?: boolean;
}) {
  const p = palette(dark);
  const [pickerOpen, setPickerOpen] = useState(false);
  const isAi = draft.source === 'ai';
  const edited = isAi && draft.aiRaw && draft.aiRaw.name !== draft.name.trim();

  return (
    <View
      style={[
        styles.row,
        { backgroundColor: dark ? '#1F1B15' : '#FCFAF7', borderColor: p.border },
      ]}
    >
      <View style={{ flexDirection: 'row', gap: 10 }}>
        {/* 缩略图：让人确认「我记的是这一件」 */}
        <View style={[styles.thumb, { backgroundColor: dark ? '#2A251D' : '#EDE9E4' }]}>
          {photoUri ? (
            <Image source={{ uri: photoUri }} style={StyleSheet.absoluteFill} resizeMode="cover" />
          ) : (
            <Text style={{ fontSize: 18, opacity: 0.3 }}>📦</Text>
          )}
          <View style={[styles.numBadge, { backgroundColor: isAi ? p.primary : p.textMuted }]}>
            <Text style={{ fontSize: 10, fontWeight: '700', color: '#FFF' }}>{index + 1}</Text>
          </View>
        </View>

        <View style={{ flex: 1 }}>
          {/* 名称：直接可编辑，不用点「编辑」再改 */}
          <TextInput
            value={draft.name}
            onChangeText={(t) => onChangeName(index, t)}
            placeholder="东西叫什么？比如「白色65W充电头」"
            placeholderTextColor={p.textMuted}
            style={{
              fontSize: 15,
              fontWeight: '600',
              color: p.text,
              paddingVertical: 4,
              paddingHorizontal: 0,
            }}
            returnKeyType="next"
            accessibilityLabel={`第 ${index + 1} 件物品名称`}
          />

          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 2 }}>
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
            {edited ? <Text style={{ fontSize: 10, color: p.primary }}>已改</Text> : null}

            <View style={{ flex: 1 }} />

            <Pressable
              onPress={() => onRemove(index)}
              hitSlop={12}
              style={({ pressed }) => [styles.removeBtn, { opacity: pressed ? 0.4 : 1 }]}
              accessibilityRole="button"
              accessibilityLabel={`删除第 ${index + 1} 件`}
            >
              <Text style={{ fontSize: 15, color: p.textMuted }}>✕</Text>
            </Pressable>
          </View>
        </View>
      </View>

      {/*
        详细说明：一直显示，不做成「点开才有」。
        折叠起来的话没人会去点，而这句话恰恰是以后能找回东西的关键。
      */}
      <TextInput
        value={draft.note}
        onChangeText={(t) => onChangeNote(index, t)}
        placeholder="补充说明（选填）：什么颜色、什么型号、在这一格的哪一边…"
        placeholderTextColor={p.textFaint}
        multiline
        textAlignVertical="top"
        style={[
          styles.noteInput,
          {
            color: p.text,
            borderColor: p.border,
            backgroundColor: dark ? '#241F19' : '#F7F3ED',
          },
        ]}
        accessibilityLabel={`第 ${index + 1} 件物品的补充说明`}
      />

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
    padding: 12,
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  thumb: {
    width: 52,
    height: 52,
    borderRadius: theme.radius.sm,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  numBadge: {
    position: 'absolute',
    left: 3,
    top: 3,
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 3,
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
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  noteInput: {
    minHeight: 46,
    maxHeight: 120,
    borderRadius: theme.radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingTop: 9,
    paddingBottom: 9,
    fontSize: 13,
    lineHeight: 19,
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
