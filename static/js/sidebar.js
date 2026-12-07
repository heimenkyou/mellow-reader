import { state, $, actions, showToast, confirmDialog, api, escapeHtml, langLabel } from "./state.js";
import { stopReadAll } from "./tts.js";

export function toggleSidebar(force) {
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

export function renderHomeArticleList() {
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
    el.addEventListener("click", () => actions.openArticle(Number(el.dataset.id)));
  });
}

// ---------- Sidebar Article List ----------

export async function loadArticles() {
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
      actions.openArticle(Number(el.dataset.id));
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

export function closeCurrentArticle(refresh = true, { pushUrl = true } = {}) {
  if (state.tts.active) stopReadAll();
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  state.article = null;
  state.pdfLoadedArticleId = 0;
  state.pdfLocateSeq++;
  if (pushUrl) {
    const url = new URL(window.location.href);
    if (url.searchParams.has("article")) {
      url.searchParams.delete("article");
      window.history.pushState({ articleId: null }, "", url);
    }
  }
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


export function bindSidebarEvents() {
$("btn-sidebar").addEventListener("click", () => toggleSidebar());
$("sidebar-backdrop").addEventListener("click", () => toggleSidebar(false));
$("btn-close-article").addEventListener("click", () => closeCurrentArticle(true));
}

actions.loadArticles = loadArticles;
actions.closeCurrentArticle = closeCurrentArticle;
