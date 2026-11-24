import { Hono } from 'hono';
import type { AppEnv } from '../lib/middleware.ts';
import { authMiddleware } from '../lib/middleware.ts';
import { getPlaceChainCached, type PlaceChainCache } from '../lib/places.ts';
import { coerceEventAt } from '../lib/items.ts';
import { ITEM_ALIVE_SUBQ } from '../lib/alive.ts';
import { parseIntParam, parseLimit, readJsonObject } from '../lib/params.ts';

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

  // 客户端离线太久时，它游标之后的变更可能已被 cleanup（changes 保留 30 天）
  // 清理掉了。此时若只回空增量，客户端会永远以为「没变化」，静默丢数据。
  // 检测办法：现存最小 change id 若 > since，说明 since 之后有记录被删了，
  // 必须让客户端丢弃旧缓存、从 0 全量重拉。
  const minChange = db.prepare('SELECT MIN(id) AS m FROM changes').get() as { m: number | null };
  const maxChange = db.prepare('SELECT MAX(id) AS m FROM changes').get() as { m: number | null };
  // minChange.m 为 null（changes 表空）也当作需要全量：
  // 可能是全新安装，也可能是 30 天没有任何变更、日志已被清理，
  // 增量已经无从谈起，直接给快照最稳。
  //
  // 不再要求 since > 0：全新客户端（since=0）如果最早的变更已经被
  // cleanup 删掉（min > 0），只回增量会漏掉 30 天前创建的全部物品。
  //
  // since > maxChange 同样要全量：典型场景是服务端从备份恢复，
  // change id 整体回退到比客户端游标更小。此时 id > since 永远为空，
  // 客户端会以为「没变化」，界面永远停在旧数据上。
  const needsFullSync =
    minChange.m === null ||
    minChange.m > since ||
    (maxChange.m !== null && since > maxChange.m);

  const changes = needsFullSync
    ? []
    : db
        .prepare('SELECT id, entity, entity_id, op, at FROM changes WHERE id > ? ORDER BY id ASC LIMIT ?')
        .all(since, limit) as { id: number; entity: string; entity_id: string; op: string; at: number }[];

  const lastCursor = changes.length > 0 ? changes[changes.length - 1]!.id : since;
  const hasMore = changes.length === limit;

  // 物品和位置共用一份路径缓存：一批变更里几十件东西往往落在少数几个位置，
  // 同一个位置只需递归 CTE 算一次。位置树的递归查询是 sync 里最贵的一步。
  const pathCache: PlaceChainCache = new Map();

  // 需要全量重拉时，把所有物品/位置/借出都当作「变更」返回，
  // 客户端 wipe 缓存后逐条写入即可覆盖当前快照。
  const itemIds = needsFullSync
    ? (db
        .prepare(`SELECT i.id FROM items i WHERE i.deleted_at IS NULL AND ${ITEM_ALIVE_SUBQ('i')}`)
        .all() as { id: string }[])
        .map((r) => r.id)
    : [...new Set(changes.filter((ch) => ch.entity === 'item').map((ch) => ch.entity_id))];
  // 一次查出这批物品里所有「未归还」的借出，避免每行一次查询（N+1）。
  // 500 条变更的批次里这可能省下几百次 SQLite 往返。
  const openLends = itemIds.length
    ? new Map(
        (
          db
            .prepare(
              `SELECT item_id, to_person FROM lends
               WHERE returned_at IS NULL AND item_id IN (${itemIds.map(() => '?').join(',')})`,
            )
            .all(...itemIds) as { item_id: string; to_person: string }[]
        ).map((l) => [l.item_id, l.to_person] as const),
      )
    : new Map<string, string>();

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
          const chain = r.place_id ? getPlaceChainCached(db, r.place_id, pathCache) : [];
          const lentTo = openLends.get(r.id) ?? null;
          return {
            ...r,
            path: chain.map((p) => p.name).join(' › '),
            place_chain: chain.map((p) => ({ id: p.id, name: p.name })),
            is_lent: lentTo !== null,
            lent_to: lentTo,
            creator_name: r.creator_name || '家人',
          };
        })
    : [];

  // ── 位置 ──
  const placeIds = needsFullSync
    ? (db.prepare('SELECT id FROM places WHERE archived_at IS NULL').all() as { id: string }[]).map((r) => r.id)
    : [...new Set(changes.filter((ch) => ch.entity === 'place').map((ch) => ch.entity_id))];
  const places = placeIds.length
    ? (db
        .prepare(`SELECT * FROM places WHERE id IN (${placeIds.map(() => '?').join(',')})`)
        .all(...placeIds) as Record<string, unknown>[])
        .map((r) => ({
          ...r,
          path: getPlaceChainCached(db, r.id as string, pathCache).map((p) => p.name).join(' › '),
        }))
    : [];

  // ── 借出 ──
  const lendIds = needsFullSync
    ? (db.prepare('SELECT id FROM lends WHERE returned_at IS NULL').all() as { id: number }[]).map((r) => r.id)
    : [...new Set(changes.filter((ch) => ch.entity === 'lend').map((ch) => ch.entity_id))]
        .map(Number)
        .filter((n) => Number.isFinite(n));
  const lends = lendIds.length
    ? (db.prepare(`SELECT * FROM lends WHERE id IN (${lendIds.map(() => '?').join(',')})`).all(...lendIds) as unknown[])
    : [];

  return c.json({
    // 客户端看到 true 就 wipe 本地缓存，并把下面这批 items/places/lends
    // 当作完整快照写入，cursor 用这里返回的值重新开始增量。
    needs_full_sync: needsFullSync,
    // 全量模式下把游标推进到当前最大 change id，避免客户端全量后
    // 拿旧 since 再请求一次、又触发全量。
    // changes 表为空时必须回到 0：沿用客户端的大游标会让之后新增的
    // change（id 从小开始）永远落在 id > since 之外，客户端再也收不到。
    cursor: needsFullSync
      ? ((db.prepare('SELECT MAX(id) AS m FROM changes').get() as { m: number | null }).m ?? 0)
      : lastCursor,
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
  const body = (await readJsonObject(c.req)) as {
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
    if (op.op_id.length > 128) {
      results.push({ op_id: '', ok: false, error: 'op_id 太长了' });
      continue;
    }
    if (typeof op.kind !== 'string') {
      results.push({ op_id: op.op_id, ok: false, error: '缺少操作类型' });
      continue;
    }
    if (!op.payload || typeof op.payload !== 'object' || Array.isArray(op.payload)) {
      results.push({ op_id: op.op_id, ok: false, error: '缺少 payload' });
      continue;
    }

    const knownKinds = ['create_item', 'move_item', 'lend', 'return', 'rename_item'];
    if (!knownKinds.includes(op.kind)) {
      results.push({ op_id: op.op_id, ok: false, error: '未知操作类型' });
      continue;
    }

    /**
     * 离线补发的时间戳。
     *
     * 客户端可能离线几天、设备时钟也可能不准，不能直接拿 op.at 写 events.at：
     * 未来时间会永久压住之后所有事件，字符串/NaN 会污染 item_current 排序。
     * coerceEventAt 负责夹到 [1, 服务端现在]；这里再做「旧操作丢弃」判断。
     */
    const eventAt = coerceEventAt(op.at, Date.now());
    const payload = op.payload as Record<string, unknown>;
    const touchedItemId = typeof payload.item_id === 'string' ? payload.item_id : null;

    /**
     * 同一件物品的离线操作，必须按客户端发生时间排队：
     * 如果服务端已经有一条更晚的事件（例如另一台设备刚移动过），
     * 这条旧操作就不该再把新位置覆盖回去。
     *
     * 之前注释写着「以 at 做后写胜」，代码却完全没用 at，按推送顺序执行；
     * 手机离线一天的旧移动可以把家人刚改的位置推翻。
     *
     * create_item 不参与：物品是这次才创建的，它的创建事件本身就用 eventAt，
     * 同一批里的后续移动时间一定 >= 它，不会被误判成过期。
     */
    /**
     * 改名/改分类/改备注不参与「按位置事件时间丢弃」。
     *
     * item_current.last_at 记的是移动/借还/丢捡的位置状态时间，改名根本不会
     * 推进它。把 rename_item 放进来会出现：你离线时改了个名字，家人随后只是
     * 把东西挪到另一个抽屉，补发时这条改名就被当作「旧操作」静默丢掉。
     * 名字跟位置是两条独立的线，不该互相判定过期。
     */
    const conflictsByTime =
      op.kind === 'move_item' || op.kind === 'lend' || op.kind === 'return';
    if (conflictsByTime && touchedItemId) {
      const cur = db
        .prepare('SELECT last_at FROM item_current WHERE item_id = ?')
        .get(touchedItemId) as { last_at: number | null } | undefined;
      if (typeof cur?.last_at === 'number' && eventAt < cur.last_at) {
        results.push({
          op_id: op.op_id,
          ok: true,
          replayed: true,
          error: '已有更新的操作，这条旧离线记录已跳过',
        });
        continue;
      }
    }

    /**
     * 在线事件请求已经提交、但响应丢失后，客户端也会把它转进离线队列。
     * move/lend/return 的 HTTP 接口用 http_event:<用户>:<request_id> 记录了结果，
     * 这里先认领，不能再借出一次/归还一次。
     */
    const batchId = typeof payload.client_request_id === 'string' ? payload.client_request_id : null;
    if (
      batchId &&
      (op.kind === 'move_item' || op.kind === 'lend' || op.kind === 'return')
    ) {
      const batch = db
        .prepare('SELECT result FROM op_log WHERE op_id = ?')
        .get(`http_event:${userId}:${batchId}`) as { result: string | null } | undefined;
      if (batch?.result) {
        try {
          results.push({ op_id: op.op_id, ok: true, replayed: true, item: JSON.parse(batch.result) });
          continue;
        } catch {
          db.prepare('DELETE FROM op_log WHERE op_id = ?').run(`http_event:${userId}:${batchId}`);
        }
      }
    }

    try {
      // ── 幂等检查 ──
      // 客户端可能因超时重发同一批操作。已执行过的直接返回旧结果，
      // 否则会重复入库（网络抖动一次就多一件东西）。
      const applied = db
        .prepare('SELECT result FROM op_log WHERE op_id = ?')
        .get(op.op_id) as { result: string | null } | undefined;

      if (applied) {
        let parsed: unknown;
        if (applied.result) {
          try {
            parsed = JSON.parse(applied.result);
          } catch {
            // 幂等结果坏了：删掉这条日志，让本次重新执行业务。
            // 留着它会让这个 op_id 永远返回 500/失败，队列永远推不完。
            db.prepare('DELETE FROM op_log WHERE op_id = ?').run(op.op_id);
          }
        }
        if (!applied.result || parsed !== undefined) {
          results.push({
            op_id: op.op_id,
            ok: true,
            replayed: true,
            item: parsed,
          });
          continue;
        }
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
                /** 在线批量入库请求的幂等键，见 routes/items.ts 的 request_id */
                client_request_id?: string;
                /** 这一条在该批次里的下标，用于找回已提交的同一件物品 */
                client_item_index?: number;
              };

              /**
               * 在线请求已经提交、但响应在路上丢了：客户端会把它当网络失败
               * 转进离线队列。这里先查在线请求留下的批次幂等记录，能命中就直接
               * 复用已创建的那件物品，不能再建一遍。
               */
              const batchId = p.client_request_id;
              const batchIndex = p.client_item_index;
              if (typeof batchId === 'string' && typeof batchIndex === 'number' && Number.isInteger(batchIndex) && batchIndex >= 0) {
                const batch = db
                  .prepare('SELECT result FROM op_log WHERE op_id = ?')
                  .get(`http_create:${userId}:${batchId}`) as { result: string | null } | undefined;
                if (batch?.result) {
                  try {
                    const payload = JSON.parse(batch.result) as { items?: unknown };
                    const existing = Array.isArray(payload.items) ? payload.items[batchIndex] : undefined;
                    if (existing) return existing;
                  } catch {
                    /* 幂等记录损坏：退回正常创建，不能因为一条坏日志卡死队列 */
                  }
                }
              }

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
                // 离线录入时间：让同一批「先创建后移动」有正确的事件顺序
                at: eventAt,
              });
            }
            case 'move_item': {
              const p = op.payload as { item_id: string; to_place_id: string; note?: string };
              appendEvent(db, p.item_id, 'move', {
                to_place: p.to_place_id,
                note: p.note ?? null,
                actor_id: userId,
                at: eventAt,
              });
              return null;
            }
            case 'lend': {
              const p = op.payload as { item_id: string; to_person: string; due_at?: number | null };
              return lendItem(db, p.item_id, {
                to_person: p.to_person,
                due_at: p.due_at ?? null,
                actor_id: userId,
                at: eventAt,
              });
            }
            case 'return': {
              const p = op.payload as { item_id: string };
              return returnItem(db, p.item_id, { actor_id: userId, at: eventAt });
            }
            case 'rename_item': {
              const p = op.payload as {
                item_id: string;
                name: string;
                category?: string;
                note?: string | null;
              };
              return updateItem(db, p.item_id, { name: p.name, category: p.category, note: p.note });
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
  const items = db
    .prepare(`SELECT COUNT(*) AS c FROM items i WHERE i.deleted_at IS NULL AND ${ITEM_ALIVE_SUBQ('i')}`)
    .get() as { c: number };
  const places = db.prepare('SELECT COUNT(*) AS c FROM places WHERE archived_at IS NULL').get() as { c: number };
  // 与「借出未还」清单（items.ts getOpenLends）保持同一口径：
  // 借出中的物品若被软删除或标记丢弃，就不该再计入——否则首页/设置页显示
  // 「借出未还 1」，点进去清单却是空的，数字对不上。
  const openLends = db
    .prepare(
      `SELECT COUNT(*) AS c FROM lends l
       JOIN items i ON i.id = l.item_id
       WHERE l.returned_at IS NULL AND ${ITEM_ALIVE_SUBQ('i')}`,
    )
    .get() as { c: number };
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
