import { state, $ } from "./state.js";
import { syncPdfToSentence } from "./pdf_sync.js";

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

export function highlightSpeakingSentence(loc, scroll = false) {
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

export function updateTtsPlayerUI() {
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

export function speak(text, lang, { onEnded = null, loc = null, scroll = false } = {}) {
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

export function startReadAll(startLoc = null) {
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

export function jumpReadAllTo(p, s) {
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

export function stopReadAll() {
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


export function bindTtsEvents() {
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

}
