import { Hono } from 'hono';
import type { AppEnv } from '../lib/middleware.ts';
import { authMiddleware } from '../lib/middleware.ts';
import { getPlaceChain } from '../lib/places.ts';
import { parseIntParam, parseLimit } from '../lib/params.ts';

const routes = new Hono<AppEnv>();
routes.use('*', authMiddleware);

/**
 * 增量同步
 *
 * 客户端带上次的 cursor（changes.id），拿回这之后的所有变更。
 * 返回的 items/places 已带好完整位置路径，客户端直接落本地库即可，
 * 不需要为每条记录再发一次请求。
 *
 * 关键：被软删除的记录也会返回（deleted_at 非空），
 * 否则客户端会永远留着已经删掉的东西。
 */
routes.get('/sync', (c) => {
  const db = c.get('db');
  const since = parseIntParam(c.req.query('since'), { min: 0, fallback: 0 });
  const limit = parseLimit(c.req.query('limit'), 500, 2000);

  const changes = db
    .prepare('SELECT id, entity, entity_id, op, at FROM changes WHERE id > ? ORDER BY id ASC LIMIT ?')
    .all(since, limit) as { id: number; entity: string; entity_id: string; op: string; at: number }[];

  const lastCursor = changes.length > 0 ? changes[changes.length - 1]!.id : since;
  const hasMore = changes.length === limit;

  // ── 物品：连带当前位置与借出状态 ──
  const itemIds = [...new Set(changes.filter((ch) => ch.entity === 'item').map((ch) => ch.entity_id))];
  const items = itemIds.length
    ? (db
        .prepare(
          `SELECT i.*, ic.place_id, ic.last_type, ic.last_at, u.name AS creator_name
           FROM items i LEFT JOIN item_current ic ON ic.item_id = i.id
           LEFT JOIN users u ON u.id = i.created_by
           WHERE i.id IN (${itemIds.map(() => '?').join(',')})`,
        )
        .all(...itemIds) as (Record<string, unknown> & {
        id: string;
        place_id: string | null;
        last_type: string | null;
        last_at: number | null;
        creator_name: string | null;
      })[])
        .map((r) => {
          const chain = r.place_id ? getPlaceChain(db, r.place_id) : [];
          const openLend = db
            .prepare('SELECT to_person FROM lends WHERE item_id = ? AND returned_at IS NULL LIMIT 1')
            .get(r.id) as { to_person: string } | undefined;
          return {
            ...r,
            path: chain.map((p) => p.name).join(' › '),
            place_chain: chain.map((p) => ({ id: p.id, name: p.name })),
            is_lent: !!openLend,
            lent_to: openLend?.to_person ?? null,
            creator_name: r.creator_name || '家人',
          };
        })
    : [];

  // ── 位置 ──
  const placeIds = [...new Set(changes.filter((ch) => ch.entity === 'place').map((ch) => ch.entity_id))];
  const places = placeIds.length
    ? (db
        .prepare(`SELECT * FROM places WHERE id IN (${placeIds.map(() => '?').join(',')})`)
        .all(...placeIds) as Record<string, unknown>[])
        .map((r) => ({
          ...r,
          path: getPlaceChain(db, r.id as string).map((p) => p.name).join(' › '),
        }))
    : [];

  // ── 借出 ──
  const lendIds = [...new Set(changes.filter((ch) => ch.entity === 'lend').map((ch) => ch.entity_id))]
    .map(Number)
    .filter((n) => Number.isFinite(n));
  const lends = lendIds.length
    ? (db.prepare(`SELECT * FROM lends WHERE id IN (${lendIds.map(() => '?').join(',')})`).all(...lendIds) as unknown[])
    : [];

  return c.json({
    cursor: lastCursor,
    has_more: hasMore,
    server_time: Date.now(),
    changes,
    items,
    places,
    lends,
  });
});

/**
 * 批量推送离线期间产生的写入。
 *
 * 冲突策略：以 at（客户端操作时间）做「后写胜」。
 * 客户端会把离线期间的操作按发生顺序排好一起发来，
 * 服务端按序执行，最后一条生效。
 */
routes.post('/sync/push', async (c) => {
  const db = c.get('db');
  const userId = c.get('user').id;
  const body = (await c.req.json().catch(() => ({}))) as {
    ops?: {
      op_id: string;
      kind: 'create_item' | 'move_item' | 'lend' | 'return' | 'rename_item';
      at: number;
      payload: Record<string, unknown>;
    }[];
  };

  const ops = body.ops ?? [];
  if (!Array.isArray(ops) || ops.length === 0) {
    return c.json({ results: [] });
  }
  if (ops.length > 100) {
    return c.json({ error: '一次最多推送 100 个操作' }, 400);
  }

  const results: { op_id: string; ok: boolean; error?: string; item?: unknown; replayed?: boolean }[] = [];

  // 动态导入避免循环依赖
  const { createItem, appendEvent, lendItem, returnItem, updateItem } = await import('../lib/items.ts');
  const { tx } = await import('../db/index.ts');

  for (const op of ops) {
    /*
      先校验每个操作的基本形状，再进事务。

      客户端传来的 ops 是 JSON 数组，里面可能装任何东西：
      null、字符串、缺 op_id 的对象。之前直接 op.op_id 就会
      在最外层抛 TypeError → 整批 500，连那些本来能成功的操作
      也一起失败。离线补发被一次脏数据打断，整个队列就卡住了。

      这里把它降级成「这一个操作失败」，其余照常执行。
    */
    if (!op || typeof op !== 'object') {
      results.push({ op_id: '', ok: false, error: '操作格式不对（不是对象）' });
      continue;
    }
    if (typeof op.op_id !== 'string' || !op.op_id) {
      results.push({ op_id: '', ok: false, error: '缺少 op_id' });
      continue;
    }
    if (typeof op.kind !== 'string') {
      results.push({ op_id: op.op_id, ok: false, error: '缺少操作类型' });
      continue;
    }
    if (!op.payload || typeof op.payload !== 'object') {
      results.push({ op_id: op.op_id, ok: false, error: '缺少 payload' });
      continue;
    }

    try {
      // ── 幂等检查 ──
      // 客户端可能因超时重发同一批操作。已执行过的直接返回旧结果，
      // 否则会重复入库（网络抖动一次就多一件东西）。
      const applied = db
        .prepare('SELECT result FROM op_log WHERE op_id = ?')
        .get(op.op_id) as { result: string | null } | undefined;

      if (applied) {
        results.push({
          op_id: op.op_id,
          ok: true,
          replayed: true,
          item: applied.result ? JSON.parse(applied.result) : undefined,
        });
        continue;
      }

      const r = tx(db, () => {
        const out = (() => {
          switch (op.kind) {
            case 'create_item': {
              const p = op.payload as {
                name: string;
                category?: string;
                place_id: string;
                note?: string | null;
                name_source?: 'ai' | 'manual' | 'ai_edited';
                // AI 相关字段必须一起搬，否则离线录入的识别结果
                // 会被当成人工填的：准确率统计失真、
                // 「AI 识别后又改过」也判断不出来
                category_source?: 'ai' | 'manual' | 'ai_edited';
                ai_confidence?: number | null;
                ai_raw?: string | null;
              };
              return createItem(db, {
                name: p.name,
                category: p.category,
                place_id: p.place_id,
                note: p.note ?? null,
                name_source: p.name_source ?? 'manual',
                category_source: p.category_source ?? 'manual',
                ai_confidence: p.ai_confidence ?? null,
                ai_raw: p.ai_raw ?? null,
                created_by: userId,
              });
            }
            case 'move_item': {
              const p = op.payload as { item_id: string; to_place_id: string; note?: string };
              appendEvent(db, p.item_id, 'move', {
                to_place: p.to_place_id,
                note: p.note ?? null,
                actor_id: userId,
              });
              return null;
            }
            case 'lend': {
              const p = op.payload as { item_id: string; to_person: string; due_at?: number | null };
              return lendItem(db, p.item_id, {
                to_person: p.to_person,
                due_at: p.due_at ?? null,
                actor_id: userId,
              });
            }
            case 'return': {
              const p = op.payload as { item_id: string };
              return returnItem(db, p.item_id, { actor_id: userId });
            }
            case 'rename_item': {
              const p = op.payload as { item_id: string; name: string; category?: string };
              return updateItem(db, p.item_id, { name: p.name, category: p.category });
            }
            default:
              throw new Error(`未知操作类型：${(op as { kind: string }).kind}`);
          }
        })();

        // 和业务操作在同一事务里记幂等日志：
        // 业务成功但日志没写进去，等于没做——必须原子
        db.prepare('INSERT INTO op_log (op_id, kind, result, applied_at) VALUES (?, ?, ?, ?)').run(
          op.op_id,
          op.kind,
          out ? JSON.stringify(out) : null,
          Date.now(),
        );

        return out;
      });

      results.push({ op_id: op.op_id, ok: true, item: r ?? undefined });
    } catch (e) {
      /*
        单个操作失败不影响其他操作继续。

        但错误信息不能原样回给客户端：里面可能是
        「Provided value cannot be bound to SQLite parameter」这种
        内部细节，用户看不懂，也没法据此做任何事。

        业务层主动抛的 HttpError（「物品不存在」「目标位置已经被删除了」）
        是给人看的，原样保留；其余一律归一成一句可操作的话，
        细节打到服务端日志里供排查。
      */
      const isBizError = e instanceof Error && e.name === 'HttpError';
      if (!isBizError) console.error('[同步推送失败]', op.kind, op.op_id, e);
      results.push({
        op_id: op.op_id,
        ok: false,
        error: isBizError ? (e as Error).message : '这条没能同步，稍后会自动重试',
      });
    }
  }

  return c.json({
    results,
    cursor: (db.prepare('SELECT MAX(id) AS m FROM changes').get() as { m: number | null }).m ?? 0,
  });
});

/** 库统计，用于设置页展示 */
routes.get('/stats', (c) => {
  const db = c.get('db');
  const items = db.prepare('SELECT COUNT(*) AS c FROM items WHERE deleted_at IS NULL').get() as { c: number };
  const places = db.prepare('SELECT COUNT(*) AS c FROM places WHERE archived_at IS NULL').get() as { c: number };
  const openLends = db.prepare('SELECT COUNT(*) AS c FROM lends WHERE returned_at IS NULL').get() as { c: number };
  // lost 也要排除已删除的：否则删掉一件「丢失」的东西之后，
  // 设置页还一直显示「1 件丢失」，点进去却找不到。
  const lost = db
    .prepare(
      `SELECT COUNT(*) AS c FROM item_current ic
       JOIN items i ON i.id = ic.item_id
       WHERE ic.last_type = 'lost' AND i.deleted_at IS NULL`,
    )
    .get() as { c: number };

  return c.json({
    items: items.c ?? 0,
    places: places.c ?? 0,
    open_lends: openLends.c ?? 0,
    lost: lost.c ?? 0,
  });
});

export default routes;
