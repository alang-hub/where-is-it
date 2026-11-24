import React, { useRef, useState, useCallback } from 'react';
import { View, Text, Pressable, StyleSheet, useColorScheme, ActivityIndicator, TextInput } from 'react-native';
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from 'expo-camera';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { theme, palette } from './src/theme';
import { PrimaryButton, GhostButton } from './src/components/ui';
import { api } from './src/api';

/**
 * 扫贴纸
 *
 * 扫位置贴纸上的二维码，直接进到那个容器。
 * 兼容三种形态：
 *   1. whereisit://place/pl_xxx   完整深链
 *   2. pl_xxx                     只有 id
 *   3. xxx                        只有短码（贴纸被裁掉了前缀）
 */
export default function ScanLabelScreen() {
  const dark = useColorScheme() === 'dark';
  const p = palette(dark);
  const router = useRouter();
  const [permission, requestPermission] = useCameraPermissions();
  const [handling, setHandling] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [manual, setManual] = useState('');
  const lastScanned = useRef<string | null>(null);

  /** 把扫码得到的字符串解析成 place id */
  const resolvePlaceId = useCallback(async (raw: string): Promise<string | null> => {
    const text = raw.trim();

    // 形态 1：完整深链
    const deep = text.match(/whereisit:\/\/place\/([A-Za-z0-9_]+)/i);
    if (deep?.[1]) return deep[1];

    // 形态 2：带前缀的 id
    if (/^pl_[a-z0-9]+$/i.test(text)) return text;

    // 形态 3：纯短码 —— 补回前缀
    if (/^[a-z0-9]{8,20}$/i.test(text)) {
      return `pl_${text}`;
    }
    return null;
  }, []);

  const onScanned = useCallback(
    async (result: BarcodeScanningResult) => {
      if (handling) return;
      const raw = result.data;
      // 同一张码连续触发，只在内容变化时处理
      if (lastScanned.current === raw) return;
      lastScanned.current = raw;

      setHandling(true);
      setErr(null);

      const placeId = await resolvePlaceId(raw);
      if (!placeId) {
        setErr(`这不是位置贴纸（内容：${raw.slice(0, 40)}）`);
        setHandling(false);
        lastScanned.current = null;
        return;
      }

      try {
        // 先验证这个位置确实存在，避免扫到过期贴纸后进空白页
        await api.placeLabel(placeId);
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        router.replace(`/place/${placeId}`);
      } catch {
        setErr('这个位置的贴纸已经失效了（容器可能被删了）');
        setHandling(false);
        lastScanned.current = null;
      }
    },
    [handling, resolvePlaceId, router],
  );

  async function submitManual() {
    if (handling) return;
    setErr(null);
    const placeId = await resolvePlaceId(manual);
    if (!placeId) {
      setErr('短码格式不对，应该是 8-20 位字母数字');
      return;
    }
    setHandling(true);
    try {
      await api.placeLabel(placeId);
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      router.replace(`/place/${placeId}`);
    } catch {
      setErr('没找到这个位置');
      setHandling(false);
    }
  }

  if (!permission) {
    return (
      <View style={{ flex: 1, backgroundColor: '#000', alignItems: 'center', justifyContent: 'center' }}>
        <ActivityIndicator color="#FFF" />
      </View>
    );
  }

  if (!permission.granted) {
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: p.bg, alignItems: 'center', justifyContent: 'center', padding: 30 }} edges={['top']}>
        <Text style={{ fontSize: 38, marginBottom: 14 }}>🏷️</Text>
        <Text style={{ fontSize: 17, fontWeight: '600', color: p.text, textAlign: 'center' }}>
          扫贴纸需要相机
        </Text>
        <Text style={{ fontSize: 14, color: p.textMuted, textAlign: 'center', marginTop: 8, lineHeight: 21 }}>
          没有相机权限也能用：输入贴纸下方的短码，一样能打开这个位置。
        </Text>
        <PrimaryButton label="去授权" onPress={requestPermission} dark={dark} style={{ marginTop: 22, paddingHorizontal: 40 }} />

        {/* 之前这里只画了「去授权 / 返回」，文案却说可以用下方短码——
            相机被拒的用户根本找不到输入框，等于没有降级方案。 */}
        <View style={{ flexDirection: 'row', gap: 8, marginTop: 18, width: '100%' }}>
          <View
            style={{
              flex: 1,
              height: 46,
              borderRadius: theme.radius.md,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.border,
              backgroundColor: p.card,
              justifyContent: 'center',
              paddingHorizontal: 13,
            }}
          >
            <ManualInput value={manual} onChange={setManual} onSubmit={submitManual} light />
          </View>
          <Pressable
            onPress={submitManual}
            disabled={handling}
            style={({ pressed }) => [
              {
                height: 46,
                paddingHorizontal: 20,
                borderRadius: theme.radius.md,
                backgroundColor: p.primary,
                alignItems: 'center',
                justifyContent: 'center',
                opacity: pressed || handling ? 0.75 : 1,
              },
            ]}
          >
            <Text style={{ color: '#FFF', fontSize: 14, fontWeight: '600' }}>打开</Text>
          </Pressable>
        </View>
        {err ? (
          <Text style={{ color: p.danger, fontSize: 12, marginTop: 10, textAlign: 'center' }}>{err}</Text>
        ) : null}
        <GhostButton label="返回" onPress={() => router.back()} dark={dark} style={{ marginTop: 12 }} />
      </SafeAreaView>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: '#000' }}>
      <CameraView
        style={StyleSheet.absoluteFill}
        facing="back"
        barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
        onBarcodeScanned={handling ? undefined : onScanned}
      />

      <SafeAreaView style={{ flex: 1 }} edges={['top', 'bottom']}>
        <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingTop: 6 }}>
          <Pressable
            onPress={() => router.back()}
            hitSlop={14}
            style={({ pressed }) => [styles.roundBtn, { opacity: pressed ? 0.6 : 1 }]}
          >
            <Text style={{ color: '#FFF', fontSize: 17 }}>✕</Text>
          </Pressable>
          <View style={{ flex: 1 }} />
        </View>

        {/* 取景框 */}
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
          <View style={styles.frame}>
            <View style={[styles.corner, { top: 0, left: 0, borderTopWidth: 3, borderLeftWidth: 3 }]} />
            <View style={[styles.corner, { top: 0, right: 0, borderTopWidth: 3, borderRightWidth: 3 }]} />
            <View style={[styles.corner, { bottom: 0, left: 0, borderBottomWidth: 3, borderLeftWidth: 3 }]} />
            <View style={[styles.corner, { bottom: 0, right: 0, borderBottomWidth: 3, borderRightWidth: 3 }]} />
            {handling ? <ActivityIndicator color="#FFF" /> : null}
          </View>
          <Text style={{ color: 'rgba(255,255,255,0.75)', fontSize: 13, marginTop: 20 }}>
            {handling ? '正在打开…' : '把贴纸上的二维码对准框内'}
          </Text>
          {err ? (
            <View style={{ marginTop: 16, backgroundColor: 'rgba(220,38,38,0.9)', paddingHorizontal: 14, paddingVertical: 9, borderRadius: 9, marginHorizontal: 30 }}>
              <Text style={{ color: '#FFF', fontSize: 12, textAlign: 'center' }}>{err}</Text>
            </View>
          ) : null}
        </View>

        {/* 手动输入短码兜底 */}
        <View style={{ paddingHorizontal: 20, paddingBottom: 24 }}>
          <Text style={{ color: 'rgba(255,255,255,0.55)', fontSize: 11, marginBottom: 8, textAlign: 'center' }}>
            贴纸二维码扫不了？输入贴纸下方的短码
          </Text>
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <View style={{ flex: 1, height: 44, borderRadius: theme.radius.md, backgroundColor: 'rgba(255,255,255,0.12)', justifyContent: 'center', paddingHorizontal: 13 }}>
              <ManualInput value={manual} onChange={setManual} onSubmit={submitManual} />
            </View>
            <Pressable
              onPress={submitManual}
              style={({ pressed }) => [
                { height: 44, paddingHorizontal: 20, borderRadius: theme.radius.md, backgroundColor: p.primary, alignItems: 'center', justifyContent: 'center', opacity: pressed ? 0.8 : 1 },
              ]}
            >
              <Text style={{ color: '#FFF', fontSize: 14, fontWeight: '600' }}>打开</Text>
            </Pressable>
          </View>
        </View>
      </SafeAreaView>
    </View>
  );
}

/** 手动输入短码 */
function ManualInput({
  value,
  onChange,
  onSubmit,
  light = false,
}: {
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  light?: boolean;
}) {
  return (
    <TextInput
      value={value}
      onChangeText={onChange}
      placeholder="输入短码，如 dnxbz3d9q6pf"
      placeholderTextColor={light ? theme.color.textMuted : 'rgba(255,255,255,0.4)'}
      autoCapitalize="none"
      autoCorrect={false}
      returnKeyType="go"
      onSubmitEditing={onSubmit}
      style={{ color: light ? theme.color.text : '#FFF', fontSize: 13, paddingVertical: 0 }}
    />
  );
}

const styles = StyleSheet.create({
  roundBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: 'rgba(0,0,0,0.45)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  frame: {
    width: 230,
    height: 230,
    alignItems: 'center',
    justifyContent: 'center',
  },
  corner: {
    position: 'absolute',
    width: 34,
    height: 34,
    borderColor: '#FFF',
    borderRadius: 4,
  },
});
