import React, { useState } from 'react';
import {
  View,
  Text,
  TextInput,
  StyleSheet,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  Pressable,
  useColorScheme,
} from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { theme, palette } from './src/theme';
import { PrimaryButton, GhostButton } from './src/components/ui';
import { useAuth } from './src/store';
import { getServerConfig, setServerConfig } from './src/api';

export default function LoginScreen() {
  const dark = useColorScheme() === 'dark';
  const p = palette(dark);
  const router = useRouter();
  const { login } = useAuth();

  const [name, setName] = useState('');
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showServer, setShowServer] = useState(false);
  const [primary, setPrimary] = useState('');
  const [fallback, setFallback] = useState('');
  const [serverLoaded, setServerLoaded] = useState(false);

  async function openServerPanel() {
    if (!serverLoaded) {
      const cfg = await getServerConfig();
      setPrimary(cfg.primary);
      setFallback(cfg.fallback);
      setServerLoaded(true);
    }
    setShowServer((v) => !v);
  }

  async function doLogin() {
    setError(null);
    if (!name.trim() || !pin.trim()) {
      setError('名字和密码都要填');
      return;
    }
    if (showServer) {
      await setServerConfig(primary, fallback);
    }
    setBusy(true);
    try {
      await login(name.trim(), pin.trim());
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      router.replace('/home');
    } catch (e) {
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      setError(e instanceof Error ? e.message : '登录失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: p.bg }} edges={['top', 'bottom']}>
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView
          contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: 26 }}
          keyboardShouldPersistTaps="handled"
        >
          <Text style={{ fontSize: 34, fontWeight: '700', color: p.text, letterSpacing: -0.8 }}>
            东西放哪了
          </Text>
          <Text style={{ fontSize: 15, color: p.textMuted, marginTop: 8, lineHeight: 22 }}>
            拍一下就知道它放在哪{'\n'}找东西时问一句就行
          </Text>

          <View style={{ marginTop: 40, gap: 12 }}>
            <Text style={{ fontSize: 12, fontWeight: '600', color: p.textMuted }}>名字</Text>
            <TextInput
              value={name}
              onChangeText={setName}
              placeholder="你叫什么"
              placeholderTextColor={p.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
              style={[
                styles.input,
                { backgroundColor: p.card, borderColor: p.border, color: p.text },
              ]}
            />

            <Text style={{ fontSize: 12, fontWeight: '600', color: p.textMuted, marginTop: 6 }}>
              密码
            </Text>
            <TextInput
              value={pin}
              onChangeText={setPin}
              placeholder="6 位数字"
              placeholderTextColor={p.textMuted}
              keyboardType="number-pad"
              secureTextEntry
              style={[
                styles.input,
                { backgroundColor: p.card, borderColor: p.border, color: p.text },
              ]}
            />

            {error ? (
              <Text style={{ color: p.danger, fontSize: 13, marginTop: 4 }}>{error}</Text>
            ) : null}

            <PrimaryButton
              label="进去"
              onPress={doLogin}
              loading={busy}
              dark={dark}
              style={{ marginTop: 14 }}
            />
          </View>

          {/* 服务器地址：默认收起，第一次用才需要填 */}
          <Pressable onPress={openServerPanel} style={{ marginTop: 28, alignSelf: 'center' }}>
            <Text style={{ fontSize: 13, color: p.textMuted }}>
              {showServer ? '收起服务器设置' : '服务器地址 ⚙︎'}
            </Text>
          </Pressable>

          {showServer ? (
            <View style={{ marginTop: 16, gap: 10 }}>
              <Text style={{ fontSize: 12, color: p.textMuted, lineHeight: 18 }}>
                主地址用你的域名（需要支持 IPv6）。备用地址建议填 Tailscale 地址——
                在外面某些网络下 IPv6 不通时，会自动切过去。
              </Text>
              <TextInput
                value={primary}
                onChangeText={setPrimary}
                placeholder="https://shiwu.example.com"
                placeholderTextColor={p.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                style={[
                  styles.input,
                  { backgroundColor: p.card, borderColor: p.border, color: p.text, fontSize: 14 },
                ]}
              />
              <TextInput
                value={fallback}
                onChangeText={setFallback}
                placeholder="备用：http://100.x.x.x:3000（可留空）"
                placeholderTextColor={p.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                style={[
                  styles.input,
                  { backgroundColor: p.card, borderColor: p.border, color: p.text, fontSize: 14 },
                ]}
              />
            </View>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  input: {
    height: 50,
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 15,
    fontSize: 16,
  },
});
