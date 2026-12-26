/* KumoSub content script: 3-layer subtitle capture, look-ahead batch pre-translation,
 * collapsible side transcript timeline panel, and fullscreen-safe Shadow DOM overlay.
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
    showSidePanel: false,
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
    panelOpen: false,
    panelListSig: "",
    panelManualScrollUntil: 0,
    panelProgrammaticScroll: false,
    activeCueIdsKey: "",
    activeVideo: null,
    videoResizeObserver: null,
    overlayHost: null,
    overlayBox: null,
    toastEl: null,
    toastTimer: null,
    linesEl: null,
    panelTabEl: null,
    panelEl: null,
    panelCountEl: null,
    panelListEl: null,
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

  function formatClock(sec) {
    const total = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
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
      renderSidePanel();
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
    state.panelListSig = "";
    state.activeCueIdsKey = "";
    state.firstToastShown = false;
    state.domLastText = "";
    state.domTranslated = "";
    state.domHistory = [];
    resetUsage();
    updateNativeCaptionHiding();
    renderOverlay();
    renderSidePanel();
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
        highlightActiveCueInPanel();
        kickScheduler();
      }
    });
    video.addEventListener("seeked", () => {
      if (video === state.activeVideo) {
        state.lastRenderedSignature = "";
        state.activeCueIdsKey = "";
        renderOverlay();
        highlightActiveCueInPanel();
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
        renderSidePanel();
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
          renderSidePanel();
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

  // --- Fullscreen-safe Shadow DOM Overlay + Collapsible Transcript Drawer ---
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
      .ks-panel-tab {
        position: fixed;
        pointer-events: auto;
        display: none;
        align-items: center;
        justify-content: center;
        padding: 10px 7px;
        writing-mode: vertical-rl;
        text-orientation: mixed;
        letter-spacing: 2px;
        font-family: "Microsoft YaHei UI", "PingFang SC", sans-serif;
        font-size: 12px;
        font-weight: 600;
        color: #E8F1FF;
        background: rgba(15, 22, 36, 0.82);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        border: 1px solid rgba(56, 189, 248, 0.35);
        border-right: none;
        border-radius: 10px 0 0 10px;
        cursor: pointer;
        box-shadow: -4px 4px 18px rgba(0, 0, 0, 0.42);
        transition: background 0.18s ease, border-color 0.18s ease;
        user-select: none;
      }
      .ks-panel-tab:hover {
        background: rgba(24, 36, 58, 0.94);
        border-color: rgba(56, 189, 248, 0.72);
      }
      .ks-panel-tab.visible {
        display: flex;
      }
      .ks-panel {
        position: fixed;
        pointer-events: auto;
        display: none;
        flex-direction: column;
        width: 310px;
        box-sizing: border-box;
        font-family: "Microsoft YaHei UI", "PingFang SC", "Noto Sans CJK SC", sans-serif;
        background: rgba(11, 16, 28, 0.86);
        backdrop-filter: blur(16px);
        -webkit-backdrop-filter: blur(16px);
        border-left: 1px solid rgba(110, 175, 255, 0.28);
        border-top: 1px solid rgba(110, 175, 255, 0.18);
        border-bottom: 1px solid rgba(110, 175, 255, 0.18);
        border-radius: 10px 0 0 10px;
        box-shadow: -8px 0 28px rgba(0, 0, 0, 0.48);
        color: #E8EDF6;
        overflow: hidden;
      }
      .ks-panel.visible {
        display: flex;
      }
      .ks-panel-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 10px 12px;
        border-bottom: 1px solid rgba(148, 163, 184, 0.18);
        background: rgba(15, 23, 42, 0.72);
        flex-shrink: 0;
      }
      .ks-panel-title {
        font-size: 13px;
        font-weight: 700;
        color: #F1F5F9;
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .ks-panel-count {
        font-size: 11px;
        font-weight: 600;
        color: #7DD3FC;
        background: rgba(56, 189, 248, 0.14);
        border: 1px solid rgba(56, 189, 248, 0.30);
        border-radius: 999px;
        padding: 1px 7px;
      }
      .ks-panel-close {
        appearance: none;
        border: 1px solid rgba(148, 163, 184, 0.25);
        background: rgba(30, 41, 59, 0.7);
        color: #CBD5E1;
        width: 24px;
        height: 24px;
        border-radius: 6px;
        font-size: 15px;
        line-height: 1;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .ks-panel-close:hover {
        background: rgba(51, 65, 85, 0.95);
        color: #FFFFFF;
      }
      .ks-panel-list {
        flex: 1;
        overflow-y: auto;
        padding: 6px;
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .ks-panel-list::-webkit-scrollbar {
        width: 6px;
      }
      .ks-panel-list::-webkit-scrollbar-thumb {
        background: rgba(148, 163, 184, 0.30);
        border-radius: 999px;
      }
      .ks-cue-row {
        display: flex;
        flex-direction: column;
        gap: 2px;
        padding: 7px 9px;
        border-radius: 7px;
        border: 1px solid transparent;
        background: rgba(255, 255, 255, 0.02);
        cursor: pointer;
        text-align: left;
        transition: background 0.15s ease, border-color 0.15s ease;
      }
      .ks-cue-row:hover {
        background: rgba(56, 189, 248, 0.10);
        border-color: rgba(56, 189, 248, 0.28);
      }
      .ks-cue-row.active {
        background: rgba(45, 91, 255, 0.24);
        border-color: rgba(56, 189, 248, 0.65);
        box-shadow: inset 3px 0 0 #38BDF8;
      }
      .ks-cue-time {
        font-size: 10px;
        font-weight: 600;
        color: #7DD3FC;
        font-variant-numeric: tabular-nums;
      }
      .ks-cue-src {
        font-family: "Yu Gothic UI", "Meiryo", "Microsoft YaHei UI", sans-serif;
        font-size: 11px;
        line-height: 1.35;
        color: rgba(203, 213, 225, 0.88);
        white-space: pre-line;
      }
      .ks-cue-zh {
        font-size: 12.5px;
        font-weight: 600;
        line-height: 1.38;
        color: #FFFFFF;
        white-space: pre-line;
      }
      .ks-cue-zh.pending {
        color: #64748B;
        font-weight: 400;
        font-style: italic;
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

    // Collapsible right-side Transcript Timeline button & drawer
    const panelTab = document.createElement("button");
    panelTab.type = "button";
    panelTab.className = "ks-panel-tab";
    panelTab.textContent = "📜 台词";
    panelTab.title = "展开 / 收起台词时间轴";
    panelTab.addEventListener("click", (e) => {
      e.stopPropagation();
      setSidePanelOpen(!state.panelOpen);
    });

    const panel = document.createElement("div");
    panel.className = "ks-panel";
    panel.addEventListener("click", (e) => e.stopPropagation());
    panel.addEventListener("dblclick", (e) => e.stopPropagation());
    panel.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
    panel.addEventListener("keydown", (e) => e.stopPropagation());

    const header = document.createElement("div");
    header.className = "ks-panel-header";
    const titleWrap = document.createElement("div");
    titleWrap.className = "ks-panel-title";
    const titleText = document.createElement("span");
    titleText.textContent = "台词时间轴";
    const countBadge = document.createElement("span");
    countBadge.className = "ks-panel-count";
    countBadge.textContent = "0";
    titleWrap.appendChild(titleText);
    titleWrap.appendChild(countBadge);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "ks-panel-close";
    closeBtn.textContent = "×";
    closeBtn.title = "收起台词本";
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      setSidePanelOpen(false);
    });
    header.appendChild(titleWrap);
    header.appendChild(closeBtn);

    const listEl = document.createElement("div");
    listEl.className = "ks-panel-list";
    listEl.addEventListener(
      "scroll",
      () => {
        if (state.panelProgrammaticScroll) return;
        state.panelManualScrollUntil = Date.now() + 4000;
      },
      { passive: true }
    );

    panel.appendChild(header);
    panel.appendChild(listEl);

    shadow.appendChild(style);
    shadow.appendChild(wrap);
    shadow.appendChild(panelTab);
    shadow.appendChild(panel);

    state.overlayHost = host;
    state.overlayBox = wrap;
    state.linesEl = box;
    state.toastEl = toast;
    state.panelTabEl = panelTab;
    state.panelEl = panel;
    state.panelCountEl = countBadge;
    state.panelListEl = listEl;

    mountOverlayToCorrectParent();
    return host;
  }

  function setSidePanelOpen(open) {
    state.panelOpen = Boolean(open);
    state.panelListSig = "";
    renderSidePanel();
    positionOverlay();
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
    const tab = state.panelTabEl;
    const panel = state.panelEl;
    if (!wrap) return;
    const video = state.activeVideo;
    if (!video || !state.settings.enabled) {
      wrap.style.display = "none";
      if (tab) tab.classList.remove("visible");
      if (panel) panel.classList.remove("visible");
      return;
    }
    const rect = video.getBoundingClientRect();
    if (rect.width < 120 || rect.height < 80) {
      wrap.style.display = "none";
      if (tab) tab.classList.remove("visible");
      if (panel) panel.classList.remove("visible");
      return;
    }

    const panelAllowed = state.timeline.size > 0 && rect.width >= 360;
    const drawerWidth = Math.min(310, Math.max(240, Math.floor(rect.width * 0.34)));
    const reserveRight = panelAllowed && state.panelOpen ? drawerWidth : 0;

    const bottomPx =
      rect.height * (Math.max(1, Math.min(35, Number(state.settings.bottomOffsetPct) || 8)) / 100);
    wrap.style.display = "flex";
    wrap.style.left = `${rect.left}px`;
    wrap.style.top = `${rect.top}px`;
    wrap.style.width = `${Math.max(120, rect.width - reserveRight)}px`;
    wrap.style.height = `${Math.max(40, rect.height - bottomPx)}px`;

    if (tab && panel) {
      if (!panelAllowed) {
        tab.classList.remove("visible");
        panel.classList.remove("visible");
      } else {
        const rightEdge = Math.max(0, window.innerWidth - rect.right);
        if (state.panelOpen) {
          tab.classList.remove("visible");
          panel.classList.add("visible");
          panel.style.width = `${drawerWidth}px`;
          panel.style.top = `${Math.max(8, rect.top + 8)}px`;
          panel.style.right = `${rightEdge}px`;
          panel.style.height = `${Math.max(160, rect.height - 16)}px`;
        } else {
          panel.classList.remove("visible");
          tab.classList.add("visible");
          tab.style.right = `${rightEdge}px`;
          tab.style.top = `${Math.max(24, rect.top + rect.height / 2 - 42)}px`;
        }
      }
    }
  }

  function renderSidePanel() {
    ensureOverlay();
    if (!state.panelListEl || !state.panelCountEl) return;
    positionOverlay();
    state.panelCountEl.textContent = String(state.timeline.size);

    if (!state.panelOpen || state.timeline.size === 0) return;

    const sig = `${state.timeline.size}|${state.translated.size}|${state.settings.bilingual}|${state.settings.sourceOnTop}`;
    if (sig === state.panelListSig) {
      highlightActiveCueInPanel();
      return;
    }
    state.panelListSig = sig;

    const listEl = state.panelListEl;
    const prevScrollTop = listEl.scrollTop;
    const frag = document.createDocumentFragment();
    const cues = state.timeline.all();

    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      const row = document.createElement("div");
      row.className = "ks-cue-row";
      row.dataset.cueId = String(cue.id);
      row.addEventListener("click", (e) => {
        e.stopPropagation();
        if (state.activeVideo) {
          state.activeVideo.currentTime = Math.max(0, cue.start);
          state.lastRenderedSignature = "";
          state.activeCueIdsKey = "";
          renderOverlay();
          highlightActiveCueInPanel(true);
        }
      });

      const timeEl = document.createElement("div");
      timeEl.className = "ks-cue-time";
      timeEl.textContent = formatClock(cue.start);
      row.appendChild(timeEl);

      const srcEl = document.createElement("div");
      srcEl.className = "ks-cue-src";
      srcEl.textContent = cue.text;

      const zhRaw = state.translated.has(cue.id) ? String(state.translated.get(cue.id) || "") : "";
      const zhEl = document.createElement("div");
      zhEl.className = zhRaw ? "ks-cue-zh" : "ks-cue-zh pending";
      zhEl.textContent = zhRaw || (state.translated.has(cue.id) ? "" : "预译中...");

      if (state.settings.sourceOnTop) {
        row.appendChild(srcEl);
        if (zhEl.textContent) row.appendChild(zhEl);
      } else {
        if (zhEl.textContent) row.appendChild(zhEl);
        row.appendChild(srcEl);
      }
      frag.appendChild(row);
    }

    listEl.textContent = "";
    listEl.appendChild(frag);
    listEl.scrollTop = prevScrollTop;
    state.activeCueIdsKey = "";
    highlightActiveCueInPanel();
  }

  function highlightActiveCueInPanel(forceScroll = false) {
    if (!state.panelOpen || !state.panelListEl || !state.activeVideo) return;
    if (state.timeline.size === 0) return;

    const active = state.timeline.getActiveCues(state.activeVideo.currentTime || 0);
    const ids = active.map((c) => String(c.id));
    const key = ids.join(",");
    if (!forceScroll && key === state.activeCueIdsKey) return;
    state.activeCueIdsKey = key;

    const idSet = new Set(ids);
    let firstActive = null;
    const rows = state.panelListEl.querySelectorAll(".ks-cue-row");
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const matched = idSet.has(row.dataset.cueId);
      row.classList.toggle("active", matched);
      if (matched && !firstActive) firstActive = row;
    }

    if (firstActive && (forceScroll || Date.now() >= state.panelManualScrollUntil)) {
      state.panelProgrammaticScroll = true;
      try {
        firstActive.scrollIntoView({ block: "nearest", behavior: forceScroll ? "auto" : "smooth" });
      } catch (_) {
        firstActive.scrollIntoView(false);
      }
      setTimeout(() => {
        state.panelProgrammaticScroll = false;
      }, 250);
    }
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
        panelOpen: state.panelOpen,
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
      const prevPanel = state.settings.showSidePanel;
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
        state.panelListSig = "";
      }
      if (Boolean(state.settings.showSidePanel) !== Boolean(prevPanel)) {
        state.panelOpen = Boolean(state.settings.showSidePanel);
        state.panelListSig = "";
      }
      state.lastRenderedSignature = "";
      updateNativeCaptionHiding();
      positionOverlay();
      renderOverlay();
      renderSidePanel();
      kickScheduler();
      sendResponse({ ok: true });
      return false;
    }

    if (type === "TOGGLE_SIDE_PANEL") {
      const nextOpen =
        typeof message.open === "boolean" ? message.open : !state.panelOpen;
      setSidePanelOpen(nextOpen);
      sendResponse({ ok: true, panelOpen: state.panelOpen });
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
      state.panelOpen = Boolean(state.settings.showSidePanel);
      updateNativeCaptionHiding();
      renderOverlay();
      renderSidePanel();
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
