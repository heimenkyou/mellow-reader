"""Flask WSGI application and REST API for the reader plugin."""

from __future__ import annotations

import asyncio
import csv
import hashlib
import io
import json
import os
import queue
import threading
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import TYPE_CHECKING

from flask import Flask, Response, jsonify, make_response, request, send_from_directory, stream_with_context
from itsdangerous import BadSignature, SignatureExpired, URLSafeTimedSerializer

from .book_import import extract_book_chapters, locate_sentence_in_page, render_book_page_png
from .llm import (
    DEFAULT_PROMPTS,
    LLMError,
    build_offline_prompt,
    detect_language,
    explain_grammar,
    lookup_token,
    parse_offline_json,
)

if TYPE_CHECKING:
    from .plugin import ReaderPlugin

STATIC_DIR = Path(__file__).resolve().parent / "static"


def create_app(plugin: ReaderPlugin) -> Flask:
    app = Flask(__name__, static_folder=str(STATIC_DIR), static_url_path="/static")
    db = plugin.db
    serializer = URLSafeTimedSerializer(db.get_session_secret(), salt="yomu-auth")
    cookie_name = "yomu_session"
    cookie_max_age = 30 * 24 * 3600

    def _is_authenticated() -> bool:
        token = request.cookies.get(cookie_name)
        if not token:
            return False
        try:
            data = serializer.loads(token, max_age=cookie_max_age)
            if data.get("ok") is not True:
                return False
            if data.get("role") == "guest":
                return True
            return db.has_access_code()
        except (BadSignature, SignatureExpired):
            return False

    def _make_auth_response(payload: dict, role: str = "admin") -> Response:
        resp = make_response(jsonify(payload))
        token = serializer.dumps({"ok": True, "role": role})
        is_https = request.scheme == "https" or request.headers.get("X-Forwarded-Proto") == "https"
        resp.set_cookie(
            cookie_name,
            token,
            max_age=cookie_max_age,
            httponly=True,
            samesite="Lax",
            secure=is_https,
        )
        return resp

    @app.before_request
    def _auth_guard():
        path = request.path
        if not path.startswith("/api/"):
            return None
        if path.startswith("/api/auth/"):
            return None
        if not _is_authenticated():
            return jsonify({"error": "请先输入访问口令", "code": "UNAUTHORIZED"}), 401
        return None

    @app.get("/")
    def index():
        return send_from_directory(STATIC_DIR, "index.html")

    @app.get("/manifest.webmanifest")
    def manifest():
        return send_from_directory(
            STATIC_DIR,
            "manifest.webmanifest",
            mimetype="application/manifest+json",
        )

    @app.get("/healthz")
    def healthz():
        return jsonify({"status": "ok"})

    # ---------- Auth ----------

    @app.get("/api/auth/status")
    def auth_status():
        initialized = db.has_access_code()
        authed = _is_authenticated()
        has_api_key = bool(db.get_settings().get("api_key")) if authed else False
        return jsonify(
            {
                "initialized": initialized,
                "authenticated": authed,
                "has_api_key": has_api_key,
            }
        )

    @app.post("/api/auth/setup")
    def auth_setup():
        if db.has_access_code():
            return jsonify({"error": "账号已初始化，请直接登录"}), 409
        data = request.get_json(silent=True) or {}
        username = (data.get("username") or "admin").strip() or "admin"
        code = (data.get("code") or "").strip()
        if len(code) < 4:
            return jsonify({"error": "密码至少需要 4 位"}), 400
        db.set_access_code(code, username=username)
        return _make_auth_response(
            {
                "initialized": True,
                "authenticated": True,
                "has_api_key": bool(db.get_settings().get("api_key")),
            },
            role="admin",
        )

    @app.post("/api/auth/login")
    def auth_login():
        if not db.has_access_code():
            return jsonify({"error": "尚未创建账号，请先初始化"}), 400
        data = request.get_json(silent=True) or {}
        username = (data.get("username") or "").strip()
        code = (data.get("code") or "").strip()
        if not db.verify_access_code(code, username=username or None):
            return jsonify({"error": "账号或密码错误"}), 403
        return _make_auth_response(
            {
                "initialized": True,
                "authenticated": True,
                "has_api_key": bool(db.get_settings().get("api_key")),
            },
            role="admin",
        )

    @app.post("/api/auth/guest")
    def auth_guest():
        return _make_auth_response(
            {
                "initialized": db.has_access_code(),
                "authenticated": True,
                "role": "guest",
                "has_api_key": bool(db.get_settings().get("api_key")),
            },
            role="guest",
        )

    @app.post("/api/auth/logout")
    def auth_logout():
        resp = make_response(jsonify({"authenticated": False}))
        resp.delete_cookie(cookie_name)
        return resp

    # ---------- Settings ----------

    @app.get("/api/settings")
    def get_settings():
        s = db.get_settings(mask_key=True)
        s["default_prompts"] = DEFAULT_PROMPTS
        return jsonify(s)

    @app.post("/api/settings")
    def save_settings():
        data = request.get_json(silent=True) or {}
        new_code = (data.get("new_access_code") or "").strip()
        if new_code:
            if len(new_code) < 4:
                return jsonify({"error": "新访问口令至少需要 4 位"}), 400
            db.set_access_code(new_code)
        db.update_settings(data)
        s = db.get_settings(mask_key=True)
        s["default_prompts"] = DEFAULT_PROMPTS
        return jsonify(s)

    # ---------- Articles ----------

    @app.get("/api/articles")
    def list_articles():
        return jsonify(
            {"articles": db.list_articles(), "total_usage": db.get_total_usage()}
        )

    def _create_single_draft(
        text: str,
        raw_title: str = "",
        lang: str = "auto",
        criteria_override: str = "",
        book_id: str = "",
        book_title: str = "",
        chapter_idx: int = 0,
        para_blocks: list[dict] | None = None,
    ) -> dict:
        if lang == "auto" or lang not in ("ja", "en", "ko"):
            lang = detect_language(text)
        auto_title = not bool(raw_title)
        if raw_title:
            title = raw_title
        else:
            first_line = text.splitlines()[0].strip()
            title = first_line[:24] + ("..." if len(first_line) > 24 else "")
        settings = db.get_settings()
        default_criteria = settings.get(f"{lang}_criteria", "")
        criteria = criteria_override or default_criteria
        article_id = plugin.create_draft_article(
            title=title,
            lang=lang,
            criteria=criteria,
            raw_text=text,
            auto_title=auto_title,
            book_id=book_id,
            book_title=book_title,
            chapter_idx=chapter_idx,
            para_blocks=para_blocks,
        )
        return {"id": article_id, "title": title, "lang": lang, "status": "draft"}

    @app.post("/api/articles")
    def create_article():
        data = request.get_json(silent=True) or {}
        text = (data.get("text") or "").strip()
        if not text:
            return jsonify({"error": "文章内容不能为空"}), 400
        created = _create_single_draft(
            text,
            raw_title=(data.get("title") or "").strip(),
            lang=data.get("lang") or "auto",
            criteria_override=(data.get("criteria") or "").strip(),
        )
        return jsonify(created), 201

    @app.post("/api/articles/batch")
    def batch_create_articles():
        data = request.get_json(silent=True) or {}
        items = data.get("items") or []
        if not isinstance(items, list) or not items:
            return jsonify({"error": "请提供要批量导入的文章列表"}), 400
        created = []
        for item in items[:50]:
            if not isinstance(item, dict):
                continue
            text = (item.get("text") or "").strip()
            if not text:
                continue
            created.append(
                _create_single_draft(
                    text,
                    raw_title=(item.get("title") or "").strip(),
                    lang=item.get("lang") or "auto",
                    criteria_override=(data.get("criteria") or "").strip(),
                )
            )
        if not created:
            return jsonify({"error": "没有有效的文章内容"}), 400
        return jsonify({"created": created, "count": len(created)}), 201

    def _read_uploaded_book():
        f = request.files.get("file")
        if not f or not f.filename:
            return None, None, (jsonify({"error": "请上传 .pdf 或 .epub 文件"}), 400)
        raw = f.read()
        if not raw:
            return None, None, (jsonify({"error": "上传的文件为空"}), 400)
        if len(raw) > 50 * 1024 * 1024:
            return None, None, (jsonify({"error": "文件过大（最大支持 50MB）"}), 400)
        return raw, f.filename, None

    @app.post("/api/books/preview")
    def preview_book():
        raw, filename, err = _read_uploaded_book()
        if err:
            return err
        split_mode = (request.form.get("split_mode") or "auto").strip()
        chunk_chars = int(request.form.get("chunk_chars") or 2500)
        try:
            info = extract_book_chapters(
                raw, filename, split_mode=split_mode, chunk_chars=chunk_chars
            )
        except (ValueError, RuntimeError) as exc:
            return jsonify({"error": str(exc)}), 400
        except Exception as exc:
            return jsonify({"error": f"解析书籍失败：{exc}"}), 400

        chapters_meta = [
            {
                "chapter_idx": ch["chapter_idx"],
                "title": ch["title"],
                "char_count": ch["char_count"],
                "page_range": ch["page_range"],
                "preview": ch["text"][:100].replace("\n", " "),
            }
            for ch in info["chapters"]
        ]
        return jsonify(
            {
                "book_title": info["book_title"],
                "lang": info["lang"],
                "total_pages": info["total_pages"],
                "has_toc": info["has_toc"],
                "split_mode_used": info["split_mode_used"],
                "chapters": chapters_meta,
            }
        )

    @app.post("/api/books/import")
    def import_book():
        raw, filename, err = _read_uploaded_book()
        if err:
            return err
        split_mode = (request.form.get("split_mode") or "auto").strip()
        chunk_chars = int(request.form.get("chunk_chars") or 2500)
        lang_override = (request.form.get("lang") or "auto").strip()
        book_title_override = (request.form.get("book_title") or "").strip()
        criteria_override = (request.form.get("criteria") or "").strip()
        selected_raw = request.form.get("selected_chapters") or ""
        selected_set: set[int] | None = None
        if selected_raw.strip():
            try:
                parsed = json.loads(selected_raw)
                if isinstance(parsed, list):
                    selected_set = {int(x) for x in parsed}
            except Exception:
                selected_set = None

        try:
            info = extract_book_chapters(
                raw, filename, split_mode=split_mode, chunk_chars=chunk_chars
            )
        except (ValueError, RuntimeError) as exc:
            return jsonify({"error": str(exc)}), 400
        except Exception as exc:
            return jsonify({"error": f"解析书籍失败：{exc}"}), 400

        book_title = book_title_override or info["book_title"]
        lang = lang_override if lang_override in ("ja", "en", "ko") else info["lang"]
        book_id = uuid.uuid4().hex[:12]
        ext = Path(filename).suffix.lstrip(".").lower() or "pdf"

        created = []
        seq = 0
        for ch in info["chapters"]:
            if selected_set is not None and ch["chapter_idx"] not in selected_set:
                continue
            seq += 1
            created.append(
                _create_single_draft(
                    ch["text"],
                    raw_title=ch["title"],
                    lang=lang,
                    criteria_override=criteria_override,
                    book_id=book_id,
                    book_title=book_title,
                    chapter_idx=seq,
                    para_blocks=ch.get("para_blocks"),
                )
            )
        if not created:
            return jsonify({"error": "请至少选择一个有效章节"}), 400
        plugin.save_book_file(book_id, ext, raw)
        return jsonify(
            {
                "book_id": book_id,
                "book_title": book_title,
                "lang": lang,
                "count": len(created),
                "created": created,
            }
        ), 201

    @app.delete("/api/books/<book_id>")
    def delete_book(book_id: str):
        count = db.delete_book(book_id)
        plugin.delete_book_file(book_id)
        if count <= 0:
            return jsonify({"error": "书籍不存在"}), 404
        return jsonify({"deleted": count})

    @app.get("/api/books/<book_id>/page/<int:page_num>")
    def get_book_page_image(book_id: str, page_num: int):
        book_path = plugin.get_book_file(book_id)
        if not book_path:
            return jsonify({"error": "原书籍文件不存在（可能是旧版导入，请重新导入）"}), 404
        dpi = int(request.args.get("dpi") or 135)
        try:
            img_bytes, total = render_book_page_png(book_path, page_num, dpi=dpi)
        except Exception as exc:
            return jsonify({"error": f"渲染页面失败：{exc}"}), 400
        resp = Response(img_bytes, mimetype="image/jpeg")
        resp.headers["Cache-Control"] = "private, max-age=86400"
        resp.headers["X-Total-Pages"] = str(total)
        return resp

    @app.post("/api/books/<book_id>/locate")
    def locate_book_sentence(book_id: str):
        book_path = plugin.get_book_file(book_id)
        if not book_path:
            return jsonify({"rects": []}), 404
        data = request.get_json(silent=True) or {}
        page_num = int(data.get("page") or 1)
        query = (data.get("query") or "").strip()
        clip = data.get("clip")
        if not isinstance(clip, list) or len(clip) != 4:
            clip = None
        try:
            rects = locate_sentence_in_page(book_path, page_num, query, clip_norm=clip)
        except Exception:
            rects = [clip] if clip else []
        return jsonify({"page": page_num, "rects": rects})

    @app.post("/api/articles/<int:article_id>/touch")
    def touch_article_route(article_id: int):
        ts = db.touch_article(article_id)
        if not ts:
            return jsonify({"error": "文章不存在"}), 404
        return jsonify({"updated_at": ts})

    @app.post("/api/articles/<int:article_id>/parse")
    def parse_article(article_id: int):
        settings = db.get_settings()
        if not (settings.get("api_key") or "").strip():
            return jsonify({"error": "未配置 AI API Key，请先在设置中填写", "code": "NO_API_KEY"}), 400
        data = request.get_json(silent=True) or {}
        criteria = data.get("criteria")
        ok = plugin.start_parse_article(article_id, criteria)
        if not ok:
            return jsonify({"error": "文章不存在"}), 404
        return jsonify({"status": "parsing"})

    @app.post("/api/articles/<int:article_id>/reparse_para")
    def reparse_para(article_id: int):
        settings = db.get_settings()
        if not (settings.get("api_key") or "").strip():
            return jsonify({"error": "未配置 AI API Key，请先在设置中填写", "code": "NO_API_KEY"}), 400
        data = request.get_json(silent=True) or {}
        para_idx = int(data.get("para_idx", -1))
        criteria = data.get("criteria")
        ok = plugin.reparse_paragraph(article_id, para_idx, criteria)
        if not ok:
            return jsonify({"error": "文章或段落不存在"}), 404
        return jsonify({"status": "parsing"})

    @app.get("/api/logs")
    def get_logs():
        if not plugin.log_path.exists():
            return jsonify({"lines": []})
        lines = plugin.log_path.read_text(encoding="utf-8", errors="replace").splitlines()
        return jsonify({"lines": lines[-200:]})

    @app.get("/api/articles/<int:article_id>")
    def get_article(article_id: int):
        article = db.get_article(article_id)
        if not article:
            return jsonify({"error": "文章不存在"}), 404
        article["known_words"] = db.get_known_words(article["lang"])
        article["has_book_file"] = bool(plugin.get_book_file(article.get("book_id") or ""))
        return jsonify(article)

    @app.post("/api/articles/<int:article_id>/reparse")
    def reparse_article(article_id: int):
        settings = db.get_settings()
        if not (settings.get("api_key") or "").strip():
            return jsonify({"error": "未配置 AI API Key，请先在设置中填写", "code": "NO_API_KEY"}), 400
        data = request.get_json(silent=True) or {}
        criteria = data.get("criteria")
        ok = plugin.reparse_article(article_id, criteria)
        if not ok:
            return jsonify({"error": "文章不存在"}), 404
        return jsonify({"status": "parsing"})

    @app.get("/api/articles/<int:article_id>/export_prompt")
    def export_offline_prompt(article_id: int):
        article = db.get_article(article_id)
        if not article:
            return jsonify({"error": "文章不存在"}), 404
        settings = db.get_settings()
        flat_sents = [
            s["orig"]
            for para in article.get("paragraphs", [])
            for s in para.get("sentences", [])
        ]
        try:
            req_size = int(request.args.get("chunk_size", 0))
        except ValueError:
            req_size = 0
        chunk_size = len(flat_sents) if req_size <= 0 else req_size
        if chunk_size <= 0:
            chunk_size = 1
        chunks = []
        for start in range(0, len(flat_sents), chunk_size):
            end = min(len(flat_sents), start + chunk_size)
            batch = flat_sents[start:end]
            label = (
                f"整篇全文（共 {len(flat_sents)} 句）"
                if chunk_size >= len(flat_sents)
                else f"第 {start + 1}-{end} 句"
            )
            prompt = build_offline_prompt(
                settings,
                article["lang"],
                article["criteria"],
                batch,
                need_title=(bool(article.get("auto_title")) and start == 0),
            )
            chunks.append(
                {
                    "start": start,
                    "end": end,
                    "count": len(batch),
                    "label": label,
                    "prompt": prompt,
                }
            )
        return jsonify({"total_sentences": len(flat_sents), "chunks": chunks})

    @app.post("/api/articles/<int:article_id>/import_json")
    def import_offline_json(article_id: int):
        article = db.get_article(article_id)
        if not article:
            return jsonify({"error": "文章不存在"}), 404
        data = request.get_json(silent=True) or {}
        raw_json = (data.get("json_text") or "").strip()
        if not raw_json:
            return jsonify({"error": "请粘贴网页版 AI 返回的 JSON"}), 400

        coords: list[tuple[int, int, str]] = []
        for p_idx, para in enumerate(article.get("paragraphs", [])):
            for s_idx, sent in enumerate(para.get("sentences", [])):
                coords.append((p_idx, s_idx, sent["orig"]))

        start = int(data.get("start", 0))
        end = int(data.get("end", len(coords)))
        if start < 0 or end > len(coords) or start >= end:
            return jsonify({"error": "句子范围无效"}), 400

        target_coords = coords[start:end]
        target_sents = [c[2] for c in target_coords]
        try:
            parsed, gen_title = parse_offline_json(
                article["lang"],
                target_sents,
                raw_json,
                need_title=(bool(article.get("auto_title")) and start == 0),
            )
        except LLMError as exc:
            return jsonify({"error": str(exc)}), 400

        # Group back by (para_idx, sent_idx) and write via update_sentence_batch
        grouped: dict[int, list[tuple[int, dict]]] = {}
        for (p_idx, s_idx, _), item in zip(target_coords, parsed):
            grouped.setdefault(p_idx, []).append((s_idx, item))
        for p_idx, pairs in grouped.items():
            pairs.sort(key=lambda x: x[0])
            # Contiguous slices per paragraph
            run_start = pairs[0][0]
            run_items = [pairs[0][1]]
            for s_idx, item in pairs[1:]:
                if s_idx == run_start + len(run_items):
                    run_items.append(item)
                else:
                    db.update_sentence_batch(article_id, p_idx, run_start, run_items)
                    run_start = s_idx
                    run_items = [item]
            db.update_sentence_batch(article_id, p_idx, run_start, run_items)

        if gen_title and article.get("auto_title"):
            db.update_article_title(article_id, gen_title)
        db.append_article_log(
            article_id,
            f"离线导入网页 AI 解析结果：第 {start + 1}-{end} 句（共 {len(parsed)} 句）",
        )
        return jsonify({"imported": len(parsed), "title": gen_title})

    @app.post("/api/articles/<int:article_id>/cancel")
    def cancel_article(article_id: int):
        ok = plugin.cancel_article(article_id)
        if not ok:
            return jsonify({"error": "文章不存在"}), 404
        return jsonify({"status": "canceled"})

    @app.post("/api/articles/<int:article_id>/retry")
    def retry_article(article_id: int):
        ok = plugin.retry_article(article_id)
        if not ok:
            return jsonify({"error": "文章不存在"}), 404
        return jsonify({"status": "retrying"})

    @app.delete("/api/articles/<int:article_id>")
    def delete_article(article_id: int):
        if not db.delete_article(article_id):
            return jsonify({"error": "文章不存在"}), 404
        return jsonify({"deleted": True})

    # ---------- Single-Word Lookup & Sentence Grammar ----------

    @app.post("/api/lookup")
    def api_lookup():
        data = request.get_json(silent=True) or {}
        article_id = data.get("article_id")
        para_idx = data.get("para_idx")
        sent_idx = data.get("sent_idx")
        token_idx = data.get("token_idx")

        article = db.get_article(int(article_id))
        if not article:
            return jsonify({"error": "文章不存在"}), 404
        try:
            sent = article["paragraphs"][para_idx]["sentences"][sent_idx]
            raw_tok = sent["tk"][token_idx]
        except (IndexError, KeyError, TypeError):
            return jsonify({"error": "词元位置无效"}), 400

        word = raw_tok if isinstance(raw_tok, str) else raw_tok.get("t", "")
        if not word.strip():
            return jsonify({"error": "空白字符无需查词"}), 400

        try:
            res, usage = lookup_token(
                db.get_settings(), article["lang"], sent["orig"], word.strip()
            )
        except LLMError as exc:
            return jsonify({"error": str(exc)}), 502

        db.add_article_usage(int(article_id), usage)
        merged = db.update_token(article_id, para_idx, sent_idx, token_idx, res)
        return jsonify({"token": merged, "usage": usage})

    @app.post("/api/lookup_selection")
    def api_lookup_selection():
        data = request.get_json(silent=True) or {}
        article_id = int(data.get("article_id"))
        para_idx = int(data.get("para_idx"))
        sent_idx = int(data.get("sent_idx"))
        selected = (data.get("text") or "").strip()
        if not selected:
            return jsonify({"error": "未选中文本"}), 400
        article = db.get_article(article_id)
        if not article:
            return jsonify({"error": "文章不存在"}), 404
        try:
            sent = article["paragraphs"][para_idx]["sentences"][sent_idx]
        except (IndexError, KeyError, TypeError):
            return jsonify({"error": "句子位置无效"}), 400

        try:
            res, usage = lookup_token(
                db.get_settings(), article["lang"], sent["orig"], selected
            )
        except LLMError as exc:
            return jsonify({"error": str(exc)}), 502

        db.add_article_usage(article_id, usage)
        tok = {"t": selected}
        for k in ("r", "b", "pos", "p", "m", "o"):
            if res.get(k):
                tok[k] = res[k]
        if tok.get("b") == tok["t"]:
            tok.pop("b", None)
        sel_res = db.insert_selection_token(
            article_id, para_idx, sent_idx, selected, tok
        ) or {}
        return jsonify(
            {
                "token": tok,
                "usage": usage,
                "sentence": sent["orig"],
                "mode": sel_res.get("mode", "replace"),
                "token_idx": sel_res.get("token_idx"),
                "parent_t": sel_res.get("parent_t"),
            }
        )

    @app.post("/api/grammar")
    def api_grammar():
        data = request.get_json(silent=True) or {}
        article_id = int(data.get("article_id"))
        para_idx = int(data.get("para_idx"))
        sent_idx = int(data.get("sent_idx"))

        force = bool(data.get("force", False))

        article = db.get_article(article_id)
        if not article:
            return jsonify({"error": "文章不存在"}), 404
        try:
            sent = article["paragraphs"][para_idx]["sentences"][sent_idx]
        except (IndexError, KeyError, TypeError):
            return jsonify({"error": "句子位置无效"}), 400

        if sent.get("grammar") and not force:
            db.touch_article(article_id)
            return jsonify({"grammar": sent["grammar"], "cached": True})

        try:
            grammar, usage = explain_grammar(
                db.get_settings(), article["lang"], sent["orig"]
            )
        except LLMError as exc:
            return jsonify({"error": str(exc)}), 502

        db.add_article_usage(article_id, usage)
        db.update_sentence_grammar(article_id, para_idx, sent_idx, grammar)
        return jsonify({"grammar": grammar, "cached": False, "usage": usage})

    # ---------- Vocabulary & Known Words ----------

    @app.get("/api/vocab")
    def get_vocab():
        lang = request.args.get("lang")
        return jsonify({"vocab": db.list_vocab(lang)})

    @app.post("/api/vocab")
    def add_vocab():
        data = request.get_json(silent=True) or {}
        if not data.get("word"):
            return jsonify({"error": "缺少 word"}), 400
        vid = db.add_vocab(data)
        return jsonify({"id": vid}), 201

    @app.delete("/api/vocab/<int:vocab_id>")
    def remove_vocab(vocab_id: int):
        if not db.delete_vocab(vocab_id):
            return jsonify({"error": "生词不存在"}), 404
        return jsonify({"deleted": True})

    @app.get("/api/vocab/export")
    def export_vocab():
        lang = request.args.get("lang")
        items = db.list_vocab(lang)
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(["Word", "Base", "Reading", "Pitch", "POS", "Meaning", "Origin", "Context"])
        for item in items:
            writer.writerow(
                [
                    item["word"],
                    item["base_form"],
                    item["reading"],
                    item["pitch"],
                    item["pos"],
                    item["meaning"],
                    item["origin"],
                    item["context_sentence"],
                ]
            )
        csv_bytes = ("\ufeff" + buf.getvalue()).encode("utf-8")
        return Response(
            csv_bytes,
            mimetype="text/csv; charset=utf-8",
            headers={"Content-Disposition": "attachment; filename=vocab.csv"},
        )

    @app.post("/api/known")
    def mark_known():
        data = request.get_json(silent=True) or {}
        lang = data.get("lang") or "ja"
        word = (data.get("word") or "").strip()
        if not word:
            return jsonify({"error": "缺少 word"}), 400
        db.add_known_word(lang, word)
        return jsonify({"known_words": db.get_known_words(lang)})

    @app.delete("/api/known")
    def unmark_known():
        data = request.get_json(silent=True) or {}
        lang = data.get("lang") or "ja"
        word = (data.get("word") or "").strip()
        if not word:
            return jsonify({"error": "缺少 word"}), 400
        db.remove_known_word(lang, word)
        return jsonify({"known_words": db.get_known_words(lang)})

    # ---------- TTS Audio (Edge Neural TTS + Youdao fallback) ----------

    _TTS_VOICES = {
        "ja": "ja-JP-NanamiNeural",
        "ko": "ko-KR-SunHiNeural",
        "en": "en-US-AriaNeural",
    }
    _YOUDAO_LE = {"ja": "jap", "ko": "ko", "en": "eng"}

    def _stream_edge_tts(text: str, voice: str, cache_file: Path):
        """Stream edge-tts MP3 chunks as they arrive and cache atomically."""
        import edge_tts

        q: queue.Queue[bytes | BaseException | None] = queue.Queue()

        def _worker() -> None:
            async def _run() -> None:
                comm = edge_tts.Communicate(text, voice)
                async for chunk in comm.stream():
                    if chunk.get("type") == "audio":
                        q.put(chunk["data"])

            try:
                asyncio.run(_run())
            except BaseException as exc:
                q.put(exc)
            finally:
                q.put(None)

        threading.Thread(target=_worker, daemon=True).start()
        buf = bytearray()
        first_chunk = q.get()
        if isinstance(first_chunk, BaseException):
            raise first_chunk
        if first_chunk is None:
            raise RuntimeError("empty edge-tts audio")

        buf.extend(first_chunk)
        yield first_chunk

        while True:
            item = q.get()
            if item is None:
                break
            if isinstance(item, BaseException):
                return
            buf.extend(item)
            yield item

        if buf:
            tmp_file = cache_file.with_suffix(".mp3.tmp")
            try:
                tmp_file.write_bytes(bytes(buf))
                os.replace(tmp_file, cache_file)
            except OSError:
                pass

    def _synthesize_youdao_tts(text: str, le: str) -> bytes:
        url = (
            "https://dict.youdao.com/dictvoice?audio="
            + urllib.parse.quote(text)
            + f"&le={le}"
        )
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=8) as resp:
            return resp.read()

    @app.get("/api/tts")
    def api_tts():
        text = (request.args.get("text") or "").strip()
        lang = (request.args.get("lang") or "ja").strip()
        if lang not in _TTS_VOICES:
            lang = "en"
        if not text:
            return jsonify({"error": "缺少朗读文本"}), 400
        if len(text) > 400:
            text = text[:400]

        cache_dir = plugin.context.data_dir / "tts_cache"
        cache_dir.mkdir(parents=True, exist_ok=True)
        key = hashlib.sha256(f"{lang}:{text}".encode("utf-8")).hexdigest()[:32]
        cache_file = cache_dir / f"{key}.mp3"

        if cache_file.exists() and cache_file.stat().st_size > 0:
            return Response(
                cache_file.read_bytes(),
                mimetype="audio/mpeg",
                headers={"Cache-Control": "private, max-age=604800"},
            )

        try:
            gen = _stream_edge_tts(text, _TTS_VOICES[lang], cache_file)
            first = next(gen)

            def _chained():
                yield first
                yield from gen

            return Response(
                stream_with_context(_chained()),
                mimetype="audio/mpeg",
                headers={"Cache-Control": "private, max-age=604800"},
            )
        except Exception as exc:
            plugin.logger.warning("edge-tts failed (%s), falling back to youdao", exc)
            try:
                audio_bytes = _synthesize_youdao_tts(text, _YOUDAO_LE[lang])
            except Exception as y_exc:
                plugin.logger.warning("youdao-tts failed: %s", y_exc)
                return jsonify({"error": "语音合成失败"}), 502
            try:
                cache_file.write_bytes(audio_bytes)
            except OSError:
                pass
            return Response(
                audio_bytes,
                mimetype="audio/mpeg",
                headers={"Cache-Control": "private, max-age=604800"},
            )

    return app
