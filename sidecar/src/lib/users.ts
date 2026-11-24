/**
 * 用户管理
 *
 * 抽出来单独放在这里，是为了让「删掉一个人」这件事有唯一实现：
 * 路由和测试都调它，不会出现「界面上删掉了、库里还留着孤儿数据」的情况。
 */
import type { DB } from '../db/index.ts';
import { HttpError } from './places.ts';

/**
 * 删除一个家庭成员
 *
 * 关键点：不能连坐删掉他记的东西。
 *
 * items.created_by 是指向 users 的外键，直接 DELETE users 会触发
 * FOREIGN KEY constraint failed —— 也就是说，只要这人记过一件东西，
 * 他就永远删不掉，接口抛 500，而界面上只显示"未知错误"。
 *
 * 正确的做法是先把归属解绑（created_by 置 NULL），
 * 物品记录本身保留，显示时退化成「家人记的」。
 * 理由是：记录的价值在于「东西在哪」，不在于「谁写的」；
 * 人走了，东西还在家里。
 */
export function deleteUser(db: DB, userId: number, actorId: number): void {
  if (userId === actorId) throw new HttpError(400, '不能删自己');

  const target = db.prepare('SELECT id, role FROM users WHERE id = ?').get(userId) as
    | { id: number; role: string }
    | undefined;
  if (!target) throw new HttpError(404, '这个人不存在');

  if (target.role === 'owner') {
    const owners = db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'owner'").get() as { c: number };
    if ((owners.c ?? 0) <= 1) throw new HttpError(400, '至少留一个管理员');
  }

  // 先解绑再删：顺序反过来会被外键挡住
  db.prepare('UPDATE items SET created_by = NULL WHERE created_by = ?').run(userId);
  db.prepare('UPDATE events SET actor_id = NULL WHERE actor_id = ?').run(userId);
  db.prepare('UPDATE lends SET actor_id = NULL WHERE actor_id = ?').run(userId);

  // tokens 有 ON DELETE CASCADE，会自动清掉
  db.prepare('DELETE FROM users WHERE id = ?').run(userId);
}
