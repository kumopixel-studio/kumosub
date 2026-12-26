import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

import {
  clearAll as clearCacheDb,
  count as countCacheDb,
  getMany as getManyCacheDb,
  putMany as putManyCacheDb,
} from "../background/cache_db.js";
import {
  PROVIDER_PRESETS,
  STYLE_PRESETS,
  buildBatchRequestBody,
  buildBatchSystemPrompt,
  buildRealtimeSessionUpdate,
  buildRealtimeWsUrl,
  cleanTranslatedDashes,
  collapseSingleSpeakerNewlines,
  effectiveApiKey,
  estimateUsageCostUsd,
  isReasoningModel,
  parseBatchTranslationResponse,
  stripTranslatedSpeakerPrefix,
  translateBatch,
} from "../background/translator_core.js";

const require = createRequire(import.meta.url);
const {
  stripRubyAndTags,
  stripSdhSpeakerLabels,
  cleanSubtitleDashes,
  normalizeSingleSpeakerLineBreaks,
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
} = require("../content/parsers.js");

test("stripRubyAndTags strips Japanese furigana and preserves speaker lines", () => {
  const input =
    '<ruby>半沢<rp>(</rp><rt>はんざわ</rt><rp>)</rp></ruby>さん<br/>- <span tts:ruby="text">おおわだ</span>大和田です';
  assert.equal(stripRubyAndTags(input), "半沢さん\n大和田です");
});

test("parseVTT handles MM:SS.mmm, NOTE blocks, ruby tags, and multi-line speakers", () => {
  const vtt = `WEBVTT

NOTE comment block

00:01.200 --> 00:03.500 align:start
<v A>- <ruby>大丈夫<rt>だいじょうぶ</rt></ruby>？</v>
<v B>- うん、平気</v>

00:01:04.000 --> 00:01:06.250
しょうがないなあ
`;
  const cues = parseVTT(vtt);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].start, 1.2);
  assert.equal(cues[0].end, 3.5);
  assert.equal(cues[0].text, "大丈夫？\nうん、平気");
  assert.equal(cues[1].start, 64);
  assert.equal(cues[1].end, 66.25);
});

test("parseTTML handles Netflix ttp:tickRate ticks, br, and ruby text", () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" ttp:tickRate="10000000">
  <body><div>
    <p begin="15000000t" end="38000000t">まさか<br/><span tts:ruby="text">ほんとう</span>本当か？</p>
    <p begin="00:00:05.000" dur="2.5s">行こう</p>
  </div></body>
</tt>`;
  const cues = parseTTML(xml);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].start, 1.5);
  assert.equal(cues[0].end, 3.8);
  assert.equal(cues[0].text, "まさか本当か？");
  assert.equal(cues[1].start, 5);
  assert.equal(cues[1].end, 7.5);
});

test("parseYouTubeJson3, parseBilibiliJson, and parseSRT", () => {
  const yt = JSON.stringify({
    events: [
      { tStartMs: 1000, dDurationMs: 2200, segs: [{ utf8: "おはよう" }, { utf8: "ございます" }] },
      { tStartMs: 4000, segs: [{ utf8: "元気？" }] },
    ],
  });
  const ytCues = parseYouTubeJson3(yt);
  assert.equal(ytCues.length, 2);
  assert.equal(ytCues[0].start, 1);
  assert.equal(ytCues[0].end, 3.2);
  assert.equal(ytCues[0].text, "おはようございます");

  const bili = JSON.stringify({
    body: [{ from: 2.5, to: 4.0, content: "待ってよ" }],
  });
  const biliCues = parseBilibiliJson(bili);
  assert.equal(biliCues.length, 1);
  assert.equal(biliCues[0].text, "待ってよ");

  const srt = `1
00:00:01,000 --> 00:00:03,000
倍返しだ！

2
00:00:04,500 --> 00:00:06,000
- いいよ
- 本当に？
`;
  const srtCues = parseSRT(srt);
  assert.equal(srtCues.length, 2);
  assert.equal(srtCues[1].text, "いいよ\n本当に？");

  assert.equal(parseSubtitlePayload(yt, "https://www.youtube.com/api/timedtext").length, 2);
  assert.equal(parseSubtitlePayload(bili, "https://aisubtitle.hdslb.com/bfs/subtitle/1.json").length, 1);
  assert.equal(parseSubtitlePayload(srt, "drama.srt").length, 2);
});

test("TimelineStore merges HLS segments, deduplicates, overlaps speakers, and prioritizes seek", () => {
  const store = new TimelineStore();
  // Segment 1
  store.addCues([
    { start: 0.0, end: 2.0, text: "line 1" },
    { start: 1.5, end: 3.5, text: "speaker B overlaps" },
  ]);
  // Overlapping Segment 2 with duplicate cue + new future cues
  const added = store.addCues([
    { start: 1.52, end: 3.52, text: "speaker B overlaps" },
    { start: 10.0, end: 12.0, text: "line 10" },
    { start: 12.5, end: 14.5, text: "line 11" },
    { start: 15.0, end: 17.0, text: "line 12" },
  ]);
  assert.equal(added, 3);
  assert.equal(store.size, 5);

  const active = store.getActiveCues(1.7);
  assert.equal(active.length, 2);
  assert.deepEqual(
    active.map((c) => c.text),
    ["line 1", "speaker B overlaps"]
  );

  // Seek to 12.0s -> must pick starting at line 10 (within -2s window) before line 1!
  const batch = store.pickNextBatch(12.0, new Map(), new Set(), 2, 2);
  assert.ok(batch);
  assert.deepEqual(
    batch.items.map((x) => x.text),
    ["line 10", "line 11"]
  );
  assert.equal(batch.context.length, 2);
});

test("translator_core builds GPT-5.4 reasoning_effort=none vs legacy temperature=0.2", () => {
  assert.equal(isReasoningModel("gpt-5.4-mini"), true);
  assert.equal(isReasoningModel("gpt-5.4"), true);
  assert.equal(isReasoningModel("gpt-4.1-mini"), false);

  const gpt5Body = buildBatchRequestBody(
    { model: "gpt-5.4-mini", dramaContext: "剧名：重启人生" },
    [{ id: 7, text: "しょうがないなあ" }],
    [{ s: "どうしたの？", t: "怎么了？" }]
  );
  assert.equal(gpt5Body.reasoning_effort, "none");
  assert.equal(gpt5Body.temperature, undefined);
  assert.deepEqual(gpt5Body.response_format, { type: "json_object" });
  assert.equal(gpt5Body.max_completion_tokens, 3072);
  assert.ok(gpt5Body.messages[0].content.includes("算了，也没辙"));
  assert.ok(gpt5Body.messages[0].content.includes("重启人生"));

  const legacyBody = buildBatchRequestBody(
    { model: "gpt-4.1-mini" },
    [{ id: 1, text: "いいよ" }]
  );
  assert.equal(legacyBody.reasoning_effort, undefined);
  assert.equal(legacyBody.temperature, 0.2);
});

test("parseBatchTranslationResponse handles clean JSON, fenced JSON, and partial IDs", () => {
  const clean = '{"translations":[{"i":1,"t":"算了"},{"i":2,"t":"没事"},{"i":999,"t":"ignore"}]}';
  assert.deepEqual(parseBatchTranslationResponse(clean, [1, 2]), {
    1: "算了",
    2: "没事",
  });

  const fenced = '```json\n{"translations":[{"i":3,"t":"不会吧"}]}\n```';
  assert.deepEqual(parseBatchTranslationResponse(fenced, [3, 4]), {
    3: "不会吧",
  });

  // Alternate wrapper keys, nested maps, alternate text keys, and truncated JSON salvage
  assert.deepEqual(
    parseBatchTranslationResponse('{"items":[{"id":1,"zh":"快点"},{"id":2,"translation":"没事"}]}', [1, 2]),
    { 1: "快点", 2: "没事" }
  );
  assert.deepEqual(
    parseBatchTranslationResponse('{"results":[{"index":5,"text":"走吧"}]}', [5]),
    { 5: "走吧" }
  );
  assert.deepEqual(
    parseBatchTranslationResponse('{"translations":{"1":"算了","2":"没事"}}', [1, 2]),
    { 1: "算了", 2: "没事" }
  );
  assert.deepEqual(
    parseBatchTranslationResponse('{"translations":[{"i":1,"t":"算了"},{"i":2,"t":"截断了', [1, 2]),
    { 1: "算了" }
  );
});

test("translateBatch sends request with mock fetch and returns translations + usage", async () => {
  let capturedUrl = "";
  let capturedBody = null;
  const mockFetch = async (url, init) => {
    capturedUrl = url;
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          usage: { prompt_tokens: 1000, completion_tokens: 200 },
          choices: [
            {
              message: {
                content: JSON.stringify({
                  translations: [
                    { i: 10, t: "算了，也没辙" },
                    { i: 11, t: "- 没事吧？\n- 嗯，挺好的" },
                  ],
                }),
              },
            },
          ],
        };
      },
    };
  };

  const out = await translateBatch(
    { apiKey: "sk-test", model: "gpt-5.4-mini", baseUrl: "https://api.openai.com/v1/" },
    [
      { id: 10, text: "しょうがないなあ" },
      { id: 11, text: "- 大丈夫？\n- うん、大丈夫" },
    ],
    [],
    mockFetch
  );
  assert.equal(capturedUrl, "https://api.openai.com/v1/chat/completions");
  assert.equal(capturedBody.reasoning_effort, "none");
  assert.deepEqual(out.translations, {
    10: "算了，也没辙",
    11: "没事吧？\n嗯，挺好的",
  });
  assert.equal(out.usage.promptTokens, 1000);
  assert.equal(out.usage.completionTokens, 200);
  assert.ok(out.usage.costUsd > 0);
});

test("PROVIDER_PRESETS, estimateUsageCostUsd, and Ollama zero-key support", async () => {
  assert.deepEqual(Object.keys(PROVIDER_PRESETS), [
    "openai",
    "deepseek",
    "bailian",
    "gemini",
    "ollama",
    "custom",
  ]);
  assert.equal(effectiveApiKey({ provider: "ollama", apiKey: "" }), "ollama");
  assert.equal(effectiveApiKey({ provider: "openai", apiKey: "" }), "");

  assert.equal(estimateUsageCostUsd("qwen2.5:14b", 50000, 10000), 0);
  assert.equal(estimateUsageCostUsd("unknown-model", 50000, 10000), 0);
  const gptCost = estimateUsageCostUsd("gpt-5.4-mini", 1_000_000, 1_000_000);
  assert.ok(Math.abs(gptCost - 5.25) < 1e-6);
  const datedCost = estimateUsageCostUsd("gpt-5.4-mini-2026-01-01", 1_000_000, 0);
  assert.ok(Math.abs(datedCost - 0.75) < 1e-6);

  let authHeader = "";
  const mockFetch = async (_url, init) => {
    authHeader = init.headers.Authorization;
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          usage: { prompt_tokens: 120, completion_tokens: 30 },
          choices: [{ message: { content: '{"translations":[{"i":1,"t":"算了"}]}' } }],
        };
      },
    };
  };
  const res = await translateBatch(
    { provider: "ollama", apiKey: "", baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5:14b" },
    [{ id: 1, text: "しょうがない" }],
    [],
    mockFetch
  );
  assert.equal(authHeader, "Bearer ollama");
  assert.equal(res.translations[1], "算了");
  assert.equal(res.usage.costUsd, 0);
});

test("translateBatch retries once without response_format on HTTP 400 error", async () => {
  const bodies = [];
  let callCount = 0;
  const mockFetch = async (_url, init) => {
    callCount++;
    bodies.push(JSON.parse(init.body));
    if (callCount === 1) {
      return {
        ok: false,
        status: 400,
        async text() {
          return "Unsupported parameter: response_format json_object";
        },
      };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          usage: { prompt_tokens: 80, completion_tokens: 20 },
          choices: [{ message: { content: '{"translations":[{"i":5,"t":"不会吧"}]}' } }],
        };
      },
    };
  };

  const res = await translateBatch(
    { provider: "custom", apiKey: "test-key", baseUrl: "http://localhost:8000/v1", model: "local-llm" },
    [{ id: 5, text: "まさか" }],
    [],
    mockFetch
  );
  assert.equal(callCount, 2);
  assert.deepEqual(bodies[0].response_format, { type: "json_object" });
  assert.equal(bodies[1].response_format, undefined);
  assert.equal(res.translations[5], "不会吧");
});

test("cache_db stores, retrieves, counts, and clears entries via fallback", async () => {
  await clearCacheDb();
  assert.equal(await countCacheDb(), 0);
  await putManyCacheDb([
    { key: "k1", value: "算了", ts: 100 },
    { key: "k2", value: "不会吧", ts: 200 },
  ]);
  assert.equal(await countCacheDb(), 2);
  const hits = await getManyCacheDb(["k1", "k3"]);
  assert.equal(hits.get("k1"), "算了");
  assert.equal(hits.has("k3"), false);
  await clearCacheDb();
  assert.equal(await countCacheDb(), 0);
});

test("formatSrtTimestamp and exportTimelineToSrt export bilingual and zh-only SRT", () => {
  assert.equal(formatSrtTimestamp(0), "00:00:00,000");
  assert.equal(formatSrtTimestamp(3725.432), "01:02:05,432");
  const cues = [
    { id: 1, start: 1.0, end: 3.25, text: "しょうがないなあ" },
    { id: 2, start: 4.0, end: 6.5, text: "- 大丈夫？\n- うん" },
  ];
  const map = new Map([
    [1, "算了，也没辙"],
    [2, "- 没事吧？\n- 嗯"],
  ]);
  const bi = exportTimelineToSrt(cues, map, true);
  assert.ok(bi.includes("1\n00:00:01,000 --> 00:00:03,250\nしょうがないなあ\n算了，也没辙"));
  assert.ok(bi.includes("2\n00:00:04,000 --> 00:00:06,500\n- 大丈夫？\n- うん\n- 没事吧？\n- 嗯"));

  const zhOnly = exportTimelineToSrt(cues, map, false);
  assert.ok(!zhOnly.includes("しょうがないなあ"));
  assert.ok(zhOnly.includes("算了，也没辙"));
  assert.ok(zhOnly.includes("- 没事吧？\n- 嗯"));
});

test("isSupportedSite restricts extension to Netflix and YouTube only", () => {
  assert.equal(isSupportedSite("netflix.com"), true);
  assert.equal(isSupportedSite("www.netflix.com"), true);
  assert.equal(isSupportedSite("youtube.com"), true);
  assert.equal(isSupportedSite("www.youtube.com"), true);
  assert.equal(isSupportedSite("m.youtube.com"), true);
  assert.equal(isSupportedSite("bilibili.com"), false);
  assert.equal(isSupportedSite("example.com"), false);
  assert.equal(isSupportedSite("notnetflix.com"), false);
  assert.equal(isSupportedSite("youtube.com.evil.com"), false);
  assert.equal(isSupportedSite(""), false);
});

test("isPreviewPage, shouldStartTranslatingVideo, and isForeignLanguagePlaceholder", () => {
  assert.equal(isPreviewPage("www.netflix.com", "/browse"), true);
  assert.equal(isPreviewPage("www.netflix.com", "/title/81234567"), true);
  assert.equal(isPreviewPage("www.netflix.com", "/watch/81234567"), false);
  assert.equal(isPreviewPage("www.youtube.com", "/"), true);
  assert.equal(isPreviewPage("www.youtube.com", "/watch"), false);
  assert.equal(isPreviewPage("www.youtube.com", "/shorts/abc"), false);
  assert.equal(isPreviewPage("example.com", "/drama/ep1"), false);

  assert.equal(
    shouldStartTranslatingVideo({ width: 200, height: 120, paused: false, readyState: 4, currentTime: 5 }, "network"),
    false
  );
  assert.equal(
    shouldStartTranslatingVideo({ width: 280, height: 500, paused: false, readyState: 4, currentTime: 1 }, "network"),
    true
  );
  assert.equal(
    shouldStartTranslatingVideo({ width: 1280, height: 720, paused: true, readyState: 2, currentTime: 0 }, "network"),
    false
  );
  assert.equal(
    shouldStartTranslatingVideo({ width: 1280, height: 720, paused: false, readyState: 2, currentTime: 0 }, "network"),
    true
  );
  assert.equal(
    shouldStartTranslatingVideo({ width: 1280, height: 720, paused: true, readyState: 2, currentTime: 1.2 }, "network"),
    true
  );
  assert.equal(shouldStartTranslatingVideo(null, "import"), true);

  assert.equal(isForeignLanguagePlaceholder("[speaking Japanese]"), true);
  assert.equal(isForeignLanguagePlaceholder("[speaking in Korean]"), true);
  assert.equal(isForeignLanguagePlaceholder("[continues in Spanish]"), true);
  assert.equal(isForeignLanguagePlaceholder("[talking in Japanese]"), true);
  assert.equal(isForeignLanguagePlaceholder("[chatting in Mandarin]"), true);
  assert.equal(isForeignLanguagePlaceholder("[dialogue in French]"), true);
  assert.equal(isForeignLanguagePlaceholder("(in Spanish)"), true);
  assert.equal(isForeignLanguagePlaceholder("（日语对白）"), true);
  assert.equal(isForeignLanguagePlaceholder("（外语对白）"), true);
  assert.equal(isForeignLanguagePlaceholder("（用日语说）"), true);
  assert.equal(isForeignLanguagePlaceholder("（日语）"), true);
  assert.equal(isForeignLanguagePlaceholder("[外语]"), true);
  assert.equal(isForeignLanguagePlaceholder("（说日语）"), true);
  assert.equal(isForeignLanguagePlaceholder("Hey, wait up!"), false);
  assert.equal(isForeignLanguagePlaceholder("大丈夫？"), false);
});

test("computeResponsiveSubtitleMetrics scales smoothly and clamps cleanly", () => {
  const m360 = computeResponsiveSubtitleMetrics(360);
  const m720 = computeResponsiveSubtitleMetrics(720);
  const m1080 = computeResponsiveSubtitleMetrics(1080);
  const m1440 = computeResponsiveSubtitleMetrics(1440);
  assert.equal(m360.zhFontSize, 18);
  assert.equal(m720.zhFontSize, 22);
  assert.equal(m1080.zhFontSize, 33);
  assert.equal(m1440.zhFontSize, 36);
  assert.ok(m720.srcFontSize >= 12 && m720.srcFontSize < m720.zhFontSize);
  assert.equal(m720.centerOffsetPct, 20);
  assert.equal(m720.maxWidthPct, 84);
  assert.equal(m720.isPortrait, false);

  const mShorts = computeResponsiveSubtitleMetrics(720, 405);
  assert.equal(mShorts.isPortrait, true);
  assert.equal(mShorts.zhFontSize, 18);
  assert.equal(mShorts.maxWidthPct, 88);
  assert.equal(mShorts.centerOffsetPct, 24);
});

test("TimelineStore.pickNextBatch honors 3-minute lookAheadSec and seek", () => {
  const store = new TimelineStore();
  store.addCues([
    { start: 10, end: 12, text: "near 1" },
    { start: 120, end: 122, text: "near 2" },
    { start: 600, end: 602, text: "far future" },
  ]);

  const batch1 = store.pickNextBatch(0, new Map(), new Set(), 20, 2, 180);
  assert.ok(batch1);
  assert.deepEqual(
    batch1.items.map((x) => x.text),
    ["near 1", "near 2"]
  );

  // Mark near cues translated -> nothing left inside 3 min window
  const translated = new Map([
    [batch1.items[0].id, "近1"],
    [batch1.items[1].id, "近2"],
  ]);
  assert.equal(store.pickNextBatch(0, translated, new Set(), 20, 2, 180), null);

  // Seek to 590s -> far future cue is immediately inside the 180s window
  const batch2 = store.pickNextBatch(590, translated, new Set(), 20, 2, 180);
  assert.ok(batch2);
  assert.deepEqual(
    batch2.items.map((x) => x.text),
    ["far future"]
  );
});

test("STYLE_PRESETS and Realtime helpers produce valid GA session config", () => {
  assert.deepEqual(Object.keys(STYLE_PRESETS), ["cinema", "classic", "glass", "box"]);
  assert.equal(STYLE_PRESETS.cinema.bgOpacity, 0);
  assert.equal(STYLE_PRESETS.cinema.fontWeight, 600);
  assert.ok(STYLE_PRESETS.cinema.strokeWidth <= 1.2);
  assert.ok(STYLE_PRESETS.classic.strokeWidth <= 1.2);
  assert.equal(STYLE_PRESETS.glass.strokeWidth, 0);
  assert.equal(STYLE_PRESETS.box.strokeWidth, 0);
  assert.equal(STYLE_PRESETS.classic.zhColor, "#FDE68A");

  assert.equal(
    buildRealtimeWsUrl("https://api.openai.com/v1/", "gpt-realtime-2.1-mini"),
    "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini"
  );

  const autoCfg = buildRealtimeSessionUpdate({
    sourceLanguage: "auto",
    targetLanguage: "简体中文",
    realtimeModel: "gpt-realtime-2.1-mini",
    dramaContext: "剧名：重启人生",
  });
  assert.equal(autoCfg.type, "session.update");
  assert.equal(autoCfg.session.type, "realtime");
  assert.deepEqual(autoCfg.session.output_modalities, ["text"]);
  assert.equal(autoCfg.session.audio.input.transcription.language, undefined);
  assert.deepEqual(autoCfg.session.reasoning, { effort: "minimal" });
  assert.ok(autoCfg.session.instructions.includes("重启人生"));

  const jaCfg = buildRealtimeSessionUpdate({
    sourceLanguage: "ja",
    realtimeModel: "gpt-realtime-2.1-mini",
  });
  assert.equal(jaCfg.session.audio.input.transcription.language, "ja");
});

test("parseTTML merges same-timestamp lines and drops shadow duplicates", () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" ttp:tickRate="10000000">
  <body><div>
    <p begin="10000000t" end="30000000t">大丈夫？</p>
    <p begin="10200000t" end="30200000t">大丈夫？</p>
    <p begin="40000000t" end="60000000t">- 行くよ</p>
    <p begin="40100000t" end="60100000t">- 待ってよ</p>
  </div></body>
</tt>`;
  const cues = parseTTML(xml);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].text, "大丈夫？");
  assert.equal(cues[1].text, "行くよ\n待ってよ");
});

test("TimelineStore fuzzy-deduplicates and caps getActiveCues(t, 2)", () => {
  const store = new TimelineStore();
  const added = store.addCues([
    { start: 1.0, end: 5.0, text: "line A" },
    { start: 1.4, end: 5.4, text: "  LINE   A  " }, // fuzzy duplicate within overlap / 0.8s
    { start: 2.0, end: 6.0, text: "line B" },
    { start: 3.0, end: 7.0, text: "line C" },
  ]);
  assert.equal(added, 3);
  assert.equal(store.size, 3);

  // Unbounded keeps all 3 distinct overlapping cues
  assert.equal(store.getActiveCues(3.5).length, 3);
  // Capped at 2 keeps the 2 most recently started cues in chronological order
  const capped = store.getActiveCues(3.5, 2);
  assert.deepEqual(
    capped.map((c) => c.text),
    ["line B", "line C"]
  );
});

test("stripSdhSpeakerLabels removes SDH speaker prefixes while preserving placeholders and times", () => {
  assert.equal(stripSdhSpeakerLabels("JOHN: Wait a second!"), "Wait a second!");
  assert.equal(
    stripSdhSpeakerLabels("- DR. SMITH: Go!\n- SARAH: Coming!"),
    "Go!\nComing!"
  );
  assert.equal(stripSdhSpeakerLabels("（麻美）ちょっと待ってよ"), "ちょっと待ってよ");
  assert.equal(stripSdhSpeakerLabels("麻美：ちょっと待ってよ"), "ちょっと待ってよ");
  assert.equal(stripSdhSpeakerLabels("[John] Hey there"), "Hey there");
  assert.equal(stripSdhSpeakerLabels("- [John] Wait!"), "Wait!");
  assert.equal(stripSdhSpeakerLabels("[speaking Japanese]"), "[speaking Japanese]");
  assert.equal(stripSdhSpeakerLabels("Wait: what?"), "Wait: what?");
  assert.equal(stripSdhSpeakerLabels("12:30"), "12:30");
  // End-to-end via stripRubyAndTags
  assert.equal(stripRubyAndTags("<v John>JOHN: (sigh) Let's go</v>"), "Let's go");
});

test("stripTranslatedSpeakerPrefix and parseBatchTranslationResponse drop stray speaker names and placeholders", () => {
  assert.equal(stripTranslatedSpeakerPrefix("麻美：算了，也没辙"), "算了，也没辙");
  assert.equal(
    stripTranslatedSpeakerPrefix("- 麻美：没事吧？\n- 夏希：没事"),
    "没事吧？\n没事"
  );
  assert.equal(stripTranslatedSpeakerPrefix("（旁白）三年后"), "三年后");
  assert.equal(stripTranslatedSpeakerPrefix("【男声】谁啊？"), "谁啊？");
  assert.equal(stripTranslatedSpeakerPrefix("（日语对白）"), "");
  assert.equal(stripTranslatedSpeakerPrefix("（西班牙语对白）"), "");
  assert.equal(stripTranslatedSpeakerPrefix("（外语对白）"), "");
  assert.equal(stripTranslatedSpeakerPrefix("[speaking Japanese]"), "");
  assert.equal(stripTranslatedSpeakerPrefix("12:30见"), "12:30见");
  assert.equal(stripTranslatedSpeakerPrefix("比如：明天见"), "比如：明天见");
  assert.equal(stripTranslatedSpeakerPrefix("问题是：我们没钱"), "问题是：我们没钱");

  const raw = JSON.stringify({
    translations: [
      { i: 1, t: "麻美：算了，也没辙" },
      { i: 2, t: "（男声）谁啊？" },
      { i: 3, t: "（日语对白）" },
    ],
  });
  assert.deepEqual(parseBatchTranslationResponse(raw, [1, 2, 3]), {
    1: "算了，也没辙",
    2: "谁啊？",
    3: "",
  });
  const prompt = buildBatchSystemPrompt({});
  assert.ok(prompt.includes("严禁在译文开头输出说话人姓名"));
  assert.ok(prompt.includes("严禁输出「（日语对白）」「（外语对白）」"));
  assert.ok(prompt.includes("忠实完整"));
  assert.ok(prompt.includes("单人台词"));
});

test("single-speaker line breaks unwrap while multi-speaker dashes stay split", () => {
  assert.equal(
    stripRubyAndTags('no more of this<br/>"ready, fire, aim" business.'),
    'no more of this "ready, fire, aim" business.'
  );
  assert.equal(
    normalizeSingleSpeakerLineBreaks("まさか、本当に来るとは\n思わなかったよ"),
    "まさか、本当に来るとは思わなかったよ"
  );
  assert.equal(
    normalizeSingleSpeakerLineBreaks("- 行こう\n- 待ってよ"),
    "行こう\n待ってよ"
  );
  assert.equal(
    normalizeSingleSpeakerLineBreaks("First speaker\n- Second speaker"),
    "First speaker\nSecond speaker"
  );

  const xml = `<?xml version="1.0" encoding="utf-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" ttp:tickRate="10000000">
  <body><div>
    <p begin="10000000t" end="30000000t">no more of this</p>
    <p begin="10100000t" end="30100000t">"ready, fire, aim" business.</p>
  </div></body>
</tt>`;
  const cues = parseTTML(xml);
  assert.equal(cues.length, 1);
  assert.equal(cues[0].text, 'no more of this "ready, fire, aim" business.');
});

test("collapseSingleSpeakerNewlines and tightened colon guard preserve normal clauses", () => {
  assert.equal(
    collapseSingleSpeakerNewlines("别再干那种\n先开火后瞄准的事了"),
    "别再干那种先开火后瞄准的事了"
  );
  assert.equal(
    stripTranslatedSpeakerPrefix("别再干那种\n先开火后瞄准的事了"),
    "别再干那种先开火后瞄准的事了"
  );
  assert.equal(stripTranslatedSpeakerPrefix("原因很简单：他撒谎了"), "原因很简单：他撒谎了");
  assert.equal(stripTranslatedSpeakerPrefix("只有一个办法：跑"), "只有一个办法：跑");
  assert.equal(stripTranslatedSpeakerPrefix("我跟你说：别去"), "我跟你说：别去");
  assert.equal(stripTranslatedSpeakerPrefix("麻美：算了"), "算了");
  assert.equal(stripTranslatedSpeakerPrefix("托尼·斯塔克：开始吧"), "开始吧");
  assert.equal(stripTranslatedSpeakerPrefix("JOHN: Wait up"), "Wait up");
  assert.equal(stripSdhSpeakerLabels("原因很简单：他撒谎了"), "原因很简单：他撒谎了");
  assert.equal(stripSdhSpeakerLabels("托尼·斯塔克：开始吧"), "开始吧");
});

test("parseTTML strips Netflix IMSC 1.1 styling-referenced and inherited ruby text spans", () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:tts="http://www.w3.org/ns/ttml#styling" ttp:tickRate="10000000">
  <head>
    <styling>
      <style xml:id="s_rc" tts:ruby="container"/>
      <style xml:id="s_rb" tts:ruby="base"/>
      <style xml:id="s_rt" tts:ruby="text"/>
      <style xml:id="s_rt_sub" style="s_rt"/>
    </styling>
  </head>
  <body><div>
    <p begin="10000000t" end="40000000t"><span style="s_rc"><span style="s_rb">江陵</span><span style="s_rt">カンヌン</span></span>に着いた</p>
    <p begin="50000000t" end="80000000t"><span style="s_rc"><span style="s_rb">東京</span><span style="s_rt_sub"><span>とうきょう</span></span></span>へ行く</p>
  </div></body>
</tt>`;
  const cues = parseTTML(xml);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].text, "江陵に着いた");
  assert.equal(cues[1].text, "東京へ行く");
});

test("extractNetflixWatchId, extractNetflixManifestTracks, and selectBestNetflixTrack", () => {
  assert.equal(extractNetflixWatchId("/watch/81234567"), "81234567");
  assert.equal(extractNetflixWatchId("/watch/81234567?trackId=123"), "81234567");
  assert.equal(extractNetflixWatchId("/browse"), "");

  const manifest = {
    result: {
      movieId: 81234567,
      audio_tracks: [{ language: "ja", isNative: true }],
      timedtexttracks: [
        {
          new_track_id: "T_NONE",
          isNoneTrack: true,
          language: "off",
        },
        {
          new_track_id: "T_JA_FORCED",
          language: "ja",
          rawTrackType: "SUBTITLES",
          isForcedNarrative: true,
          ttDownloadables: {
            "imsc1.1": { urls: [{ url: "https://cdn.nflxvideo.net/ja_forced.xml" }] },
          },
        },
        {
          new_track_id: "T_JA_CC",
          language: "ja",
          rawTrackType: "CLOSEDCAPTIONS",
          isForcedNarrative: false,
          ttDownloadables: {
            "dfxp-ls-sdh": { downloadUrls: { a: "https://cdn.nflxvideo.net/ja_cc.xml" } },
          },
        },
        {
          new_track_id: "T_JA_SUB",
          language: "ja",
          rawTrackType: "SUBTITLES",
          isForcedNarrative: false,
          ttDownloadables: {
            "imsc1.1": { urls: [{ url: "https://cdn.nflxvideo.net/ja_sub.xml" }] },
            "webvtt-lssdh-ios8": { urls: [{ url: "https://cdn.nflxvideo.net/ja_sub.vtt" }] },
          },
        },
        {
          new_track_id: "T_EN_SUB",
          language: "en",
          rawTrackType: "SUBTITLES",
          isForcedNarrative: false,
          ttDownloadables: {
            "dfxp-ls-sdh": { downloadUrls: { a: "https://cdn.nflxvideo.net/en_sub.xml" } },
          },
        },
        {
          new_track_id: "T_ZH_SUB",
          language: "zh-Hans",
          rawTrackType: "SUBTITLES",
          isForcedNarrative: false,
          ttDownloadables: {
            "imsc1.1": { urls: [{ url: "https://cdn.nflxvideo.net/zh_sub.xml" }] },
          },
        },
      ],
    },
  };

  const extracted = extractNetflixManifestTracks(manifest);
  assert.equal(extracted.movieId, "81234567");
  assert.equal(extracted.originalAudioLang, "ja");
  assert.equal(extracted.tracks.length, 5);
  assert.equal(
    extracted.tracks.find((t) => t.trackId === "T_JA_SUB").profile,
    "imsc1.1"
  );

  // Active Chinese track -> skip target language, fall back to original audio non-SDH SUBTITLES!
  const pickFromZh = selectBestNetflixTrack(
    extracted.tracks,
    {
      originalAudioLang: "ja",
      audioTrack: { bcp47: "ja" },
      timedTextTrack: { bcp47: "zh-Hans", trackId: "T_ZH_SUB", rawTrackType: "SUBTITLES" },
    },
    { sourceLanguage: "auto", targetLanguage: "简体中文" }
  );
  assert.equal(pickFromZh.trackId, "T_JA_SUB");

  // Subtitles OFF -> still picks original audio non-SDH SUBTITLES!
  const pickFromOff = selectBestNetflixTrack(
    extracted.tracks,
    {
      originalAudioLang: "ja",
      audioTrack: { bcp47: "ja" },
      timedTextTrack: { bcp47: "off", isNoneTrack: true },
    },
    { sourceLanguage: "auto", targetLanguage: "简体中文" }
  );
  assert.equal(pickFromOff.trackId, "T_JA_SUB");

  // Explicit non-target English track selected by user -> honors user's choice!
  const pickUserEn = selectBestNetflixTrack(
    extracted.tracks,
    {
      originalAudioLang: "ja",
      audioTrack: { bcp47: "ja" },
      timedTextTrack: { bcp47: "en", trackId: "T_EN_SUB", rawTrackType: "SUBTITLES" },
    },
    { sourceLanguage: "auto", targetLanguage: "简体中文" }
  );
  assert.equal(pickUserEn.trackId, "T_EN_SUB");

  // Forced-narrative active -> ignore forced, pick full original audio track!
  const pickFromForced = selectBestNetflixTrack(
    extracted.tracks,
    {
      originalAudioLang: "ja",
      audioTrack: { bcp47: "ja" },
      timedTextTrack: { bcp47: "ja", trackId: "T_JA_FORCED", isForcedNarrative: true },
    },
    { sourceLanguage: "auto", targetLanguage: "简体中文" }
  );
  assert.equal(pickFromForced.trackId, "T_JA_SUB");
});

test("computeOverlayBottomPx lifts smoothly above active Netflix controls bar", () => {
  // Hidden controls at 720p, 20% seam (144px), 1-line bottom (30px + 3px) -> stays at 20%.
  const hidden = computeOverlayBottomPx({
    videoHeight: 720,
    centerPct: 20,
    bottomSlotHeight: 30,
    halfGap: 3,
    singleLineHalfHeight: 14,
    bilingual: true,
    controlsHeightPx: 0,
  });
  assert.equal(hidden.lifted, false);
  assert.equal(hidden.bottomPx, 144);

  // Visible Netflix controls bar (130px) + 2-line bottom (60px + 3px) -> lifts above controls!
  const visible = computeOverlayBottomPx({
    videoHeight: 720,
    centerPct: 20,
    bottomSlotHeight: 60,
    halfGap: 3,
    singleLineHalfHeight: 14,
    bilingual: true,
    controlsHeightPx: 130,
  });
  assert.equal(visible.lifted, true);
  assert.equal(visible.bottomPx, 207); // 130 + 14 + 60 + 3
});

test("parseYouTubeJson3 handles ASR wWinId/aAppend, clamps overlaps, and merges choppy fragments", () => {
  const asrPayload = JSON.stringify({
    events: [
      {
        tStartMs: 1000,
        dDurationMs: 4000,
        wWinId: 1,
        segs: [
          { utf8: "so", tOffsetMs: 0 },
          { utf8: " basically", tOffsetMs: 180 },
        ],
      },
      {
        tStartMs: 1500,
        dDurationMs: 3500,
        wWinId: 1,
        aAppend: 1,
        segs: [{ utf8: "\nwe need" }],
      },
      {
        tStartMs: 2200,
        dDurationMs: 3800,
        wWinId: 1,
        segs: [
          { utf8: "to fix this.", tOffsetMs: 0 },
        ],
      },
      {
        tStartMs: 2600,
        dDurationMs: 1500,
        wWinId: 1,
        segs: [
          { utf8: "Next line", tOffsetMs: 0 },
        ],
      },
      {
        tStartMs: 4200,
        dDurationMs: 1200,
        wWinId: 1,
        segs: [
          { utf8: "continues", tOffsetMs: 0 },
        ],
      },
    ],
  });

  const cues = parseYouTubeJson3(asrPayload);
  // 1.0..2.2 "so basically we need" merged with "to fix this." (0ms gap after clamp, <=4.5s) ->
  // 1.0..2.6 "so basically we need to fix this.", then 2.6..5.4 "Next line continues"!
  assert.equal(cues.length, 2);
  assert.equal(cues[0].start, 1.0);
  assert.equal(cues[0].end, 2.6);
  assert.equal(cues[0].text, "so basically we need to fix this.");
  assert.equal(cues[1].start, 2.6);
  assert.equal(cues[1].end, 5.4);
  assert.equal(cues[1].text, "Next line continues");
});

test("extractYouTubeVideoId, extractYouTubeCaptionTracks, and selectBestYouTubeTrack", () => {
  assert.equal(extractYouTubeVideoId("/watch", "?v=dQw4w9WgXcQ&t=42s"), "dQw4w9WgXcQ");
  assert.equal(extractYouTubeVideoId("/shorts/abcDEF12345", ""), "abcDEF12345");
  assert.equal(extractYouTubeVideoId("/live/xyz_987654", ""), "xyz_987654");
  assert.equal(extractYouTubeVideoId("/embed/1234567890", ""), "1234567890");
  assert.equal(extractYouTubeVideoId("/", ""), "");

  const pr = {
    videoDetails: { videoId: "dQw4w9WgXcQ" },
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          {
            languageCode: "en",
            vssId: "a.en",
            kind: "asr",
            name: { simpleText: "English (auto-generated)" },
            baseUrl: "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&kind=asr",
          },
          {
            languageCode: "en",
            vssId: ".en",
            name: { runs: [{ text: "English" }] },
            baseUrl: "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en",
          },
          {
            languageCode: "zh-Hans",
            vssId: ".zh-Hans",
            name: { simpleText: "Chinese (Simplified)" },
            baseUrl: "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=zh-Hans",
          },
        ],
      },
    },
  };

  const extracted = extractYouTubeCaptionTracks(pr);
  assert.equal(extracted.videoId, "dQw4w9WgXcQ");
  assert.equal(extracted.tracks.length, 3);
  assert.equal(extracted.tracks[0].isAsr, true);
  assert.equal(extracted.tracks[1].isAsr, false);
  assert.equal(extracted.tracks[1].name, "English");

  // Active Chinese track -> skip target language, prefer manual English over ASR!
  const pickFromZh = selectBestYouTubeTrack(
    extracted.tracks,
    { languageCode: "zh-Hans", vssId: ".zh-Hans" },
    { sourceLanguage: "auto", targetLanguage: "简体中文" }
  );
  assert.equal(pickFromZh.vssId, ".en");

  // Explicit active ASR track chosen by user -> respect exact vssId!
  const pickUserAsr = selectBestYouTubeTrack(
    extracted.tracks,
    { languageCode: "en", vssId: "a.en", kind: "asr" },
    { sourceLanguage: "auto", targetLanguage: "简体中文" }
  );
  assert.equal(pickUserAsr.vssId, "a.en");

  // Active track auto-translated to Chinese (tlang=zh-Hans) -> skip tlang, pick manual English!
  const pickFromTlang = selectBestYouTubeTrack(
    extracted.tracks,
    { languageCode: "en", vssId: ".en", tlang: "zh-Hans" },
    { sourceLanguage: "auto", targetLanguage: "简体中文" }
  );
  assert.equal(pickFromTlang.vssId, ".en");
});

test("cleanSubtitleDashes and cleanTranslatedDashes strip intrusive dashes while preserving hyphens/negatives", () => {
  // Leading dashes (em, horizontal bar U+2015, box U+2500, double, single+space)
  assert.equal(cleanSubtitleDashes("——可是，真的可以吗？"), "可是，真的可以吗？");
  assert.equal(cleanSubtitleDashes("――いや"), "いや");
  assert.equal(cleanSubtitleDashes("──等等"), "等等");
  assert.equal(cleanSubtitleDashes("—— - 等等"), "等等");
  assert.equal(cleanTranslatedDashes("- 算了"), "算了");

  // Trailing dashes
  assert.equal(cleanTranslatedDashes("我本来只是想——"), "我本来只是想");
  assert.equal(cleanSubtitleDashes("Wait--"), "Wait");
  assert.equal(cleanSubtitleDashes("いや、それは――"), "いや、それは");

  // Mid-sentence dashes -> comma (CJK), empty (next to punct), space (Latin)
  assert.equal(cleanTranslatedDashes("他——好吧，他疯了"), "他，好吧，他疯了");
  assert.equal(cleanTranslatedDashes("什么？——没有"), "什么？没有");
  assert.equal(cleanSubtitleDashes("Wait—what?"), "Wait what?");

  // Single-speaker continuation starting line 1 with "--" / "—" unwraps to 1 line
  assert.equal(
    stripRubyAndTags("--I didn't mean<br/>to hurt you"),
    "I didn't mean to hurt you"
  );

  // Preserve negative numbers & hyphenated terms
  assert.equal(cleanSubtitleDashes("-5℃"), "-5℃");
  assert.equal(cleanTranslatedDashes("零下-5度"), "零下-5度");
  assert.equal(cleanSubtitleDashes("Wi-Fi F-22 well-known"), "Wi-Fi F-22 well-known");

  // Multi-speaker translation stays 2 lines without dashes when sourceItems marks multiline
  const parsed = parseBatchTranslationResponse(
    JSON.stringify({ translations: [{ i: 7, t: "没事吧？\n嗯，挺好的" }] }),
    [7],
    [{ id: 7, text: "大丈夫？\nうん、大丈夫" }]
  );
  assert.equal(parsed["7"], "没事吧？\n嗯，挺好的");
});

test("pickNextBatch aligns sentences, attaches neighbor/gap metadata, and includes after context", () => {
  const store = new TimelineStore();
  store.addCues([
    { start: 0.0, end: 1.5, text: "Prior line." },
    { start: 5.0, end: 6.5, text: "When I told him" }, // gap = 3.5s from prior
    { start: 6.6, end: 8.0, text: "he refused to listen." },
    { start: 8.5, end: 10.0, text: "What a mess." },
    { start: 10.2, end: 11.5, text: "Let's fix it." },
  ]);

  const translated = new Map([[1, "上一句"]]);
  const batch = store.pickNextBatch(4.5, translated, new Set(), 1, 5, 180, {
    alignSentence: true,
    afterSize: 2,
  });
  assert.ok(batch);
  // Extended from batchSize=1 to finish "When I told him" + "he refused to listen."
  assert.deepEqual(
    batch.items.map((x) => x.text),
    ["When I told him", "he refused to listen."]
  );
  assert.equal(batch.items[0].prevText, "Prior line.");
  assert.equal(batch.items[0].nextText, "he refused to listen.");
  assert.equal(batch.items[0].gap, 3.5);
  assert.deepEqual(batch.context, [{ s: "Prior line.", t: "上一句" }]);
  assert.deepEqual(batch.after, [{ s: "What a mess." }, { s: "Let's fix it." }]);

  const body = buildBatchRequestBody(
    { model: "gpt-5.4-mini" },
    batch.items,
    Array.from({ length: 14 }, (_, idx) => ({ s: `c${idx}`, t: `t${idx}`, g: idx === 5 ? 4.2 : 0 })),
    { after: batch.after, mediaTitle: "Iron Man" }
  );
  const userPayload = JSON.parse(body.messages[1].content);
  assert.equal(userPayload.context.length, 12);
  assert.equal(userPayload.context[3].g, 4.2); // idx 5 in last-12 (idx 2..13) is position 3
  assert.equal(userPayload.items[0].g, 3.5);
  assert.deepEqual(userPayload.after, [{ s: "What a mess." }, { s: "Let's fix it." }]);
  assert.equal(userPayload.scene, "Iron Man");
  assert.equal(body.max_completion_tokens, 3072);

  const sysPrompt = buildBatchSystemPrompt({});
  assert.ok(sysPrompt.includes("情景"));
  assert.ok(sysPrompt.includes("after"));
  assert.ok(sysPrompt.includes("破折号"));
});
