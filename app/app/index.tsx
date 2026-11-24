import { Redirect } from 'expo-router';
import { useAuth } from './src/store';

/** 入口：已登录去首页，未登录去登录页 */
export default function Index() {
  const { token, ready } = useAuth();
  if (!ready) return null;
  return token ? <Redirect href="/home" /> : <Redirect href="/login" />;
}
