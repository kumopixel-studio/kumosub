/* KumoSub content script: 3-layer subtitle capture, look-ahead batch pre-translation,
 * and fullscreen-safe Shadow DOM bilingual overlay.
 */
(function () {
  "use strict";

  if (window.__KUMOSUB_CONTENT_INSTALLED__) return;
  window.__KUMOSUB_CONTENT_INSTALLED__ = true;

  const Parsers = globalThis.KumoSubParsers;
  if (!Parsers) return;

  const DEFAULT_SETTINGS = {
    enabled: true,
    provider: "openai",
    apiKey: "",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-5.4-mini",
    sourceLanguage: "ja",
    targetLanguage: "简体中文",
    dramaContext: "",
    bilingual: true,
    sourceOnTop: true,
    hideNativeSubtitles: true,
    zhFontSize: 26,
    srcFontSize: 15,
    bottomOffsetPct: 8,
    bgOpacity: 72,
  };

  const NATIVE_HIDE_STYLE_ID = "kumosub-hide-native-captions";
  const NATIVE_HIDE_CSS = `
    .player-timedtext,
    .ytp-caption-window-container,
    .atvwebplayersdk-captions-overlay,
    .atvwebplayersdk-captions-text,
    .bpx-player-subtitle-wrap,
    .bpx-player-subtitle-panel-major-group,
    .vjs-text-track-display,
    .shaka-text-container,
    .tver-caption-container,
    .com-abema-tv-subtitle-container,
    video::cue {
      opacity: 0 !important;
      visibility: hidden !important;
    }
  `;

  const DOM_CAPTION_SELECTORS = [
    ".player-timedtext-text-container",
    ".ytp-caption-window-container .captions-text",
    ".atvwebplayersdk-captions-text",
    ".bpx-player-subtitle-panel-text",
    ".vjs-text-track-cue",
    ".shaka-text-container span",
  ];

  const state = {
    settings: { ...DEFAULT_SETTINGS },
    timeline: new Parsers.TimelineStore(),
    translated: new Map(),
    inFlight: new Set(),
    activeRequests: 0,
    maxConcurrentRequests: 2,
    captureMode: "idle", // "network" | "texttrack" | "import" | "dom" | "idle"
    lastTrackBaseUrl: "",
    retryAfterTs: 0,
    lastError: "",
    lastUrl: location.href,
    usage: { promptTokens: 0, completionTokens: 0, costUsd: 0, cacheHits: 0 },
    activeVideo: null,
    videoResizeObserver: null,
    overlayHost: null,
    overlayBox: null,
    toastEl: null,
    toastTimer: null,
    linesEl: null,
    domFallbackTimer: null,
    domLastText: "",
    domHistory: [],
    domTranslated: "",
    domRequestSeq: 0,
    lastRenderedSignature: "",
    schedulerTimer: null,
    boundVideos: new WeakSet(),
    boundTracks: new WeakSet(),
    firstToastShown: false,
  };

  function canTranslate() {
    if (!state.settings.enabled) return false;
    if (String(state.settings.apiKey || "").trim()) return true;
    return String(state.settings.provider || "").trim().toLowerCase() === "ollama";
  }

  function resetUsage() {
    state.usage = { promptTokens: 0, completionTokens: 0, costUsd: 0, cacheHits: 0 };
  }

  function accumulateUsage(resp) {
    if (!resp) return;
    if (resp.usage) {
      state.usage.promptTokens += Math.max(0, Number(resp.usage.promptTokens) || 0);
      state.usage.completionTokens += Math.max(0, Number(resp.usage.completionTokens) || 0);
      state.usage.costUsd += Math.max(0, Number(resp.usage.costUsd) || 0);
    }
    if (resp.cacheHits) {
      state.usage.cacheHits += Math.max(0, Number(resp.cacheHits) || 0);
    }
  }

  function sendRuntime(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          if (chrome.runtime.lastError) {
            resolve(null);
            return;
          }
          resolve(resp || null);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  // --- Layer 1: Listen IMMEDIATELY at document_start so zero early hooks are missed ---
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== "KUMOSUB_SUBTITLE_HOOK") return;
    if (typeof data.body !== "string") return;
    ingestSubtitlePayload(data.body, data.url || "", "network");
  });

  function normalizeTrackBaseUrl(url) {
    const raw = String(url || "").trim();
    if (!raw) return "";
    const noQuery = raw.split(/[?#]/, 1)[0];
    return noQuery.replace(/\/[^/]*\d+\.(?:vtt|srt|ttml|xml|dfxp)$/i, "/").toLowerCase();
  }

  function ingestSubtitlePayload(body, url, sourceMode) {
    if (sourceMode !== "import" && state.captureMode === "import") {
      return 0;
    }
    const cues = Parsers.parseSubtitlePayload(body, url);
    if (!cues.length) return 0;

    if (sourceMode === "import") {
      resetTimeline("import");
    } else if (sourceMode === "network" && state.captureMode === "network") {
      const baseUrl = normalizeTrackBaseUrl(url);
      const span = cues[cues.length - 1].end - cues[0].start;
      if (
        baseUrl &&
        state.lastTrackBaseUrl &&
        baseUrl !== state.lastTrackBaseUrl &&
        cues.length >= 20 &&
        span > 60
      ) {
        resetTimeline("network");
      }
      if (baseUrl && cues.length >= 20 && span > 60) {
        state.lastTrackBaseUrl = baseUrl;
      } else if (!state.lastTrackBaseUrl && baseUrl) {
        state.lastTrackBaseUrl = baseUrl;
      }
    } else if (sourceMode === "network" && !state.lastTrackBaseUrl) {
      state.lastTrackBaseUrl = normalizeTrackBaseUrl(url);
    }

    const added = state.timeline.addCues(cues);
    if (added > 0) {
      if (state.captureMode === "idle" || state.captureMode === "dom" || sourceMode === "import") {
        state.captureMode = sourceMode;
      }
      updateNativeCaptionHiding();
      if (!state.firstToastShown || sourceMode === "import") {
        state.firstToastShown = true;
        showToast(
          sourceMode === "import"
            ? `已挂载本地字幕 ${state.timeline.size} 条 · 0 延迟预译中`
            : `已捕获 ${state.timeline.size} 条字幕 · 预译就绪`
        );
      }
      kickScheduler();
      renderOverlay();
    }
    return added;
  }

  function resetTimeline(nextMode) {
    state.timeline.clear();
    state.translated.clear();
    state.inFlight.clear();
    state.captureMode = nextMode || "idle";
    state.lastTrackBaseUrl = "";
    state.retryAfterTs = 0;
    state.lastError = "";
    state.lastRenderedSignature = "";
    state.firstToastShown = false;
    state.domLastText = "";
    state.domTranslated = "";
    state.domHistory = [];
    resetUsage();
    updateNativeCaptionHiding();
    renderOverlay();
  }

  // --- Video discovery & SPA navigation watch ---
  function findBestVideo() {
    const videos = document.querySelectorAll("video");
    let best = null;
    let bestArea = 0;
    for (let i = 0; i < videos.length; i++) {
      const v = videos[i];
      const rect = v.getBoundingClientRect();
      const area = Math.max(0, rect.width) * Math.max(0, rect.height);
      if (area > bestArea && rect.width >= 160 && rect.height >= 90) {
        bestArea = area;
        best = v;
      }
    }
    return best;
  }

  function bindVideo(video) {
    if (!video || state.boundVideos.has(video)) return;
    state.boundVideos.add(video);

    video.addEventListener("timeupdate", () => {
      if (video === state.activeVideo) {
        renderOverlay();
        kickScheduler();
      }
    });
    video.addEventListener("seeked", () => {
      if (video === state.activeVideo) {
        state.lastRenderedSignature = "";
        renderOverlay();
        kickScheduler();
      }
    });
    video.addEventListener("play", () => {
      if (video === state.activeVideo) {
        kickScheduler();
      }
    });
    attachTextTracks(video);
  }

  function attachTextTracks(video) {
    if (!video || !video.textTracks) return;
    const scanTracks = () => {
      const tracks = video.textTracks;
      for (let i = 0; i < tracks.length; i++) {
        const track = tracks[i];
        if (track.kind !== "subtitles" && track.kind !== "captions") continue;
        if (!state.boundTracks.has(track)) {
          state.boundTracks.add(track);
          track.addEventListener("cuechange", () => readCuesFromTrack(track));
        }
        readCuesFromTrack(track);
      }
    };
    scanTracks();
    if (typeof video.textTracks.addEventListener === "function") {
      video.textTracks.addEventListener("addtrack", scanTracks);
    }
  }

  function readCuesFromTrack(track) {
    if (state.captureMode === "import" || state.captureMode === "network") return;
    const list = track && track.cues;
    if (!list || list.length === 0) return;
    const extracted = [];
    for (let i = 0; i < list.length; i++) {
      const cue = list[i];
      if (!cue || cue.text == null) continue;
      const text = Parsers.stripRubyAndTags(String(cue.text));
      if (!text) continue;
      extracted.push({
        start: Number(cue.startTime),
        end: Number(cue.endTime),
        text,
      });
    }
    if (extracted.length > 0) {
      const added = state.timeline.addCues(extracted);
      if (added > 0) {
        state.captureMode = "texttrack";
        updateNativeCaptionHiding();
        if (!state.firstToastShown) {
          state.firstToastShown = true;
          showToast(`已读取视频轨道 ${state.timeline.size} 条字幕`);
        }
        kickScheduler();
        renderOverlay();
      }
    }
  }

  function refreshActiveVideo() {
    if (location.href !== state.lastUrl) {
      state.lastUrl = location.href;
      resetTimeline("idle");
    }
    const candidate = findBestVideo();
    if (candidate) {
      if (candidate !== state.activeVideo) {
        state.activeVideo = candidate;
        observeActiveVideo(candidate);
      }
      bindVideo(candidate);
      if (state.captureMode === "idle" || state.captureMode === "texttrack") {
        attachTextTracks(candidate);
      }
    }
    positionOverlay();
  }

  function observeActiveVideo(video) {
    if (typeof ResizeObserver !== "function") return;
    if (state.videoResizeObserver) {
      try {
        state.videoResizeObserver.disconnect();
      } catch (_) {}
    }
    state.videoResizeObserver = new ResizeObserver(() => {
      positionOverlay();
    });
    try {
      state.videoResizeObserver.observe(video);
    } catch (_) {}
  }

  // --- Layer 3: DOM Caption Fallback (only when no timeline cues captured) ---
  function pollDomCaptionsFallback() {
    if (!canTranslate()) return;
    if (state.timeline.size > 0) return;
    if (!state.activeVideo) return;

    let found = "";
    for (const selector of DOM_CAPTION_SELECTORS) {
      const nodes = document.querySelectorAll(selector);
      if (!nodes.length) continue;
      const parts = [];
      nodes.forEach((n) => {
        const t = Parsers.stripRubyAndTags(n.innerText || n.textContent || "");
        if (t) parts.push(t);
      });
      if (parts.length) {
        found = parts.join("\n").trim();
        break;
      }
    }

    if (!found || found === state.domLastText) return;
    state.captureMode = "dom";
    state.domLastText = found;
    state.domTranslated = "";
    const reqId = ++state.domRequestSeq;
    renderOverlay();

    sendRuntime({
      type: "TRANSLATE_BATCH",
      items: [{ id: reqId, text: found }],
      context: state.domHistory.slice(-8),
    }).then((resp) => {
      if (reqId !== state.domRequestSeq) return;
      if (resp && resp.ok && resp.translations) {
        accumulateUsage(resp);
        const zh = String(resp.translations[String(reqId)] || "").trim();
        state.domTranslated = zh;
        if (zh) {
          state.domHistory.push({ s: found, t: zh });
          if (state.domHistory.length > 12) state.domHistory.shift();
        }
        renderOverlay();
      }
    });
  }

  // --- Look-ahead Batch Pre-Translation Scheduler ---
  function kickScheduler() {
    if (!canTranslate()) return;
    if (state.timeline.size === 0) return;
    if (state.activeRequests >= state.maxConcurrentRequests) return;
    if (Date.now() < state.retryAfterTs) return;

    const currentTime = state.activeVideo ? state.activeVideo.currentTime || 0 : 0;
    const batch = state.timeline.pickNextBatch(
      currentTime,
      state.translated,
      state.inFlight,
      20,
      6
    );
    if (!batch || batch.items.length === 0) return;

    for (const item of batch.items) {
      state.inFlight.add(item.id);
    }
    state.activeRequests++;

    sendRuntime({
      type: "TRANSLATE_BATCH",
      items: batch.items,
      context: batch.context,
    })
      .then((resp) => {
        if (resp && resp.ok && resp.translations) {
          state.lastError = "";
          state.retryAfterTs = 0;
          accumulateUsage(resp);
          for (const item of batch.items) {
            const key = String(item.id);
            if (Object.prototype.hasOwnProperty.call(resp.translations, key)) {
              state.translated.set(item.id, resp.translations[key]);
            }
          }
          renderOverlay();
        } else if (resp && resp.error) {
          state.lastError = resp.error;
          state.retryAfterTs = Date.now() + 6000;
        }
      })
      .finally(() => {
        for (const item of batch.items) {
          state.inFlight.delete(item.id);
        }
        state.activeRequests = Math.max(0, state.activeRequests - 1);
        if (
          state.activeRequests < state.maxConcurrentRequests &&
          !state.lastError &&
          Date.now() >= state.retryAfterTs
        ) {
          setTimeout(kickScheduler, 60);
        }
      });
  }

  // --- Hide Native Subtitles Style Management ---
  function updateNativeCaptionHiding() {
    const shouldHide =
      Boolean(state.settings.enabled) &&
      Boolean(state.settings.hideNativeSubtitles) &&
      state.timeline.size > 0 &&
      state.captureMode !== "dom";

    const existing = document.getElementById(NATIVE_HIDE_STYLE_ID);
    if (shouldHide) {
      if (!existing && (document.head || document.documentElement)) {
        const style = document.createElement("style");
        style.id = NATIVE_HIDE_STYLE_ID;
        style.textContent = NATIVE_HIDE_CSS;
        (document.head || document.documentElement).appendChild(style);
      }
    } else if (existing) {
      existing.remove();
    }
  }

  // --- Fullscreen-safe Shadow DOM Overlay ---
  function ensureOverlay() {
    if (state.overlayHost) return state.overlayHost;
    if (!document.documentElement) return null;

    const host = document.createElement("div");
    host.id = "kumosub-ext-overlay";
    host.style.cssText = [
      "position: fixed",
      "left: 0",
      "top: 0",
      "width: 0",
      "height: 0",
      "z-index: 2147483647",
      "pointer-events: none",
      "display: block",
    ].join(";");

    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
      .ks-wrap {
        position: fixed;
        pointer-events: none;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: flex-end;
        box-sizing: border-box;
        padding: 0 5%;
        font-family: "Microsoft YaHei UI", "PingFang SC", "Noto Sans CJK SC", sans-serif;
      }
      .ks-toast {
        margin-bottom: 10px;
        padding: 5px 14px;
        border-radius: 999px;
        background: rgba(20, 26, 38, 0.88);
        border: 1px solid rgba(110, 175, 255, 0.45);
        color: #EAF2FF;
        font-size: 12px;
        line-height: 1.4;
        opacity: 0;
        transition: opacity 0.25s ease;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
      }
      .ks-toast.visible { opacity: 1; }
      .ks-box {
        display: none;
        flex-direction: column;
        align-items: center;
        max-width: 92%;
        padding: 7px 16px;
        border-radius: 10px;
        text-align: center;
        white-space: pre-line;
      }
      .ks-box.visible { display: flex; }
      .ks-src {
        color: rgba(232, 238, 248, 0.92);
        font-family: "Yu Gothic UI", "Meiryo", "Microsoft YaHei UI", sans-serif;
        font-weight: 500;
        line-height: 1.35;
        text-shadow: 0 1px 4px rgba(0, 0, 0, 0.95), 0 0 2px rgba(0, 0, 0, 0.95);
        margin: 1px 0;
      }
      .ks-zh {
        color: #FFFFFF;
        font-weight: 700;
        line-height: 1.35;
        text-shadow: 0 2px 6px rgba(0, 0, 0, 0.96), 0 0 2px rgba(0, 0, 0, 0.98);
        margin: 1px 0;
      }
    `;

    const wrap = document.createElement("div");
    wrap.className = "ks-wrap";
    const toast = document.createElement("div");
    toast.className = "ks-toast";
    const box = document.createElement("div");
    box.className = "ks-box";
    wrap.appendChild(toast);
    wrap.appendChild(box);

    shadow.appendChild(style);
    shadow.appendChild(wrap);

    state.overlayHost = host;
    state.overlayBox = wrap;
    state.linesEl = box;
    state.toastEl = toast;

    mountOverlayToCorrectParent();
    return host;
  }

  function mountOverlayToCorrectParent() {
    if (!state.overlayHost) return;
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    const target =
      fsEl && fsEl.tagName !== "VIDEO" ? fsEl : document.documentElement || document.body;
    if (target && state.overlayHost.parentNode !== target) {
      target.appendChild(state.overlayHost);
    }
  }

  function positionOverlay() {
    const wrap = state.overlayBox;
    if (!wrap) return;
    const video = state.activeVideo;
    if (!video || !state.settings.enabled) {
      wrap.style.display = "none";
      return;
    }
    const rect = video.getBoundingClientRect();
    if (rect.width < 120 || rect.height < 80) {
      wrap.style.display = "none";
      return;
    }

    const bottomPx =
      rect.height * (Math.max(1, Math.min(35, Number(state.settings.bottomOffsetPct) || 8)) / 100);
    wrap.style.display = "flex";
    wrap.style.left = `${rect.left}px`;
    wrap.style.top = `${rect.top}px`;
    wrap.style.width = `${rect.width}px`;
    wrap.style.height = `${Math.max(40, rect.height - bottomPx)}px`;
  }

  function showToast(text) {
    ensureOverlay();
    if (!state.toastEl) return;
    state.toastEl.textContent = `KumoSub · ${text}`;
    state.toastEl.classList.add("visible");
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      if (state.toastEl) state.toastEl.classList.remove("visible");
    }, 3400);
  }

  function renderOverlay() {
    ensureOverlay();
    const box = state.linesEl;
    if (!box) return;
    positionOverlay();

    if (!state.settings.enabled) {
      box.classList.remove("visible");
      return;
    }

    let srcText = "";
    let zhText = "";

    if (state.timeline.size > 0 && state.activeVideo) {
      const active = state.timeline.getActiveCues(state.activeVideo.currentTime || 0);
      if (active.length > 0) {
        srcText = active.map((c) => c.text).join("\n");
        const zhParts = active
          .map((c) => (state.translated.has(c.id) ? state.translated.get(c.id) : ""))
          .filter((t) => String(t).trim().length > 0);
        zhText = zhParts.join("\n");
      }
    } else if (state.captureMode === "dom" && state.domLastText) {
      srcText = state.domLastText;
      zhText = state.domTranslated;
    }

    const showSrc = Boolean(state.settings.bilingual) && Boolean(srcText);
    const showZh = Boolean(zhText);
    const sig = `${showSrc}|${showZh}|${state.settings.sourceOnTop}|${state.settings.zhFontSize}|${state.settings.srcFontSize}|${state.settings.bgOpacity}|${srcText}|${zhText}`;
    if (sig === state.lastRenderedSignature) return;
    state.lastRenderedSignature = sig;

    if (!showSrc && !showZh) {
      box.classList.remove("visible");
      box.textContent = "";
      return;
    }

    const bgAlpha = Math.max(0, Math.min(100, Number(state.settings.bgOpacity) || 0)) / 100;
    box.style.background = `rgba(10, 12, 18, ${bgAlpha.toFixed(2)})`;
    box.textContent = "";

    const makeLine = (cls, text, size) => {
      const el = document.createElement("div");
      el.className = cls;
      el.style.fontSize = `${size}px`;
      el.textContent = text;
      return el;
    };

    const zhEl = showZh ? makeLine("ks-zh", zhText, state.settings.zhFontSize || 26) : null;
    const srcEl = showSrc ? makeLine("ks-src", srcText, state.settings.srcFontSize || 15) : null;

    if (state.settings.sourceOnTop) {
      if (srcEl) box.appendChild(srcEl);
      if (zhEl) box.appendChild(zhEl);
    } else {
      if (zhEl) box.appendChild(zhEl);
      if (srcEl) box.appendChild(srcEl);
    }
    box.classList.add("visible");
  }

  // --- Popup / Background Message Handling ---
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    const type = message && message.type;

    if (type === "GET_PAGE_STATUS") {
      const payload = {
        hasVideo: Boolean(state.activeVideo),
        cueCount: state.timeline.size,
        translatedCount: state.translated.size,
        captureMode: state.captureMode,
        lastError: state.lastError,
        url: location.href,
        usage: { ...state.usage },
      };
      if (window !== window.top && !payload.hasVideo && payload.cueCount === 0) {
        return false;
      }
      if (
        window === window.top &&
        !payload.hasVideo &&
        payload.cueCount === 0 &&
        document.querySelectorAll("iframe").length > 0
      ) {
        setTimeout(() => sendResponse(payload), 60);
        return true;
      }
      sendResponse(payload);
      return false;
    }

    if (type === "SETTINGS_UPDATED") {
      const prevContext = state.settings.dramaContext;
      const prevModel = state.settings.model;
      const prevLang = state.settings.targetLanguage;
      const prevSrcLang = state.settings.sourceLanguage;
      const prevProvider = state.settings.provider;
      state.settings = { ...DEFAULT_SETTINGS, ...(message.settings || {}) };

      state.retryAfterTs = 0;
      state.lastError = "";

      if (
        state.settings.dramaContext !== prevContext ||
        state.settings.model !== prevModel ||
        state.settings.targetLanguage !== prevLang ||
        state.settings.sourceLanguage !== prevSrcLang ||
        state.settings.provider !== prevProvider
      ) {
        state.translated.clear();
        state.inFlight.clear();
      }
      state.lastRenderedSignature = "";
      updateNativeCaptionHiding();
      positionOverlay();
      renderOverlay();
      kickScheduler();
      sendResponse({ ok: true });
      return false;
    }

    if (type === "IMPORT_SUBTITLE_FILE") {
      if (window !== window.top && !state.activeVideo && state.timeline.size === 0) {
        return false;
      }
      if (
        window === window.top &&
        !state.activeVideo &&
        state.timeline.size === 0 &&
        document.querySelectorAll("iframe").length > 0
      ) {
        setTimeout(() => {
          const added = ingestSubtitlePayload(
            String(message.content || ""),
            String(message.filename || "import.srt"),
            "import"
          );
          sendResponse({ ok: added > 0, cueCount: state.timeline.size });
        }, 60);
        return true;
      }
      const added = ingestSubtitlePayload(
        String(message.content || ""),
        String(message.filename || "import.srt"),
        "import"
      );
      sendResponse({ ok: added > 0, cueCount: state.timeline.size });
      return false;
    }

    if (type === "EXPORT_SRT") {
      const cues = state.timeline.all();
      const srt = Parsers.exportTimelineToSrt(cues, state.translated, state.settings.bilingual);
      sendResponse({ ok: Boolean(srt), srt, count: cues.length });
      return false;
    }

    if (type === "CLEAR_SUBTITLES") {
      resetTimeline("idle");
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  // --- Boot & Event Listeners ---
  sendRuntime({ type: "GET_SETTINGS" }).then((resp) => {
    if (resp && resp.ok && resp.settings) {
      state.settings = { ...DEFAULT_SETTINGS, ...resp.settings };
      updateNativeCaptionHiding();
      renderOverlay();
      kickScheduler();
    }
  });

  document.addEventListener("fullscreenchange", () => {
    mountOverlayToCorrectParent();
    positionOverlay();
  });
  document.addEventListener("webkitfullscreenchange", () => {
    mountOverlayToCorrectParent();
    positionOverlay();
  });
  window.addEventListener("resize", positionOverlay, { passive: true });
  window.addEventListener("scroll", positionOverlay, { passive: true });

  setInterval(() => {
    refreshActiveVideo();
    pollDomCaptionsFallback();
  }, 500);

  state.schedulerTimer = setInterval(kickScheduler, 1200);
})();
