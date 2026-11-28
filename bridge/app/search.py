"""三级中文检索：精确 → 别名 → 分词覆盖。

纯函数实现，不依赖 FastAPI 和数据库，方便单测直接跑。
设计目标是「宁可少给结果，也不给错位置」：
分数不够就不返回，由界面提示换个叫法。
"""
from __future__ import annotations

import json
import os
import re
import unicodedata
from typing import Any, Iterable

# 虚词：参与检索只会把几乎所有记录都命中，必须先剔掉
STOPWORDS = {
    "的", "了", "在", "是", "我", "你", "他", "她", "它", "们",
    "吗", "呢", "吧", "啊", "呀", "哪", "哪儿", "什么", "怎么",
    "有", "没有", "和", "与", "及", "请", "帮", "帮我", "找", "找找",
    "一下", "一个", "这个", "那个", "放在", "在哪", "哪里", "哪儿",
}

_PUNCT_RE = re.compile(r"[\s\u3000、，,。.；;：:！!？?·|/\\\-—_()（）\[\]【】《》<>\"'`~]+")
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")

# 这些字在句子里几乎只作虚词用，先剔掉再切词。
# 故意不含「和 / 与 / 找 / 有」，避免把「和平鸽」这类词拆坏。
_FUNCTION_CHARS = set("的了在是呢吧啊呀哪我你他她它们请帮吗")

# 内置同义词组：命中任意一个，整组都参与匹配
DEFAULT_SYNONYM_GROUPS: list[list[str]] = [
    ["充电器", "充电头", "电源适配器", "adapter", "充电插头"],
    ["充电线", "数据线", "usb线", "typec线", "lightning线"],
    ["耳机", "耳麦", "蓝牙耳机", "headphone", "earphone"],
    ["护照", "passeport", "passport"],
    ["身份证", "身份证件", "id卡"],
    ["户口本", "户口簿"],
    ["药", "药品", "药片", "胶囊", "感冒药"],
    ["电池", "电池组", "干电池", "充电电池"],
    ["螺丝刀", "起子", "改锥", "螺丝批"],
    ["扳手", "扳子", "活动扳手"],
    ["卷尺", "皮尺", "米尺"],
    ["电钻", "手电钻", "冲击钻"],
    ["硬盘", "移动硬盘", "固态硬盘", "ssd", "hdd"],
    ["u盘", "闪存盘", "优盘"],
    ["路由器", "wifi", "无线-ap", "ap"],
    ["发票", "票据", "收据"],
    ["保修卡", "保修单", "质保卡"],
]


def load_synonyms(path: str | None = None) -> list[list[str]]:
    """优先读环境变量指向的 JSON，读不到就用内置组。"""
    candidate = path or os.getenv("SYNONYMS_FILE", "")
    if candidate and os.path.exists(candidate):
        try:
            with open(candidate, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            if isinstance(data, list):
                return [[str(w).strip() for w in group] for group in data if isinstance(group, list)]
        except (OSError, ValueError):
            pass
    return DEFAULT_SYNONYM_GROUPS


def normalize(text: str) -> str:
    if not text:
        return ""
    text = unicodedata.normalize("NFKC", str(text)).casefold()
    text = _PUNCT_RE.sub(" ", text)
    return re.sub(r"\s+", " ", text).strip()


def _is_cjk(ch: str) -> bool:
    return bool(_CJK_RE.match(ch))


def tokenize(query: str) -> list[str]:
    """中文按二元切分，英文按词；单字保留但权重靠覆盖比例自然降低。"""
    normalized = normalize(query)
    if not normalized:
        return []
    tokens: list[str] = []
    for chunk in normalized.split(" "):
        if not chunk:
            continue
        if _is_cjk(chunk[0]):
            stripped = "".join(ch for ch in chunk if ch not in _FUNCTION_CHARS)
            if not stripped:
                continue
            if len(stripped) == 1:
                if stripped not in STOPWORDS:
                    tokens.append(stripped)
                continue
            for i in range(len(stripped) - 1):
                bigram = stripped[i:i + 2]
                if bigram not in STOPWORDS:
                    tokens.append(bigram)
            # 整词也留一份：长度 2 时与 bigram 重复，去重即可
            if stripped not in STOPWORDS:
                tokens.append(stripped)
        else:
            if chunk not in STOPWORDS:
                tokens.append(chunk)
    # 去重且保序
    seen: set[str] = set()
    result: list[str] = []
    for t in tokens:
        if t not in seen:
            seen.add(t)
            result.append(t)
    return result


def expand_groups(groups: list[list[str]]) -> dict[str, set[str]]:
    index: dict[str, set[str]] = {}
    for group in groups:
        members = {normalize(w) for w in group if normalize(w)}
        for member in members:
            index.setdefault(member, set()).update(members - {member})
    return index


def _expanded_terms(term: str, index: dict[str, set[str]]) -> set[str]:
    return index.get(term, set())


def score_item(query: str, item: dict[str, Any], synonym_index: dict[str, set[str]] | None = None) -> float:
    """单条物品打分。0 表示不该展示。"""
    index = synonym_index or {}
    nq = normalize(query)
    if not nq:
        return 0.0

    name = normalize(item.get("name", ""))
    aliases = normalize(" ".join(str(a) for a in (item.get("aliases") or [])))
    note = normalize(item.get("description") or "")
    tags = normalize(" ".join(str(t) for t in (item.get("tags") or [])))
    path = normalize(item.get("location_path") or "")

    score = 0.0

    # 一级：名称精确 / 前缀 / 包含
    if name and name == nq:
        score += 120
    elif name and name.startswith(nq):
        score += 90
    elif name and nq in name:
        score += 70

    # 二级：别名与同义词
    for term in _expanded_terms(nq, index):
        if term and term in name:
            score += 55
            break
    for term in _expanded_terms(nq, index):
        if term and term in aliases:
            score += 70
            break

    # 三级：分词覆盖（按比例，避免「在」这类虚词刷分）
    tokens = tokenize(nq)
    if tokens:
        haystack = " ".join(part for part in (name, aliases, note, tags, path) if part)
        matched = 0
        for token in tokens:
            if token in haystack:
                matched += 1
                continue
            if any(term in haystack for term in _expanded_terms(token, index)):
                matched += 1
        coverage = matched / len(tokens)
        score += coverage * 45

        # 备注/标签/位置各自命中时再加一点，区分「同一类东西」和「确实在这个房间」
        if note and any(t in note for t in tokens):
            score += 14
        if tags and any(t in tags for t in tokens):
            score += 11
        if path and nq in path:
            score += 12

    return round(score, 2)


def search_items(
    items: Iterable[dict[str, Any]],
    query: str,
    *,
    limit: int = 30,
    synonyms: list[list[str]] | None = None,
    min_score: float = 10.0,
) -> list[dict[str, Any]]:
    """返回带 `_score` 的结果，按分数、再按更新时间倒序。"""
    index = expand_groups(synonyms if synonyms is not None else load_synonyms())
    scored: list[tuple[float, str, dict[str, Any]]] = []
    for item in items:
        score = score_item(query, item, index)
        if score < min_score:
            continue
        updated = str(item.get("updated_at") or "")
        scored.append((score, updated, {**item, "_score": score}))
    # 分数高的在前；同分时最近更新过的在前
    scored.sort(key=lambda row: (row[0], row[1]), reverse=True)
    return [row[2] for row in scored[:limit]]
