/**
 * AI Provider 抽象层
 *
 * 只做两件事：图片 → 结构化候选；问题 → 结构化查询。
 * 不做决策、不写库。任何失败都返回 available:false，由调用方降级。
 */
import { CATEGORIES } from './items.ts';
import type { DB } from '../db/index.ts';

export interface AiConfig {
  apiKey: string;
  baseUrl: string;      // OpenAI 兼容端点
  visionModel: string;
  chatModel: string;
  embedModel: string;
  dailyLimit: number;
  timeoutMs: number;
}

/** 可以在设置页改的字段；其余仍由部署环境变量决定 */
export type AiConfigOverrides = Partial<
  Pick<AiConfig, 'apiKey' | 'baseUrl' | 'visionModel' | 'chatModel' | 'dailyLimit'>
>;

const AI_SETTINGS_KEY = 'ai_config';

/**
 * 读取设置页保存的 AI 配置。
 *
 * 数据库里可能被旧版本/手工改坏，直接 JSON.parse 会让整个 AI 接口 500；
 * 这里只接受已知字段和正确类型，坏行当作没配置，继续回落到环境变量。
 */
export function readAiConfigOverrides(db: DB): AiConfigOverrides {
  const row = db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .get(AI_SETTINGS_KEY) as { value: string } | undefined;
  if (!row) return {};

  try {
    const raw = JSON.parse(row.value) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const o = raw as Record<string, unknown>;
    const out: AiConfigOverrides = {};
    if (typeof o.apiKey === 'string' && o.apiKey.trim()) out.apiKey = o.apiKey.trim();
    if (typeof o.baseUrl === 'string' && o.baseUrl.trim()) out.baseUrl = o.baseUrl.trim();
    if (typeof o.visionModel === 'string' && o.visionModel.trim()) out.visionModel = o.visionModel.trim();
    if (typeof o.chatModel === 'string' && o.chatModel.trim()) out.chatModel = o.chatModel.trim();
    if (typeof o.dailyLimit === 'number' && Number.isFinite(o.dailyLimit) && o.dailyLimit >= 0) {
      out.dailyLimit = Math.trunc(o.dailyLimit);
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 合并写设置。空字符串表示清除该覆盖项，重新回落到部署环境变量。
 * 返回值是合并后的最终 overrides，方便接口直接回显。
 */
export function saveAiConfigOverrides(db: DB, patch: AiConfigOverrides): AiConfigOverrides {
  const current = readAiConfigOverrides(db);
  const next: AiConfigOverrides = { ...current };

  const keys = ['apiKey', 'baseUrl', 'visionModel', 'chatModel', 'dailyLimit'] as const;
  for (const key of keys) {
    const value = patch[key];
    if (value === undefined) continue;
    if (typeof value === 'string') {
      const text = value.trim();
      if (text) next[key] = text;
      else delete next[key];
    } else if (key === 'dailyLimit' && typeof value === 'number') {
      next.dailyLimit = Math.max(0, Math.trunc(value));
    }
  }

  db.prepare(
    'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(AI_SETTINGS_KEY, JSON.stringify(next), Date.now());

  return next;
}

/**
 * 请求级配置：设置页覆盖优先，没配的字段仍用环境变量。
 * 每次请求读一次 SQLite；配置只在设置页偶尔改，这个开销可以忽略。
 */
export function loadAiConfigForDb(db: DB, env: NodeJS.ProcessEnv = process.env): AiConfig {
  return loadAiConfig(env, readAiConfigOverrides(db));
}

/**
 * 从环境变量读数字，必须有兜底。
 *
 * `Number('abc')` 是 NaN，而 NaN 会安静地把功能弄坏：
 *   · DAILY_AI_LIMIT=abc → 配额永远判为 0 → 每次都说「今天额度用完了」
 *   · AI_TIMEOUT_MS=abc  → setTimeout(NaN) 当 0 处理 → 请求立刻超时
 * 配置里打错一个字，整个 AI 就像坏了一样，日志里还看不到原因。
 */
function envNumber(raw: string | undefined, fallback: number, min = 0): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) return fallback;
  return n;
}

export function loadAiConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: AiConfigOverrides = {},
): AiConfig {
  return {
    apiKey: overrides.apiKey !== undefined ? overrides.apiKey : (env.AI_API_KEY ?? ''),
    baseUrl: (overrides.baseUrl ?? env.AI_BASE_URL ?? 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/+$/, ''),
    visionModel: overrides.visionModel ?? env.AI_VISION_MODEL ?? 'qwen-vl-plus',
    chatModel: overrides.chatModel ?? env.AI_CHAT_MODEL ?? 'qwen-plus',
    embedModel: env.AI_EMBED_MODEL ?? 'text-embedding-v3',
    // 0 允许用来主动关闭 AI；NaN / 负数回落到默认额度
    dailyLimit: overrides.dailyLimit !== undefined
      ? overrides.dailyLimit
      : envNumber(env.DAILY_AI_LIMIT, 300),
    timeoutMs: envNumber(env.AI_TIMEOUT_MS, 25_000, 1),
  };
}

export interface RecognizedItem {
  name: string;
  category: string;
  confidence: number;
}

export interface RecognizeResult {
  available: boolean;
  items: RecognizedItem[];
  reason?: string;
  model?: string;
  cached?: boolean;
}

export interface AskQuery {
  intent: 'locate' | 'list' | 'count';
  filters: {
    category?: string | null;
    place_id?: string | null;
  };
  semantic?: string;
  keywords?: string[];
}

export interface AskResult {
  available: boolean;
  query?: AskQuery;
  answer?: string;
  reason?: string;
}

/**
 * AI 并发闸门
 *
 * 单用户很容易连点几次「拍照识别」，或者一家人同时用。
 * 每个请求都打一次云端 API，既慢又费钱，还可能触发服务商的 QPS 限制。
 * 这里限制同时进行的调用数，超出的排队等待。
 *
 * 用简单的计数信号量，不引第三方库。
 */
const MAX_CONCURRENT_AI = 4;
let activeCalls = 0;
const waiters: (() => void)[] = [];

async function acquireSlot(): Promise<void> {
  if (activeCalls < MAX_CONCURRENT_AI) {
    activeCalls++;
    return;
  }
  // 排队等令牌。令牌由 releaseSlot 直接转移过来，这里不再 ++：
  // 之前唤醒后自己 ++ 有个微任务窗口——releaseSlot 先 activeCalls-- 再 next()，
  // 从 resolve 到本行执行之间若有新请求进来看到 activeCalls<MAX，会抢占槽位，
  // 导致并发数短暂超过上限。
  await new Promise<void>((resolve) => waiters.push(resolve));
}

function releaseSlot(): void {
  const next = waiters.shift();
  if (next) {
    // 有人排队：把这个槽直接转给他，activeCalls 保持不变（令牌守恒）
    next();
  } else {
    // 没人等，才真正释放槽
    activeCalls--;
  }
}

/** 获取当前 AI 负载，用于诊断 */
export function aiLoad(): { active: number; queued: number; max: number } {
  return { active: activeCalls, queued: waiters.length, max: MAX_CONCURRENT_AI };
}

/** 带超时的 fetch，避免 AI 慢的时候整个请求挂死 */
async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** 从可能带 ```json 包裹的文本里提取 JSON */
export function extractJson(text: string): unknown | null {
  const trimmed = text.trim();
  const candidates: string[] = [trimmed];

  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence?.[1]) candidates.push(fence[1].trim());

  const firstBracket = Math.min(
    ...[trimmed.indexOf('['), trimmed.indexOf('{')].filter((i) => i >= 0).concat([Infinity]),
  );
  if (Number.isFinite(firstBracket)) {
    const lastBracket = Math.max(trimmed.lastIndexOf(']'), trimmed.lastIndexOf('}'));
    if (lastBracket > firstBracket) candidates.push(trimmed.slice(firstBracket, lastBracket + 1));
  }

  for (const c of candidates) {
    try {
      return JSON.parse(c);
    } catch {
      /* 试下一个候选 */
    }
  }
  return null;
}

const RECOGNIZE_PROMPT = (fewShot: string) => `你是家居收纳助手。看这张照片，识别里面可以被单独存放、单独取用的物品。

要求：
1. 只输出 JSON 数组，不要任何解释文字、不要 markdown 代码块。
2. 每项格式：{"name":"物品名","category":"分类","confidence":0.0}
3. 分类只能从这个列表里选：${CATEGORIES.join('、')}
4. name 要具体且可辨识，带关键特征（颜色、品牌、容量、型号）。例如「白色65W充电头」而不是「充电器」。
5. confidence 是 0 到 1 的小数，表示你有多确定。看不清就给低分。
6. 最多列 12 件。如果画面里没有可收纳的独立物品，输出 []。
7. 不要识别背景家具、房间结构、墙面。
${fewShot}

只输出 JSON 数组。`;

const ASK_PROMPT = `你是家居物品检索助手。把用户的口语问题翻译成结构化查询。

只输出 JSON 对象，不要解释文字，不要 markdown 代码块。格式：
{
  "intent": "locate" | "list" | "count",
  "filters": { "category": "分类名或 null", "place_id": null },
  "semantic": "用于语义检索的描述性词组",
  "keywords": ["用于关键词精确匹配的词"]
}

规则：
- "X 在哪" / "找 X" → intent 用 "locate"
- "某位置里有什么" / "列出 X" → intent 用 "list"
- "有几个 X" / "多少 X" → intent 用 "count"
- filters.category 只能从这些里选，不确定就给 null：${CATEGORIES.join('、')}
- semantic 写用户想找的东西的描述，保留颜色、材质、用途等修饰
- keywords 放最核心的 1-3 个名词，用于全文匹配
- filters.place_id 一律给 null（位置过滤由系统另行处理）

只输出 JSON。`;

/** 调用 OpenAI 兼容的 chat completions 端点 */
async function chat(
  cfg: AiConfig,
  model: string,
  messages: unknown[],
  maxTokens = 1024,
): Promise<string> {
  // 并发闸门：超出上限时排队，避免瞬间打爆 key
  await acquireSlot();
  try {
    const res = await fetchWithTimeout(
      `${cfg.baseUrl}/chat/completions`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages,
          temperature: 0.1,
          max_tokens: maxTokens,
        }),
      },
      cfg.timeoutMs,
    );

    if (!res.ok) {
      // 上游响应体可能含内部端点、路径或密钥提示，不回传给客户端。
      // 详细原因只写服务端日志供排查，对外统一一句可操作的文案。
      const body = await res.text().catch(() => '');
      console.warn(`[AI] 上游返回 ${res.status}:`, body.slice(0, 300));
      throw new Error(`AI 服务暂时不可用（${res.status}），可以直接手动填写`);
    }
    const json = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    return json.choices?.[0]?.message?.content ?? '';
  } finally {
    releaseSlot();
  }
}

/** 归一化分类：模型偶尔会自由发挥，兜到「其他」 */
function normalizeCategory(raw: unknown): string {
  if (typeof raw !== 'string') return '其他';
  const t = raw.trim();
  if ((CATEGORIES as readonly string[]).includes(t)) return t;
  const hit = CATEGORIES.find((c) => t.includes(c) || c.includes(t));
  return hit ?? '其他';
}

/**
 * 识别图片中的物品。
 * 无论发生什么，都不抛错——失败一律 available:false，让客户端走手动路径。
 */
export async function recognize(
  cfg: AiConfig,
  imageBase64: string,
  mimeType: string,
  fewShotExamples: { ai_name: string | null; final_name: string | null; ai_category: string | null; final_category: string | null }[] = [],
): Promise<RecognizeResult> {
  if (!cfg.apiKey) {
    return { available: false, items: [], reason: '未配置 AI 密钥' };
  }

  const fewShot = fewShotExamples.length
    ? `\n过往这个家里，用户这样纠正过你的识别，请参考他们的命名习惯：\n${fewShotExamples
        .slice(0, 12)
        .map((e) => `- "${e.ai_name ?? '?'}" → 应为 "${e.final_name ?? '?'}"；分类 "${e.ai_category ?? '?'}" → "${e.final_category ?? '?'}"`)
        .join('\n')}\n`
    : '';

  try {
    const content = await chat(
      cfg,
      cfg.visionModel,
      [
        {
          role: 'user',
          content: [
            { type: 'text', text: RECOGNIZE_PROMPT(fewShot) },
            { type: 'image_url', image_url: { url: `data:${mimeType};base64,${imageBase64}` } },
          ],
        },
      ],
      1200,
    );

    const parsed = extractJson(content);
    if (!Array.isArray(parsed)) {
      return { available: false, items: [], reason: 'AI 返回格式无法解析', model: cfg.visionModel };
    }

    const items: RecognizedItem[] = [];
    for (const raw of parsed.slice(0, 12)) {
      if (!raw || typeof raw !== 'object') continue;
      const o = raw as Record<string, unknown>;
      const name = typeof o.name === 'string' ? o.name.trim() : '';
      if (!name) continue;
      const conf = typeof o.confidence === 'number' && Number.isFinite(o.confidence)
        ? Math.min(1, Math.max(0, o.confidence))
        : 0.5;
      items.push({ name, category: normalizeCategory(o.category), confidence: conf });
    }

    // 识别成功但一件都没认出来，也是一种“可用但无结果”
    return { available: true, items, model: cfg.visionModel };
  } catch (e) {
    return {
      available: false,
      items: [],
      reason: e instanceof Error ? e.message : 'AI 调用失败',
      model: cfg.visionModel,
    };
  }
}

/** 把自然语言问题翻译成结构化查询 */
export async function translateQuery(cfg: AiConfig, question: string): Promise<AskResult> {
  if (!cfg.apiKey) {
    return { available: false, reason: '未配置 AI 密钥' };
  }
  try {
    const content = await chat(
      cfg,
      cfg.chatModel,
      [
        { role: 'system', content: ASK_PROMPT },
        { role: 'user', content: question },
      ],
      500,
    );
    const parsed = extractJson(content);
    if (!parsed || typeof parsed !== 'object') {
      return { available: false, reason: 'AI 返回格式无法解析' };
    }
    const o = parsed as Record<string, unknown>;
    const filt = (o.filters ?? {}) as Record<string, unknown>;
    const intent =
      o.intent === 'list' || o.intent === 'count' || o.intent === 'locate' ? o.intent : 'locate';

    return {
      available: true,
      query: {
        intent,
        filters: {
          category: typeof filt.category === 'string' ? normalizeCategory(filt.category) : null,
          place_id: typeof filt.place_id === 'string' ? filt.place_id : null,
        },
        semantic: typeof o.semantic === 'string' ? o.semantic : question,
        keywords: Array.isArray(o.keywords)
          ? o.keywords.filter((k): k is string => typeof k === 'string').slice(0, 5)
          : [],
      },
    };
  } catch (e) {
    return { available: false, reason: e instanceof Error ? e.message : 'AI 调用失败' };
  }
}

/** 把检索结果组织成一句人话 */
export async function composeAnswer(
  cfg: AiConfig,
  question: string,
  hits: { name: string; path: string; is_lent: boolean; lent_to: string | null }[],
): Promise<string> {
  if (hits.length === 0) return '';

  /** 无 AI 时的确定性回答，必须带完整路径 */
  const localAnswer = (): string => {
    const top = hits[0]!;
    const where = top.path || '还不知道在哪';
    const extra = hits.length > 1 ? `另外 ${hits.length - 1} 件也相关。` : '';
    if (top.is_lent && top.lent_to) {
      return `${top.name}借给${top.lent_to}了，原本放在${where}。${extra}`;
    }
    return `${top.name}在${where}。${extra}`;
  };

  if (!cfg.apiKey) return localAnswer();

  try {
    const content = await chat(
      cfg,
      cfg.chatModel,
      [
        {
          role: 'system',
          content:
            '你是家居物品助手。根据检索结果，用一句自然的中文回答用户。要求：口语化、简短（30 字内）、必须说出完整位置路径。不要编造结果里没有的信息。如果结果里有多件，就说最匹配的那件。',
        },
        {
          role: 'user',
          content: `问题：${question}\n\n检索结果：\n${hits
            .map((h, i) => `${i + 1}. ${h.name} — ${h.path}${h.is_lent ? `（已借给${h.lent_to}）` : ''}`)
            .join('\n')}`,
        },
      ],
      200,
    );
    return content.trim() || localAnswer();
  } catch {
    return localAnswer();
  }
}

/* ────────────────────────── 多轮对话 ────────────────────────── */

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatContextItem {
  name: string;
  path: string;
  category: string;
  note: string | null;
  is_lent: boolean;
  lent_to: string | null;
  creator_name: string;
}

const CHAT_SYSTEM_PROMPT = `你是这个家里的物品管家，帮人回忆「东西放哪了」。

规则：
1. 只依据下面给出的「检索结果」回答。结果里没有的东西，就说没找到，绝不编造位置。
2. 回答要短，像家人说话：先说在哪，必要时补一句提示。不要用「根据检索结果」「我查了一下」这类开场。
3. 如果用户问的东西和结果只是有点像（比如问"充电器"，结果里只有"充电线"），要指出差别，不要含糊混过去。
4. 用户连续追问时（"那个呢？""在几楼？"），结合上面的对话理解他指的是什么。
5. 如果用户问的是「某个位置里有什么」「一共有几件」这类问题，直接按结果数出来。
6. 拿不准就说"没找到，要不换个叫法？"，不要猜。`;

/**
 * 多轮对话回答
 *
 * 与单轮 composeAnswer 的区别：这条路会带上历史对话，
 * 所以「那个呢」「还有呢」这类省略句也能接住。
 * 检索仍然在服务端做（结果由调用方传入），模型只负责措辞——
 * 这样即使模型胡编，事实来源也还是数据库。
 *
 * 失败时返回本地确定性回答，绝不返回空字符串。
 */
export async function chatAnswer(
  cfg: AiConfig,
  question: string,
  history: ChatTurn[],
  hits: ChatContextItem[],
): Promise<{ answer: string; degraded: boolean; reason?: string }> {
  const localAnswer = (): string => {
    if (hits.length === 0) return '没找到。换个叫法试试，或者先把东西拍一张记下来。';
    const top = hits[0]!;
    const where = top.path || '还没记位置';
    const extra = hits.length > 1 ? `另外还有 ${hits.length - 1} 件相关。` : '';
    if (top.is_lent && top.lent_to) {
      return `${top.name}借给${top.lent_to}了，平时放在${where}。${extra}`;
    }
    return `${top.name}在${where}。${extra}`;
  };

  const contextText = hits.length
    ? hits
        .map(
          (h, i) =>
            `${i + 1}. ${h.name}｜分类 ${h.category}｜位置 ${h.path || '未记录'}` +
            (h.note ? `｜备注 ${h.note}` : '') +
            (h.is_lent ? `｜已借给${h.lent_to}` : '') +
            `｜由${h.creator_name}记录`,
        )
        .join('\n')
    : '（空——库里没有任何匹配的记录）';

  if (!cfg.apiKey) {
    return { answer: localAnswer(), degraded: true, reason: '未配置 AI 密钥' };
  }

  try {
    // 历史只取最近 6 轮：太长反而稀释当前问题的权重，也多花钱
    const trimmed = history.slice(-12).filter((t) => t.content.trim());

    const content = await chat(
      cfg,
      cfg.chatModel,
      [
        { role: 'system', content: CHAT_SYSTEM_PROMPT },
        ...trimmed.map((t) => ({ role: t.role, content: t.content })),
        {
          role: 'user',
          content: `检索结果：\n${contextText}\n\n我的问题：${question}`,
        },
      ],
      400,
    );

    const answer = content.trim();
    if (!answer) return { answer: localAnswer(), degraded: true, reason: 'AI 返回空内容' };
    return { answer, degraded: false };
  } catch (e) {
    return {
      answer: localAnswer(),
      degraded: true,
      reason: e instanceof Error ? e.message : 'AI 调用失败',
    };
  }
}

/** 每日调用配额检查：统计当天真实发生的 AI 请求数 */
export function checkDailyQuota(db: import('../db/index.ts').DB, limit: number): { allowed: boolean; used: number } {
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const row = db
    .prepare(`SELECT COUNT(*) AS c FROM ai_calls WHERE at >= ?`)
    .get(dayStart.getTime()) as { c: number };
  const used = row.c ?? 0;
  return { allowed: used < limit, used };
}

/** 记一次真实 AI 调用（用于配额与成本估算） */
export function logAiCall(db: import('../db/index.ts').DB, kind: string, at: number): void {
  db.prepare('INSERT INTO ai_calls (kind, at) VALUES (?, ?)').run(kind, at);
}
