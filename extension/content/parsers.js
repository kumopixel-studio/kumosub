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
  const DIALOGUE_DASH_RE = /^(?:[–—―─－﹣]+|[-‐‑‒]{2,}|[-‐‑‒]\s+|[-‐‑‒](?![0-9]))\s*\S/;
  const LEADING_DASH_RE = /^(?:(?:[–—―─－﹣]+|[-‐‑‒]{2,})\s*|[-‐‑‒]\s+|[-‐‑‒](?![0-9]))/;
  const TRAILING_DASH_RE = /(?:\s*(?:[–—―─－﹣]+|[-‐‑‒]{2,}|\s+[-‐‑‒]))+$/;
  const MID_EM_OR_MULTI_DASH_RE = /\s*(?:[–—―─－﹣]+|[-‐‑‒]{2,})\s*/g;
  const DASH_PUNCT_RE = /[，。！？、；：,.!?;:「『（(\[【」』）)\]】…]/;

  function cleanSubtitleDashes(line) {
    let s = String(line || "").trim();
    if (!s) return "";
    // Loop-strip leading dialogue/em dashes while preserving negative numbers like "-5℃".
    for (let i = 0; i < 4; i++) {
      const next = s.replace(LEADING_DASH_RE, "").trimStart();
      if (next === s) break;
      s = next;
    }
    s = s.replace(TRAILING_DASH_RE, "").trim();
    if (!s) return "";
    s = s.replace(MID_EM_OR_MULTI_DASH_RE, function (match, offset, full) {
      const beforeChar = offset > 0 ? full[offset - 1] : "";
      const afterIdx = offset + match.length;
      const afterChar = afterIdx < full.length ? full[afterIdx] : "";
      if (!beforeChar || !afterChar) return "";
      if (DASH_PUNCT_RE.test(beforeChar) || DASH_PUNCT_RE.test(afterChar)) return "";
      if (CJK_CHAR_RE.test(beforeChar) || CJK_CHAR_RE.test(afterChar)) return "，";
      return " ";
    });
    return s.replace(/[ \t\u00A0]{2,}/g, " ").trim();
  }

  function joinSingleSpeakerLines(lines) {
    if (!lines.length) return "";
    let acc = lines[0];
    for (let i = 1; i < lines.length; i++) {
      const next = lines[i];
      const joiner = CJK_END_JOIN_RE.test(acc) && CJK_START_JOIN_RE.test(next) ? "" : " ";
      acc += joiner + next;
    }
    return acc;
  }

  function normalizeSingleSpeakerLineBreaks(text) {
    if (!text) return "";
    const lines = String(text)
      .split("\n")
      .map(function (line) {
        return line.trim();
      })
      .filter(Boolean);
    if (lines.length <= 1) return cleanSubtitleDashes(lines[0] || "");
    const isMultiSpeaker = lines.slice(1).some(function (line) {
      return DIALOGUE_DASH_RE.test(line);
    });
    const cleaned = lines.map(cleanSubtitleDashes).filter(Boolean);
    if (!cleaned.length) return "";
    if (isMultiSpeaker) {
      return cleaned.join("\n");
    }
    return cleanSubtitleDashes(joinSingleSpeakerLines(cleaned));
  }

  function stripSingleLineSpeakerLabel(rawLine) {
    const line = String(rawLine || "").trim();
    if (!line || isForeignLanguagePlaceholder(line)) return line;

    let body = line;
    for (let i = 0; i < 4; i++) {
      const next = body.replace(LEADING_DASH_RE, "").trimStart();
      if (next === body) break;
      body = next;
    }
    if (!body || isForeignLanguagePlaceholder(body)) return cleanSubtitleDashes(line);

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

    return cleanSubtitleDashes(body);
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
    // Detect multi-speaker breaks BEFORE stripping dashes per line.
    const isMultiSpeaker =
      lines.length > 1 &&
      lines.slice(1).some(function (line) {
        return DIALOGUE_DASH_RE.test(line);
      });
    const cleanedLines = lines.map(stripSingleLineSpeakerLabel).filter(Boolean);
    if (!cleanedLines.length) return "";
    if (isMultiSpeaker) {
      return cleanedLines.join("\n");
    }
    return cleanSubtitleDashes(joinSingleSpeakerLines(cleanedLines));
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

  function extractRubyTextStyleIds(xmlText) {
    const raw = String(xmlText || "");
    const rubyIds = new Set();
    const styleParents = new Map();
    const styleRe = /<(?:\w+:)?style\b([^>]*)\/?>/gi;
    let m;
    while ((m = styleRe.exec(raw)) !== null) {
      const attrs = m[1];
      const id = extractXmlAttr(attrs, "xml:id") || extractXmlAttr(attrs, "id");
      if (!id) continue;
      const rubyVal = extractXmlAttr(attrs, "tts:ruby") || extractXmlAttr(attrs, "ruby");
      if (rubyVal && rubyVal.trim().toLowerCase() === "text") {
        rubyIds.add(id.trim());
      }
      const parentAttr = extractXmlAttr(attrs, "style");
      if (parentAttr) {
        const parents = parentAttr.trim().split(/\s+/).filter(Boolean);
        if (parents.length) styleParents.set(id.trim(), parents);
      }
    }
    for (let iter = 0; iter < 4; iter++) {
      let changed = false;
      for (const [id, parents] of styleParents.entries()) {
        if (rubyIds.has(id)) continue;
        if (parents.some((pid) => rubyIds.has(pid))) {
          rubyIds.add(id);
          changed = true;
        }
      }
      if (!changed) break;
    }
    return rubyIds;
  }

  function stripRubyStyleSpans(fragment, rubyIds) {
    if (!fragment || !rubyIds || rubyIds.size === 0) return fragment;
    const tokenRe = /<(?:\w+:)?\/span\b[^>]*>|<\/(?:\w+:)?span\b[^>]*>|<(?:\w+:)?span\b[^>]*>/gi;
    let out = "";
    let lastIdx = 0;
    let skipDepth = 0;
    let m;
    while ((m = tokenRe.exec(fragment)) !== null) {
      const tok = m[0];
      const isClose = tok.startsWith("</");
      const isSelfClose = /\/>\s*$/.test(tok);
      if (skipDepth === 0) {
        out += fragment.slice(lastIdx, m.index);
      }
      if (isClose) {
        if (skipDepth > 0) skipDepth--;
      } else if (skipDepth > 0) {
        if (!isSelfClose) skipDepth++;
      } else {
        const styleAttr = extractXmlAttr(tok, "style");
        const refsRuby =
          styleAttr &&
          styleAttr
            .trim()
            .split(/\s+/)
            .some((id) => rubyIds.has(id));
        const inlineRuby = /\b(?:tts:ruby|ruby)\s*=\s*["']text["']/i.test(tok);
        if (refsRuby || inlineRuby) {
          if (!isSelfClose) skipDepth = 1;
        } else {
          out += tok;
        }
      }
      lastIdx = tokenRe.lastIndex;
    }
    if (skipDepth === 0) {
      out += fragment.slice(lastIdx);
    }
    return out;
  }

  function parseTTML(xmlText) {
    const raw = String(xmlText || "");
    const tickRateMatch = raw.match(/\bttp:tickRate\s*=\s*["'](\d+(?:\.\d+)?)["']/i);
    const frameRateMatch = raw.match(/\bttp:frameRate\s*=\s*["'](\d+(?:\.\d+)?)["']/i);
    const tickRate = tickRateMatch ? parseFloat(tickRateMatch[1]) : 10000000;
    const frameRate = frameRateMatch ? parseFloat(frameRateMatch[1]) : 30;
    const rubyStyleIds = extractRubyTextStyleIds(raw);

    const rawCues = [];
    const pRegex = /<(?:\w+:)?p\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?p>/gi;
    let match;
    while ((match = pRegex.exec(raw)) !== null) {
      const attrs = match[1];
      const inner = stripRubyStyleSpans(match[2], rubyStyleIds);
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
      const hadLeadingDash =
        /^\s*(?:<[^>]+>\s*)*(?:[–—―─－﹣]+|[-‐‑‒]{2,}|[-‐‑‒]\s+|[-‐‑‒](?![0-9]))/.test(inner);
      const text = stripRubyAndTags(inner);
      if (!text) continue;
      rawCues.push({ start, end, text, hadLeadingDash });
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
        if (prev.hadLeadingDash || cur.hadLeadingDash) {
          prev.hadLeadingDash = true;
          prev.text = existingLines.join("\n");
        } else {
          prev.text = normalizeSingleSpeakerLineBreaks(existingLines.join("\n"));
        }
        continue;
      }
      cues.push(cur);
    }
    return cues.map(function (c) {
      return { start: c.start, end: c.end, text: c.text };
    });
  }

  function parseYouTubeJson3(jsonText) {
    let data;
    try {
      data = typeof jsonText === "string" ? JSON.parse(jsonText) : jsonText;
    } catch (_) {
      return [];
    }
    if (!data || !Array.isArray(data.events)) return [];

    // Detect auto-generated rolling ASR json3 (aAppend or per-word tOffsetMs).
    let isAsr = false;
    for (let i = 0; i < data.events.length; i++) {
      const ev = data.events[i];
      if (!ev) continue;
      if (ev.aAppend) {
        isAsr = true;
        break;
      }
      if (
        Array.isArray(ev.segs) &&
        ev.segs.some(function (seg) {
          return seg && typeof seg.tOffsetMs === "number";
        })
      ) {
        isAsr = true;
        break;
      }
    }

    const rawCues = [];
    const windows = new Map();

    for (let i = 0; i < data.events.length; i++) {
      const ev = data.events[i];
      if (!ev || !Array.isArray(ev.segs)) continue;
      const rawSegText = ev.segs
        .map(function (seg) {
          return seg && seg.utf8 ? seg.utf8 : "";
        })
        .join("");
      const winKey = ev.wWinId !== undefined ? ev.wWinId : "__default__";
      const activeCue = windows.has(winKey) ? windows.get(winKey) : null;

      if (!rawSegText.trim() && !(ev.aAppend && rawSegText.includes("\n") && activeCue)) {
        continue;
      }

      const startMs = Number(ev.tStartMs);
      if (Number.isNaN(startMs)) continue;
      let durMs = Number(ev.dDurationMs);
      if (Number.isNaN(durMs) || durMs <= 0) {
        let foundNext = false;
        for (let k = i + 1; k < data.events.length; k++) {
          const nextStart = Number(data.events[k] && data.events[k].tStartMs);
          if (Number.isFinite(nextStart) && nextStart > startMs) {
            durMs = Math.min(6000, nextStart - startMs);
            foundNext = true;
            break;
          }
        }
        if (!foundNext) durMs = 3000;
      }
      const endMs = startMs + durMs;

      if (ev.aAppend && activeCue) {
        activeCue.rawText += rawSegText;
        activeCue.endMs = Math.max(activeCue.endMs, endMs);
        continue;
      }

      if (activeCue && activeCue.endMs > startMs) {
        activeCue.endMs = startMs;
      }

      const entry = { startMs, endMs, rawText: rawSegText, winKey };
      rawCues.push(entry);
      windows.set(winKey, entry);
    }

    const cleaned = [];
    for (let i = 0; i < rawCues.length; i++) {
      const r = rawCues[i];
      if (!(r.endMs > r.startMs)) continue;
      const text = stripRubyAndTags(r.rawText);
      if (!text) continue;
      cleaned.push({ startMs: r.startMs, endMs: r.endMs, text });
    }
    cleaned.sort(function (a, b) {
      if (a.startMs !== b.startMs) return a.startMs - b.startMs;
      return a.endMs - b.endMs;
    });

    if (!isAsr) {
      return cleaned.map(function (c) {
        return {
          start: c.startMs / 1000,
          end: c.endMs / 1000,
          text: c.text,
        };
      });
    }

    // ASR pass 1: clamp any remaining global overlaps so rolling cues never stack.
    const nonOverlap = [];
    for (let i = 0; i < cleaned.length; i++) {
      const cur = cleaned[i];
      if (nonOverlap.length > 0) {
        const prev = nonOverlap[nonOverlap.length - 1];
        if (prev.endMs > cur.startMs) {
          prev.endMs = cur.startMs;
          if (prev.endMs <= prev.startMs) {
            nonOverlap.pop();
          }
        }
      }
      if (cur.endMs > cur.startMs) {
        nonOverlap.push(cur);
      }
    }

    // ASR pass 2: merge choppy consecutive fragments into natural phrases.
    const merged = [];
    for (let i = 0; i < nonOverlap.length; i++) {
      const cur = nonOverlap[i];
      if (merged.length > 0) {
        const prev = merged[merged.length - 1];
        const gapMs = cur.startMs - prev.endMs;
        const combinedDurMs = cur.endMs - prev.startMs;
        const prevEndsSentence = /[.?!。？！…]$/.test(prev.text);
        const isCjk = CJK_CHAR_RE.test(prev.text + cur.text);
        const joiner =
          CJK_END_JOIN_RE.test(prev.text) && CJK_START_JOIN_RE.test(cur.text) ? "" : " ";
        const candidate = prev.text + joiner + cur.text;
        const maxLen = isCjk ? 28 : 72;
        if (
          gapMs <= 350 &&
          combinedDurMs <= 4500 &&
          !prevEndsSentence &&
          candidate.length <= maxLen
        ) {
          prev.text = candidate;
          prev.endMs = cur.endMs;
          continue;
        }
      }
      merged.push({ startMs: cur.startMs, endMs: cur.endMs, text: cur.text });
    }

    return merged.map(function (c) {
      return {
        start: c.startMs / 1000,
        end: c.endMs / 1000,
        text: c.text,
      };
    });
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

  function isSupportedSite(hostname) {
    const host = String(hostname || "").toLowerCase();
    return /(^|\.)netflix\.com$/i.test(host) || /(^|\.)youtube\.com$/i.test(host);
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
    if (Math.max(width, height) < 260 || Math.min(width, height) < 160) return false;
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

  function computeResponsiveSubtitleMetrics(videoHeight, videoWidth) {
    const rawH = Number(videoHeight);
    const h = Number.isFinite(rawH) && rawH > 0 ? rawH : 720;
    const rawW = Number(videoWidth);
    const isPortrait = Number.isFinite(rawW) && rawW > 0 && rawW < h * 0.85;
    const effH = isPortrait ? Math.min(h, Math.round(rawW * 1.15)) : h;
    const zhFontSize = clampNum(18, 36, Math.round(effH * 0.031));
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
      centerOffsetPct: isPortrait ? 24 : 20,
      maxWidthPct: isPortrait ? 88 : 84,
      isPortrait,
    };
  }

  function extractYouTubeVideoId(pathname, search) {
    const path = String(pathname || "");
    if (path.startsWith("/watch")) {
      try {
        const params = new URLSearchParams(String(search || ""));
        const v = params.get("v");
        return v ? v.trim() : "";
      } catch (_) {
        const m = String(search || "").match(/[?&]v=([A-Za-z0-9_-]{6,})/);
        return m ? m[1] : "";
      }
    }
    const pm = path.match(/^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{6,})/i);
    return pm ? pm[1] : "";
  }

  function extractYouTubeCaptionTracks(playerResponse) {
    const renderer =
      playerResponse &&
      playerResponse.captions &&
      playerResponse.captions.playerCaptionsTracklistRenderer;
    const list = renderer && Array.isArray(renderer.captionTracks) ? renderer.captionTracks : [];
    const tracks = [];
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (!t || !t.baseUrl) continue;
      const kind = String(t.kind || "").toLowerCase();
      const nameObj = t.name;
      const name =
        typeof nameObj === "string"
          ? nameObj
          : (nameObj && nameObj.simpleText) ||
            (nameObj &&
              Array.isArray(nameObj.runs) &&
              nameObj.runs.map(function (r) { return (r && r.text) || ""; }).join("")) ||
            "";
      tracks.push({
        languageCode: String(t.languageCode || "").toLowerCase(),
        vssId: String(t.vssId || ""),
        kind,
        isAsr: kind === "asr",
        name: String(name || ""),
        baseUrl: String(t.baseUrl),
      });
    }
    const videoId = String(
      (playerResponse && playerResponse.videoDetails && playerResponse.videoDetails.videoId) || ""
    );
    return { videoId, tracks };
  }

  function selectBestYouTubeTrack(tracks, activeTrack, settings) {
    const valid = (Array.isArray(tracks) ? tracks : []).filter(function (t) {
      return t && t.baseUrl;
    });
    if (valid.length === 0) return null;

    const targetLang = (settings && settings.targetLanguage) || "简体中文";
    const srcLangCfg = String((settings && settings.sourceLanguage) || "auto").toLowerCase();

    function scoreYt(track, preferKind) {
      let s = track.isAsr ? 10 : 30;
      if (preferKind && String(track.kind || "").toLowerCase() === String(preferKind).toLowerCase()) {
        s += 15;
      }
      return s;
    }

    // Step 1: Respect active non-target track (unless auto-translated to target Chinese).
    if (
      activeTrack &&
      activeTrack.languageCode &&
      !isTargetChineseLang(activeTrack.languageCode, targetLang) &&
      !(activeTrack.tlang && isTargetChineseLang(activeTrack.tlang, targetLang))
    ) {
      if (activeTrack.vssId) {
        const exact = valid.find(function (t) {
          return t.vssId && t.vssId === activeTrack.vssId;
        });
        if (exact) return exact;
      }
      const actPrimary = primaryLangCode(activeTrack.languageCode);
      const byLang = valid
        .filter(function (t) {
          return primaryLangCode(t.languageCode) === actPrimary;
        })
        .sort(function (a, b) {
          return scoreYt(b, activeTrack.kind) - scoreYt(a, activeTrack.kind);
        });
      if (byLang.length > 0) return byLang[0];
    }

    // Step 2: Explicit sourceLanguage preference (manual non-ASR > ASR).
    if (srcLangCfg && srcLangCfg !== "auto") {
      const want = primaryLangCode(srcLangCfg);
      const matches = valid
        .filter(function (t) {
          return primaryLangCode(t.languageCode) === want;
        })
        .sort(function (a, b) {
          return scoreYt(b, "") - scoreYt(a, "");
        });
      if (matches.length > 0) return matches[0];
    }

    // Step 3: Prefer first manual non-target track (non-ASR > ASR).
    const nonTarget = valid
      .filter(function (t) {
        return !isTargetChineseLang(t.languageCode, targetLang);
      })
      .sort(function (a, b) {
        return scoreYt(b, "") - scoreYt(a, "");
      });
    return nonTarget.length > 0 ? nonTarget[0] : null;
  }

  const NETFLIX_TEXT_PROFILE_ORDER = [
    "imsc1.1",
    "dfxp-ls-sdh",
    "simplesdh",
    "webvtt-lssdh-ios8",
  ];

  function extractNetflixWatchId(pathname) {
    const m = String(pathname || "").match(/^\/watch\/(\d+)/i);
    return m ? m[1] : "";
  }

  function extractProfileUrls(downloadable) {
    if (!downloadable || typeof downloadable !== "object") return [];
    const raw = [];
    if (Array.isArray(downloadable.urls)) {
      for (let i = 0; i < downloadable.urls.length; i++) {
        const item = downloadable.urls[i];
        const u = typeof item === "string" ? item : item && item.url;
        if (typeof u === "string") raw.push(u);
      }
    }
    if (downloadable.downloadUrls && typeof downloadable.downloadUrls === "object") {
      const vals = Object.values(downloadable.downloadUrls);
      for (let i = 0; i < vals.length; i++) {
        if (typeof vals[i] === "string") raw.push(vals[i]);
      }
    }
    const seen = new Set();
    const out = [];
    for (let i = 0; i < raw.length; i++) {
      const u = raw[i].trim();
      if (!/^https?:\/\//i.test(u) || seen.has(u)) continue;
      seen.add(u);
      out.push(u);
    }
    return out;
  }

  function extractNetflixManifestTracks(manifestObj) {
    const src =
      manifestObj && manifestObj.result && Array.isArray(manifestObj.result.timedtexttracks)
        ? manifestObj.result
        : manifestObj;
    if (!src || !Array.isArray(src.timedtexttracks)) {
      return { movieId: "", originalAudioLang: "", tracks: [] };
    }

    let originalAudioLang = "";
    if (Array.isArray(src.audio_tracks) && src.audio_tracks.length > 0) {
      const nativeAudio = src.audio_tracks.find(function (a) {
        return a && (a.isNative || a.original);
      });
      const chosenAudio = nativeAudio || src.audio_tracks[0];
      if (chosenAudio && chosenAudio.language) {
        originalAudioLang = String(chosenAudio.language).toLowerCase();
      }
    }

    const tracks = [];
    for (let i = 0; i < src.timedtexttracks.length; i++) {
      const track = src.timedtexttracks[i];
      if (!track || track.isNoneTrack || !track.ttDownloadables) continue;
      const dlMap = track.ttDownloadables;
      const availableKeys = Object.keys(dlMap);
      let pickedProfile = "";
      let pickedUrls = [];

      for (let j = 0; j < NETFLIX_TEXT_PROFILE_ORDER.length; j++) {
        const key = NETFLIX_TEXT_PROFILE_ORDER[j];
        if (!dlMap[key]) continue;
        const urls = extractProfileUrls(dlMap[key]);
        if (urls.length > 0) {
          pickedProfile = key;
          pickedUrls = urls;
          break;
        }
      }
      if (!pickedUrls.length) {
        for (let j = 0; j < availableKeys.length; j++) {
          const key = availableKeys[j];
          if (/isc|image|cmisc/i.test(key)) continue;
          const urls = extractProfileUrls(dlMap[key]);
          if (urls.length > 0) {
            pickedProfile = key;
            pickedUrls = urls;
            break;
          }
        }
      }
      if (!pickedUrls.length) continue;

      tracks.push({
        trackId: String(track.new_track_id || track.id || ""),
        language: String(track.language || "").toLowerCase(),
        languageDescription: String(track.languageDescription || ""),
        rawTrackType: String(track.rawTrackType || track.trackType || "").toUpperCase(),
        isForcedNarrative: Boolean(track.isForcedNarrative),
        profile: pickedProfile,
        urls: pickedUrls,
      });
    }

    return {
      movieId: String(src.movieId || src.viewableId || ""),
      originalAudioLang,
      tracks,
    };
  }

  function primaryLangCode(code) {
    return String(code || "").toLowerCase().split(/[-_]/)[0].trim();
  }

  function isTargetChineseLang(lang, targetLang) {
    const target = String(targetLang || "");
    return target.includes("中文") && primaryLangCode(lang) === "zh";
  }

  function scoreNetflixTrack(track, preferredType) {
    let score = 0;
    const type = String(track.rawTrackType || "").toUpperCase();
    const wantCc = String(preferredType || "").toUpperCase() === "CLOSEDCAPTIONS";
    if (wantCc) {
      if (type === "CLOSEDCAPTIONS") score += 40;
      else if (type === "SUBTITLES") score += 25;
    } else {
      if (type === "SUBTITLES") score += 40;
      else if (type === "CLOSEDCAPTIONS") score += 20;
      else score += 25;
    }
    const profileIdx = NETFLIX_TEXT_PROFILE_ORDER.indexOf(track.profile);
    if (profileIdx !== -1) {
      score += (NETFLIX_TEXT_PROFILE_ORDER.length - profileIdx) * 5;
    }
    return score;
  }

  function selectBestNetflixTrack(tracks, playerState, settings) {
    const valid = (Array.isArray(tracks) ? tracks : []).filter(function (t) {
      return t && !t.isForcedNarrative && Array.isArray(t.urls) && t.urls.length > 0;
    });
    if (valid.length === 0) return null;

    const targetLang = (settings && settings.targetLanguage) || "简体中文";
    const srcLangCfg = String((settings && settings.sourceLanguage) || "auto").toLowerCase();
    const tt = playerState && playerState.timedTextTrack;

    // Step 1: Respect active non-target, non-forced Netflix subtitle track.
    if (tt && !tt.isNoneTrack && !tt.isForcedNarrative) {
      const ttLang = String(tt.bcp47 || "").toLowerCase();
      const ttId = String(tt.trackId || "");
      const isOff = !ttLang || ttLang === "none" || ttLang === "off";
      if (!isOff && !isTargetChineseLang(ttLang, targetLang)) {
        if (ttId) {
          const exact = valid.find(function (t) {
            return t.trackId && t.trackId === ttId;
          });
          if (exact) return exact;
        }
        const ttPrimary = primaryLangCode(ttLang);
        const byLang = valid
          .filter(function (t) {
            return primaryLangCode(t.language) === ttPrimary;
          })
          .sort(function (a, b) {
            return scoreNetflixTrack(b, tt.rawTrackType) - scoreNetflixTrack(a, tt.rawTrackType);
          });
        if (byLang.length > 0) return byLang[0];
      }
    }

    // Step 2: Match explicit sourceLanguage first, else active/original audio language.
    const candidateLangs = [];
    if (srcLangCfg && srcLangCfg !== "auto") {
      candidateLangs.push(primaryLangCode(srcLangCfg));
    }
    const audioLang = primaryLangCode(
      (playerState && playerState.audioTrack && playerState.audioTrack.bcp47) ||
        (playerState && playerState.originalAudioLang) ||
        ""
    );
    if (audioLang && !candidateLangs.includes(audioLang)) {
      candidateLangs.push(audioLang);
    }

    for (let i = 0; i < candidateLangs.length; i++) {
      const lang = candidateLangs[i];
      if (!lang) continue;
      const matches = valid
        .filter(function (t) {
          return primaryLangCode(t.language) === lang;
        })
        .sort(function (a, b) {
          return scoreNetflixTrack(b, "SUBTITLES") - scoreNetflixTrack(a, "SUBTITLES");
        });
      if (matches.length > 0) return matches[0];
    }

    // Step 3: Fallback to highest-scoring non-target track.
    const nonTarget = valid
      .filter(function (t) {
        return !isTargetChineseLang(t.language, targetLang);
      })
      .sort(function (a, b) {
        return scoreNetflixTrack(b, "SUBTITLES") - scoreNetflixTrack(a, "SUBTITLES");
      });
    return nonTarget.length > 0 ? nonTarget[0] : null;
  }

  function computeOverlayBottomPx(opts) {
    const o = opts || {};
    const h = Math.max(80, Number(o.videoHeight) || 720);
    const centerPct = Math.max(8, Math.min(45, Number(o.centerPct) || 20));
    const desiredPx = h * (centerPct / 100);
    const bottomSlotHeight = Math.max(0, Number(o.bottomSlotHeight) || 0);
    const halfGap = Math.max(0, Number(o.halfGap) || 0);
    const singleLineHalfHeight = Math.max(0, Number(o.singleLineHalfHeight) || 0);
    const belowSeamPx = o.bilingual
      ? bottomSlotHeight + halfGap
      : Math.max(0, bottomSlotHeight - singleLineHalfHeight);
    const controls = Math.max(0, Number(o.controlsHeightPx) || 0);
    const minFloorPx = (controls > 0 ? controls + 14 : 10) + belowSeamPx;
    const lifted = minFloorPx > desiredPx;
    const bottomPx = Math.min(h - 40, Math.max(desiredPx, minFloorPx));
    return { bottomPx: Math.ceil(bottomPx), lifted };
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

    pickNextBatch(timeSec, translatedMap, inFlightSet, batchSize, contextSize, lookAheadSec, opts) {
      const limit = batchSize > 0 ? batchSize : 20;
      const ctxLimit = contextSize >= 0 ? contextSize : 6;
      const options = opts && typeof opts === "object" ? opts : {};
      const alignSentence = Boolean(options.alignSentence);
      const afterLimit = Number.isFinite(Number(options.afterSize))
        ? Math.max(0, Number(options.afterSize))
        : 0;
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

      const cues = this._cues;
      const wrapItem = (idx) => {
        const c = cues[idx];
        const prev = idx > 0 ? cues[idx - 1] : null;
        const next = idx + 1 < cues.length ? cues[idx + 1] : null;
        const gap =
          prev && c.start - prev.end >= 3
            ? Math.round((c.start - prev.end) * 10) / 10
            : 0;
        return {
          id: c.id,
          text: c.text,
          prevText: prev ? prev.text : "",
          nextText: next ? next.text : "",
          gap,
        };
      };

      const items = [];
      let lastIdx = firstIdx;
      for (let i = firstIdx; i < cues.length && items.length < limit; i++) {
        const c = cues[i];
        if (c.start > maxStart) break;
        if (translatedMap.has(c.id) || inFlightSet.has(c.id)) continue;
        items.push(wrapItem(i));
        lastIdx = i;
      }
      if (items.length === 0) return null;

      if (alignSentence) {
        let extra = 0;
        const SENTENCE_END_RE = /[.?!。？！…」』"'”）]$/;
        while (extra < 3 && lastIdx + 1 < cues.length) {
          const tail = cues[lastIdx];
          if (SENTENCE_END_RE.test(String(tail.text || "").trim())) break;
          const nextCue = cues[lastIdx + 1];
          if (nextCue.start > maxStart) break;
          if (translatedMap.has(nextCue.id) || inFlightSet.has(nextCue.id)) break;
          if (nextCue.start - tail.end > 2.0) break;
          items.push(wrapItem(lastIdx + 1));
          lastIdx++;
          extra++;
        }
      }

      const context = [];
      const ctxStart = Math.max(0, firstIdx - ctxLimit);
      for (let i = ctxStart; i < firstIdx; i++) {
        const c = cues[i];
        const prev = i > 0 ? cues[i - 1] : null;
        const g =
          prev && c.start - prev.end >= 3
            ? Math.round((c.start - prev.end) * 10) / 10
            : 0;
        const entry = {
          s: c.text,
          t: translatedMap.has(c.id) ? translatedMap.get(c.id) : "",
        };
        if (g >= 3) entry.g = g;
        context.push(entry);
      }

      const after = [];
      for (let i = lastIdx + 1; i < cues.length && after.length < afterLimit; i++) {
        const c = cues[i];
        const prev = i > 0 ? cues[i - 1] : null;
        const g =
          prev && c.start - prev.end >= 3
            ? Math.round((c.start - prev.end) * 10) / 10
            : 0;
        const entry = { s: c.text };
        if (g >= 3) entry.g = g;
        after.push(entry);
      }

      return { items, context, after };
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
    cleanSubtitleDashes,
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
    isSupportedSite,
    isPreviewPage,
    shouldStartTranslatingVideo,
    isForeignLanguagePlaceholder,
    computeResponsiveSubtitleMetrics,
    extractNetflixWatchId,
    extractNetflixManifestTracks,
    selectBestNetflixTrack,
    extractYouTubeVideoId,
    extractYouTubeCaptionTracks,
    selectBestYouTubeTrack,
    computeOverlayBottomPx,
    TimelineStore,
  };

  root.KumoSubParsers = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
