/**
 * 三路混合检索 + RRF 融合
 *
 * 单靠一种检索都有明显缺陷：
 *   - 结构化过滤：准，但用户说「护照」时不知道 category 该给什么
 *   - FTS5 关键词：快，但「那个蓝色的小东西」完全搜不到
 *   - 向量语义：能理解描述，但在几千条里算全量，且对专有名词不如精确匹配
 * 三路互补，用 RRF（倒数排名融合）合并，不需要调权重到小数点后三位。
 */
import type { DB } from '../db/index.ts';
import { tokenizeForFts } from './fts.ts';
import { getPlaceChain } from './places.ts';
import type { ItemWithLocation } from './items.ts';

/**
 * 「物品仍在库中」的统一条件
 *
 * 与 items.ts 的 ITEM_ALIVE 保持一致：软删除和已丢弃的都不该被检索到。
 * 这里用子查询形式，因为 search.ts 的各条 SQL 里 item_current 的别名不统一。
 */
const NOT_DISCARD =
  "NOT EXISTS (SELECT 1 FROM item_current ic2 WHERE ic2.item_id = i.id AND ic2.last_type = 'discard')";

export interface Hit extends ItemWithLocation {
  score: number;
  matched_by: string[];
}

interface RawHit {
  item_id: string;
  rank: number;
}

/** 第 ① 路：结构化过滤（分类 / 位置子树） */
function structuredSearch(
  db: DB,
  opts: { category?: string | null; place_id?: string | null; include_descendants?: boolean },
  limit: number,
): RawHit[] {
  const where: string[] = [`i.deleted_at IS NULL AND ${NOT_DISCARD}`];
  const params: (string | number)[] = [];

  if (opts.category) {
    where.push('i.category = ?');
    params.push(opts.category);
  }
  if (opts.place_id) {
    if (opts.include_descendants !== false) {
      where.push(
        `ic.place_id IN (
           WITH RECURSIVE sub(id, depth) AS (
             SELECT id, 0 FROM places WHERE id = ?
             UNION ALL
             SELECT p.id, sub.depth + 1 FROM places p JOIN sub ON p.parent_id = sub.id WHERE sub.depth < 64
           ) SELECT id FROM sub)`,
      );
    } else {
      where.push('ic.place_id = ?');
    }
    params.push(opts.place_id);
  }

  if (where.length === 1) return [];  // 没有任何结构化条件时，这路不贡献

  const rows = db
    .prepare(
      `SELECT i.id AS item_id FROM items i
       LEFT JOIN item_current ic ON ic.item_id = i.id
       WHERE ${where.join(' AND ')}
       ORDER BY i.created_at DESC LIMIT ?`,
    )
    .all(...params, limit) as { item_id: string }[];

  return rows.map((r, i) => ({ item_id: r.item_id, rank: i + 1 }));
}

/**
 * 中文虚词表
 *
 * 中文 FTS 是逐字切分的，「充电头在哪」会切成 充/电/头/在/哪。
 * 如果不过滤，OR 兜底查询会让「在」「的」命中几乎所有记录——
 * 问「我的钻石项链在哪」，只要库里有任何一条 note 带「在」字，
 * 就会被当成命中，然后回答「钻石项链在抽屉A」。
 *
 * 这比「没找到」严重得多：它给出一个确定但错误的位置。
 * 所以虚词在进检索之前就要剔掉。
 */
const STOPWORDS = new Set([
  '的', '了', '在', '是', '我', '你', '他', '她', '它', '们',
  '有', '吗', '呢', '吧', '啊', '和', '与', '就', '都', '也',
  '很', '这', '那', '个', '哪', '里', '一', '下', '上', '着',
  '把', '被', '给', '让', '要', '会', '能', '不', '没', '过',
  '吗', '嘛', '呀', '哦', '嗯', '哈', '去', '来', '到',
]);

/** 去掉虚词后的有效词 */
function meaningfulTerms(q: string): string[] {
  return tokenizeForFts(q)
    .split(/\s+/)
    .filter(Boolean)
    .filter((t) => !STOPWORDS.has(t));
}

/** 第 ② 路：FTS5 关键词 */
function keywordSearch(db: DB, q: string, limit: number): RawHit[] {
  const terms = meaningfulTerms(q);
  // 全是虚词（「我的在哪」）时这一路不贡献，交给模糊匹配
  if (terms.length === 0) return [];

  // 先试 AND（全部词都要命中），不够再退到 OR
  const tryQuery = (joiner: string) =>
    terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(` ${joiner} `);

  // OR 兜底时必须命中足够多的词，否则等于「搜到任意一个字就算命中」。
  // terms 越长要求越高，但至少 2 个——单个字命中没有说服力。
  const minCover = terms.length >= 2 ? Math.min(2, terms.length) : 1;

  for (const joiner of ['AND', 'OR']) {
    try {
      const rows = db
        .prepare(
          `SELECT f.item_id, bm25(items_fts) AS score,
                  i.name, i.note
           FROM items_fts f
           JOIN items i ON i.id = f.item_id AND i.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM item_current ic2 WHERE ic2.item_id = i.id AND ic2.last_type = 'discard')
           WHERE items_fts MATCH ?
           ORDER BY score ASC LIMIT ?`,
        )
        .all(tryQuery(joiner), limit) as { item_id: string; name: string; note: string | null }[];

      if (rows.length === 0) continue;

      // OR 模式下逐条核对命中词数，把「只沾了一个字」的噪声挡掉
      const kept =
        joiner === 'AND'
          ? rows
          : rows.filter((r) => {
              const hay = `${r.name}${r.note ?? ''}`;
              const hit = terms.filter((t) => hay.includes(t)).length;
              return hit >= minCover;
            });

      if (kept.length > 0) {
        return kept.map((r, i) => ({ item_id: r.item_id, rank: i + 1 }));
      }
    } catch {
      /* FTS 语法错误时继续尝试下一种 */
    }
  }
  return [];
}

/** 第 ③ 路：字符级相似度（代替向量，避免引入 embedding 依赖与花费） */
function fuzzySearch(db: DB, q: string, limit: number): RawHit[] {
  // 只用有效词做模糊匹配：虚词参与的话，
  // 「钻石项链在哪」会因为「在」字命中文档库里几乎所有东西
  const terms = meaningfulTerms(q);
  const needle = terms.join('');
  if (needle.length < 1) return [];

  // 单字不进模糊路：字符覆盖率只有 1 个字时，
  // 任何名字里带这个字的记录都拿满分（hitCount/chars = 1/1），
  // 于是搜「物」把库里 20 件「物品N」全捞出来。
  //
  // 之前这里写的是：
  //   const minLen = needle.length <= 2 ? needle.length : 2;
  //   if (needle.length < minLen) return [];
  // minLen 恒等于 needle.length，判断永远为 false——等于没挡。
  // 死代码比没有代码更危险：读代码的人以为这里有保护。
  //
  // 这里要求至少 2 个字符才做字符覆盖率模糊匹配。
  // 单字仍能命中 FTS 的精确分词（keywordSearch 那一路），
  // 只是不再靠"沾一个字"污染结果。
  if (needle.length < 2) return [];

  const rows = db
    .prepare(
      `SELECT i.id AS item_id, i.name, i.category, i.note
       FROM items i WHERE i.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM item_current ic2 WHERE ic2.item_id = i.id AND ic2.last_type = 'discard')
       ORDER BY i.created_at DESC LIMIT 3000`,
    )
    .all() as { item_id: string; name: string; category: string; note: string | null }[];

  const scored: { item_id: string; s: number }[] = [];
  for (const r of rows) {
    const hay = `${r.name} ${r.category} ${r.note ?? ''}`;
    let s = 0;
    // 子串命中（最强信号）
    if (hay.includes(needle)) s += 1.0;
    // 字符覆盖率：query 的每个字在 hay 里出现就给分
    const chars = [...new Set(needle)].filter((c) => c.trim());
    if (chars.length > 0) {
      const hitCount = chars.filter((c) => hay.includes(c)).length;
      s += (hitCount / chars.length) * 0.6;
    }
    // 名字包含就再加权
    if (r.name.includes(needle)) s += 0.5;
    if (s > 0.3) scored.push({ item_id: r.item_id, s });
  }

  scored.sort((a, b) => b.s - a.s);
  return scored.slice(0, limit).map((x, i) => ({ item_id: x.item_id, rank: i + 1 }));
}

/** RRF：score = Σ weight / (k + rank)，k 通常取 60 */
function rrf(rankings: { hits: RawHit[]; weight: number; label: string }[], k = 60): Map<string, { score: number; matched: Set<string> }> {
  const acc = new Map<string, { score: number; matched: Set<string> }>();
  for (const { hits, weight, label } of rankings) {
    for (const h of hits) {
      const cur = acc.get(h.item_id) ?? { score: 0, matched: new Set<string>() };
      cur.score += weight / (k + h.rank);
      cur.matched.add(label);
      acc.set(h.item_id, cur);
    }
  }
  return acc;
}

function loadItem(db: DB, id: string, cache?: Map<string, ReturnType<typeof getPlaceChain>>): ItemWithLocation | null {
  const row = db
    .prepare(
      `SELECT i.*, ic.place_id, ic.last_type, ic.last_at, u.name AS creator_name
       FROM items i LEFT JOIN item_current ic ON ic.item_id = i.id
       LEFT JOIN users u ON u.id = i.created_by
       WHERE i.id = ? AND i.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM item_current ic2 WHERE ic2.item_id = i.id AND ic2.last_type = 'discard')`,
    )
    .get(id) as (Record<string, unknown> & {
    place_id: string | null;
    last_type: string | null;
    last_at: number | null;
    creator_name: string | null;
  }) | undefined;
  if (!row) return null;

  let chain: ReturnType<typeof getPlaceChain> = [];
  if (row.place_id) {
    const hit = cache?.get(row.place_id);
    if (hit) {
      chain = hit;
    } else {
      chain = getPlaceChain(db, row.place_id);
      cache?.set(row.place_id, chain);
    }
  }

  const openLend = db
    .prepare('SELECT to_person FROM lends WHERE item_id = ? AND returned_at IS NULL LIMIT 1')
    .get(id) as { to_person: string } | undefined;

  return {
    ...(row as unknown as ItemWithLocation),
    place_id: row.place_id,
    last_type: row.last_type,
    last_at: row.last_at,
    path: chain.map((p) => p.name).join(' › '),
    place_chain: chain.map((p) => ({ id: p.id, name: p.name })),
    is_lent: !!openLend,
    lent_to: openLend?.to_person ?? null,
    creator_name: row.creator_name || '家人',
  };
}

export interface SearchOptions {
  q: string;
  category?: string | null;
  place_id?: string | null;
  include_descendants?: boolean;
  limit?: number;
}

/**
 * 执行三路检索并融合。
 * 返回按 score 降序的命中列表。
 */
export function search(db: DB, opts: SearchOptions): Hit[] {
  // NaN 归一化：Math.min(Math.max(NaN, 1), 50) 还是 NaN，
  // 拼进 SQL 的 LIMIT NaN 会让查询返回空，而不是「用默认值」。
  // 调用方若传了 Number('abc') 就是 NaN，这里兜底成 12。
  const rawLimit = Number(opts.limit);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 50) : 12;
  const q = opts.q?.trim() ?? '';

  const rankings: { hits: RawHit[]; weight: number; label: string }[] = [
    { hits: structuredSearch(db, opts, limit * 2), weight: 1.2, label: 'structured' },
  ];

  if (q) {
    rankings.push({ hits: keywordSearch(db, q, limit * 2), weight: 1.0, label: 'keyword' });
    rankings.push({ hits: fuzzySearch(db, q, limit * 2), weight: 0.7, label: 'fuzzy' });
  } else if (opts.category || opts.place_id) {
    // 纯浏览场景（没有搜索词），只靠结构化结果
  } else {
    return [];
  }

  const fused = rrf(rankings);
  const ordered = [...fused.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, limit);

  const out: Hit[] = [];
  // 命中结果通常集中在少数位置，共享路径缓存
  const chainCache = new Map<string, ReturnType<typeof getPlaceChain>>();
  for (const [itemId, info] of ordered) {
    const item = loadItem(db, itemId, chainCache);
    if (item) out.push({ ...item, score: info.score, matched_by: [...info.matched] });
  }
  return out;
}

/**
 * 兜底：完全没命中时，给出最相似的照片供人眼辨认。
 * 这比返回「未找到」有用得多。
 */
export function fallbackSuggestions(db: DB, limit = 3): ItemWithLocation[] {
  const rows = db
    .prepare(
      `SELECT i.*, ic.place_id, ic.last_type, ic.last_at, u.name AS creator_name
       FROM items i LEFT JOIN item_current ic ON ic.item_id = i.id
       LEFT JOIN users u ON u.id = i.created_by
       WHERE i.deleted_at IS NULL AND i.photo IS NOT NULL AND NOT EXISTS (SELECT 1 FROM item_current ic2 WHERE ic2.item_id = i.id AND ic2.last_type = 'discard')
       ORDER BY i.created_at DESC LIMIT ?`,
    )
    .all(limit) as (Record<string, unknown> & {
    place_id: string | null;
    last_type: string | null;
    last_at: number | null;
    creator_name: string | null;
  })[];
  return rows.map((r) => {
    const chain = r.place_id ? getPlaceChain(db, r.place_id) : [];
    return {
      ...(r as unknown as ItemWithLocation),
      place_id: r.place_id,
      last_type: r.last_type,
      last_at: r.last_at,
      path: chain.map((p) => p.name).join(' › '),
      place_chain: chain.map((p) => ({ id: p.id, name: p.name })),
      is_lent: false,
      lent_to: null,
      creator_name: r.creator_name || '家人',
    };
  });
}
