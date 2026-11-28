"""SQLite：会话表 + 提醒表。

只存 bridge 自己需要的东西，物品/位置仍然在 HomeBox 里，不复制一份业务数据。
"""
from __future__ import annotations

import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Iterable

from .config import settings

SCHEMA = """
CREATE TABLE IF NOT EXISTS sessions (
    token_hash   TEXT PRIMARY KEY,
    hb_token     TEXT NOT NULL,
    user_id      TEXT,
    user_name    TEXT,
    user_group   TEXT,
    expires_at   TEXT NOT NULL,
    created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS reminders (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id      TEXT NOT NULL,
    item_name    TEXT NOT NULL,
    kind         TEXT NOT NULL DEFAULT 'warranty',
    due_date     TEXT NOT NULL,
    advance_days INTEGER NOT NULL DEFAULT 30,
    status       TEXT NOT NULL DEFAULT 'active',
    snoozed_until TEXT,
    note         TEXT,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(due_date);

CREATE TABLE IF NOT EXISTS media_tickets (
    ticket        TEXT PRIMARY KEY,
    hb_token      TEXT NOT NULL,
    entity_id     TEXT NOT NULL,
    attachment_id TEXT NOT NULL,
    expires_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_expires ON media_tickets(expires_at);
"""


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _db_path() -> str:
    return settings.db_path


def _connect() -> sqlite3.Connection:
    path = _db_path()
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    conn = sqlite3.connect(path, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    return conn


@contextmanager
def db():
    conn = _connect()
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init_db() -> None:
    with db() as conn:
        conn.executescript(SCHEMA)
        # 每次启动清一次过期会话，避免表无限增长
        conn.execute("DELETE FROM sessions WHERE expires_at < ?", (utc_now(),))


def row_to_dict(row: sqlite3.Row | None) -> dict[str, Any] | None:
    return dict(row) if row is not None else None


# ── 会话 ──────────────────────────────────────────────
def create_session(token_hash: str, hb_token: str, user_id: str, user_name: str,
                   user_group: str, expires_at: str) -> None:
    with db() as conn:
        conn.execute(
            "INSERT INTO sessions (token_hash, hb_token, user_id, user_name, user_group, expires_at, created_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)",
            (token_hash, hb_token, user_id, user_name, user_group, expires_at, utc_now()),
        )


def get_session(token_hash: str) -> dict[str, Any] | None:
    with db() as conn:
        row = conn.execute("SELECT * FROM sessions WHERE token_hash = ?", (token_hash,)).fetchone()
        if row is None:
            return None
        if row["expires_at"] < utc_now():
            conn.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash,))
            return None
        return dict(row)


def delete_session(token_hash: str) -> None:
    with db() as conn:
        conn.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash,))


# ── 提醒 ──────────────────────────────────────────────
def add_reminder(item_id: str, item_name: str, kind: str, due_date: str,
                 advance_days: int, note: str | None) -> int:
    now = utc_now()
    with db() as conn:
        cur = conn.execute(
            "INSERT INTO reminders (item_id, item_name, kind, due_date, advance_days, status, note, created_at, updated_at)"
            " VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)",
            (item_id, item_name, kind, due_date, advance_days, note, now, now),
        )
        return int(cur.lastrowid)


def list_reminders(include_done: bool = False) -> list[dict[str, Any]]:
    with db() as conn:
        if include_done:
            rows = conn.execute("SELECT * FROM reminders ORDER BY due_date ASC").fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM reminders WHERE status = 'active' ORDER BY due_date ASC"
            ).fetchall()
        return [dict(r) for r in rows]


def get_reminder(reminder_id: int) -> dict[str, Any] | None:
    with db() as conn:
        return row_to_dict(
            conn.execute("SELECT * FROM reminders WHERE id = ?", (reminder_id,)).fetchone()
        )


def update_reminder(reminder_id: int, status: str | None = None,
                    snoozed_until: str | None = None) -> None:
    with db() as conn:
        if status is not None:
            conn.execute(
                "UPDATE reminders SET status = ?, updated_at = ? WHERE id = ?",
                (status, utc_now(), reminder_id),
            )
        if snoozed_until is not None:
            conn.execute(
                "UPDATE reminders SET snoozed_until = ?, updated_at = ? WHERE id = ?",
                (snoozed_until, utc_now(), reminder_id),
            )
        if status is None and snoozed_until is None:
            conn.execute("UPDATE reminders SET updated_at = ? WHERE id = ?", (utc_now(), reminder_id))


def delete_reminder(reminder_id: int) -> None:
    with db() as conn:
        conn.execute("DELETE FROM reminders WHERE id = ?", (reminder_id,))


def many_ids(items: Iterable[dict[str, Any]]) -> list[str]:
    return [str(it.get("id")) for it in items if it.get("id")]


# ── 图片票据 ──────────────────────────────────────────
def add_media_ticket(hb_token: str, entity_id: str, attachment_id: str,
                     ttl_seconds: int) -> str:
    """生成一张短期票据，iOS 的 AsyncImage 可以不带 Authorization 头加载。

    票据是随机串，不可枚举；库里存着对应会话的 HomeBox token。
    """
    import secrets
    import time

    ticket = secrets.token_urlsafe(24)
    expires_at = int(time.time()) + ttl_seconds
    now = int(time.time())
    with db() as conn:
        # 顺带清掉过期票据，避免表无限增长
        conn.execute("DELETE FROM media_tickets WHERE expires_at < ?", (now,))
        conn.execute(
            "INSERT INTO media_tickets (ticket, hb_token, entity_id, attachment_id, expires_at)"
            " VALUES (?, ?, ?, ?, ?)",
            (ticket, hb_token, entity_id, attachment_id, expires_at),
        )
    return ticket


def get_media_ticket(ticket: str) -> dict[str, Any] | None:
    import time

    with db() as conn:
        row = conn.execute("SELECT * FROM media_tickets WHERE ticket = ?", (ticket,)).fetchone()
        if row is None:
            return None
        if int(row["expires_at"]) < int(time.time()):
            conn.execute("DELETE FROM media_tickets WHERE ticket = ?", (ticket,))
            return None
        return dict(row)
