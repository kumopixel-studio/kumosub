/* KumoSub MAIN-world subtitle network interceptor.
 * Safely intercepts text subtitle responses (WebVTT, TTML/XML, YouTube json3,
 * Bilibili BCC, SRT) without cloning binary video/audio/image fetches.
 */
(function () {
  "use strict";

  if (window.__KUMOSUB_HOOK_INSTALLED__) return;
  window.__KUMOSUB_HOOK_INSTALLED__ = true;

  const BINARY_URL_RE = /\.(?:mp4|m4s|m4a|m4v|ts|webm|mkv|mp3|aac|ogg|wav|flac|jpg|jpeg|png|gif|webp|avif|svg|ico|woff2?|ttf|otf|css|js|mjs|map|wasm)(?:[?#]|$)/i;
  const BINARY_CT_RE = /^(?:video|audio|image|font)\//i;
  const SUBTITLE_URL_RE = /(?:\.vtt|\.srt|\.ttml|\.dfxp|timedtext|subtitles?|captions?|bfs\/subtitle|textstream|nflxvideo\.net\/range|webvtt|xml|ttml)/i;
  const MAX_TEXT_BYTES = 5 * 1024 * 1024;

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
    if (!looksLikeSubtitleBody(body)) return;
    try {
      window.postMessage(
        {
          source: "KUMOSUB_SUBTITLE_HOOK",
          url: String(url || ""),
          body: body,
        },
        "*"
      );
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

  // --- Wrap window.fetch ---
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = async function (...args) {
      const response = await origFetch.apply(this, args);
      try {
        const req = args[0];
        const url = typeof req === "string" ? req : (req && req.url) || "";
        const ct = response.headers ? response.headers.get("content-type") || "" : "";
        const cl = response.headers ? Number(response.headers.get("content-length") || "0") : 0;
        if (response.ok && (!cl || cl <= MAX_TEXT_BYTES) && shouldInspectUrl(url, ct)) {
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
          if (xhr.status < 200 || xhr.status >= 300) return;
          const url = xhr.__kumosubUrl || xhr.responseURL || "";
          const ct = xhr.getResponseHeader("content-type") || "";
          if (!shouldInspectUrl(url, ct)) return;

          if (xhr.responseType === "" || xhr.responseType === "text") {
            postSubtitle(url, xhr.responseText);
          } else if (xhr.responseType === "arraybuffer" && xhr.response) {
            if (xhr.response.byteLength > 0 && xhr.response.byteLength <= MAX_TEXT_BYTES) {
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
})();
