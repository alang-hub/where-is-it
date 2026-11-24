import { Hono } from 'hono';
import type { AppEnv } from '../lib/middleware.ts';
import { authMiddleware, ownerOnly } from '../lib/middleware.ts';
import { tx, type DB } from '../db/index.ts';
import {
  getItem,
  createItem,
  createItems,
  updateItem,
  deleteItem,
  restoreItem,
  appendEvent,
  getItemHistory,
  lendItem,
  returnItem,
  getOpenLends,
  listItems,
  EVENT_TYPES,
  type EventType,
  type CreateItemInput,
} from '../lib/items.ts';
import { saveImage } from '../lib/images.ts';
import { HttpError } from '../lib/places.ts';
import { getPlaceChain } from '../lib/places.ts';
import { parseLimit, trimmed, readJsonObject } from '../lib/params.ts';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';

const routes = new Hono<AppEnv>();
routes.use('*', authMiddleware);

/**
 * 在线批量入库的客户端幂等键。
 *
 * 客户端请求可能超时，但服务端其实已经提交；它会切备用地址重试，
 * 甚至把这次提交转进离线队列。没有这个键，重试一次就多一批物品。
 * 只接受短 ASCII：它会被拼进 op_log 主键，不能混入任意控制字符。
 */
function parseRequestId(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new HttpError(400, 'request_id 必须是文字');
  const t = raw.trim();
  if (!t) return null;
  if (t.length > 128) throw new HttpError(400, 'request_id 太长了');
  if (!/^[A-Za-z0-9._:-]+$/.test(t)) throw new HttpError(400, 'request_id 格式不合法');
  return t;
}

/**
 * 单条写操作（move / lend / return）的请求内幂等执行。
 *
 * 和批量入库一样：客户端 POST 超时会切备用地址重试，服务端可能已经提交，
 * 只是响应丢了。没有这个键，借出会第二次报「已经借出去了」、归还第二次
 * 报「没有借出记录」——用户看到失败，实际第一次已经成功；
 * 转进离线队列后还会永远卡在 400。
 *
 * 业务执行和 op_log 写入放同一个事务：要么都没做，要么都留下。
 */
function runIdempotent<T>(db: DB, key: string | null, fn: () => T): T {
  return tx(db, () => {
    if (key) {
      const applied = db
        .prepare('SELECT result FROM op_log WHERE op_id = ?')
        .get(key) as { result: string | null } | undefined;
      if (applied?.result) {
        try {
          return JSON.parse(applied.result) as T;
        } catch {
          // 坏结果不能永久挡住这条 request_id；删掉后重新执行业务
          db.prepare('DELETE FROM op_log WHERE op_id = ?').run(key);
        }
      }
    }

    const out = fn();
    if (key) {
      db.prepare('INSERT INTO op_log (op_id, kind, result, applied_at) VALUES (?, ?, ?, ?)').run(
        key,
        'http_event',
        out === null || out === undefined ? null : JSON.stringify(out),
        Date.now(),
      );
    }
    return out;
  });
}

/* ────────────────────── 物品 ────────────────────── */

routes.get('/items', (c) => {
  const db = c.get('db');
  const result = listItems(db, {
    place_id: c.req.query('place_id') ?? null,
    q: c.req.query('q') ?? null,
    include_descendants: c.req.query('descendants') !== '0',
    limit: parseLimit(c.req.query('limit')),
    cursor: c.req.query('cursor') ?? null,
  });
  return c.json(result);
});

routes.get('/items/:id', (c) => {
  const db = c.get('db');
  const item = getItem(db, c.req.param('id'));
  if (!item) return c.json({ error: '物品不存在' }, 404);
  return c.json({ item, history: getItemHistory(db, item.id) });
});

routes.get('/items/:id/history', (c) => {
  const db = c.get('db');
  const id = c.req.param('id');

  // 这里刻意不用 getItem：已丢弃的物品也要能查到它的历史
  // （UI 上说「历史保留」就必须真的能看，否则那句话是假的）
  const exists = db.prepare('SELECT id, name FROM items WHERE id = ?').get(id) as
    | { id: string; name: string }
    | undefined;
  if (!exists) return c.json({ error: '物品不存在' }, 404);

  const hist = getItemHistory(db, id);
  const cur = db
    .prepare(
      `SELECT i.*, ic.place_id, ic.last_type, ic.last_at
       FROM items i LEFT JOIN item_current ic ON ic.item_id = i.id
       WHERE i.id = ?`,
    )
    .get(id) as (Record<string, unknown> & { place_id: string | null; last_type: string | null; last_at: number | null });

  return c.json({
    history: hist,
    item: cur
      ? {
          ...cur,
          path: cur.place_id
            ? getPlaceChain(db, cur.place_id).map((p) => p.name).join(' › ')
            : '',
          /** 明确告诉客户端这件东西当前的可见性状态 */
          discarded: cur.last_type === 'discard',
          deleted: cur.deleted_at !== null,
        }
      : null,
  });
});

/**
 * 新建物品。两种调用方式：
 *  1) multipart/form-data（带照片）
 *  2) application/json（纯手动、无照片）
 * 批量时 JSON 里 items 为数组。
 */
routes.post('/items', async (c) => {
  const db = c.get('db');
  const dataDir = c.get('dataDir');
  const userId = c.get('user').id;
  const contentType = c.req.header('content-type') ?? '';

  let inputs: CreateItemInput[] = [];
  let photoPath: string | null = null;
  let thumbPath: string | null = null;
  let photoFile: Buffer | null = null;
  let placeId: string | null = null;
  let requestIdRaw: unknown = null;

  if (contentType.includes('multipart/form-data')) {
    const body = await c.req.parseBody({ all: true });
    const file = body['photo'];
    const metaRaw = body['items'] ?? body['item'];
    requestIdRaw = body['request_id'];

    let meta: unknown;
    try {
      meta = typeof metaRaw === 'string' ? JSON.parse(metaRaw) : metaRaw;
    } catch {
      return c.json({ error: 'items 字段不是合法 JSON' }, 400);
    }

    // 照片暂存为 Buffer，等 items 校验通过、确定要入库了再落盘。
    // 之前在这里就 saveImage：若后面某件 name 非法被 400 拒，数据库整批回滚，
    // 但照片已经写盘成了孤儿，只能等 cleanup 的 1 天 grace 后清理。
    photoFile = file instanceof File && file.size > 0
      ? Buffer.from(await file.arrayBuffer())
      : null;
    placeId = (body['place_id'] as string | undefined) ?? null;

    if (Array.isArray(meta)) {
      inputs = meta as CreateItemInput[];
    } else if (meta && typeof meta === 'object') {
      inputs = [meta as CreateItemInput];
    }
  } else {
    const body = await readJsonObject(c.req);
    placeId = (body.place_id as string | undefined) ?? null;
    requestIdRaw = body.request_id;
    if (Array.isArray(body.items)) inputs = body.items as CreateItemInput[];
    else inputs = [body as unknown as CreateItemInput];
  }

  if (inputs.length === 0) return c.json({ error: '没有要入库的东西' }, 400);
  if (inputs.length > 50) return c.json({ error: '一次最多入库 50 件' }, 400);
  // 数组里可能混进 null / 字符串：后面 {...it} 会直接 TypeError → 500。
  // 这是客户端数据形状问题，应当明确报 400。
  if (!inputs.every((it) => it !== null && typeof it === 'object' && !Array.isArray(it))) {
    return c.json({ error: 'items 里有格式不对的条目' }, 400);
  }

  const requestId = parseRequestId(requestIdRaw);
  // 幂等键按用户隔离：别人重放同一个 request_id 不能读到我的批次结果。
  const requestOpKey = requestId ? `http_create:${userId}:${requestId}` : null;
  if (requestOpKey) {
    const applied = db
      .prepare('SELECT result FROM op_log WHERE op_id = ?')
      .get(requestOpKey) as { result: string | null } | undefined;
    if (applied?.result) {
      try {
        const payload = JSON.parse(applied.result) as { items?: unknown; ai_photo?: string | null };
        if (Array.isArray(payload.items)) {
          return c.json(
            { items: payload.items, ai_photo: payload.ai_photo ?? null, replayed: true },
            201,
          );
        }
      } catch {
        // 幂等记录坏了就删掉重来，不能让它永久挡住这个 request_id
        db.prepare('DELETE FROM op_log WHERE op_id = ?').run(requestOpKey);
      }
    }
  }

  // 批量入库时，同一张照片挂到每一件上（拍的是一个抽屉）
  const prepared = inputs.map((it) => ({
    ...it,
    created_by: userId,
    place_id: it.place_id ?? placeId,
    photo: it.photo ?? photoPath,
    thumb: it.thumb ?? thumbPath,
  }));

  // 校验都通过了，现在才落盘。deduped=true 说明文件本来就在（别人也在用），
  // 绝不能在失败时删它。
  let justSavedPhoto: string | null = null;
  let justSavedThumb: string | null = null;
  if (photoFile) {
    const saved = await saveImage(dataDir, photoFile);
    photoPath = saved.photo;
    thumbPath = saved.thumb;
    if (!saved.deduped) {
      justSavedPhoto = saved.photo;
      justSavedThumb = saved.thumb === saved.photo ? null : saved.thumb;
    }
    // 落盘后再补一次 prepared（前面 prepared 是在没有 photo 时算的）
    for (const p of prepared) {
      p.photo = p.photo ?? photoPath;
      p.thumb = p.thumb ?? thumbPath;
    }
  }

  try {
    /**
     * 幂等检查和建单必须在同一个事务里。
     *
     * 两个标签页/两台设备几乎同时用同一个 request_id 发请求时，
     * 先到的那个提交后，后到的那个如果只在外层查过 op_log，
     * 仍可能因为 await 文件落盘的时间差再建一遍。事务内再查一次，
     * 命中就把它刚写下的照片删掉，直接返回已有批次。
     */
    const result = tx(db, () => {
      if (requestOpKey) {
        const applied = db
          .prepare('SELECT result FROM op_log WHERE op_id = ?')
          .get(requestOpKey) as { result: string | null } | undefined;
        if (applied?.result) {
          try {
            const payload = JSON.parse(applied.result) as { items?: unknown; ai_photo?: string | null };
            if (Array.isArray(payload.items)) {
              return { replayed: true as const, items: payload.items, ai_photo: payload.ai_photo ?? null };
            }
          } catch {
            db.prepare('DELETE FROM op_log WHERE op_id = ?').run(requestOpKey);
          }
        }
      }

      const created = createItems(db, prepared, placeId);
      if (requestOpKey) {
        db.prepare('INSERT INTO op_log (op_id, kind, result, applied_at) VALUES (?, ?, ?, ?)').run(
          requestOpKey,
          'http_create',
          JSON.stringify({ items: created, ai_photo: photoPath }),
          Date.now(),
        );
      }
      return { replayed: false as const, items: created, ai_photo: photoPath };
    });

    if (result.replayed) {
      // 文件已经落盘，但数据库里已有这次请求的成品：刚写的图是多余的。
      // 去重复用的文件（justSaved* 为 null）不能删，它可能被别的记录引用。
      for (const name of [justSavedPhoto, justSavedThumb]) {
        if (!name) continue;
        await unlink(join(dataDir, 'photos', name)).catch(() => {});
      }
    }

    return c.json({ items: result.items, ai_photo: result.ai_photo, replayed: result.replayed }, 201);
  } catch (e) {
    // 数据库整批回滚了，本次刚写的文件不能留成孤儿。
    // 去重复用的文件（justSaved* 为 null）不动，别删了别人的图。
    for (const name of [justSavedPhoto, justSavedThumb]) {
      if (!name) continue;
      await unlink(join(dataDir, 'photos', name)).catch(() => {});
    }
    throw e;
  }
});

routes.patch('/items/:id', async (c) => {
  const db = c.get('db');
  const body = (await readJsonObject(c.req)) as Record<string, string | null>;
  const item = tx(db, () => updateItem(db, c.req.param('id'), body as never));
  return c.json({ item });
});

/**
 * 更换照片
 *
 * 单独开一个接口，而不是塞进 PATCH /items/:id。
 * 原因：换图必须走 multipart（要收二进制），而 PATCH 是纯 JSON，
 * 混在一起会让「只改名字」这样的普通请求也被迫走文件解析。
 *
 * 上传成功后立刻回传新记录，客户端不用再拉一次详情。
 */
routes.post('/items/:id/photo', async (c) => {
  const db = c.get('db');
  const dataDir = c.get('dataDir');
  const id = c.req.param('id');

  const contentType = c.req.header('content-type') ?? '';
  if (!contentType.includes('multipart/form-data')) {
    return c.json({ error: '需要上传图片' }, 400);
  }

  // 先确认物品存在，再收文件。
  // 之前是存完盘才 updateItem，物品不存在时 updateItem 抛 404，
  // 但刚写的照片文件已经留在磁盘上，只能等 cleanup 一天后才清掉。
  const exists = db
    .prepare('SELECT id FROM items WHERE id = ? AND deleted_at IS NULL')
    .get(id);
  if (!exists) return c.json({ error: '物品不存在' }, 404);

  const body = await c.req.parseBody();
  const file = body['photo'];
  if (!file || !(file instanceof File) || file.size === 0) {
    return c.json({ error: '没有收到图片' }, 400);
  }

  const saved = await saveImage(dataDir, Buffer.from(await file.arrayBuffer()), file.type);
  try {
    const item = tx(db, () =>
      updateItem(db, id, { photo: saved.photo, thumb: saved.thumb }),
    );
    return c.json({ item, deduped: saved.deduped });
  } catch (e) {
    // exists 检查和落盘之间隔了一次 await：另一台设备可能刚好把物品删了。
    // updateItem 会 404，但这次新写的图不能留在磁盘上成为孤儿。
    if (!saved.deduped) {
      for (const name of [saved.photo, saved.thumb]) {
        await unlink(join(dataDir, 'photos', name)).catch(() => {});
      }
    }
    throw e;
  }
});

routes.delete('/items/:id', ownerOnly, (c) => {
  const db = c.get('db');
  tx(db, () => deleteItem(db, c.req.param('id')));
  return c.json({ ok: true });
});

routes.post('/items/:id/restore', ownerOnly, (c) => {
  const db = c.get('db');
  const item = tx(db, () => restoreItem(db, c.req.param('id')));
  return c.json({ item });
});

/* ────────────────────── 事件 ────────────────────── */

routes.post('/items/:id/event', async (c) => {
  const db = c.get('db');
  const userId = c.get('user').id;
  const itemId = c.req.param('id');
  const body = (await readJsonObject(c.req)) as {
    type?: string;
    to_place_id?: string | null;
    note?: string | null;
    to_person?: string;
    due_at?: number | null;
    request_id?: string;
  };

  const type = body.type as EventType;
  if (!type || !(EVENT_TYPES as readonly string[]).includes(type)) {
    return c.json({ error: '事件类型不合法' }, 400);
  }

  const requestId = parseRequestId(body.request_id);
  const key = requestId ? `http_event:${userId}:${requestId}` : null;

  // 借出/归还走专门的表，保证「借出未还」查询正确
  if (type === 'lend') {
    if (!trimmed(body.to_person)) return c.json({ error: '请填写借给谁' }, 400);
    const r = runIdempotent(db, key, () =>
      lendItem(db, itemId, {
        to_person: body.to_person!,
        due_at: body.due_at ?? null,
        note: body.note ?? null,
        actor_id: userId,
      }),
    );
    return c.json(r);
  }

  if (type === 'return') {
    const event = runIdempotent(db, key, () =>
      returnItem(db, itemId, { note: body.note ?? null, actor_id: userId }),
    );
    return c.json({ event });
  }

  const event = runIdempotent(db, key, () =>
    appendEvent(db, itemId, type, {
      to_place: body.to_place_id ?? null,
      note: body.note ?? null,
      actor_id: userId,
    }),
  );
  return c.json({ event });
});

routes.post('/items/:id/move', async (c) => {
  const db = c.get('db');
  const body = (await readJsonObject(c.req)) as {
    to_place_id?: string;
    note?: string | null;
    request_id?: string;
  };
  if (!body.to_place_id) return c.json({ error: '请选择目标位置' }, 400);

  const requestId = parseRequestId(body.request_id);
  const key = requestId ? `http_event:${c.get('user').id}:${requestId}` : null;
  const event = runIdempotent(db, key, () =>
    appendEvent(db, c.req.param('id'), 'move', {
      to_place: body.to_place_id!,
      note: body.note ?? null,
      actor_id: c.get('user').id,
    }),
  );
  return c.json({ event });
});

/* ────────────────────── 借出 ────────────────────── */

routes.get('/lends/open', (c) => {
  const db = c.get('db');
  return c.json({ lends: getOpenLends(db) });
});

export default routes;
