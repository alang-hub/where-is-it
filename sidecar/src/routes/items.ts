import { Hono } from 'hono';
import type { AppEnv } from '../lib/middleware.ts';
import { authMiddleware, ownerOnly } from '../lib/middleware.ts';
import { tx } from '../db/index.ts';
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
import { parseLimit, trimmed } from '../lib/params.ts';

const routes = new Hono<AppEnv>();
routes.use('*', authMiddleware);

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
            ? (db
                .prepare(
                  `WITH RECURSIVE chain(id,parent_id,name,depth) AS (
                     SELECT id,parent_id,name,0 FROM places WHERE id=?
                     UNION ALL
                     SELECT p.id,p.parent_id,p.name,chain.depth+1 FROM places p JOIN chain ON p.id=chain.parent_id
                   ) SELECT name FROM chain ORDER BY depth DESC`,
                )
                .all(cur.place_id) as { name: string }[])
                .map((r) => r.name)
                .join(' › ')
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
  let placeId: string | null = null;

  if (contentType.includes('multipart/form-data')) {
    const body = await c.req.parseBody({ all: true });
    const file = body['photo'];
    const metaRaw = body['items'] ?? body['item'];

    let meta: unknown;
    try {
      meta = typeof metaRaw === 'string' ? JSON.parse(metaRaw) : metaRaw;
    } catch {
      return c.json({ error: 'items 字段不是合法 JSON' }, 400);
    }

    if (file && file instanceof File && file.size > 0) {
      const saved = await saveImage(dataDir, Buffer.from(await file.arrayBuffer()), file.type);
      photoPath = saved.photo;
      thumbPath = saved.thumb;
    }
    placeId = (body['place_id'] as string | undefined) ?? null;

    if (Array.isArray(meta)) {
      inputs = meta as CreateItemInput[];
    } else if (meta && typeof meta === 'object') {
      inputs = [meta as CreateItemInput];
    }
  } else {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    placeId = (body.place_id as string | undefined) ?? null;
    if (Array.isArray(body.items)) inputs = body.items as CreateItemInput[];
    else inputs = [body as unknown as CreateItemInput];
  }

  if (inputs.length === 0) return c.json({ error: '没有要入库的东西' }, 400);
  if (inputs.length > 50) return c.json({ error: '一次最多入库 50 件' }, 400);

  // 批量入库时，同一张照片挂到每一件上（拍的是一个抽屉）
  const prepared = inputs.map((it) => ({
    ...it,
    created_by: userId,
    place_id: it.place_id ?? placeId,
    photo: it.photo ?? photoPath,
    thumb: it.thumb ?? thumbPath,
  }));

  const created = tx(db, () => createItems(db, prepared, placeId));
  return c.json({ items: created, ai_photo: photoPath }, 201);
});

routes.patch('/items/:id', async (c) => {
  const db = c.get('db');
  const body = (await c.req.json().catch(() => ({}))) as Record<string, string | null>;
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

  const body = await c.req.parseBody();
  const file = body['photo'];
  if (!file || !(file instanceof File) || file.size === 0) {
    return c.json({ error: '没有收到图片' }, 400);
  }

  const saved = await saveImage(dataDir, Buffer.from(await file.arrayBuffer()), file.type);
  const item = tx(db, () =>
    updateItem(db, id, { photo: saved.photo, thumb: saved.thumb }),
  );
  return c.json({ item, deduped: saved.deduped });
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
  const body = (await c.req.json().catch(() => ({}))) as {
    type?: string;
    to_place_id?: string | null;
    note?: string | null;
    to_person?: string;
    due_at?: number | null;
  };

  const type = body.type as EventType;
  if (!type || !(EVENT_TYPES as readonly string[]).includes(type)) {
    return c.json({ error: '事件类型不合法' }, 400);
  }

  // 借出/归还走专门的表，保证「借出未还」查询正确
  if (type === 'lend') {
    if (!trimmed(body.to_person)) return c.json({ error: '请填写借给谁' }, 400);
    const r = tx(db, () =>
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
    const event = tx(db, () => returnItem(db, itemId, { note: body.note ?? null, actor_id: userId }));
    return c.json({ event });
  }

  const event = tx(db, () =>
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
  const body = (await c.req.json().catch(() => ({}))) as { to_place_id?: string; note?: string | null };
  if (!body.to_place_id) return c.json({ error: '请选择目标位置' }, 400);

  const event = tx(db, () =>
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
