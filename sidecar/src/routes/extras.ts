import { Hono } from 'hono';
import type { AppEnv } from '../lib/middleware.ts';
import { authMiddleware, ownerOnly } from '../lib/middleware.ts';
import { getPlaceChain, getSubtreeIds } from '../lib/places.ts';
import { ALIVE_IN_PLACE, ITEM_ALIVE_SUBQ } from '../lib/alive.ts';
import { tokenizeForFts } from '../lib/fts.ts';
import { parseIntParam, parseLimit, readJsonObject } from '../lib/params.ts';

const routes = new Hono<AppEnv>();
routes.use('*', authMiddleware);

/**
 * 二维码贴纸内容
 *
 * 贴纸只需要带位置 id，扫码后 App 解析并直达该容器。
 * 用深链格式 so 手写贴纸也认，比如打印时被截断只剩数字部分。
 */
routes.get('/places/:id/label', (c) => {
  const db = c.get('db');
  const id = c.req.param('id');
  const chain = getPlaceChain(db, id);
  if (chain.length === 0) return c.json({ error: '位置不存在' }, 404);

  const place = chain[chain.length - 1]!;
  const subtree = getSubtreeIds(db, id);
  const itemCount = (
    db
      .prepare(
        `SELECT COUNT(*) AS c FROM item_current ic
         WHERE ic.place_id IN (${subtree.map(() => '?').join(',')})
           AND ${ALIVE_IN_PLACE('ic')}`,
      )
      .get(...subtree) as { c: number }
  ).c;

  return c.json({
    place_id: place.id,
    name: place.name,
    path: chain.map((p) => p.name).join(' › '),
    /** 二维码里编码的字符串，App 扫码后解析 */
    payload: `whereisit://place/${place.id}`,
    /** 短码，方便手动输入或贴在纸上没二维码时用 */
    short_code: place.id.replace(/^pl_/, ''),
    item_count: itemCount ?? 0,
  });
});

/** 批量取多个位置的贴纸数据，用于一次性打印一整页 */
routes.post('/places/labels', async (c) => {
  const db = c.get('db');
  const body = (await readJsonObject(c.req)) as { place_ids?: unknown };
  const rawIds = body.place_ids;
  if (rawIds !== undefined && !Array.isArray(rawIds)) {
    return c.json({ error: 'place_ids 必须是数组' }, 400);
  }
  const ids = (rawIds ?? []).filter((id): id is string => typeof id === 'string');

  const labels = ids
    .map((id) => {
      const chain = getPlaceChain(db, id);
      if (chain.length === 0) return null;
      const place = chain[chain.length - 1]!;
      const subtree = getSubtreeIds(db, id);
      const cnt = db
        .prepare(
          `SELECT COUNT(*) AS c FROM item_current ic
           WHERE ic.place_id IN (${subtree.map(() => '?').join(',')})
             AND ${ALIVE_IN_PLACE('ic')}`,
        )
        .get(...subtree) as { c: number };
      return {
        place_id: place.id,
        name: place.name,
        path: chain.map((p) => p.name).join(' › '),
        payload: `whereisit://place/${place.id}`,
        short_code: place.id.replace(/^pl_/, ''),
        item_count: cnt.c ?? 0,
      };
    })
    .filter(Boolean);

  return c.json({ labels });
});

/**
 * 超期未动的物品
 *
 * 「超过 N 天没有任何事件」= 既没移动、也没借出归还。
 * 用于断舍离：这些东西你可能已经忘了它的存在。
 */
routes.get('/stale-items', (c) => {
  const db = c.get('db');
  const days = parseIntParam(c.req.query('days'), { min: 30, max: 3650, fallback: 365 });
  const cutoff = Date.now() - days * 86_400_000;
  const limit = parseLimit(c.req.query('limit'), 100, 500);

  const rows = db
    .prepare(
      `SELECT i.*, ic.place_id, ic.last_type, ic.last_at,
              (SELECT MAX(at) FROM events WHERE item_id = i.id) AS last_event_at
       FROM items i
       LEFT JOIN item_current ic ON ic.item_id = i.id
       WHERE i.deleted_at IS NULL
         AND COALESCE(ic.last_type, '') != 'discard'
       GROUP BY i.id
       HAVING last_event_at IS NULL OR last_event_at < ?
       ORDER BY last_event_at ASC NULLS FIRST
       LIMIT ?`,
    )
    .all(cutoff, limit) as (Record<string, unknown> & {
    id: string;
    place_id: string | null;
    last_type: string | null;
    last_at: number | null;
    last_event_at: number | null;
  })[];

  return c.json({
    days,
    items: rows.map((r) => {
      const chain = r.place_id ? getPlaceChain(db, r.place_id) : [];
      return {
        ...r,
        path: chain.map((p) => p.name).join(' › '),
        place_chain: chain.map((p) => ({ id: p.id, name: p.name })),
        idle_days: r.last_event_at ? Math.floor((Date.now() - r.last_event_at) / 86_400_000) : null,
      };
    }),
  });
});

/**
 * 导出
 *
 * CSV 给 Excel 用（搬家清单、保险理赔），
 * JSON 用于完整备份与迁移。
 */
routes.get('/export', ownerOnly, (c) => {
  const db = c.get('db');
  const format = c.req.query('format') ?? 'csv';

  const rows = db
    .prepare(
      `SELECT i.id, i.name, i.category, i.note, i.created_at,
              i.name_source, i.ai_confidence,
              ic.place_id, ic.last_type, ic.last_at
       FROM items i
       LEFT JOIN item_current ic ON ic.item_id = i.id
       WHERE i.deleted_at IS NULL
         AND COALESCE(ic.last_type, '') != 'discard'
       ORDER BY i.created_at DESC`,
    )
    .all() as {
    id: string;
    name: string;
    category: string;
    note: string | null;
    created_at: number;
    name_source: string;
    ai_confidence: number | null;
    place_id: string | null;
    last_type: string | null;
    last_at: number | null;
  }[];

  const enriched = rows.map((r) => {
    const chain = r.place_id ? getPlaceChain(db, r.place_id) : [];
    const openLend = db
      .prepare('SELECT to_person, out_at FROM lends WHERE item_id = ? AND returned_at IS NULL LIMIT 1')
      .get(r.id) as { to_person: string; out_at: number } | undefined;

    return {
      名称: r.name,
      分类: r.category,
      位置: chain.map((p) => p.name).join(' › '),
      路径层级: chain.map((p) => p.name).join('/'),
      状态: r.last_type === 'lost' ? '丢失' : openLend ? `借给${openLend.to_person}` : '在位',
      备注: r.note ?? '',
      放入时间: r.last_at ? new Date(r.last_at).toLocaleString('zh-CN') : '',
      来源: r.name_source === 'ai' ? 'AI识别' : r.name_source === 'ai_edited' ? 'AI识别后修改' : '手动',
      ID: r.id,
    };
  });

  if (format === 'json') {
    return c.json({ exported_at: Date.now(), count: enriched.length, items: enriched });
  }

  // CSV：带 BOM，Excel 打开中文不乱码
  const headers = ['名称', '分类', '位置', '路径层级', '状态', '备注', '放入时间', '来源', 'ID'];
  const esc = (v: unknown) => {
    let s = String(v ?? '');
    // 防 CSV/Excel 公式注入：名称、备注都是用户可输入的，
    // 若以 = + - @ 或制表符/回车开头，Excel/WPS 打开时会把单元格当公式执行。
    // 前面加单引号强制当文本（Excel 会显示时去掉前导引号）。
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    // 含逗号/引号/换行就加引号，并把内部引号翻倍
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [
    headers.join(','),
    ...enriched.map((row) => headers.map((h) => esc((row as Record<string, unknown>)[h])).join(',')),
  ].join('\r\n');

  const filename = `东西清单-${new Date().toISOString().slice(0, 10)}.csv`;
  return new Response('\uFEFF' + csv, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    },
  });
});

/**
 * 全库搜索建议
 *
 * 客户端输入时给下拉提示，比让用户瞎猜词有用。
 * 返回物品名、分类、位置名三类候选。
 */
routes.get('/suggest', (c) => {
  const db = c.get('db');
  const q = (c.req.query('q') ?? '').trim();
  if (q.length < 1) return c.json({ items: [], categories: [], places: [] });

  // 和 /api/items 的搜索一致：% / _ 是 LIKE 通配符，用户搜「100%」时
  // 不能让它命中全库。反斜杠也要转义，否则以 \ 结尾的词会破坏 ESCAPE。
  const escaped = q.replace(/[\\%_]/g, '\\$&');
  const like = `%${escaped}%`;

  const items = db
    .prepare(
      `SELECT DISTINCT name FROM items i
       WHERE i.deleted_at IS NULL AND ${ITEM_ALIVE_SUBQ('i')} AND i.name LIKE ? ESCAPE '\\'
       ORDER BY i.created_at DESC LIMIT 6`,
    )
    .all(like) as { name: string }[];

  const categories = db
    .prepare(
      `SELECT category, COUNT(*) AS c FROM items i
       WHERE i.deleted_at IS NULL AND ${ITEM_ALIVE_SUBQ('i')} AND i.category LIKE ? ESCAPE '\\'
       GROUP BY i.category ORDER BY c DESC LIMIT 4`,
    )
    .all(like) as { category: string; c: number }[];

  const places = db
    .prepare(
      `SELECT id, name FROM places
       WHERE archived_at IS NULL AND name LIKE ? ESCAPE '\\'
       ORDER BY name LIMIT 4`,
    )
    .all(like) as { id: string; name: string }[];

  return c.json({ items: items.map((i) => i.name), categories, places });
});

/** AI 准确率面板：按分类统计认错次数 + 最近纠错样本 */
routes.get('/ai/insights', ownerOnly, (c) => {
  const db = c.get('db');

  const recent = db
    .prepare(
      `SELECT ai_name, final_name, ai_category, final_category, created_at
       FROM corrections ORDER BY created_at DESC LIMIT 20`,
    )
    .all() as {
    ai_name: string | null;
    final_name: string | null;
    ai_category: string | null;
    final_category: string | null;
    created_at: number;
  }[];

  // 分类维度：AI 给错的分布 vs 用户改正后的分布
  const byCategory = db
    .prepare(
      `SELECT
         COALESCE(ai_category, '未知') AS ai_category,
         COALESCE(final_category, '未知') AS final_category,
         COUNT(*) AS n
       FROM corrections
       GROUP BY ai_category, final_category
       ORDER BY n DESC LIMIT 20`,
    )
    .all() as { ai_category: string; final_category: string; n: number }[];

  const totalItems = (
    db
      .prepare(`SELECT COUNT(*) AS c FROM items i WHERE i.deleted_at IS NULL AND ${ITEM_ALIVE_SUBQ('i')}`)
      .get() as { c: number }
  ).c;
  const sourceRows = db
    .prepare(
      `SELECT name_source, COUNT(*) AS c FROM items i
       WHERE i.deleted_at IS NULL AND ${ITEM_ALIVE_SUBQ('i')}
       GROUP BY name_source`,
    )
    .all() as { name_source: string; c: number }[];

  const aiOnly = sourceRows.find((r) => r.name_source === 'ai')?.c ?? 0;
  const edited = sourceRows.find((r) => r.name_source === 'ai_edited')?.c ?? 0;
  const aiTotal = aiOnly + edited;

  return c.json({
    total_items: totalItems,
    ai_assisted: aiTotal,
    ai_accepted: aiOnly,
    ai_edited: edited,
    acceptance_rate: aiTotal > 0 ? Number((aiOnly / aiTotal).toFixed(3)) : null,
    corrections: recent,
    category_confusion: byCategory,
  });
});

export default routes;
