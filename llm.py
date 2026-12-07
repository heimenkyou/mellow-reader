"""LLM client, language-specific prompts, pricing, sentence splitting, and token verification."""

from __future__ import annotations

import json
import re
import urllib.error
import urllib.request
from typing import Any

PROMPT_PARSE_JA = """你是日语阅读解析引擎。根据学习者自定义的标注要求，解析句子列表并输出严格匹配的 JSON 对象。

输出格式：
{
  "title": "简短贴切的中文或原文文章标题（仅当输入包含 need_title: true 时填写）",
  "s": [
    {
      "tr": "整句中文译文",
      "tk": [
        "单个简单词、助词或标点直接用字符串",
        {
          "t": "词元原文",
          "r": "平假名读音（含汉字时必填）",
          "b": "词典原型（仅当发生活用或变形时填写）",
          "pos": "词性（仅生词填写）",
          "p": "声调核，如 ⓪ ① ③（仅生词填写）",
          "m": "结合当前语境的中文释义（仅生词填写）",
          "o": "外来语原词（仅片假名外来语填写）"
        }
      ]
    }
  ]
}

规则：
1. `s` 数组与输入 `sentences` 一一对应，顺序一致。
2. 每句 `tk` 中所有字符串与对象的 `t` 顺次拼接，必须与对应的输入原句完全一致。
3. `tk` 按最小独立词元切分：每个实词、助词、助动词各自独立成项，复合词、惯用语、固定搭配及动词活用整体保留为单个词元，禁止把多个无关词合并成一个长字符串。
4. 严格依据输入中的 `criteria` 筛选生词：生词给出完整释义字段（`m`、`pos`、`p` 等）；其余含汉字词元仅保留 `t` 与 `r`；片假名外来语填写 `o`（原词）；纯假名简单词与助词直接输出单个词元字符串。
5. 仅输出合法 JSON。"""

PROMPT_PARSE_EN = """你是英语阅读解析引擎。根据学习者自定义的标注要求，解析句子列表并输出严格匹配的 JSON 对象。

输出格式：
{
  "title": "简短贴切的文章标题（仅当输入包含 need_title: true 时填写）",
  "s": [
    {
      "tr": "整句中文译文",
      "tk": [
        "无需标注的普通单词、空格与标点直接合并为字符串",
        {
          "t": "词元原文",
          "r": "IPA 音标（仅生词填写）",
          "b": "词典原型（仅当发生词形变化时填写）",
          "pos": "词性（仅生词填写）",
          "m": "结合当前语境的中文释义（仅生词填写）"
        }
      ]
    }
  ]
}

规则：
1. `s` 数组与输入 `sentences` 一一对应，顺序一致。
2. 每句 `tk` 中所有字符串与对象的 `t` 顺次拼接，必须与对应的输入原句（含所有空格与标点）完全一致。
3. 按语义与英语学习习惯切分 `tk`：短语动词、固定搭配与习语（如 `give up`、`in terms of`）整体保留为单个词元。
4. 严格依据输入中的 `criteria` 筛选生词：生词输出对象并给出完整字段；其余连续的普通文本、空格与标点直接合并为字符串。
5. 仅输出合法 JSON。"""

PROMPT_PARSE_KO = """你是韩语阅读解析引擎。根据学习者自定义的标注要求，解析句子列表并输出严格匹配的 JSON 对象。

输出格式：
{
  "title": "简短贴切的文章标题（仅当输入包含 need_title: true 时填写）",
  "s": [
    {
      "tr": "整句中文译文",
      "tk": [
        "无需标注的纯固有词、空格或标点直接用字符串",
        {
          "t": "词元原文",
          "r": "对应的汉字词汉字形式（如 엽서 填 葉書，非汉字词省略）",
          "b": "词典原型（仅当发生活用或变形时填写）",
          "pos": "词性（仅生词填写）",
          "m": "结合当前语境的中文释义（仅生词填写）",
          "o": "外来语原词（仅外来语填写，如 커피 填 coffee）"
        }
      ]
    }
  ]
}

规则：
1. `s` 数组与输入 `sentences` 一一对应，顺序一致。
2. 每句 `tk` 中所有字符串与对象的 `t` 顺次拼接，必须与对应的输入原句（含所有空格与标点）完全一致。
3. `tk` 按韩语词素/空格词元切分，惯用语与固定搭配可保留为单个词元。
4. 汉字词尽量提供对应的 `r`（汉字形式）；外来语提供 `o`（原词）；依据 `criteria` 对生词给出完整释义字段（`m`、`pos`、`b`）。
5. 仅输出合法 JSON。"""

FORMAT_SPEC_JA = """输出格式（不可更改）：
{
  "title": "简短贴切的文章标题（仅当输入包含 need_title: true 时填写）",
  "s": [
    {
      "tr": "整句简体中文译文（必须翻译为简体中文）",
      "notes": [
        {
          "w": "原句中出现的连续原文片段（如 使われていた / リューマチ / 効用）",
          "b": "词典原型（仅当 w 发生活用或变形时填写）",
          "pos": "词性",
          "p": "声调核（如 ⓪ ① ③）",
          "m": "结合当前语境的简体中文释义",
          "o": "外来语原词（仅片假名外来语填写，如 Rheumatism）"
        }
      ]
    }
  ]
}"""

DEFAULT_PROMPT_JA = """你是日语阅读标注引擎。根据学习者自定义的标注要求，为句子列表提供译文与重点词标注，输出严格匹配的 JSON 对象。

{{FORMAT}}

规则：
1. `s` 数组与输入 `sentences` 一一对应，顺序一致。
2. 每条 `w` 必须是对应原句中实际存在的连续子串。
3. 严格依据输入中的 `criteria` 筛选 `notes`；所有片假名外来语（含复合词中的外来语成分，如 `ジャスミン茶` 中的 `ジャスミン`）均须标注并给出 `o`（原词）。
4. 仅输出合法 JSON。"""

FORMAT_SPEC_EN = """输出格式（不可更改）：
{
  "title": "简短贴切的文章标题（仅当输入包含 need_title: true 时填写）",
  "s": [
    {
      "tr": "整句简体中文译文（必须翻译为简体中文）",
      "notes": [
        {
          "w": "原句中出现的连续原文片段（单词、短语动词或固定搭配，如 turn it down）",
          "r": "IPA 音标（常规单词可省略由本地词典补全，仅多音词/专有名词/短语填写）",
          "b": "词典原型（仅当发生词形变化时填写）",
          "pos": "词性",
          "m": "结合当前语境的简体中文释义"
        }
      ]
    }
  ]
}"""

DEFAULT_PROMPT_EN = """你是英语阅读标注引擎。根据学习者自定义的标注要求，为句子列表提供译文与重点词标注，输出严格匹配的 JSON 对象。

{{FORMAT}}

规则：
1. `s` 数组与输入 `sentences` 一一对应，顺序一致。
2. 每条 `w` 必须是对应原句中实际存在的连续子串。
3. 严格依据输入中的 `criteria` 筛选 `notes`。
4. 仅输出合法 JSON。"""

FORMAT_SPEC_KO = """输出格式（不可更改）：
{
  "title": "简短贴切的文章标题（仅当输入包含 need_title: true 时填写）",
  "s": [
    {
      "tr": "整句简体中文译文（必须翻译为简体中文，禁止输出韩语原文）",
      "notes": [
        {
          "w": "原句中出现的连续原文片段（单词或单个词组，避免把两个不同汉字词合并成一条）",
          "r": "仅当 w 是纯正韩语汉字词时，填写按韩语音读逐字对应的原生汉字（如 엽서→葉書、친구→親舊、피부→皮膚、체내→體內）；固有词（如 몸、속、아침、바람）及外来语省略此字段；勿将 -하다/-한 词尾强行凑成汉字（如 냉한 不可填 冷寒）",
          "b": "词典原型（仅当发生活用或变形时填写）",
          "pos": "词性",
          "m": "结合当前语境的简体中文释义",
          "o": "外来语原词（仅外来语填写，如 커피 填 coffee）"
        }
      ]
    }
  ]
}"""

DEFAULT_PROMPT_KO = """你是韩语阅读标注引擎。根据学习者自定义的标注要求，为句子列表提供译文与重点词标注，输出严格匹配的 JSON 对象。

{{FORMAT}}

规则：
1. `s` 数组与输入 `sentences` 一一对应，顺序一致。
2. `tr` 必须是简体中文翻译，严禁保留韩语原文。
3. 每条 `w` 必须是对应原句中实际存在的连续子串。
4. 严格依据输入中的 `criteria` 筛选 `notes`；只对真正的汉字词填写原生汉字 `r`，外来语给出原词 `o`。
5. 仅输出合法 JSON。"""

FORMAT_SPEC_LOOKUP = """输出格式（不可更改）：
{
  "b": "词典原型（与原词相同时省略）",
  "r": "读音或对应汉字（日语填平假名，英语填 IPA 音标，韩语仅纯正汉字词填对应原生汉字）",
  "pos": "词性（用中文填写）",
  "p": "日语声调核，如 ⓪ ① ③（无则省略）",
  "m": "结合当前语境的简体中文释义",
  "o": "外来语原词（非外来语省略）"
}"""

DEFAULT_PROMPT_LOOKUP = """你是外语词典解析引擎。结合原句语境解析目标词元或划选片段，输出严格匹配的 JSON 对象。

{{FORMAT}}

所有释义与说明必须使用简体中文。仅输出合法 JSON。"""

FORMAT_SPEC_GRAMMAR = """输出格式（不可更改）：
{
  "grammar": [
    {
      "span": "原句中对应的精确文本片段",
      "pattern": "句型或语法点",
      "level": "难度等级（如 N4 / B2 / TOPIK 3）",
      "meaning": "简明简体中文含义",
      "note": "全程使用简体中文说明接续与用法（仅引用原句片段时保留原文，禁止用日语或英语作解释）"
    }
  ]
}"""

DEFAULT_PROMPT_GRAMMAR = """你是外语语法分析引擎。提取并解释所给句子中的核心语法、句型与固定搭配，输出严格匹配的 JSON 对象。

{{FORMAT}}

规则：
1. `span` 必须是输入 `sentence` 中实际存在的连续子串，用于在原句中精准高亮定位。
2. `meaning` 与 `note` 必须全程使用简体中文编写。
3. 仅输出合法 JSON。"""

FORMAT_SPECS = {
    "ja": FORMAT_SPEC_JA,
    "en": FORMAT_SPEC_EN,
    "ko": FORMAT_SPEC_KO,
    "lookup": FORMAT_SPEC_LOOKUP,
    "grammar": FORMAT_SPEC_GRAMMAR,
}

DEFAULT_PROMPTS = {
    "ja": DEFAULT_PROMPT_JA,
    "en": DEFAULT_PROMPT_EN,
    "ko": DEFAULT_PROMPT_KO,
    "lookup": DEFAULT_PROMPT_LOOKUP,
    "grammar": DEFAULT_PROMPT_GRAMMAR,
}


def render_prompt(kind: str, custom_template: str | None = None) -> str:
    """Inject the locked JSON format spec into a user-editable prompt template."""
    tpl = (custom_template or "").strip() or DEFAULT_PROMPTS[kind]
    spec = FORMAT_SPECS[kind]
    if "{{FORMAT}}" in tpl:
        return tpl.replace("{{FORMAT}}", spec)
    return f"{tpl}\n\n{spec}"

PARSE_PROMPTS = {
    "ja": PROMPT_PARSE_JA,
    "en": PROMPT_PARSE_EN,
    "ko": PROMPT_PARSE_KO,
}

_CJK_SENT_RE = re.compile(r"[^。！？\n]+[。！？]+[」』）】\"']*|\S[^。！？\n]*")
_EN_ABBR_RE = re.compile(
    r"\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|Ave|Rd|Blvd|No|Vol|Fig|vs|etc|e\.g|i\.e|a\.m|p\.m|U\.S|U\.K|"
    r"Jan|Feb|Mar|Apr|Aug|Sept|Sep|Oct|Nov|Dec|Mon|Tue|Tues|Wed|Thu|Thurs|Fri|Sat|Sun|"
    r"Corp|Inc|Ltd|Co|Gov|Sen|Rep|Gen|Col|Lt|Sgt|Capt|approx|est|pp?)\.",
    re.IGNORECASE,
)
_EN_SENT_SPLIT_RE = re.compile(r"(?<=[.!?])(?:[\"'”’)\]]*)(?=\s+(?:[A-Z0-9\uac00-\ud7af“\"'(]|$))")
_EN_PLAIN_RE = re.compile(r"[A-Za-z0-9'’-]+|[^A-Za-z0-9'’-]+")
_SPACE_SPLIT_RE = re.compile(r"\S+|\s+")
_HAS_KANJI_RE = re.compile(r"[\u4e00-\u9faf\u3400-\u4dbf々]")

_SUDACHI_TOKENIZER = None


def _get_sudachi():
    global _SUDACHI_TOKENIZER
    if _SUDACHI_TOKENIZER is None:
        from sudachipy import Dictionary

        _SUDACHI_TOKENIZER = Dictionary().tokenizer()
    return _SUDACHI_TOKENIZER


def _kata_to_hira(text: str) -> str:
    return "".join(
        chr(ord(c) - 0x60) if "\u30a1" <= c <= "\u30f6" else c for c in text
    )


PROMPT_ANNOTATE_JA = """你是日语阅读标注引擎。根据学习者自定义的标注要求，为句子列表提供译文与重点词标注，输出严格匹配的 JSON 对象。

输出格式：
{
  "title": "简短贴切的文章标题（仅当输入包含 need_title: true 时填写）",
  "s": [
    {
      "tr": "整句简体中文译文（必须翻译为简体中文）",
      "notes": [
        {
          "w": "原句中出现的连续原文片段（如 使われていた / リューマチ / 効用）",
          "b": "词典原型（仅当 w 发生活用或变形时填写）",
          "pos": "词性",
          "p": "声调核（如 ⓪ ① ③）",
          "m": "结合当前语境的中文释义",
          "o": "外来语原词（仅片假名外来语填写，如 Rheumatism）"
        }
      ]
    }
  ]
}

规则：
1. `s` 数组与输入 `sentences` 一一对应，顺序一致。
2. 每条 `w` 必须是对应原句中实际存在的连续子串。
3. 严格依据输入中的 `criteria` 筛选 `notes`；所有片假名外来语（含复合词中的外来语成分，如 `ジャスミン茶` 中的 `ジャスミン`）均须标注并给出 `o`（原词）。
4. 仅输出合法 JSON。"""

PROMPT_ANNOTATE_EN = """你是英语阅读标注引擎。根据学习者自定义的标注要求，为句子列表提供译文与重点词标注，输出严格匹配的 JSON 对象。

输出格式：
{
  "title": "简短贴切的文章标题（仅当输入包含 need_title: true 时填写）",
  "s": [
    {
      "tr": "整句简体中文译文（必须翻译为简体中文）",
      "notes": [
        {
          "w": "原句中出现的连续原文片段（单词、短语动词或固定搭配，如 turn it down）",
          "r": "IPA 音标",
          "b": "词典原型（仅当发生词形变化时填写）",
          "pos": "词性",
          "m": "结合当前语境的中文释义"
        }
      ]
    }
  ]
}

规则：
1. `s` 数组与输入 `sentences` 一一对应，顺序一致。
2. 每条 `w` 必须是对应原句中实际存在的连续子串。
3. 严格依据输入中的 `criteria` 筛选 `notes`。
4. 仅输出合法 JSON。"""

PROMPT_ANNOTATE_KO = """你是韩语阅读标注引擎。根据学习者自定义的标注要求，为句子列表提供译文与重点词标注，输出严格匹配的 JSON 对象。

输出格式：
{
  "title": "简短贴切的文章标题（仅当输入包含 need_title: true 时填写）",
  "s": [
    {
      "tr": "整句简体中文译文（必须翻译为简体中文，禁止输出韩语原文）",
      "notes": [
        {
          "w": "原句中出现的连续原文片段（单词或单个词组，避免把两个不同汉字词合并成一条）",
          "r": "仅当 w 是纯正韩语汉字词时，填写按韩语音读逐字对应的原生汉字（如 엽서→葉書、친구→親舊、피부→皮膚、체내→體內）；固有词（如 몸、속、아침、바람）及外来语省略此字段；勿将 -하다/-한 词尾强行凑成汉字（如 냉한 不可填 冷寒）",
          "b": "词典原型（仅当发生活用或变形时填写）",
          "pos": "词性",
          "m": "结合当前语境的简体中文释义",
          "o": "外来语原词（仅外来语填写，如 커피 填 coffee）"
        }
      ]
    }
  ]
}

规则：
1. `s` 数组与输入 `sentences` 一一对应，顺序一致。
2. `tr` 必须是简体中文翻译，严禁保留韩语原文。
3. 每条 `w` 必须是对应原句中实际存在的连续子串。
4. 严格依据输入中的 `criteria` 筛选 `notes`；只对真正的汉字词填写原生汉字 `r`，外来语给出原词 `o`。
5. 仅输出合法 JSON。"""


class LLMError(RuntimeError):
    """Raised when an LLM request fails or returns invalid data."""


def detect_language(text: str) -> str:
    """Detect language (ja / ko / en) from character distribution."""
    if re.search(r"[\u3040-\u30ff]", text):
        return "ja"
    if re.search(r"[\uac00-\ud7af]", text):
        return "ko"
    if re.search(r"[\u4e00-\u9faf]", text):
        return "ja"
    return "en"


def calculate_cost_rmb(
    prompt_tokens: int,
    cached_tokens: int,
    completion_tokens: int,
    model: str = "qwen3.7-flash",
) -> float:
    """Calculate RMB cost using qwen3.7-flash / qwen3.8-flash pricing (per 1M tokens)."""
    uncached = max(0, prompt_tokens - cached_tokens)
    if "3.8" in (model or ""):
        in_rate, cache_rate, out_rate = 0.80, 0.16, 2.70
    elif prompt_tokens <= 128_000:
        in_rate, cache_rate, out_rate = 0.15, 0.03, 1.50
    elif prompt_tokens <= 256_000:
        in_rate, cache_rate, out_rate = 0.60, 0.12, 6.00
    else:
        in_rate, cache_rate, out_rate = 1.20, 0.24, 12.00
    return (
        uncached * in_rate + cached_tokens * cache_rate + completion_tokens * out_rate
    ) / 1_000_000.0


def _split_en_sentences(para: str) -> list[str]:
    """Split English paragraph into sentences without breaking decimals or abbreviations."""
    protected: list[tuple[int, int]] = [m.span() for m in _EN_ABBR_RE.finditer(para)]
    # Protect decimal numbers like 4.15
    for m in re.finditer(r"\d+\.\d+", para):
        protected.append(m.span())

    def _is_protected(pos: int) -> bool:
        return any(start <= pos < end for start, end in protected)

    parts: list[str] = []
    last = 0
    for m in _EN_SENT_SPLIT_RE.finditer(para):
        dot_pos = m.start() - 1
        if _is_protected(dot_pos):
            continue
        end = m.end()
        # Include trailing whitespace into the sentence so "".join(parts) == para
        ws = re.match(r"\s+", para[end:])
        if ws:
            end += ws.end()
        parts.append(para[last:end])
        last = end
    if last < len(para):
        parts.append(para[last:])
    return [p for p in parts if p]


def split_paragraphs_and_sentences(text: str, lang: str) -> list[list[str]]:
    """Split raw article text into paragraphs, each containing a list of sentences."""
    raw_paras = [p.strip() for p in re.split(r"\r?\n\s*\r?\n|\r?\n", text) if p.strip()]
    result: list[list[str]] = []
    for para in raw_paras:
        if lang == "ja":
            sents = [m.group(0) for m in _CJK_SENT_RE.finditer(para) if m.group(0)]
        else:
            sents = _split_en_sentences(para)
        if not sents:
            sents = [para]
        result.append(sents)
    return result


def _extract_json(text: str) -> dict[str, Any]:
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    return json.loads(cleaned)


def call_llm_json(
    settings: dict[str, str],
    system_prompt: str,
    user_payload: dict[str, Any],
    *,
    timeout: int = 90,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Call an OpenAI-compatible chat completions endpoint and return (json_data, usage)."""
    api_base = (settings.get("api_base") or "").rstrip("/")
    api_key = settings.get("api_key") or ""
    model = settings.get("model") or "qwen3.7-flash"

    if not api_base:
        raise LLMError("未配置 API Base URL")
    if not api_key:
        raise LLMError("未配置 API Key，请先在设置中填写")

    url = api_base if api_base.endswith("/chat/completions") else f"{api_base}/chat/completions"
    body: dict[str, Any] = {
        "model": model,
        "temperature": 0.2,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": json.dumps(user_payload, ensure_ascii=False)},
        ],
    }
    if "dashscope" in api_base or "qwen3" in model.lower():
        body["enable_thinking"] = False

    def _send(payload_dict: dict[str, Any]) -> dict[str, Any]:
        req = urllib.request.Request(
            url,
            data=json.dumps(payload_dict).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {api_key}",
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))

    try:
        raw = _send(body)
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:400]
        if exc.code == 400 and "enable_thinking" in body:
            body.pop("enable_thinking", None)
            try:
                raw = _send(body)
            except urllib.error.HTTPError as exc2:
                detail2 = exc2.read().decode("utf-8", errors="replace")[:400]
                raise LLMError(f"AI 接口返回 {exc2.code}: {detail2}") from exc2
            except Exception as exc2:
                raise LLMError(f"请求 AI 接口失败: {exc2}") from exc2
        else:
            raise LLMError(f"AI 接口返回 {exc.code}: {detail}") from exc
    except Exception as exc:
        raise LLMError(f"请求 AI 接口失败: {exc}") from exc

    raw_usage = raw.get("usage") or {}
    p_tok = int(raw_usage.get("prompt_tokens") or 0)
    o_tok = int(raw_usage.get("completion_tokens") or 0)
    c_tok = int((raw_usage.get("prompt_tokens_details") or {}).get("cached_tokens") or 0)
    usage = {
        "prompt_tokens": p_tok,
        "cached_tokens": c_tok,
        "completion_tokens": o_tok,
        "cost_rmb": calculate_cost_rmb(p_tok, c_tok, o_tok, model),
    }

    try:
        content = raw["choices"][0]["message"]["content"]
        return _extract_json(content), usage
    except Exception as exc:
        raise LLMError(f"解析 AI 返回 JSON 失败: {exc}") from exc


def _normalize_token(tok: Any, lang: str = "ja") -> str | dict[str, Any]:
    if isinstance(tok, str):
        return tok
    if not isinstance(tok, dict):
        return str(tok)
    t = str(tok.get("t") or "")
    if len(tok) == 1 and "t" in tok:
        return t
    out: dict[str, Any] = {"t": t}
    for key in ("r", "b", "pos", "p", "m", "o"):
        val = tok.get(key)
        if val is not None and val != "":
            sval = str(val)
            if key == "b" and sval == t:
                continue
            if key == "r":
                if sval == t:
                    continue
                if lang == "ja" and not _HAS_KANJI_RE.search(t):
                    continue
            out[key] = sval
    if len(out) == 1:
        return t
    return out


def _split_plain_tokens(
    tokens: list[str | dict[str, Any]], lang: str
) -> list[str | dict[str, Any]]:
    if lang == "en":
        expanded: list[str | dict[str, Any]] = []
        for tok in tokens:
            if isinstance(tok, str):
                expanded.extend(_EN_PLAIN_RE.findall(tok) or [tok])
            else:
                expanded.append(tok)
        return expanded
    if lang == "ko":
        expanded = []
        for tok in tokens:
            if isinstance(tok, str):
                expanded.extend(_SPACE_SPLIT_RE.findall(tok) or [tok])
            else:
                expanded.append(tok)
        return expanded
    return tokens


def _sudachi_tokens_ja(original: str) -> list[dict[str, Any]]:
    """Tokenize Japanese sentence via SudachiPy Mode C with exact char offsets and readings."""
    from sudachipy import SplitMode

    tok = _get_sudachi()
    morphemes = tok.tokenize(original, SplitMode.C)
    items: list[dict[str, Any]] = []
    cursor = 0
    for m in morphemes:
        surf = m.surface()
        end = cursor + len(surf)
        reading = _kata_to_hira(m.reading_form())
        dict_form = m.dictionary_form()
        items.append(
            {
                "t": surf,
                "r": reading if _HAS_KANJI_RE.search(surf) and reading != surf else "",
                "full_r": reading,
                "b": dict_form if dict_form != surf else "",
                "start": cursor,
                "end": end,
            }
        )
        cursor = end
    return items


def _merge_ja_notes(original: str, notes: list[dict[str, Any]]) -> list[str | dict[str, Any]]:
    """Merge AI sparse notes onto SudachiPy Mode C tokens while guaranteeing exact original text."""
    base_items = _sudachi_tokens_ja(original)
    if not notes:
        out: list[str | dict[str, Any]] = []
        for it in base_items:
            if it["r"]:
                tok_obj: dict[str, Any] = {"t": it["t"], "r": it["r"]}
                if it["b"]:
                    tok_obj["b"] = it["b"]
                out.append(tok_obj)
            else:
                out.append(it["t"])
        return out

    # Match each note to a contiguous range of Sudachi tokens
    replacements: list[tuple[int, int, dict[str, Any]]] = []
    used_tok_indices: set[int] = set()

    for note in notes:
        if not isinstance(note, dict):
            continue
        w = str(note.get("w") or "").strip()
        if not w:
            continue
        search_from = 0
        matched = False
        while True:
            pos = original.find(w, search_from)
            if pos == -1:
                break
            w_end = pos + len(w)
            t_start = next((i for i, it in enumerate(base_items) if it["start"] == pos), None)
            t_end = next((i for i, it in enumerate(base_items) if it["end"] == w_end), None)
            if t_start is not None and t_end is not None and t_start <= t_end:
                span_idxs = set(range(t_start, t_end + 1))
                if not (span_idxs & used_tok_indices):
                    used_tok_indices.update(span_idxs)
                    merged_r = "".join(base_items[i]["full_r"] for i in range(t_start, t_end + 1))
                    tok_obj = {"t": w}
                    if _HAS_KANJI_RE.search(w) and merged_r and merged_r != w:
                        tok_obj["r"] = merged_r
                    b_val = str(note.get("b") or base_items[t_start]["b"] or "")
                    if b_val and b_val != w:
                        tok_obj["b"] = b_val
                    for k in ("pos", "p", "m", "o"):
                        if note.get(k):
                            tok_obj[k] = str(note[k])
                    replacements.append((t_start, t_end, tok_obj))
                    matched = True
                    break
            search_from = pos + 1
        if not matched:
            continue

    replacements.sort(key=lambda x: x[0])
    rep_map = {s: (e, obj) for s, e, obj in replacements}
    result: list[str | dict[str, Any]] = []
    i = 0
    while i < len(base_items):
        if i in rep_map:
            end_i, obj = rep_map[i]
            result.append(obj)
            i = end_i + 1
        else:
            it = base_items[i]
            if it["r"]:
                tok_obj = {"t": it["t"], "r": it["r"]}
                if it["b"]:
                    tok_obj["b"] = it["b"]
                result.append(tok_obj)
            else:
                result.append(it["t"])
            i += 1
    return result


def fallback_tokens(original: str, lang: str) -> list[str | dict[str, Any]]:
    """Split sentence cleanly by spaces for space-delimited languages, Sudachi for ja."""
    if lang == "ja":
        try:
            return _merge_ja_notes(original, [])
        except Exception:
            return [original]
    if lang == "en":
        return _EN_PLAIN_RE.findall(original) or [original]
    if lang == "ko":
        return _SPACE_SPLIT_RE.findall(original) or [original]
    return [original]


def verify_tokens(
    original: str, raw_tokens: Any, lang: str = "ja"
) -> tuple[bool, list[str | dict[str, Any]]]:
    """Normalize tokens and verify exact concatenation matches original sentence."""
    if not isinstance(raw_tokens, list):
        return False, fallback_tokens(original, lang)
    norm = [_normalize_token(tok, lang) for tok in raw_tokens]
    joined = "".join(tok if isinstance(tok, str) else tok["t"] for tok in norm)
    if joined == original:
        return True, _split_plain_tokens(norm, lang)
    if joined.strip() == original.strip():
        lead = original[: len(original) - len(original.lstrip())]
        trail = original[len(original.rstrip()) :]
        if lead:
            norm.insert(0, lead)
        if trail:
            norm.append(trail)
        rejoined = "".join(tok if isinstance(tok, str) else tok["t"] for tok in norm)
        if rejoined == original:
            return True, _split_plain_tokens(norm, lang)
    return False, fallback_tokens(original, lang)


def _merge_usage(acc: dict[str, Any], u: dict[str, Any]) -> None:
    acc["prompt_tokens"] += u.get("prompt_tokens", 0)
    acc["cached_tokens"] += u.get("cached_tokens", 0)
    acc["completion_tokens"] += u.get("completion_tokens", 0)
    acc["cost_rmb"] += u.get("cost_rmb", 0.0)


def _lookup_en_ipa(word: str) -> str:
    """Look up deterministic IPA from local CMU dict (0 LLM tokens); returns '' if unknown."""
    clean = (word or "").strip()
    if not clean or not re.fullmatch(r"[A-Za-z][A-Za-z'-]*", clean):
        return ""
    try:
        import warnings
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", SyntaxWarning)
            import eng_to_ipa as ipa
        res = ipa.convert(clean)
        if res and "*" not in res:
            return f"/{res}/"
    except Exception:
        pass
    return ""


def _merge_space_notes(
    original: str, notes: list[dict[str, Any]], lang: str
) -> list[str | dict[str, Any]]:
    """Merge AI sparse notes onto original English/Korean sentence without losing any character."""
    if not notes:
        return fallback_tokens(original, lang)

    spans: list[tuple[int, int, dict[str, Any]]] = []
    for note in notes:
        if not isinstance(note, dict):
            continue
        w = str(note.get("w") or "").strip()
        if not w:
            continue
        search_from = 0
        while True:
            pos = original.find(w, search_from)
            if pos == -1:
                break
            end = pos + len(w)
            if not any(pos < e and end > s for s, e, _ in spans):
                tok_obj: dict[str, Any] = {"t": w}
                for k in ("r", "b", "pos", "p", "m", "o"):
                    val = note.get(k)
                    if val is not None and val != "":
                        sval = str(val).strip()
                        if k == "b" and sval == w:
                            continue
                        if k == "r" and sval == w:
                            continue
                        if sval:
                            tok_obj[k] = sval
                if lang == "en" and not tok_obj.get("r"):
                    local_ipa = _lookup_en_ipa(w)
                    if local_ipa:
                        tok_obj["r"] = local_ipa
                spans.append((pos, end, tok_obj))
                break
            search_from = pos + 1

    spans.sort(key=lambda x: x[0])
    result: list[str | dict[str, Any]] = []
    cursor = 0
    for start, end, tok_obj in spans:
        if start > cursor:
            result.extend(fallback_tokens(original[cursor:start], lang))
        result.append(tok_obj)
        cursor = end
    if cursor < len(original):
        result.extend(fallback_tokens(original[cursor:], lang))
    return result


def parse_sentence_batch(
    settings: dict[str, str],
    lang: str,
    criteria: str,
    batch: list[str],
    *,
    need_title: bool = False,
    logger=None,
) -> tuple[list[dict[str, Any]], str | None, dict[str, Any]]:
    """Parse a small batch of sentences (<=5) using sparse notes architecture across ja/en/ko."""
    sys_prompt = render_prompt(
        lang if lang in ("ja", "en", "ko") else "en",
        settings.get(f"prompt_{lang}"),
    )

    def _build_tokens(orig: str, notes: list[dict[str, Any]]) -> list[str | dict[str, Any]]:
        if lang == "ja":
            try:
                _get_sudachi()
                return _merge_ja_notes(orig, notes)
            except Exception:
                return _merge_space_notes(orig, notes, "ja")
        return _merge_space_notes(orig, notes, lang)

    payload: dict[str, Any] = {"criteria": criteria, "sentences": batch}
    if need_title:
        payload["need_title"] = True
    data, total_usage = call_llm_json(settings, sys_prompt, payload)
    gen_title = str(data["title"]).strip() if need_title and data.get("title") else None
    items = data.get("s")
    if not isinstance(items, list) or len(items) != len(batch):
        if logger:
            logger.warning(
                "%s 批注句数不一致 expected=%s actual=%s，自动降级为逐句",
                lang,
                len(batch),
                len(items) if isinstance(items, list) else type(items).__name__,
            )
        out_fb: list[dict[str, Any]] = []
        for orig in batch:
            try:
                d1, u1 = call_llm_json(
                    settings, sys_prompt, {"criteria": criteria, "sentences": [orig]}, timeout=45
                )
                _merge_usage(total_usage, u1)
                it1 = (d1.get("s") or [{}])[0]
                out_fb.append({
                    "orig": orig,
                    "tr": str((it1 or {}).get("tr") or ""),
                    "tk": _build_tokens(orig, (it1 or {}).get("notes") or []),
                })
            except Exception:
                out_fb.append({"orig": orig, "tr": "", "tk": fallback_tokens(orig, lang)})
        return out_fb, gen_title, total_usage

    out: list[dict[str, Any]] = []
    for orig, item in zip(batch, items):
        tr = str((item or {}).get("tr") or "")
        notes = (item or {}).get("notes") or []
        out.append({"orig": orig, "tr": tr, "tk": _build_tokens(orig, notes)})
    return out, gen_title, total_usage


def parse_paragraph(
    settings: dict[str, str],
    lang: str,
    criteria: str,
    sentences: list[str],
    *,
    need_title: bool = False,
    logger=None,
) -> tuple[list[dict[str, Any]], str | None, dict[str, Any]]:
    """Parse one paragraph in small sentence chunks, returning (sentences, title, usage)."""
    chunk_size = 5
    parsed_sentences: list[dict[str, Any]] = []
    generated_title: str | None = None
    total_usage: dict[str, Any] = {
        "prompt_tokens": 0,
        "cached_tokens": 0,
        "completion_tokens": 0,
        "cost_rmb": 0.0,
    }
    for start in range(0, len(sentences), chunk_size):
        batch = sentences[start : start + chunk_size]
        part, title, u = parse_sentence_batch(
            settings,
            lang,
            criteria,
            batch,
            need_title=(need_title and start == 0),
            logger=logger,
        )
        parsed_sentences.extend(part)
        if title and not generated_title:
            generated_title = title
        _merge_usage(total_usage, u)
    return parsed_sentences, generated_title, total_usage


def lookup_token(
    settings: dict[str, str], lang: str, sentence: str, word: str
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Look up a single word or selected span within its sentence context."""
    res, usage = call_llm_json(
        settings,
        render_prompt("lookup", settings.get("prompt_lookup")),
        {"lang": lang, "sentence": sentence, "word": word},
        timeout=45,
    )
    if lang == "en" and isinstance(res, dict) and not res.get("r"):
        local_ipa = _lookup_en_ipa(word)
        if local_ipa:
            res["r"] = local_ipa
    return res, usage


def explain_grammar(
    settings: dict[str, str], lang: str, sentence: str
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Explain key grammar patterns in a sentence."""
    data, usage = call_llm_json(
        settings,
        render_prompt("grammar", settings.get("prompt_grammar")),
        {"lang": lang, "sentence": sentence},
        timeout=45,
    )
    grammar = data.get("grammar")
    return (grammar if isinstance(grammar, list) else []), usage


def build_offline_prompt(
    settings: dict[str, str],
    lang: str,
    criteria: str,
    sentences: list[str],
    *,
    need_title: bool = False,
) -> str:
    """Build a self-contained copy-paste prompt for web-based LLMs."""
    norm_lang = lang if lang in ("ja", "en", "ko") else "en"
    sys_prompt = render_prompt(norm_lang, settings.get(f"prompt_{norm_lang}"))
    payload: dict[str, Any] = {"criteria": criteria, "sentences": sentences}
    if need_title:
        payload["need_title"] = True
    return f"{sys_prompt}\n\n输入数据：\n{json.dumps(payload, ensure_ascii=False, indent=2)}"


def parse_offline_json(
    lang: str,
    sentences: list[str],
    raw_json_text: str,
    *,
    need_title: bool = False,
) -> tuple[list[dict[str, Any]], str | None]:
    """Parse pasted web-LLM JSON output and merge onto local tokens."""
    try:
        data = _extract_json(raw_json_text)
    except Exception as exc:
        raise LLMError(f"JSON 解析失败：{exc}") from exc
    if not isinstance(data, dict):
        raise LLMError("JSON 顶层必须是对象 {\"s\": [...]}")
    items = data.get("s")
    if not isinstance(items, list) or len(items) != len(sentences):
        actual = len(items) if isinstance(items, list) else 0
        raise LLMError(f"句数不匹配：期望 {len(sentences)} 句，实际收到 {actual} 句")

    norm_lang = lang if lang in ("ja", "en", "ko") else "en"
    gen_title = str(data["title"]).strip() if need_title and data.get("title") else None

    out: list[dict[str, Any]] = []
    for orig, item in zip(sentences, items):
        if not isinstance(item, dict):
            item = {}
        tr = str(item.get("tr") or "").strip()
        notes = item.get("notes") or []
        if not isinstance(notes, list):
            notes = []
        if norm_lang == "ja":
            try:
                _get_sudachi()
                tk = _merge_ja_notes(orig, notes)
            except Exception:
                tk = _merge_space_notes(orig, notes, "ja")
        else:
            tk = _merge_space_notes(orig, notes, norm_lang)
        out.append({"orig": orig, "tr": tr, "tk": tk})
    return out, gen_title
