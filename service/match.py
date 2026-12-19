"""Shared literal matching and sentence ranges; offsets are Unicode code points."""
from __future__ import annotations

import re
from bisect import bisect_left, bisect_right
from functools import lru_cache
import unicodedata


def occurrences(text: str, query: str) -> list[tuple[int, int]]:
    ranges = []
    position = text.find(query) if query else -1
    while position != -1:
        ranges.append((position, position + len(query)))
        position = text.find(query, position + 1)
    return ranges


_NON_BMP = re.compile("[\U00010000-\U0010ffff]")
_LITERAL_TRANSLATION: dict[int, str | None] | None = None


def _literal_translation() -> dict[int, str | None]:
    """空白与标点删除、其余字符小写化。BMP 部分一次建表后由 str.translate 在 C 层处理。"""
    global _LITERAL_TRANSLATION
    if _LITERAL_TRANSLATION is None:
        table: dict[int, str | None] = {}
        for code in range(0x10000):
            point = chr(code)
            if not point.isalnum() and (point.isspace() or unicodedata.category(point).startswith("P")):
                table[code] = None
            else:
                folded = point.lower()
                if folded != point:
                    table[code] = folded
        _LITERAL_TRANSLATION = table
    return _LITERAL_TRANSLATION


def normalize_literal_value(text: str) -> str:
    table = _literal_translation()
    if _NON_BMP.search(text):
        extra: dict[int, str | None] = {}
        for point in set(_NON_BMP.findall(text)):
            if not point.isalnum() and (point.isspace() or unicodedata.category(point).startswith("P")):
                extra[ord(point)] = None
            else:
                folded = point.lower()
                if folded != point:
                    extra[ord(point)] = folded
        if extra:
            return text.translate({**table, **extra})
    return text.translate(table)


def normalize_literal(text: str) -> tuple[str, list[int], list[int]]:
    value, starts, ends = [], [], []
    for offset, point in enumerate(text):
        # 汉字/字母/数字一定不是空白或标点，先走这一步省掉逐字查 Unicode 类别。
        if not point.isalnum() and (point.isspace() or unicodedata.category(point).startswith("P")):
            continue
        folded = point.lower()
        value.append(folded)
        if len(folded) == 1:
            starts.append(offset)
            ends.append(offset + 1)
        else:
            starts.extend([offset] * len(folded))
            ends.extend([offset + 1] * len(folded))
    return "".join(value), starts, ends


def _han(point: str) -> bool:
    return "CJK UNIFIED IDEOGRAPH" in unicodedata.name(point, "") or "CJK COMPATIBILITY IDEOGRAPH" in unicodedata.name(point, "") or point == "\u3007"


def _latin_or_number(point: str) -> bool:
    return bool(point) and (unicodedata.category(point).startswith("N") or "LATIN" in unicodedata.name(point, ""))


@lru_cache(maxsize=64)
def _literal_query_info(query: str) -> tuple[tuple[tuple[str, bool], ...], tuple[str, ...]]:
    needle = normalize_literal(query)[0]
    terms = {needle} if needle else set()
    run = ""
    for point in needle + " ":
        if _han(point):
            run += point
        else:
            terms.update(run[i:i + 2] for i in range(len(run) - 1))
            run = ""
    for word in re.findall(r"[^\W_]+", query.lower()):
        if not any(_han(point) for point in word):
            terms.add(word)
    han_anchors = tuple({point for point in needle if _han(point)})
    return tuple((term, all(_latin_or_number(point) for point in term)) for term in terms if term), han_anchors


def literal_match_ranges(text: str, query: str) -> list[dict]:
    exact = occurrences(text, query)
    terms, han_anchors = _literal_query_info(query)
    if len(query) == 1 and _han(query):
        # 单汉字查询不需要标点/大小写归一化，命中就是原文出现的位置。
        return [{"start": start, "end": end, "level": "exact"} for start, end in exact]
    if han_anchors and not any(point in text for point in han_anchors):
        # 归一化只会删除字符或小写字母，不会凭空产生汉字；没有任何汉字锚点时不会命中。
        return []
    candidate_terms: list[tuple[str, bool]] = []
    value = ""
    if terms and text:
        value = normalize_literal_value(text)
        candidate_terms = [(term, whole_word) for term, whole_word in terms if term in value]
    partial = []
    if candidate_terms:
        # 只有确实存在词项命中时才需要逐个字符的偏移映射。
        _, starts, ends = normalize_literal(text)
        for term, whole_word in candidate_terms:
            for first, last in occurrences(value, term):
                start, end = starts[first], ends[last - 1]
                if whole_word and (_latin_or_number(text[start - 1] if start else "") or _latin_or_number(text[end:end + 1])):
                    continue
                if not any(exact_start < end and exact_end > start for exact_start, exact_end in exact):
                    partial.append((start, end))
    merged = []
    for start, end in sorted(partial, key=lambda item: (item[0], -item[1])):
        if merged and start < merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], end))
        else:
            merged.append((start, end))
    matches = [{"start": start, "end": end, "level": level}
               for level, ranges in (("exact", exact), ("partial", merged)) for start, end in ranges]
    return sorted(matches, key=lambda item: (item["start"], item["end"], item["level"]))


# 句末引号归入本句；小数点不算句末标点。
SENTENCE_END = re.compile(r"[。！？!?]+[”’」』）】\"']*|\.[”’」』）】\"']*(?=\s|$)|\r?\n[ \t]*\r?\n")


def sentence_boundaries(text: str) -> list[int]:
    return sorted({0, len(text), *(match.end() for match in SENTENCE_END.finditer(text))})


def sentence_excerpt(text: str, start: int, end: int, boundaries: list[int] | None = None) -> dict:
    boundaries = boundaries if boundaries is not None else sentence_boundaries(text)
    first = boundaries[max(0, bisect_right(boundaries, start) - 1)]
    last = boundaries[min(len(boundaries) - 1, bisect_left(boundaries, end))]
    while first < start and text[first].isspace():
        first += 1
    while last > end and text[last - 1].isspace():
        last -= 1
    return {"sentenceStart": first, "sentenceEnd": last, "sentenceText": text[first:last]}


def match_text(text: str, query: str, boundaries: list[int] | None = None) -> list[dict]:
    """Return every literal location, bounded model context and complete sentences."""
    raw = literal_match_ranges(text, query)
    if not raw:
        return []
    boundaries = boundaries if boundaries is not None else sentence_boundaries(text)
    matches = []
    for match in raw:
        start, end = max(0, match["start"] - 160), min(len(text), match["end"] + 240)
        matches.append({
            "level": match["level"], "matchStart": match["start"], "matchEnd": match["end"],
            "start": start, "end": end, "text": text[start:end], "matchedBy": ["literal"],
            "score": (match["end"] - match["start"]) / max(1, len(query)),
        } | sentence_excerpt(text, match["start"], match["end"], boundaries))
    return matches
