"""Villula plugin entry point for the AI reading assistant."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import logging
from logging.handlers import TimedRotatingFileHandler
from pathlib import Path
import threading
import time

from .app import create_app
from .db import Database
from .llm import LLMError, fallback_tokens, parse_sentence_batch, split_paragraphs_and_sentences


class ReaderPlugin:
    """Lifecycle wrapper managing SQLite storage, Flask WSGI app, and async LLM queue."""

    def __init__(self, context):
        self.context = context
        self.data_dir = Path(context.data_dir)
        self.books_dir = self.data_dir / "books"
        self.log_path = self.data_dir / "logs" / "reader.log"
        self._setup_file_logger()
        self.db = Database(self.data_dir / "reader.db")
        self._executor = ThreadPoolExecutor(max_workers=12, thread_name_prefix="reader-llm")
        self._cancel_lock = threading.Lock()
        self._cancel_flags: dict[int, threading.Event] = {}
        self.app = create_app(self)

    def _reset_cancel_flag(self, article_id: int) -> threading.Event:
        with self._cancel_lock:
            ev = threading.Event()
            self._cancel_flags[article_id] = ev
            return ev

    def _get_cancel_flag(self, article_id: int) -> threading.Event | None:
        with self._cancel_lock:
            return self._cancel_flags.get(article_id)

    def cancel_article(self, article_id: int) -> bool:
        with self._cancel_lock:
            ev = self._cancel_flags.get(article_id)
            if ev:
                ev.set()
        new_status = self.db.cancel_article_parse(article_id)
        if new_status is None:
            return False
        self.db.append_article_log(article_id, "已取消解析")
        self.context.logger.info("article=%s 解析已取消 status=%s", article_id, new_status)
        return True

    def _setup_file_logger(self) -> None:
        self.log_path.parent.mkdir(parents=True, exist_ok=True)
        logger = self.context.logger
        logger.setLevel(logging.INFO)
        target = str(self.log_path.resolve())
        for h in logger.handlers:
            if isinstance(h, TimedRotatingFileHandler) and getattr(h, "baseFilename", None) == target:
                return
        handler = TimedRotatingFileHandler(
            self.log_path,
            when="midnight",
            interval=1,
            backupCount=7,
            encoding="utf-8",
        )
        handler.setFormatter(
            logging.Formatter("%(asctime)s [%(levelname)s] %(message)s")
        )
        logger.addHandler(handler)

    def start(self) -> None:
        self.context.logger.info("Reader 插件已启动")

    def stop(self) -> None:
        self._executor.shutdown(wait=False, cancel_futures=True)
        self.context.logger.info("Reader 插件已停止")
        target = str(self.log_path.resolve())
        for h in list(self.context.logger.handlers):
            if isinstance(h, TimedRotatingFileHandler) and getattr(h, "baseFilename", None) == target:
                self.context.logger.removeHandler(h)
                h.close()

    def save_book_file(self, book_id: str, ext: str, data: bytes) -> Path:
        clean_ext = ext.lstrip(".").lower() or "pdf"
        self.books_dir.mkdir(parents=True, exist_ok=True)
        path = self.books_dir / f"{book_id}.{clean_ext}"
        path.write_bytes(data)
        return path

    def get_book_file(self, book_id: str) -> Path | None:
        clean = (book_id or "").strip()
        if not clean or not self.books_dir.exists():
            return None
        for ext in ("pdf", "epub"):
            p = self.books_dir / f"{clean}.{ext}"
            if p.is_file():
                return p
        return None

    def delete_book_file(self, book_id: str) -> None:
        p = self.get_book_file(book_id)
        if p:
            try:
                p.unlink()
            except OSError:
                pass

    def create_draft_article(
        self,
        *,
        title: str,
        lang: str,
        criteria: str,
        raw_text: str,
        auto_title: bool = False,
        book_id: str = "",
        book_title: str = "",
        chapter_idx: int = 0,
        para_blocks: list[dict] | None = None,
    ) -> int:
        para_sentences = split_paragraphs_and_sentences(raw_text, lang)
        has_locs = bool(para_blocks) and len(para_blocks) == len(para_sentences)
        init_paragraphs = []
        for idx_p, sents in enumerate(para_sentences):
            p_obj: dict = {
                "status": "pending",
                "sentences": [
                    {"orig": s, "tr": "", "tk": fallback_tokens(s, lang)} for s in sents
                ],
            }
            if has_locs:
                blk = para_blocks[idx_p]
                p_obj["pdf_loc"] = {"p": int(blk["page"]), "b": blk["bbox"]}
            init_paragraphs.append(p_obj)
        article_id = self.db.create_article(
            title=title,
            lang=lang,
            criteria=criteria,
            raw_text=raw_text,
            paragraphs=init_paragraphs,
            initial_status="draft",
            auto_title=auto_title,
            book_id=book_id,
            book_title=book_title,
            chapter_idx=chapter_idx,
        )
        self.context.logger.info(
            "保存草稿 article=%s lang=%s paras=%s sents=%s",
            article_id,
            lang,
            len(para_sentences),
            sum(len(x) for x in para_sentences),
        )
        return article_id

    def start_parse_article(self, article_id: int, criteria: str | None = None) -> bool:
        article = self.db.get_article(article_id)
        if not article:
            return False
        effective_criteria = (
            criteria.strip() if criteria is not None and criteria.strip() else article["criteria"]
        )
        pending = self.db.start_article_parse(article_id, effective_criteria)
        if not pending:
            return True
        model = self.db.get_settings().get("model") or "unknown"
        total_sents = sum(len(s) for _, s in pending)
        msg = f"开始解析：共 {len(pending)} 段（{total_sents} 句），模型 {model}"
        self.db.append_article_log(article_id, msg)
        self.context.logger.info("article=%s %s", article_id, msg)
        auto_title = bool(article.get("auto_title"))
        cancel_ev = self._reset_cancel_flag(article_id)
        self._submit_merged_batches(
            article_id,
            pending,
            article["lang"],
            effective_criteria,
            auto_title=auto_title,
            cancel_ev=cancel_ev,
        )
        return True

    def reparse_paragraph(
        self, article_id: int, para_idx: int, criteria: str | None = None
    ) -> bool:
        article = self.db.get_article(article_id)
        if not article:
            return False
        effective_criteria = (
            criteria.strip() if criteria is not None and criteria.strip() else article["criteria"]
        )
        sents = self.db.reset_single_paragraph(article_id, para_idx, effective_criteria)
        if sents is None:
            return False
        msg = f"重新解析第 {para_idx + 1} 段（{len(sents)} 句）"
        self.db.append_article_log(article_id, msg)
        self.context.logger.info("article=%s %s", article_id, msg)
        cancel_ev = self._reset_cancel_flag(article_id)
        self._submit_merged_batches(
            article_id,
            [(para_idx, sents)],
            article["lang"],
            effective_criteria,
            auto_title=False,
            cancel_ev=cancel_ev,
        )
        return True

    def retry_article(self, article_id: int) -> bool:
        return self.start_parse_article(article_id)

    def reparse_article(self, article_id: int, criteria: str | None = None) -> bool:
        article = self.db.get_article(article_id)
        if not article:
            return False
        effective_criteria = (
            criteria.strip() if criteria is not None and criteria.strip() else article["criteria"]
        )
        lang = article["lang"]
        para_sentences = split_paragraphs_and_sentences(article["raw_text"], lang)
        old_paras = article.get("paragraphs") or []
        preserve_locs = len(old_paras) == len(para_sentences)
        resplit = []
        for idx_p, sents in enumerate(para_sentences):
            p_obj: dict = {
                "status": "pending",
                "sentences": [
                    {"orig": s, "tr": "", "tk": fallback_tokens(s, lang)} for s in sents
                ],
            }
            if preserve_locs and old_paras[idx_p].get("pdf_loc"):
                p_obj["pdf_loc"] = old_paras[idx_p]["pdf_loc"]
            resplit.append(p_obj)
        pending = self.db.reset_all_paragraphs(
            article_id, effective_criteria, resplit_paragraphs=resplit
        )
        if not pending:
            return True
        model = self.db.get_settings().get("model") or "unknown"
        total_sents = sum(len(s) for _, s in pending)
        msg = f"重新解析全文：共 {len(pending)} 段（{total_sents} 句），模型 {model}"
        self.db.append_article_log(article_id, msg)
        self.context.logger.info("article=%s %s", article_id, msg)
        auto_title = bool(article.get("auto_title"))
        cancel_ev = self._reset_cancel_flag(article_id)
        self._submit_merged_batches(
            article_id,
            pending,
            article["lang"],
            effective_criteria,
            auto_title=auto_title,
            cancel_ev=cancel_ev,
        )
        return True

    def _submit_merged_batches(
        self,
        article_id: int,
        pending: list[tuple[int, list[str]]],
        lang: str,
        criteria: str,
        *,
        auto_title: bool,
        cancel_ev: threading.Event,
    ) -> None:
        """Pack adjacent short paragraphs into larger batches (up to 12 sents / 1100 chars)."""
        max_sents = 12
        max_chars = 1100
        batches: list[list[tuple[int, int, str]]] = []
        buf: list[tuple[int, int, str]] = []
        buf_chars = 0

        for para_idx, sents in pending:
            for sent_idx, text in enumerate(sents):
                t_len = len(text)
                if buf and (len(buf) >= max_sents or buf_chars + t_len > max_chars):
                    batches.append(buf)
                    buf = []
                    buf_chars = 0
                buf.append((para_idx, sent_idx, text))
                buf_chars += t_len
        if buf:
            batches.append(buf)

        if len(pending) > 1 and batches:
            msg = f"已合并为 {len(batches)} 个并发批次（12 并发）"
            self.db.append_article_log(article_id, msg)
            self.context.logger.info("article=%s %s", article_id, msg)

        for b_idx, items in enumerate(batches):
            self._executor.submit(
                self._process_merged_batch,
                article_id,
                items,
                lang,
                criteria,
                need_title=(auto_title and b_idx == 0),
                cancel_ev=cancel_ev,
            )

    def _process_merged_batch(
        self,
        article_id: int,
        items: list[tuple[int, int, str]],
        lang: str,
        criteria: str,
        *,
        need_title: bool = False,
        cancel_ev: threading.Event | None = None,
    ) -> None:
        if self.context.stop_event.is_set() or (cancel_ev and cancel_ev.is_set()):
            return
        settings = self.db.get_settings()
        batch = [t for _, _, t in items]
        char_count = sum(len(s) for s in batch)
        p_first = items[0][0]
        p_last = items[-1][0]
        label = (
            f"第 {p_first + 1} 段"
            if p_first == p_last
            else f"第 {p_first + 1}-{p_last + 1} 段"
        )
        self.db.append_article_log(
            article_id,
            f"{label} 已发送（{len(batch)} 句，{char_count} 字符）",
        )
        t0 = time.monotonic()
        try:
            parsed, gen_title, usage = parse_sentence_batch(
                settings,
                lang,
                criteria,
                batch,
                need_title=need_title,
                logger=self.context.logger,
            )
            elapsed = time.monotonic() - t0
            self.db.add_article_usage(article_id, usage)
            if cancel_ev and cancel_ev.is_set():
                return
            if gen_title:
                self.db.update_article_title(article_id, gen_title)
            updates = [
                (p_idx, s_idx, parsed_sent)
                for (p_idx, s_idx, _), parsed_sent in zip(items, parsed)
            ]
            self.db.update_mapped_sentences(article_id, updates)
            u_str = (
                f"输入 {usage['prompt_tokens']}"
                + (f"/缓存 {usage['cached_tokens']}" if usage["cached_tokens"] else "")
                + f" · 输出 {usage['completion_tokens']} tok · ¥{usage['cost_rmb']:.4f}"
            )
            self.db.append_article_log(
                article_id,
                f"{label} 完成（{elapsed:.1f}s | {u_str}）",
            )
            self.context.logger.info(
                "article=%s %s done in %.1fs (%s)",
                article_id,
                label,
                elapsed,
                u_str,
            )
        except LLMError as exc:
            elapsed = time.monotonic() - t0
            self.context.logger.warning("解析失败 article=%s %s: %s", article_id, label, exc)
            self.db.append_article_log(
                article_id,
                f"{label} 失败（{elapsed:.1f}s）：{exc}",
            )
            self.db.mark_paragraphs_error(
                article_id,
                sorted({p for p, _, _ in items}),
                str(exc),
            )
        except Exception as exc:
            elapsed = time.monotonic() - t0
            self.context.logger.exception("解析异常 article=%s %s", article_id, label)
            self.db.append_article_log(
                article_id,
                f"{label} 异常（{elapsed:.1f}s）：{exc}",
            )


def create_plugin(context):
    return ReaderPlugin(context)
