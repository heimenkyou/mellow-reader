import { state, $, actions, showToast, confirmDialog, withBtnLoading, api, escapeHtml, detectLangClient, langLabel } from "./state.js";


export async function loadVocab() {
  const res = await api("/api/vocab");
  const items = res.vocab || [];
  const list = $("vocab-list");
  if (!items.length) {
    list.innerHTML = `<div class="muted" style="text-align:center;padding:30px 0;">生词本还是空的，阅读时点击词卡即可收藏。</div>`;
    return;
  }
  list.innerHTML = items
    .map(
      (v) => `
      <div class="vocab-card">
        <div>
          <div>
            <strong>${escapeHtml(v.word)}</strong>
            ${v.reading ? `<span class="sheet-reading">${escapeHtml(v.reading)}</span>` : ""}
            ${v.pitch ? `<span class="badge">${escapeHtml(v.pitch)}</span>` : ""}
            ${v.pos ? `<span class="badge">${escapeHtml(v.pos)}</span>` : ""}
          </div>
          <div style="margin:4px 0;">${escapeHtml(v.meaning)}</div>
          ${v.context_sentence ? `<div class="muted">${escapeHtml(v.context_sentence)}</div>` : ""}
        </div>
        <button class="small-btn btn-del-vocab" data-id="${v.id}">移除</button>
      </div>`
    )
    .join("");
  list.querySelectorAll(".btn-del-vocab").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await api(`/api/vocab/${btn.dataset.id}`, { method: "DELETE" });
      loadVocab();
    });
  });
}


export function populateInfoModal(a, resetCriteria = true) {
  if (!a) return;
  const totalTok = (a.prompt_tokens || 0) + (a.completion_tokens || 0);
  $("info-stats").innerHTML = `
    <span class="badge ${a.lang}">${langLabel(a.lang)}</span>
    <span class="badge">段落 ${a.done_paras}/${a.total_paras}</span>
    <span class="badge">输入 ${a.prompt_tokens || 0} / 缓存 ${a.cached_tokens || 0} / 输出 ${a.completion_tokens || 0}</span>
    <span class="badge">总计 ${totalTok.toLocaleString()} tok · ¥${Number(a.cost_rmb || 0).toFixed(4)}</span>
  `;
  if (resetCriteria) {
    $("info-criteria").value = a.criteria || "";
    if ($("info-raw-text")) $("info-raw-text").value = a.raw_text || "";
  }
  const logsEl = $("info-logs");
  logsEl.textContent = (a.logs || []).join("\n") || "暂无运行日志";
  logsEl.scrollTop = logsEl.scrollHeight;
}

export function openInfoModal() {
  if (!state.article) return;
  populateInfoModal(state.article, true);
  $("modal-info").classList.remove("hidden");
}

$("btn-copy-raw").addEventListener("click", async () => {
  const raw = state.article?.raw_text || "";
  if (!raw) return showToast("暂无原文可复制", "warn");
  try {
    await navigator.clipboard.writeText(raw);
    showToast("已复制文章原文到剪贴板", "success");
  } catch (_) {
    const ta = $("info-raw-text");
    if (ta) {
      ta.closest("details").open = true;
      ta.select();
      showToast("已展开原文，请手动全选复制", "info");
    }
  }
});

async function loadOfflineChunks(chunkSize = 0) {
  if (!state.article) return;
  $("offline-prompt-preview").value = "正在生成提示词...";
  try {
    const res = await api(`/api/articles/${state.article.id}/export_prompt?chunk_size=${chunkSize}`);
    state.offlineChunks = res.chunks || [];
    const sel = $("offline-chunk-select");
    sel.innerHTML = state.offlineChunks
      .map((c, idx) => `<option value="${idx}">${escapeHtml(c.label)}</option>`)
      .join("");
    sel.value = "0";
    sel.classList.toggle("hidden", state.offlineChunks.length <= 1);
    $("offline-prompt-preview").value = state.offlineChunks[0]?.prompt || "";
  } catch (err) {
    showToast(err.message, "error");
  }
}

export async function openOfflineAiModal() {
  if (!state.article) return;
  $("modal-info").classList.add("hidden");
  $("offline-json-input").value = "";
  state.offlineChunkSize = 0;
  document.querySelectorAll(".offline-size-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.size === "0");
  });
  $("modal-offline-ai").classList.remove("hidden");
  await loadOfflineChunks(0);
}

document.querySelectorAll(".offline-size-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".offline-size-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.offlineChunkSize = Number(btn.dataset.size || 0);
    $("offline-json-input").value = "";
    loadOfflineChunks(state.offlineChunkSize);
  });
});

$("offline-chunk-select").addEventListener("change", () => {
  const idx = Number($("offline-chunk-select").value || 0);
  $("offline-prompt-preview").value = state.offlineChunks?.[idx]?.prompt || "";
  $("offline-json-input").value = "";
});

$("btn-copy-offline-prompt").addEventListener("click", async () => {
  const txt = $("offline-prompt-preview").value;
  if (!txt) return;
  try {
    await navigator.clipboard.writeText(txt);
    showToast("已复制完整提示词，去网页版 AI 发送即可", "success");
  } catch (_) {
    $("offline-prompt-preview").select();
    showToast("已全选提示词，请手动复制", "info");
  }
});

$("btn-import-offline-json").addEventListener("click", async () => {
  if (!state.article) return;
  const idx = Number($("offline-chunk-select").value || 0);
  const chunk = state.offlineChunks?.[idx];
  const jsonText = $("offline-json-input").value.trim();
  if (!chunk || !jsonText) return showToast("请先粘贴网页版 AI 返回的 JSON", "warn");
  await withBtnLoading($("btn-import-offline-json"), "导入中…", async () => {
    try {
      const res = await api(`/api/articles/${state.article.id}/import_json`, {
        method: "POST",
        body: JSON.stringify({
          start: chunk.start,
          end: chunk.end,
          json_text: jsonText,
        }),
      });
      await actions.fetchAndRenderArticle(state.article.id, true);
      await actions.loadArticles();
      showToast(`已导入 ${res.imported} 句解析结果`, "success");
      const nextIdx = idx + 1;
      if (nextIdx < state.offlineChunks.length) {
        $("offline-chunk-select").value = String(nextIdx);
        $("offline-prompt-preview").value = state.offlineChunks[nextIdx].prompt;
        $("offline-json-input").value = "";
        showToast(`已自动切换到下一批：${state.offlineChunks[nextIdx].label}`, "info");
      } else {
        $("modal-offline-ai").classList.add("hidden");
      }
    } catch (err) {
      showToast(err.message, "error");
    }
  });
});


export async function openSettingsModal() {
  const s = await api("/api/settings");
  state.hasApiKey = Boolean(s.has_api_key);
  state.defaultPrompts = s.default_prompts || {};
  $("api-key-warning").classList.toggle("hidden", state.hasApiKey);
  $("set-api-base").value = s.api_base || "";
  $("set-api-key").value = s.api_key || "";
  $("set-model").value = s.model || "";
  $("set-ja-criteria").value = s.ja_criteria || "";
  $("set-en-criteria").value = s.en_criteria || "";
  $("set-ko-criteria").value = s.ko_criteria || "";
  $("set-prompt-ja").value = s.prompt_ja || state.defaultPrompts.ja || "";
  $("set-prompt-en").value = s.prompt_en || state.defaultPrompts.en || "";
  $("set-prompt-ko").value = s.prompt_ko || state.defaultPrompts.ko || "";
  $("set-prompt-lookup").value = s.prompt_lookup || state.defaultPrompts.lookup || "";
  $("set-prompt-grammar").value = s.prompt_grammar || state.defaultPrompts.grammar || "";
  $("set-new-code").value = "";
  $("modal-settings").classList.remove("hidden");
}

document.querySelectorAll(".btn-reset-prompt").forEach((btn) => {
  btn.addEventListener("click", () => {
    const k = btn.dataset.key;
    const def = state.defaultPrompts[k];
    if (!def) return;
    $(`set-prompt-${k}`).value = def;
    showToast("已恢复默认提示词模板", "info");
  });
});

$("api-key-warning").addEventListener("click", openSettingsModal);
$("btn-settings").addEventListener("click", openSettingsModal);
$("btn-settings-m").addEventListener("click", () => {
  if (window.innerWidth <= 860) actions.toggleSidebar(false);
  openSettingsModal();
});

export function updateImportHint() {
  const val = $("inp-text").value.trim();
  if (!val) {
    $("lang-detect-hint").textContent = "支持日语、英语、韩语自动识别";
    return;
  }
  const lang = state.importLang === "auto" ? detectLangClient(val) : state.importLang;
  const prefix = state.importLang === "auto" ? "已识别" : "已指定";
  $("lang-detect-hint").textContent = `${prefix}：${langLabel(lang)} · 约 ${val.length} 字`;
}


export async function previewBookFile() {
  const file = state.bookImport.file;
  if (!file) return;
  const fd = new FormData();
  fd.append("file", file);
  fd.append("split_mode", state.bookImport.splitMode);
  fd.append("chunk_chars", String(state.bookImport.chunkChars));
  const resp = await fetch("/api/books/preview", { method: "POST", body: fd });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `书籍识别失败 (${resp.status})`);
  state.bookImport.preview = data;
  renderBookPreviewModal();
}

export function renderBookPreviewModal() {
  const p = state.bookImport.preview;
  if (!p) return;
  $("book-title-input").value = p.book_title || "";
  const tocTip = p.has_toc ? "检测到目录书签" : "无目录书签，已按字数切分";
  const modeLabel = p.split_mode_used === "toc" ? "按目录拆章" : `按字数切分 (约 ${state.bookImport.chunkChars} 字/章)`;
  $("book-meta-hint").textContent = `${langLabel(p.lang)} · 共 ${p.total_pages} 页 · ${tocTip} · 当前：${modeLabel}`;
  document.querySelectorAll(".book-split-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === (p.split_mode_used === "toc" ? "auto" : "chars"));
  });
  $("book-chunk-size").classList.toggle("hidden", p.split_mode_used === "toc");
  $("book-chapters-count").textContent = `已识别 ${p.chapters.length} 个部分（可勾选要导入的章节）`;
  const list = $("book-chapter-list");
  list.innerHTML = p.chapters
    .map(
      (ch) => `
        <label class="book-ch-row">
          <input type="checkbox" class="book-ch-check" value="${ch.chapter_idx}" checked />
          <span class="book-ch-title" title="${escapeHtml(ch.title)}">${ch.chapter_idx}. ${escapeHtml(ch.title)}</span>
          <span class="book-ch-meta">${ch.page_range ? `p.${ch.page_range} · ` : ""}${ch.char_count.toLocaleString()} 字</span>
        </label>
      `
    )
    .join("");
}


export async function submitImport(btn, autoParse) {
  const text = $("inp-text").value.trim();
  if (!text) return showToast("请粘贴文章正文", "warn");
  if (autoParse && !state.hasApiKey) {
    showToast("请先在设置中填写 AI API Key，或选择「仅保存草稿」", "warn");
    return openSettingsModal();
  }
  await withBtnLoading(btn, autoParse ? "提交中…" : "保存中…", async () => {
    try {
      const res = await api("/api/articles", {
        method: "POST",
        body: JSON.stringify({
          lang: state.importLang,
          title: $("inp-title").value.trim(),
          criteria: $("inp-criteria").value.trim(),
          text,
        }),
      });
      if (autoParse) {
        await api(`/api/articles/${res.id}/parse`, { method: "POST", body: JSON.stringify({}) });
      }
      $("modal-import").classList.add("hidden");
      showToast(autoParse ? "已保存并开始 AI 解析" : "已保存为草稿", "success");
      actions.openArticle(res.id);
      if (window.innerWidth <= 860) actions.toggleSidebar(false);
    } catch (err) {
      showToast(err.message, "error");
    }
  });
}

export function bindModalEvents() {
$("btn-vocab").addEventListener("click", () => {
  $("modal-vocab").classList.remove("hidden");
  loadVocab();
});
$("btn-vocab-m").addEventListener("click", () => {
  if (window.innerWidth <= 860) actions.toggleSidebar(false);
  $("modal-vocab").classList.remove("hidden");
  loadVocab();
});

$("btn-draft-offline").addEventListener("click", openOfflineAiModal);
$("btn-info-offline").addEventListener("click", openOfflineAiModal);

$("btn-article-info").addEventListener("click", openInfoModal);
$("btn-open-logs").addEventListener("click", openInfoModal);

$("btn-cancel-parse").addEventListener("click", async () => {
  if (!state.article) return;
  await withBtnLoading($("btn-cancel-parse"), "取消中…", async () => {
    await api(`/api/articles/${state.article.id}/cancel`, { method: "POST" });
    showToast("已取消解析", "info");
    actions.fetchAndRenderArticle(state.article.id, true);
    actions.loadArticles();
  });
});

$("btn-info-reparse").addEventListener("click", async () => {
  if (!state.article) return;
  if (!state.hasApiKey) {
    showToast("请先在设置中填写 AI API Key", "warn");
    openSettingsModal();
    return;
  }
  if (!(await confirmDialog("重新解析全文", "确定按此标注要求重新解析整篇文章吗？"))) return;
  const newCriteria = $("info-criteria").value.trim();
  $("modal-info").classList.add("hidden");
  await api(`/api/articles/${state.article.id}/reparse`, {
    method: "POST",
    body: JSON.stringify({ criteria: newCriteria }),
  });
  showToast("已开始重新解析全文", "success");
  actions.openArticle(state.article.id);
});

$("btn-start-parse").addEventListener("click", async () => {
  if (!state.article) return;
  if (!state.hasApiKey) {
    showToast("请先在设置中填写 AI API Key（默认支持阿里百炼 qwen3.7-flash）", "warn");
    openSettingsModal();
    return;
  }
  const btn = $("btn-start-parse");
  await withBtnLoading(btn, "提交中…", async () => {
    try {
      await api(`/api/articles/${state.article.id}/parse`, {
        method: "POST",
        body: JSON.stringify({ criteria: $("draft-criteria").value.trim() }),
      });
      actions.openArticle(state.article.id);
    } catch (err) {
      showToast(err.message, "error");
      if (err.code === "NO_API_KEY") openSettingsModal();
    }
  });
});

$("btn-retry-parse").addEventListener("click", async () => {
  if (!state.article) return;
  await api(`/api/articles/${state.article.id}/retry`, { method: "POST" });
  actions.openArticle(state.article.id);
});

document.querySelectorAll(".modal-close").forEach((btn) => {
  btn.addEventListener("click", () => $(btn.dataset.close).classList.add("hidden"));
});

$("btn-new-article").addEventListener("click", () => {
  $("inp-title").value = "";
  $("inp-criteria").value = "";
  $("inp-text").value = "";
  $("import-advanced").open = false;
  $("import-lang-wrap").classList.add("hidden");
  state.importLang = "auto";
  document.querySelectorAll("#import-lang-wrap .seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.lang === "auto");
  });
  updateImportHint();
  $("modal-import").classList.remove("hidden");
  setTimeout(() => $("inp-text").focus(), 40);
});

$("inp-text").addEventListener("input", updateImportHint);

$("btn-toggle-lang").addEventListener("click", () => {
  $("import-lang-wrap").classList.toggle("hidden");
});

$("btn-batch-files").addEventListener("click", () => {
  $("inp-batch-files").value = "";
  $("inp-batch-files").click();
});

$("inp-batch-files").addEventListener("change", async (e) => {
  const files = Array.from(e.target.files || []);
  if (!files.length) return;
  const btn = $("btn-batch-files");
  await withBtnLoading(btn, `导入 ${files.length} 个文件中…`, async () => {
    try {
      const items = [];
      for (const f of files.slice(0, 50)) {
        const text = (await f.text()).trim();
        if (!text) continue;
        const title = f.name.replace(/\.(txt|md|markdown)$/i, "").trim();
        items.push({ title, text, lang: state.importLang });
      }
      if (!items.length) return showToast("所选文件中没有有效文本", "warn");
      const res = await api("/api/articles/batch", {
        method: "POST",
        body: JSON.stringify({
          items,
          criteria: $("inp-criteria").value.trim(),
        }),
      });
      $("modal-import").classList.add("hidden");
      await actions.loadArticles();
      showToast(`已批量导入 ${res.count} 篇草稿`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });
});

$("btn-paste-clip").addEventListener("click", async () => {
  try {
    const clip = await navigator.clipboard.readText();
    if (!clip || !clip.trim()) {
      return showToast("剪贴板中没有文本", "warn");
    }
    $("inp-text").value = clip.trim();
    updateImportHint();
    showToast("已从剪贴板粘贴", "success");
  } catch (_) {
    showToast("浏览器未授权读取剪贴板，请长按输入框手动粘贴", "warn");
    $("inp-text").focus();
  }
});

document.querySelectorAll("#import-lang-wrap .seg-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#import-lang-wrap .seg-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.importLang = btn.dataset.lang;
    updateImportHint();
  });
});

$("btn-book-file").addEventListener("click", () => {
  $("inp-book-file").value = "";
  $("inp-book-file").click();
});

$("inp-book-file").addEventListener("change", async (e) => {
  const file = (e.target.files || [])[0];
  if (!file) return;
  state.bookImport.file = file;
  state.bookImport.splitMode = "auto";
  state.bookImport.chunkChars = Number($("book-chunk-size").value || 2500);
  $("book-criteria").value = "";
  const btn = $("btn-book-file");
  await withBtnLoading(btn, "识别书籍中…", async () => {
    try {
      await previewBookFile();
      $("modal-import").classList.add("hidden");
      $("modal-book-import").classList.remove("hidden");
    } catch (err) {
      showToast(err.message, "error", 4000);
    }
  });
});

document.querySelectorAll(".book-split-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const mode = btn.dataset.mode;
    if (mode === "auto" && state.bookImport.preview && !state.bookImport.preview.has_toc) {
      return showToast("该书未包含目录书签，只能按字数切分", "warn");
    }
    state.bookImport.splitMode = mode;
    try {
      await previewBookFile();
    } catch (err) {
      showToast(err.message, "error");
    }
  });
});

$("book-chunk-size").addEventListener("change", async (e) => {
  state.bookImport.chunkChars = Number(e.target.value || 2500);
  state.bookImport.splitMode = "chars";
  try {
    await previewBookFile();
  } catch (err) {
    showToast(err.message, "error");
  }
});

$("btn-book-sel-all").addEventListener("click", () => {
  document.querySelectorAll(".book-ch-check").forEach((c) => { c.checked = true; });
});
$("btn-book-sel-none").addEventListener("click", () => {
  document.querySelectorAll(".book-ch-check").forEach((c) => { c.checked = false; });
});

$("btn-confirm-book-import").addEventListener("click", async () => {
  const file = state.bookImport.file;
  if (!file) return;
  const selected = Array.from(document.querySelectorAll(".book-ch-check:checked")).map((c) => Number(c.value));
  if (!selected.length) return showToast("请至少勾选一个章节", "warn");
  const btn = $("btn-confirm-book-import");
  await withBtnLoading(btn, `导入 ${selected.length} 章中…`, async () => {
    try {
      const fd = new FormData();
      fd.append("file", file);
      fd.append("book_title", $("book-title-input").value.trim());
      fd.append("split_mode", state.bookImport.splitMode);
      fd.append("chunk_chars", String(state.bookImport.chunkChars));
      fd.append("lang", state.importLang || "auto");
      fd.append("criteria", $("book-criteria").value.trim());
      fd.append("selected_chapters", JSON.stringify(selected));
      const resp = await fetch("/api/books/import", { method: "POST", body: fd });
      const res = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(res.error || `导入失败 (${resp.status})`);
      state.expandedBooks.add(res.book_id);
      $("modal-book-import").classList.add("hidden");
      await actions.loadArticles();
      showToast(`《${res.book_title}》已拆分为 ${res.count} 个草稿章节`, "success");
      if (res.created && res.created.length) {
        actions.openArticle(res.created[0].id);
      }
    } catch (err) {
      showToast(err.message, "error");
    }
  });
});

$("btn-submit-article").addEventListener("click", () => submitImport($("btn-submit-article"), true));
$("btn-submit-draft").addEventListener("click", () => submitImport($("btn-submit-draft"), false));

$("btn-save-settings").addEventListener("click", async () => {
  await withBtnLoading($("btn-save-settings"), "保存中…", async () => {
    try {
      const saved = await api("/api/settings", {
        method: "POST",
        body: JSON.stringify({
          api_base: $("set-api-base").value.trim(),
          api_key: $("set-api-key").value.trim(),
          model: $("set-model").value.trim(),
          ja_criteria: $("set-ja-criteria").value.trim(),
          en_criteria: $("set-en-criteria").value.trim(),
          ko_criteria: $("set-ko-criteria").value.trim(),
          prompt_ja: $("set-prompt-ja").value,
          prompt_en: $("set-prompt-en").value,
          prompt_ko: $("set-prompt-ko").value,
          prompt_lookup: $("set-prompt-lookup").value,
          prompt_grammar: $("set-prompt-grammar").value,
          new_access_code: $("set-new-code").value.trim(),
        }),
      });
      state.hasApiKey = Boolean(saved.has_api_key);
      $("api-key-warning").classList.toggle("hidden", state.hasApiKey);
      $("modal-settings").classList.add("hidden");
      showToast("设置已保存", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });
});

$("btn-logout").addEventListener("click", async () => {
  await api("/api/auth/logout", { method: "POST" });
  state.authenticated = false;
  $("modal-settings").classList.add("hidden");
  actions.showAuthGate();
});

}

actions.populateInfoModal = populateInfoModal;
actions.openInfoModal = openInfoModal;
actions.openOfflineAiModal = openOfflineAiModal;
actions.openSettingsModal = openSettingsModal;
