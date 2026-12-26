import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

import {
  buildBatchRequestBody,
  isReasoningModel,
  parseBatchTranslationResponse,
  translateBatch,
} from "../background/translator_core.js";

const require = createRequire(import.meta.url);
const {
  stripRubyAndTags,
  parseVTT,
  parseSRT,
  parseTTML,
  parseYouTubeJson3,
  parseBilibiliJson,
  parseSubtitlePayload,
  formatSrtTimestamp,
  exportTimelineToSrt,
  TimelineStore,
} = require("../content/parsers.js");

test("stripRubyAndTags strips Japanese furigana and preserves speaker lines", () => {
  const input =
    '<ruby>半沢<rp>(</rp><rt>はんざわ</rt><rp>)</rp></ruby>さん<br/>- <span tts:ruby="text">おおわだ</span>大和田です';
  assert.equal(stripRubyAndTags(input), "半沢さん\n- 大和田です");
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
  assert.equal(cues[0].text, "- 大丈夫？\n- うん、平気");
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
  assert.equal(cues[0].text, "まさか\n本当か？");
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
  assert.equal(srtCues[1].text, "- いいよ\n- 本当に？");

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
  assert.equal(gpt5Body.max_completion_tokens, 2048);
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
});

test("translateBatch sends request with mock fetch and maps results strictly by ID", async () => {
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
  assert.deepEqual(out, {
    10: "算了，也没辙",
    11: "- 没事吧？\n- 嗯，挺好的",
  });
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
