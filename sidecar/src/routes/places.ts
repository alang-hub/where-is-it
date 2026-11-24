import { Hono } from 'hono';
import type { AppEnv } from '../lib/middleware.ts';
import { authMiddleware, ownerOnly } from '../lib/middleware.ts';
import {
  getPlace,
  getPlaceTree,
  getPlaceChain,
  createPlace,
  updatePlace,
  deletePlace,
  PLACE_KINDS,
} from '../lib/places.ts';
import { tx } from '../db/index.ts';
import { saveImage } from '../lib/images.ts';
import { listItems } from '../lib/items.ts';
import { str } from '../lib/params.ts';

const routes = new Hono<AppEnv>();
routes.use('*', authMiddleware);

routes.get('/places', (c) => {
  const db = c.get('db');
  return c.json({ tree: getPlaceTree(db) });
});

/** 扁平列表，方便客户端做下拉选择 */
routes.get('/places/flat', (c) => {
  const db = c.get('db');
  const rows = db
    .prepare(
      'SELECT id, parent_id, name, kind, photo FROM places WHERE archived_at IS NULL ORDER BY sort_order, name',
    )
    .all() as { id: string; parent_id: string | null; name: string; kind: string; photo: string | null }[];
  return c.json({
    places: rows.map((r) => ({
      ...r,
      path: getPlaceChain(db, r.id).map((p) => p.name).join(' › '),
    })),
  });
});

routes.get('/places/:id', (c) => {
  const db = c.get('db');
  const place = getPlace(db, c.req.param('id'));
  if (!place) return c.json({ error: '位置不存在' }, 404);
  return c.json({
    place,
    chain: getPlaceChain(db, place.id),
  });
});

routes.post('/places', async (c) => {
  const db = c.get('db');
  const dataDir = c.get('dataDir');
  const contentType = c.req.header('content-type') ?? '';

  let parentId: string | null = null;
  let name = '';
  let kind = 'container';
  let note: string | null = null;
  let photo: string | null = null;

  if (contentType.includes('multipart/form-data')) {
    const body = await c.req.parseBody();
    parentId = (body['parent_id'] as string) || null;
    name = (body['name'] as string) ?? '';
    kind = (body['kind'] as string) ?? 'container';
    note = (body['note'] as string) || null;

    const file = body['photo'];
    if (file && file instanceof File && file.size > 0) {
      const saved = await saveImage(dataDir, Buffer.from(await file.arrayBuffer()), file.type);
      photo = saved.photo;
    }
  } else {
    const body = (await c.req.json().catch(() => ({}))) as {
      parent_id?: string | null;
      name?: string;
      kind?: string;
      note?: string | null;
    };
    parentId = body.parent_id ?? null;
    name = body.name ?? '';
    kind = body.kind ?? 'container';
    note = body.note ?? null;
  }

  if (!str(name)?.trim()) return c.json({ error: '请填写位置名称' }, 400);
  const safeKind = (PLACE_KINDS as readonly string[]).includes(str(kind) ?? '') ? kind : 'container';

  const place = tx(db, () =>
    createPlace(db, {
      parent_id: parentId,
      name,
      kind: safeKind,
      note,
      photo,
    }),
  );
  return c.json({ place }, 201);
});

routes.patch('/places/:id', ownerOnly, async (c) => {
  const db = c.get('db');
  const dataDir = c.get('dataDir');
  const id = c.req.param('id');
  const contentType = c.req.header('content-type') ?? '';

  const patch: {
    name?: string;
    note?: string | null;
    parent_id?: string | null;
    kind?: string;
    photo?: string | null;
  } = {};

  if (contentType.includes('multipart/form-data')) {
    const body = await c.req.parseBody();
    if (body['name'] !== undefined) patch.name = String(body['name']);
    if (body['kind'] !== undefined) patch.kind = String(body['kind']);
    if (body['note'] !== undefined) patch.note = (body['note'] as string) || null;
    if (body['parent_id'] !== undefined) {
      const v = body['parent_id'];
      patch.parent_id = v === '' || v === 'null' ? null : String(v);
    }
    const file = body['photo'];
    if (file && file instanceof File && file.size > 0) {
      const saved = await saveImage(dataDir, Buffer.from(await file.arrayBuffer()), file.type);
      patch.photo = saved.photo;
    }
  } else {
    Object.assign(patch, (await c.req.json().catch(() => ({}))) as typeof patch);
  }

  const result = tx(db, () => updatePlace(db, id, patch, c.get('user').id));
  return c.json(result);
});

routes.delete('/places/:id', ownerOnly, (c) => {
  const db = c.get('db');
  tx(db, () => deletePlace(db, c.req.param('id')));
  return c.json({ ok: true });
});

/** 某位置下的物品（含后代可选） */
/**
 * 某位置下的物品
 *
 * 直接返回数据库原始行是错的——客户端和 Web 页都需要 path / place_chain /
 * is_lent 这些装饰字段，缺了就会显示「还没放位置」。
 * 这里复用 listItems，保证和其他入口的数据形状完全一致。
 */
routes.get('/places/:id/items', (c) => {
  const db = c.get('db');
  const id = c.req.param('id');
  const includeDesc = c.req.query('descendants') !== '0';

  if (!getPlace(db, id)) return c.json({ error: '位置不存在' }, 404);

  const result = listItems(db, {
    place_id: id,
    include_descendants: includeDesc,
    limit: 200,
  });

  return c.json({ items: result.items });
});

export default routes;
