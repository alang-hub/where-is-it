"""FastAPI 入口：给 iOS 一套稳定契约，内部转调 HomeBox。

契约一旦定下就不再跟着 HomeBox 的版本变；换底座只改 homebox.py。
"""
from __future__ import annotations

import logging
from datetime import date, datetime, timedelta, timezone
from typing import Any

from fastapi import Depends, FastAPI, File, Header, HTTPException, Query, Response, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from . import db, reminders as reminder_rules
from .config import settings
from .homebox import (
    HomeBoxClient,
    HomeBoxError,
    build_path_map,
    looks_like_item,
    looks_like_location,
    subtree_ids,
)
from .search import load_synonyms, search_items
from .security import new_session_token, token_fingerprint

logging.basicConfig(level=settings.log_level.upper())
logger = logging.getLogger("bridge")

app = FastAPI(title="findthings bridge", version="0.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

hb = HomeBoxClient(settings.homebox_url, timeout=settings.http_timeout_seconds)
SYNONYMS = load_synonyms()


@app.on_event("startup")
def _startup() -> None:
    db.init_db()
    logger.info("bridge 启动，HomeBox=%s", settings.homebox_url)


# ── 鉴权 ──────────────────────────────────────────────
def require_session(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="未登录")
    token = authorization.split(" ", 1)[1].strip()
    session = db.get_session(token_fingerprint(token))
    if not session:
        raise HTTPException(status_code=401, detail="登录已失效，请重新登录")
    return {**session, "token": token}


Session = dict[str, Any]


def _homebox_call(fn, *args, **kwargs):
    try:
        return fn(*args, **kwargs)
    except HomeBoxError as exc:
        status = exc.status_code if 400 <= exc.status_code < 600 else 502
        raise HTTPException(status_code=status, detail=exc.message) from exc


# ── 视图组装 ──────────────────────────────────────────
def _photo_url(entity_id: str, attachment_id: str, hb_token: str) -> str:
    ticket = db.add_media_ticket(hb_token, entity_id, attachment_id, settings.media_ttl_seconds)
    return f"/api/media/{ticket}"


def _item_view(entity: dict[str, Any], paths: dict[str, str], hb_token: str) -> dict[str, Any]:
    attachment_ids = entity.get("attachment_ids") or []
    photos = [_photo_url(entity["id"], att, hb_token) for att in attachment_ids]
    parent = entity.get("parent_id")
    return {
        "id": entity["id"],
        "name": entity.get("name") or "",
        "description": entity.get("description") or "",
        "location_id": parent,
        "location_path": paths.get(str(parent), "") if parent else "",
        "tags": entity.get("tags") or [],
        "photo_url": photos[0] if photos else None,
        "photo_urls": photos,
        "updated_at": entity.get("updated_at"),
    }


def _split(entities: list[dict[str, Any]]):
    """把实体分成位置和物品，并算好路径。"""
    parent_ids = {str(e["parent_id"]) for e in entities if e.get("parent_id")}
    location_ids = {
        e["id"] for e in entities if looks_like_location(e) or e["id"] in parent_ids
    }
    locations = [e for e in entities if e["id"] in location_ids]
    items = [e for e in entities if e["id"] not in location_ids]
    return locations, items, build_path_map(entities)


def _load(session: Session) -> list[dict[str, Any]]:
    return _homebox_call(hb.fetch_all_entities, session["hb_token"])


# ── 模型 ──────────────────────────────────────────────
class LoginBody(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=128)


class ItemCreateBody(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    description: str | None = Field(default=None, max_length=2000)
    location_id: str | None = None


class ItemPatchBody(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    description: str | None = Field(default=None, max_length=2000)
    location_id: str | None = None


class ReminderCreateBody(BaseModel):
    item_id: str = Field(min_length=1)
    item_name: str | None = None
    kind: str = "warranty"
    due_date: str  # YYYY-MM-DD
    advance_days: int = Field(default=30, ge=0, le=3650)
    note: str | None = Field(default=None, max_length=500)


class ReminderActionBody(BaseModel):
    action: str
    days: int = Field(default=7, ge=1, le=365)


# ── 基础 ──────────────────────────────────────────────
@app.get("/healthz")
def healthz() -> dict[str, Any]:
    return {"ok": True, "service": "findthings-bridge", "homebox": settings.homebox_url}


@app.get("/")
def index() -> dict[str, Any]:
    return {"service": "findthings-bridge", "docs": "/docs", "health": "/healthz"}


@app.post("/api/login")
def login(body: LoginBody) -> dict[str, Any]:
    payload = _homebox_call(hb.login, body.username, body.password)
    hb_token = str(payload["token"])
    me = _homebox_call(hb.me, hb_token)
    group = _homebox_call(hb.group, hb_token)

    user_id = str(me.get("id") or me.get("userId") or "")
    user_name = str(me.get("name") or body.username)
    group_name = str(group.get("name") or "")
    group_id = str(group.get("id") or "")

    token = new_session_token()
    expires_at = (datetime.now(timezone.utc) + timedelta(hours=settings.session_ttl_hours)).isoformat(
        timespec="seconds"
    )
    db.create_session(token_fingerprint(token), hb_token, user_id, user_name, group_name, expires_at)

    return {
        "token": token,
        "user": {"id": user_id, "name": user_name, "group_id": group_id, "group_name": group_name},
        "expires_at": expires_at,
    }


@app.post("/api/logout")
def logout(session: Session = Depends(require_session)) -> dict[str, Any]:
    db.delete_session(token_fingerprint(session["token"]))
    return {"ok": True}


@app.get("/api/me")
def me(session: Session = Depends(require_session)) -> dict[str, Any]:
    return {
        "user": {
            "id": session.get("user_id") or "",
            "name": session.get("user_name") or "",
            "group_name": session.get("user_group") or "",
        }
    }


# ── 位置树 ────────────────────────────────────────────
@app.get("/api/tree")
def tree(session: Session = Depends(require_session)) -> dict[str, Any]:
    entities = _load(session)
    locations, items, paths = _split(entities)

    direct_counts: dict[str, int] = {}
    for item in items:
        parent = item.get("parent_id")
        if parent:
            direct_counts[str(parent)] = direct_counts.get(str(parent), 0) + 1

    location_ids = {e["id"] for e in locations}
    children_map: dict[str | None, list[dict[str, Any]]] = {}
    for entity in locations:
        parent = str(entity["parent_id"]) if entity.get("parent_id") in location_ids else None
        children_map.setdefault(parent, []).append(entity)

    def subtree_count(location_id: str) -> int:
        return sum(direct_counts.get(i, 0) for i in subtree_ids(locations, location_id))

    def build(parent: str | None, depth: int = 0) -> list[dict[str, Any]]:
        if depth > 20:
            return []
        result = []
        for entity in sorted(children_map.get(parent, []), key=lambda e: e.get("name") or ""):
            result.append({
                "id": entity["id"],
                "name": entity.get("name") or "",
                "parent_id": entity.get("parent_id"),
                "location_path": paths.get(entity["id"], entity.get("name") or ""),
                "item_count": direct_counts.get(entity["id"], 0),
                "subtree_item_count": subtree_count(entity["id"]),
                "children": build(entity["id"], depth + 1),
            })
        return result

    return {
        "children": build(None),
        "total_locations": len(locations),
        "total_items": len(items),
    }


# ── 物品 ──────────────────────────────────────────────
@app.get("/api/items")
def list_items(
    q: str | None = Query(default=None, max_length=120),
    location_id: str | None = Query(default=None),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=30, ge=1, le=100),
    session: Session = Depends(require_session),
) -> dict[str, Any]:
    entities = _load(session)
    locations, items, paths = _split(entities)
    hb_token = session["hb_token"]

    if location_id:
        allowed = subtree_ids(locations, location_id)
        items = [item for item in items if str(item.get("parent_id")) in allowed]

    if q:
        results = search_items(
            [_item_view(item, paths, hb_token) for item in items],
            q,
            limit=max(len(items), 1),
            synonyms=SYNONYMS,
        )
    else:
        results = [_item_view(item, paths, hb_token) for item in items]
        results.sort(key=lambda row: str(row.get("updated_at") or ""), reverse=True)

    total = len(results)
    start = (page - 1) * page_size
    return {
        "items": results[start:start + page_size],
        "total": total,
        "page": page,
        "page_size": page_size,
        "has_more": start + page_size < total,
    }


@app.get("/api/items/{item_id}")
def get_item(item_id: str, session: Session = Depends(require_session)) -> dict[str, Any]:
    entities = _load(session)
    _, _, paths = _split(entities)
    hb_token = session["hb_token"]
    target = next((e for e in entities if e["id"] == item_id), None)
    if target is None:
        target = _homebox_call(hb.get_entity, hb_token, item_id)
    view = _item_view(target, paths, hb_token)
    view["fields"] = target.get("fields") or []
    return view


@app.post("/api/items")
def create_item(body: ItemCreateBody, session: Session = Depends(require_session)) -> dict[str, Any]:
    hb_token = session["hb_token"]
    entity_type = _homebox_call(hb.item_type_id, hb_token)
    payload: dict[str, Any] = {"name": body.name.strip()}
    if body.description:
        payload["description"] = body.description.strip()
    if body.location_id:
        payload["parentId"] = body.location_id
    if entity_type is not None:
        payload["entityTypeId"] = entity_type

    created = _homebox_call(hb.create_entity, hb_token, payload)
    entities = _load(session)
    _, _, paths = _split(entities)
    fresh = next((e for e in entities if e["id"] == created.get("id")), created)
    return _item_view(fresh, paths, hb_token)


@app.patch("/api/items/{item_id}")
def patch_item(item_id: str, body: ItemPatchBody,
               session: Session = Depends(require_session)) -> dict[str, Any]:
    payload: dict[str, Any] = {}
    if body.name is not None:
        payload["name"] = body.name.strip()
    if body.description is not None:
        payload["description"] = body.description.strip()
    if body.location_id is not None:
        payload["parentId"] = body.location_id
    if not payload:
        raise HTTPException(status_code=400, detail="没有需要修改的字段")

    hb_token = session["hb_token"]
    _homebox_call(hb.patch_entity, hb_token, item_id, payload)
    entities = _load(session)
    _, _, paths = _split(entities)
    fresh = next((e for e in entities if e["id"] == item_id), {})
    if not fresh:
        fresh = _homebox_call(hb.get_entity, hb_token, item_id)
    return _item_view(fresh, paths, hb_token)


@app.post("/api/items/{item_id}/photos")
async def upload_photos(
    item_id: str,
    files: list[UploadFile] = File(...),
    session: Session = Depends(require_session),
) -> dict[str, Any]:
    if len(files) > 4:
        raise HTTPException(status_code=400, detail="一次最多 4 张")
    allowed_types = ("image/jpeg", "image/png", "image/webp", "image/heic", "image/heif")
    for upload in files:
        if upload.content_type not in allowed_types:
            raise HTTPException(status_code=400, detail=f"不支持的图片类型：{upload.content_type}")
        content = await upload.read()
        if len(content) > 15 * 1024 * 1024:
            raise HTTPException(status_code=413, detail="单张照片超过 15MB")
        _homebox_call(
            hb.upload_attachment,
            session["hb_token"], item_id, upload.filename or "photo.jpg",
            content, upload.content_type,
        )

    entities = _load(session)
    _, _, paths = _split(entities)
    fresh = next((e for e in entities if e["id"] == item_id), {})
    item = _item_view(fresh, paths, session["hb_token"]) if fresh else {}
    return {"uploaded": len(files), "item": item}


@app.get("/api/search")
def search(
    q: str = Query(min_length=1, max_length=120),
    limit: int = Query(default=20, ge=1, le=60),
    session: Session = Depends(require_session),
) -> dict[str, Any]:
    entities = _load(session)
    _, items, paths = _split(entities)
    hb_token = session["hb_token"]
    results = search_items(
        [_item_view(item, paths, hb_token) for item in items],
        q,
        limit=limit,
        synonyms=SYNONYMS,
    )
    return {"query": q, "items": results, "count": len(results)}


# ── 提醒 ──────────────────────────────────────────────
@app.get("/api/reminders")
def list_reminders(
    within: int = Query(default=30, ge=0, le=365),
    include_done: bool = Query(default=False),
    session: Session = Depends(require_session),
) -> dict[str, Any]:
    today = date.today()
    rows = db.list_reminders(include_done=include_done)
    entries = []
    for row in rows:
        entry = reminder_rules.summarize(row, today, within)
        if entry is not None:
            entry["kind_label"] = {
                "warranty": "保修",
                "expiry": "有效期",
                "other": "其他",
            }.get(entry["kind"], "其他")
            entries.append(entry)
    entries.sort(key=reminder_rules.sort_key)
    return {
        "today": today.isoformat(),
        "within": within,
        "items": entries,
        "overdue": sum(1 for e in entries if e["state"] == "overdue"),
        "due_soon": sum(1 for e in entries if e["state"] == "due_soon"),
    }


@app.post("/api/reminders")
def create_reminder(body: ReminderCreateBody,
                    session: Session = Depends(require_session)) -> dict[str, Any]:
    try:
        due = reminder_rules.parse_date(body.due_date)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="日期格式应为 YYYY-MM-DD") from exc
    if due is None:
        raise HTTPException(status_code=400, detail="日期不能为空")
    if body.kind not in reminder_rules.VALID_KINDS:
        raise HTTPException(status_code=400, detail="kind 只能是 warranty / expiry / other")

    name = body.item_name
    if not name:
        entities = _load(session)
        target = next((e for e in entities if e["id"] == body.item_id), None)
        name = (target or {}).get("name") or "未命名物品"

    reminder_id = db.add_reminder(
        item_id=body.item_id,
        item_name=name,
        kind=body.kind,
        due_date=due.isoformat(),
        advance_days=body.advance_days,
        note=body.note,
    )
    return {"id": reminder_id}


@app.post("/api/reminders/{reminder_id}/action")
def reminder_action(reminder_id: int, body: ReminderActionBody,
                    session: Session = Depends(require_session)) -> dict[str, Any]:
    row = db.get_reminder(reminder_id)
    if row is None:
        raise HTTPException(status_code=404, detail="提醒不存在")

    action = body.action.lower()
    if action == "snooze":
        target = reminder_rules.snooze_until(date.today(), body.days)
        db.update_reminder(reminder_id, status="active", snoozed_until=target.isoformat())
    elif action == "resolve":
        db.update_reminder(reminder_id, status="done")
    elif action == "reopen":
        db.update_reminder(reminder_id, status="active")
        with db.db() as conn:
            conn.execute("UPDATE reminders SET snoozed_until = NULL WHERE id = ?", (reminder_id,))
    else:
        raise HTTPException(status_code=400, detail="action 只能是 snooze / resolve / reopen")

    return {"ok": True, "reminder": db.get_reminder(reminder_id)}


# ── 图片（随机票据，不需要 Authorization 头）───────────
@app.get("/api/media/{ticket}")
def media(ticket: str):
    row = db.get_media_ticket(ticket)
    if row is None:
        raise HTTPException(status_code=403, detail="图片链接已失效")
    response = _homebox_call(
        hb.download_attachment, row["hb_token"], row["entity_id"], row["attachment_id"]
    )
    media_type = response.headers.get("content-type", "image/jpeg")
    return Response(
        content=response.content,
        media_type=media_type,
        headers={"Cache-Control": "private, max-age=86400"},
    )


# ── 二期预留 ─────────────────────────────────────────
@app.post("/api/chat")
def chat_stub(session: Session = Depends(require_session)) -> dict[str, Any]:
    raise HTTPException(status_code=501, detail="AI 对话在二期实现，当前请使用 /api/search")
