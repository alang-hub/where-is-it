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
import { str, parseLimit, readJsonObject } from '../lib/params.ts';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';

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
  let photoFile: Buffer | null = null;

  if (contentType.includes('multipart/form-data')) {
    const body = await c.req.parseBody();
    parentId = (body['parent_id'] as string) || null;
    name = (body['name'] as string) ?? '';
    kind = (body['kind'] as string) ?? 'container';
    note = (body['note'] as string) || null;

    const file = body['photo'];
    if (file instanceof File && file.size > 0) {
      // 先攒着，等名称/父位置校验通过再落盘。
      // 之前这里直接 saveImage：createPlace 因为重名父位置不存在、名称类型
      // 不对等原因被拒时，数据库回滚了，照片却留在磁盘上变成孤儿。
      photoFile = Buffer.from(await file.arrayBuffer());
    }
  } else {
    const body = (await readJsonObject(c.req)) as {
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

  // 校验都通过后再落盘；创建失败时把这次新写的文件删掉。
  let justSavedPhoto: string | null = null;
  let justSavedThumb: string | null = null;
  if (photoFile) {
    const saved = await saveImage(dataDir, photoFile);
    photo = saved.photo;
    if (!saved.deduped) {
      justSavedPhoto = saved.photo;
      justSavedThumb = saved.thumb === saved.photo ? null : saved.thumb;
    }
  }

  try {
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
  } catch (e) {
    for (const file of [justSavedPhoto, justSavedThumb]) {
      if (!file) continue;
      await unlink(join(dataDir, 'photos', file)).catch(() => {});
    }
    throw e;
  }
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
  let photoFile: Buffer | null = null;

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
    if (file instanceof File && file.size > 0) {
      photoFile = Buffer.from(await file.arrayBuffer());
    }
  } else {
    Object.assign(patch, (await readJsonObject(c.req)) as typeof patch);
  }

  // 照片落盘放在 updatePlace 之前，但用 try/catch 兜住更新失败：
  // 例如位置已被删除、目标父位置成环、name 类型不对，数据库回滚了，
  // 刚写的文件不能留成孤儿。
  let justSavedPhoto: string | null = null;
  let justSavedThumb: string | null = null;
  if (photoFile) {
    const saved = await saveImage(dataDir, photoFile);
    patch.photo = saved.photo;
    if (!saved.deduped) {
      justSavedPhoto = saved.photo;
      justSavedThumb = saved.thumb === saved.photo ? null : saved.thumb;
    }
  }

  try {
    const result = tx(db, () => updatePlace(db, id, patch, c.get('user').id));
    return c.json(result);
  } catch (e) {
    for (const file of [justSavedPhoto, justSavedThumb]) {
      if (!file) continue;
      await unlink(join(dataDir, 'photos', file)).catch(() => {});
    }
    throw e;
  }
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

  /**
   * 分页返回。
   *
   * 之前固定 limit: 200 且不返回游标：位置里超过 200 件时，
   * 客户端只会看到前 200 件，还以为「就这么多」。
   * 「家」这种含后代的根位置最容易撞上限。
   *
   * 现在把 limit/cursor 透传给 listItems，并返回 next_cursor；
   * 客户端可以继续翻，不会静默截断。
   */
  const result = listItems(db, {
    place_id: id,
    include_descendants: includeDesc,
    limit: parseLimit(c.req.query('limit'), 200, 200),
    cursor: c.req.query('cursor') ?? null,
  });

  return c.json(result);
});

export default routes;
