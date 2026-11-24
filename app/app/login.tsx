import React, { useEffect, useRef, useState } from 'react';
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
import { getServerConfig, setServerConfig, describeBaseHint } from './src/api';
import { api } from './src/api';

export default function LoginScreen() {
  const dark = useColorScheme() === 'dark';
  const p = palette(dark);
  const router = useRouter();
  const { login, register } = useAuth();

  const [name, setName] = useState('');
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showServer, setShowServer] = useState(false);
  const [primary, setPrimary] = useState('');
  const [fallback, setFallback] = useState('');
  const [serverLoaded, setServerLoaded] = useState(false);

  /** 'login' 日常登录 / 'register' 注册新账号 */
  const [mode, setMode] = useState<'login' | 'register'>('login');
  /** 系统里已有多少用户。0 说明还没人注册过，第一个会自动成为管理员 */
  const [initialized, setInitialized] = useState(true);
  /** 注册已有系统时需要邀请码 */
  const [code, setCode] = useState('');
  /** authStatus 探测代号：只接受最新一次结果 */
  const authStatusGen = useRef(0);
  /** 登录/注册提交的同步锁：setBusy 是异步 state，连点两下会发两次请求 */
  const loginLock = useRef(false);

  /**
   * 首次进入就读一次服务器配置。
   *
   * 之前是「点了才读」，后果是：新装的 App 服务器地址为空，
   * 用户填完名字密码点「进去」，请求发到空地址，报错却是
   * 「名字或密码不对」——看起来像密码错了，实际是没配地址。
   * 地址为空时必须主动把面板摊开，并用一句话说清楚。
   */
  useEffect(() => {
    (async () => {
      const cfg = await getServerConfig();
      setPrimary(cfg.primary);
      setFallback(cfg.fallback);
      setServerLoaded(true);
      if (!cfg.primary) setShowServer(true);
    })();
  }, []);

  /**
   * 探一下系统有没有账号。
   * 没账号 → 直接切到注册模式（否则用户会到处找「注册」按钮却找不到）
   *
   * 只在配置读完后探一次。之前依赖 primary，用户在地址框逐字输入时
   * 每敲一个字符就发一次 authStatus()——而 authStatus 用的是**已保存的**
   * 配置，不是正在输入的 primary，所以这些请求全是打向旧地址的冗余请求，
   * 且无代号，旧响应可能最后覆盖 mode/initialized。新地址在登录/注册时才
   * 由 setServerConfig 保存，那时自然会用新地址。
   */
  useEffect(() => {
    if (!serverLoaded) return;
    const gen = ++authStatusGen.current;
    (async () => {
      try {
        const st = await api.authStatus();
        if (gen !== authStatusGen.current) return;
        setInitialized(st.initialized);
        if (!st.initialized) setMode('register');
      } catch {
        // 探不到（地址还没填对）就保持登录模式，让用户先解决地址问题
      }
    })();
  }, [serverLoaded]);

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
    if (loginLock.current) return;
    loginLock.current = true;
    try {
      await doLoginInner();
    } finally {
      loginLock.current = false;
    }
  }

  async function doLoginInner() {
    setError(null);
    if (!name.trim() || !pin.trim()) {
      setError('名字和密码都要填');
      return;
    }

    // 地址为空时请求会发到空字符串，报错信息会误导成密码错
    if (!primary.trim()) {
      setShowServer(true);
      setError('请先填服务器地址，比如 http://192.168.6.66:8090');
      return;
    }

    if (showServer || serverLoaded) {
      await setServerConfig(primary, fallback);
    }
    if (mode === 'register' && pin.trim().length < 6) {
      setError('密码至少 6 位');
      return;
    }
    if (mode === 'register') {
      /**
       * 第一次装 App 时，authStatus 是在“服务器地址还没填”的时候探的，
       * 必然失败，initialized 会停在默认 true。用户填完地址、选注册，
       * 这里就会误以为系统里已经有账号、强制要邀请码——第一个用户被卡死，
       * 而服务端其实允许第一人直接注册。
       *
       * 保存完地址后用新地址重新探一次；探不到时不要拦，交给注册接口
       * 用它自己的错误信息判断，至少不会把首装用户挡在门外。
       */
      let needsCode = initialized;
      try {
        const st = await api.authStatus();
        needsCode = st.initialized;
        setInitialized(st.initialized);
        if (!st.initialized) setMode('register');
      } catch {
        needsCode = false;
      }
      if (needsCode && !code.trim()) {
        setError('请填写邀请码，问家里第一个注册的人要');
        return;
      }
    }

    setBusy(true);
    try {
      if (mode === 'register') {
        await register(name.trim(), pin.trim(), code.trim() || undefined);
      } else {
        await login(name.trim(), pin.trim());
      }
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
              placeholder={mode === 'register' ? '至少 6 位，字母数字都行' : '你的密码'}
              placeholderTextColor={p.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry
              style={[
                styles.input,
                { backgroundColor: p.card, borderColor: p.border, color: p.text },
              ]}
            />

            {/* 邀请码：只有「已有账号 + 注册新成员」时才出现 */}
            {mode === 'register' && initialized ? (
              <>
                <Text style={{ fontSize: 12, fontWeight: '600', color: p.textMuted, marginTop: 6 }}>
                  邀请码
                </Text>
                <TextInput
                  value={code}
                  onChangeText={setCode}
                  placeholder="问家里第一个注册的人要"
                  placeholderTextColor={p.textMuted}
                  autoCapitalize="characters"
                  autoCorrect={false}
                  style={[
                    styles.input,
                    { backgroundColor: p.card, borderColor: p.border, color: p.text },
                  ]}
                />
              </>
            ) : null}

            {mode === 'register' && !initialized ? (
              <View
                style={{
                  backgroundColor: dark ? '#3A2A1A' : '#FDF0E4',
                  borderRadius: 10,
                  padding: 12,
                  marginTop: 6,
                }}
              >
                <Text style={{ fontSize: 12, color: theme.color.primary, lineHeight: 19 }}>
                  这是第一个账号，注册后成为管理员。
                  {'\n'}之后家人注册需要你给的邀请码（在服务器日志里）。
                </Text>
              </View>
            ) : null}

            {error ? (
              <Text style={{ color: p.danger, fontSize: 13, marginTop: 4 }}>{error}</Text>
            ) : null}

            <PrimaryButton
              label={
                mode === 'register'
                  ? initialized
                    ? '注册并进入'
                    : '创建并进入'
                  : '进去'
              }
              onPress={doLogin}
              loading={busy}
              dark={dark}
              style={{ marginTop: 14 }}
            />

            {/* 登录 / 注册切换 */}
            <Pressable
              onPress={() => {
                setMode(mode === 'login' ? 'register' : 'login');
                setError(null);
              }}
              style={{ marginTop: 16, alignSelf: 'center' }}
            >
              <Text style={{ fontSize: 13, color: theme.color.primary }}>
                {mode === 'login' ? '还没有账号？注册' : '已有账号？登录'}
              </Text>
            </Pressable>
          </View>

          {/* 服务器地址：默认收起，第一次用才需要填 */}
          <Pressable onPress={openServerPanel} style={{ marginTop: 28, alignSelf: 'center' }}>
            <Text style={{ fontSize: 13, color: p.textMuted }}>
              {showServer ? '收起服务器设置' : '服务器地址 ⚙︎'}
            </Text>
          </Pressable>

          {showServer ? (
            <View style={{ marginTop: 16, gap: 10 }}>
              {!primary.trim() ? (
                <View
                  style={{
                    backgroundColor: dark ? '#3A2A1A' : '#FDF0E4',
                    borderRadius: 10,
                    padding: 12,
                  }}
                >
                  <Text style={{ fontSize: 13, color: theme.color.primary, lineHeight: 20 }}>
                    第一次用要先填服务器地址，否则连不上——报错会显示成「名字或密码不对」。
                    {'\n'}局域网填 http://192.168.6.66:8090 这样。
                  </Text>
                </View>
              ) : null}
              <Text style={{ fontSize: 12, color: p.textMuted, lineHeight: 18 }}>
                主地址用你的域名（需要支持 IPv6）。备用地址建议填 Tailscale 地址——
                在外面某些网络下 IPv6 不通时，会自动切过去。
              </Text>
              <TextInput
                value={primary}
                onChangeText={setPrimary}
                placeholder="http://192.168.6.66:8090 或 https://你的域名"
                placeholderTextColor={p.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                style={[
                  styles.input,
                  { backgroundColor: p.card, borderColor: p.border, color: p.text, fontSize: 14 },
                ]}
              />
              {describeBaseHint(primary) ? (
                <Text style={{ fontSize: 12, color: theme.color.danger }}>
                  {describeBaseHint(primary)}
                </Text>
              ) : null}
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
