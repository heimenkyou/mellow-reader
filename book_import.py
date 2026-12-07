"""Book (PDF / EPUB) text extraction and chapter splitting utilities."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from .llm import detect_language

_PAGE_NUM_RE = re.compile(r"^\s*(?:[-–—]?\s*\d{1,5}\s*[-–—]?|[ivxlcdm]{1,7})\s*$", re.I)
_MULTI_BLANK_RE = re.compile(r"\n{3,}")
_HYPHEN_BREAK_RE = re.compile(r"([A-Za-z])-\n([A-Za-z])")

SUPPORTED_BOOK_EXTS = {"pdf", "epub"}


def _clean_block_text(text: str, lang: str) -> str:
    """Normalize PDF hard line breaks inside a single text block."""
    raw = text.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not raw:
        return ""
    raw = _HYPHEN_BREAK_RE.sub(r"\1\2", raw)
    lines = [ln.strip() for ln in raw.split("\n") if ln.strip()]
    if not lines:
        return ""
    if lang == "ja":
        return "".join(lines)
    return " ".join(lines)


def _extract_page_paragraphs(
    page: Any, page_num: int, lang_hint: str
) -> list[dict[str, Any]]:
    """Extract cleaned paragraph blocks with normalized bbox from a PyMuPDF page."""
    rect = page.rect
    page_w = float(rect.width or 1.0)
    page_h = float(rect.height or 1.0)
    blocks = page.get_text("blocks") or []
    # Sort top-to-bottom, left-to-right
    blocks = sorted(blocks, key=lambda b: (round(float(b[1]), 1), round(float(b[0]), 1)))

    paras: list[dict[str, Any]] = []
    for b in blocks:
        # b = (x0, y0, x1, y1, text, block_no, block_type)
        if len(b) < 7 or int(b[6]) != 0:
            continue
        raw = str(b[4] or "").strip()
        if not raw:
            continue
        x0, y0, x1, y1 = float(b[0]), float(b[1]), float(b[2]), float(b[3])
        # Filter likely running headers / footers / standalone page numbers
        if page_h > 0 and (y1 < page_h * 0.065 or y0 > page_h * 0.935):
            if len(raw) <= 45 and (_PAGE_NUM_RE.match(raw) or "\n" not in raw):
                continue
        if _PAGE_NUM_RE.match(raw):
            continue
        cleaned = _clean_block_text(raw, lang_hint)
        if cleaned:
            norm_bbox = [
                round(max(0.0, min(1.0, x0 / page_w)), 4),
                round(max(0.0, min(1.0, y0 / page_h)), 4),
                round(max(0.0, min(1.0, x1 / page_w)), 4),
                round(max(0.0, min(1.0, y1 / page_h)), 4),
            ]
            paras.append({"text": cleaned, "page": page_num, "bbox": norm_bbox})
    return paras


def _pick_toc_entries(toc: list[list[Any]], total_pages: int) -> list[tuple[str, int]]:
    """Select the most suitable TOC level for chapter splitting."""
    if not toc:
        return []
    # toc entries: [level, title, page_1based, ...]
    by_level: dict[int, list[tuple[str, int]]] = {}
    for item in toc:
        if len(item) < 3:
            continue
        lvl = int(item[0] or 1)
        title = re.sub(r"\s+", " ", str(item[1] or "")).strip()
        page = int(item[2] or 1)
        if not title:
            continue
        page = max(1, min(total_pages, page))
        by_level.setdefault(lvl, []).append((title, page))

    chosen: list[tuple[str, int]] = []
    for lvl in sorted(by_level):
        entries = by_level[lvl]
        if len(entries) >= 2:
            chosen = entries
            break
        if not chosen:
            chosen = entries

    # Ensure monotonically non-decreasing page order and deduplicate identical (title, page)
    cleaned: list[tuple[str, int]] = []
    last_page = 1
    for title, page in chosen:
        if page < last_page:
            page = last_page
        if cleaned and cleaned[-1][0] == title and cleaned[-1][1] == page:
            continue
        cleaned.append((title, page))
        last_page = page
    return cleaned


def _split_paragraphs_by_chars(
    para_blocks: list[dict[str, Any]], chunk_chars: int, base_label: str = "第 {n} 部分"
) -> list[dict[str, Any]]:
    """Group paragraph blocks into chapters of roughly `chunk_chars` characters."""
    chunks: list[dict[str, Any]] = []
    buf: list[dict[str, Any]] = []
    buf_len = 0

    def flush() -> None:
        nonlocal buf, buf_len
        if not buf:
            return
        text = "\n\n".join(b["text"] for b in buf).strip()
        if text:
            idx = len(chunks) + 1
            p_start = buf[0]["page"]
            p_end = buf[-1]["page"]
            chunks.append(
                {
                    "chapter_idx": idx,
                    "title": base_label.format(n=idx),
                    "text": text,
                    "para_blocks": list(buf),
                    "char_count": len(text),
                    "page_range": f"{p_start}" if p_start == p_end else f"{p_start}-{p_end}",
                }
            )
        buf = []
        buf_len = 0

    for pb in para_blocks:
        t = (pb.get("text") or "").strip()
        if not t:
            continue
        if buf and buf_len + len(t) > chunk_chars:
            flush()
        buf.append(pb)
        buf_len += len(t)
    flush()
    return chunks


def extract_book_chapters(
    file_bytes: bytes,
    filename: str,
    split_mode: str = "auto",
    chunk_chars: int = 2500,
) -> dict[str, Any]:
    """Extract text from a PDF or EPUB file and split it into chapters/parts.

    Args:
        file_bytes: Raw uploaded file bytes.
        filename: Original filename (used for format detection and fallback title).
        split_mode: 'auto' (TOC if available else chars), 'toc', or 'chars'.
        chunk_chars: Target character count per part when splitting by size.
    """
    try:
        import pymupdf  # type: ignore
    except ImportError as exc:
        raise RuntimeError("服务器尚未安装 pymupdf，请先安装 pymupdf>=1.24") from exc

    ext = Path(filename or "book.pdf").suffix.lstrip(".").lower()
    if ext not in SUPPORTED_BOOK_EXTS:
        raise ValueError(f"暂不支持 .{ext or '未知'} 格式，目前支持 .pdf 和 .epub")

    chunk_chars = max(500, min(15000, int(chunk_chars or 2500)))
    doc = pymupdf.open(stream=file_bytes, filetype=ext)
    try:
        if doc.is_encrypted and not doc.authenticate(""):
            raise ValueError("该文件已加密，请先解除密码保护后再导入")

        total_pages = len(doc)
        if total_pages == 0:
            raise ValueError("文件中没有可读取的页面")

        meta_title = (doc.metadata or {}).get("title") or ""
        fallback_title = Path(filename).stem.strip() or "未命名书籍"
        book_title = meta_title.strip() or fallback_title

        # Sample first few pages to detect dominant language for line-break joining
        sample_parts: list[str] = []
        for i in range(min(total_pages, 8)):
            t = doc[i].get_text("text") or ""
            if t.strip():
                sample_parts.append(t.strip()[:800])
        sample_text = "\n".join(sample_parts)
        if not sample_text.strip():
            # Scan further in case first pages are cover/images
            for i in range(min(total_pages, 30)):
                t = doc[i].get_text("text") or ""
                if t.strip():
                    sample_parts.append(t.strip()[:800])
                    if len("".join(sample_parts)) >= 400:
                        break
            sample_text = "\n".join(sample_parts)

        non_ws_sample = re.sub(r"\s+", "", sample_text)
        if len(non_ws_sample) < 30:
            raise ValueError(
                "未检测到可复制的文字层（可能是纯图片扫描版 PDF），请先 OCR 转成文字版或 .txt/.md 后再导入"
            )

        lang = detect_language(sample_text[:2000])

        # Extract cleaned paragraphs with page/bbox per page
        page_blocks: list[list[dict[str, Any]]] = []
        all_blocks: list[dict[str, Any]] = []
        for idx_p, page in enumerate(doc, start=1):
            pbs = _extract_page_paragraphs(page, idx_p, lang)
            page_blocks.append(pbs)
            all_blocks.extend(pbs)

        if sum(len(re.sub(r"\s+", "", b["text"])) for b in all_blocks) < 40:
            raise ValueError(
                "未检测到足够的正文文本（可能是纯图片扫描版 PDF），请先 OCR 转成文字版后再导入"
            )

        toc_entries = _pick_toc_entries(doc.get_toc() or [], total_pages)
        has_toc = len(toc_entries) >= 2
        use_toc = has_toc and split_mode in ("auto", "toc")

        chapters: list[dict[str, Any]] = []
        if use_toc:
            # Optional front matter before first TOC page
            first_start = toc_entries[0][1]
            if first_start > 1:
                front_blocks = [
                    b for pbs in page_blocks[: first_start - 1] for b in pbs
                ]
                front_text = "\n\n".join(b["text"] for b in front_blocks).strip()
                if len(re.sub(r"\s+", "", front_text)) >= 120:
                    chapters.append(
                        {
                            "chapter_idx": 1,
                            "title": "前言 / 开头",
                            "text": front_text,
                            "para_blocks": front_blocks,
                            "char_count": len(front_text),
                            "page_range": f"1-{first_start - 1}",
                        }
                    )

            for i, (ch_title, start_p) in enumerate(toc_entries):
                end_p = (
                    toc_entries[i + 1][1] - 1
                    if i + 1 < len(toc_entries) and toc_entries[i + 1][1] > start_p
                    else (total_pages if i + 1 == len(toc_entries) else start_p)
                )
                end_p = max(start_p, min(total_pages, end_p))
                slice_blocks = [
                    b for pbs in page_blocks[start_p - 1 : end_p] for b in pbs
                ]
                slice_text = "\n\n".join(b["text"] for b in slice_blocks).strip()
                if len(re.sub(r"\s+", "", slice_text)) < 15:
                    continue
                idx = len(chapters) + 1
                chapters.append(
                    {
                        "chapter_idx": idx,
                        "title": ch_title[:80],
                        "text": slice_text,
                        "para_blocks": slice_blocks,
                        "char_count": len(slice_text),
                        "page_range": f"{start_p}" if start_p == end_p else f"{start_p}-{end_p}",
                    }
                )
            split_mode_used = "toc"
        else:
            chapters = _split_paragraphs_by_chars(all_blocks, chunk_chars)
            split_mode_used = "chars"

        if not chapters:
            chapters = _split_paragraphs_by_chars(all_blocks, chunk_chars)
            split_mode_used = "chars"

        chapters = chapters[:200]
        return {
            "book_title": book_title,
            "lang": lang,
            "total_pages": total_pages,
            "has_toc": has_toc,
            "split_mode_used": split_mode_used,
            "chapters": chapters,
        }
    finally:
        doc.close()


def render_book_page_png(
    book_path: Path, page_num: int, dpi: int = 135
) -> tuple[bytes, int]:
    """Render a 1-based page from a PDF/EPUB file as compressed JPEG bytes."""
    import pymupdf  # type: ignore

    doc = pymupdf.open(str(book_path))
    try:
        total = len(doc)
        if total == 0:
            raise ValueError("书籍没有可渲染的页面")
        idx = max(0, min(total - 1, int(page_num) - 1))
        page = doc[idx]
        zoom = max(72, min(220, int(dpi))) / 72.0
        pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), alpha=False)
        return pix.tobytes("jpeg", jpg_quality=88), total
    finally:
        doc.close()


def locate_sentence_in_page(
    book_path: Path,
    page_num: int,
    query: str,
    clip_norm: list[float] | None = None,
) -> list[list[float]]:
    """Find normalized [x0, y0, x1, y1] highlight rects for a sentence on a page."""
    import pymupdf  # type: ignore

    q = re.sub(r"\s+", " ", (query or "").strip())
    if not q:
        return [clip_norm] if clip_norm else []

    doc = pymupdf.open(str(book_path))
    try:
        total = len(doc)
        if not (1 <= page_num <= total):
            return [clip_norm] if clip_norm else []
        page = doc[page_num - 1]
        pw = float(page.rect.width or 1.0)
        ph = float(page.rect.height or 1.0)
        clip_rect = None
        if clip_norm and len(clip_norm) == 4:
            clip_rect = pymupdf.Rect(
                max(0.0, clip_norm[0] * pw - 4),
                max(0.0, clip_norm[1] * ph - 4),
                min(pw, clip_norm[2] * pw + 4),
                min(ph, clip_norm[3] * ph + 4),
            )

        rects = page.search_for(q, clip=clip_rect)
        if not rects and len(q) > 48:
            # Try matching start and end snippets if hyphenation/line-break altered middle
            rects = page.search_for(q[:45], clip=clip_rect)
        if not rects and len(q) > 24:
            rects = page.search_for(q[:24], clip=clip_rect)
        if not rects:
            return [clip_norm] if clip_norm else []

        return [
            [
                round(max(0.0, min(1.0, r.x0 / pw)), 4),
                round(max(0.0, min(1.0, r.y0 / ph)), 4),
                round(max(0.0, min(1.0, r.x1 / pw)), 4),
                round(max(0.0, min(1.0, r.y1 / ph)), 4),
            ]
            for r in rects[:16]
        ]
    finally:
        doc.close()
