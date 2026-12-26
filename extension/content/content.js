/* KumoSub content script: preview-guarded 3-layer capture, bounded 3-min look-ahead,
 * auto-sized fixed-position cinema Shadow DOM overlay (zero manual UI clutter),
 * placeholder suppression, and optional live audio subtitle merge.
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
    },
    classic: {
      label: "经典黄字",
      bgOpacity: 0,
      zhColor: "#FDE68A",
      srcColor: "#F1F5F9",
      srcOpacity: 84,
      strokeWidth: 1.2,
      fontWeight: 600,
    },
    glass: {
      label: "毛玻璃胶囊",
      bgOpacity: 44,
      zhColor: "#FFFFFF",
      srcColor: "#DCE6F5",
      srcOpacity: 82,
      strokeWidth: 0,
      fontWeight: 600,
    },
    box: {
      label: "Netflix黑底",
      bgOpacity: 74,
      zhColor: "#FFFFFF",
      srcColor: "#DCE6F5",
      srcOpacity: 85,
      strokeWidth: 0,
      fontWeight: 600,
    },
  };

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
    subtitleCenterPct: 20,
  };

  const LOOK_AHEAD_SECONDS = 180;
  const LIVE_FADE_MS = 6000;

  const NATIVE_HIDE_STYLE_ID = "kumosub-hide-native-captions";
  const NATIVE_HIDE_CSS = `
    .player-timedtext,
    [data-uia="player-timedtext"],
    .player-timedtext-text-container,
    .player-timedtext svg,
    .player-timedtext img,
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
    captureMode: "idle", // "netflix_manifest" | "network" | "texttrack" | "import" | "dom" | "idle"
    lastTrackBaseUrl: "",
    isNetflix: /(^|\.)netflix\.com$/i.test(String(location.hostname || "")),
    netflixWatchId: Parsers.extractNetflixWatchId(location.pathname),
    netflixManifests: new Map(),
    netflixPlayerState: null,
    activeTrackId: "",
    pendingTrackId: "",
    activeTrackLang: "",
    netflixFetchSeq: 0,
    controlsHeightPx: 0,
    controlsObserver: null,
    controlsThrottleTimer: null,
    rafId: null,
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
    lastVideoHeight: 0,
    videoResizeObserver: null,
    overlayHost: null,
    overlayBox: null,
    interactiveEl: null,
    toastEl: null,
    toastTimer: null,
    linesEl: null,
    slotTopEl: null,
    slotBottomEl: null,
    domLastText: "",
    domHistory: [],
    domTranslated: "",
    domRequestSeq: 0,
    lastRenderedSignature: "",
    lastSafeBottom: "",
    schedulerTimer: null,
    boundVideos: new WeakSet(),
    boundTracks: new WeakSet(),
    firstToastShown: false,
  };

  function isPreview() {
    return Parsers.isPreviewPage(location.hostname, location.pathname);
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

  function getActiveStylePreset() {
    const key = state.settings.stylePreset;
    return (key && STYLE_PRESETS[key]) || STYLE_PRESETS.cinema;
  }

  // --- Layer 1: Listen IMMEDIATELY at document_start so zero early hooks are missed ---
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (isPreview()) return;
    const data = event.data;
    if (!data || !data.source) return;
    if (data.source === "KUMOSUB_NETFLIX_MANIFEST" && data.manifest) {
      const parsed = Parsers.extractNetflixManifestTracks(data.manifest);
      if (parsed && parsed.tracks.length > 0) {
        if (parsed.movieId) state.netflixManifests.set(parsed.movieId, parsed);
        state.netflixManifests.set("latest", parsed);
        syncNetflixManifestTrack();
      }
      return;
    }
    if (data.source === "KUMOSUB_NETFLIX_PLAYER_STATE") {
      state.netflixPlayerState = {
        movieId: data.movieId || "",
        audioTrack: data.audioTrack || null,
        timedTextTrack: data.timedTextTrack || null,
      };
      syncNetflixManifestTrack();
      return;
    }
    if (data.source !== "KUMOSUB_SUBTITLE_HOOK") return;
    if (typeof data.body !== "string") return;
    ingestSubtitlePayload(data.body, data.url || "", "network");
  });

  function syncNetflixManifestTrack() {
    if (!state.isNetflix || isPreview() || state.captureMode === "import") return;
    const watchId = Parsers.extractNetflixWatchId(location.pathname) || state.netflixWatchId;
    let manifest = (watchId && state.netflixManifests.get(watchId)) || null;
    if (!manifest) {
      const latest = state.netflixManifests.get("latest");
      if (latest && (!watchId || !latest.movieId || latest.movieId === watchId)) {
        manifest = latest;
      }
    }
    if (!manifest || !manifest.tracks.length) return;

    const selected = Parsers.selectBestNetflixTrack(
      manifest.tracks,
      {
        ...(state.netflixPlayerState || {}),
        originalAudioLang: manifest.originalAudioLang,
      },
      state.settings
    );
    if (!selected) return;

    const sameTrack = selected.trackId && selected.trackId === state.activeTrackId && state.timeline.size > 0;
    const samePending = selected.trackId && selected.trackId === state.pendingTrackId;
    if (sameTrack || samePending) return;

    const reqSeq = ++state.netflixFetchSeq;
    state.pendingTrackId = selected.trackId || selected.language;
    sendRuntime({ type: "FETCH_SUBTITLE_URL", urls: selected.urls }).then((resp) => {
      if (reqSeq !== state.netflixFetchSeq) return;
      state.pendingTrackId = "";
      if (!resp || !resp.ok || !resp.body) return;
      const cues = Parsers.parseSubtitlePayload(resp.body, resp.url || "");
      if (!cues.length) return;

      resetTimeline("netflix_manifest");
      state.activeTrackId = selected.trackId || selected.language;
      state.activeTrackLang = selected.language || "";
      state.timeline.addCues(cues);
      updateNativeCaptionHiding();
      state.firstToastShown = true;
      showToast(
        `已加载奈飞字幕 (${state.activeTrackLang || "auto"}) ${state.timeline.size} 条 · 0延迟同步`
      );
      kickScheduler();
      renderOverlay();
      ensureRafLoop();
    });
  }

  function normalizeTrackBaseUrl(url) {
    const raw = String(url || "").trim();
    if (!raw) return "";
    try {
      const parsed = new URL(raw, location.href);
      const cleanPath = parsed.pathname.replace(/\/[^/]*\d+\.(?:vtt|srt|ttml|xml|dfxp)$/i, "/");
      const idKeys = ["lang", "tlang", "v", "kind"];
      const kept = [];
      for (const k of idKeys) {
        const val = parsed.searchParams.get(k);
        if (val) kept.push(`${k}=${val}`);
      }
      const queryPart = kept.length ? `?${kept.join("&")}` : "";
      return `${parsed.origin}${cleanPath}${queryPart}`.toLowerCase();
    } catch (_) {
      const noQuery = raw.split(/[?#]/, 1)[0];
      return noQuery.replace(/\/[^/]*\d+\.(?:vtt|srt|ttml|xml|dfxp)$/i, "/").toLowerCase();
    }
  }

  function ingestSubtitlePayload(body, url, sourceMode) {
    if (sourceMode !== "import" && isPreview()) return 0;
    if (sourceMode !== "import" && state.captureMode === "import") {
      return 0;
    }
    if (sourceMode === "network" && state.captureMode === "netflix_manifest" && state.timeline.size > 0) {
      return 0;
    }
    const cues = Parsers.parseSubtitlePayload(body, url);
    if (!cues.length) return 0;

    const span = cues[cues.length - 1].end - cues[0].start;
    if (sourceMode === "network" && state.timeline.size >= 30 && cues.length < 15 && span > 300) {
      return 0;
    }

    if (sourceMode === "import") {
      resetTimeline("import");
      state.activeTrackId = "";
      state.pendingTrackId = "";
      state.activeTrackLang = "";
    } else if (sourceMode === "network" && state.captureMode === "texttrack") {
      resetTimeline("network");
      state.lastTrackBaseUrl = normalizeTrackBaseUrl(url);
    } else if (sourceMode === "network" && state.captureMode === "network") {
      const baseUrl = normalizeTrackBaseUrl(url);
      if (
        baseUrl &&
        state.lastTrackBaseUrl &&
        baseUrl !== state.lastTrackBaseUrl &&
        cues.length >= 5 &&
        span > 15
      ) {
        resetTimeline("network");
      }
      if (baseUrl && cues.length >= 5 && span > 15) {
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
      ensureRafLoop();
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
        refreshControlsHeight();
        kickScheduler();
        ensureRafLoop();
      }
    });
    video.addEventListener("pause", () => {
      if (video === state.activeVideo) {
        stopRafLoop();
        refreshControlsHeight();
        renderOverlay();
      }
    });
    video.addEventListener("ended", () => {
      if (video === state.activeVideo) {
        stopRafLoop();
      }
    });
    attachTextTracks(video);
  }

  function ensureRafLoop() {
    if (state.rafId != null) return;
    const video = state.activeVideo;
    if (!video || video.paused || !state.settings.enabled || state.timeline.size === 0) return;
    const tick = () => {
      state.rafId = null;
      const v = state.activeVideo;
      if (!v || v.paused || !state.settings.enabled || state.timeline.size === 0) return;
      renderOverlay();
      state.rafId = requestAnimationFrame(tick);
    };
    state.rafId = requestAnimationFrame(tick);
  }

  function stopRafLoop() {
    if (state.rafId != null) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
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
    if (
      state.captureMode === "import" ||
      state.captureMode === "network" ||
      state.captureMode === "netflix_manifest"
    ) {
      return;
    }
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
    const nextWatchId = Parsers.extractNetflixWatchId(location.pathname);
    if (location.href !== state.lastUrl || nextWatchId !== state.netflixWatchId) {
      state.lastUrl = location.href;
      state.netflixWatchId = nextWatchId;
      state.activeTrackId = "";
      state.pendingTrackId = "";
      state.activeTrackLang = "";
      state.netflixPlayerState = null;
      state.netflixFetchSeq++;
      stopRafLoop();
      resetTimeline("idle");
      if (state.liveAudioActive) {
        state.liveAudioActive = false;
        clearLiveAudioText();
        sendRuntime({ type: "STOP_LIVE_AUDIO" });
      }
      if (state.isNetflix && nextWatchId) {
        syncNetflixManifestTrack();
      }
    }
    if (isPreview()) {
      state.activeVideo = null;
      stopRafLoop();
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
      if (state.isNetflix) {
        attachNetflixControlsObserver();
        refreshControlsHeight();
      }
      if (state.captureMode === "idle" || state.captureMode === "texttrack") {
        attachTextTracks(candidate);
      }
      if (!candidate.paused && state.timeline.size > 0) {
        ensureRafLoop();
      }
    }
    positionOverlay();
  }

  function isNetflixMinimizedPostPlay(videoRect) {
    if (!state.isNetflix || !videoRect) return false;
    return (
      window.innerWidth >= 700 &&
      videoRect.width < window.innerWidth * 0.48 &&
      videoRect.height < window.innerHeight * 0.48
    );
  }

  function isElementChainVisible(el) {
    let cur = el;
    for (let i = 0; i < 4 && cur && cur.nodeType === 1; i++) {
      const cs = window.getComputedStyle(cur);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) <= 0.05) {
        return false;
      }
      cur = cur.parentElement;
    }
    return true;
  }

  function measureNetflixControlsHeight(videoRect) {
    if (!state.isNetflix || !videoRect) return 0;
    const node = document.querySelector(
      '[data-uia="watch-video--bottom-controls-container"], .watch-video--bottom-controls-container, [data-uia="controls-standard"]'
    );
    if (!node || !isElementChainVisible(node)) return 0;
    const cRect = node.getBoundingClientRect();
    if (cRect.height <= 10 || cRect.width <= 100 || cRect.top >= videoRect.bottom) return 0;
    return Math.max(
      0,
      Math.min(Math.round(videoRect.height * 0.35), Math.round(videoRect.bottom - cRect.top))
    );
  }

  function refreshControlsHeight() {
    if (!state.isNetflix || !state.activeVideo) {
      state.controlsHeightPx = 0;
      return;
    }
    const rect = state.activeVideo.getBoundingClientRect();
    const nextH = measureNetflixControlsHeight(rect);
    if (nextH !== state.controlsHeightPx) {
      state.controlsHeightPx = nextH;
      renderOverlay();
    }
  }

  function attachNetflixControlsObserver() {
    if (!state.isNetflix || state.controlsObserver || typeof MutationObserver !== "function") return;
    const target = document.querySelector('[data-uia="player"]') || document.body;
    if (!target) return;
    state.controlsObserver = new MutationObserver(() => {
      if (state.controlsThrottleTimer) return;
      state.controlsThrottleTimer = setTimeout(() => {
        state.controlsThrottleTimer = null;
        refreshControlsHeight();
      }, 80);
    });
    try {
      state.controlsObserver.observe(target, {
        attributes: true,
        attributeFilter: ["class", "style"],
        subtree: true,
        childList: true,
      });
    } catch (_) {}
  }

  function observeActiveVideo(video) {
    if (typeof ResizeObserver !== "function") return;
    if (state.videoResizeObserver) {
      try {
        state.videoResizeObserver.disconnect();
      } catch (_) {}
    }
    state.videoResizeObserver = new ResizeObserver(() => {
      const rect = video.getBoundingClientRect();
      positionOverlay();
      if (Math.abs(Math.round(rect.height) - state.lastVideoHeight) >= 2) {
        renderOverlay();
      }
    });
    try {
      state.videoResizeObserver.observe(video);
    } catch (_) {}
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
    if (Parsers.isForeignLanguagePlaceholder(found)) {
      state.domLastText = found;
      state.domTranslated = "";
      renderOverlay();
      return;
    }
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

    const currentTime = video ? Number(video.currentTime || 0) : 0;
    const nearUntranslated = state.timeline.all().some((c) => {
      if (c.end < currentTime - 1 || c.start > currentTime + 6) return false;
      return !state.translated.has(c.id) && !state.inFlight.has(c.id);
    });
    const batchSize = nearUntranslated ? 4 : 12;
    const batch = state.timeline.pickNextBatch(
      currentTime,
      state.translated,
      state.inFlight,
      batchSize,
      6,
      LOOK_AHEAD_SECONDS
    );
    if (!batch || batch.items.length === 0) return;

    // Skip foreign-language placeholder cues locally so we never display or pay for them.
    const realItems = [];
    for (const item of batch.items) {
      if (Parsers.isForeignLanguagePlaceholder(item.text)) {
        state.translated.set(item.id, "");
      } else {
        realItems.push(item);
      }
    }
    if (realItems.length === 0) {
      setTimeout(kickScheduler, 40);
      return;
    }

    for (const item of realItems) {
      state.inFlight.add(item.id);
    }
    state.activeRequests++;

    sendRuntime({
      type: "TRANSLATE_BATCH",
      items: realItems,
      context: batch.context,
    })
      .then((resp) => {
        if (resp && resp.ok && resp.translations) {
          state.lastError = "";
          state.retryAfterTs = 0;
          accumulateUsage(resp);
          for (const item of realItems) {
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
        for (const item of realItems) {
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

  // --- Pure Auto-Sized Fixed-Position Cinema Shadow DOM Overlay (100% click-through) ---
  function ensureOverlay() {
    if (state.overlayHost) return state.overlayHost;
    if (!document.documentElement) return null;

    // Remove any stale overlay instances left after extension reload.
    document.querySelectorAll("#kumosub-ext-overlay").forEach((el) => el.remove());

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
        overflow: hidden;
        pointer-events: none;
        box-sizing: border-box;
        font-family: "Microsoft YaHei UI", "PingFang SC", "Noto Sans CJK SC", "Source Han Sans SC", sans-serif;
      }
      .ks-toast {
        position: absolute;
        top: 18px;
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
        position: absolute;
        left: 50%;
        transform: translateX(-50%);
        height: 0;
        display: none;
        pointer-events: none;
        box-sizing: border-box;
        transition: bottom 0.16s ease-out;
      }
      .ks-interactive.visible {
        display: block;
      }
      .ks-box {
        position: relative;
        width: 100%;
        height: 0;
        padding: 0;
        text-align: center;
        background: transparent;
        pointer-events: none;
        user-select: none;
      }
      .ks-slot-top {
        position: absolute;
        left: 0;
        width: 100%;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: flex-end;
      }
      .ks-slot-bottom {
        position: absolute;
        left: 0;
        width: 100%;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: flex-start;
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
        line-height: 1.28;
      }
      .ks-zh-line {
        line-height: 1.28;
      }
    `;

    const wrap = document.createElement("div");
    wrap.className = "ks-wrap";
    const toast = document.createElement("div");
    toast.className = "ks-toast";

    const interactive = document.createElement("div");
    interactive.className = "ks-interactive";

    const box = document.createElement("div");
    box.className = "ks-box";
    const slotTop = document.createElement("div");
    slotTop.className = "ks-slot-top";
    const slotBottom = document.createElement("div");
    slotBottom.className = "ks-slot-bottom";
    box.appendChild(slotTop);
    box.appendChild(slotBottom);

    interactive.appendChild(box);
    wrap.appendChild(toast);
    wrap.appendChild(interactive);

    shadow.appendChild(style);
    shadow.appendChild(wrap);

    state.overlayHost = host;
    state.overlayBox = wrap;
    state.interactiveEl = interactive;
    state.linesEl = box;
    state.slotTopEl = slotTop;
    state.slotBottomEl = slotBottom;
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

  function resolveCenterPct(fallbackPct) {
    const raw = Number(state.settings.subtitleCenterPct);
    const val = Number.isFinite(raw) ? raw : fallbackPct;
    return Math.max(8, Math.min(45, Math.round(val)));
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
    if (rect.width < 120 || rect.height < 80 || isNetflixMinimizedPostPlay(rect)) {
      wrap.style.display = "none";
      return;
    }

    const metrics = Parsers.computeResponsiveSubtitleMetrics(rect.height);
    const centerPct = resolveCenterPct(metrics.centerOffsetPct);
    wrap.style.display = "block";
    wrap.style.left = `${rect.left}px`;
    wrap.style.top = `${rect.top}px`;
    wrap.style.width = `${rect.width}px`;
    wrap.style.height = `${rect.height}px`;
    if (state.interactiveEl) {
      state.interactiveEl.style.width = `${metrics.maxWidthPct}%`;
      state.interactiveEl.style.bottom = state.lastSafeBottom || `${centerPct}%`;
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
    }, 3200);
  }

  function styleLinePill(el, preset, presetKey) {
    const bgOpacity = preset.bgOpacity || 0;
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
    if (presetKey === "glass") {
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

  function appendLinesToSlot(slot, text, cls, size, opts, preset, presetKey) {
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
      styleLinePill(el, preset, presetKey);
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

    const videoRect = state.activeVideo ? state.activeVideo.getBoundingClientRect() : null;
    const videoHeight = videoRect ? videoRect.height : 720;
    state.lastVideoHeight = Math.round(videoHeight);
    const metrics = Parsers.computeResponsiveSubtitleMetrics(videoHeight);

    let srcText = "";
    let zhText = "";
    let timelineSrc = "";
    let timelineZh = "";

    if (state.timeline.size > 0 && state.activeVideo) {
      const active = state.timeline.getActiveCues(Number(state.activeVideo.currentTime || 0), 2);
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
    } else if (isPlaceholder) {
      // Never display "[speaking ...]" or "（日语对白）" placeholders.
      srcText = "";
      zhText = "";
    } else if (
      state.captureMode === "dom" &&
      state.domLastText &&
      !Parsers.isForeignLanguagePlaceholder(state.domLastText)
    ) {
      srcText = state.domLastText;
      zhText = state.domTranslated;
    }

    const cfg = state.settings;
    const centerPct = resolveCenterPct(metrics.centerOffsetPct);
    const presetKey = cfg.stylePreset && STYLE_PRESETS[cfg.stylePreset] ? cfg.stylePreset : "cinema";
    const preset = STYLE_PRESETS[presetKey];
    const showSrc = Boolean(cfg.bilingual) && Boolean(srcText);
    const showZh = Boolean(zhText);
    const sig = [
      showSrc,
      showZh,
      cfg.bilingual,
      presetKey,
      cfg.sourceOnTop,
      centerPct,
      state.controlsHeightPx,
      Math.round(videoHeight / 4),
      metrics.zhFontSize,
      metrics.srcFontSize,
      metrics.lineGap,
      metrics.letterSpacing,
      metrics.strokeScale,
      srcText,
      zhText,
    ].join("|");
    if (sig === state.lastRenderedSignature) return;
    state.lastRenderedSignature = sig;

    if (!showSrc && !showZh) {
      interactive.classList.remove("visible");
      state.lastSafeBottom = "";
      slotTop.textContent = "";
      slotBottom.textContent = "";
      return;
    }

    interactive.style.width = `${metrics.maxWidthPct}%`;
    interactive.style.bottom = `${centerPct}%`;

    const scaledStroke = preset.strokeWidth > 0 ? preset.strokeWidth * metrics.strokeScale : 0;
    const zhOpts = {
      color: preset.zhColor,
      opacity: 1,
      weight: preset.fontWeight,
      letterSpacing: metrics.letterSpacing.toFixed(1),
      stroke:
        scaledStroke > 0 ? `${scaledStroke.toFixed(1)}px rgba(0, 0, 0, 0.90)` : "0px transparent",
      shadow:
        "0 1px 2px rgba(0, 0, 0, 0.96), 0 2px 8px rgba(0, 0, 0, 0.86), 0 0 18px rgba(0, 0, 0, 0.50)",
    };
    const srcOpts = {
      color: preset.srcColor,
      opacity: preset.srcOpacity / 100,
      weight: 500,
      letterSpacing: (metrics.letterSpacing * 0.45).toFixed(1),
      stroke:
        scaledStroke > 0
          ? `${(scaledStroke * 0.65).toFixed(1)}px rgba(0, 0, 0, 0.85)`
          : "0px transparent",
      shadow: "0 1px 2px rgba(0, 0, 0, 0.94), 0 2px 6px rgba(0, 0, 0, 0.78)",
    };

    // True center-seam dual-layer anchor: top grows upward, bottom grows downward around seam.
    const halfGap = Math.max(3, Math.round(metrics.lineGap / 2));
    slotTop.style.bottom = `${halfGap}px`;

    if (!cfg.bilingual) {
      slotTop.style.display = "none";
      slotTop.textContent = "";
      slotBottom.style.top = `-${Math.round((metrics.zhFontSize * 1.28) / 2)}px`;
      appendLinesToSlot(
        slotBottom,
        showZh ? zhText : "",
        "ks-zh-line",
        metrics.zhFontSize,
        zhOpts,
        preset,
        presetKey
      );
    } else if (cfg.sourceOnTop) {
      slotTop.style.display = "flex";
      slotBottom.style.top = `${halfGap}px`;
      appendLinesToSlot(
        slotTop,
        showSrc ? srcText : "",
        "ks-src-line",
        metrics.srcFontSize,
        srcOpts,
        preset,
        presetKey
      );
      appendLinesToSlot(
        slotBottom,
        showZh ? zhText : "",
        "ks-zh-line",
        metrics.zhFontSize,
        zhOpts,
        preset,
        presetKey
      );
    } else {
      slotTop.style.display = "flex";
      slotBottom.style.top = `${halfGap}px`;
      appendLinesToSlot(
        slotTop,
        showZh ? zhText : "",
        "ks-zh-line",
        metrics.zhFontSize,
        zhOpts,
        preset,
        presetKey
      );
      appendLinesToSlot(
        slotBottom,
        showSrc ? srcText : "",
        "ks-src-line",
        metrics.srcFontSize,
        srcOpts,
        preset,
        presetKey
      );
    }

    interactive.classList.add("visible");

    // Dynamic control-bar lift & bottom-edge anti-clipping guard.
    const pos = Parsers.computeOverlayBottomPx({
      videoHeight,
      centerPct,
      bottomSlotHeight: slotBottom.offsetHeight,
      halfGap,
      singleLineHalfHeight: Math.round((metrics.zhFontSize * 1.28) / 2),
      bilingual: Boolean(cfg.bilingual),
      controlsHeightPx: state.controlsHeightPx,
    });
    const safeBottom = pos.lifted ? `${pos.bottomPx}px` : `${centerPct}%`;
    state.lastSafeBottom = safeBottom;
    interactive.style.bottom = safeBottom;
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
        trackLang: state.activeTrackLang,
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
      if (
        state.isNetflix &&
        (state.settings.targetLanguage !== prevLang || state.settings.sourceLanguage !== prevSrcLang)
      ) {
        state.activeTrackId = "";
        state.pendingTrackId = "";
        syncNetflixManifestTrack();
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
      state.activeTrackId = "";
      state.pendingTrackId = "";
      state.activeTrackLang = "";
      stopRafLoop();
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
    renderOverlay();
  });
  document.addEventListener("webkitfullscreenchange", () => {
    mountOverlayToCorrectParent();
    positionOverlay();
    renderOverlay();
  });
  window.addEventListener(
    "resize",
    () => {
      positionOverlay();
      renderOverlay();
    },
    { passive: true }
  );
  window.addEventListener("scroll", positionOverlay, { passive: true });
  window.addEventListener(
    "mousemove",
    () => {
      if (!state.isNetflix || state.controlsThrottleTimer) return;
      state.controlsThrottleTimer = setTimeout(() => {
        state.controlsThrottleTimer = null;
        refreshControlsHeight();
      }, 100);
    },
    { passive: true }
  );

  setInterval(() => {
    refreshActiveVideo();
    pollDomCaptionsFallback();
  }, 500);

  state.schedulerTimer = setInterval(kickScheduler, 1200);
})();
