import React, { useEffect } from 'react';
import { ActivityIndicator, useColorScheme } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { palette } from './src/theme';

/**
 * 旧问答页（兼容转发）
 *
 * 主入口已经换成 /chat 的对话框：找东西很少一次问清楚，
 * 「那户口本呢」「还有别的吗」这种追问才是真实用法，
 * 一次性搜索每问一句都要重打上下文，答完还消失。
 *
 * 这个页面留着是因为还有入口会指向它（旧深链、二维码）。
 * 它不再自己走一套并行的问答逻辑，而是直接转发给对话页——
 * 两套问答并存只会让行为不一致，还多一份要维护的代码。
 */
export default function SearchScreen() {
  const dark = useColorScheme() === 'dark';
  const router = useRouter();
  const params = useLocalSearchParams<{ q?: string }>();

  useEffect(() => {
    if (params.q) {
      router.replace({ pathname: '/chat', params: { q: params.q } });
    } else {
      router.replace('/chat');
    }
    // 依赖要含 params.q：组件实例被复用、q 从 A 变成 B 时也要重新转发，
    // 否则停在转圈页永不跳转。
  }, [params.q, router]);

  return (
    <SafeAreaView
      style={{ flex: 1, backgroundColor: palette(dark).bg, alignItems: 'center', justifyContent: 'center' }}
      edges={['top']}
    >
      <ActivityIndicator />
    </SafeAreaView>
  );
}
