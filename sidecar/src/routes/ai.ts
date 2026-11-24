import { Hono } from 'hono';
import type { AppEnv } from '../lib/middleware.ts';
import { authMiddleware, ownerOnly } from '../lib/middleware.ts';
import { loadAiConfig, recognize, translateQuery, composeAnswer, checkDailyQuota, logAiCall } from '../lib/ai.ts';
import { search, fallbackSuggestions } from '../lib/search.ts';
import { getPlaceChain } from '../lib/places.ts';
import { sha256 } from '../lib/auth.ts';
import { now } from '../lib/id.ts';

const routes = new Hono<AppEnv>();
routes.use('*', authMiddleware);

/**
 * 图片识别。
 * 约定：永远返回 200，AI 不可用时给 available:false，
 * 让客户端统一走「空表单可手填」这条路，体验不断裂。
 */
routes.post('/ai/recognize', async (c) => {
  const db = c.get('db');
  const cfg = loadAiConfig();

  const contentType = c.req.header('content-type') ?? '';
  if (!contentType.includes('multipart/form-data')) {
    return c.json({ available: false, items: [], reason: '需要上传图片' });
  }

  const body = await c.req.parseBody();
  const file = body['photo'];
  if (!file || !(file instanceof File) || file.size === 0) {
    return c.json({ available: false, items: [], reason: '没有收到图片' });
  }

  const buf = Buffer.from(await file.arrayBuffer());
  const imgHash = sha256(buf);

  // 同一张图不重复花钱
  const cached = db
    .prepare('SELECT payload FROM ask_cache WHERE q_hash = ?')
    .get(`rec:${imgHash}`) as { payload: string } | undefined;
  if (cached) {
    return c.json({ ...JSON.parse(cached.payload), cached: true });
  }

  const quota = checkDailyQuota(db, cfg.dailyLimit);
  if (!quota.allowed) {
    return c.json({
      available: false,
      items: [],
      reason: `今日 AI 调用已达上限（${cfg.dailyLimit} 次），可以直接手动填写`,
    });
  }

  // 取最近的纠错样本做 few-shot，让识别越来越贴合你家的命名习惯
  const fewShot = db
    .prepare(
      `SELECT ai_name, final_name, ai_category, final_category FROM corrections
       ORDER BY created_at DESC LIMIT 12`,
    )
    .all() as { ai_name: string | null; final_name: string | null; ai_category: string | null; final_category: string | null }[];

  // 无论成败都要记：失败的调用一样产生 token 消耗和费用。
  // 只在成功时记配额的话，AI 一直超时反而永远不触发限额。
  logAiCall(db, 'recognize', now());

  const result = await recognize(cfg, buf.toString('base64'), file.type || 'image/webp', fewShot);

  // 只把成功的识别结果写进缓存（失败的结果缓存下来会一直返回失败）
  if (result.available) {
    db.prepare(
      'INSERT OR REPLACE INTO ask_cache (q_hash, answer, payload, created_at) VALUES (?, ?, ?, ?)',
    ).run(`rec:${imgHash}`, '', JSON.stringify(result), now());
  }

  return c.json(result);
});

/**
 * 自然语言问答：/api/ai/ask
 * 流程：LLM 翻译成结构化查询 → 三路检索 → LLM 组织回答
 * AI 全挂时降级为纯 FTS 检索并返回列表。
 */
routes.post('/ai/ask', async (c) => {
  const db = c.get('db');
  const cfg = loadAiConfig();
  const body = (await c.req.json().catch(() => ({}))) as { q?: string };
  const question = body.q?.trim();

  if (!question) return c.json({ error: '请说你想找什么' }, 400);

  const qHash = `ask:${sha256(question.toLowerCase())}`;
  const cached = db.prepare('SELECT payload FROM ask_cache WHERE q_hash = ?').get(qHash) as
    | { payload: string }
    | undefined;
  if (cached) {
    return c.json({ ...JSON.parse(cached.payload), cached: true });
  }

  const quota = checkDailyQuota(db, cfg.dailyLimit);

  // ── 第一步：理解问题 ──
  const translated = quota.allowed
    ? await translateQuery(cfg, question)
    : { available: false as const, reason: '今日额度已用完' };

  const degraded = !translated.available;

  // 配额检查通过就说明真实调用了模型（无论成败都花钱）
  if (quota.allowed && cfg.apiKey) logAiCall(db, 'ask_translate', now());

  // AI 不可用时，直接用原问题做关键词检索
  const searchQuery = translated.available ? (translated.query?.semantic ?? question) : question;
  const keywords = translated.available ? (translated.query?.keywords ?? []) : [];

  // ── 第二步：三路检索 ──
  // 主检索用语义描述，补一次关键词检索提升精确匹配
  let hits = search(db, {
    q: searchQuery,
    category: translated.available ? (translated.query?.filters.category ?? null) : null,
    limit: 12,
  });

  for (const kw of keywords.slice(0, 2)) {
    if (hits.length >= 5) break;
    const extra = search(db, { q: kw, limit: 12 });
    const have = new Set(hits.map((h) => h.id));
    for (const h of extra) {
      if (!have.has(h.id)) {
        hits.push(h);
        have.add(h.id);
      }
    }
  }

  // ── 第三步：组织回答 ──
  let answer: string;
  let suggestions: unknown[] = [];

  if (hits.length > 0) {
    answer = await composeAnswer(
      cfg,
      question,
      hits.slice(0, 5).map((h) => ({
        name: h.name,
        path: h.path,
        is_lent: h.is_lent,
        lent_to: h.lent_to,
      })),
    );
    if (!degraded) logAiCall(db, 'ask_compose', now());
  } else {
    // 兜底：给最相似的几张照片让人眼认，而不是一句「没找到」
    suggestions = fallbackSuggestions(db, 3);
    answer = suggestions.length
      ? '没找到完全匹配的。这几个像吗？'
      : '还没往库里放过东西，先去拍一张试试？';
  }

  const payload = {
    answer,
    items: hits.slice(0, 8),
    suggestions,
    degraded,
    query: translated.available ? translated.query : null,
  };

  // 只缓存成功且非降级的结果，避免把「AI 挂了」的结果固化 24 小时
  if (!degraded && hits.length > 0) {
    db.prepare(
      'INSERT OR REPLACE INTO ask_cache (q_hash, answer, payload, created_at) VALUES (?, ?, ?, ?)',
    ).run(qHash, answer, JSON.stringify(payload), now());
  }

  return c.json(payload);
});

/** AI 准确率统计：哪些分类模型总认错 */
routes.get('/ai/stats', ownerOnly, (c) => {
  const db = c.get('db');

  const total = db.prepare('SELECT COUNT(*) AS c FROM items WHERE deleted_at IS NULL').get() as { c: number };
  const bySource = db
    .prepare(
      `SELECT name_source, COUNT(*) AS c FROM items WHERE deleted_at IS NULL GROUP BY name_source`,
    )
    .all() as { name_source: string; c: number }[];

  const aiCount = bySource.find((s) => s.name_source === 'ai')?.c ?? 0;
  const editedCount = bySource.find((s) => s.name_source === 'ai_edited')?.c ?? 0;
  const aiTotal = aiCount + editedCount;

  // 各分类的错误率
  const categoryErrors = db
    .prepare(
      `SELECT ai_category AS category, COUNT(*) AS mistakes
       FROM corrections WHERE ai_category IS NOT NULL
       GROUP BY ai_category ORDER BY mistakes DESC LIMIT 10`,
    )
    .all() as { category: string; mistakes: number }[];

  const correctionsTotal = db.prepare('SELECT COUNT(*) AS c FROM corrections').get() as { c: number };
  const aiCalls = db
    .prepare(`SELECT COUNT(*) AS c FROM ask_cache WHERE q_hash LIKE 'rec:%'`)
    .get() as { c: number };

  return c.json({
    items_total: total.c ?? 0,
    ai_assisted: aiTotal,
    ai_accepted_unchanged: aiCount,
    ai_edited: editedCount,
    acceptance_rate: aiTotal > 0 ? Number((aiCount / aiTotal).toFixed(3)) : null,
    corrections_recorded: correctionsTotal.c ?? 0,
    recognize_cache_entries: aiCalls.c ?? 0,
    category_errors: categoryErrors,
  });
});

export default routes;
