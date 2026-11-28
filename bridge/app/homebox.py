"""HomeBox REST 客户端 + 实体归一化。

HomeBox v0.26 把接口从 /items 换成了 /entities，字段也换过一次。
所有版本差异都收敛在这个文件里：别的模块只认归一化之后的结构。
"""
from __future__ import annotations

from typing import Any, Iterable

import httpx


class HomeBoxError(Exception):
    def __init__(self, status_code: int, message: str):
        super().__init__(message)
        self.status_code = status_code
        self.message = message


def _entity_type(raw: dict[str, Any]) -> dict[str, Any]:
    value = raw.get("entityType") or raw.get("entity_type") or {}
    return value if isinstance(value, dict) else {}


def entity_type_name(raw: dict[str, Any]) -> str:
    return str(_entity_type(raw).get("name") or raw.get("entityTypeName") or "").strip().lower()


def entity_type_id(raw: dict[str, Any]) -> int | str | None:
    return _entity_type(raw).get("id") or raw.get("entityTypeId") or raw.get("entity_type_id")


def _as_name_list(value: Any) -> list[str]:
    if not value:
        return []
    result: list[str] = []
    for entry in value:
        if isinstance(entry, dict):
            name = entry.get("name") or entry.get("title")
            if name:
                result.append(str(name))
        elif entry is not None:
            result.append(str(entry))
    return result


def normalize_entity(raw: dict[str, Any]) -> dict[str, Any]:
    """把 HomeBox 的实体压成 bridge 自己的形状，字段名统一 snake_case。"""
    attachments = raw.get("attachments") or []
    attachment_ids: list[str] = []
    for att in attachments:
        if isinstance(att, dict):
            att_id = att.get("id") or att.get("attachmentId")
            if att_id is not None:
                attachment_ids.append(str(att_id))
        elif att is not None:
            attachment_ids.append(str(att))

    return {
        "id": str(raw.get("id") or ""),
        "name": str(raw.get("name") or "").strip(),
        "description": str(raw.get("description") or "").strip(),
        "parent_id": (str(raw.get("parentId") or raw.get("parent_id"))
                      if (raw.get("parentId") or raw.get("parent_id")) else None),
        "type_name": entity_type_name(raw),
        "type_id": entity_type_id(raw),
        "tags": _as_name_list(raw.get("tags")),
        "attachment_ids": attachment_ids,
        "updated_at": raw.get("updatedAt") or raw.get("updated_at"),
        "created_at": raw.get("createdAt") or raw.get("created_at"),
        "quantity": raw.get("quantity") or 1,
    }


def looks_like_location(entity: dict[str, Any]) -> bool:
    name = entity.get("type_name") or ""
    return any(key in name for key in ("location", "place", "room", "container", "storage"))


def looks_like_item(entity: dict[str, Any]) -> bool:
    if looks_like_location(entity):
        return False
    name = entity.get("type_name") or ""
    if name:
        return "item" in name or "thing" in name or "asset" in name
    return True


def build_path_map(entities: Iterable[dict[str, Any]]) -> dict[str, str]:
    """拼出「家 › 主卧 › 衣柜 › 顶层收纳盒」。"""
    by_id = {e["id"]: e for e in entities if e.get("id")}
    cache: dict[str, str] = {}

    def walk(entity_id: str, depth: int = 0) -> str:
        if entity_id in cache:
            return cache[entity_id]
        if depth > 20 or entity_id not in by_id:
            return ""
        entity = by_id[entity_id]
        parent = entity.get("parent_id")
        name = entity.get("name") or ""
        if parent and parent in by_id:
            head = walk(str(parent), depth + 1)
            value = f"{head} › {name}" if head else name
        else:
            value = name
        cache[entity_id] = value
        return value

    for entity_id in by_id:
        walk(entity_id)
    return cache


def subtree_ids(entities: Iterable[dict[str, Any]], root_id: str) -> set[str]:
    """位置树里某节点及其全部后代。"""
    children: dict[str, list[str]] = {}
    for entity in entities:
        parent = entity.get("parent_id")
        if parent:
            children.setdefault(str(parent), []).append(entity["id"])
    result: set[str] = {str(root_id)}
    stack = [str(root_id)]
    while stack:
        current = stack.pop()
        for child in children.get(current, []):
            if child not in result:
                result.add(child)
                stack.append(child)
    return result


def _unwrap_list(payload: Any) -> list[dict[str, Any]]:
    if isinstance(payload, list):
        return [row for row in payload if isinstance(row, dict)]
    if isinstance(payload, dict):
        for key in ("items", "entities", "data", "results", "locations", "records"):
            value = payload.get(key)
            if isinstance(value, list):
                return [row for row in value if isinstance(row, dict)]
    return []


def _page_meta(payload: Any) -> tuple[int, int]:
    """返回 (当前页, 总页数)，拿不到就 (1, 1)。"""
    if not isinstance(payload, dict):
        return 1, 1
    page = payload.get("page") or 1
    total = payload.get("total") or payload.get("totalCount") or 0
    size = payload.get("pageSize") or payload.get("page_size") or 0
    pages = payload.get("totalPages") or payload.get("pages")
    if pages:
        return int(page), int(pages)
    if total and size:
        return int(page), max(1, (int(total) + int(size) - 1) // int(size))
    return int(page), 1


class HomeBoxClient:
    def __init__(self, base_url: str, timeout: int = 20):
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout

    async def _request(
        self,
        method: str,
        path: str,
        *,
        token: str | None = None,
        json: Any = None,
        params: dict[str, Any] | None = None,
        data: Any = None,
        files: Any = None,
        raw: bool = False,
    ):
        headers: dict[str, str] = {"Accept": "application/json"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        try:
            async with httpx.AsyncClient(base_url=self.base_url, timeout=self.timeout) as client:
                response = await client.request(
                    method, path, headers=headers, json=json, params=params, data=data, files=files
                )
        except httpx.HTTPError as exc:
            raise HomeBoxError(503, f"连不上 HomeBox：{exc}") from exc

        if response.status_code >= 400:
            message = ""
            try:
                detail = response.json()
                message = str(detail.get("error") or detail.get("message") or detail.get("detail") or "")
            except ValueError:
                message = response.text[:200]
            raise HomeBoxError(response.status_code, message or f"HomeBox 返回 {response.status_code}")

        if raw:
            return response
        if response.status_code == 204 or not response.content:
            return {}
        try:
            return response.json()
        except ValueError:
            return {}

    async def login(self, username: str, password: str) -> dict[str, Any]:
        payload = await self._request(
            "POST", "/api/v1/users/login", json={"username": username, "password": password}
        )
        if not isinstance(payload, dict) or not payload.get("token"):
            raise HomeBoxError(502, "HomeBox 登录返回里没有 token")
        return payload

    async def me(self, token: str) -> dict[str, Any]:
        payload = await self._request("GET", "/api/v1/users/self", token=token)
        return payload if isinstance(payload, dict) else {}

    async def group(self, token: str) -> dict[str, Any]:
        try:
            payload = await self._request("GET", "/api/v1/groups", token=token)
        except HomeBoxError:
            return {}
        if isinstance(payload, dict):
            # 可能直接返回组对象，也可能包一层
            if payload.get("id") or payload.get("name"):
                return payload
            for key in ("group", "data", "groups"):
                value = payload.get(key)
                if isinstance(value, dict):
                    return value
        return {}

    async def entity_types(self, token: str) -> list[dict[str, Any]]:
        payload = await self._request("GET", "/api/v1/entity-types", token=token)
        rows = _unwrap_list(payload)
        if not rows and isinstance(payload, list):
            return [r for r in payload if isinstance(r, dict)]
        return rows

    async def item_type_id(self, token: str) -> int | str | None:
        for row in await self.entity_types(token):
            if "item" in str(row.get("name", "")).lower():
                return row.get("id")
        return None

    async def location_type_id(self, token: str) -> int | str | None:
        for row in await self.entity_types(token):
            if "location" in str(row.get("name", "")).lower():
                return row.get("id")
        return None

    async def list_entities(self, token: str, page: int = 1, page_size: int = 200) -> tuple[list[dict[str, Any]], int]:
        payload = await self._request(
            "GET", "/api/v1/entities",
            token=token,
            params={"page": page, "pageSize": page_size},
        )
        rows = _unwrap_list(payload)
        _, total_pages = _page_meta(payload)
        return [normalize_entity(row) for row in rows], total_pages

    async def fetch_all_entities(self, token: str, max_pages: int = 30) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        page = 1
        while page <= max_pages:
            batch, total_pages = await self.list_entities(token, page=page)
            rows.extend(batch)
            if not batch or page >= total_pages:
                break
            page += 1
        return rows

    async def get_entity(self, token: str, entity_id: str) -> dict[str, Any]:
        payload = await self._request("GET", f"/api/v1/entities/{entity_id}", token=token)
        return normalize_entity(payload if isinstance(payload, dict) else {})

    async def create_entity(self, token: str, payload: dict[str, Any]) -> dict[str, Any]:
        result = await self._request("POST", "/api/v1/entities", token=token, json=payload)
        return normalize_entity(result if isinstance(result, dict) else {})

    async def patch_entity(self, token: str, entity_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        result = await self._request("PATCH", f"/api/v1/entities/{entity_id}", token=token, json=payload)
        return normalize_entity(result if isinstance(result, dict) else {})

    async def upload_attachment(self, token: str, entity_id: str, filename: str,
                                content: bytes, content_type: str) -> dict[str, Any]:
        # HomeBox 的 Go handler 读的是 "file"，个别版本读 "attachment"，失败时换一个再试
        for field_name in ("file", "attachment"):
            files = {field_name: (filename, content, content_type or "application/octet-stream")}
            try:
                result = await self._request(
                    "POST", f"/api/v1/entities/{entity_id}/attachments", token=token, files=files
                )
                return result if isinstance(result, dict) else {}
            except HomeBoxError as exc:
                if exc.status_code in (400, 422) and field_name == "file":
                    continue
                raise
        return {}

    async def download_attachment(self, token: str, entity_id: str, attachment_id: str):
        return await self._request(
            "GET", f"/api/v1/entities/{entity_id}/attachments/{attachment_id}",
            token=token, raw=True,
        )
