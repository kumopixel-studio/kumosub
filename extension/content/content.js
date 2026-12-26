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
  if (!Parsers.isSupportedSite(location.hostname)) return;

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
    .caption-window,
    .ytp-caption-segment,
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
    maxConcurrentRequests: 1,
    captureMode: "idle", // "netflix_manifest" | "youtube_direct" | "network" | "texttrack" | "import" | "dom" | "idle"
    lastTrackBaseUrl: "",
    isNetflix: /(^|\.)netflix\.com$/i.test(String(location.hostname || "")),
    isYouTube: /(^|\.)youtube\.com$/i.test(String(location.hostname || "")),
    netflixWatchId: Parsers.extractNetflixWatchId(location.pathname),
    youtubeVideoId: Parsers.extractYouTubeVideoId(location.pathname, location.search),
    netflixManifests: new Map(),
    netflixPlayerState: null,
    youtubeCaptionTracks: [],
    youtubeActiveTrack: null,
    youtubePotByVideo: new Map(),
    youtubeAutoActivatedVideoId: "",
    youtubeTrackIsAsr: false,
    youtubeFetchSeq: 0,
    youtubePendingTrackId: "",
    activeTrackId: "",
    pendingTrackId: "",
    activeTrackLang: "",
    netflixFetchSeq: 0,
    controlsHeightPx: 0,
    controlsObserver: null,
    controlsObserverTarget: null,
    controlsThrottleTimer: null,
    rafId: null,
    retryAfterTs: 0,
    lastError: "",
    lastErrorToastTs: 0,
    noKeyToastShown: false,
    timelineEpoch: 0,
    activeRequestRange: null,
    cueAttempts: new Map(),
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

  function sendRuntimeWithTimeout(msg, timeoutMs = 26000) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve({ ok: false, error: "翻译服务响应超时，正在重试" });
      }, timeoutMs);
      sendRuntime(msg).then((resp) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(resp);
      });
    });
  }

  function showErrorToastThrottled(text) {
    const now = Date.now();
    if (now - state.lastErrorToastTs < 15000) return;
    state.lastErrorToastTs = now;
    showToast(text);
  }

  function isSameTimelineCues(cues) {
    if (!Array.isArray(cues) || cues.length === 0) return false;
    if (state.timeline.size !== cues.length) return false;
    const existing = state.timeline.all();
    const firstOld = existing[0];
    const lastOld = existing[existing.length - 1];
    const firstNew = cues[0];
    const lastNew = cues[cues.length - 1];
    if (!firstOld || !lastOld || !firstNew || !lastNew) return false;
    return (
      firstOld.text === firstNew.text &&
      lastOld.text === lastNew.text &&
      Math.abs(firstOld.start - firstNew.start) <= 0.2 &&
      Math.abs(lastOld.start - lastNew.start) <= 0.2
    );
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
    if (data.source === "KUMOSUB_YOUTUBE_PLAYER_STATE") {
      const incomingVid = String(data.videoId || "");
      const currentVid =
        Parsers.extractYouTubeVideoId(location.pathname, location.search) || state.youtubeVideoId;
      if (incomingVid && currentVid && incomingVid !== currentVid) {
        return;
      }
      const rawTracks = Array.isArray(data.captionTracks) ? data.captionTracks : [];
      state.youtubeCaptionTracks = rawTracks
        .filter((t) => t && t.baseUrl)
        .map((t) => ({
          languageCode: String(t.languageCode || "").toLowerCase(),
          vssId: String(t.vssId || ""),
          kind: String(t.kind || "").toLowerCase(),
          isAsr: String(t.kind || "").toLowerCase() === "asr",
          name: String(t.name || ""),
          baseUrl: String(t.baseUrl),
        }));
      state.youtubeActiveTrack = data.activeTrack || null;
      syncYouTubeCaptionTrack();
      return;
    }
    if (data.source !== "KUMOSUB_SUBTITLE_HOOK") return;
    if (typeof data.body !== "string") return;
    if (state.isYouTube && data.meta) {
      if (data.meta.videoId && data.meta.pot) {
        state.youtubePotByVideo.set(data.meta.videoId, data.meta.pot);
      }
      const tlang = String(data.meta.tlang || "").toLowerCase();
      const targetIsZh = String(state.settings.targetLanguage || "").includes("中文");
      if (
        tlang.startsWith("zh") &&
        targetIsZh &&
        (state.youtubeCaptionTracks.length > 0 || state.timeline.size > 0)
      ) {
        return;
      }
      if (data.meta.lang) {
        state.activeTrackLang = data.meta.lang;
        state.youtubeTrackIsAsr = Boolean(data.meta.isAsr);
      }
    }
    ingestSubtitlePayload(data.body, data.url || "", "network");
  });

  function buildYouTubeJson3Url(baseUrl, videoId) {
    try {
      const u = new URL(baseUrl, location.href);
      if (!u.searchParams.get("fmt")) {
        u.searchParams.set("fmt", "json3");
      }
      const pot = videoId ? state.youtubePotByVideo.get(videoId) : "";
      if (pot && !u.searchParams.get("pot")) {
        u.searchParams.set("pot", pot);
      }
      return u.toString();
    } catch (_) {
      return baseUrl;
    }
  }

  function syncYouTubeCaptionTrack() {
    if (
      !state.isYouTube ||
      isPreview() ||
      state.captureMode === "import" ||
      isYouTubeAdPlaying()
    ) {
      return;
    }
    if (!state.youtubeCaptionTracks.length) return;
    const selected = Parsers.selectBestYouTubeTrack(
      state.youtubeCaptionTracks,
      state.youtubeActiveTrack,
      state.settings
    );
    if (!selected) return;
    const trackKey = selected.vssId || selected.languageCode;
    if (trackKey && trackKey === state.activeTrackId && state.timeline.size > 0) return;
    if (trackKey && trackKey === state.youtubePendingTrackId) return;

    const currentVid =
      Parsers.extractYouTubeVideoId(location.pathname, location.search) || state.youtubeVideoId;
    const json3Url = buildYouTubeJson3Url(selected.baseUrl, currentVid);
    const reqSeq = ++state.youtubeFetchSeq;
    state.youtubePendingTrackId = trackKey;

    sendRuntime({ type: "FETCH_SUBTITLE_URL", urls: [json3Url] }).then((resp) => {
      if (reqSeq !== state.youtubeFetchSeq) return;
      state.youtubePendingTrackId = "";
      if (resp && resp.ok && resp.body) {
        const cues = Parsers.parseSubtitlePayload(resp.body, resp.url || json3Url);
        if (cues.length > 0) {
          if (isSameTimelineCues(cues)) {
            state.captureMode = "youtube_direct";
            state.activeTrackId = trackKey;
            state.activeTrackLang = selected.languageCode || "";
            state.youtubeTrackIsAsr = Boolean(selected.isAsr);
            updateNativeCaptionHiding();
            kickScheduler();
            renderOverlay();
            ensureRafLoop();
            return;
          }
          resetTimeline("youtube_direct");
          state.activeTrackId = trackKey;
          state.activeTrackLang = selected.languageCode || "";
          state.youtubeTrackIsAsr = Boolean(selected.isAsr);
          state.timeline.addCues(cues);
          updateNativeCaptionHiding();
          state.firstToastShown = true;
          const asrSuffix = selected.isAsr ? " · 自动" : "";
          showToast(
            `已加载 YouTube 字幕 (${selected.languageCode || "auto"}${asrSuffix}) ${state.timeline.size} 条 · 0延迟同步`
          );
          kickScheduler();
          renderOverlay();
          ensureRafLoop();
          return;
        }
      }
      // PO-token fallback: ask YouTube player to activate track organically so fetch hook catches it.
      if (
        state.settings.hideNativeSubtitles &&
        currentVid &&
        state.youtubeAutoActivatedVideoId !== currentVid
      ) {
        state.youtubeAutoActivatedVideoId = currentVid;
        try {
          window.postMessage(
            {
              source: "KUMOSUB_YOUTUBE_ACTIVATE_TRACK",
              track: {
                languageCode: selected.languageCode,
                vssId: selected.vssId,
                kind: selected.kind,
              },
            },
            "*"
          );
        } catch (_) {}
      }
    });
  }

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

    const trackKey =
      selected.trackId || `${selected.language}|${selected.rawTrackType}|${selected.profile}`;
    const sameTrack = trackKey === state.activeTrackId && state.timeline.size > 0;
    const samePending = trackKey === state.pendingTrackId;
    if (sameTrack || samePending) return;

    const reqSeq = ++state.netflixFetchSeq;
    state.pendingTrackId = trackKey;
    sendRuntime({ type: "FETCH_SUBTITLE_URL", urls: selected.urls }).then((resp) => {
      if (reqSeq !== state.netflixFetchSeq) return;
      state.pendingTrackId = "";
      if (!resp || !resp.ok || !resp.body) return;
      const cues = Parsers.parseSubtitlePayload(resp.body, resp.url || "");
      if (!cues.length) return;

      if (isSameTimelineCues(cues)) {
        state.captureMode = "netflix_manifest";
        state.activeTrackId = trackKey;
        state.activeTrackLang = selected.language || "";
        updateNativeCaptionHiding();
        kickScheduler();
        renderOverlay();
        ensureRafLoop();
        return;
      }

      resetTimeline("netflix_manifest");
      state.activeTrackId = trackKey;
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
    state.timelineEpoch++;
    state.activeRequests = 0;
    state.activeRequestRange = null;
    state.cueAttempts.clear();
    state.lastSafeBottom = "";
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
  function visibleViewportArea(rect) {
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(window.innerWidth || rect.right, rect.right);
    const bottom = Math.min(window.innerHeight || rect.bottom, rect.bottom);
    return Math.max(0, right - left) * Math.max(0, bottom - top);
  }

  function findBestVideo() {
    if (isPreview()) return null;
    if (state.isYouTube && location.pathname.startsWith("/shorts")) {
      const activeShortVideo = document.querySelector("ytd-reel-video-renderer[is-active] video");
      if (activeShortVideo) {
        const sRect = activeShortVideo.getBoundingClientRect();
        if (sRect.width >= 160 && sRect.height >= 90) {
          return activeShortVideo;
        }
      }
    }
    const videos = document.querySelectorAll("video");
    let best = null;
    let bestArea = 0;
    for (let i = 0; i < videos.length; i++) {
      const v = videos[i];
      const rect = v.getBoundingClientRect();
      if (rect.width < 160 || rect.height < 90) continue;
      const area = visibleViewportArea(rect);
      if (area > bestArea) {
        bestArea = area;
        best = v;
      }
    }
    return best;
  }

  function isYouTubeAdPlaying() {
    if (!state.isYouTube) return false;
    return Boolean(
      document.querySelector(
        "#movie_player.ad-showing, #movie_player.ad-interrupting, .html5-video-player.ad-showing, .html5-video-player.ad-interrupting"
      )
    );
  }

  function isYouTubeMiniplayer(videoRect) {
    if (!state.isYouTube || !videoRect) return false;
    const p = location.pathname;
    const onWatchLike =
      p.startsWith("/watch") || p.startsWith("/shorts") || p.startsWith("/live");
    if (!onWatchLike && document.querySelector("ytd-miniplayer[active]")) {
      return true;
    }
    if (
      !p.startsWith("/shorts") &&
      window.innerWidth >= 700 &&
      videoRect.width < 420 &&
      videoRect.height < 260
    ) {
      return true;
    }
    return false;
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
      state.captureMode === "netflix_manifest" ||
      state.captureMode === "youtube_direct"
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
    const nextYtId = Parsers.extractYouTubeVideoId(location.pathname, location.search);
    const urlChanged = location.href !== state.lastUrl;
    const shouldReset = state.isYouTube
      ? nextYtId !== state.youtubeVideoId || (urlChanged && !nextYtId)
      : state.isNetflix
        ? nextWatchId !== state.netflixWatchId || (urlChanged && !nextWatchId)
        : urlChanged;

    if (urlChanged) {
      state.lastUrl = location.href;
    }

    if (shouldReset) {
      state.netflixWatchId = nextWatchId;
      state.youtubeVideoId = nextYtId;
      state.activeTrackId = "";
      state.pendingTrackId = "";
      state.youtubePendingTrackId = "";
      state.activeTrackLang = "";
      state.youtubeTrackIsAsr = false;
      state.netflixPlayerState = null;
      state.youtubeCaptionTracks = [];
      state.youtubeActiveTrack = null;
      state.netflixFetchSeq++;
      state.youtubeFetchSeq++;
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
      if (state.isNetflix || state.isYouTube) {
        attachControlsObserver();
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

  function measureYouTubeControlsHeight(videoRect) {
    if (!state.isYouTube || !videoRect) return 0;
    if (location.pathname.startsWith("/shorts")) {
      const overlay = document.querySelector(
        "ytd-reel-video-renderer[is-active] .metadata-container, ytd-reel-video-renderer[is-active] ytd-reel-player-overlay-renderer #overlay"
      );
      if (!overlay) return 0;
      const cRect = overlay.getBoundingClientRect();
      if (cRect.height > 10 && cRect.top < videoRect.bottom) {
        return Math.max(
          0,
          Math.min(Math.round(videoRect.height * 0.36), Math.round(videoRect.bottom - cRect.top))
        );
      }
      return Math.round(videoRect.height * 0.22);
    }
    const player =
      document.getElementById("movie_player") || document.querySelector(".html5-video-player");
    if (!player || player.classList.contains("ytp-autohide")) return 0;
    const chrome = player.querySelector(".ytp-chrome-bottom");
    if (!chrome || !isElementChainVisible(chrome)) return 0;
    const cRect = chrome.getBoundingClientRect();
    if (cRect.height <= 10 || cRect.width <= 100 || cRect.top >= videoRect.bottom) return 0;
    return Math.max(
      0,
      Math.min(Math.round(videoRect.height * 0.35), Math.round(videoRect.bottom - cRect.top))
    );
  }

  function measurePlayerControlsHeight(videoRect) {
    if (state.isNetflix) return measureNetflixControlsHeight(videoRect);
    if (state.isYouTube) return measureYouTubeControlsHeight(videoRect);
    return 0;
  }

  function refreshControlsHeight() {
    if ((!state.isNetflix && !state.isYouTube) || !state.activeVideo) {
      state.controlsHeightPx = 0;
      return;
    }
    const rect = state.activeVideo.getBoundingClientRect();
    const nextH = measurePlayerControlsHeight(rect);
    if (nextH !== state.controlsHeightPx) {
      state.controlsHeightPx = nextH;
      renderOverlay();
    }
  }

  function attachControlsObserver() {
    if ((!state.isNetflix && !state.isYouTube) || typeof MutationObserver !== "function") return;
    const target = state.isYouTube
      ? document.getElementById("movie_player") || document.querySelector("ytd-shorts") || document.body
      : document.querySelector('[data-uia="player"]') || document.body;
    if (!target || target === state.controlsObserverTarget) return;
    if (state.controlsObserver) {
      try {
        state.controlsObserver.disconnect();
      } catch (_) {}
    }
    state.controlsObserverTarget = target;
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

  function detectMediaTitle() {
    let raw = "";
    if (state.isNetflix) {
      const el = document.querySelector('[data-uia="video-title"]');
      raw = (el && (el.innerText || el.textContent)) || "";
      if (!raw) raw = String(document.title || "").replace(/\s*[-|]\s*Netflix$/i, "");
    } else if (state.isYouTube) {
      const el = document.querySelector(
        "h1.ytd-watch-metadata yt-formatted-string, #title h1 yt-formatted-string, ytd-reel-video-renderer[is-active] h2"
      );
      raw = (el && (el.innerText || el.textContent)) || "";
      if (!raw) raw = String(document.title || "").replace(/\s*-\s*YouTube$/i, "");
    } else {
      raw = String(document.title || "");
    }
    return raw.replace(/\s+/g, " ").trim().slice(0, 80);
  }

  function getCurrentMediaKey() {
    if (state.isNetflix) return `nf:${state.netflixWatchId || location.pathname}`;
    if (state.isYouTube) return `yt:${state.youtubeVideoId || location.pathname}`;
    return `${location.hostname}${location.pathname}`;
  }

  // --- Bounded Look-Ahead Batch Pre-Translation Scheduler (3 min ahead) ---
  function kickScheduler() {
    if (state.timeline.size === 0) return;
    if (!state.settings.enabled) return;
    if (!canTranslate()) {
      if (!state.noKeyToastShown) {
        state.noKeyToastShown = true;
        showToast("请点击 KumoSub 图标填写 API Key 以开启中文翻译");
      }
      return;
    }
    if (state.captureMode !== "import" && isPreview()) return;
    if (isYouTubeAdPlaying()) return;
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
    const allCues = state.timeline.all();
    const nearUntranslated = allCues.some((c) => {
      if (c.end < currentTime - 1 || c.start > currentTime + 6) return false;
      return !state.translated.has(c.id) && !state.inFlight.has(c.id);
    });
    const seekPreempt =
      state.activeRequests === 1 &&
      nearUntranslated &&
      state.activeRequestRange &&
      (currentTime < state.activeRequestRange.start - 15 ||
        currentTime > state.activeRequestRange.end + 15);
    if (
      state.activeRequests >= 2 ||
      (state.activeRequests >= state.maxConcurrentRequests && !seekPreempt)
    ) {
      return;
    }

    const batchSize = nearUntranslated ? 5 : 14;
    const batch = state.timeline.pickNextBatch(
      currentTime,
      state.translated,
      state.inFlight,
      batchSize,
      12,
      LOOK_AHEAD_SECONDS,
      { alignSentence: true, afterSize: 4 }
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

    const reqEpoch = state.timelineEpoch;
    const idSet = new Set(realItems.map((x) => x.id));
    let minStart = Infinity;
    let maxEnd = -Infinity;
    for (const c of allCues) {
      if (!idSet.has(c.id)) continue;
      if (c.start < minStart) minStart = c.start;
      if (c.end > maxEnd) maxEnd = c.end;
    }
    for (const item of realItems) {
      state.inFlight.add(item.id);
    }
    state.activeRequests++;
    if (Number.isFinite(minStart) && Number.isFinite(maxEnd)) {
      state.activeRequestRange = { start: minStart, end: maxEnd };
    }

    sendRuntimeWithTimeout(
      {
        type: "TRANSLATE_BATCH",
        items: realItems,
        context: batch.context,
        after: batch.after || [],
        mediaTitle: detectMediaTitle(),
        mediaKey: getCurrentMediaKey(),
      },
      26000
    )
      .then((resp) => {
        if (reqEpoch !== state.timelineEpoch) return;
        if (resp && resp.ok && resp.translations) {
          accumulateUsage(resp);
          let matched = 0;
          for (const item of realItems) {
            const key = String(item.id);
            if (Object.prototype.hasOwnProperty.call(resp.translations, key)) {
              state.translated.set(item.id, resp.translations[key]);
              state.cueAttempts.delete(item.id);
              matched++;
            } else {
              const tries = (state.cueAttempts.get(item.id) || 0) + 1;
              state.cueAttempts.set(item.id, tries);
              if (tries >= 2) {
                state.translated.set(item.id, "");
              }
            }
          }
          if (matched === 0 && realItems.length > 0) {
            state.lastError = "模型未返回有效中文译文，正在重试";
            state.retryAfterTs = Date.now() + 4000;
            showErrorToastThrottled(state.lastError);
          } else {
            state.lastError = "";
            state.retryAfterTs = 0;
            renderOverlay();
          }
        } else {
          state.lastError = (resp && resp.error) || "翻译服务无响应，正在重试";
          state.retryAfterTs = Date.now() + 5000;
          showErrorToastThrottled(state.lastError);
        }
      })
      .finally(() => {
        if (reqEpoch !== state.timelineEpoch) return;
        for (const item of realItems) {
          state.inFlight.delete(item.id);
        }
        state.activeRequests = Math.max(0, state.activeRequests - 1);
        if (state.activeRequests === 0) {
          state.activeRequestRange = null;
        }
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
    if (
      rect.width < 120 ||
      rect.height < 80 ||
      isNetflixMinimizedPostPlay(rect) ||
      isYouTubeAdPlaying() ||
      isYouTubeMiniplayer(rect)
    ) {
      wrap.style.display = "none";
      return;
    }

    const metrics = Parsers.computeResponsiveSubtitleMetrics(rect.height, rect.width);
    const baseCenterPct = resolveCenterPct(metrics.centerOffsetPct);
    const centerPct = metrics.isPortrait ? Math.max(baseCenterPct, metrics.centerOffsetPct) : baseCenterPct;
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

    if (
      !state.settings.enabled ||
      (isPreview() && state.captureMode !== "import") ||
      isYouTubeAdPlaying()
    ) {
      interactive.classList.remove("visible");
      return;
    }

    const videoRect = state.activeVideo ? state.activeVideo.getBoundingClientRect() : null;
    if (videoRect && isYouTubeMiniplayer(videoRect)) {
      interactive.classList.remove("visible");
      return;
    }
    const videoHeight = videoRect ? videoRect.height : 720;
    const videoWidth = videoRect ? videoRect.width : 1280;
    state.lastVideoHeight = Math.round(videoHeight);
    const metrics = Parsers.computeResponsiveSubtitleMetrics(videoHeight, videoWidth);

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
    const baseCenterPct = resolveCenterPct(metrics.centerOffsetPct);
    const centerPct = metrics.isPortrait
      ? Math.max(baseCenterPct, metrics.centerOffsetPct)
      : baseCenterPct;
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
      Math.round(videoWidth / 8),
      metrics.isPortrait,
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
        trackIsAsr: state.youtubeTrackIsAsr,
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
      state.noKeyToastShown = false;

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
      if (
        state.isYouTube &&
        (state.settings.targetLanguage !== prevLang || state.settings.sourceLanguage !== prevSrcLang)
      ) {
        state.activeTrackId = "";
        state.youtubePendingTrackId = "";
        syncYouTubeCaptionTrack();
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
      state.youtubePendingTrackId = "";
      state.activeTrackLang = "";
      state.youtubeTrackIsAsr = false;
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
  if (state.isYouTube) {
    window.addEventListener("yt-navigate-finish", () => {
      refreshActiveVideo();
    });
  }
  window.addEventListener(
    "mousemove",
    () => {
      if ((!state.isNetflix && !state.isYouTube) || state.controlsThrottleTimer) return;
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
