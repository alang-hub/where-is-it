"""到期提醒的纯计算规则：状态判定、延后、是否落在窗口内。

不碰数据库，方便单测枚举边界。
"""
from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import Any

VALID_KINDS = {"warranty", "expiry", "other"}


def parse_date(value: str | date | None) -> date | None:
    if value is None:
        return None
    if isinstance(value, date) and not isinstance(value, datetime):
        return value
    text = str(value).strip()
    if not text:
        return None
    # 只接受 YYYY-MM-DD，避免时区歧义
    return datetime.strptime(text[:10], "%Y-%m-%d").date()


def effective_date(due: date, snoozed_until: date | None = None) -> date:
    """延后过就把生效日期推到延后日；到期日本身不改，事实不能被抹掉。"""
    if snoozed_until and snoozed_until > due:
        return snoozed_until
    return due


def state(due: date, today: date, advance_days: int = 30,
          snoozed_until: date | None = None) -> str:
    target = effective_date(due, snoozed_until)
    delta = (target - today).days
    if delta < 0:
        return "overdue"
    if delta <= max(advance_days, 0):
        return "due_soon"
    return "ok"


def days_left(due: date, today: date, snoozed_until: date | None = None) -> int:
    return (effective_date(due, snoozed_until) - today).days


def snooze_until(today: date, days: int = 7) -> date:
    return today + timedelta(days=max(days, 1))


def summarize(reminder: dict[str, Any], today: date, window_days: int = 30) -> dict[str, Any] | None:
    """把一条提醒加工成客户端能直接渲染的结构。

    窗口外且未逾期的返回 None，调用方据此过滤。
    """
    due = parse_date(reminder.get("due_date"))
    if due is None:
        return None
    snoozed = parse_date(reminder.get("snoozed_until"))
    advance = int(reminder.get("advance_days") or window_days)
    current_state = state(due, today, advance, snoozed)
    if current_state == "ok":
        return None
    return {
        "id": reminder.get("id"),
        "item_id": reminder.get("item_id"),
        "item_name": reminder.get("item_name"),
        "kind": reminder.get("kind") or "warranty",
        "due_date": due.isoformat(),
        "advance_days": advance,
        "status": reminder.get("status") or "active",
        "state": current_state,
        "days_left": days_left(due, today, snoozed),
        "note": reminder.get("note"),
    }


def sort_key(entry: dict[str, Any]) -> tuple[int, str]:
    order = {"overdue": 0, "due_soon": 1}
    return (order.get(entry.get("state", "ok"), 2), str(entry.get("due_date", "")))
