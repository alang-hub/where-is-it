"""运行配置：全部来自环境变量，缺省值保证本地能直接跑起来。"""
from __future__ import annotations

import os
import secrets
from dataclasses import dataclass, field


def _env(name: str, default: str = "") -> str:
    return os.getenv(name, default).strip()


def _env_int(name: str, default: int) -> int:
    raw = _env(name)
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return value if value > 0 else default


@dataclass(frozen=True)
class Settings:
    homebox_url: str = field(default_factory=lambda: _env("HOMEBOX_URL", "http://127.0.0.1:7745"))
    db_path: str = field(default_factory=lambda: _env("BRIDGE_DB", "./data/bridge.db"))
    secret: str = field(default_factory=lambda: _env("BRIDGE_SECRET"))
    session_ttl_hours: int = field(default_factory=lambda: _env_int("SESSION_TTL_HOURS", 720))
    reminder_window_days: int = field(default_factory=lambda: _env_int("REMINDER_WINDOW_DAYS", 30))
    media_ttl_seconds: int = field(default_factory=lambda: _env_int("MEDIA_TTL_SECONDS", 3600))
    http_timeout_seconds: int = field(default_factory=lambda: _env_int("HTTP_TIMEOUT_SECONDS", 20))
    log_level: str = field(default_factory=lambda: _env("LOG_LEVEL", "info"))


settings = Settings()

# 没配密钥时给一个进程内随机值，保证能跑但重启后会话失效。
# 生产部署必须显式配置，compose 里已经强制要求。
EFFECTIVE_SECRET = settings.secret or secrets.token_hex(32)
