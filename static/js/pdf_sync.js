import { state, $, actions, api, showToast } from "./state.js";

export function drawPdfHighlights(rects) {
  const layer = $("pdf-highlight-layer");
  if (!layer) return;
  if (!rects || !rects.length) {
    layer.innerHTML = "";
    return;
  }
  layer.innerHTML = rects
    .map((r) => {
      const [x0, y0, x1, y1] = r;
      const left = (x0 * 100).toFixed(3);
      const top = (y0 * 100).toFixed(3);
      const w = Math.max(0.5, (x1 - x0) * 100).toFixed(3);
      const h = Math.max(0.5, (y1 - y0) * 100).toFixed(3);
      return `<div class="pdf-hl-box" style="left:${left}%;top:${top}%;width:${w}%;height:${h}%;"></div>`;
    })
    .join("");
  const first = layer.querySelector(".pdf-hl-box");
  const paneBody = $("pdf-pane-body");
  if (first && paneBody) {
    setTimeout(() => {
      const bodyRect = paneBody.getBoundingClientRect();
      const boxRect = first.getBoundingClientRect();
      const targetTop =
        paneBody.scrollTop +
        (boxRect.top - bodyRect.top) -
        (paneBody.clientHeight - boxRect.height) / 2;
      paneBody.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
    }, 40);
  }
}

export function loadPdfPage(pageNum, rects = []) {
  const a = state.article;
  if (!a || !a.book_id || !a.has_book_file) return;
  const p = Math.max(1, Number(pageNum || 1));
  state.pdfPage = p;
  state.pdfLoadedArticleId = a.id;
  $("pdf-page-label").textContent = `第 ${p} 页`;
  const img = $("pdf-page-img");
  const targetSrc = `/api/books/${encodeURIComponent(a.book_id)}/page/${p}?dpi=135`;
  if (img.getAttribute("data-src") !== targetSrc) {
    img.setAttribute("data-src", targetSrc);
    img.onload = () => {
      drawPdfHighlights(rects);
      const nextPre = new Image();
      nextPre.src = `/api/books/${encodeURIComponent(a.book_id)}/page/${p + 1}?dpi=135`;
    };
    img.src = targetSrc;
  } else {
    drawPdfHighlights(rects);
  }
}

export function syncPdfLayout() {
  const a = state.article;
  const active = Boolean(a && a.has_book_file && state.pdfSplitOpen);
  const container = document.querySelector(".reader-container");
  const pane = $("pdf-pane");
  if (container) container.classList.toggle("is-pdf-split", active);
  if (pane) pane.classList.toggle("hidden", !active);
  if (!active) {
    state.pdfLoadedArticleId = 0;
    state.pdfLocateSeq++;
    $("pdf-page-img")?.removeAttribute("src");
    $("pdf-page-img")?.removeAttribute("data-src");
    if ($("pdf-highlight-layer")) $("pdf-highlight-layer").innerHTML = "";
    return;
  }
  const firstPara = (a.paragraphs || []).find((pr) => pr.pdf_loc && pr.pdf_loc.p);
  if (state.pdfLoadedArticleId !== a.id) {
    state.pdfLocateSeq++;
    const startPage = firstPara ? firstPara.pdf_loc.p : 1;
    const startRects = firstPara?.pdf_loc?.b ? [firstPara.pdf_loc.b] : [];
    loadPdfPage(startPage, startRects);
  }
}

export async function syncPdfToSentence(pIdx, sIdx) {
  document.querySelectorAll(".sent-block.is-pdf-synced").forEach((el) => {
    el.classList.remove("is-pdf-synced");
  });
  const sentEl = document.querySelector(`.sent-block[data-p="${pIdx}"][data-s="${sIdx}"]`);
  if (sentEl) sentEl.classList.add("is-pdf-synced");

  const a = state.article;
  if (!a || !a.has_book_file || !state.pdfSplitOpen) return;
  const para = a.paragraphs?.[pIdx];
  const sent = para?.sentences?.[sIdx];
  const loc = para?.pdf_loc;
  if (!loc || !loc.p) return;

  loadPdfPage(loc.p, loc.b ? [loc.b] : []);
  if (!sent || !sent.orig) return;
  const seq = ++state.pdfLocateSeq;
  try {
    const res = await api(`/api/books/${encodeURIComponent(a.book_id)}/locate`, {
      method: "POST",
      body: JSON.stringify({
        page: loc.p,
        query: sent.orig,
        clip: loc.b || null,
      }),
    });
    if (seq === state.pdfLocateSeq && state.pdfPage === loc.p && res.rects?.length) {
      drawPdfHighlights(res.rects);
    }
  } catch (_) {
    // Keep paragraph-level highlight as fallback
  }
}


export function bindPdfEvents() {
$("btn-pdf-split").addEventListener("click", () => {
  state.pdfSplitOpen = !state.pdfSplitOpen;
  localStorage.setItem("yomu_pdf_split", state.pdfSplitOpen ? "on" : "off");
  actions.updateControlButtons?.();
  syncPdfLayout();
});

$("btn-pdf-close").addEventListener("click", () => {
  state.pdfSplitOpen = false;
  localStorage.setItem("yomu_pdf_split", "off");
  actions.updateControlButtons?.();
  syncPdfLayout();
});

$("btn-pdf-collapse")?.addEventListener("click", () => {
  const pane = $("pdf-pane");
  if (!pane) return;
  const collapsed = pane.classList.toggle("is-collapsed");
  $("btn-pdf-collapse").textContent = collapsed ? "展开" : "收起";
});

$("btn-pdf-prev").addEventListener("click", () => {
  if (state.pdfPage > 1) loadPdfPage(state.pdfPage - 1, []);
});

$("btn-pdf-next").addEventListener("click", () => {
  loadPdfPage(state.pdfPage + 1, []);
});

$("pdf-page-img").addEventListener("click", (e) => {
  const a = state.article;
  if (!a || !state.pdfSplitOpen) return;
  const img = $("pdf-page-img");
  const rect = img.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const nx = (e.clientX - rect.left) / rect.width;
  const ny = (e.clientY - rect.top) / rect.height;

  const paras = a.paragraphs || [];
  let bestIdx = -1;
  let bestDist = Infinity;
  paras.forEach((pr, idx) => {
    const loc = pr.pdf_loc;
    if (!loc || loc.p !== state.pdfPage || !Array.isArray(loc.b) || loc.b.length !== 4) return;
    const [x0, y0, x1, y1] = loc.b;
    if (nx >= x0 - 0.015 && nx <= x1 + 0.015 && ny >= y0 - 0.015 && ny <= y1 + 0.015) {
      bestIdx = idx;
      bestDist = -1;
      return;
    }
    if (bestDist < 0) return;
    const dx = nx < x0 ? x0 - nx : nx > x1 ? nx - x1 : 0;
    const dy = ny < y0 ? y0 - ny : ny > y1 ? ny - y1 : 0;
    const d = dy * 2 + dx;
    if (d < bestDist) {
      bestDist = d;
      bestIdx = idx;
    }
  });

  if (bestIdx < 0) {
    showToast("当前页暂无对应的本章节段落", "info");
    return;
  }
  const targetPara = paras[bestIdx];
  if (targetPara.pdf_loc?.b) {
    drawPdfHighlights([targetPara.pdf_loc.b]);
  }
  document.querySelectorAll(".sent-block.is-pdf-synced").forEach((el) => {
    el.classList.remove("is-pdf-synced");
  });
  const paraEl = document.querySelector(`.para-block[data-p-idx="${bestIdx}"]`);
  const firstSent = paraEl?.querySelector(".sent-block");
  if (firstSent) {
    firstSent.classList.add("is-pdf-synced");
    firstSent.scrollIntoView({ behavior: "smooth", block: "center" });
  } else if (paraEl) {
    paraEl.scrollIntoView({ behavior: "smooth", block: "center" });
  }
});

}
