/* KumoSub content script: preview-guarded 3-layer capture, bounded 3-min look-ahead,
 * cinema-grade Shadow DOM bilingual subtitles, hover/drag adjustment, and live audio merge.
 */
(function () {
  "use strict";

  if (window.__KUMOSUB_CONTENT_INSTALLED__) return;
  window.__KUMOSUB_CONTENT_INSTALLED__ = true;

  const Parsers = globalThis.KumoSubParsers;
  if (!Parsers) return;

  const STYLE_PRESETS = {
    cinema: {
      label: "影院描边",
      bgOpacity: 0,
      zhColor: "#FFFFFF",
      srcColor: "#E2E8F0",
      srcOpacity: 82,
      strokeWidth: 1.0,
      fontWeight: 600,
      lineGap: 8,
      letterSpacing: 1.5,
      maxWidthPct: 76,
    },
    classic: {
      label: "经典黄字",
      bgOpacity: 0,
      zhColor: "#FDE68A",
      srcColor: "#F1F5F9",
      srcOpacity: 84,
      strokeWidth: 1.2,
      fontWeight: 600,
      lineGap: 8,
      letterSpacing: 1.5,
      maxWidthPct: 76,
    },
    glass: {
      label: "毛玻璃胶囊",
      bgOpacity: 44,
      zhColor: "#FFFFFF",
      srcColor: "#DCE6F5",
      srcOpacity: 82,
      strokeWidth: 0,
      fontWeight: 600,
      lineGap: 8,
      letterSpacing: 1.2,
      maxWidthPct: 78,
    },
    box: {
      label: "Netflix黑底",
      bgOpacity: 74,
      zhColor: "#FFFFFF",
      srcColor: "#DCE6F5",
      srcOpacity: 85,
      strokeWidth: 0,
      fontWeight: 600,
      lineGap: 8,
      letterSpacing: 1.2,
      maxWidthPct: 80,
    },
  };
  const STYLE_ORDER = ["cinema", "classic", "glass", "box"];

  const DEFAULT_SETTINGS = {
    enabled: true,
    provider: "openai",
    apiKey: "",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-5.4-mini",
    realtimeModel: "gpt-realtime-2.1-mini",
    sourceLanguage: "auto",
    targetLanguage: "简体中文",
    dramaContext: "",
    bilingual: true,
    sourceOnTop: true,
    hideNativeSubtitles: true,
    stylePreset: "cinema",
    zhFontSize: 28,
    srcFontSize: 15,
    zhColor: "#FFFFFF",
    srcColor: "#E2E8F0",
    srcOpacity: 82,
    strokeWidth: 1.0,
    lineGap: 8,
    letterSpacing: 1.5,
    maxWidthPct: 76,
    fontWeight: 600,
    bottomOffsetPct: 4,
    bgOpacity: 0,
    timeOffsetSec: 0,
  };

  const LOOK_AHEAD_SECONDS = 180;
  const LIVE_FADE_MS = 6000;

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
    liveAudioActive: false,
    liveAudioStatus: "",
    liveSource: "",
    liveTranslated: "",
    liveUpdatedAt: 0,
    liveFadeTimer: null,
    activeVideo: null,
    videoResizeObserver: null,
    overlayHost: null,
    overlayBox: null,
    interactiveEl: null,
    hoverBarEl: null,
    stopLiveBtn: null,
    toastEl: null,
    toastTimer: null,
    linesEl: null,
    slotTopEl: null,
    slotBottomEl: null,
    suppressClickUntil: 0,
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

  function isPreview() {
    return Parsers.isPreviewPage(location.hostname, location.pathname);
  }

  function clamp(min, max, val) {
    return Math.max(min, Math.min(max, val));
  }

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

  function persistSettingPatch(patch) {
    state.settings = { ...state.settings, ...patch };
    sendRuntime({ type: "SAVE_SETTINGS", settings: patch });
  }

  // --- Layer 1: Listen IMMEDIATELY at document_start so zero early hooks are missed ---
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (isPreview()) return;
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
    if (sourceMode !== "import" && isPreview()) return 0;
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
            : `已捕获 ${state.timeline.size} 条字幕 · 播放后自动预译`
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

  function clearLiveAudioText() {
    state.liveSource = "";
    state.liveTranslated = "";
    state.liveUpdatedAt = 0;
    if (state.liveFadeTimer) {
      clearTimeout(state.liveFadeTimer);
      state.liveFadeTimer = null;
    }
  }

  // --- Video discovery & SPA navigation watch ---
  function findBestVideo() {
    if (isPreview()) return null;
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
    if (!video || !video.textTracks || isPreview()) return;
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
    if (isPreview()) return;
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
      if (state.liveAudioActive) {
        state.liveAudioActive = false;
        clearLiveAudioText();
        updateHoverLiveStopButton();
        sendRuntime({ type: "STOP_LIVE_AUDIO" });
      }
    }
    if (isPreview()) {
      state.activeVideo = null;
      positionOverlay();
      return;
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

  function getEffectiveTime() {
    const raw = state.activeVideo ? Number(state.activeVideo.currentTime || 0) : 0;
    const offset = Number(state.settings.timeOffsetSec) || 0;
    return Math.max(0, raw + offset);
  }

  // --- Layer 3: DOM Caption Fallback (only when no timeline cues captured) ---
  function pollDomCaptionsFallback() {
    if (!canTranslate() || isPreview()) return;
    if (state.timeline.size > 0) return;
    if (!state.activeVideo) return;

    const rect = state.activeVideo.getBoundingClientRect();
    const ready = Parsers.shouldStartTranslatingVideo(
      {
        width: rect.width,
        height: rect.height,
        paused: state.activeVideo.paused,
        readyState: state.activeVideo.readyState,
        currentTime: state.activeVideo.currentTime,
      },
      state.captureMode
    );
    if (!ready) return;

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

  // --- Bounded Look-Ahead Batch Pre-Translation Scheduler (3 min ahead) ---
  function kickScheduler() {
    if (!canTranslate()) return;
    if (state.timeline.size === 0) return;
    if (state.captureMode !== "import" && isPreview()) return;
    if (state.activeRequests >= state.maxConcurrentRequests) return;
    if (Date.now() < state.retryAfterTs) return;

    const video = state.activeVideo;
    const rect = video ? video.getBoundingClientRect() : null;
    const canStart = Parsers.shouldStartTranslatingVideo(
      video && rect
        ? {
            width: rect.width,
            height: rect.height,
            paused: video.paused,
            readyState: video.readyState,
            currentTime: video.currentTime,
          }
        : null,
      state.captureMode
    );
    if (!canStart) return;

    const effectiveTime = getEffectiveTime();
    const batch = state.timeline.pickNextBatch(
      effectiveTime,
      state.translated,
      state.inFlight,
      20,
      6,
      LOOK_AHEAD_SECONDS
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
      !isPreview() &&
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

  function updateHoverLiveStopButton() {
    if (!state.stopLiveBtn) return;
    state.stopLiveBtn.style.display = state.liveAudioActive ? "inline-flex" : "none";
  }

  function numSetting(val, fallback, min, max) {
    if (val == null || val === "") return fallback;
    const n = Number(val);
    return Number.isFinite(n) ? clamp(min, max, n) : fallback;
  }

  function handleQuickAction(act) {
    if (act === "font-down") {
      const next = clamp(16, 56, numSetting(state.settings.zhFontSize, 28, 16, 56) - 2);
      persistSettingPatch({ zhFontSize: next });
      showToast(`中文字号 ${next}px`);
      renderOverlay();
      return;
    }
    if (act === "font-up") {
      const next = clamp(16, 56, numSetting(state.settings.zhFontSize, 28, 16, 56) + 2);
      persistSettingPatch({ zhFontSize: next });
      showToast(`中文字号 ${next}px`);
      renderOverlay();
      return;
    }
    if (act === "cycle-style") {
      const curIdx = STYLE_ORDER.indexOf(state.settings.stylePreset || "cinema");
      const nextKey = STYLE_ORDER[(curIdx + 1) % STYLE_ORDER.length];
      const preset = STYLE_PRESETS[nextKey];
      const patch = {
        stylePreset: nextKey,
        bgOpacity: preset.bgOpacity,
        zhColor: preset.zhColor,
        srcColor: preset.srcColor,
        srcOpacity: preset.srcOpacity,
        strokeWidth: preset.strokeWidth,
        fontWeight: preset.fontWeight,
        lineGap: preset.lineGap,
        letterSpacing: preset.letterSpacing,
        maxWidthPct: preset.maxWidthPct,
      };
      persistSettingPatch(patch);
      showToast(`字幕样式：${preset.label}`);
      renderOverlay();
      return;
    }
    if (act === "toggle-bi") {
      const next = !state.settings.bilingual;
      persistSettingPatch({ bilingual: next });
      showToast(next ? "已开启双语对照" : "已切换为仅中文");
      renderOverlay();
      return;
    }
    if (act === "stop-live") {
      sendRuntime({ type: "STOP_LIVE_AUDIO" });
    }
  }

  // --- Fullscreen-safe Shadow DOM Cinema Overlay + Hover Quick-Bar + Vertical Drag ---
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
        padding: 0 3%;
        font-family: "Microsoft YaHei UI", "PingFang SC", "Noto Sans CJK SC", "Source Han Sans SC", sans-serif;
      }
      .ks-toast {
        position: absolute;
        bottom: calc(100% + 42px);
        left: 50%;
        transform: translateX(-50%);
        white-space: nowrap;
        padding: 5px 14px;
        border-radius: 999px;
        background: rgba(14, 19, 30, 0.88);
        border: 1px solid rgba(56, 189, 248, 0.42);
        color: #EAF2FF;
        font-size: 12px;
        line-height: 1.4;
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.22s ease;
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.38);
      }
      .ks-toast.visible { opacity: 1; }
      .ks-interactive {
        position: relative;
        display: none;
        flex-direction: column;
        align-items: center;
        pointer-events: auto;
        box-sizing: border-box;
      }
      .ks-interactive.visible {
        display: flex;
      }
      .ks-hover-bar {
        position: absolute;
        bottom: calc(100% + 8px);
        left: 50%;
        transform: translateX(-50%) translateY(3px);
        white-space: nowrap;
        display: flex;
        align-items: center;
        gap: 4px;
        padding: 4px 6px;
        border-radius: 999px;
        background: rgba(12, 16, 26, 0.78);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        border: 1px solid rgba(255, 255, 255, 0.16);
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.42);
        opacity: 0;
        transition: opacity 0.18s ease, transform 0.18s ease;
        pointer-events: none;
      }
      .ks-interactive:hover .ks-hover-bar,
      .ks-interactive.dragging .ks-hover-bar {
        opacity: 1;
        transform: translateX(-50%) translateY(0);
        pointer-events: auto;
      }
      .ks-qbtn {
        appearance: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: rgba(30, 41, 59, 0.72);
        color: #F1F5F9;
        font-family: inherit;
        font-size: 11px;
        font-weight: 600;
        line-height: 1;
        padding: 4px 8px;
        border-radius: 999px;
        cursor: pointer;
        user-select: none;
      }
      .ks-qbtn:hover {
        background: rgba(56, 189, 248, 0.28);
        border-color: rgba(56, 189, 248, 0.62);
      }
      .ks-stop-live {
        display: none;
        background: rgba(185, 28, 28, 0.80);
        border-color: rgba(248, 113, 113, 0.55);
      }
      .ks-stop-live:hover {
        background: rgba(220, 38, 38, 0.92);
      }
      .ks-box {
        display: flex;
        flex-direction: column;
        align-items: center;
        width: 100%;
        padding: 2px 4px;
        border-radius: 10px;
        text-align: center;
        background: transparent;
        cursor: ns-resize;
        user-select: none;
        border: 1px solid transparent;
        transition: border-color 0.15s ease;
      }
      .ks-interactive.dragging .ks-box {
        border-color: rgba(56, 189, 248, 0.55);
      }
      .ks-slot-top {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: flex-end;
        width: 100%;
      }
      .ks-slot-bottom {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: flex-start;
        width: 100%;
      }
      .ks-line {
        display: inline-block;
        width: fit-content;
        max-width: 100%;
        overflow-wrap: break-word;
        word-break: normal;
        paint-order: stroke fill;
        box-sizing: border-box;
      }
      .ks-src-line {
        font-family: "Yu Gothic UI", "Meiryo", "Segoe UI", "Microsoft YaHei UI", sans-serif;
        font-weight: 500;
        line-height: 1.46;
      }
      .ks-zh-line {
        line-height: 1.50;
      }
    `;

    const wrap = document.createElement("div");
    wrap.className = "ks-wrap";
    const toast = document.createElement("div");
    toast.className = "ks-toast";

    const interactive = document.createElement("div");
    interactive.className = "ks-interactive";

    const hoverBar = document.createElement("div");
    hoverBar.className = "ks-hover-bar";
    const buttons = [
      { act: "font-down", label: "A-", title: "缩小中文字号" },
      { act: "font-up", label: "A+", title: "放大中文字号" },
      { act: "cycle-style", label: "样式", title: "切换影院/黄字/毛玻璃/底框预设" },
      { act: "toggle-bi", label: "双语", title: "切换双语对照 / 仅中文" },
      { act: "stop-live", label: "⏹ 停听译", title: "停止实时听译", cls: "ks-stop-live" },
    ];
    for (const def of buttons) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = def.cls ? `ks-qbtn ${def.cls}` : "ks-qbtn";
      btn.textContent = def.label;
      btn.title = def.title;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        handleQuickAction(def.act);
      });
      btn.addEventListener("mousedown", (e) => e.stopPropagation());
      btn.addEventListener("dblclick", (e) => e.stopPropagation());
      hoverBar.appendChild(btn);
      if (def.act === "stop-live") state.stopLiveBtn = btn;
    }

    const box = document.createElement("div");
    box.className = "ks-box";
    box.title = "上下拖动调整字幕位置";

    box.addEventListener("click", (e) => {
      if (Date.now() < state.suppressClickUntil) {
        e.stopPropagation();
        e.preventDefault();
      }
    });
    box.addEventListener("dblclick", (e) => {
      if (Date.now() < state.suppressClickUntil) {
        e.stopPropagation();
        e.preventDefault();
      }
    });
    box.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || !state.activeVideo) return;
      const startY = e.clientY;
      const startPct = Number(state.settings.bottomOffsetPct);
      const safeStart = Number.isFinite(startPct) ? startPct : 7;
      const videoRect = state.activeVideo.getBoundingClientRect();
      const height = Math.max(120, videoRect.height);
      let moved = false;

      const onMove = (me) => {
        const deltaY = me.clientY - startY;
        if (!moved && Math.abs(deltaY) < 3) return;
        moved = true;
        interactive.classList.add("dragging");
        const nextPct = Math.round(clamp(1, 45, safeStart - (deltaY / height) * 100) * 10) / 10;
        state.settings.bottomOffsetPct = nextPct;
        positionOverlay();
      };

      const onUp = () => {
        window.removeEventListener("mousemove", onMove, true);
        window.removeEventListener("mouseup", onUp, true);
        interactive.classList.remove("dragging");
        if (moved) {
          state.suppressClickUntil = Date.now() + 300;
          persistSettingPatch({ bottomOffsetPct: state.settings.bottomOffsetPct });
          showToast(`底部位置 ${Math.round(state.settings.bottomOffsetPct)}%`);
        }
      };

      window.addEventListener("mousemove", onMove, true);
      window.addEventListener("mouseup", onUp, true);
    });

    const slotTop = document.createElement("div");
    slotTop.className = "ks-slot-top";
    const slotBottom = document.createElement("div");
    slotBottom.className = "ks-slot-bottom";
    box.appendChild(slotTop);
    box.appendChild(slotBottom);

    interactive.appendChild(toast);
    interactive.appendChild(hoverBar);
    interactive.appendChild(box);
    wrap.appendChild(interactive);

    shadow.appendChild(style);
    shadow.appendChild(wrap);

    state.overlayHost = host;
    state.overlayBox = wrap;
    state.interactiveEl = interactive;
    state.hoverBarEl = hoverBar;
    state.linesEl = box;
    state.slotTopEl = slotTop;
    state.slotBottomEl = slotBottom;
    state.toastEl = toast;
    updateHoverLiveStopButton();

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
    if (!video || !state.settings.enabled || (isPreview() && state.captureMode !== "import")) {
      wrap.style.display = "none";
      return;
    }
    const rect = video.getBoundingClientRect();
    if (rect.width < 120 || rect.height < 80) {
      wrap.style.display = "none";
      return;
    }

    const bottomPx = rect.height * (clamp(1, 45, Number(state.settings.bottomOffsetPct) || 7) / 100);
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
    }, 3200);
  }

  function styleLinePill(el, cfg) {
    const bgOpacity = numSetting(cfg.bgOpacity, 0, 0, 95);
    if (bgOpacity <= 0) {
      el.style.background = "transparent";
      el.style.backdropFilter = "none";
      el.style.webkitBackdropFilter = "none";
      el.style.border = "none";
      el.style.boxShadow = "none";
      el.style.borderRadius = "0";
      el.style.padding = "0 4px";
      el.style.margin = "1px 0";
      return;
    }
    const alpha = bgOpacity / 100;
    el.style.borderRadius = "7px";
    el.style.padding = "3px 13px";
    el.style.margin = "2px 0";
    if (cfg.stylePreset === "glass") {
      el.style.background = `rgba(12, 16, 26, ${alpha.toFixed(2)})`;
      el.style.backdropFilter = "blur(12px)";
      el.style.webkitBackdropFilter = "blur(12px)";
      el.style.border = "1px solid rgba(255, 255, 255, 0.13)";
      el.style.boxShadow = "0 4px 18px rgba(0, 0, 0, 0.28)";
    } else {
      el.style.background = `rgba(10, 12, 18, ${alpha.toFixed(2)})`;
      el.style.backdropFilter = "none";
      el.style.webkitBackdropFilter = "none";
      el.style.border = "none";
      el.style.boxShadow = "none";
    }
  }

  function appendLinesToSlot(slot, text, cls, size, opts, cfg) {
    slot.textContent = "";
    if (!text) return;
    const rawLines = String(text).split("\n");
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i].trim();
      if (!line) continue;
      const el = document.createElement("div");
      el.className = `ks-line ${cls}`;
      el.style.fontSize = `${size}px`;
      el.style.color = opts.color;
      el.style.opacity = String(opts.opacity);
      el.style.fontWeight = String(opts.weight);
      el.style.letterSpacing = `${opts.letterSpacing}px`;
      el.style.webkitTextStroke = opts.stroke;
      el.style.textShadow = opts.shadow;
      styleLinePill(el, cfg);
      el.textContent = line;
      slot.appendChild(el);
    }
  }

  function renderOverlay() {
    ensureOverlay();
    const interactive = state.interactiveEl;
    const box = state.linesEl;
    const slotTop = state.slotTopEl;
    const slotBottom = state.slotBottomEl;
    if (!box || !interactive || !slotTop || !slotBottom) return;
    positionOverlay();

    if (!state.settings.enabled || (isPreview() && state.captureMode !== "import")) {
      interactive.classList.remove("visible");
      return;
    }

    let srcText = "";
    let zhText = "";
    let timelineSrc = "";
    let timelineZh = "";

    if (state.timeline.size > 0 && state.activeVideo) {
      const active = state.timeline.getActiveCues(getEffectiveTime(), 2);
      if (active.length > 0) {
        timelineSrc = active.map((c) => c.text).join("\n");
        const seenZh = new Set();
        const zhParts = [];
        for (let i = 0; i < active.length; i++) {
          const id = active[i].id;
          if (!state.translated.has(id)) continue;
          const val = String(state.translated.get(id) || "").trim();
          if (!val) continue;
          const norm = val.replace(/\s+/g, " ").toLowerCase();
          if (seenZh.has(norm)) continue;
          seenZh.add(norm);
          zhParts.push(val);
        }
        timelineZh = zhParts.join("\n");
      }
    }

    const liveFresh =
      state.liveAudioActive &&
      Date.now() - state.liveUpdatedAt < LIVE_FADE_MS &&
      Boolean(state.liveTranslated || state.liveSource);
    const isPlaceholder = Parsers.isForeignLanguagePlaceholder(timelineSrc);

    if (timelineSrc && !isPlaceholder) {
      srcText = timelineSrc;
      zhText = timelineZh;
    } else if (liveFresh) {
      srcText = state.liveSource;
      zhText = state.liveTranslated;
    } else if (timelineSrc) {
      srcText = timelineSrc;
      zhText = timelineZh;
    } else if (state.captureMode === "dom" && state.domLastText) {
      srcText = state.domLastText;
      zhText = state.domTranslated;
    }

    const cfg = state.settings;
    const showSrc = Boolean(cfg.bilingual) && Boolean(srcText);
    const showZh = Boolean(zhText);
    const sig = [
      showSrc,
      showZh,
      cfg.bilingual,
      cfg.stylePreset,
      cfg.sourceOnTop,
      cfg.zhFontSize,
      cfg.srcFontSize,
      cfg.zhColor,
      cfg.srcColor,
      cfg.srcOpacity,
      cfg.strokeWidth,
      cfg.lineGap,
      cfg.letterSpacing,
      cfg.maxWidthPct,
      cfg.fontWeight,
      cfg.bgOpacity,
      srcText,
      zhText,
    ].join("|");
    if (sig === state.lastRenderedSignature) return;
    state.lastRenderedSignature = sig;

    if (!showSrc && !showZh) {
      interactive.classList.remove("visible");
      slotTop.textContent = "";
      slotBottom.textContent = "";
      return;
    }

    const maxWidthPct = numSetting(cfg.maxWidthPct, 76, 50, 94);
    interactive.style.width = `${maxWidthPct}%`;

    const lineGap = numSetting(cfg.lineGap, 8, 2, 20);
    box.style.gap = `${lineGap}px`;

    const zhSize = numSetting(cfg.zhFontSize, 28, 16, 56);
    const srcSize = numSetting(cfg.srcFontSize, 15, 12, 36);
    const strokeW = numSetting(cfg.strokeWidth, 1.0, 0, 3);
    const letterSpacing = numSetting(cfg.letterSpacing, 1.5, 0, 4);
    const bgOpacity = numSetting(cfg.bgOpacity, 0, 0, 95);

    const zhOpts = {
      color: cfg.zhColor || "#FFFFFF",
      opacity: 1,
      weight: numSetting(cfg.fontWeight, 600, 400, 800),
      letterSpacing: letterSpacing.toFixed(1),
      stroke: strokeW > 0 ? `${strokeW.toFixed(1)}px rgba(0, 0, 0, 0.90)` : "0px transparent",
      shadow:
        "0 1px 2px rgba(0, 0, 0, 0.96), 0 2px 8px rgba(0, 0, 0, 0.86), 0 0 18px rgba(0, 0, 0, 0.50)",
    };
    const srcOpts = {
      color: cfg.srcColor || "#E2E8F0",
      opacity: numSetting(cfg.srcOpacity, 82, 40, 100) / 100,
      weight: 500,
      letterSpacing: (letterSpacing * 0.45).toFixed(1),
      stroke:
        strokeW > 0 ? `${(strokeW * 0.65).toFixed(1)}px rgba(0, 0, 0, 0.85)` : "0px transparent",
      shadow: "0 1px 2px rgba(0, 0, 0, 0.94), 0 2px 6px rgba(0, 0, 0, 0.78)",
    };

    // Fixed-seam dual-slot anchor: bottom slot reserves 2 lines so Line 1 NEVER jumps.
    const bottomIsZh = Boolean(cfg.sourceOnTop) || !Boolean(cfg.bilingual);
    const bottomFontPx = bottomIsZh ? zhSize : srcSize;
    const bottomLineRatio = bottomIsZh ? 1.5 : 1.46;
    const pillPadPx = bgOpacity > 0 ? 10 : 2;
    slotBottom.style.minHeight = `${Math.ceil((bottomFontPx * bottomLineRatio + pillPadPx) * 2)}px`;

    if (!cfg.bilingual) {
      slotTop.style.display = "none";
      slotTop.textContent = "";
      appendLinesToSlot(slotBottom, showZh ? zhText : "", "ks-zh-line", zhSize, zhOpts, cfg);
    } else if (cfg.sourceOnTop) {
      slotTop.style.display = "flex";
      appendLinesToSlot(slotTop, showSrc ? srcText : "", "ks-src-line", srcSize, srcOpts, cfg);
      appendLinesToSlot(slotBottom, showZh ? zhText : "", "ks-zh-line", zhSize, zhOpts, cfg);
    } else {
      slotTop.style.display = "flex";
      appendLinesToSlot(slotTop, showZh ? zhText : "", "ks-zh-line", zhSize, zhOpts, cfg);
      appendLinesToSlot(slotBottom, showSrc ? srcText : "", "ks-src-line", srcSize, srcOpts, cfg);
    }

    interactive.classList.add("visible");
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
        liveAudioActive: state.liveAudioActive,
        liveAudioStatus: state.liveAudioStatus,
        isPreviewPage: isPreview(),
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

    if (type === "LIVE_AUDIO_SUBTITLE") {
      state.liveSource = String(message.sourceText || "");
      state.liveTranslated = String(message.translatedText || "");
      state.liveUpdatedAt = Date.now();
      if (state.liveFadeTimer) clearTimeout(state.liveFadeTimer);
      state.liveFadeTimer = setTimeout(() => {
        state.lastRenderedSignature = "";
        renderOverlay();
      }, LIVE_FADE_MS + 100);
      renderOverlay();
      sendResponse({ ok: true });
      return false;
    }

    if (type === "LIVE_AUDIO_STATUS") {
      state.liveAudioActive = Boolean(message.active);
      state.liveAudioStatus = String(message.status || "");
      updateHoverLiveStopButton();
      if (message.error) {
        showToast(String(message.error));
      } else if (message.status) {
        showToast(String(message.status));
      }
      if (!state.liveAudioActive) {
        clearLiveAudioText();
        state.lastRenderedSignature = "";
        renderOverlay();
      }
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
