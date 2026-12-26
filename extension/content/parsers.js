/* KumoSub subtitle parsers (WebVTT, SRT, TTML/Netflix XML, YouTube json3, Bilibili BCC)
 * and segmented HLS TimelineStore. Dual-compatible with Chrome MV3 and Node tests.
 */
(function (root) {
  "use strict";

  function decodeHtmlEntities(str) {
    if (!str) return "";
    return String(str)
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&nbsp;/g, " ")
      .replace(/&#x([0-9a-fA-F]+);/g, function (_, hex) {
        return String.fromCodePoint(parseInt(hex, 16));
      })
      .replace(/&#(\d+);/g, function (_, dec) {
        return String.fromCodePoint(parseInt(dec, 10));
      });
  }

  const NON_SPEAKER_CJK_LABELS = new Set([
    "注意",
    "提示",
    "比如",
    "例如",
    "结果",
    "原因",
    "问题",
    "答案",
    "意思",
    "重点",
    "结论",
    "第一",
    "第二",
    "第三",
    "时间",
    "地点",
  ]);
  const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
  const NON_SPEAKER_PARTICLE_RE =
    /[的了着过是有没不把被给让说听看想要会能就也都太很别请这那我你他她它哪吗呢吧啊嘛はがをにでとものてだ]|です|ます/;
  const CJK_END_JOIN_RE = /[\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af，。！？、；：」』）]$/;
  const CJK_START_JOIN_RE = /^[\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af「『（]/;
  const DIALOGUE_DASH_RE = /^[-–—－]\s*\S/;

  function normalizeSingleSpeakerLineBreaks(text) {
    if (!text) return "";
    const lines = String(text)
      .split("\n")
      .map(function (line) {
        return line.trim();
      })
      .filter(Boolean);
    if (lines.length <= 1) return lines[0] || "";
    if (lines.some(function (line) { return DIALOGUE_DASH_RE.test(line); })) {
      return lines.join("\n");
    }
    let acc = lines[0];
    for (let i = 1; i < lines.length; i++) {
      const next = lines[i];
      const joiner = CJK_END_JOIN_RE.test(acc) && CJK_START_JOIN_RE.test(next) ? "" : " ";
      acc += joiner + next;
    }
    return acc;
  }

  function stripSingleLineSpeakerLabel(rawLine) {
    const line = String(rawLine || "").trim();
    if (!line || isForeignLanguagePlaceholder(line)) return line;

    let dashPrefix = "";
    let body = line;
    const dashMatch = line.match(/^([-–—－]\s+)(.+)$/);
    if (dashMatch) {
      dashPrefix = dashMatch[1];
      body = dashMatch[2].trim();
    }
    if (!body || isForeignLanguagePlaceholder(body)) return line;

    for (let pass = 0; pass < 2; pass++) {
      let changed = false;

      // Leading bracketed/parenthesized speaker or SDH tag followed by dialogue.
      const bracketMatch = body.match(/^[\[(（【][^\]）】\r\n]{1,32}[\])）】]\s*(.+)$/);
      if (bracketMatch && bracketMatch[1].trim()) {
        body = bracketMatch[1].trim();
        changed = true;
        continue;
      }

      // Leading ALL-CAPS ASCII speaker prefix (e.g. "JOHN: Wait!", "DR. SMITH: Go!").
      const asciiMatch = body.match(/^([A-Z][A-Z0-9 .'\-]{1,24}):\s+(.+)$/);
      if (asciiMatch && asciiMatch[2].trim()) {
        const label = asciiMatch[1].trim();
        if (!/^\d+$/.test(label)) {
          body = asciiMatch[2].trim();
          changed = true;
          continue;
        }
      }

      // Leading CJK/Kana/Hangul speaker prefix + colon (e.g. "麻美：ちょっと待って").
      const cjkMatch = body.match(
        /^([\u3040-\u30ff\u3400-\u9fff\uac00-\ud7afA-Za-z0-9·・]{1,8})\s*[:：]\s*(.+)$/
      );
      if (cjkMatch && cjkMatch[2].trim()) {
        const label = cjkMatch[1].trim();
        const maxLen = label.includes("·") || label.includes("・") ? 8 : 6;
        if (
          CJK_CHAR_RE.test(label) &&
          label.length <= maxLen &&
          !/^\d+$/.test(label) &&
          !NON_SPEAKER_CJK_LABELS.has(label) &&
          !NON_SPEAKER_PARTICLE_RE.test(label)
        ) {
          body = cjkMatch[2].trim();
          changed = true;
          continue;
        }
      }

      if (!changed) break;
    }

    return body ? dashPrefix + body : line;
  }

  function stripSdhSpeakerLabels(text) {
    if (!text) return "";
    return String(text)
      .split("\n")
      .map(stripSingleLineSpeakerLabel)
      .filter(Boolean)
      .join("\n")
      .trim();
  }

  function stripRubyAndTags(text) {
    if (!text) return "";
    let s = String(text);
    // Normalize line breaks first.
    s = s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    s = s.replace(/<br\s*\/?>/gi, "\n");
    // Remove Japanese furigana (<rt>, <rp>, and TTML tts:ruby="text" spans) before stripping tags.
    s = s.replace(/<rp\b[^>]*>[\s\S]*?<\/rp>/gi, "");
    s = s.replace(/<rt\b[^>]*>[\s\S]*?<\/rt>/gi, "");
    s = s.replace(/<span\b[^>]*\b(?:tts:ruby|ruby)\s*=\s*["']text["'][^>]*>[\s\S]*?<\/span>/gi, "");
    // Drop remaining inline tags (WebVTT voice/class/position tags, HTML/XML tags).
    s = s.replace(/<[^>]+>/g, "");
    // Clean HTML entities and invisible bidi/control marks.
    s = decodeHtmlEntities(s);
    s = s.replace(/[\u200B-\u200F\u202A-\u202E\uFEFF]/g, "");
    // Normalize whitespace per line while preserving multi-speaker line breaks.
    const lines = s
      .split("\n")
      .map(function (line) {
        return line.replace(/[ \t\u00A0]+/g, " ").trim();
      })
      .filter(Boolean);
    return normalizeSingleSpeakerLineBreaks(stripSdhSpeakerLabels(lines.join("\n").trim()));
  }

  function parseTimestamp(raw, tickRate, frameRate) {
    if (raw == null) return NaN;
    const s = String(raw).trim();
    if (!s) return NaN;
    const tr = tickRate && tickRate > 0 ? tickRate : 10000000;
    const fr = frameRate && frameRate > 0 ? frameRate : 30;

    // TTML tick format: 123450000t
    if (/^\d+(?:\.\d+)?t$/i.test(s)) {
      return parseFloat(s.slice(0, -1)) / tr;
    }
    // Offset seconds / milliseconds / minutes / hours: 12.34s, 500ms, 1.5m
    const unitMatch = s.match(/^(\d+(?:\.\d+)?)(ms|s|m|h)$/i);
    if (unitMatch) {
      const val = parseFloat(unitMatch[1]);
      const unit = unitMatch[2].toLowerCase();
      if (unit === "ms") return val / 1000;
      if (unit === "s") return val;
      if (unit === "m") return val * 60;
      if (unit === "h") return val * 3600;
    }
    // Standard HH:MM:SS.mmm / HH:MM:SS,mmm / MM:SS.mmm / HH:MM:SS:ff
    const colonParts = s.split(":");
    if (colonParts.length === 4) {
      const hh = parseFloat(colonParts[0]);
      const mm = parseFloat(colonParts[1]);
      const ss = parseFloat(colonParts[2]);
      const ff = parseFloat(colonParts[3]);
      if ([hh, mm, ss, ff].some(Number.isNaN)) return NaN;
      return hh * 3600 + mm * 60 + ss + ff / fr;
    }
    if (colonParts.length === 3) {
      const hh = parseFloat(colonParts[0]);
      const mm = parseFloat(colonParts[1]);
      const ss = parseFloat(colonParts[2].replace(",", "."));
      if ([hh, mm, ss].some(Number.isNaN)) return NaN;
      return hh * 3600 + mm * 60 + ss;
    }
    if (colonParts.length === 2) {
      const mm = parseFloat(colonParts[0]);
      const ss = parseFloat(colonParts[1].replace(",", "."));
      if ([mm, ss].some(Number.isNaN)) return NaN;
      return mm * 60 + ss;
    }
    const numeric = parseFloat(s.replace(",", "."));
    return Number.isNaN(numeric) ? NaN : numeric;
  }

  function parseBlockSubtitles(text, isVtt) {
    const cleaned = String(text || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const blocks = cleaned.split(/\n{2,}/);
    const cues = [];
    for (let i = 0; i < blocks.length; i++) {
      const lines = blocks[i].split("\n");
      let timeLineIdx = -1;
      for (let j = 0; j < lines.length; j++) {
        if (lines[j].includes("-->")) {
          timeLineIdx = j;
          break;
        }
      }
      if (timeLineIdx === -1) continue;
      const head = timeLineIdx > 0 ? lines[0].trim() : "";
      if (isVtt && (head.startsWith("NOTE") || head.startsWith("STYLE") || head.startsWith("REGION"))) {
        continue;
      }
      const timeLine = lines[timeLineIdx].trim();
      const arrowMatch = timeLine.match(/^(\S+)\s+-->\s+(\S+)/);
      if (!arrowMatch) continue;
      const start = parseTimestamp(arrowMatch[1]);
      const end = parseTimestamp(arrowMatch[2]);
      if (Number.isNaN(start) || Number.isNaN(end) || end <= start) continue;
      const body = stripRubyAndTags(lines.slice(timeLineIdx + 1).join("\n"));
      if (!body) continue;
      cues.push({ start, end, text: body });
    }
    return cues;
  }

  function parseVTT(text) {
    return parseBlockSubtitles(text, true);
  }

  function parseSRT(text) {
    return parseBlockSubtitles(text, false);
  }

  function extractXmlAttr(attrs, name) {
    const re = new RegExp("(?:^|\\s)" + name + "\\s*=\\s*[\"']([^\"']*)[\"']", "i");
    const m = attrs.match(re);
    return m ? m[1] : null;
  }

  function normalizeCueText(text) {
    return String(text || "").replace(/\s+/g, " ").trim().toLowerCase();
  }

  function parseTTML(xmlText) {
    const raw = String(xmlText || "");
    const tickRateMatch = raw.match(/\bttp:tickRate\s*=\s*["'](\d+(?:\.\d+)?)["']/i);
    const frameRateMatch = raw.match(/\bttp:frameRate\s*=\s*["'](\d+(?:\.\d+)?)["']/i);
    const tickRate = tickRateMatch ? parseFloat(tickRateMatch[1]) : 10000000;
    const frameRate = frameRateMatch ? parseFloat(frameRateMatch[1]) : 30;

    const rawCues = [];
    const pRegex = /<(?:\w+:)?p\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?p>/gi;
    let match;
    while ((match = pRegex.exec(raw)) !== null) {
      const attrs = match[1];
      const inner = match[2];
      const beginStr = extractXmlAttr(attrs, "begin");
      if (!beginStr) continue;
      const endStr = extractXmlAttr(attrs, "end");
      const durStr = extractXmlAttr(attrs, "dur");
      const start = parseTimestamp(beginStr, tickRate, frameRate);
      let end = endStr ? parseTimestamp(endStr, tickRate, frameRate) : NaN;
      if (Number.isNaN(end) && durStr) {
        const dur = parseTimestamp(durStr, tickRate, frameRate);
        if (!Number.isNaN(dur)) end = start + dur;
      }
      if (Number.isNaN(start) || Number.isNaN(end) || end <= start) continue;
      const text = stripRubyAndTags(inner);
      if (!text) continue;
      rawCues.push({ start, end, text });
    }

    // Merge consecutive same-timestamp TTML <p> elements (e.g. shadow duplicates or split lines).
    const cues = [];
    for (let i = 0; i < rawCues.length; i++) {
      const cur = rawCues[i];
      const prev = cues.length > 0 ? cues[cues.length - 1] : null;
      if (
        prev &&
        Math.abs(prev.start - cur.start) <= 0.05 &&
        Math.abs(prev.end - cur.end) <= 0.05
      ) {
        if (normalizeCueText(prev.text) === normalizeCueText(cur.text)) {
          continue;
        }
        const existingLines = prev.text.split("\n");
        const seen = new Set(existingLines.map(normalizeCueText));
        const incomingLines = cur.text.split("\n");
        for (let j = 0; j < incomingLines.length && existingLines.length < 3; j++) {
          const line = incomingLines[j].trim();
          const norm = normalizeCueText(line);
          if (line && !seen.has(norm)) {
            seen.add(norm);
            existingLines.push(line);
          }
        }
        prev.text = normalizeSingleSpeakerLineBreaks(existingLines.join("\n"));
        continue;
      }
      cues.push(cur);
    }
    return cues;
  }

  function parseYouTubeJson3(jsonText) {
    let data;
    try {
      data = typeof jsonText === "string" ? JSON.parse(jsonText) : jsonText;
    } catch (_) {
      return [];
    }
    if (!data || !Array.isArray(data.events)) return [];
    const cues = [];
    for (let i = 0; i < data.events.length; i++) {
      const ev = data.events[i];
      if (!ev || !Array.isArray(ev.segs)) continue;
      const textRaw = ev.segs.map(function (seg) {
        return seg && seg.utf8 ? seg.utf8 : "";
      }).join("");
      const text = stripRubyAndTags(textRaw);
      if (!text) continue;
      const startMs = Number(ev.tStartMs);
      if (Number.isNaN(startMs)) continue;
      let durMs = Number(ev.dDurationMs);
      if (Number.isNaN(durMs) || durMs <= 0) {
        // Fallback to next event start or 3s.
        const nextEv = data.events[i + 1];
        if (nextEv && !Number.isNaN(Number(nextEv.tStartMs)) && Number(nextEv.tStartMs) > startMs) {
          durMs = Math.min(6000, Number(nextEv.tStartMs) - startMs);
        } else {
          durMs = 3000;
        }
      }
      cues.push({
        start: startMs / 1000,
        end: (startMs + durMs) / 1000,
        text,
      });
    }
    return cues;
  }

  function parseBilibiliJson(jsonText) {
    let data;
    try {
      data = typeof jsonText === "string" ? JSON.parse(jsonText) : jsonText;
    } catch (_) {
      return [];
    }
    if (!data || !Array.isArray(data.body)) return [];
    const cues = [];
    for (let i = 0; i < data.body.length; i++) {
      const item = data.body[i];
      if (!item || item.content == null) continue;
      const start = Number(item.from);
      const end = Number(item.to);
      if (Number.isNaN(start) || Number.isNaN(end) || end <= start) continue;
      const text = stripRubyAndTags(String(item.content));
      if (!text) continue;
      cues.push({ start, end, text });
    }
    return cues;
  }

  function parseSubtitlePayload(text, urlHint) {
    const raw = String(text || "").replace(/^\uFEFF/, "").trim();
    if (!raw) return [];
    const hint = String(urlHint || "").toLowerCase();

    if (raw.startsWith("WEBVTT") || /\.vtt(?:[?#]|$)/i.test(hint)) {
      const vttCues = parseVTT(raw);
      if (vttCues.length) return vttCues;
    }

    if (raw.startsWith("{")) {
      if (raw.includes('"events"') || hint.includes("timedtext")) {
        const yt = parseYouTubeJson3(raw);
        if (yt.length) return yt;
      }
      if (raw.includes('"body"') || hint.includes("bfs/subtitle")) {
        const bili = parseBilibiliJson(raw);
        if (bili.length) return bili;
      }
      return [];
    }

    if (
      raw.includes("<tt") ||
      (raw.startsWith("<?xml") && raw.includes("<p")) ||
      /\.(?:ttml|dfxp|xml)(?:[?#]|$)/i.test(hint)
    ) {
      const ttml = parseTTML(raw);
      if (ttml.length) return ttml;
    }

    if (raw.includes("-->")) {
      return raw.includes(",") ? parseSRT(raw) : parseVTT(raw);
    }

    return [];
  }

  function isPreviewPage(hostname, pathname) {
    const host = String(hostname || "").toLowerCase();
    const path = String(pathname || "");
    if (/(^|\.)netflix\.com$/i.test(host)) {
      return !path.startsWith("/watch");
    }
    if (/(^|\.)youtube\.com$/i.test(host)) {
      return !(
        path.startsWith("/watch") ||
        path.startsWith("/shorts") ||
        path.startsWith("/live") ||
        path.startsWith("/embed")
      );
    }
    return false;
  }

  function shouldStartTranslatingVideo(videoState, captureMode) {
    if (captureMode === "import") return true;
    if (!videoState) return false;
    const width = Number(videoState.width || 0);
    const height = Number(videoState.height || 0);
    if (width < 320 || height < 180) return false;
    const readyOk = videoState.readyState == null || Number(videoState.readyState) >= 2;
    const playing = !videoState.paused && readyOk;
    const progressed = Number(videoState.currentTime || 0) > 0.5;
    return Boolean(playing || progressed);
  }

  function isForeignLanguagePlaceholder(text) {
    const cleaned = String(text || "").trim();
    if (!cleaned) return false;
    return /^[\[(（【]\s*(?:(?:speaking|speaks|continues|talking|chatting|dialogue|foreign|non-english)\b[^\]）】]*|in\s+[a-z\s\-]+|(?:用)?(?:说)?(?:日|英|韩|法|德|西|西班牙|俄|外|中|粤|泰|意大利|葡萄牙|阿拉伯)语(?:对白|台词|说话|语音|说)?)\s*[\])）】]$/i.test(
      cleaned
    );
  }

  function clampNum(min, max, val) {
    return Math.max(min, Math.min(max, val));
  }

  function computeResponsiveSubtitleMetrics(videoHeight) {
    const rawH = Number(videoHeight);
    const h = Number.isFinite(rawH) && rawH > 0 ? rawH : 720;
    const zhFontSize = clampNum(18, 36, Math.round(h * 0.031));
    const srcFontSize = clampNum(12, 22, Math.round(zhFontSize * 0.58));
    const lineGap = clampNum(5, 10, Math.round(zhFontSize * 0.24));
    const letterSpacing = Math.round(clampNum(0.6, 1.4, zhFontSize * 0.038) * 10) / 10;
    const strokeScale = Math.round(clampNum(0.85, 1.25, zhFontSize / 26) * 100) / 100;
    return {
      zhFontSize,
      srcFontSize,
      lineGap,
      letterSpacing,
      strokeScale,
      centerOffsetPct: 20,
      maxWidthPct: 84,
    };
  }

  class TimelineStore {
    constructor() {
      this._cues = [];
      this._seenKeys = new Set();
      this._nextId = 1;
    }

    get size() {
      return this._cues.length;
    }

    all() {
      return this._cues.slice();
    }

    clear() {
      this._cues = [];
      this._seenKeys.clear();
      this._nextId = 1;
    }

    addCues(newCues) {
      if (!Array.isArray(newCues) || newCues.length === 0) return 0;
      let added = 0;
      for (let i = 0; i < newCues.length; i++) {
        const c = newCues[i];
        if (!c || typeof c.text !== "string") continue;
        const text = c.text.trim();
        const start = Number(c.start);
        const end = Number(c.end);
        if (!text || Number.isNaN(start) || Number.isNaN(end) || end <= start) continue;
        const norm = normalizeCueText(text);
        const key = Math.round(start * 10) + "|" + norm;
        if (this._seenKeys.has(key)) continue;

        // Fuzzy deduplication for shifted duplicate cues with identical text.
        let isNearDup = false;
        for (let j = 0; j < this._cues.length; j++) {
          const ex = this._cues[j];
          if (normalizeCueText(ex.text) !== norm) continue;
          const overlaps = start < ex.end && end > ex.start;
          if (overlaps || Math.abs(ex.start - start) <= 0.8) {
            isNearDup = true;
            break;
          }
        }
        if (isNearDup) continue;

        this._seenKeys.add(key);
        this._cues.push({
          id: this._nextId++,
          start,
          end,
          text,
        });
        added++;
      }
      if (added > 0) {
        this._cues.sort(function (a, b) {
          if (a.start !== b.start) return a.start - b.start;
          return a.end - b.end;
        });
      }
      return added;
    }

    getActiveCues(timeSec, maxCues) {
      if (this._cues.length === 0 || Number.isNaN(timeSec)) return [];
      const active = [];
      const seen = new Set();
      for (let i = 0; i < this._cues.length; i++) {
        const c = this._cues[i];
        if (c.start > timeSec) break;
        if (c.end > timeSec) {
          const norm = normalizeCueText(c.text);
          if (seen.has(norm)) continue;
          seen.add(norm);
          active.push(c);
        }
      }
      const cap = Number(maxCues);
      if (cap > 0 && active.length > cap) {
        // Keep the `cap` most recently started cues in chronological order.
        return active.slice(-cap);
      }
      return active;
    }

    pickNextBatch(timeSec, translatedMap, inFlightSet, batchSize, contextSize, lookAheadSec) {
      const limit = batchSize > 0 ? batchSize : 20;
      const ctxLimit = contextSize >= 0 ? contextSize : 6;
      const now = Number.isNaN(timeSec) ? 0 : timeSec;
      const startWindow = Math.max(0, now - 2.0);
      const hasLookAhead = Number(lookAheadSec) > 0;
      const maxStart = hasLookAhead ? now + Number(lookAheadSec) : Infinity;

      let firstIdx = -1;
      for (let i = 0; i < this._cues.length; i++) {
        const c = this._cues[i];
        if (c.end < startWindow) continue;
        if (c.start > maxStart) break;
        if (translatedMap.has(c.id) || inFlightSet.has(c.id)) continue;
        firstIdx = i;
        break;
      }

      if (firstIdx === -1) return null;

      const items = [];
      for (let i = firstIdx; i < this._cues.length && items.length < limit; i++) {
        const c = this._cues[i];
        if (c.start > maxStart) break;
        if (translatedMap.has(c.id) || inFlightSet.has(c.id)) continue;
        items.push({ id: c.id, text: c.text });
      }
      if (items.length === 0) return null;

      const context = [];
      const ctxStart = Math.max(0, firstIdx - ctxLimit);
      for (let i = ctxStart; i < firstIdx; i++) {
        const c = this._cues[i];
        context.push({
          s: c.text,
          t: translatedMap.has(c.id) ? translatedMap.get(c.id) : "",
        });
      }

      return { items, context };
    }
  }

  function formatSrtTimestamp(seconds) {
    const totalMs = Math.max(0, Math.round(Number(seconds || 0) * 1000));
    const hours = Math.floor(totalMs / 3600000);
    const rem1 = totalMs % 3600000;
    const minutes = Math.floor(rem1 / 60000);
    const rem2 = rem1 % 60000;
    const secs = Math.floor(rem2 / 1000);
    const millis = rem2 % 1000;
    const pad = (n, len) => String(n).padStart(len, "0");
    return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(secs, 2)},${pad(millis, 3)}`;
  }

  function exportTimelineToSrt(cues, translatedMap, bilingual) {
    const list = Array.isArray(cues) ? cues : [];
    const showBi = bilingual !== false;
    const blocks = [];
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if (!c) continue;
      const src = String(c.text || "").trim();
      const zh =
        translatedMap && typeof translatedMap.has === "function" && translatedMap.has(c.id)
          ? String(translatedMap.get(c.id) || "").trim()
          : "";
      const lines = [];
      if (showBi) {
        if (src) lines.push(src);
        if (zh) lines.push(zh);
      } else {
        const chosen = zh || src;
        if (chosen) lines.push(chosen);
      }
      if (!lines.length) continue;
      const idx = blocks.length + 1;
      blocks.push(
        `${idx}\n${formatSrtTimestamp(c.start)} --> ${formatSrtTimestamp(c.end)}\n${lines.join("\n")}`
      );
    }
    return blocks.length ? blocks.join("\n\n") + "\n" : "";
  }

  const api = {
    stripRubyAndTags,
    stripSdhSpeakerLabels,
    normalizeSingleSpeakerLineBreaks,
    parseTimestamp,
    parseVTT,
    parseSRT,
    parseTTML,
    parseYouTubeJson3,
    parseBilibiliJson,
    parseSubtitlePayload,
    formatSrtTimestamp,
    exportTimelineToSrt,
    isPreviewPage,
    shouldStartTranslatingVideo,
    isForeignLanguagePlaceholder,
    computeResponsiveSubtitleMetrics,
    TimelineStore,
  };

  root.KumoSubParsers = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
