/**
 * 本地通知
 *
 * TrollStore 安装的 App 拿不到 APNs entitlement，收不到远程推送。
 * 所以借出到期提醒用「本地通知」：App 打开时计算借出状态并预排通知，
 * 之后即使不打开 App，系统也会按时弹出。
 *
 * 局限（要在 UI 里说清楚）：只有打开过 App 才会重新排期。
 * 用户一周不开 App，这一周内新到期的东西不会提醒。
 */
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { api } from './api';

let configured = false;

/** Web 上没有本地通知能力，全部退化为空操作 */
const WEB = typeof window !== 'undefined' && typeof document !== 'undefined';

export async function ensureNotificationSetup(): Promise<boolean> {
  if (WEB) return false;
  if (Platform.OS === 'web') return false;

  if (!configured) {
    Notifications.setNotificationHandler({
      handleNotification: async () => ({
        shouldShowBanner: true,
        shouldShowList: true,
        shouldPlaySound: false,
        shouldSetBadge: false,
      }),
    });
    configured = true;
  }

  const settings = await Notifications.getPermissionsAsync();
  if (settings.granted) return true;
  if (!settings.canAskAgain) return false;

  const req = await Notifications.requestPermissionsAsync();
  return req.granted;
}

/**
 * 根据当前借出情况重排所有本地通知。
 *
 * 策略：
 *  - 已超期未还：立刻（延迟 5 秒）提醒一次
 *  - 即将到期（3 天内）：到期日早 9 点提醒
 *  - 已借出超过 7 天但没到期：借出第 8 天早 9 点提醒一次
 */
export async function rescheduleLendReminders(): Promise<{ scheduled: number; overdue: number }> {
  if (WEB) return { scheduled: 0, overdue: 0 };
  const ok = await ensureNotificationSetup();
  if (!ok) return { scheduled: 0, overdue: 0 };

  // 先拿借出清单，确认拿到了再取消旧通知。
  // 之前的顺序是先 cancelAll 再请求 /lends/open；断网时请求失败直接 return，
  // 旧提醒已经全被取消，这一轮又什么都没排上——用户会突然收不到任何到期提醒。
  let lends: Awaited<ReturnType<typeof api.openLends>>['lends'];
  try {
    const r = await api.openLends();
    lends = r.lends;
  } catch {
    // 离线时不排期，下次联网再说；保留上一轮已经排好的通知
    return { scheduled: 0, overdue: 0 };
  }

  await Notifications.cancelAllScheduledNotificationsAsync();

  let scheduled = 0;
  let overdueCount = 0;
  const now = Date.now();

  for (const l of lends) {
    try {
      if (l.overdue) {
        overdueCount++;
        await Notifications.scheduleNotificationAsync({
          content: {
            title: '该催一下了',
            body: `${l.item_name} 借给 ${l.to_person} 已经 ${l.days_out} 天，超过约定归还日期了`,
            data: { item_id: l.item_id, kind: 'lend_overdue' },
          },
          trigger: { type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL, seconds: 5, repeats: false },
        });
        scheduled++;
        continue;
      }

      if (l.due_at && l.due_at > now && l.due_at - now < 3 * 86_400_000) {
        const due = new Date(l.due_at);
        due.setHours(9, 0, 0, 0);
        if (due.getTime() > now) {
          await Notifications.scheduleNotificationAsync({
            content: {
              title: '明天要还了',
              body: `${l.item_name} 借给 ${l.to_person}，约定 ${new Date(l.due_at).toLocaleDateString('zh-CN')} 归还`,
              data: { item_id: l.item_id, kind: 'lend_due' },
            },
            trigger: {
              type: Notifications.SchedulableTriggerInputTypes.DATE,
              date: due,
            },
          });
          scheduled++;
        }
        continue;
      }

      // 借出超过一周，提醒一次问问还了没
      if (!l.due_at && l.days_out >= 7) {
        // 目标：明天早上 9 点。之前是 new Date(now+60s) 再 setHours(9)，
        // 晚上打开 App 时会把提醒时间设到「今天早上 9 点」——已经是过去，
        // getTime()>now 为 false，这条提醒永远排不上。改成从「明天」起算。
        const remindAt = new Date(now + 86_400_000);
        remindAt.setHours(9, 0, 0, 0);
        if (remindAt.getTime() > now) {
          await Notifications.scheduleNotificationAsync({
            content: {
              title: '东西还在外面',
              body: `${l.item_name} 借给 ${l.to_person} 已经 ${l.days_out} 天了，问一下？`,
              data: { item_id: l.item_id, kind: 'lend_stale' },
            },
            trigger: {
              type: Notifications.SchedulableTriggerInputTypes.DATE,
              date: remindAt,
            },
          });
          scheduled++;
        }
      }
    } catch {
      // 单条排期失败不影响其他
    }
  }

  return { scheduled, overdue: overdueCount };
}

export async function cancelAllReminders(): Promise<void> {
  try {
    await Notifications.cancelAllScheduledNotificationsAsync();
  } catch {
    /* 无权限时忽略 */
  }
}

/** 当前已排期的通知数量，设置页用来显示 */
export async function countScheduled(): Promise<number> {
  try {
    const list = await Notifications.getAllScheduledNotificationsAsync();
    return list.length;
  } catch {
    return 0;
  }
}
