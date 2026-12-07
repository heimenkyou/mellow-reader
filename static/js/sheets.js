import { state, $, actions, SPEAKER_SVG, showToast, withBtnLoading, api, escapeHtml, hasKanji, buildRubyHtml, isKnownToken } from "./state.js";
import { speak } from "./tts.js";


function showSheet(html) {
  $("sheet-body").innerHTML = html;
  $("sheet-backdrop").classList.remove("hidden");
  $("word-sheet").classList.remove("hidden");
}

export function closeSheet() {
  $("sheet-backdrop").classList.add("hidden");
  $("word-sheet").classList.add("hidden");
  if (state.activeTokenEl) {
    state.activeTokenEl.classList.remove("is-active");
    state.activeTokenEl = null;
  }
}

function collectRelatedLookups(tok, loc) {
  const subs = Array.isArray(tok.subs)
    ? tok.subs.map((s) => ({ ...s, _source: "sub" }))
    : [];
  if (!loc || !state.article) return subs;
  const sent = state.article.paragraphs?.[loc.p]?.sentences?.[loc.s];
  const spanLookups = Array.isArray(sent?.lookups) ? sent.lookups : [];
  if (!spanLookups.length) return subs;

  // Find character range [tStart, tEnd) of this token
  let cursor = 0;
  let tStart = 0;
  let tEnd = 0;
  (sent.tk || []).forEach((item, idx) => {
    const s = typeof item === "string" ? item : item.t || "";
    if (idx === loc.t) {
      tStart = cursor;
      tEnd = cursor + s.length;
    }
    cursor += s.length;
  });
  const seen = new Set(subs.map((x) => x.t));
  spanLookups.forEach((lk) => {
    if (lk.end > tStart && lk.start < tEnd && !seen.has(lk.t)) {
      seen.add(lk.t);
      subs.push({ ...lk, _source: "span" });
    }
  });
  return subs;
}

export async function reparseParagraph(articleId, paraIdx, btn = null) {
  if (!state.hasApiKey) {
    showToast("请先在设置中填写 AI API Key", "warn");
    actions.openSettingsModal();
    return;
  }
  const run = async () => {
    try {
      await api(`/api/articles/${articleId}/reparse_para`, {
        method: "POST",
        body: JSON.stringify({ para_idx: paraIdx }),
      });
      showToast(`已提交第 ${paraIdx + 1} 段重新解析`, "success");
      actions.openArticle(articleId);
    } catch (err) {
      showToast(err.message, "error");
    }
  };
  if (btn) return withBtnLoading(btn, "提交中…", run);
  return run();
}

async function saveTokenToVocab(tok, sentenceOrig, article) {
  return api("/api/vocab", {
    method: "POST",
    body: JSON.stringify({
      lang: article.lang,
      word: tok.t,
      base_form: tok.b || "",
      reading: tok.r || "",
      pitch: tok.p || "",
      pos: tok.pos || "",
      meaning: tok.m || "",
      origin: tok.o || "",
      context_sentence: sentenceOrig,
      article_id: article.id,
    }),
  });
}

async function lookupTokenAtLoc(article, loc, sentenceOrig, selMeta) {
  const res = await api("/api/lookup", {
    method: "POST",
    body: JSON.stringify({
      article_id: article.id,
      para_idx: loc.p,
      sent_idx: loc.s,
      token_idx: loc.t,
    }),
  });
  article.paragraphs[loc.p].sentences[loc.s].tk[loc.t] = res.token;
  actions.fetchAndRenderArticle(article.id, true);
  actions.loadArticles();
  renderTokenCard(res.token, sentenceOrig, loc, selMeta);
  return res.token;
}

export function renderTokenCard(tok, sentenceOrig, loc, selMeta = null) {
  const a = state.article;
  const known = isKnownToken(tok);
  const wordKey = tok.b || tok.t;
  const tags = [
    tok.pos ? `<span class="badge">${escapeHtml(tok.pos)}</span>` : "",
    tok.p ? `<span class="badge">${escapeHtml(tok.p)}</span>` : "",
    tok.b ? `<span class="badge">原型: ${escapeHtml(tok.b)}</span>` : "",
    tok.o ? `<span class="badge">原词: ${escapeHtml(tok.o)}</span>` : "",
  ]
    .filter(Boolean)
    .join("");

  const meaningHtml = tok.m
    ? `<div class="sheet-meaning">${escapeHtml(tok.m)}</div>`
    : `<div class="sheet-meaning muted">AI 预处理未标注此词，可点击下方按钮结合当前语境即时查询。</div>`;

  const relatedLookups = collectRelatedLookups(tok, loc);
  const subsHtml = relatedLookups.length
    ? `
    <div class="sub-lookups">
      <div class="sub-lookups-title">词内拆分 / 关联划词</div>
      ${relatedLookups
        .map(
          (sub, idx) => `
        <div class="sub-lookup-item" data-sub-idx="${idx}">
          <div class="sub-lookup-head">
            <div>
              <span class="sub-lookup-word">${escapeHtml(sub.t)}</span>
              ${sub.r ? `<span class="sheet-reading">${escapeHtml(sub.r)}</span>` : ""}
              ${sub.pos ? `<span class="badge">${escapeHtml(sub.pos)}</span>` : ""}
            </div>
            <button class="small-btn btn-sub-speak" data-sub-idx="${idx}" style="display:inline-flex;align-items:center;">${SPEAKER_SVG}</button>
          </div>
          <div style="font-size:14px;">${escapeHtml(sub.m || "")}</div>
          <div class="sub-lookup-actions">
            <button class="small-btn btn-sub-vocab" data-sub-idx="${idx}">+ 生词本</button>
            ${loc ? `<button class="small-btn btn-sub-retry" data-sub-idx="${idx}">↻ 重查</button>` : ""}
          </div>
        </div>`
        )
        .join("")}
    </div>`
    : "";

  const selHintHtml =
    selMeta?.mode === "sub" && selMeta.parent_t
      ? `<div class="sel-hint">已保留原短语「${escapeHtml(selMeta.parent_t)}」的注释，本次划词已关联保存在该短语下。</div>`
      : selMeta?.mode === "span"
      ? `<div class="sel-hint">已保留原文已有短语注释，本次跨词划词已关联保存。</div>`
      : "";

  showSheet(`
    <div class="sheet-word-head">
      <div>
        <span class="sheet-word-main">${escapeHtml(tok.t)}</span>
        ${tok.r ? `<span class="sheet-reading">${escapeHtml(tok.r)}</span>` : ""}
      </div>
      <button id="sheet-speak" class="pill-btn" style="display:inline-flex;align-items:center;gap:5px;">${SPEAKER_SVG}<span>发音</span></button>
    </div>
    ${tags ? `<div class="sheet-tags">${tags}</div>` : ""}
    ${meaningHtml}
    <div class="sheet-actions">
      ${!tok.m && loc ? `<button id="sheet-ai-lookup" class="primary-btn">AI 临查此词</button>` : ""}
      ${tok.m && (loc || selMeta) ? `<button id="sheet-retry-lookup" class="pill-btn">↻ 重新查询</button>` : ""}
      ${tok.m ? `<button id="sheet-add-vocab" class="primary-btn">+ 加入生词本</button>` : ""}
      <button id="sheet-toggle-known" class="pill-btn">${known ? "取消熟词标记" : "我已认识"}</button>
    </div>
    ${selHintHtml}
    ${loc ? `<div style="margin-top:10px;"><button id="sheet-open-grammar" class="small-btn" style="color:var(--accent);border-color:rgba(61,122,90,0.35);">✨ 没看懂整句？查看语法解析 →</button></div>` : ""}
    ${subsHtml}
  `);

  $("sheet-speak").addEventListener("click", () => speak(tok.t, a.lang));
  if (loc) {
    $("sheet-open-grammar")?.addEventListener("click", () => openGrammarSheet(loc.p, loc.s));
  }

  const lookupBtn = $("sheet-ai-lookup");
  if (lookupBtn && loc) {
    lookupBtn.addEventListener("click", () =>
      withBtnLoading(lookupBtn, "查询中...", async () => {
        try {
          await lookupTokenAtLoc(a, loc, sentenceOrig, selMeta);
        } catch (err) {
          showToast(err.message, "error");
        }
      })
    );
  }

  const retryBtn = $("sheet-retry-lookup");
  if (retryBtn) {
    retryBtn.addEventListener("click", () =>
      withBtnLoading(retryBtn, "重查中...", async () => {
        try {
          if (loc) {
            await lookupTokenAtLoc(a, loc, sentenceOrig, selMeta);
          } else if (selMeta?.payload) {
            const res = await api("/api/lookup_selection", {
              method: "POST",
              body: JSON.stringify(selMeta.payload),
            });
            actions.fetchAndRenderArticle(a.id, true);
            renderTokenCard(res.token, res.sentence, loc, selMeta);
          }
          showToast("已重新查询", "success");
        } catch (err) {
          showToast(err.message, "error");
        }
      })
    );
  }

  // Bind sub-lookup actions
  $("sheet-body").querySelectorAll(".btn-sub-speak").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sub = relatedLookups[Number(btn.dataset.subIdx)];
      if (sub) speak(sub.t, a.lang);
    });
  });
  $("sheet-body").querySelectorAll(".btn-sub-vocab").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const sub = relatedLookups[Number(btn.dataset.subIdx)];
      if (!sub) return;
      await saveTokenToVocab(sub, sentenceOrig, a);
      btn.textContent = "已加入 ✓";
      btn.disabled = true;
    });
  });
  $("sheet-body").querySelectorAll(".btn-sub-retry").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!loc) return;
      const sub = relatedLookups[Number(btn.dataset.subIdx)];
      if (!sub) return;
      btn.disabled = true;
      btn.textContent = "重查中...";
      try {
        await api("/api/lookup_selection", {
          method: "POST",
          body: JSON.stringify({
            article_id: a.id,
            para_idx: loc.p,
            sent_idx: loc.s,
            text: sub.t,
          }),
        });
        await actions.fetchAndRenderArticle(a.id, true);
        openTokenSheet(loc.p, loc.s, loc.t);
        showToast(`已重查「${sub.t}」`, "success");
      } catch (err) {
        showToast(err.message, "error");
        btn.disabled = false;
        btn.textContent = "↻ 重查";
      }
    });
  });

  const vocabBtn = $("sheet-add-vocab");
  if (vocabBtn) {
    vocabBtn.addEventListener("click", async () => {
      await saveTokenToVocab(tok, sentenceOrig, a);
      vocabBtn.textContent = "已加入生词本 ✓";
      vocabBtn.disabled = true;
    });
  }

  $("sheet-toggle-known").addEventListener("click", async () => {
    const method = known ? "DELETE" : "POST";
    const res = await api("/api/known", {
      method,
      body: JSON.stringify({ lang: a.lang, word: wordKey }),
    });
    state.knownSet = new Set(res.known_words || []);
    actions.renderReader();
    closeSheet();
  });
}

export function openTokenSheet(p, s, t) {
  const sent = state.article.paragraphs[p].sentences[s];
  const raw = sent.tk[t];
  const tok = typeof raw === "string" ? { t: raw } : raw;
  renderTokenCard(tok, sent.orig, { p, s, t });
}

function highlightGrammarSpans(orig, items) {
  if (!items || !items.length) return escapeHtml(orig);
  const ranges = [];
  items.forEach((g, idx) => {
    if (!g.span) return;
    const pos = orig.indexOf(g.span);
    if (pos === -1) return;
    const end = pos + g.span.length;
    if (!ranges.some((r) => pos < r.end && end > r.start)) {
      ranges.push({ start: pos, end, idx });
    }
  });
  ranges.sort((a, b) => a.start - b.start);
  let html = "";
  let cursor = 0;
  for (const r of ranges) {
    if (r.start > cursor) html += escapeHtml(orig.slice(cursor, r.start));
    const c = `g-c${r.idx % 6}`;
    html += `<span class="g-span ${c}" data-gidx="${r.idx}"><span class="g-badge ${c}">${r.idx + 1}</span>${escapeHtml(orig.slice(r.start, r.end))}</span>`;
    cursor = r.end;
  }
  if (cursor < orig.length) html += escapeHtml(orig.slice(cursor));
  return html;
}

export async function openGrammarSheet(p, s) {
  const a = state.article;
  const sent = a.paragraphs[p].sentences[s];
  showSheet(`
    <div class="sheet-word-head">
      <strong>整句解析</strong>
      <div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;">
        <button id="sheet-retry-grammar" class="small-btn">↻ 重新分析语法</button>
        <button id="sheet-reparse-para" class="small-btn">↻ 重新解析本段</button>
        <button id="sheet-sent-speak" class="pill-btn" style="display:inline-flex;align-items:center;gap:5px;">${SPEAKER_SVG}<span>朗读</span></button>
      </div>
    </div>
    <div id="grammar-sent-box" style="margin-bottom:10px;font-size:17px;line-height:1.75;">${escapeHtml(sent.orig)}</div>
    ${sent.tr ? `<div class="muted" style="margin-bottom:12px;">${escapeHtml(sent.tr)}</div>` : ""}
    <div id="grammar-box" class="muted">AI 语法分析中...</div>
  `);
  $("sheet-sent-speak").addEventListener("click", () => speak(sent.orig, a.lang));
  $("sheet-reparse-para").addEventListener("click", () => {
    closeSheet();
    reparseParagraph(a.id, p);
  });

  const loadGrammar = async (force = false) => {
    const retryBtn = $("sheet-retry-grammar");
    if (retryBtn) {
      retryBtn.disabled = true;
      retryBtn.textContent = force ? "重新分析中..." : "分析中...";
    }
    if (force) {
      $("grammar-box").innerHTML = `<div class="muted">AI 正在重新分析语法...</div>`;
    }
    try {
      const res = await api("/api/grammar", {
        method: "POST",
        body: JSON.stringify({ article_id: a.id, para_idx: p, sent_idx: s, force }),
      });
      sent.grammar = res.grammar;
      const items = res.grammar || [];
      $("grammar-sent-box").innerHTML = highlightGrammarSpans(sent.orig, items);
      $("grammar-box").innerHTML = items.length
        ? items
            .map((g, idx) => {
              const c = `g-c${idx % 6}`;
              return `
            <div class="grammar-item" data-gidx="${idx}">
              <div class="grammar-pat"><span class="g-badge ${c}">${idx + 1}</span>${escapeHtml(g.pattern)} ${g.level ? `<span class="badge">${escapeHtml(g.level)}</span>` : ""}</div>
              <div>${escapeHtml(g.meaning)}</div>
              <div class="grammar-note">${escapeHtml(g.note)}</div>
            </div>`;
            })
            .join("")
        : `<div class="muted">未提取到特殊句型。</div>`;

      const focusGrammar = (idx) => {
        $("grammar-box").querySelectorAll(".grammar-item").forEach((el) => {
          const match = Number(el.dataset.gidx) === idx;
          el.classList.toggle("active", match);
          if (match) el.scrollIntoView({ behavior: "smooth", block: "nearest" });
        });
      };
      $("grammar-sent-box").querySelectorAll(".g-span").forEach((el) => {
        el.addEventListener("click", () => focusGrammar(Number(el.dataset.gidx)));
      });
      $("grammar-box").querySelectorAll(".grammar-item").forEach((el) => {
        el.addEventListener("click", () => focusGrammar(Number(el.dataset.gidx)));
      });
      actions.fetchAndRenderArticle(a.id, true);
      actions.loadArticles();
      if (force) showToast("语法已重新分析", "success");
    } catch (err) {
      $("grammar-box").textContent = err.message;
    } finally {
      if (retryBtn) {
        retryBtn.disabled = false;
        retryBtn.textContent = "↻ 重新分析语法";
      }
    }
  };

  $("sheet-retry-grammar").addEventListener("click", () => loadGrammar(true));
  loadGrammar(false);
}


export function bindSheetEvents() {
$("sheet-backdrop").addEventListener("click", closeSheet);

}
