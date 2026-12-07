export const state = {
authInitialized: false,
authenticated: false,
hasApiKey: false,
defaultPrompts: {},
articles: [],
article: null,
knownSet: new Set(),
furiganaMode: localStorage.getItem("yomu_furigana") || "all",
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

export const actions = {};
export const $ = (id) => document.getElementById(id);
export const SPEAKER_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>`;

export function showToast(msg, type = "info", duration = 2600) {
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

export function confirmDialog(title, message, { confirmText = "确定", danger = false } = {}) {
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

export async function withBtnLoading(btn, loadingText, fn) {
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

export async function api(url, opts = {}) {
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

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function hasKanji(str) {
  return /[\u4e00-\u9faf\u3400-\u4dbf々]/.test(str);
}

export function buildRubyHtml(surface, topText, lang) {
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


export function detectLangClient(text) {
  if (/[\u3040-\u30ff]/.test(text)) return "ja";
  if (/[\uac00-\ud7af]/.test(text)) return "ko";
  if (/[\u4e00-\u9faf]/.test(text)) return "ja";
  return "en";
}

export function langLabel(lang) {
  return lang === "ja" ? "日语" : lang === "ko" ? "韩语" : "英语";
}

export function isKnownToken(tok) {
  if (!tok || typeof tok === "string") return false;
  return state.knownSet.has(tok.t) || (tok.b && state.knownSet.has(tok.b));
}
