import React, { useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  Image,
  Pressable,
  StyleSheet,
  Modal,
  TextInput,
  ScrollView,
  Alert,
  Platform,
  ActivityIndicator,
} from 'react-native';
import * as ImageManipulator from 'expo-image-manipulator';
import * as ImagePicker from 'expo-image-picker';
import * as Haptics from 'expo-haptics';
import { theme, palette, CATEGORIES } from '../theme';
import { api, photoUrl, type Item } from '../api';
import { writeOrQueue } from '../sync';
import { cacheItems } from '../offline';

/**
 * 一条记录（列表用）
 *
 * 展示的是「缩略图 + 名字 + 在哪」三件事，按时间倒序排。
 * 这三样是找东西时唯一要看的，其余（分类、上传人、备注）
 * 收进第二行，不抢主信息的视觉重量。
 *
 * 行尾的 ⋯ 是全部就地操作：改信息、换照片、删除。
 * 不需要先进详情页再点编辑——在列表里就能改完，
 * 这是「录错了要马上修」这个真实场景决定的。
 */

function relTime(ts: number): string {
  const diff = Date.now() - ts;
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day === 1) return '昨天';
  if (day < 30) return `${day} 天前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

/** 本地压到 1600px，和服务端上限一致 */
async function shrink(uri: string): Promise<{ uri: string; name: string; type: string }> {
  const m = await ImageManipulator.manipulateAsync(
    uri,
    [{ resize: { width: 1600 } }],
    { compress: 0.8, format: ImageManipulator.SaveFormat.WEBP },
  );
  return { uri: m.uri, name: `item-${Date.now()}.webp`, type: 'image/webp' };
}

export function ItemRow({
  item,
  dark,
  onPress,
  onChanged,
  onDeleted,
}: {
  item: Item;
  dark: boolean;
  onPress: () => void;
  /** 改完信息 / 换完照片后回调，让外层刷新 */
  onChanged?: (next: Item) => void;
  onDeleted?: (id: string) => void;
}) {
  const p = palette(dark);
  const [url, setUrl] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  /** 弹窗按钮连点的同步锁：busy 是 state，同一批次里挡不住第二次点击 */
  const saveLock = useRef(false);
  const photoLock = useRef(false);

  const [name, setName] = useState(item.name);
  const [note, setNote] = useState(item.note ?? '');
  const [category, setCategory] = useState(item.category);

  useEffect(() => {
    let alive = true;
    photoUrl(item.photo).then((u) => alive && setUrl(u));
    return () => {
      alive = false;
    };
  }, [item.photo]);

  // 外部数据刷新后，编辑框里的初值也要跟上
  useEffect(() => {
    setName(item.name);
    setNote(item.note ?? '');
    setCategory(item.category);
  }, [item.name, item.note, item.category]);

  async function saveEdit() {
    const n = name.trim();
    if (!n) {
      Alert.alert('名字不能空', '写一个能认出来的名字。');
      return;
    }
    if (saveLock.current) return;
    saveLock.current = true;
    setBusy(true);
    const nextNote = note.trim() ? note.trim() : null;
    try {
      // 列表里的改名也走离线队列：服务端支持 rename_item，
      // 断网时不该只弹一句「没改成」。
      const r = await writeOrQueue(
        () => api.updateItem(item.id, { name: n, category, note: nextNote }),
        'rename_item',
        { item_id: item.id, name: n, category, note: nextNote },
      );
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setEditOpen(false);
      if (r.queued) {
        const next: Item = { ...item, name: n, category, note: nextNote };
        onChanged?.(next);
        await cacheItems([next]);
        Alert.alert('已改好', '现在连不上服务器，改动已存本地，联网后自动同步。');
      } else {
        onChanged?.(r.result.item);
      }
    } catch (e) {
      Alert.alert('没改成', e instanceof Error ? e.message : '未知错误');
    } finally {
      saveLock.current = false;
      setBusy(false);
    }
  }

  async function replacePhoto() {
    if (photoLock.current) return;
    photoLock.current = true;
    setMenuOpen(false);
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        Alert.alert('没有相册权限', '去系统设置里给「东西放哪了」打开相册权限。');
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        quality: 0.9,
      });
      if (result.canceled || !result.assets[0]) return;

      setBusy(true);
      const file = await shrink(result.assets[0].uri);
      const r = await api.replacePhoto(item.id, file);
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      onChanged?.(r.item);
    } catch (e) {
      Alert.alert('换不了', e instanceof Error ? e.message : '未知错误');
    } finally {
      photoLock.current = false;
      setBusy(false);
    }
  }

  function confirmDelete() {
    setMenuOpen(false);
    Alert.alert('删掉这条记录？', `「${item.name}」会从所有设备上消失。`, [
      { text: '算了', style: 'cancel' },
      {
        text: '删掉',
        style: 'destructive',
        onPress: async () => {
          try {
            await api.deleteItem(item.id);
            await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            onDeleted?.(item.id);
          } catch (e) {
            Alert.alert('删不掉', e instanceof Error ? e.message : '未知错误');
          }
        },
      },
    ]);
  }

  return (
    <>
      <Pressable
        onPress={onPress}
        style={({ pressed }) => [
          styles.row,
          { backgroundColor: p.card, borderColor: p.border, opacity: pressed ? 0.75 : 1 },
        ]}
        accessibilityRole="button"
        accessibilityLabel={`${item.name}，在${item.path || '未知位置'}`}
      >
        <View style={[styles.thumb, { backgroundColor: dark ? '#2A251D' : '#EDE9E4' }]}>
          {url ? (
            <Image source={{ uri: url }} style={StyleSheet.absoluteFill} resizeMode="cover" />
          ) : (
            <Text style={{ fontSize: 18, opacity: 0.28 }}>📦</Text>
          )}
          {busy ? (
            <View style={[StyleSheet.absoluteFill, styles.busyMask]}>
              <ActivityIndicator size="small" color="#FFF" />
            </View>
          ) : null}
        </View>

        <View style={{ flex: 1 }}>
          <Text style={{ fontSize: 15, fontWeight: '600', color: p.text }} numberOfLines={1}>
            {item.name}
          </Text>

          {/* 位置是这条记录的主角信息，给它一整行 */}
          <Text style={{ fontSize: 12.5, color: p.textMuted, marginTop: 3 }} numberOfLines={1}>
            📍 {item.path || '还没记位置'}
          </Text>

          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, marginTop: 4 }}>
            <Text style={{ fontSize: 10.5, color: p.textFaint }}>
              {relTime(item.created_at)}
            </Text>
            <Text style={{ fontSize: 10.5, color: p.textFaint }}>·</Text>
            <Text style={{ fontSize: 10.5, color: p.textFaint }}>{item.creator_name}</Text>
            {item.is_lent ? (
              <Text style={{ fontSize: 10.5, color: theme.color.warning }}>· 借给{item.lent_to}</Text>
            ) : null}
          </View>
        </View>

        <Pressable
          onPress={() => setMenuOpen(true)}
          hitSlop={14}
          style={({ pressed }) => [styles.moreBtn, { opacity: pressed ? 0.4 : 1 }]}
          accessibilityRole="button"
          accessibilityLabel={`${item.name}的更多操作`}
        >
          <Text style={{ fontSize: 17, color: p.textFaint }}>⋯</Text>
        </Pressable>
      </Pressable>

      {/* 操作菜单 */}
      <Modal visible={menuOpen} transparent animationType="fade" onRequestClose={() => setMenuOpen(false)}>
        <Pressable style={styles.backdrop} onPress={() => setMenuOpen(false)}>
          <Pressable
            style={[styles.sheet, { backgroundColor: p.card }]}
            onPress={(e) => e.stopPropagation()}
          >
            <Text style={{ fontSize: 13, color: p.textMuted, marginBottom: 10 }} numberOfLines={1}>
              {item.name}
            </Text>

            <MenuRow
              label="修改信息"
              hint="名字、分类、补充说明"
              dark={dark}
              onPress={() => {
                setMenuOpen(false);
                setEditOpen(true);
              }}
            />
            <MenuRow label="换一张照片" hint="从相册选" dark={dark} onPress={replacePhoto} />
            <MenuRow label="删掉这条" hint="所有设备都会消失" dark={dark} danger onPress={confirmDelete} />

            <Pressable
              onPress={() => setMenuOpen(false)}
              style={({ pressed }) => [styles.cancelBtn, { borderColor: p.border, opacity: pressed ? 0.6 : 1 }]}
            >
              <Text style={{ fontSize: 15, color: p.text }}>取消</Text>
            </Pressable>
          </Pressable>
        </Pressable>
      </Modal>

      {/* 编辑弹窗 */}
      <Modal visible={editOpen} transparent animationType="slide" onRequestClose={() => setEditOpen(false)}>
        <Pressable style={styles.backdrop} onPress={() => setEditOpen(false)}>
          <Pressable
            style={[styles.editSheet, { backgroundColor: p.card }]}
            onPress={(e) => e.stopPropagation()}
          >
            <Text style={{ fontSize: 17, fontWeight: '600', color: p.text, marginBottom: 16 }}>
              修改这条记录
            </Text>

            <Text style={fieldLabelStyle(p)}>名字</Text>
            <TextInput
              value={name}
              onChangeText={setName}
              style={[inputStyle(p), { color: p.text }]}
              placeholder="东西叫什么"
              placeholderTextColor={p.textMuted}
            />

            <Text style={[fieldLabelStyle(p), { marginTop: 14 }]}>补充说明</Text>
            <TextInput
              value={note}
              onChangeText={setNote}
              style={[inputStyle(p), styles.noteInput, { color: p.text }]}
              placeholder="什么颜色、什么型号、放在哪一格"
              placeholderTextColor={p.textMuted}
              multiline
              textAlignVertical="top"
            />

            <Text style={[fieldLabelStyle(p), { marginTop: 14 }]}>分类</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
              {CATEGORIES.map((c) => {
                const active = c === category;
                return (
                  <Pressable
                    key={c}
                    onPress={() => setCategory(c)}
                    style={({ pressed }) => [
                      styles.catChip,
                      {
                        backgroundColor: active ? p.primary : dark ? '#2A251D' : '#F5F1EB',
                        opacity: pressed ? 0.7 : 1,
                      },
                    ]}
                  >
                    <Text style={{ fontSize: 13, color: active ? '#FFF' : p.text, fontWeight: active ? '600' : '400' }}>
                      {c}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>

            <View style={{ flexDirection: 'row', gap: 10, marginTop: 20 }}>
              <Pressable
                onPress={() => setEditOpen(false)}
                style={({ pressed }) => [
                  styles.editBtn,
                  { borderColor: p.border, opacity: pressed ? 0.6 : 1 },
                ]}
              >
                <Text style={{ fontSize: 15, color: p.text }}>取消</Text>
              </Pressable>
              <Pressable
                onPress={saveEdit}
                disabled={busy}
                style={({ pressed }) => [
                  styles.editBtn,
                  { backgroundColor: p.primary, borderColor: p.primary, opacity: pressed ? 0.85 : 1 },
                ]}
              >
                {busy ? <ActivityIndicator color="#FFF" /> : <Text style={{ fontSize: 15, fontWeight: '600', color: '#FFF' }}>保存</Text>}
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </>
  );
}

function MenuRow({
  label,
  hint,
  dark,
  danger,
  onPress,
}: {
  label: string;
  hint: string;
  dark: boolean;
  danger?: boolean;
  onPress: () => void;
}) {
  const p = palette(dark);
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => ({ paddingVertical: 13, opacity: pressed ? 0.6 : 1 })}
    >
      <Text style={{ fontSize: 15, color: danger ? p.danger : p.text }}>{label}</Text>
      <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 2 }}>{hint}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 10,
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  thumb: {
    width: 62,
    height: 62,
    borderRadius: theme.radius.sm,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  busyMask: {
    backgroundColor: 'rgba(0,0,0,0.45)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  moreBtn: {
    width: 30,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.45)',
    justifyContent: 'flex-end',
  },
  sheet: {
    borderTopLeftRadius: theme.radius.xl,
    borderTopRightRadius: theme.radius.xl,
    paddingHorizontal: 22,
    paddingTop: 18,
    paddingBottom: Platform.OS === 'ios' ? 34 : 18,
  },
  cancelBtn: {
    marginTop: 8,
    height: 46,
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  editSheet: {
    borderTopLeftRadius: theme.radius.xl,
    borderTopRightRadius: theme.radius.xl,
    paddingHorizontal: 22,
    paddingTop: 20,
    paddingBottom: Platform.OS === 'ios' ? 34 : 20,
    maxHeight: '88%',
  },
  noteInput: {
    height: 82,
    paddingTop: 11,
    textAlignVertical: 'top',
  },
  catChip: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: theme.radius.sm,
  },
  editBtn: {
    flex: 1,
    height: 48,
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

/**
 * 依赖主题的样式写成工厂函数，不用 StyleSheet.create。
 * create 只接受静态对象，传函数进去类型上就是错的（运行也会炸）。
 */
function inputStyle(p: ReturnType<typeof palette>) {
  return {
    height: 46,
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: p.border,
    paddingHorizontal: 13,
    fontSize: 15,
    backgroundColor: p.bg,
  } as const;
}

function fieldLabelStyle(p: ReturnType<typeof palette>) {
  return { fontSize: 12, color: p.textMuted, marginBottom: 7 } as const;
}
