import React, { useCallback, useRef, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  Pressable,
  StyleSheet,
  useColorScheme,
  Switch,
  Alert,
  TextInput,
  Modal,
} from 'react-native';
import { useRouter, useFocusEffect } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { theme, palette } from './src/theme';
import { GhostButton, PrimaryButton, Divider, SectionTitle } from './src/components/ui';
import { api, getServerConfig, setServerConfig } from './src/api';
import { useAuth, usePlaces } from './src/store';
import { useSync } from './src/sync';
import { rescheduleLendReminders } from './src/notifications';

interface AiStats {
  items_total: number;
  ai_assisted: number;
  ai_accepted_unchanged: number;
  ai_edited: number;
  acceptance_rate: number | null;
  corrections_recorded: number;
  category_errors: { category: string; mistakes: number }[];
}

interface OpenLend {
  lend_id: number;
  item_id: string;
  item_name: string;
  to_person: string;
  days_out: number;
  overdue: boolean;
}

export default function SettingsScreen() {
  const dark = useColorScheme() === 'dark';
  const p = palette(dark);
  const router = useRouter();
  const { user, logout, aiEnabled, setAiEnabled } = useAuth();
  const { flat, refresh: refreshPlaces } = usePlaces();

  const [stats, setStats] = useState<{ items: number; places: number; open_lends: number; lost: number } | null>(null);
  const [aiStats, setAiStats] = useState<AiStats | null>(null);
  const [aiConfig, setAiConfig] = useState<{
    configured: boolean;
    key_masked: string | null;
    base_url: string;
    vision_model: string;
    chat_model: string;
    daily_limit: number;
  } | null>(null);
  const [aiConfigOpen, setAiConfigOpen] = useState(false);
  const [aiKey, setAiKey] = useState('');
  const [aiBase, setAiBase] = useState('');
  const [aiSaving, setAiSaving] = useState(false);
  const [lends, setLends] = useState<OpenLend[]>([]);
  const [serverOpen, setServerOpen] = useState(false);
  const [primary, setPrimary] = useState('');
  const [fallback, setFallback] = useState('');
  const [newRoom, setNewRoom] = useState('');
  const [busy, setBusy] = useState(false);

  // 改密码
  const [pinOpen, setPinOpen] = useState(false);
  const [oldPin, setOldPin] = useState('');
  const [newPin, setNewPin] = useState('');
  const [pinBusy, setPinBusy] = useState(false);

  // 改昵称
  const [nickOpen, setNickOpen] = useState(false);
  const [nickname, setNickname] = useState('');
  const [nickBusy, setNickBusy] = useState(false);

  async function doRename() {
    const n = nickname.trim();
    if (!n) return;
    setNickBusy(true);
    try {
      const r = await api.renameMe(n);
      // store 里的 user 也要跟着变，否则别的页面还显示旧名字；
      // 同时写回本地缓存，断网冷启动时显示的是新名字
      useAuth.getState().setUser(r.user);
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setNickOpen(false);
    } catch (e) {
      Alert.alert('改不了', e instanceof Error ? e.message : '未知错误');
    } finally {
      setNickBusy(false);
    }
  }

  function confirmClearCache() {
    Alert.alert(
      '清理本地缓存？',
      '只清这台手机上存的离线副本和同步游标，NAS 上的记录一张都不会少。还没补发的离线改动会保留，联网后继续自动同步。清理后离线时看不到内容，联网会自动重新下载。',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '清理',
          style: 'destructive',
          onPress: async () => {
            try {
              await useSync.getState().clearAll();
              Alert.alert('清好了', '联网后会自动重新下载。');
            } catch (e) {
              Alert.alert('没清成', e instanceof Error ? e.message : '未知错误');
            }
          },
        },
      ],
    );
  }

  async function doChangePin() {
    setPinBusy(true);
    try {
      await api.changePin(oldPin.trim(), newPin.trim());
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setPinOpen(false);
      setOldPin('');
      setNewPin('');
      Alert.alert('改好了', '其他设备需要用新密码重新登录。');
    } catch (e) {
      Alert.alert('改不了', e instanceof Error ? e.message : '未知错误');
    } finally {
      setPinBusy(false);
    }
  }

  function confirmLogoutAll() {
    Alert.alert(
      '退出其他所有设备？',
      '除了这台手机，其他设备上的登录都会失效。手机丢了就用这个。',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '全部退出',
          style: 'destructive',
          onPress: async () => {
            try {
              await api.logoutAll();
              Alert.alert('已退出', '其他设备需要重新登录。');
            } catch (e) {
              Alert.alert('操作失败', e instanceof Error ? e.message : '未知错误');
            }
          },
        },
      ],
    );
  }

  const loadGen = useRef(0);
  const load = useCallback(async () => {
    // 快速进出设置页多次时，只认最后一次加载的结果
    const gen = ++loadGen.current;
    try {
      const [s, l, cfg] = await Promise.all([
        api.stats(),
        api.openLends(),
        getServerConfig(),
      ]);
      if (gen !== loadGen.current) return;
      setStats(s);
      setLends(l.lends);
      setPrimary(cfg.primary);
      setFallback(cfg.fallback);
      if (user?.role === 'owner') {
        api.aiStats()
          .then((v) => { if (gen === loadGen.current) setAiStats(v); })
          .catch(() => {});
        api.aiConfig()
          .then((v) => {
            if (gen !== loadGen.current) return;
            setAiConfig(v);
            setAiBase(v.base_url);
          })
          .catch(() => {});
      } else {
        // 从 owner 降级（或换账号）后，旧的 owner AI 统计不能继续挂在页面上
        setAiStats(null);
        setAiConfig(null);
        setAiConfigOpen(false);
      }
    } catch {
      /* 设置页拉不到数据不阻塞使用 */
    }
  }, [user?.role]);

  useFocusEffect(
    useCallback(() => {
      load();
      // 设置页的「添加房间」依赖位置树。用户可能冷启动后直接进设置，
      // 首页还没 load 过，flat 是空的，添加按钮就会点了没反应。
      if (flat.length === 0) void refreshPlaces().catch(() => {});
    }, [load, flat.length, refreshPlaces]),
  );

  async function saveServer() {
    // 允许空地址会把整个 App 变成“所有请求都发往空字符串”，
    // 下一次登录会看到误导性的「名字或密码不对」。这里当场拦住。
    if (!primary.trim()) {
      Alert.alert('地址不能空', '至少填一个服务器地址，比如 http://192.168.6.66:8090。');
      return;
    }
    await setServerConfig(primary, fallback);
    setServerOpen(false);
    Alert.alert('已保存', '地址切换即刻生效。');
    load();
  }

  async function saveAiSettings() {
    const key = aiKey.trim();
    const base = aiBase.trim();
    const baseChanged = base !== (aiConfig?.base_url ?? '').trim();
    if (!key && !baseChanged) {
      Alert.alert('没有改动', '填一个 API Key，或者修改接口地址后再保存。');
      return;
    }

    setAiSaving(true);
    try {
      const r = await api.saveAiConfig({
        api_key: key || undefined,
        base_url: baseChanged ? base : undefined,
      });
      setAiConfig(r);
      setAiBase(r.base_url);
      setAiKey('');
      Alert.alert(
        'AI 接口已保存',
        r.configured
          ? '拍照识别和问答会立即使用 NAS 上保存的新配置。'
          : '还没配置 API Key；AI 识别会继续走手动填写。',
      );
    } catch (e) {
      Alert.alert('保存失败', e instanceof Error ? e.message : '未知错误');
    } finally {
      setAiSaving(false);
    }
  }

  function confirmClearAiKey() {
    Alert.alert(
      '清除 App 里保存的 AI Key？',
      '清除后会回落到部署时 deploy/.env 里的 AI_API_KEY；如果那边也没配，AI 识别就不能用。',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '清除',
          style: 'destructive',
          onPress: async () => {
            setAiSaving(true);
            try {
              const r = await api.saveAiConfig({ clear_key: true });
              setAiConfig(r);
              setAiBase(r.base_url);
              setAiKey('');
              Alert.alert('已清除', r.configured ? '当前仍在使用服务器环境变量里的 Key。' : '现在没有可用的 AI Key。');
            } catch (e) {
              Alert.alert('清除失败', e instanceof Error ? e.message : '未知错误');
            } finally {
              setAiSaving(false);
            }
          },
        },
      ],
    );
  }

  async function addRoom() {
    const root = flat.find((f) => !f.parent_id);
    if (!newRoom.trim()) return;
    if (!root) {
      // 之前这里直接 return，按钮看起来「点了没反应」。
      // 位置树还没加载到就明确告诉用户，而不是吞掉输入。
      Alert.alert('还没加载到位置', '下拉刷新首页或稍后再试一次。');
      return;
    }
    setBusy(true);
    try {
      await api.createPlace({ parent_id: root.id, name: newRoom.trim(), kind: 'room' });
      setNewRoom('');
      await refreshPlaces();
    } catch (e) {
      Alert.alert('建不了', e instanceof Error ? e.message : '未知错误');
    } finally {
      setBusy(false);
    }
  }

  function confirmLogout() {
    Alert.alert('退出登录？', '数据都还在服务器上，重新登录即可。', [
      { text: '取消', style: 'cancel' },
      {
        text: '退出',
        style: 'destructive',
        onPress: async () => {
          await logout();
          router.replace('/login');
        },
      },
    ]);
  }

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: p.bg }} edges={['top']}>
      <ScrollView contentContainerStyle={{ paddingBottom: 50 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 8 }}>
          <Pressable onPress={() => router.back()} hitSlop={12} style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}>
            <Text style={{ fontSize: 22, color: p.text }}>‹</Text>
          </Pressable>
          <Text style={{ fontSize: 17, fontWeight: '600', color: p.text, marginLeft: 6 }}>设置</Text>
        </View>

        {/* 概览 */}
        <View style={{ paddingHorizontal: 20, marginTop: 8 }}>
          <View style={[styles.statRow, { backgroundColor: p.card, borderColor: p.border }]}>
            <StatCell label="东西" value={stats?.items ?? 0} dark={dark} />
            <View style={[styles.statDivider, { backgroundColor: p.border }]} />
            <StatCell label="位置" value={stats?.places ?? 0} dark={dark} />
            <View style={[styles.statDivider, { backgroundColor: p.border }]} />
            <StatCell label="借出未还" value={stats?.open_lends ?? 0} dark={dark} highlight={(stats?.open_lends ?? 0) > 0} />
          </View>
        </View>

        {/* 借出未还 */}
        <View style={{ paddingHorizontal: 20, marginTop: 26 }}>
          <SectionTitle dark={dark}>借出去还没还的</SectionTitle>
          {lends.length === 0 ? (
            <Text style={{ fontSize: 13, color: p.textMuted }}>没有未归还的东西。</Text>
          ) : (
            <View style={[styles.card, { backgroundColor: p.card, borderColor: p.border }]}>
              {lends.map((l, i) => (
                <Pressable
                  key={l.lend_id}
                  onPress={() => router.push(`/item/${l.item_id}`)}
                  style={({ pressed }) => ({
                    padding: 14,
                    opacity: pressed ? 0.6 : 1,
                    borderTopWidth: i === 0 ? 0 : StyleSheet.hairlineWidth,
                    borderTopColor: p.border,
                  })}
                >
                  <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                    <Text style={{ fontSize: 14, color: p.text, flex: 1 }} numberOfLines={1}>
                      {l.item_name}
                    </Text>
                    <Text style={{ fontSize: 12, color: l.overdue ? theme.color.danger : p.textMuted }}>
                      {l.days_out} 天
                    </Text>
                  </View>
                  <Text style={{ fontSize: 12, color: p.textMuted, marginTop: 2 }}>
                    借给 {l.to_person}
                  </Text>
                </Pressable>
              ))}
            </View>
          )}
        </View>

        {/* AI */}
        <View style={{ paddingHorizontal: 20, marginTop: 26 }}>
          <SectionTitle dark={dark}>AI</SectionTitle>
          <View style={[styles.card, { backgroundColor: p.card, borderColor: p.border }]}>
            <View style={{ flexDirection: 'row', alignItems: 'center', padding: 14 }}>
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 14, color: p.text }}>拍照后自动识别</Text>
                <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 3, lineHeight: 16 }}>
                  关掉后拍照直接进手填表单，不调用 AI、不花钱
                </Text>
              </View>
              <Switch
                value={aiEnabled}
                onValueChange={setAiEnabled}
                trackColor={{ true: p.primary, false: dark ? '#3A342A' : '#E7E2DB' }}
              />
            </View>

            {user?.role === 'owner' ? (
              <>
                <Divider dark={dark} />

                <Pressable
                  onPress={() => setAiConfigOpen((v) => !v)}
                  style={({ pressed }) => ({ padding: 14, opacity: pressed ? 0.6 : 1 })}
                >
                  <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                    <View style={{ flex: 1 }}>
                      <Text style={{ fontSize: 14, color: p.text }}>AI 接口密钥</Text>
                      <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 3, lineHeight: 16 }}>
                        {aiConfig?.configured
                          ? `已配置 ${aiConfig.key_masked ?? ''}，全家共用`
                          : '未配置，拍照后只能手动填名称'}
                      </Text>
                    </View>
                    <Text style={{ fontSize: 12, color: p.primary }}>{aiConfigOpen ? '收起' : '设置'}</Text>
                  </View>
                </Pressable>

                {aiConfigOpen ? (
                  <>
                    <Divider dark={dark} />
                    <View style={{ padding: 14, gap: 10 }}>
                      <Text style={{ fontSize: 11, color: p.textMuted, lineHeight: 17 }}>
                        Key 只保存在 NAS 的数据库里，接口只回显掩码，不会下发到家人手机。
                        {'\n'}留空表示不改已有 Key；换 Key 后立即生效，不需要重启容器。
                      </Text>
                      <TextInput
                        value={aiKey}
                        onChangeText={setAiKey}
                        placeholder={
                          aiConfig?.configured
                            ? `已配置 ${aiConfig.key_masked ?? ''}，留空不改`
                            : 'sk-... / 阿里云百炼 DashScope Key'
                        }
                        placeholderTextColor={p.textMuted}
                        secureTextEntry
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={{
                          height: 44,
                          borderRadius: theme.radius.sm,
                          borderWidth: StyleSheet.hairlineWidth,
                          borderColor: p.border,
                          paddingHorizontal: 12,
                          fontSize: 13,
                          color: p.text,
                          backgroundColor: dark ? '#2A251D' : '#FAF8F5',
                        }}
                      />
                      <TextInput
                        value={aiBase}
                        onChangeText={setAiBase}
                        placeholder="接口地址（可选，默认阿里云百炼兼容端点）"
                        placeholderTextColor={p.textMuted}
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={{
                          height: 44,
                          borderRadius: theme.radius.sm,
                          borderWidth: StyleSheet.hairlineWidth,
                          borderColor: p.border,
                          paddingHorizontal: 12,
                          fontSize: 13,
                          color: p.text,
                          backgroundColor: dark ? '#2A251D' : '#FAF8F5',
                        }}
                      />
                      <View style={{ flexDirection: 'row', gap: 8 }}>
                        <PrimaryButton
                          label="保存 AI 配置"
                          onPress={saveAiSettings}
                          loading={aiSaving}
                          dark={dark}
                          style={{ flex: 1, height: 44 }}
                        />
                        {aiConfig?.configured ? (
                          <GhostButton
                            label="清除 Key"
                            onPress={confirmClearAiKey}
                            disabled={aiSaving}
                            dark={dark}
                            style={{ width: 96, height: 44 }}
                          />
                        ) : null}
                      </View>
                    </View>
                  </>
                ) : null}
              </>
            ) : null}

            <Divider dark={dark} />

            <Pressable
              onPress={async () => {
                try {
                  const r = await rescheduleLendReminders();
                  Alert.alert(
                    '提醒已重排',
                    r.scheduled > 0
                      ? `已排好 ${r.scheduled} 条提醒${r.overdue > 0 ? `，其中 ${r.overdue} 件已超期` : ''}。\n\n提醒是本地通知：不用联网也会弹，但需要你偶尔打开 App 重新排期。`
                      : '目前没有需要提醒的借出。',
                  );
                } catch (e) {
                  Alert.alert('排不了提醒', e instanceof Error ? e.message : '未知错误');
                }
              }}
              style={({ pressed }) => ({ padding: 14, opacity: pressed ? 0.6 : 1 })}
            >
              <Text style={{ fontSize: 14, color: p.text }}>重排借出提醒</Text>
              <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 3 }}>
                本地通知，到期和超期时提醒你
              </Text>
            </Pressable>

            {aiStats ? (
              <>
                <Divider dark={dark} />
                <View style={{ padding: 14 }}>
                  <Text style={{ fontSize: 12, color: p.textMuted, lineHeight: 19 }}>
                    AI 识别了 {aiStats.ai_assisted} 件，其中 {aiStats.ai_accepted_unchanged} 件你没改就收下了
                    {aiStats.acceptance_rate !== null
                      ? `（准确率 ${Math.round(aiStats.acceptance_rate * 100)}%）`
                      : ''}
                    。已从你的修改里学到 {aiStats.corrections_recorded} 条经验。
                  </Text>
                  {aiStats.category_errors.length > 0 ? (
                    <Text style={{ fontSize: 12, color: p.warning, marginTop: 8 }}>
                      最常认错的分类：{aiStats.category_errors.slice(0, 3).map((c) => c.category).join('、')}
                    </Text>
                  ) : null}
                </View>
              </>
            ) : null}
          </View>
        </View>

        {/* 更多工具 */}
        <View style={{ paddingHorizontal: 20, marginTop: 26 }}>
          <SectionTitle dark={dark}>更多</SectionTitle>
          <View style={[styles.card, { backgroundColor: p.card, borderColor: p.border }]}>
            <ToolRow
              label="长期没动过"
              hint="一年没碰的东西，该处理了"
              dark={dark}
              onPress={() => router.push('/stale')}
            />
            <Divider dark={dark} />
            <ToolRow
              label="导出清单"
              hint="CSV / JSON，用于搬家清点或备份"
              dark={dark}
              onPress={() => router.push('/export')}
            />
            <Divider dark={dark} />
            <ToolRow
              label="AI 学得怎么样"
              hint="识别准确率、它总认错什么"
              dark={dark}
              onPress={() => router.push('/ai-insights')}
            />
          </View>
        </View>

        {/* 位置管理 */}
        <View style={{ paddingHorizontal: 20, marginTop: 26 }}>
          <SectionTitle dark={dark}>加一个房间</SectionTitle>
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <TextInput
              value={newRoom}
              onChangeText={setNewRoom}
              placeholder="比如：书房"
              placeholderTextColor={p.textMuted}
              style={{
                flex: 1,
                height: 46,
                borderRadius: theme.radius.md,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.border,
                paddingHorizontal: 13,
                fontSize: 15,
                color: p.text,
                backgroundColor: p.card,
              }}
            />
            <PrimaryButton
              label="添加"
              onPress={addRoom}
              loading={busy}
              disabled={!newRoom.trim()}
              dark={dark}
              style={{ width: 84, height: 46 }}
            />
          </View>
        </View>

        {/* 服务器 */}
        <View style={{ paddingHorizontal: 20, marginTop: 26 }}>
          <SectionTitle dark={dark}>服务器</SectionTitle>
          <View style={[styles.card, { backgroundColor: p.card, borderColor: p.border }]}>
            <Pressable
              onPress={() => setServerOpen((v) => !v)}
              style={({ pressed }) => ({ padding: 14, opacity: pressed ? 0.6 : 1 })}
            >
              <Text style={{ fontSize: 14, color: p.text }}>{serverOpen ? '收起' : '地址设置'}</Text>
              <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 3 }} numberOfLines={1}>
                {primary || '未设置'}
              </Text>
            </Pressable>

            {serverOpen ? (
              <>
                <Divider dark={dark} />
                <View style={{ padding: 14, gap: 10 }}>
                  <Text style={{ fontSize: 11, color: p.textMuted, lineHeight: 17 }}>
                    主地址填域名（需 IPv6）。备用填 Tailscale 地址，主地址不通时自动切换。
                  </Text>
                  <TextInput
                    value={primary}
                    onChangeText={setPrimary}
                    placeholder="https://shiwu.example.com"
                    placeholderTextColor={p.textMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={{
                      height: 44,
                      borderRadius: theme.radius.sm,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: p.border,
                      paddingHorizontal: 12,
                      fontSize: 13,
                      color: p.text,
                      backgroundColor: dark ? '#2A251D' : '#FAF8F5',
                    }}
                  />
                  <TextInput
                    value={fallback}
                    onChangeText={setFallback}
                    placeholder="备用地址（可留空）"
                    placeholderTextColor={p.textMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={{
                      height: 44,
                      borderRadius: theme.radius.sm,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: p.border,
                      paddingHorizontal: 12,
                      fontSize: 13,
                      color: p.text,
                      backgroundColor: dark ? '#2A251D' : '#FAF8F5',
                    }}
                  />
                  <PrimaryButton label="保存" onPress={saveServer} dark={dark} style={{ height: 44 }} />
                </View>
              </>
            ) : null}
          </View>
        </View>

        {/* 账号 */}
        <View style={{ paddingHorizontal: 20, marginTop: 26 }}>
          <SectionTitle dark={dark}>账号</SectionTitle>
          <View style={[styles.card, { backgroundColor: p.card, borderColor: p.border }]}>
            <Pressable
              onPress={() => {
                setNickname(user?.name ?? '');
                setNickOpen(true);
              }}
              style={({ pressed }) => ({ padding: 14, opacity: pressed ? 0.6 : 1 })}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                <Text style={{ fontSize: 14, color: p.text, flex: 1 }}>{user?.name ?? '未登录'}</Text>
                <Text style={{ fontSize: 12, color: p.primary }}>改昵称</Text>
              </View>
              <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 3 }}>
                {user?.role === 'owner' ? '管理员' : '家庭成员'} · 你记的东西会标上这个名字
              </Text>
            </Pressable>
            <Divider dark={dark} />
            <Pressable
              onPress={() => setPinOpen(true)}
              style={({ pressed }) => ({ padding: 14, opacity: pressed ? 0.6 : 1 })}
            >
              <Text style={{ fontSize: 14, color: p.text }}>修改密码</Text>
              <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 3 }}>
                改完后其他设备需要重新登录
              </Text>
            </Pressable>
            <Divider dark={dark} />
            <Pressable
              onPress={confirmLogoutAll}
              style={({ pressed }) => ({ padding: 14, opacity: pressed ? 0.6 : 1 })}
            >
              <Text style={{ fontSize: 14, color: p.text }}>退出其他所有设备</Text>
              <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 3 }}>
                手机丢了的话用这个
              </Text>
            </Pressable>
            <Divider dark={dark} />
            <Pressable onPress={confirmLogout} style={({ pressed }) => ({ padding: 14, opacity: pressed ? 0.6 : 1 })}>
              <Text style={{ fontSize: 14, color: p.danger }}>退出登录</Text>
            </Pressable>
          </View>
        </View>

        {/* 本地缓存 */}
        <View style={{ paddingHorizontal: 20, marginTop: 26 }}>
          <SectionTitle dark={dark}>这台手机上存的</SectionTitle>
          <View style={[styles.card, { backgroundColor: p.card, borderColor: p.border }]}>
            <Pressable
              onPress={confirmClearCache}
              style={({ pressed }) => ({ padding: 14, opacity: pressed ? 0.6 : 1 })}
            >
              <Text style={{ fontSize: 14, color: p.text }}>清理本地缓存</Text>
              <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 3, lineHeight: 17 }}>
                手机里存的是离线看的副本。清掉不影响 NAS 上的数据，
                还没补发的离线改动会保留；离线也能看的内容会在联网后重新下载。
              </Text>
            </Pressable>
          </View>
        </View>

        <Text style={{ fontSize: 11, color: p.textMuted, textAlign: 'center', marginTop: 30 }}>
          东西放哪了 · 数据都存在你自己的 NAS 上
        </Text>
      </ScrollView>

      {/* 改密码弹窗 */}
      <Modal visible={pinOpen} transparent animationType="fade" onRequestClose={() => setPinOpen(false)}>
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', alignItems: 'center', justifyContent: 'center', padding: 30 }}>
          <View style={{ backgroundColor: p.card, borderRadius: theme.radius.xl, padding: 22, width: '100%' }}>
            <Text style={{ fontSize: 17, fontWeight: '600', color: p.text, marginBottom: 14 }}>
              修改密码
            </Text>

            <Text style={{ fontSize: 12, color: p.textMuted, marginBottom: 6 }}>原密码</Text>
            <TextInput
              value={oldPin}
              onChangeText={setOldPin}
              secureTextEntry
              placeholder="现在的密码"
              placeholderTextColor={p.textMuted}
              style={[styles.pinInput, { color: p.text, borderColor: p.border, backgroundColor: dark ? '#2A251D' : '#FAF8F5' }]}
            />

            <Text style={{ fontSize: 12, color: p.textMuted, marginTop: 12, marginBottom: 6 }}>新密码</Text>
            <TextInput
              value={newPin}
              onChangeText={setNewPin}
              secureTextEntry
              placeholder="至少 6 位，字母数字都行"
              placeholderTextColor={p.textMuted}
              style={[styles.pinInput, { color: p.text, borderColor: p.border, backgroundColor: dark ? '#2A251D' : '#FAF8F5' }]}
            />

            <View style={{ flexDirection: 'row', gap: 10, marginTop: 18 }}>
              <GhostButton label="取消" onPress={() => setPinOpen(false)} dark={dark} style={{ flex: 1 }} />
              <PrimaryButton
                label="改"
                onPress={doChangePin}
                loading={pinBusy}
                disabled={!oldPin.trim() || newPin.trim().length < 6}
                dark={dark}
                style={{ flex: 1 }}
              />
            </View>
          </View>
        </View>
      </Modal>

      {/* 改昵称弹窗 */}
      <Modal visible={nickOpen} transparent animationType="fade" onRequestClose={() => setNickOpen(false)}>
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', alignItems: 'center', justifyContent: 'center', padding: 30 }}>
          <View style={{ backgroundColor: p.card, borderRadius: theme.radius.xl, padding: 22, width: '100%' }}>
            <Text style={{ fontSize: 17, fontWeight: '600', color: p.text, marginBottom: 6 }}>
              改昵称
            </Text>
            <Text style={{ fontSize: 12, color: p.textMuted, marginBottom: 14, lineHeight: 18 }}>
              一家人的记录混在一起，谁记的就靠这个名字区分。改完历史记录上的名字会一起变。
            </Text>

            <TextInput
              value={nickname}
              onChangeText={setNickname}
              placeholder="比如：妈妈"
              placeholderTextColor={p.textMuted}
              maxLength={30}
              autoFocus
              style={[styles.pinInput, { color: p.text, borderColor: p.border, backgroundColor: dark ? '#2A251D' : '#FAF8F5' }]}
            />

            <View style={{ flexDirection: 'row', gap: 10, marginTop: 18 }}>
              <GhostButton label="取消" onPress={() => setNickOpen(false)} dark={dark} style={{ flex: 1 }} />
              <PrimaryButton
                label="保存"
                onPress={doRename}
                loading={nickBusy}
                disabled={!nickname.trim() || nickname.trim() === user?.name}
                dark={dark}
                style={{ flex: 1 }}
              />
            </View>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

function ToolRow({
  label,
  hint,
  dark,
  onPress,
}: {
  label: string;
  hint: string;
  dark: boolean;
  onPress: () => void;
}) {
  const p = palette(dark);
  return (
    <Pressable onPress={onPress} style={({ pressed }) => ({ padding: 14, opacity: pressed ? 0.6 : 1 })}>
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        <Text style={{ fontSize: 14, color: p.text, flex: 1 }}>{label}</Text>
        <Text style={{ fontSize: 15, color: p.textFaint }}>›</Text>
      </View>
      <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 3 }}>{hint}</Text>
    </Pressable>
  );
}

function StatCell({ label, value, dark, highlight }: { label: string; value: number; dark: boolean; highlight?: boolean }) {
  const p = palette(dark);
  return (
    <View style={{ flex: 1, alignItems: 'center', paddingVertical: 16 }}>
      <Text style={{ fontSize: 22, fontWeight: '700', color: highlight ? p.warning : p.text }}>
        {value}
      </Text>
      <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 2 }}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  statRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: theme.radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
  },
  statDivider: { width: StyleSheet.hairlineWidth, height: 34 },
  card: {
    borderRadius: theme.radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  pinInput: {
    height: 44,
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 13,
    fontSize: 15,
  },
});
