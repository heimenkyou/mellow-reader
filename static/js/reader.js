import { state, $, actions, SPEAKER_SVG, showToast, api, escapeHtml, hasKanji, buildRubyHtml } from "./state.js";
import { highlightSpeakingSentence, jumpReadAllTo, speak, stopReadAll } from "./tts.js";
import { syncPdfLayout, syncPdfToSentence } from "./pdf_sync.js";
import { openTokenSheet, openGrammarSheet } from "./sheets.js";


export async function openArticle(id, { pushUrl = true } = {}) {
  if (state.article?.id !== id && state.tts.active) {
    stopReadAll();
  }
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  await fetchAndRenderArticle(id);
  if (state.article && state.article.id === id && pushUrl) {
    const url = new URL(window.location.href);
    if (url.searchParams.get("article") !== String(id)) {
      url.searchParams.set("article", String(id));
      window.history.pushState({ articleId: id }, "", url);
    }
  }
  actions.loadArticles();
  if (state.article && state.article.status === "parsing") {
    startPolling(id);
  }
}

export function startPolling(id) {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = setInterval(async () => {
    await fetchAndRenderArticle(id, true);
    if (!state.article || state.article.status !== "parsing") {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
      actions.loadArticles();
    }
  }, 1200);
}

export async function fetchAndRenderArticle(id, silent = false) {
  try {
    const article = await api(`/api/articles/${id}`);
    state.article = article;
    state.knownSet = new Set(article.known_words || []);
    $("empty-state").classList.add("hidden");
    $("reader-area").classList.remove("hidden");
    $("reader-controls").style.display = "flex";
    $("top-title").textContent = article.title;

    if (!$("modal-info").classList.contains("hidden")) {
      actions.populateInfoModal(article, false);
    }

    updateControlButtons();
    renderReader();
    syncPdfLayout();
  } catch (err) {
    if (!silent) showToast(err.message, "error");
  }
}

export function updateControlButtons() {
  const fLabels = { all: "注音·全", target: "注音·生", off: "注音·关" };
  const btnF = $("btn-furigana");
  btnF.style.display = state.article?.lang === "en" ? "none" : "";
  btnF.textContent = fLabels[state.furiganaMode];
  btnF.classList.toggle("active", state.furiganaMode !== "off");

  const btnT = $("btn-trans");
  btnT.textContent = state.showTrans ? "译文" : "译文·关";
  btnT.classList.toggle("active", state.showTrans);

  const btnPdf = $("btn-pdf-split");
  if (btnPdf) {
    const hasBook = Boolean(state.article?.has_book_file);
    btnPdf.classList.toggle("hidden", !hasBook);
    btnPdf.classList.toggle("active", hasBook && state.pdfSplitOpen);
    btnPdf.textContent = state.pdfSplitOpen ? "📄 对照·开" : "📄 对照";
  }
}

function isKnownToken(tok) {
  if (!tok || typeof tok === "string") return false;
  return state.knownSet.has(tok.t) || (tok.b && state.knownSet.has(tok.b));
}

function buildParagraphHtml(a, para, pIdx) {
  const sentsHtml = (para.sentences || [])
    .map((sent, sIdx) => {
      const tokensHtml = (sent.tk || [])
        .map((tok, tIdx) => {
          if (typeof tok === "string") {
            if (!tok.trim()) return escapeHtml(tok);
            return `<span class="tok" data-p="${pIdx}" data-s="${sIdx}" data-t="${tIdx}">${escapeHtml(tok)}</span>`;
          }
          const known = isKnownToken(tok);
          const isTarget = Boolean(tok.m) && !known;
          let inner = escapeHtml(tok.t);

          // Above-word annotation: kanji furigana / Korean hanja (r) OR loanword origin (o)
          const validR =
            tok.r &&
            tok.r !== tok.t &&
            (a.lang !== "ja" || hasKanji(tok.t));
          const topAnno = (validR ? tok.r : "") || (a.lang !== "en" ? tok.o : "");
          if (a.lang !== "en" && topAnno) {
            const showRuby =
              state.furiganaMode === "all" ||
              (state.furiganaMode === "target" && isTarget);
            if (showRuby) inner = buildRubyHtml(tok.t, topAnno, a.lang);
          }

          const hasSubs = Array.isArray(tok.subs) && tok.subs.length > 0;
          const cls = [
            "tok",
            isTarget ? "is-target" : "",
            hasSubs ? "has-subs" : "",
          ]
            .filter(Boolean)
            .join(" ");
          return `<span class="${cls}" data-p="${pIdx}" data-s="${sIdx}" data-t="${tIdx}">${inner}</span>`;
        })
        .join("");

      const hasGrammar = Array.isArray(sent.grammar) && sent.grammar.length > 0;
      const grammarTag = hasGrammar
        ? `<span class="sent-grammar-tag has-grammar" data-p="${pIdx}" data-s="${sIdx}" title="已解析（点击查看）">语法解析 ✓</span>`
        : "";
      const trHtml =
        state.showTrans && sent.tr
          ? `<div class="sent-tr">${escapeHtml(sent.tr)}${grammarTag}</div>`
          : grammarTag
          ? `<div class="sent-tr">${grammarTag}</div>`
          : "";

      return `
        <div class="sent-block" data-p="${pIdx}" data-s="${sIdx}">
          <div class="sent-text">${tokensHtml}</div>
          ${trHtml}
          <div class="sent-tools">
            <button class="sent-tools-btn btn-sent-speak" title="朗读整句" data-p="${pIdx}" data-s="${sIdx}">${SPEAKER_SVG}<span>朗读</span></button>
            <button class="sent-tools-btn btn-sent-grammar ${hasGrammar ? "has-grammar" : ""}" title="${hasGrammar ? "已解析（点击查看）" : "语法解析"}" data-p="${pIdx}" data-s="${sIdx}">${hasGrammar ? "语法解析 ✓" : "✨ 语法解析"}</button>
            <button class="sent-tools-btn btn-reparse-para" title="重新解析本段" data-p="${pIdx}">↻ 重解析本段</button>
          </div>
        </div>
      `;
    })
    .join("");

  const pState =
    para.status === "error"
      ? "error"
      : para.status === "pending" && a.status === "parsing"
      ? "parsing"
      : para.status === "done"
      ? "done"
      : "draft";
  const pillHtml =
    pState === "parsing"
      ? `<span class="para-pill parsing">⏳ 第 ${pIdx + 1} 段 · AI 解析中…</span>`
      : pState === "error"
      ? `<span class="para-pill error">❌ 第 ${pIdx + 1} 段 · 解析失败</span>`
      : "";
  const topActionHtml =
    pState === "parsing"
      ? `<button class="small-btn" disabled>解析中…</button>`
      : pState === "error"
      ? `<button class="small-btn btn-reparse-para" data-p="${pIdx}">重试本段</button>`
      : "";

  return `
    <div class="para-block" data-p-idx="${pIdx}" data-status="${pState}">
      ${pillHtml || topActionHtml ? `<div class="para-head">${pillHtml || "<span></span>"}${topActionHtml}</div>` : ""}
      ${sentsHtml}
    </div>
  `;
}

export function renderReader() {
  const a = state.article;
  if (!a) return;

  const draftPanel = $("draft-panel");
  const banner = $("parse-banner");
  const cancelBtn = $("btn-cancel-parse");
  const retryBtn = $("btn-retry-parse");
  const fillEl = $("parse-progress-fill");

  const pct = a.total_paras ? Math.round((a.done_paras / a.total_paras) * 100) : 0;
  fillEl.style.width = `${pct}%`;

  if (a.status === "draft") {
    draftPanel.classList.remove("hidden");
    $("draft-criteria").value = a.criteria || "";
    banner.classList.add("hidden");
  } else if (a.status === "parsing") {
    draftPanel.classList.add("hidden");
    banner.classList.remove("hidden");
    cancelBtn.classList.remove("hidden");
    retryBtn.classList.add("hidden");
    $("parse-status-text").textContent = `⏳ 解析中 ${a.done_paras} / ${a.total_paras} 段 (${pct}%)`;
  } else if (a.status === "partial") {
    draftPanel.classList.add("hidden");
    banner.classList.remove("hidden");
    cancelBtn.classList.add("hidden");
    retryBtn.classList.remove("hidden");
    $("parse-status-text").textContent = `⚠️ 部分解析完成 (${a.done_paras} / ${a.total_paras} 段)，可重试失败段落`;
  } else {
    draftPanel.classList.add("hidden");
    banner.classList.add("hidden");
  }

  const container = $("reader-content");
  container.dataset.lang = a.lang;
  container.classList.toggle("no-furigana", state.furiganaMode === "off" || a.lang === "en");

  const paras = a.paragraphs || [];
  const existingBlocks = container.querySelectorAll(":scope > .para-block");
  const canIncremental =
    Number(container.dataset.renderedArticleId || 0) === a.id &&
    existingBlocks.length === paras.length;

  if (canIncremental) {
    // Anchor viewport to the first visible unchanged/stable sentence or paragraph
    let anchorEl = null;
    let anchorTop = 0;
    const allSents = container.querySelectorAll(".sent-block");
    for (const sb of allSents) {
      const r = sb.getBoundingClientRect();
      if (r.bottom > 70) {
        anchorEl = sb;
        anchorTop = r.top;
        break;
      }
    }

    const tmp = document.createElement("div");
    paras.forEach((para, pIdx) => {
      const oldBlock = existingBlocks[pIdx];
      const html = buildParagraphHtml(a, para, pIdx);
      if (oldBlock._lastHtml === html) return;
      tmp.innerHTML = html;
      const newBlock = tmp.firstElementChild;
      newBlock._lastHtml = html;
      if (anchorEl && oldBlock.contains(anchorEl)) {
        const sIdx = anchorEl.dataset.s;
        oldBlock.replaceWith(newBlock);
        bindReaderEvents(newBlock);
        anchorEl = newBlock.querySelector(`.sent-block[data-s="${sIdx}"]`) || newBlock;
      } else {
        oldBlock.replaceWith(newBlock);
        bindReaderEvents(newBlock);
      }
    });

    if (anchorEl && anchorEl.isConnected && window.scrollY > 40) {
      const delta = anchorEl.getBoundingClientRect().top - anchorTop;
      if (Math.abs(delta) > 1) {
        window.scrollBy(0, delta);
      }
    }
  } else {
    container.dataset.renderedArticleId = String(a.id);
    const htmlList = paras.map((para, pIdx) => buildParagraphHtml(a, para, pIdx));
    container.innerHTML = htmlList.join("");
    container.querySelectorAll(":scope > .para-block").forEach((blk, idx) => {
      blk._lastHtml = htmlList[idx];
    });
    bindReaderEvents(container);
  }

  if (state.tts.currentLoc) {
    highlightSpeakingSentence(state.tts.currentLoc, false);
  }
  if (!localStorage.getItem("yomu_seen_sent_tools")) {
    const blocks = Array.from(document.querySelectorAll("#reader-content .sent-block"));
    const firstReal =
      blocks.find((b) => (b.querySelector(".sent-text")?.textContent || "").trim().length > 4) ||
      blocks[0];
    if (firstReal) firstReal.classList.add("is-tools-open");
  }
}

export function bindReaderEvents(root = $("reader-content")) {
  const container = $("reader-content");
  const tip = $("hover-tip");
  const canHover = window.matchMedia("(hover: hover)").matches;

  root.querySelectorAll(".tok").forEach((el) => {
    el.addEventListener("click", (e) => {
      const sel = window.getSelection();
      if (sel && sel.toString().trim().length > 0) return;
      e.stopPropagation();
      tip.classList.add("hidden");
      const p = Number(el.dataset.p);
      const s = Number(el.dataset.s);
      const t = Number(el.dataset.t);
      if (state.activeTokenEl) state.activeTokenEl.classList.remove("is-active");
      state.activeTokenEl = el;
      el.classList.add("is-active");
      syncPdfToSentence(p, s);
      openTokenSheet(p, s, t);
    });

    if (canHover) {
      el.addEventListener("mouseenter", () => {
        const p = Number(el.dataset.p);
        const s = Number(el.dataset.s);
        const t = Number(el.dataset.t);
        const tok = state.article?.paragraphs?.[p]?.sentences?.[s]?.tk?.[t];
        if (!tok || typeof tok === "string" || !tok.m) return;
        const rect = el.getBoundingClientRect();
        tip.innerHTML = `
          <div class="tip-head">${escapeHtml(tok.t)} ${tok.r ? `(${escapeHtml(tok.r)})` : ""} ${escapeHtml(tok.p || "")}</div>
          <div class="tip-sub">${tok.pos ? `[${escapeHtml(tok.pos)}] ` : ""}${escapeHtml(tok.m)}</div>
        `;
        tip.classList.remove("hidden");
        const top = Math.max(8, rect.top - tip.offsetHeight - 8);
        const left = Math.min(window.innerWidth - tip.offsetWidth - 12, Math.max(12, rect.left));
        tip.style.top = `${top}px`;
        tip.style.left = `${left}px`;
      });
      el.addEventListener("mouseleave", () => tip.classList.add("hidden"));
    }
  });

  root.querySelectorAll(".btn-sent-speak").forEach((btn) => {
    btn.addEventListener("click", () => {
      const p = Number(btn.dataset.p);
      const s = Number(btn.dataset.s);
      if (state.tts.active && jumpReadAllTo(p, s)) return;
      const sent = state.article.paragraphs[p].sentences[s];
      speak(sent.orig, state.article.lang, { loc: { p, s } });
    });
  });

  root.querySelectorAll(".btn-sent-grammar, .sent-grammar-tag").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openGrammarSheet(Number(btn.dataset.p), Number(btn.dataset.s));
    });
  });

  root.querySelectorAll(".sent-tools-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      localStorage.setItem("yomu_seen_sent_tools", "1");
    });
  });

  const activateBlockTools = (block) => {
    if (!block) return;
    container.querySelectorAll(".sent-block.is-tools-open").forEach((b) => {
      if (b !== block) b.classList.remove("is-tools-open");
    });
    block.classList.add("is-tools-open");
  };

  root.querySelectorAll(".sent-block").forEach((block) => {
    // Touching or swiping past a sentence reveals its pre-reserved bottom bar with zero layout shift
    block.addEventListener(
      "touchstart",
      () => activateBlockTools(block),
      { passive: true }
    );
    block.addEventListener("click", (e) => {
      syncPdfToSentence(Number(block.dataset.p), Number(block.dataset.s));
      if (e.target.closest(".tok, .sent-tools-btn, .sent-grammar-tag")) return;
      const wasOpen = block.classList.contains("is-tools-open");
      container.querySelectorAll(".sent-block.is-tools-open").forEach((b) => {
        b.classList.remove("is-tools-open");
      });
      if (!wasOpen) block.classList.add("is-tools-open");
    });
  });

  root.querySelectorAll(".btn-reparse-para").forEach((btn) => {
    btn.addEventListener("click", () =>
      reparseParagraph(state.article.id, Number(btn.dataset.p), btn)
    );
  });

  let pressTimer = null;
  root.querySelectorAll(".sent-text").forEach((el) => {
    el.addEventListener("touchstart", () => {
      const block = el.closest(".sent-block");
      pressTimer = setTimeout(() => {
        const sel = window.getSelection();
        if (sel && sel.toString().trim()) return;
        openGrammarSheet(Number(block.dataset.p), Number(block.dataset.s));
      }, 600);
    }, { passive: true });
    el.addEventListener("touchend", () => clearTimeout(pressTimer));
    el.addEventListener("touchmove", () => clearTimeout(pressTimer));
  });
}

// ---------- Text Selection (划词查词) ----------

function checkTextSelection() {
  const selBtn = $("sel-btn");
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !state.article) {
    selBtn.classList.add("hidden");
    state.selPayload = null;
    return;
  }
  const text = sel.toString().trim();
  if (!text || text.length > 80) {
    selBtn.classList.add("hidden");
    return;
  }
  const anchorEl = sel.anchorNode?.nodeType === 3 ? sel.anchorNode.parentElement : sel.anchorNode;
  const sentBlock = anchorEl?.closest?.(".sent-block");
  if (!sentBlock || !sentBlock.closest("#reader-content")) {
    selBtn.classList.add("hidden");
    return;
  }
  const range = sel.getRangeAt(0);
  const rect = range.getBoundingClientRect();
  state.selPayload = {
    article_id: state.article.id,
    para_idx: Number(sentBlock.dataset.p),
    sent_idx: Number(sentBlock.dataset.s),
    text,
  };
  const label = text.length > 14 ? text.slice(0, 14) + "..." : text;
  selBtn.textContent = `🔍 查选词「${label}」`;
  selBtn.classList.remove("hidden");

  const isMobile =
    window.matchMedia("(pointer: coarse)").matches || window.innerWidth <= 640;
  if (isMobile) {
    // On mobile, native OS copy/search menu sits right above/below the selection.
    // Place our button at the bottom thumb zone (or below topbar if selection is near bottom).
    selBtn.classList.add("is-mobile");
    selBtn.style.left = "50%";
    selBtn.style.transform = "translateX(-50%)";
    if (rect.bottom > window.innerHeight - 110) {
      selBtn.style.top = "62px";
      selBtn.style.bottom = "auto";
    } else {
      selBtn.style.top = "auto";
      selBtn.style.bottom = "calc(20px + env(safe-area-inset-bottom, 0px))";
    }
  } else {
    selBtn.classList.remove("is-mobile");
    selBtn.style.transform = "";
    selBtn.style.bottom = "auto";
    const top = rect.top < 56 ? rect.bottom + 8 : rect.top - 42;
    const left = Math.min(
      window.innerWidth - selBtn.offsetWidth - 12,
      Math.max(12, rect.left)
    );
    selBtn.style.top = `${top}px`;
    selBtn.style.left = `${left}px`;
  }
}


export function bindSelectionEvents() {
document.addEventListener("mouseup", () => setTimeout(checkTextSelection, 20));
document.addEventListener("selectionchange", () => setTimeout(checkTextSelection, 80));

$("sel-btn").addEventListener("mousedown", (e) => {
  e.preventDefault();
  e.stopPropagation();
});

$("sel-btn").addEventListener("click", async (e) => {
  e.stopPropagation();
  const payload = state.selPayload;
  if (!payload) return;
  $("sel-btn").classList.add("hidden");
  window.getSelection()?.removeAllRanges();
  showSheet(`<div class="muted">AI 正在查询「${escapeHtml(payload.text)}」...</div>`);
  try {
    const res = await api("/api/lookup_selection", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    const loc =
      res.mode === "replace" && res.token_idx != null
        ? { p: payload.para_idx, s: payload.sent_idx, t: res.token_idx }
        : null;
    const selMeta = { payload, mode: res.mode, parent_t: res.parent_t };
    renderTokenCard(res.token, res.sentence, loc, selMeta);
    fetchAndRenderArticle(state.article.id, true);
    actions.loadArticles();
  } catch (err) {
    showSheet(`<div class="auth-err">${escapeHtml(err.message)}</div>`);
  }
});

}

export function bindReaderToggleEvents() {
$("btn-furigana").addEventListener("click", () => {
  const order = ["all", "target", "off"];
  state.furiganaMode = order[(order.indexOf(state.furiganaMode) + 1) % order.length];
  localStorage.setItem("yomu_furigana", state.furiganaMode);
  updateControlButtons();
  renderReader();
});

$("btn-trans").addEventListener("click", () => {
  state.showTrans = !state.showTrans;
  localStorage.setItem("yomu_trans", state.showTrans ? "on" : "off");
  updateControlButtons();
  renderReader();
});

}

actions.openArticle = openArticle;
actions.fetchAndRenderArticle = fetchAndRenderArticle;
actions.renderReader = renderReader;
