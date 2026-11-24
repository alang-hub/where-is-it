import React, { useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  Pressable,
  StyleSheet,
  useColorScheme,
  Alert,
  ActivityIndicator,
} from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { theme, palette } from './src/theme';
import { PrimaryButton, GhostButton, SectionTitle } from './src/components/ui';
import { api, getServerConfig, notifyUnauthorized } from './src/api';

/**
 * 导出页
 *
 * 不做内嵌文件生成——服务端直接吐 CSV（带 BOM，Excel 中文不乱码），
 * 客户端只需把地址拼好、用系统浏览器打开下载。
 * 这样导出的是全量真实数据，不受客户端缓存完整度影响。
 */
export default function ExportScreen() {
  const dark = useColorScheme() === 'dark';
  const p = palette(dark);
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);

  async function openExport(format: 'csv' | 'json') {
    setBusy(true);
    try {
      // 导出接口要认证。和其它请求一样主/备都试：只打主地址的话，
      // 人在外面（主地址只在内网可达）导出会直接失败，而其实备用地址是通的。
      const { getToken } = await import('./src/api');
      const token = await getToken();
      const { primary, fallback } = await getServerConfig();
      const bases = [primary, fallback].filter(Boolean);
      if (!bases.length) throw new Error('还没设置服务器地址');

      let res: Response | null = null;
      let lastError = '连不上服务器';
      for (const base of bases) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 20_000);
        try {
          const r = await fetch(`${base}/api/export?format=${format}`, {
            headers: { authorization: `Bearer ${token}` },
            signal: ctrl.signal,
          });
          if (r.ok) {
            res = r;
            break;
          }
          // 导出是裸 fetch，绕过了 request() 的全局 401 处理。
          // token 失效时这里必须复用它，不能只弹一句「导出失败（401）」把用户留在原地。
          if (r.status === 401) {
            notifyUnauthorized();
            // 用 4xx 前缀让下面的 catch 直接抛出，不再拿失效 token 去试备用地址
            throw new Error('导出失败（401，登录已失效）');
          }
          // 4xx 是业务拒绝（没权限/参数错），换地址也没用，直接报
          if (r.status < 500) throw new Error(`导出失败（${r.status}）`);
          lastError = `导出失败（${r.status}）`;
        } catch (e) {
          if (e instanceof Error && e.message.startsWith('导出失败（4')) throw e;
          lastError = e instanceof Error ? e.message : '连不上服务器';
        } finally {
          clearTimeout(timer);
        }
      }
      if (!res) throw new Error(lastError);

      if (format === 'json') {
        const data = await res.json();
        setPreview(JSON.stringify(data, null, 2).slice(0, 1200));
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        return;
      }

      // CSV 同样要带 token 用 fetch 取。之前用 Linking.openURL 裸地址，
      // 系统浏览器 GET 带不上 Authorization header → 必然拿到 401 的 JSON，
      // 用户存的 "CSV" 其实是一行错误提示。
      const csv = await res.text();
      if (!csv.trim()) throw new Error('导出内容是空的');

      // 通过系统分享面板交给用户：iOS 上可选「存储到文件」另存为 .csv，
      // 再交给 Excel/Numbers 打开。Share 是 RN 内置，无需额外原生依赖。
      const { Share } = await import('react-native');
      const stamp = new Date().toISOString().slice(0, 10);
      await Share.share(
        { message: csv, title: `东西清单-${stamp}.csv` },
        { dialogTitle: '保存清单（可存储到文件后用 Excel 打开）' },
      );
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch (e) {
      Alert.alert('导出失败', e instanceof Error ? e.message : '未知错误');
    } finally {
      setBusy(false);
    }
  }

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: p.bg }} edges={['top']}>
      <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 8 }}>
        <Pressable onPress={() => router.back()} hitSlop={12} style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}>
          <Text style={{ fontSize: 22, color: p.text }}>‹</Text>
        </Pressable>
        <Text style={{ fontSize: 17, fontWeight: '600', color: p.text, marginLeft: 6 }}>导出清单</Text>
      </View>

      <ScrollView contentContainerStyle={{ padding: 20, paddingBottom: 40 }}>
        <Text style={{ fontSize: 13, color: p.textMuted, lineHeight: 20 }}>
          导出的是一份完整清单：名称、分类、完整位置路径、状态（在位/借出/丢失）、放入时间。
          搬家清点、保险理赔、或者单纯想用 Excel 看看自己有多少东西，都用得上。
        </Text>

        <View style={{ marginTop: 24 }}>
          <SectionTitle dark={dark}>选格式</SectionTitle>

          <View style={[styles.card, { backgroundColor: p.card, borderColor: p.border }]}>
            <View style={{ padding: 16 }}>
              <Text style={{ fontSize: 15, fontWeight: '600', color: p.text }}>CSV 表格</Text>
              <Text style={{ fontSize: 12, color: p.textMuted, marginTop: 5, lineHeight: 18 }}>
                用 Excel / Numbers / WPS 打开。带 UTF-8 BOM，中文不乱码。
                路径用 / 分列，方便你拆成「房间 / 家具 / 容器」三列。
              </Text>
              <PrimaryButton
                label={busy ? '准备中…' : '导出 CSV'}
                onPress={() => openExport('csv')}
                disabled={busy}
                dark={dark}
                style={{ marginTop: 14, height: 46 }}
              />
            </View>

            <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: p.border }} />

            <View style={{ padding: 16 }}>
              <Text style={{ fontSize: 15, fontWeight: '600', color: p.text }}>JSON 完整数据</Text>
              <Text style={{ fontSize: 12, color: p.textMuted, marginTop: 5, lineHeight: 18 }}>
                包含所有字段的原始数据。用于备份、迁移到别的系统，或者你自己写脚本处理。
              </Text>
              <GhostButton
                label="预览 JSON"
                onPress={() => openExport('json')}
                dark={dark}
                style={{ marginTop: 14 }}
              />
            </View>
          </View>
        </View>

        {preview ? (
          <View style={{ marginTop: 22 }}>
            <SectionTitle dark={dark}>预览（前 1200 字符）</SectionTitle>
            <View style={[styles.codeBox, { backgroundColor: dark ? '#1A1712' : '#F5F1EB', borderColor: p.border }]}>
              <Text style={{ fontSize: 11, color: p.textMuted, fontFamily: 'Courier' }} selectable>
                {preview}
              </Text>
            </View>
          </View>
        ) : null}

        <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 24, lineHeight: 18 }}>
          提示：只有管理员能导出。如果你点按钮提示没权限，说明当前账号是家庭成员。
        </Text>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: theme.radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  codeBox: {
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    maxHeight: 260,
  },
});
