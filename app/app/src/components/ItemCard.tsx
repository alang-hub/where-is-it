import React, { useEffect, useState } from 'react';
import { View, Text, Image, Pressable, StyleSheet, StyleProp, ViewStyle } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { theme, palette, PHOTO_OVERLAY } from '../theme';
import { photoUrl, type Item } from '../api';

/** 图片 URL 是异步拼的，用一个小 hook 缓存，避免每帧都算 */
const urlCache = new Map<string, string>();
function usePhotoUrl(filename: string | null): string | null {
  const [url, setUrl] = useState<string | null>(() =>
    filename ? (urlCache.get(filename) ?? null) : null,
  );
  useEffect(() => {
    if (!filename) {
      setUrl(null);
      return;
    }
    const hit = urlCache.get(filename);
    if (hit) {
      setUrl(hit);
      return;
    }
    let alive = true;
    photoUrl(filename).then((u) => {
      if (alive && u) {
        urlCache.set(filename, u);
        setUrl(u);
      }
    });
    return () => {
      alive = false;
    };
  }, [filename]);
  return url;
}

/* ────────────────────── 物品卡片（栅格用） ────────────────────── */

/**
 * 缩略图卡片：照片是主角，文字是配角。
 * 底部叠渐变遮罩 + 白字，让任何照片上的文字都可读——
 * 这是从「表格感」变成「相册感」最关键的一步。
 */
export function ItemCard({
  item,
  onPress,
  size,
  dark = false,
}: {
  item: Item;
  onPress: () => void;
  size?: number;
  dark?: boolean;
}) {
  const p = palette(dark);
  const url = usePhotoUrl(item.photo);

  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.card,
        {
          width: size ?? '100%',
          borderRadius: theme.radius.sm,
          backgroundColor: dark ? '#2A251D' : '#EDE9E4',
          opacity: pressed ? 0.82 : 1,
        },
      ]}
      accessibilityRole="button"
      accessibilityLabel={`${item.name}，在${item.path}`}
    >
      {url ? (
        <Image source={{ uri: url }} style={StyleSheet.absoluteFill} resizeMode="cover" />
      ) : (
        <View style={[StyleSheet.absoluteFill, styles.placeholder]}>
          <Text style={{ fontSize: 26, opacity: 0.3 }}>📦</Text>
        </View>
      )}

      {/* 渐变遮罩 + 名称 */}
      <LinearGradient colors={['transparent', 'rgba(0,0,0,0.62)']} style={styles.gradient} />
      <View style={styles.cardFooter}>
        <Text style={styles.cardName} numberOfLines={1}>
          {item.name}
        </Text>
        {item.is_lent ? (
          <Text style={styles.lentTag} numberOfLines={1}>
            借给{item.lent_to}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

/* ────────────────────── 位置卡（带照片和渐变） ────────────────────── */

export function PlaceCard({
  name,
  count,
  photo,
  onPress,
  width = 104,
  dark = false,
  style,
}: {
  name: string;
  count?: number;
  photo: string | null;
  onPress: () => void;
  width?: number;
  dark?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const p = palette(dark);
  const url = usePhotoUrl(photo);

  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        {
          width,
          height: width * 1.16,
          borderRadius: theme.radius.md,
          overflow: 'hidden',
          backgroundColor: dark ? '#2A251D' : '#EDE9E4',
          opacity: pressed ? 0.85 : 1,
        },
        style,
      ]}
      accessibilityRole="button"
      accessibilityLabel={`${name}${count !== undefined ? `，${count} 件` : ''}`}
    >
      {url ? (
        <Image source={{ uri: url }} style={StyleSheet.absoluteFill} resizeMode="cover" />
      ) : (
        <View style={[StyleSheet.absoluteFill, styles.placeholder]}>
          <Text style={{ fontSize: 24, opacity: 0.28 }}>🗄️</Text>
        </View>
      )}
      <LinearGradient colors={['transparent', 'rgba(0,0,0,0.66)']} style={styles.gradient} />
      <View style={{ position: 'absolute', left: 10, right: 10, bottom: 9 }}>
        <Text style={{ color: '#FFF', fontSize: 14, fontWeight: '600' }} numberOfLines={1}>
          {name}
        </Text>
        {count !== undefined ? (
          <Text style={{ color: 'rgba(255,255,255,0.75)', fontSize: 11, marginTop: 1 }}>
            {count} 件
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

/* ────────────────────── 位置路径大卡（详情页用） ────────────────────── */

export function LocationBanner({
  chain,
  photo,
  onPress,
  dark = false,
}: {
  chain: { id: string; name: string }[];
  photo: string | null;
  onPress?: () => void;
  dark?: boolean;
}) {
  const url = usePhotoUrl(photo);
  const p = palette(dark);

  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      style={({ pressed }) => [
        {
          height: 88,
          borderRadius: theme.radius.lg,
          overflow: 'hidden',
          backgroundColor: dark ? '#2A251D' : '#EDE9E4',
          opacity: pressed ? 0.9 : 1,
        },
      ]}
      accessibilityRole={onPress ? 'button' : 'text'}
    >
      {url ? (
        <Image source={{ uri: url }} style={StyleSheet.absoluteFill} resizeMode="cover" />
      ) : null}
      <View
        style={[
          StyleSheet.absoluteFill,
          { backgroundColor: url ? 'rgba(0,0,0,0.38)' : dark ? '#2A251D' : '#E8E3DC' },
        ]}
      />
      <LinearGradient colors={['transparent', 'rgba(0,0,0,0.35)']} style={styles.gradient} />
      <View style={{ padding: 14, justifyContent: 'center', flex: 1 }}>
        <Text style={{ fontSize: 10, fontWeight: '600', color: 'rgba(255,255,255,0.7)', letterSpacing: 0.8, marginBottom: 5 }}>
          放在
        </Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' }}>
          {chain.map((c, i) => (
            <React.Fragment key={c.id}>
              {i > 0 ? (
                <Text style={{ color: 'rgba(255,255,255,0.55)', fontSize: 15, marginHorizontal: 3 }}>›</Text>
              ) : null}
              <Text
                style={{
                  color: '#FFF',
                  fontSize: i === chain.length - 1 ? 16 : 15,
                  fontWeight: i === chain.length - 1 ? '600' : '400',
                }}
              >
                {c.name}
              </Text>
            </React.Fragment>
          ))}
        </View>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: {
    overflow: 'hidden',
    aspectRatio: 1,
    justifyContent: 'flex-end',
  },
  placeholder: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  gradient: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: '55%',
  },
  cardFooter: {
    padding: 9,
  },
  cardName: {
    color: '#FFF',
    fontSize: 13,
    fontWeight: '600',
  },
  lentTag: {
    color: 'rgba(255,255,255,0.8)',
    fontSize: 10,
    marginTop: 1,
  },
});
