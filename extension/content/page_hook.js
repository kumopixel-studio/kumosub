/* KumoSub MAIN-world subtitle network interceptor.
 * Safely intercepts text subtitle responses (WebVTT, TTML/XML, YouTube json3,
 * Bilibili BCC, SRT) without cloning binary video/audio/image fetches.
 * Skips Netflix non-/watch browse & hover-preview pages to prevent wasted loads.
 */
(function () {
  "use strict";

  if (window.__KUMOSUB_HOOK_INSTALLED__) return;
  window.__KUMOSUB_HOOK_INSTALLED__ = true;

  const IS_NETFLIX = /(^|\.)netflix\.com$/i.test(String(location.hostname || ""));
  const IS_YOUTUBE = /(^|\.)youtube\.com$/i.test(String(location.hostname || ""));
  if (!IS_NETFLIX && !IS_YOUTUBE) return;

  const BINARY_URL_RE = /\.(?:mp4|m4s|m4a|m4v|ts|webm|mkv|mp3|aac|ogg|wav|flac|jpg|jpeg|png|gif|webp|avif|svg|ico|woff2?|ttf|otf|css|js|mjs|map|wasm)(?:[?#]|$)/i;
  const BINARY_CT_RE = /^(?:video|audio|image|font)\//i;
  const SUBTITLE_URL_RE = /(?:\.vtt|\.srt|\.ttml|\.dfxp|timedtext|subtitles?|captions?|bfs\/subtitle|textstream|nflxvideo\.net\/range|webvtt|xml|ttml)/i;
  const MAX_TEXT_BYTES = 5 * 1024 * 1024;
  const MAX_NFLX_PROBE_BYTES = 2 * 1024 * 1024;
  const postedManifestSigs = new Set();
  const lastYouTubePotByVideo = new Map();
  let lastPlayerStateSig = "";
  let lastYouTubeStateSig = "";

  function isNetflixPreviewPage() {
    try {
      return (
        /(^|\.)netflix\.com$/i.test(String(location.hostname || "")) &&
        !String(location.pathname || "").startsWith("/watch")
      );
    } catch (_) {
      return false;
    }
  }

  function isLikelyTextBytes(buf) {
    if (!buf || buf.byteLength < 32 || buf.byteLength > MAX_NFLX_PROBE_BYTES) return false;
    const bytes = new Uint8Array(buf, 0, Math.min(32, buf.byteLength));
    let i = 0;
    // Skip optional UTF-8 BOM
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      i = 3;
    }
    while (i < bytes.length && bytes[i] <= 0x20) i++;
    if (i >= bytes.length) return false;
    // Starts with '<' (TTML/XML)
    if (bytes[i] === 0x3c) return true;
    // Starts with "WEBVTT"
    if (
      i + 6 <= bytes.length &&
      bytes[i] === 0x57 &&
      bytes[i + 1] === 0x45 &&
      bytes[i + 2] === 0x42 &&
      bytes[i + 3] === 0x56 &&
      bytes[i + 4] === 0x54 &&
      bytes[i + 5] === 0x54
    ) {
      return true;
    }
    return false;
  }

  function looksLikeSubtitleBody(text) {
    if (!text || text.length < 16 || text.length > MAX_TEXT_BYTES) return false;
    const head = text.slice(0, 600).replace(/^\uFEFF/, "").trimStart();
    if (head.startsWith("WEBVTT")) return true;
    if (head.startsWith("<tt") || (head.startsWith("<?xml") && text.includes("<p") && (text.includes("begin=") || text.includes("</tt>")))) {
      return true;
    }
    if (head.startsWith("{") && (text.includes('"events"') || text.includes('"body"')) && (text.includes('"tStartMs"') || text.includes('"from"'))) {
      return true;
    }
    if (/^\d+\s*\r?\n\d{2}:\d{2}:\d{2}[,.]\d{3}\s+-->/.test(head)) return true;
    return false;
  }

  function postSubtitle(url, body) {
    if (isNetflixPreviewPage()) return;
    if (!looksLikeSubtitleBody(body)) return;
    const urlStr = String(url || "");
    let meta = null;
    if (IS_YOUTUBE && /timedtext/i.test(urlStr)) {
      try {
        const parsedUrl = new URL(urlStr, location.href);
        const videoId = parsedUrl.searchParams.get("v") || "";
        const lang = (parsedUrl.searchParams.get("lang") || "").toLowerCase();
        const tlang = (parsedUrl.searchParams.get("tlang") || "").toLowerCase();
        const kind = (parsedUrl.searchParams.get("kind") || "").toLowerCase();
        const pot = parsedUrl.searchParams.get("pot") || "";
        if (videoId && pot) lastYouTubePotByVideo.set(videoId, pot);
        meta = { videoId, lang, tlang, kind, isAsr: kind === "asr", pot };
      } catch (_) {}
    }
    try {
      const msg = {
        source: "KUMOSUB_SUBTITLE_HOOK",
        url: urlStr,
        body: body,
      };
      if (meta) msg.meta = meta;
      window.postMessage(msg, "*");
    } catch (_) {
      // Ignore cross-origin or teardown postMessage errors.
    }
  }

  function shouldInspectUrl(url, contentType) {
    const u = String(url || "");
    const ct = String(contentType || "");
    if (ct && BINARY_CT_RE.test(ct)) return false;
    if (BINARY_URL_RE.test(u) && !SUBTITLE_URL_RE.test(u)) return false;
    if (SUBTITLE_URL_RE.test(u)) return true;
    if (/(?:text\/vtt|application\/ttml\+xml|application\/xml|text\/xml|application\/x-subrip)/i.test(ct)) {
      return true;
    }
    if (ct.includes("application/json") && /(?:subtitle|caption|timedtext)/i.test(u)) {
      return true;
    }
    return false;
  }

  function shouldProbeNetflixTextFetch(url, contentType, contentLength) {
    const u = String(url || "");
    const ct = String(contentType || "");
    if (!/nflxvideo\.net/i.test(u)) return false;
    if (ct && BINARY_CT_RE.test(ct)) return false;
    if (!(contentLength > 0 && contentLength <= MAX_NFLX_PROBE_BYTES)) return false;
    return !ct || /^(?:text\/|application\/(?:xml|ttml\+xml|octet-stream))/i.test(ct);
  }

  // --- Wrap window.fetch ---
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = async function (...args) {
      const response = await origFetch.apply(this, args);
      try {
        if (isNetflixPreviewPage()) return response;
        const req = args[0];
        const url = typeof req === "string" ? req : (req && req.url) || "";
        const ct = response.headers ? response.headers.get("content-type") || "" : "";
        const cl = response.headers ? Number(response.headers.get("content-length") || "0") : 0;
        const matchStandard =
          response.ok && (!cl || cl <= MAX_TEXT_BYTES) && shouldInspectUrl(url, ct);
        const matchNflx = response.ok && shouldProbeNetflixTextFetch(url, ct, cl);
        if (matchStandard || matchNflx) {
          response
            .clone()
            .text()
            .then(function (text) {
              postSubtitle(url, text);
            })
            .catch(function () {});
        }
      } catch (_) {
        // Never break host page fetches.
      }
      return response;
    };
  }

  // --- Wrap XMLHttpRequest ---
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    try {
      this.__kumosubUrl = String(url || "");
    } catch (_) {}
    return origOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function () {
    const xhr = this;
    try {
      xhr.addEventListener("load", function () {
        try {
          if (isNetflixPreviewPage()) return;
          if (xhr.status < 200 || xhr.status >= 300) return;
          const url = xhr.__kumosubUrl || xhr.responseURL || "";
          const ct = xhr.getResponseHeader("content-type") || "";
          const standardHit = shouldInspectUrl(url, ct);
          const nflxProbe =
            !standardHit &&
            xhr.responseType === "arraybuffer" &&
            /nflxvideo\.net/i.test(url) &&
            !(ct && BINARY_CT_RE.test(ct));
          if (!standardHit && !nflxProbe) return;

          if (xhr.responseType === "" || xhr.responseType === "text") {
            postSubtitle(url, xhr.responseText);
          } else if (xhr.responseType === "arraybuffer" && xhr.response) {
            if (nflxProbe) {
              if (isLikelyTextBytes(xhr.response)) {
                const decoded = new TextDecoder("utf-8", { fatal: false }).decode(xhr.response);
                postSubtitle(url, decoded);
              }
            } else if (xhr.response.byteLength > 0 && xhr.response.byteLength <= MAX_TEXT_BYTES) {
              const decoded = new TextDecoder("utf-8", { fatal: false }).decode(xhr.response);
              postSubtitle(url, decoded);
            }
          } else if (xhr.responseType === "document" && xhr.responseXML) {
            const xml = new XMLSerializer().serializeToString(xhr.responseXML);
            postSubtitle(url, xml);
          } else if (xhr.responseType === "json" && xhr.response) {
            postSubtitle(url, JSON.stringify(xhr.response));
          }
        } catch (_) {}
      });
    } catch (_) {}
    return origSend.apply(this, arguments);
  };

  // --- Netflix-only: lightweight JSON.parse manifest hook & Cadmium player bridge ---
  function sanitizeManifestCandidate(obj) {
    const src =
      obj && obj.result && Array.isArray(obj.result.timedtexttracks)
        ? obj.result
        : obj && Array.isArray(obj.timedtexttracks)
          ? obj
          : null;
    if (!src || !src.timedtexttracks.length) return null;

    const movieId = String(src.movieId || src.viewableId || "");
    const audioTracks = Array.isArray(src.audio_tracks)
      ? src.audio_tracks.map(function (a) {
          return {
            language: a && a.language ? String(a.language) : "",
            isNative: Boolean(a && a.isNative),
            original: Boolean(a && a.original),
          };
        })
      : [];
    const timedtexttracks = [];
    for (let i = 0; i < src.timedtexttracks.length; i++) {
      const t = src.timedtexttracks[i];
      if (!t || !t.ttDownloadables) continue;
      timedtexttracks.push({
        new_track_id: t.new_track_id || "",
        id: t.id || "",
        language: t.language || "",
        languageDescription: t.languageDescription || "",
        rawTrackType: t.rawTrackType || "",
        trackType: t.trackType || "",
        isForcedNarrative: Boolean(t.isForcedNarrative),
        isNoneTrack: Boolean(t.isNoneTrack),
        ttDownloadables: t.ttDownloadables,
      });
    }
    if (!timedtexttracks.length) return null;
    return { movieId, audio_tracks: audioTracks, timedtexttracks };
  }

  function postNetflixManifest(rawObj) {
    const manifest = sanitizeManifestCandidate(rawObj);
    if (!manifest) return;
    const sig =
      manifest.movieId +
      "|" +
      manifest.timedtexttracks.length +
      "|" +
      manifest.timedtexttracks
        .map(function (t) {
          return String(t.new_track_id || t.id || t.language);
        })
        .join(",");
    if (postedManifestSigs.has(sig)) return;
    if (postedManifestSigs.size > 40) postedManifestSigs.clear();
    postedManifestSigs.add(sig);
    try {
      window.postMessage(
        { source: "KUMOSUB_NETFLIX_MANIFEST", manifest },
        "*"
      );
    } catch (_) {}
  }

  function serializeTrack(track) {
    if (!track || typeof track !== "object") return null;
    return {
      bcp47: track.bcp47 ? String(track.bcp47) : "",
      trackId: track.trackId ? String(track.trackId) : "",
      rawTrackType: track.rawTrackType ? String(track.rawTrackType) : "",
      isForcedNarrative: Boolean(track.isForcedNarrative),
      displayName: track.displayName ? String(track.displayName) : "",
      isNoneTrack: Boolean(track.isNoneTrack),
    };
  }

  function pollNetflixCadmiumState() {
    if (!IS_NETFLIX || isNetflixPreviewPage()) return;
    try {
      const api =
        window.netflix &&
        window.netflix.appContext &&
        window.netflix.appContext.state &&
        window.netflix.appContext.state.playerApp &&
        window.netflix.appContext.state.playerApp.getAPI &&
        window.netflix.appContext.state.playerApp.getAPI();
      const vp = api && api.videoPlayer;
      if (!vp || typeof vp.getAllPlayerSessionIds !== "function") return;
      const ids = vp.getAllPlayerSessionIds();
      if (!Array.isArray(ids) || !ids.length) return;

      const watchMatch = String(location.pathname || "").match(/^\/watch\/(\d+)/i);
      const watchId = watchMatch ? watchMatch[1] : "";
      let sessionId =
        ids.find(function (id) {
          return String(id).startsWith("watch-");
        }) ||
        (watchId &&
          ids.find(function (id) {
            return String(id).includes(watchId);
          })) ||
        ids[0];
      const player = vp.getVideoPlayerBySessionId && vp.getVideoPlayerBySessionId(sessionId);
      if (!player) return;

      const audioTrack =
        typeof player.getAudioTrack === "function" ? serializeTrack(player.getAudioTrack()) : null;
      const timedTextTrack =
        typeof player.getTimedTextTrack === "function"
          ? serializeTrack(player.getTimedTextTrack())
          : null;
      const movieId =
        watchId ||
        (typeof player.getMovieId === "function" ? String(player.getMovieId() || "") : "");
      const payload = { movieId, audioTrack, timedTextTrack };
      const sig = JSON.stringify(payload);
      if (sig === lastPlayerStateSig) return;
      lastPlayerStateSig = sig;
      window.postMessage(
        {
          source: "KUMOSUB_NETFLIX_PLAYER_STATE",
          movieId,
          audioTrack,
          timedTextTrack,
        },
        "*"
      );
    } catch (_) {}
  }

  if (IS_NETFLIX) {
    const origJsonParse = JSON.parse;
    if (typeof origJsonParse === "function") {
      JSON.parse = function () {
        const res = origJsonParse.apply(this, arguments);
        try {
          if (res && typeof res === "object") {
            if (Array.isArray(res)) {
              if (res.length <= 8) {
                for (let i = 0; i < res.length; i++) {
                  const el = res[i];
                  if (el && (el.timedtexttracks || (el.result && el.result.timedtexttracks))) {
                    postNetflixManifest(el);
                  }
                }
              }
            } else if (res.timedtexttracks || (res.result && res.result.timedtexttracks)) {
              postNetflixManifest(res);
            }
          }
        } catch (_) {}
        return res;
      };
    }
    setInterval(pollNetflixCadmiumState, 600);
  }

  // --- YouTube-only: player state bridge & PO-token-safe track activation ---
  function isYouTubeWatchLikePath() {
    const p = String(location.pathname || "");
    return (
      p.startsWith("/watch") ||
      p.startsWith("/shorts") ||
      p.startsWith("/live") ||
      p.startsWith("/embed")
    );
  }

  function getActiveYouTubePlayer() {
    const p = String(location.pathname || "");
    if (p.startsWith("/shorts")) {
      return (
        document.getElementById("shorts-player") ||
        document.getElementById("movie_player") ||
        null
      );
    }
    return document.getElementById("movie_player") || null;
  }

  function pollYouTubePlayerState() {
    if (!IS_YOUTUBE || !isYouTubeWatchLikePath()) return;
    try {
      const player = getActiveYouTubePlayer();
      const pr =
        (player && typeof player.getPlayerResponse === "function" && player.getPlayerResponse()) ||
        window.ytInitialPlayerResponse ||
        null;
      if (!pr || typeof pr !== "object") return;
      const renderer =
        pr.captions && pr.captions.playerCaptionsTracklistRenderer;
      const rawTracks =
        renderer && Array.isArray(renderer.captionTracks) ? renderer.captionTracks : [];
      const captionTracks = rawTracks
        .filter(function (t) {
          return t && t.baseUrl;
        })
        .map(function (t) {
          const nameObj = t.name;
          const name =
            typeof nameObj === "string"
              ? nameObj
              : (nameObj && nameObj.simpleText) ||
                (nameObj &&
                  Array.isArray(nameObj.runs) &&
                  nameObj.runs.map(function (r) { return (r && r.text) || ""; }).join("")) ||
                "";
          return {
            languageCode: t.languageCode ? String(t.languageCode) : "",
            vssId: t.vssId ? String(t.vssId) : "",
            kind: t.kind ? String(t.kind) : "",
            name: String(name || ""),
            baseUrl: String(t.baseUrl),
          };
        });
      const videoId = String((pr.videoDetails && pr.videoDetails.videoId) || "");
      let activeTrack = null;
      if (player && typeof player.getOption === "function") {
        const rawOpt = player.getOption("captions", "track");
        if (rawOpt && typeof rawOpt === "object" && rawOpt.languageCode) {
          activeTrack = {
            languageCode: String(rawOpt.languageCode || "").toLowerCase(),
            vssId: String(rawOpt.vssId || ""),
            kind: String(rawOpt.kind || "").toLowerCase(),
            tlang: String(rawOpt.tlang || "").toLowerCase(),
          };
        }
      }
      const payload = { videoId, captionTracks, activeTrack };
      const sig = JSON.stringify(payload);
      if (sig === lastYouTubeStateSig) return;
      lastYouTubeStateSig = sig;
      window.postMessage(
        {
          source: "KUMOSUB_YOUTUBE_PLAYER_STATE",
          videoId,
          captionTracks,
          activeTrack,
        },
        "*"
      );
    } catch (_) {}
  }

  if (IS_YOUTUBE) {
    window.addEventListener("message", function (event) {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== "KUMOSUB_YOUTUBE_ACTIVATE_TRACK" || !data.track) return;
      try {
        const player = getActiveYouTubePlayer();
        if (!player) return;
        if (typeof player.loadModule === "function") {
          player.loadModule("captions");
        }
        if (typeof player.setOption === "function") {
          const track = { languageCode: String(data.track.languageCode || "") };
          if (data.track.vssId) track.vssId = String(data.track.vssId);
          if (data.track.kind) track.kind = String(data.track.kind);
          player.setOption("captions", "track", track);
        }
      } catch (_) {}
    });
    setInterval(pollYouTubePlayerState, 700);
  }
})();
