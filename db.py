"""SQLite persistence layer for the reader plugin."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .llm import DEFAULT_PROMPTS

DEFAULT_JA_CRITERIA = (
    "我大概 N3 水平，基础日常高频词与简单寒暄词不标。"
    "重点标注 N2 及以上词汇、动词活用、惯用语、拟声拟态词以及所有外来语。"
)

DEFAULT_EN_CRITERIA = (
    "我大概六级水平，常规基础词汇不标。"
    "重点标注学术/书面高频词、地道短语动词、固定搭配以及易产生歧义的熟词僻义。"
)

DEFAULT_KO_CRITERIA = (
    "我大概 TOPIK 2级水平，基础高频词不标。"
    "重点标注中高级词汇、谓词活用、惯用语、所有汉字词（给出对应汉字）及外来语（给出原词）。"
)


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class Database:
    """Thread-safe SQLite wrapper storing articles, vocab, known words, and settings."""

    def __init__(self, db_path: Path):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._init_schema()

    @contextmanager
    def _connect(self):
        conn = sqlite3.connect(self.db_path, timeout=15, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA foreign_keys=ON")
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self._lock, self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS settings (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS articles (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    title TEXT NOT NULL,
                    lang TEXT NOT NULL DEFAULT 'ja',
                    criteria TEXT NOT NULL DEFAULT '',
                    raw_text TEXT NOT NULL,
                    paragraphs_json TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'parsing',
                    total_paras INTEGER NOT NULL DEFAULT 0,
                    done_paras INTEGER NOT NULL DEFAULT 0,
                    auto_title INTEGER NOT NULL DEFAULT 0,
                    prompt_tokens INTEGER NOT NULL DEFAULT 0,
                    cached_tokens INTEGER NOT NULL DEFAULT 0,
                    completion_tokens INTEGER NOT NULL DEFAULT 0,
                    cost_rmb REAL NOT NULL DEFAULT 0.0,
                    logs_json TEXT NOT NULL DEFAULT '[]',
                    error TEXT,
                    book_id TEXT NOT NULL DEFAULT '',
                    book_title TEXT NOT NULL DEFAULT '',
                    chapter_idx INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS vocab (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    lang TEXT NOT NULL,
                    word TEXT NOT NULL,
                    base_form TEXT NOT NULL DEFAULT '',
                    reading TEXT NOT NULL DEFAULT '',
                    pitch TEXT NOT NULL DEFAULT '',
                    pos TEXT NOT NULL DEFAULT '',
                    meaning TEXT NOT NULL DEFAULT '',
                    origin TEXT NOT NULL DEFAULT '',
                    context_sentence TEXT NOT NULL DEFAULT '',
                    article_id INTEGER,
                    created_at TEXT NOT NULL,
                    UNIQUE(lang, word)
                );

                CREATE TABLE IF NOT EXISTS known_words (
                    lang TEXT NOT NULL,
                    word TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    PRIMARY KEY (lang, word)
                );
                """
            )
            cols = {
                row["name"]
                for row in conn.execute("PRAGMA table_info(articles)").fetchall()
            }
            migrations = {
                "logs_json": "ALTER TABLE articles ADD COLUMN logs_json TEXT NOT NULL DEFAULT '[]'",
                "auto_title": "ALTER TABLE articles ADD COLUMN auto_title INTEGER NOT NULL DEFAULT 0",
                "prompt_tokens": "ALTER TABLE articles ADD COLUMN prompt_tokens INTEGER NOT NULL DEFAULT 0",
                "cached_tokens": "ALTER TABLE articles ADD COLUMN cached_tokens INTEGER NOT NULL DEFAULT 0",
                "completion_tokens": "ALTER TABLE articles ADD COLUMN completion_tokens INTEGER NOT NULL DEFAULT 0",
                "cost_rmb": "ALTER TABLE articles ADD COLUMN cost_rmb REAL NOT NULL DEFAULT 0.0",
                "book_id": "ALTER TABLE articles ADD COLUMN book_id TEXT NOT NULL DEFAULT ''",
                "book_title": "ALTER TABLE articles ADD COLUMN book_title TEXT NOT NULL DEFAULT ''",
                "chapter_idx": "ALTER TABLE articles ADD COLUMN chapter_idx INTEGER NOT NULL DEFAULT 0",
            }
            for col, ddl in migrations.items():
                if col not in cols:
                    conn.execute(ddl)
            defaults = {
                "api_base": os.environ.get(
                    "READER_API_BASE",
                    "https://dashscope.aliyuncs.com/compatible-mode/v1",
                ),
                "api_key": os.environ.get("READER_API_KEY", ""),
                "model": os.environ.get("READER_MODEL", "qwen3.7-flash"),
                "ja_criteria": DEFAULT_JA_CRITERIA,
                "en_criteria": DEFAULT_EN_CRITERIA,
                "ko_criteria": DEFAULT_KO_CRITERIA,
                "prompt_ja": DEFAULT_PROMPTS["ja"],
                "prompt_en": DEFAULT_PROMPTS["en"],
                "prompt_ko": DEFAULT_PROMPTS["ko"],
                "prompt_lookup": DEFAULT_PROMPTS["lookup"],
                "prompt_grammar": DEFAULT_PROMPTS["grammar"],
                "session_secret": secrets.token_hex(32),
                "access_code_hash": "",
                "total_prompt_tokens": "0",
                "total_cached_tokens": "0",
                "total_completion_tokens": "0",
                "total_cost_rmb": "0.0",
            }
            for k, v in defaults.items():
                conn.execute(
                    "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)",
                    (k, v),
                )
            env_code = os.environ.get("READER_ACCESS_CODE", "").strip()
            if env_code:
                self._set_access_code_conn(conn, env_code)

    # ---------- Auth & Settings ----------

    @staticmethod
    def _hash_code(code: str, salt: str) -> str:
        dk = hashlib.pbkdf2_hmac("sha256", code.encode("utf-8"), salt.encode("utf-8"), 100_000)
        return f"{salt}${dk.hex()}"

    def _set_access_code_conn(self, conn: sqlite3.Connection, code: str) -> None:
        salt = secrets.token_hex(16)
        hashed = self._hash_code(code, salt)
        conn.execute(
            """
            INSERT INTO settings (key, value) VALUES ('access_code_hash', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
            """,
            (hashed,),
        )

    def has_access_code(self) -> bool:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT value FROM settings WHERE key = 'access_code_hash'"
            ).fetchone()
        return bool(row and row["value"])

    def set_access_code(self, code: str, username: str = "admin") -> None:
        with self._lock, self._connect() as conn:
            self._set_access_code_conn(conn, code)
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('admin_username', ?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                ((username or "admin").strip() or "admin",),
            )

    def get_admin_username(self) -> str:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT value FROM settings WHERE key = 'admin_username'"
            ).fetchone()
        return row["value"] if row and row["value"] else "admin"

    def verify_access_code(self, code: str, username: str | None = None) -> bool:
        if username is not None and username.strip():
            if username.strip() != self.get_admin_username():
                return False
        with self._connect() as conn:
            row = conn.execute(
                "SELECT value FROM settings WHERE key = 'access_code_hash'"
            ).fetchone()
        if not row or "$" not in row["value"]:
            return False
        salt, _ = row["value"].split("$", 1)
        expected = self._hash_code(code, salt)
        return hmac.compare_digest(expected, row["value"])

    def get_session_secret(self) -> str:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT value FROM settings WHERE key = 'session_secret'"
            ).fetchone()
        return row["value"] if row else "fallback-secret"

    def get_settings(self, *, mask_key: bool = False) -> dict[str, Any]:
        with self._connect() as conn:
            rows = conn.execute("SELECT key, value FROM settings").fetchall()
        internal_keys = {
            "session_secret",
            "access_code_hash",
            "total_prompt_tokens",
            "total_cached_tokens",
            "total_completion_tokens",
            "total_cost_rmb",
        }
        data: dict[str, Any] = {
            row["key"]: row["value"] for row in rows if row["key"] not in internal_keys
        }
        if mask_key:
            raw_key = str(data.get("api_key", ""))
            data["has_api_key"] = bool(raw_key)
            if len(raw_key) > 8:
                data["api_key"] = raw_key[:4] + "..." + raw_key[-4:]
            elif raw_key:
                data["api_key"] = "****"
        return data

    def update_settings(self, patch: dict[str, Any]) -> None:
        allowed = {
            "api_base",
            "api_key",
            "model",
            "ja_criteria",
            "en_criteria",
            "ko_criteria",
            "prompt_ja",
            "prompt_en",
            "prompt_ko",
            "prompt_lookup",
            "prompt_grammar",
        }
        with self._lock, self._connect() as conn:
            for k, v in patch.items():
                if k not in allowed or v is None:
                    continue
                val = str(v).strip()
                if k == "api_key" and ("..." in val or val == "****"):
                    continue
                conn.execute(
                    """
                    INSERT INTO settings (key, value) VALUES (?, ?)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value
                    """,
                    (k, val),
                )

    # ---------- Articles ----------

    def create_article(
        self,
        *,
        title: str,
        lang: str,
        criteria: str,
        raw_text: str,
        paragraphs: list[dict[str, Any]],
        initial_status: str = "draft",
        auto_title: bool = False,
        book_id: str = "",
        book_title: str = "",
        chapter_idx: int = 0,
    ) -> int:
        now = _utc_now()
        with self._lock, self._connect() as conn:
            cur = conn.execute(
                """
                INSERT INTO articles
                (title, lang, criteria, raw_text, paragraphs_json, status, total_paras, done_paras, auto_title, book_id, book_title, chapter_idx, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
                """,
                (
                    title,
                    lang,
                    criteria,
                    raw_text,
                    json.dumps(paragraphs, ensure_ascii=False),
                    initial_status,
                    len(paragraphs),
                    1 if auto_title else 0,
                    book_id,
                    book_title,
                    int(chapter_idx or 0),
                    now,
                    now,
                ),
            )
            return int(cur.lastrowid)

    def add_article_usage(self, article_id: int, usage: dict[str, Any]) -> None:
        p_tok = int(usage.get("prompt_tokens") or 0)
        c_tok = int(usage.get("cached_tokens") or 0)
        o_tok = int(usage.get("completion_tokens") or 0)
        cost = float(usage.get("cost_rmb") or 0.0)
        if p_tok == 0 and o_tok == 0:
            return
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                UPDATE articles
                SET prompt_tokens = prompt_tokens + ?,
                    cached_tokens = cached_tokens + ?,
                    completion_tokens = completion_tokens + ?,
                    cost_rmb = cost_rmb + ?,
                    updated_at = ?
                WHERE id = ?
                """,
                (p_tok, c_tok, o_tok, cost, _utc_now(), article_id),
            )
            for k, delta in (
                ("total_prompt_tokens", p_tok),
                ("total_cached_tokens", c_tok),
                ("total_completion_tokens", o_tok),
            ):
                conn.execute(
                    """
                    INSERT INTO settings (key, value) VALUES (?, ?)
                    ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + ? AS TEXT)
                    """,
                    (k, str(delta), delta),
                )
            conn.execute(
                """
                INSERT INTO settings (key, value) VALUES ('total_cost_rmb', ?)
                ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS REAL) + ? AS TEXT)
                """,
                (str(cost), cost),
            )

    def get_total_usage(self) -> dict[str, Any]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT key, value FROM settings
                WHERE key IN ('total_prompt_tokens', 'total_cached_tokens', 'total_completion_tokens', 'total_cost_rmb')
                """
            ).fetchall()
        m = {r["key"]: r["value"] for r in rows}
        return {
            "prompt_tokens": int(float(m.get("total_prompt_tokens") or 0)),
            "cached_tokens": int(float(m.get("total_cached_tokens") or 0)),
            "completion_tokens": int(float(m.get("total_completion_tokens") or 0)),
            "cost_rmb": float(m.get("total_cost_rmb") or 0.0),
        }

    def reset_all_paragraphs(
        self,
        article_id: int,
        criteria: str | None = None,
        resplit_paragraphs: list[list[dict[str, Any]]] | None = None,
    ) -> list[tuple[int, list[str]]]:
        to_parse: list[tuple[int, list[str]]] = []
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT paragraphs_json, criteria FROM articles WHERE id = ?", (article_id,)
            ).fetchone()
            if not row:
                return []
            if resplit_paragraphs is not None:
                paragraphs = resplit_paragraphs
            else:
                paragraphs = json.loads(row["paragraphs_json"])
            new_criteria = criteria if criteria is not None else row["criteria"]
            for idx, para in enumerate(paragraphs):
                para["status"] = "pending"
                para.pop("error", None)
                sentences = [s["orig"] for s in para.get("sentences", [])]
                to_parse.append((idx, sentences))
            conn.execute(
                """
                UPDATE articles
                SET paragraphs_json = ?, criteria = ?, total_paras = ?, done_paras = 0, status = ?, error = NULL, updated_at = ?
                WHERE id = ?
                """,
                (
                    json.dumps(paragraphs, ensure_ascii=False),
                    new_criteria,
                    len(paragraphs),
                    "parsing" if to_parse else "ready",
                    _utc_now(),
                    article_id,
                ),
            )
        return to_parse

    def cancel_article_parse(self, article_id: int) -> str | None:
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT paragraphs_json, done_paras FROM articles WHERE id = ?",
                (article_id,),
            ).fetchone()
            if not row:
                return None
            paragraphs = json.loads(row["paragraphs_json"])
            done_count = sum(1 for p in paragraphs if p.get("status") == "done")
            new_status = "partial" if done_count > 0 else "draft"
            conn.execute(
                "UPDATE articles SET status = ?, done_paras = ?, updated_at = ? WHERE id = ?",
                (new_status, done_count, _utc_now(), article_id),
            )
            return new_status

    def update_article_title(self, article_id: int, title: str) -> None:
        clean = title.strip()
        if not clean:
            return
        with self._lock, self._connect() as conn:
            conn.execute(
                "UPDATE articles SET title = ?, auto_title = 0, updated_at = ? WHERE id = ?",
                (clean, _utc_now(), article_id),
            )

    def reset_single_paragraph(
        self, article_id: int, para_idx: int, criteria: str | None = None
    ) -> list[str] | None:
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT paragraphs_json, criteria FROM articles WHERE id = ?", (article_id,)
            ).fetchone()
            if not row:
                return None
            paragraphs = json.loads(row["paragraphs_json"])
            if not (0 <= para_idx < len(paragraphs)):
                return None
            paragraphs[para_idx]["status"] = "pending"
            paragraphs[para_idx].pop("error", None)
            sentences = [s["orig"] for s in paragraphs[para_idx].get("sentences", [])]
            new_criteria = criteria if criteria is not None else row["criteria"]
            done_count = sum(1 for p in paragraphs if p.get("status") == "done")
            conn.execute(
                """
                UPDATE articles
                SET paragraphs_json = ?, criteria = ?, done_paras = ?, status = 'parsing', error = NULL, updated_at = ?
                WHERE id = ?
                """,
                (
                    json.dumps(paragraphs, ensure_ascii=False),
                    new_criteria,
                    done_count,
                    _utc_now(),
                    article_id,
                ),
            )
            return sentences

    def start_article_parse(
        self, article_id: int, criteria: str | None = None
    ) -> list[tuple[int, list[str]]]:
        """Mark pending/error paragraphs for parsing and return them."""
        to_parse: list[tuple[int, list[str]]] = []
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT paragraphs_json, criteria FROM articles WHERE id = ?", (article_id,)
            ).fetchone()
            if not row:
                return []
            paragraphs = json.loads(row["paragraphs_json"])
            new_criteria = criteria if criteria is not None else row["criteria"]
            for idx, para in enumerate(paragraphs):
                if para.get("status") != "done":
                    para["status"] = "pending"
                    para.pop("error", None)
                    sentences = [s["orig"] for s in para.get("sentences", [])]
                    to_parse.append((idx, sentences))
            conn.execute(
                """
                UPDATE articles
                SET paragraphs_json = ?, criteria = ?, status = ?, error = NULL, updated_at = ?
                WHERE id = ?
                """,
                (
                    json.dumps(paragraphs, ensure_ascii=False),
                    new_criteria,
                    "parsing" if to_parse else "ready",
                    _utc_now(),
                    article_id,
                ),
            )
        return to_parse

    def list_articles(self) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT id, title, lang, status, total_paras, done_paras,
                       prompt_tokens, cached_tokens, completion_tokens, cost_rmb,
                       error, book_id, book_title, chapter_idx, created_at, updated_at
                FROM articles
                ORDER BY updated_at DESC, id DESC
                """
            ).fetchall()
        return [dict(r) for r in rows]

    def touch_article(self, article_id: int) -> str | None:
        now = _utc_now()
        with self._lock, self._connect() as conn:
            cur = conn.execute(
                "UPDATE articles SET updated_at = ? WHERE id = ?",
                (now, article_id),
            )
        return now if cur.rowcount > 0 else None

    def get_article(self, article_id: int) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM articles WHERE id = ?", (article_id,)
            ).fetchone()
        if not row:
            return None
        d = dict(row)
        d["paragraphs"] = json.loads(d.pop("paragraphs_json"))
        d["logs"] = json.loads(d.pop("logs_json", "[]") or "[]")
        return d

    def append_article_log(self, article_id: int, message: str) -> None:
        ts = datetime.now().strftime("%H:%M:%S")
        entry = f"[{ts}] {message}"
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT logs_json FROM articles WHERE id = ?", (article_id,)
            ).fetchone()
            if not row:
                return
            logs = json.loads(row["logs_json"] or "[]")
            logs.append(entry)
            if len(logs) > 80:
                logs = logs[-80:]
            conn.execute(
                "UPDATE articles SET logs_json = ?, updated_at = ? WHERE id = ?",
                (json.dumps(logs, ensure_ascii=False), _utc_now(), article_id),
            )

    def delete_article(self, article_id: int) -> bool:
        with self._lock, self._connect() as conn:
            cur = conn.execute("DELETE FROM articles WHERE id = ?", (article_id,))
            return cur.rowcount > 0

    def delete_book(self, book_id: str) -> int:
        clean = (book_id or "").strip()
        if not clean:
            return 0
        with self._lock, self._connect() as conn:
            cur = conn.execute("DELETE FROM articles WHERE book_id = ?", (clean,))
            return int(cur.rowcount or 0)

    def update_paragraph(
        self, article_id: int, para_idx: int, para_data: dict[str, Any]
    ) -> None:
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT paragraphs_json FROM articles WHERE id = ?", (article_id,)
            ).fetchone()
            if not row:
                return
            paragraphs = json.loads(row["paragraphs_json"])
            if 0 <= para_idx < len(paragraphs):
                old_para = paragraphs[para_idx]
                old_sents = {
                    s.get("orig"): s.get("grammar")
                    for s in old_para.get("sentences", [])
                    if s.get("grammar")
                }
                for s in para_data.get("sentences", []):
                    if not s.get("grammar") and s.get("orig") in old_sents:
                        s["grammar"] = old_sents[s["orig"]]
                if old_para.get("pdf_loc") and not para_data.get("pdf_loc"):
                    para_data["pdf_loc"] = old_para["pdf_loc"]
                paragraphs[para_idx] = para_data
            done_count = sum(1 for p in paragraphs if p.get("status") == "done")
            has_error = any(p.get("status") == "error" for p in paragraphs)
            all_finished = all(
                p.get("status") in ("done", "error") for p in paragraphs
            )
            if all_finished:
                status = "partial" if has_error else "ready"
            else:
                status = "parsing"
            conn.execute(
                """
                UPDATE articles
                SET paragraphs_json = ?, done_paras = ?, status = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    json.dumps(paragraphs, ensure_ascii=False),
                    done_count,
                    status,
                    _utc_now(),
                    article_id,
                ),
            )

    def update_sentence_batch(
        self,
        article_id: int,
        para_idx: int,
        start_idx: int,
        parsed_batch: list[dict[str, Any]],
    ) -> bool:
        """Write a completed sentence batch immediately; mark paragraph done when all batches finish."""
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT paragraphs_json FROM articles WHERE id = ?", (article_id,)
            ).fetchone()
            if not row:
                return False
            paragraphs = json.loads(row["paragraphs_json"])
            if not (0 <= para_idx < len(paragraphs)):
                return False
            para = paragraphs[para_idx]
            sents = para.get("sentences", [])
            for offset, new_sent in enumerate(parsed_batch):
                idx = start_idx + offset
                if 0 <= idx < len(sents):
                    old_grammar = sents[idx].get("grammar")
                    item = dict(new_sent)
                    item["done"] = True
                    if old_grammar and not item.get("grammar"):
                        item["grammar"] = old_grammar
                    sents[idx] = item
            para_done = all(s.get("done") for s in sents)
            if para_done:
                para["status"] = "done"
            done_count = sum(1 for p in paragraphs if p.get("status") == "done")
            has_error = any(p.get("status") == "error" for p in paragraphs)
            all_finished = all(p.get("status") in ("done", "error") for p in paragraphs)
            status = (
                ("partial" if has_error else "ready") if all_finished else "parsing"
            )
            conn.execute(
                """
                UPDATE articles
                SET paragraphs_json = ?, done_paras = ?, status = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    json.dumps(paragraphs, ensure_ascii=False),
                    done_count,
                    status,
                    _utc_now(),
                    article_id,
                ),
            )
            return para_done

    def update_mapped_sentences(
        self,
        article_id: int,
        updates: list[tuple[int, int, dict[str, Any]]],
    ) -> None:
        """Apply parsed sentences mapped to arbitrary (para_idx, sent_idx) coordinates."""
        if not updates:
            return
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT paragraphs_json FROM articles WHERE id = ?", (article_id,)
            ).fetchone()
            if not row:
                return
            paragraphs = json.loads(row["paragraphs_json"])
            touched_paras: set[int] = set()
            for para_idx, sent_idx, new_sent in updates:
                if not (0 <= para_idx < len(paragraphs)):
                    continue
                sents = paragraphs[para_idx].get("sentences", [])
                if not (0 <= sent_idx < len(sents)):
                    continue
                old_grammar = sents[sent_idx].get("grammar")
                item = dict(new_sent)
                item["done"] = True
                if old_grammar and not item.get("grammar"):
                    item["grammar"] = old_grammar
                sents[sent_idx] = item
                touched_paras.add(para_idx)
            for p_idx in touched_paras:
                para = paragraphs[p_idx]
                if all(s.get("done") for s in para.get("sentences", [])):
                    para["status"] = "done"
                    para.pop("error", None)
            done_count = sum(1 for p in paragraphs if p.get("status") == "done")
            has_error = any(p.get("status") == "error" for p in paragraphs)
            all_finished = all(p.get("status") in ("done", "error") for p in paragraphs)
            status = (
                ("partial" if has_error else "ready") if all_finished else "parsing"
            )
            conn.execute(
                """
                UPDATE articles
                SET paragraphs_json = ?, done_paras = ?, status = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    json.dumps(paragraphs, ensure_ascii=False),
                    done_count,
                    status,
                    _utc_now(),
                    article_id,
                ),
            )

    def mark_paragraphs_error(
        self, article_id: int, para_indices: list[int], error: str
    ) -> None:
        if not para_indices:
            return
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT paragraphs_json FROM articles WHERE id = ?", (article_id,)
            ).fetchone()
            if not row:
                return
            paragraphs = json.loads(row["paragraphs_json"])
            for p_idx in para_indices:
                if 0 <= p_idx < len(paragraphs) and paragraphs[p_idx].get("status") != "done":
                    paragraphs[p_idx]["status"] = "error"
                    paragraphs[p_idx]["error"] = error
            done_count = sum(1 for p in paragraphs if p.get("status") == "done")
            has_error = any(p.get("status") == "error" for p in paragraphs)
            all_finished = all(p.get("status") in ("done", "error") for p in paragraphs)
            status = (
                ("partial" if has_error else "ready") if all_finished else "parsing"
            )
            conn.execute(
                """
                UPDATE articles
                SET paragraphs_json = ?, done_paras = ?, status = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    json.dumps(paragraphs, ensure_ascii=False),
                    done_count,
                    status,
                    _utc_now(),
                    article_id,
                ),
            )

    def set_article_error(self, article_id: int, error: str) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                "UPDATE articles SET status = 'error', error = ?, updated_at = ? WHERE id = ?",
                (error, _utc_now(), article_id),
            )

    def reset_failed_paragraphs(self, article_id: int) -> list[tuple[int, list[str]]]:
        """Reset error/pending paragraphs back to pending and return them for retry."""
        to_retry: list[tuple[int, list[str]]] = []
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT paragraphs_json FROM articles WHERE id = ?", (article_id,)
            ).fetchone()
            if not row:
                return []
            paragraphs = json.loads(row["paragraphs_json"])
            for idx, para in enumerate(paragraphs):
                if para.get("status") != "done":
                    para["status"] = "pending"
                    para.pop("error", None)
                    sentences = [s["orig"] for s in para.get("sentences", [])]
                    to_retry.append((idx, sentences))
            if to_retry:
                conn.execute(
                    """
                    UPDATE articles
                    SET paragraphs_json = ?, status = 'parsing', error = NULL, updated_at = ?
                    WHERE id = ?
                    """,
                    (json.dumps(paragraphs, ensure_ascii=False), _utc_now(), article_id),
                )
        return to_retry

    def update_token(
        self,
        article_id: int,
        para_idx: int,
        sent_idx: int,
        token_idx: int,
        token_obj: dict[str, Any],
    ) -> dict[str, Any] | None:
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT paragraphs_json FROM articles WHERE id = ?", (article_id,)
            ).fetchone()
            if not row:
                return None
            paragraphs = json.loads(row["paragraphs_json"])
            try:
                sent = paragraphs[para_idx]["sentences"][sent_idx]
                old_tok = sent["tk"][token_idx]
            except (IndexError, KeyError, TypeError):
                return None

            base_t = old_tok if isinstance(old_tok, str) else old_tok.get("t", "")
            merged = {"t": base_t}
            if isinstance(old_tok, dict):
                if old_tok.get("r"):
                    merged["r"] = old_tok["r"]
                if old_tok.get("subs"):
                    merged["subs"] = old_tok["subs"]
            for k in ("r", "b", "pos", "p", "m", "o"):
                if token_obj.get(k):
                    merged[k] = token_obj[k]
            if merged.get("b") == merged["t"]:
                merged.pop("b", None)

            sent["tk"][token_idx] = merged
            conn.execute(
                "UPDATE articles SET paragraphs_json = ?, updated_at = ? WHERE id = ?",
                (json.dumps(paragraphs, ensure_ascii=False), _utc_now(), article_id),
            )
            return merged

    def insert_selection_token(
        self,
        article_id: int,
        para_idx: int,
        sent_idx: int,
        selected: str,
        tok_obj: dict[str, Any],
    ) -> dict[str, Any] | None:
        """Persist a user-selected span lookup without destroying annotated parent phrases."""
        def _is_annotated(tok: Any) -> bool:
            return isinstance(tok, dict) and any(
                tok.get(k) for k in ("m", "r", "pos", "o")
            )

        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT paragraphs_json FROM articles WHERE id = ?", (article_id,)
            ).fetchone()
            if not row:
                return None
            paragraphs = json.loads(row["paragraphs_json"])
            try:
                sent = paragraphs[para_idx]["sentences"][sent_idx]
                orig = sent["orig"]
                old_tk = sent["tk"]
            except (IndexError, KeyError, TypeError):
                return None

            pos = orig.find(selected)
            if pos == -1:
                return {"mode": "none", "tk": old_tk}
            sel_end = pos + len(selected)

            # Locate overlapping tokens
            overlapping: list[tuple[int, int, int, Any]] = []
            cursor = 0
            for idx, tok in enumerate(old_tk):
                t_str = tok if isinstance(tok, str) else tok.get("t", "")
                t_start = cursor
                t_end = cursor + len(t_str)
                cursor = t_end
                if not (t_end <= pos or t_start >= sel_end):
                    overlapping.append((idx, t_start, t_end, tok))

            if not overlapping:
                return {"mode": "none", "tk": old_tk}

            # Case 1: Exact match on a single token -> update in place
            if len(overlapping) == 1:
                idx, t_start, t_end, tok = overlapping[0]
                if t_start == pos and t_end == sel_end:
                    updated = dict(tok_obj)
                    if isinstance(tok, dict) and tok.get("subs"):
                        updated["subs"] = tok["subs"]
                    old_tk[idx] = updated
                    conn.execute(
                        "UPDATE articles SET paragraphs_json = ?, updated_at = ? WHERE id = ?",
                        (json.dumps(paragraphs, ensure_ascii=False), _utc_now(), article_id),
                    )
                    return {"mode": "replace", "token_idx": idx, "tk": old_tk}

                # Case 2a: Strictly inside a single annotated token -> attach to tok["subs"]
                if _is_annotated(tok):
                    subs = list(tok.get("subs") or [])
                    subs = [s for s in subs if s.get("t") != selected]
                    subs.append(dict(tok_obj))
                    tok["subs"] = subs
                    conn.execute(
                        "UPDATE articles SET paragraphs_json = ?, updated_at = ? WHERE id = ?",
                        (json.dumps(paragraphs, ensure_ascii=False), _utc_now(), article_id),
                    )
                    return {
                        "mode": "sub",
                        "token_idx": idx,
                        "parent_t": tok.get("t", ""),
                        "tk": old_tk,
                    }

            # Case 2b: Spans multiple tokens where at least one is annotated -> save in sent["lookups"]
            if any(_is_annotated(tok) for _, _, _, tok in overlapping):
                lookups = list(sent.get("lookups") or [])
                lookups = [
                    lk
                    for lk in lookups
                    if not (lk.get("start") == pos and lk.get("end") == sel_end)
                    and lk.get("t") != selected
                ]
                entry = dict(tok_obj)
                entry["start"] = pos
                entry["end"] = sel_end
                lookups.append(entry)
                sent["lookups"] = lookups
                conn.execute(
                    "UPDATE articles SET paragraphs_json = ?, updated_at = ? WHERE id = ?",
                    (json.dumps(paragraphs, ensure_ascii=False), _utc_now(), article_id),
                )
                return {"mode": "span", "tk": old_tk}

            # Case 3: Only unannotated tokens / plain strings -> merge into a single clickable token
            new_tk: list[Any] = []
            cursor = 0
            inserted = False
            replaced_idx = None
            for tok in old_tk:
                t_str = tok if isinstance(tok, str) else tok.get("t", "")
                t_start = cursor
                t_end = cursor + len(t_str)
                cursor = t_end

                if t_end <= pos or t_start >= sel_end:
                    new_tk.append(tok)
                    continue
                if t_start < pos:
                    new_tk.append(t_str[: pos - t_start])
                if not inserted:
                    replaced_idx = len(new_tk)
                    new_tk.append(tok_obj)
                    inserted = True
                if t_end > sel_end:
                    new_tk.append(t_str[sel_end - t_start :])

            if "".join(x if isinstance(x, str) else x["t"] for x in new_tk) == orig:
                sent["tk"] = new_tk
                conn.execute(
                    "UPDATE articles SET paragraphs_json = ?, updated_at = ? WHERE id = ?",
                    (json.dumps(paragraphs, ensure_ascii=False), _utc_now(), article_id),
                )
            return {"mode": "replace", "token_idx": replaced_idx, "tk": sent["tk"]}

    def update_sentence_grammar(
        self,
        article_id: int,
        para_idx: int,
        sent_idx: int,
        grammar: list[dict[str, Any]],
    ) -> None:
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT paragraphs_json FROM articles WHERE id = ?", (article_id,)
            ).fetchone()
            if not row:
                return
            paragraphs = json.loads(row["paragraphs_json"])
            try:
                paragraphs[para_idx]["sentences"][sent_idx]["grammar"] = grammar
            except (IndexError, KeyError, TypeError):
                return
            conn.execute(
                "UPDATE articles SET paragraphs_json = ?, updated_at = ? WHERE id = ?",
                (json.dumps(paragraphs, ensure_ascii=False), _utc_now(), article_id),
            )

    # ---------- Vocabulary ----------

    def list_vocab(self, lang: str | None = None) -> list[dict[str, Any]]:
        with self._connect() as conn:
            if lang:
                rows = conn.execute(
                    "SELECT * FROM vocab WHERE lang = ? ORDER BY id DESC", (lang,)
                ).fetchall()
            else:
                rows = conn.execute("SELECT * FROM vocab ORDER BY id DESC").fetchall()
        return [dict(r) for r in rows]

    def add_vocab(self, item: dict[str, Any]) -> int:
        with self._lock, self._connect() as conn:
            cur = conn.execute(
                """
                INSERT INTO vocab
                (lang, word, base_form, reading, pitch, pos, meaning, origin, context_sentence, article_id, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(lang, word) DO UPDATE SET
                    base_form = excluded.base_form,
                    reading = excluded.reading,
                    pitch = excluded.pitch,
                    pos = excluded.pos,
                    meaning = excluded.meaning,
                    origin = excluded.origin,
                    context_sentence = excluded.context_sentence,
                    article_id = excluded.article_id
                """,
                (
                    item.get("lang", "ja"),
                    item["word"],
                    item.get("base_form", ""),
                    item.get("reading", ""),
                    item.get("pitch", ""),
                    item.get("pos", ""),
                    item.get("meaning", ""),
                    item.get("origin", ""),
                    item.get("context_sentence", ""),
                    item.get("article_id"),
                    _utc_now(),
                ),
            )
            return int(cur.lastrowid)

    def delete_vocab(self, vocab_id: int) -> bool:
        with self._lock, self._connect() as conn:
            cur = conn.execute("DELETE FROM vocab WHERE id = ?", (vocab_id,))
            return cur.rowcount > 0

    # ---------- Known Words ----------

    def get_known_words(self, lang: str) -> list[str]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT word FROM known_words WHERE lang = ?", (lang,)
            ).fetchall()
        return [r["word"] for r in rows]

    def add_known_word(self, lang: str, word: str) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                "INSERT OR IGNORE INTO known_words (lang, word, created_at) VALUES (?, ?, ?)",
                (lang, word, _utc_now()),
            )

    def remove_known_word(self, lang: str, word: str) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                "DELETE FROM known_words WHERE lang = ? AND word = ?",
                (lang, word),
            )
