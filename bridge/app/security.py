"""会话令牌与图片签名链接。

会话令牌只存哈希，库被拿走也拿不到可用 token；
图片链接用 HMAC 签名，iOS 的 AsyncImage 可以不带 Authorization 头直接加载。
"""
from __future__ import annotations

import hashlib
import hmac
import secrets
import time

from .config import EFFECTIVE_SECRET


def new_session_token() -> str:
    return secrets.token_urlsafe(32)


def token_fingerprint(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _media_payload(entity_id: str, attachment_id: str, expires_at: int) -> str:
    return f"{entity_id}:{attachment_id}:{expires_at}"


def sign_media(entity_id: str, attachment_id: str, ttl_seconds: int) -> tuple[int, str]:
    expires_at = int(time.time()) + ttl_seconds
    signature = hmac.new(
        EFFECTIVE_SECRET.encode("utf-8"),
        _media_payload(entity_id, attachment_id, expires_at).encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return expires_at, signature


def verify_media(entity_id: str, attachment_id: str, expires_at: int, signature: str) -> bool:
    if expires_at < int(time.time()):
        return False
    expected = hmac.new(
        EFFECTIVE_SECRET.encode("utf-8"),
        _media_payload(entity_id, attachment_id, expires_at).encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(expected, signature)
