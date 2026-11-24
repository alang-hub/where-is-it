import 'react-native-gesture-handler';
import React, { useEffect, useState } from 'react';
import { Stack, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import * as SplashScreen from 'expo-splash-screen';
import { useAuth, clearLocalSession } from './src/store';
import { useSync } from './src/sync';
import { rescheduleLendReminders } from './src/notifications';
import { setUnauthorizedHandler } from './src/api';

/**
 * 启动图要一直显示到认证状态读完为止。
 *
 * 不这么做的话，原生启动图会在 JS 引擎起来后立刻消失，
 * 而此时 init() 还没跑完（要读 SecureStore 里存的 token），
 * 用户看到的是纯白屏闪一下——比多看半秒 Logo 难看得多。
 *
 * 调用要放在模块顶层，早于任何 await。
 */
SplashScreen.preventAutoHideAsync().catch(() => {
  /* 已经隐藏过就会抛错，忽略 */
});

export default function RootLayout() {
  const { init, ready, token } = useAuth();
  const { sync, pull } = useSync();
  const router = useRouter();
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    init();
  }, []);

  // token 运行期失效（被别处踢下线/过期）：所有业务请求会 401，
  // 这里统一清掉本地登录态并回登录页，而不是让每个页面各弹一次错还卡在已登录态。
  useEffect(() => {
    setUnauthorizedHandler(() => {
      // 必须清干净缓存和离线队列，不能只清 token：
      // 否则下一个账号登录时，上一个账号的待同步操作会被推到他名下（串号）。
      // 用 clearLocalSession 而不是 logout()：后者会再发 api.logout()，
      // 用失效 token 请求会再次触发 401 → 递归。
      clearLocalSession().catch(() => {});
      useAuth.setState({ token: null, user: null });
      router.replace('/login');
    });
    return () => setUnauthorizedHandler(null);
  }, [router]);

  // 登录后：先做一次完整同步，再排期借出提醒
  useEffect(() => {
    if (!ready || !token) return;
    let alive = true;

    (async () => {
      await sync();
      if (!alive) return;
      // 通知排期失败不影响使用，静默处理
      rescheduleLendReminders().catch(() => {});
    })();

    // 每 5 分钟轻量拉一次，保证多个人同时用时数据不会太滞后
    const timer = setInterval(() => {
      if (alive) pull();
    }, 5 * 60 * 1000);

    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [ready, token, sync, pull]);

  // 认证状态读完就收起启动图
  useEffect(() => {
    if (!ready || hidden) return;
    setHidden(true);
    SplashScreen.hideAsync().catch(() => {});
  }, [ready, hidden]);

  if (!ready) return null;

  return (
    <>
      <StatusBar style="auto" />
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: 'transparent' },
          animation: 'slide_from_right',
        }}
      >
        <Stack.Screen name="index" />
        <Stack.Screen name="login" options={{ animation: 'fade' }} />
        <Stack.Screen
          name="scan"
          options={{ presentation: 'fullScreenModal', animation: 'slide_from_bottom' }}
        />
        <Stack.Screen
          name="add-text"
          options={{ presentation: 'modal', animation: 'slide_from_bottom' }}
        />
        <Stack.Screen name="home" />
        <Stack.Screen name="chat" />
        <Stack.Screen name="item/[id]" />
        <Stack.Screen name="place/[id]" />
        <Stack.Screen name="search" />
        <Stack.Screen name="settings" />
        <Stack.Screen name="label/[id]" />
        <Stack.Screen name="scan-label" options={{ presentation: 'fullScreenModal', animation: 'slide_from_bottom' }} />
        <Stack.Screen name="stale" />
        <Stack.Screen name="export" />
        <Stack.Screen name="ai-insights" />
      </Stack>
    </>
  );
}
