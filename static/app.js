(() => {
  const state = {
    authInitialized: false,
    authenticated: false,
    hasApiKey: false,
    defaultPrompts: {},
    articles: [],
    article: null,
    knownSet: new Set(),
    furiganaMode: localStorage.getItem("yomu_furigana") || "all", // all | target | off
    showTrans: localStorage.getItem("yomu_trans") !== "off",
    pdfSplitOpen: localStorage.getItem("yomu_pdf_split") === "on",
    pdfPage: 1,
    pdfLoadedArticleId: 0,
    pdfLocateSeq: 0,
    pollTimer: null,
    importLang: "auto",
    expandedBooks: new Set(),
    bookImport: {
      file: null,
      splitMode: "auto",
      chunkChars: 2500,
      preview: null,
    },
    activeTokenEl: null,
    selPayload: null,
    tts: {
      active: false,
      paused: false,
      list: [],
      idx: 0,
      rate: Number(localStorage.getItem("yomu_tts_rate") || "1") || 1,
      currentLoc: null,
      prefetched: new Set(),
    },
  };

  const $ = (id) => document.getElementById(id);
  const SPEAKER_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>`;

  function showToast(msg, type = "info", duration = 2600) {
    const box = $("toast-container");
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 0.2s";
      setTimeout(() => el.remove(), 220);
    }, duration);
  }

  function confirmDialog(title, message, { confirmText = "确定", danger = false } = {}) {
    return new Promise((resolve) => {
      const modal = $("modal-confirm");
      $("confirm-title").textContent = title;
      $("confirm-msg").textContent = message;
      const okBtn = $("confirm-ok");
      const cancelBtn = $("confirm-cancel");
      okBtn.textContent = confirmText;
      okBtn.classList.toggle("danger-btn", danger);
      modal.classList.remove("hidden");

      const cleanup = (val) => {
        modal.classList.add("hidden");
        okBtn.removeEventListener("click", onOk);
        cancelBtn.removeEventListener("click", onCancel);
        modal.removeEventListener("click", onBackdrop);
        resolve(val);
      };
      const onOk = () => cleanup(true);
      const onCancel = () => cleanup(false);
      const onBackdrop = (e) => {
        if (e.target === modal) cleanup(false);
      };
      okBtn.addEventListener("click", onOk);
      cancelBtn.addEventListener("click", onCancel);
      modal.addEventListener("click", onBackdrop);
    });
  }

  async function withBtnLoading(btn, loadingText, fn) {
    if (!btn || btn.disabled) return;
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = loadingText;
    try {
      return await fn();
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      ...opts,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401 && data.code === "UNAUTHORIZED") {
        state.authenticated = false;
        showAuthGate();
      }
      const err = new Error(data.error || `请求失败 (${res.status})`);
      err.code = data.code;
      throw err;
    }
    return data;
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function hasKanji(str) {
    return /[\u4e00-\u9faf\u3400-\u4dbf々]/.test(str);
  }

  function buildRubyHtml(surface, topText, lang) {
    if (!topText) return escapeHtml(surface);
    if (lang === "ja" && hasKanji(surface)) {
      let sEnd = surface.length;
      let rEnd = topText.length;
      while (sEnd > 0 && rEnd > 0 && surface[sEnd - 1] === topText[rEnd - 1]) {
        sEnd--;
        rEnd--;
      }
      const base = surface.slice(0, sEnd);
      const tail = surface.slice(sEnd);
      const rt = topText.slice(0, rEnd);
      if (base && rt) {
        return `<ruby>${escapeHtml(base)}<rt>${escapeHtml(rt)}</rt></ruby>${escapeHtml(tail)}`;
      }
    }
    return `<ruby>${escapeHtml(surface)}<rt>${escapeHtml(topText)}</rt></ruby>`;
  }

  let cachedVoices = [];
  if ("speechSynthesis" in window) {
    const refreshVoices = () => {
      cachedVoices = window.speechSynthesis.getVoices() || [];
    };
    refreshVoices();
    window.speechSynthesis.addEventListener?.("voiceschanged", refreshVoices);
  }

  function pickLocalVoice(lang) {
    const prefix = lang === "ja" ? "ja" : lang === "ko" ? "ko" : "en";
    const voices = cachedVoices.length
      ? cachedVoices
      : ("speechSynthesis" in window ? window.speechSynthesis.getVoices() : []);
    const matched = voices.filter((v) =>
      (v.lang || "").toLowerCase().startsWith(prefix)
    );
    if (!matched.length) return null;
    return (
      matched.find((v) => /natural|online|google|nanami|sunhi|aria/i.test(v.name)) ||
      matched[0]
    );
  }

  function speakLocal(text, lang) {
    if (!("speechSynthesis" in window)) {
      showToast("当前浏览器不支持本地朗读", "warn");
      return;
    }
    const voice = pickLocalVoice(lang);
    const voices = cachedVoices.length
      ? cachedVoices
      : window.speechSynthesis.getVoices() || [];
    if (voices.length > 0 && !voice) {
      showToast("当前设备未安装该语种的本地语音包", "warn");
      return;
    }
    try {
      window.speechSynthesis.cancel();
    } catch (_) {}
    setTimeout(() => {
      try {
        window.speechSynthesis.resume?.();
        const u = new SpeechSynthesisUtterance(text);
        u.lang = lang === "ja" ? "ja-JP" : lang === "ko" ? "ko-KR" : "en-US";
        if (voice) u.voice = voice;
        u.rate = 0.95;
        window.speechSynthesis.speak(u);
      } catch (_) {}
    }, 60);
  }

  function ttsUrl(text, lang) {
    return `/api/tts?lang=${encodeURIComponent(lang || "en")}&text=${encodeURIComponent((text || "").trim())}`;
  }

  function prefetchTts(text, lang) {
    const clean = (text || "").trim();
    if (!clean) return;
    const key = `${lang}:${clean}`;
    if (state.tts.prefetched.has(key)) return;
    state.tts.prefetched.add(key);
    fetch(ttsUrl(clean, lang), { credentials: "same-origin" }).catch(() => {});
  }

  function highlightSpeakingSentence(loc, scroll = false) {
    document.querySelectorAll(".sent-block.is-speaking").forEach((el) => {
      el.classList.remove("is-speaking");
    });
    state.tts.currentLoc = loc || null;
    if (!loc) return;
    const target = document.querySelector(
      `.sent-block[data-p="${loc.p}"][data-s="${loc.s}"]`
    );
    if (target) {
      target.classList.add("is-speaking");
      if (scroll) {
        const r = target.getBoundingClientRect();
        if (r.top < 70 || r.bottom > window.innerHeight - 100) {
          target.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      }
      syncPdfToSentence(loc.p, loc.s);
    }
  }

  function updateTtsPlayerUI() {
    const bar = $("tts-player");
    const btnReadAll = $("btn-read-all");
    if (!state.tts.active) {
      bar.classList.add("hidden");
      btnReadAll?.classList.remove("active");
      return;
    }
    bar.classList.remove("hidden");
    btnReadAll?.classList.add("active");
    $("tts-play-pause").textContent = state.tts.paused ? "▶" : "⏸";
    $("tts-progress").textContent = `${state.tts.idx + 1} / ${state.tts.list.length}`;
    $("tts-rate").textContent = `${state.tts.rate}x`;
  }

  function speak(text, lang, { onEnded = null, loc = null, scroll = false } = {}) {
    const clean = (text || "").trim();
    if (!clean) {
      if (onEnded) onEnded();
      return;
    }
    if ("speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch (_) {}
    }
    if (!state.ttsAudio) {
      state.ttsAudio = new Audio();
    }
    const audio = state.ttsAudio;
    audio.pause();
    audio.onended = null;
    audio.onerror = null;

    highlightSpeakingSentence(loc, scroll);

    let fellBack = false;
    const handleFinish = () => {
      if (onEnded) {
        onEnded();
      } else if (!state.tts.active) {
        highlightSpeakingSentence(null);
      }
    };
    const fallback = () => {
      if (fellBack) return;
      fellBack = true;
      speakLocal(clean, lang);
      if (!state.tts.active && !onEnded) {
        setTimeout(() => highlightSpeakingSentence(null), 1500);
      }
    };

    audio.onended = handleFinish;
    audio.onerror = fallback;
    audio.src = ttsUrl(clean, lang);
    audio.playbackRate = state.tts.rate || 1;
    const p = audio.play();
    if (p && typeof p.catch === "function") {
      p.catch(() => fallback());
    }
  }

  function buildArticleSpeechList() {
    const a = state.article;
    if (!a) return [];
    const list = [];
    (a.paragraphs || []).forEach((para, pIdx) => {
      (para.sentences || []).forEach((sent, sIdx) => {
        const text = (sent.orig || "").trim();
        if (text) list.push({ p: pIdx, s: sIdx, text });
      });
    });
    return list;
  }

  function playQueueAt(idx) {
    const a = state.article;
    if (!a || !state.tts.active) return;
    if (idx < 0) idx = 0;
    if (idx >= state.tts.list.length) {
      stopReadAll();
      showToast("全文朗读已完成", "success");
      return;
    }
    state.tts.idx = idx;
    state.tts.paused = false;
    updateTtsPlayerUI();

    const item = state.tts.list[idx];
    // Prefetch next 2 sentences so transitions are seamless
    if (state.tts.list[idx + 1]) prefetchTts(state.tts.list[idx + 1].text, a.lang);
    if (state.tts.list[idx + 2]) prefetchTts(state.tts.list[idx + 2].text, a.lang);

    speak(item.text, a.lang, {
      loc: { p: item.p, s: item.s },
      scroll: true,
      onEnded: () => {
        if (state.tts.active && !state.tts.paused) {
          playQueueAt(idx + 1);
        }
      },
    });
  }

  function startReadAll(startLoc = null) {
    const list = buildArticleSpeechList();
    if (!list.length) {
      showToast("当前文章暂无可朗读内容", "warn");
      return;
    }
    state.tts.list = list;
    state.tts.active = true;
    state.tts.paused = false;

    let startIdx = 0;
    const targetLoc = startLoc || state.tts.currentLoc;
    if (targetLoc) {
      const found = list.findIndex((x) => x.p === targetLoc.p && x.s === targetLoc.s);
      if (found >= 0) startIdx = found;
    }
    playQueueAt(startIdx);
  }

  function jumpReadAllTo(p, s) {
    if (!state.tts.active) return false;
    const list = buildArticleSpeechList();
    state.tts.list = list;
    const found = list.findIndex((x) => x.p === p && x.s === s);
    if (found >= 0) {
      playQueueAt(found);
      return true;
    }
    return false;
  }

  function stopReadAll() {
    state.tts.active = false;
    state.tts.paused = false;
    if (state.ttsAudio) {
      state.ttsAudio.onended = null;
      state.ttsAudio.pause();
    }
    if ("speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch (_) {}
    }
    highlightSpeakingSentence(null);
    updateTtsPlayerUI();
  }

  function detectLangClient(text) {
    if (/[\u3040-\u30ff]/.test(text)) return "ja";
    if (/[\uac00-\ud7af]/.test(text)) return "ko";
    if (/[\u4e00-\u9faf]/.test(text)) return "ja";
    return "en";
  }

  function langLabel(lang) {
    return lang === "ja" ? "日语" : lang === "ko" ? "韩语" : "英语";
  }

  // ---------- Auth & Workspace ----------

  function showAuthGate() {
    $("view-auth").classList.remove("hidden");
    $("workspace").classList.add("hidden");
    $("auth-err").classList.add("hidden");
    $("inp-auth-user").value = "";
    $("inp-auth-code").value = "";
    if (!state.authInitialized) {
      $("auth-title").textContent = "首次使用 · 创建账号";
      $("auth-desc").textContent = "请设置管理员账号与密码（至少 4 位），也可直接游客登录体验";
      $("btn-auth-submit").textContent = "创建账号并进入";
    } else {
      $("auth-title").textContent = "登录 Yomu 阅读器";
      $("auth-desc").textContent = "使用账号登录，或直接以游客身份浏览已导入的文章";
      $("btn-auth-submit").textContent = "账号登录";
    }
  }

  async function enterWorkspace() {
    $("view-auth").classList.add("hidden");
    $("workspace").classList.remove("hidden");
    $("api-key-warning").classList.toggle("hidden", state.hasApiKey);
    await loadArticles();
  }

  function toggleSidebar(force) {
    const ws = $("workspace");
    const isMobile = window.innerWidth <= 860;
    if (isMobile) {
      const open = force !== undefined ? force : !ws.classList.contains("sidebar-open");
      ws.classList.toggle("sidebar-open", open);
      $("sidebar-backdrop").classList.toggle("hidden", !open);
    } else {
      const collapsed = force !== undefined ? !force : !ws.classList.contains("sidebar-collapsed");
      ws.classList.toggle("sidebar-collapsed", collapsed);
    }
  }

  function getTimeBucket(isoStr) {
    if (!isoStr) return "更早";
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return "更早";
    const now = new Date();
    const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startTarget = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const diffDays = Math.round((startToday - startTarget) / 86400000);
    if (diffDays <= 0) return "今天";
    if (diffDays === 1) return "昨天";
    if (diffDays <= 7) return "7 天内";
    if (diffDays <= 30) return "30 天内";
    return "更早";
  }

  function formatShortTime(isoStr) {
    if (!isoStr) return "";
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return "";
    const bucket = getTimeBucket(isoStr);
    const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    if (bucket === "今天") return `今天 ${hm}`;
    if (bucket === "昨天") return `昨天 ${hm}`;
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }

  function renderHomeArticleList() {
    const box = $("empty-state");
    if (!state.articles.length) {
      box.innerHTML = `
        <p class="muted" style="margin-bottom:14px;">暂无文章，点击下方按钮导入日语 / 英语 / 韩语文章开始阅读。</p>
        <button id="btn-home-import" class="primary-btn">+ 导入新文章</button>
      `;
      $("btn-home-import")?.addEventListener("click", () => $("btn-new-article").click());
      return;
    }
    const recent = state.articles.slice(0, 8);
    const cards = recent
      .map((a) => {
        const statusLabel =
          a.status === "draft"
            ? "未解析"
            : a.status === "parsing"
            ? `解析中 ${a.done_paras}/${a.total_paras}段`
            : a.status === "partial"
            ? "部分失败"
            : "已就绪";
        const timeStr = formatShortTime(a.updated_at || a.created_at);
        const costStr = a.cost_rmb > 0 ? `¥${Number(a.cost_rmb).toFixed(4)}` : "";
        const bookTag = a.book_title ? `<span>📚 ${escapeHtml(a.book_title)}</span>` : "";
        return `
          <div class="home-article-card" data-id="${a.id}">
            <div class="home-article-title">${escapeHtml(a.title)}</div>
            <div class="home-article-meta">
              <span class="badge ${a.lang}">${langLabel(a.lang)}</span>
              ${bookTag}
              <span>${statusLabel}</span>
              ${timeStr ? `<span>${timeStr}</span>` : ""}
              ${costStr ? `<span>${costStr}</span>` : ""}
            </div>
          </div>
        `;
      })
      .join("");
    box.innerHTML = `
      <div class="home-list-head">
        <div>
          <h2 style="margin:0;font-size:18px;">近期阅读</h2>
          <div class="muted" style="font-size:12px;margin-top:2px;">共 ${state.articles.length} 篇文章，按最近交互时间排序</div>
        </div>
        <button id="btn-home-import" class="primary-btn" style="padding:7px 14px;font-size:13px;">+ 导入</button>
      </div>
      <div class="home-article-grid">${cards}</div>
    `;
    $("btn-home-import")?.addEventListener("click", () => $("btn-new-article").click());
    box.querySelectorAll(".home-article-card").forEach((el) => {
      el.addEventListener("click", () => openArticle(Number(el.dataset.id)));
    });
  }

  // ---------- Sidebar Article List ----------

  async function loadArticles() {
    const data = await api("/api/articles");
    state.articles = data.articles || [];
    renderHomeArticleList();
    const tu = data.total_usage || {};
    const totalTok = (tu.prompt_tokens || 0) + (tu.completion_tokens || 0);
    $("sidebar-footer").textContent = `累计花费: ¥${Number(tu.cost_rmb || 0).toFixed(4)} · ${totalTok.toLocaleString()} tok`;
    const list = $("article-list");
    if (!state.articles.length) {
      list.innerHTML = `<div class="muted" style="padding:20px 8px;text-align:center;">暂无文章，点击上方「+ 导入」</div>`;
      return;
    }
    if (state.article && state.article.book_id) {
      state.expandedBooks.add(state.article.book_id);
    }

    const bookMap = new Map();
    const standalone = [];
    state.articles.forEach((a) => {
      if (a.book_id) {
        if (!bookMap.has(a.book_id)) {
          bookMap.set(a.book_id, {
            book_id: a.book_id,
            book_title: a.book_title || "未命名书籍",
            lang: a.lang,
            chapters: [],
          });
        }
        bookMap.get(a.book_id).chapters.push(a);
      } else {
        standalone.push(a);
      }
    });

    const groups = new Map();
    ["今天", "昨天", "7 天内", "30 天内", "更早"].forEach((g) => groups.set(g, []));
    standalone.forEach((a) => {
      const b = getTimeBucket(a.updated_at || a.created_at);
      groups.get(b).push(a);
    });

    const renderSideItem = (a) => {
      const active = state.article && state.article.id === a.id ? "active" : "";
      const statusLabel =
        a.status === "draft"
          ? "未解析"
          : a.status === "parsing"
          ? `${a.done_paras}/${a.total_paras}段`
          : a.status === "partial"
          ? `部分失败`
          : "已就绪";
      const costStr = a.cost_rmb > 0 ? `¥${Number(a.cost_rmb).toFixed(4)}` : "";
      return `
        <div class="side-item ${active}" data-id="${a.id}">
          <div style="min-width:0;flex:1;">
            <div class="side-item-title">${escapeHtml(a.title)}</div>
            <div class="side-item-meta">
              <span class="badge ${a.lang}">${langLabel(a.lang)}</span>
              <span>${statusLabel}</span>
              ${costStr ? `<span>${costStr}</span>` : ""}
            </div>
          </div>
          <button class="side-del" data-id="${a.id}" title="删除">&times;</button>
        </div>
      `;
    };

    let html = "";
    if (bookMap.size) {
      html += `<div class="side-group-label">📚 书籍</div>`;
      bookMap.forEach((bk) => {
        bk.chapters.sort((x, y) => (x.chapter_idx || 0) - (y.chapter_idx || 0) || x.id - y.id);
        const expanded = state.expandedBooks.has(bk.book_id);
        const readyCount = bk.chapters.filter((c) => c.status === "ready").length;
        const totalCost = bk.chapters.reduce((acc, c) => acc + Number(c.cost_rmb || 0), 0);
        const costBadge = totalCost > 0 ? ` · ¥${totalCost.toFixed(4)}` : "";
        html += `
          <div class="side-book-group" data-book-id="${escapeHtml(bk.book_id)}">
            <div class="side-book-header" data-book-id="${escapeHtml(bk.book_id)}">
              <div style="min-width:0;flex:1;">
                <div class="side-book-title">${expanded ? "▾" : "▸"} ${escapeHtml(bk.book_title)}</div>
                <div class="side-book-sub">
                  <span class="badge ${bk.lang}">${langLabel(bk.lang)}</span>
                  ${readyCount}/${bk.chapters.length} 章已解析${costBadge}
                </div>
              </div>
              <button class="side-del side-book-del" data-book-id="${escapeHtml(bk.book_id)}" title="删除整本书">&times;</button>
            </div>
            <div class="side-book-chapters ${expanded ? "" : "hidden"}">
              ${bk.chapters.map(renderSideItem).join("")}
            </div>
          </div>
        `;
      });
    }

    groups.forEach((items, label) => {
      if (!items.length) return;
      html += `<div class="side-group-label">${label}</div>`;
      html += items.map(renderSideItem).join("");
    });
    list.innerHTML = html;

    list.querySelectorAll(".side-book-header").forEach((hdr) => {
      hdr.addEventListener("click", (e) => {
        if (e.target.closest(".side-book-del")) return;
        const bid = hdr.dataset.bookId;
        if (state.expandedBooks.has(bid)) {
          state.expandedBooks.delete(bid);
        } else {
          state.expandedBooks.add(bid);
        }
        const box = hdr.parentElement?.querySelector(".side-book-chapters");
        const titleEl = hdr.querySelector(".side-book-title");
        if (box) box.classList.toggle("hidden", !state.expandedBooks.has(bid));
        if (titleEl) {
          const txt = titleEl.textContent.replace(/^[▸▾]\s*/, "");
          titleEl.textContent = `${state.expandedBooks.has(bid) ? "▾" : "▸"} ${txt}`;
        }
      });
    });

    list.querySelectorAll(".side-book-del").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const bid = btn.dataset.bookId;
        const bk = bookMap.get(bid);
        const name = bk ? bk.book_title : "该书籍";
        if (!(await confirmDialog("删除整本书", `确定永久删除《${name}》及其全部 ${bk ? bk.chapters.length : ""} 个章节吗？`, { confirmText: "删除整本书", danger: true }))) return;
        await api(`/api/books/${encodeURIComponent(bid)}`, { method: "DELETE" });
        state.expandedBooks.delete(bid);
        showToast("已删除整本书籍", "success");
        if (state.article && state.article.book_id === bid) {
          closeCurrentArticle(false);
        }
        loadArticles();
      });
    });

    list.querySelectorAll(".side-item").forEach((el) => {
      el.addEventListener("click", (e) => {
        if (e.target.closest(".side-del")) return;
        openArticle(Number(el.dataset.id));
        if (window.innerWidth <= 860) toggleSidebar(false);
      });
    });

    list.querySelectorAll(".side-del").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        if (!(await confirmDialog("删除文章", "确定永久删除这篇文章及其解析记录吗？", { confirmText: "删除", danger: true }))) return;
        const delId = Number(btn.dataset.id);
        await api(`/api/articles/${delId}`, { method: "DELETE" });
        showToast("已删除文章", "success");
        if (state.article && state.article.id === delId) {
          closeCurrentArticle(false);
        }
        loadArticles();
      });
    });
  }

  function closeCurrentArticle(refresh = true) {
    if (state.tts.active) stopReadAll();
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    state.article = null;
    state.pdfLoadedArticleId = 0;
    state.pdfLocateSeq++;
    $("reader-area").classList.add("hidden");
    $("pdf-pane").classList.add("hidden");
    $("pdf-page-img")?.removeAttribute("src");
    $("pdf-page-img")?.removeAttribute("data-src");
    if ($("pdf-highlight-layer")) $("pdf-highlight-layer").innerHTML = "";
    document.querySelector(".reader-container")?.classList.remove("is-pdf-split");
    $("empty-state").classList.remove("hidden");
    $("reader-controls").style.display = "none";
    $("top-title").textContent = "选择或导入文章";
    if (refresh) loadArticles();
  }

  // ---------- PDF Split-Pane Sync ----------

  function drawPdfHighlights(rects) {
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

  function loadPdfPage(pageNum, rects = []) {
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

  function syncPdfLayout() {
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

  async function syncPdfToSentence(pIdx, sIdx) {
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

  // ---------- Reader ----------

  async function openArticle(id) {
    if (state.article?.id !== id && state.tts.active) {
      stopReadAll();
    }
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    await fetchAndRenderArticle(id);
    loadArticles();
    if (state.article && state.article.status === "parsing") {
      startPolling(id);
    }
  }

  function startPolling(id) {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = setInterval(async () => {
      await fetchAndRenderArticle(id, true);
      if (!state.article || state.article.status !== "parsing") {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
        loadArticles();
      }
    }, 1200);
  }

  async function fetchAndRenderArticle(id, silent = false) {
    try {
      const article = await api(`/api/articles/${id}`);
      state.article = article;
      state.knownSet = new Set(article.known_words || []);
      $("empty-state").classList.add("hidden");
      $("reader-area").classList.remove("hidden");
      $("reader-controls").style.display = "flex";
      $("top-title").textContent = article.title;

      if (!$("modal-info").classList.contains("hidden")) {
        populateInfoModal(article, false);
      }

      updateControlButtons();
      renderReader();
      syncPdfLayout();
    } catch (err) {
      if (!silent) showToast(err.message, "error");
    }
  }

  function updateControlButtons() {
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

  function renderReader() {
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

  function bindReaderEvents(root = $("reader-content")) {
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
      loadArticles();
    } catch (err) {
      showSheet(`<div class="auth-err">${escapeHtml(err.message)}</div>`);
    }
  });

  // ---------- Bottom Sheet ----------

  function showSheet(html) {
    $("sheet-body").innerHTML = html;
    $("sheet-backdrop").classList.remove("hidden");
    $("word-sheet").classList.remove("hidden");
  }

  function closeSheet() {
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

  async function reparseParagraph(articleId, paraIdx, btn = null) {
    if (!state.hasApiKey) {
      showToast("请先在设置中填写 AI API Key", "warn");
      openSettingsModal();
      return;
    }
    const run = async () => {
      try {
        await api(`/api/articles/${articleId}/reparse_para`, {
          method: "POST",
          body: JSON.stringify({ para_idx: paraIdx }),
        });
        showToast(`已提交第 ${paraIdx + 1} 段重新解析`, "success");
        openArticle(articleId);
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
    fetchAndRenderArticle(article.id, true);
    loadArticles();
    renderTokenCard(res.token, sentenceOrig, loc, selMeta);
    return res.token;
  }

  function renderTokenCard(tok, sentenceOrig, loc, selMeta = null) {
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
              fetchAndRenderArticle(a.id, true);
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
          await fetchAndRenderArticle(a.id, true);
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
      renderReader();
      closeSheet();
    });
  }

  function openTokenSheet(p, s, t) {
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

  async function openGrammarSheet(p, s) {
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
        fetchAndRenderArticle(a.id, true);
        loadArticles();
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

  // ---------- Vocab Modal ----------

  async function loadVocab() {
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

  // ---------- Event Wiring ----------

  $("btn-sidebar").addEventListener("click", () => toggleSidebar());
  $("sidebar-backdrop").addEventListener("click", () => toggleSidebar(false));
  $("sheet-backdrop").addEventListener("click", closeSheet);

  $("btn-vocab").addEventListener("click", () => {
    $("modal-vocab").classList.remove("hidden");
    loadVocab();
  });
  $("btn-vocab-m").addEventListener("click", () => {
    if (window.innerWidth <= 860) toggleSidebar(false);
    $("modal-vocab").classList.remove("hidden");
    loadVocab();
  });

  $("btn-read-all").addEventListener("click", () => {
    if (state.tts.active) {
      stopReadAll();
    } else {
      startReadAll();
      showToast("已开启全文朗读：点击任意句子的 🔊 可直接跳转", "info", 3000);
    }
  });

  $("tts-prev").addEventListener("click", () => {
    if (state.tts.active) playQueueAt(state.tts.idx - 1);
  });

  $("tts-next").addEventListener("click", () => {
    if (state.tts.active) playQueueAt(state.tts.idx + 1);
  });

  $("tts-play-pause").addEventListener("click", () => {
    if (!state.tts.active || !state.ttsAudio) return;
    if (state.tts.paused) {
      state.tts.paused = false;
      state.ttsAudio.playbackRate = state.tts.rate || 1;
      state.ttsAudio.play().catch(() => {});
    } else {
      state.tts.paused = true;
      state.ttsAudio.pause();
    }
    updateTtsPlayerUI();
  });

  $("tts-rate").addEventListener("click", () => {
    const rates = [0.8, 1.0, 1.2, 1.5];
    const idx = rates.indexOf(state.tts.rate);
    state.tts.rate = rates[(idx + 1) % rates.length];
    localStorage.setItem("yomu_tts_rate", String(state.tts.rate));
    if (state.ttsAudio) state.ttsAudio.playbackRate = state.tts.rate;
    updateTtsPlayerUI();
  });

  $("tts-stop").addEventListener("click", () => stopReadAll());

  $("btn-pdf-split").addEventListener("click", () => {
    state.pdfSplitOpen = !state.pdfSplitOpen;
    localStorage.setItem("yomu_pdf_split", state.pdfSplitOpen ? "on" : "off");
    updateControlButtons();
    syncPdfLayout();
  });

  $("btn-pdf-close").addEventListener("click", () => {
    state.pdfSplitOpen = false;
    localStorage.setItem("yomu_pdf_split", "off");
    updateControlButtons();
    syncPdfLayout();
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

  function populateInfoModal(a, resetCriteria = true) {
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

  function openInfoModal() {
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

  async function openOfflineAiModal() {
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
        await fetchAndRenderArticle(state.article.id, true);
        await loadArticles();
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

  $("btn-draft-offline").addEventListener("click", openOfflineAiModal);
  $("btn-info-offline").addEventListener("click", openOfflineAiModal);

  $("btn-article-info").addEventListener("click", openInfoModal);
  $("btn-close-article").addEventListener("click", () => closeCurrentArticle(true));
  $("btn-open-logs").addEventListener("click", openInfoModal);

  $("btn-cancel-parse").addEventListener("click", async () => {
    if (!state.article) return;
    await withBtnLoading($("btn-cancel-parse"), "取消中…", async () => {
      await api(`/api/articles/${state.article.id}/cancel`, { method: "POST" });
      showToast("已取消解析", "info");
      fetchAndRenderArticle(state.article.id, true);
      loadArticles();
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
    openArticle(state.article.id);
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
        openArticle(state.article.id);
      } catch (err) {
        showToast(err.message, "error");
        if (err.code === "NO_API_KEY") openSettingsModal();
      }
    });
  });

  $("btn-retry-parse").addEventListener("click", async () => {
    if (!state.article) return;
    await api(`/api/articles/${state.article.id}/retry`, { method: "POST" });
    openArticle(state.article.id);
  });

  document.querySelectorAll(".modal-close").forEach((btn) => {
    btn.addEventListener("click", () => $(btn.dataset.close).classList.add("hidden"));
  });

  async function openSettingsModal() {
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
    if (window.innerWidth <= 860) toggleSidebar(false);
    openSettingsModal();
  });

  function updateImportHint() {
    const val = $("inp-text").value.trim();
    if (!val) {
      $("lang-detect-hint").textContent = "支持日语、英语、韩语自动识别";
      return;
    }
    const lang = state.importLang === "auto" ? detectLangClient(val) : state.importLang;
    const prefix = state.importLang === "auto" ? "已识别" : "已指定";
    $("lang-detect-hint").textContent = `${prefix}：${langLabel(lang)} · 约 ${val.length} 字`;
  }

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
        await loadArticles();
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

  // ---------- Book (PDF / EPUB) Import ----------

  async function previewBookFile() {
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

  function renderBookPreviewModal() {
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
        await loadArticles();
        showToast(`《${res.book_title}》已拆分为 ${res.count} 个草稿章节`, "success");
        if (res.created && res.created.length) {
          openArticle(res.created[0].id);
        }
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });

  async function submitImport(btn, autoParse) {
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
        openArticle(res.id);
        if (window.innerWidth <= 860) toggleSidebar(false);
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  }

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
    showAuthGate();
  });

  async function submitAuth() {
    const username = $("inp-auth-user").value.trim();
    const code = $("inp-auth-code").value.trim();
    const errEl = $("auth-err");
    errEl.classList.add("hidden");
    const endpoint = state.authInitialized ? "/api/auth/login" : "/api/auth/setup";
    try {
      const res = await api(endpoint, {
        method: "POST",
        body: JSON.stringify({ username, code }),
      });
      state.authInitialized = res.initialized;
      state.authenticated = res.authenticated;
      state.hasApiKey = Boolean(res.has_api_key);
      await enterWorkspace();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    }
  }

  async function guestLogin() {
    const errEl = $("auth-err");
    errEl.classList.add("hidden");
    try {
      const res = await api("/api/auth/guest", { method: "POST" });
      state.authInitialized = res.initialized;
      state.authenticated = res.authenticated;
      state.hasApiKey = Boolean(res.has_api_key);
      await enterWorkspace();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    }
  }

  $("btn-auth-submit").addEventListener("click", submitAuth);
  $("btn-guest-login").addEventListener("click", guestLogin);
  $("inp-auth-code").addEventListener("keydown", (e) => {
    if (e.key === "Enter") submitAuth();
  });

  (async function init() {
    try {
      const st = await api("/api/auth/status");
      state.authInitialized = Boolean(st.initialized);
      state.authenticated = Boolean(st.authenticated);
      state.hasApiKey = Boolean(st.has_api_key);
      if (state.authenticated) {
        await enterWorkspace();
      } else {
        showAuthGate();
      }
    } catch (err) {
      showAuthGate();
    }
  })();
})();
