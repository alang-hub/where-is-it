/**
 * 数据库结构定义
 *
 * 设计核心：物品「现在在哪」不存在字段里，而是由 events 事件流推导。
 * 这样移动、借出、归还、丢失、随容器搬迁共用同一套逻辑，且天然有历史。
 */

export const SCHEMA_SQL = /* sql */ `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;

-- ── 用户 ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT    NOT NULL UNIQUE,
  role        TEXT    NOT NULL DEFAULT 'member',  -- owner | member
  pin_hash    TEXT    NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tokens (
  token_hash  TEXT    PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL,
  -- 过期时间。长期不用的 token 自动失效，
  -- 避免「很久以前在朋友手机上登过一次」变成永久后门
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tokens_user ON tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_tokens_expires ON tokens(expires_at);

-- ── 位置树 ──────────────────────────────────────────────
-- 自引用成树；容器本身也是位置，可以被搬动
CREATE TABLE IF NOT EXISTS places (
  id          TEXT    PRIMARY KEY,
  parent_id   TEXT    REFERENCES places(id) ON DELETE RESTRICT,
  name        TEXT    NOT NULL,
  kind        TEXT    NOT NULL DEFAULT 'container',
              -- house 家 / room 房间 / furniture 家具 / container 容器 / temp 临时区
  photo       TEXT,
  note        TEXT,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  archived_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_places_parent ON places(parent_id);

-- ── 站点设置 ────────────────────────────────────────────
-- 只存少量运行期可改的配置（当前是 AI 接口密钥/地址）。
-- 密钥留在 NAS 的 SQLite 里，App 只回显掩码；不把 key 带到每台手机上。
CREATE TABLE IF NOT EXISTS settings (
  key         TEXT    PRIMARY KEY,
  value       TEXT    NOT NULL,
  updated_at  INTEGER NOT NULL
);

-- ── 物品 ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS items (
  id              TEXT    PRIMARY KEY,
  name            TEXT    NOT NULL,
  category        TEXT    NOT NULL DEFAULT '其他',
  note            TEXT,
  photo           TEXT,
  thumb           TEXT,
  -- AI 来源标记：让「AI 说的」和「人确认的」永远可分辨
  name_source     TEXT    NOT NULL DEFAULT 'manual',   -- ai | manual | ai_edited
  category_source TEXT    NOT NULL DEFAULT 'manual',
  ai_confidence   REAL,
  ai_raw          TEXT,
  ai_model        TEXT,
  created_at      INTEGER NOT NULL,
  created_by      INTEGER REFERENCES users(id),
  deleted_at      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_items_category ON items(category);
CREATE INDEX IF NOT EXISTS idx_items_created ON items(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_deleted ON items(deleted_at);

-- ── 事件流 ──────────────────────────────────────────────
-- item_id 非空 = 物品事件；item_id 为空且 type='move_container' = 容器搬迁事件
CREATE TABLE IF NOT EXISTS events (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id               TEXT    REFERENCES items(id) ON DELETE CASCADE,
  type                  TEXT    NOT NULL,
    -- place 入库 / move 移动 / lend 借出 / return 归还
    -- lost 丢失 / found 找回 / discard 丢弃 / move_container 容器搬迁
  from_place            TEXT    REFERENCES places(id),
  to_place              TEXT    REFERENCES places(id),
  place_id              TEXT    REFERENCES places(id),  -- 容器事件：被搬的容器
  actor_id              INTEGER REFERENCES users(id),
  at                    INTEGER NOT NULL,
  note                  TEXT,
  -- 若这条位移是被「容器搬家」带出来的，指向那条容器事件的 id
  derived_from_container INTEGER REFERENCES events(id)
);
CREATE INDEX IF NOT EXISTS idx_events_item ON events(item_id, at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_events_at ON events(at DESC);
CREATE INDEX IF NOT EXISTS idx_events_derived ON events(derived_from_container);

-- ── 借出 ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS lends (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id     TEXT    NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  to_person   TEXT    NOT NULL,
  out_at      INTEGER NOT NULL,
  due_at      INTEGER,
  returned_at INTEGER,
  actor_id    INTEGER REFERENCES users(id),
  note        TEXT
);
CREATE INDEX IF NOT EXISTS idx_lends_item ON lends(item_id);
CREATE INDEX IF NOT EXISTS idx_lends_open ON lends(returned_at) WHERE returned_at IS NULL;

-- ── AI 纠错样本池 ───────────────────────────────────────
-- 用户改过 AI 结果就记一条，用于下次识别时做 few-shot 注入
CREATE TABLE IF NOT EXISTS corrections (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ai_name       TEXT,
  final_name    TEXT,
  ai_category   TEXT,
  final_category TEXT,
  place_id      TEXT,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_corrections_at ON corrections(created_at DESC);

-- ── 问答缓存 ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ask_cache (
  q_hash      TEXT    PRIMARY KEY,
  answer      TEXT    NOT NULL,
  payload     TEXT    NOT NULL,   -- 完整返回 JSON
  created_at  INTEGER NOT NULL
);

-- ── 离线操作幂等表 ──────────────────────────────────────
-- 客户端每个离线操作带唯一 op_id。服务端执行前先查这里，
-- 已执行过就直接返回旧结果。防止「网络超时后重试」造成重复入库。
CREATE TABLE IF NOT EXISTS op_log (
  op_id       TEXT    PRIMARY KEY,
  kind        TEXT    NOT NULL,
  result      TEXT,             -- 执行结果 JSON（新建的物品等）
  applied_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_op_log_at ON op_log(applied_at);

-- ── AI 调用日志（配额与成本估算用）──────────────────────
CREATE TABLE IF NOT EXISTS ai_calls (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  kind  TEXT    NOT NULL,   -- recognize | ask_translate | ask_compose
  at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_calls_at ON ai_calls(at);

-- ── 增量同步游标 ────────────────────────────────────────
CREATE TABLE IF NOT EXISTS changes (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  entity    TEXT    NOT NULL,   -- item | place | event | lend
  entity_id TEXT    NOT NULL,
  op        TEXT    NOT NULL,   -- upsert | delete
  at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_changes_entity ON changes(entity, entity_id);

-- ── 全文索引 ────────────────────────────────────────────
-- 独立表（非 external content），因为要存「中文字符间插空格」的分词结果。
-- 这样任意 1 个字以上的中文子串都能命中。
CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
  name_tok,
  category_tok,
  note_tok,
  item_id UNINDEXED
);

-- ── 视图：物品当前状态 ──────────────────────────────────
CREATE VIEW IF NOT EXISTS item_current AS
SELECT
  e.item_id        AS item_id,
  e.to_place       AS place_id,
  e.type           AS last_type,
  e.at             AS last_at,
  e.id             AS last_event_id
FROM events e
WHERE e.item_id IS NOT NULL
  AND e.id = (
    SELECT id FROM events e2
    WHERE e2.item_id = e.item_id
    ORDER BY e2.at DESC, e2.id DESC
    LIMIT 1
  );
`;

/** 每个连接都要设置的运行期参数 */
export const RUNTIME_PRAGMAS = /* sql */ `
PRAGMA foreign_keys = ON;
`;

export const SCHEMA_VERSION = 1;
