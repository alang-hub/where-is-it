import 'react-native-gesture-handler';
import React, { useEffect } from 'react';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useAuth, usePlaces } from './src/store';
import { useSync } from './src/sync';
import { rescheduleLendReminders } from './src/notifications';

export default function RootLayout() {
  const { init, ready, token } = useAuth();
  const { sync, pull } = useSync();

  useEffect(() => {
    init();
  }, []);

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
