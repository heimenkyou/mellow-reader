import { state, $, actions, api } from "./state.js";
import { bindPdfEvents } from "./pdf_sync.js";
import { bindTtsEvents } from "./tts.js";
import { bindSheetEvents } from "./sheets.js";
import { bindSelectionEvents, bindReaderToggleEvents, openArticle, startPolling } from "./reader.js";
import { bindSidebarEvents, closeCurrentArticle, loadArticles, toggleSidebar } from "./sidebar.js";
import { bindModalEvents } from "./modals.js";

actions.toggleSidebar = toggleSidebar;
actions.startPolling = startPolling;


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
    $("auth-title").textContent = "登录 Mellow 阅读器";
    $("auth-desc").textContent = "使用账号登录，或直接以游客身份浏览已导入的文章";
    $("btn-auth-submit").textContent = "账号登录";
  }
}

async function enterWorkspace() {
  $("view-auth").classList.add("hidden");
  $("workspace").classList.remove("hidden");
  $("api-key-warning").classList.toggle("hidden", state.hasApiKey);
  await loadArticles();
  const initId = Number(new URLSearchParams(window.location.search).get("article") || 0);
  if (initId > 0) {
    await openArticle(initId, { pushUrl: false });
  }
}

window.addEventListener("popstate", () => {
  if (!state.authenticated) return;
  const id = Number(new URLSearchParams(window.location.search).get("article") || 0);
  if (id > 0) {
    openArticle(id, { pushUrl: false });
  } else {
    closeCurrentArticle(false, { pushUrl: false });
  }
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

  const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
  if (isIos && !window.navigator.standalone && !localStorage.getItem("mellow_ios_tip_dismissed")) {
    $("ios-pwa-tip")?.classList.remove("hidden");
  }
  $("btn-ios-tip-close")?.addEventListener("click", () => {
    localStorage.setItem("mellow_ios_tip_dismissed", "1");
    $("ios-pwa-tip")?.classList.add("hidden");
  });
})();

actions.showAuthGate = showAuthGate;

bindSidebarEvents();
bindPdfEvents();
bindTtsEvents();
bindSheetEvents();
bindSelectionEvents();
bindReaderToggleEvents();
bindModalEvents();
