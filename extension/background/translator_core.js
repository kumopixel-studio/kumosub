/* KumoSub extension batch fansub translator & Realtime helpers (pure ES module, Node-testable). */

export const PROVIDER_PRESETS = {
  openai: {
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-5.4-mini",
    models: ["gpt-5.4-mini", "gpt-5.4", "gpt-5.4-nano", "gpt-4.1-mini"],
  },
  deepseek: {
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
  },
  bailian: {
    label: "阿里云百炼 (Qwen)",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen-plus",
    models: ["qwen-plus", "qwen-turbo", "qwen-max"],
  },
  gemini: {
    label: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModel: "gemini-2.5-flash",
    models: ["gemini-2.5-flash", "gemini-2.5-pro"],
  },
  ollama: {
    label: "本地 Ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    defaultModel: "qwen2.5:14b",
    models: ["qwen2.5:14b", "qwen2.5:7b", "gemma3:12b"],
  },
  custom: {
    label: "自定义 OpenAI 兼容",
    baseUrl: "",
    defaultModel: "",
    models: [],
  },
};

export const STYLE_PRESETS = {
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

export const MODEL_PRICING_PER_1M = {
  "gpt-5.4": { input: 2.5, output: 15.0 },
  "gpt-5.4-mini": { input: 0.75, output: 4.5 },
  "gpt-5.4-nano": { input: 0.2, output: 1.25 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6 },
  "deepseek-chat": { input: 0.27, output: 1.1 },
  "deepseek-reasoner": { input: 0.55, output: 2.19 },
  "qwen-plus": { input: 0.4, output: 1.2 },
  "qwen-turbo": { input: 0.05, output: 0.2 },
  "qwen-max": { input: 1.6, output: 6.4 },
  "gemini-2.5-flash": { input: 0.3, output: 2.5 },
  "gemini-2.5-pro": { input: 1.25, output: 10.0 },
};

export const DEFAULT_SETTINGS = {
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

const REASONING_PREFIXES = ["gpt-5", "o1", "o3", "o4"];

export function isReasoningModel(model) {
  const name = String(model || "").trim().toLowerCase();
  return REASONING_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function estimateUsageCostUsd(model, promptTokens = 0, completionTokens = 0) {
  const key = String(model || "").trim().toLowerCase();
  if (!key) return 0;
  let pricing = MODEL_PRICING_PER_1M[key] || null;
  if (!pricing) {
    const prefixes = Object.keys(MODEL_PRICING_PER_1M).sort((a, b) => b.length - a.length);
    for (const prefix of prefixes) {
      if (key.startsWith(`${prefix}-`) || key === prefix) {
        pricing = MODEL_PRICING_PER_1M[prefix];
        break;
      }
    }
  }
  if (!pricing) return 0;
  const pt = Math.max(0, Number(promptTokens) || 0);
  const ct = Math.max(0, Number(completionTokens) || 0);
  return (pt / 1_000_000) * pricing.input + (ct / 1_000_000) * pricing.output;
}

export function effectiveApiKey(settings) {
  const cfg = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const apiKey = String(cfg.apiKey || "").trim();
  if (apiKey) return apiKey;
  if (String(cfg.provider || "").trim().toLowerCase() === "ollama") {
    return "ollama";
  }
  return "";
}

export function normalizedBaseUrl(baseUrl) {
  const raw = String(baseUrl || DEFAULT_SETTINGS.baseUrl).trim().replace(/\/+$/, "");
  return raw || DEFAULT_SETTINGS.baseUrl;
}

const NON_SPEAKER_ZH_PREFIXES = new Set([
  "注意",
  "提示",
  "比如",
  "例如",
  "也就是说",
  "换句话说",
  "问题是",
  "事实是",
  "答案是",
  "结果是",
  "意思是",
  "重点是",
  "原因是",
  "结论是",
  "总之",
  "第一",
  "第二",
  "第三",
  "步骤",
  "时间",
  "地点",
  "注",
  "你看",
  "听着",
  "记住",
  "说白了",
  "顺便",
  "还有",
  "对了",
  "好了",
  "行了",
  "看好了",
  "告诉你",
  "http",
  "https",
]);

const FOREIGN_PLACEHOLDER_OUT_RE =
  /^[\[(（【]\s*(?:(?:speaking|speaks|continues|talking|chatting|dialogue|foreign|non-english)\b[^\]）】]*|in\s+[a-z\s\-]+|(?:用)?(?:说)?(?:日|英|韩|法|德|西|西班牙|俄|外|中|粤|泰|意大利|葡萄牙|阿拉伯)语(?:对白|台词|说话|语音|说)?)\s*[\])）】]$/i;

function isForeignPlaceholderOutput(text) {
  return FOREIGN_PLACEHOLDER_OUT_RE.test(String(text || "").trim());
}

const NON_SPEAKER_PARTICLE_RE =
  /[的了着过是有没不把被给让说听看想要会能就也都太很别请这那我你他她它哪吗呢吧啊嘛]/;
const ALL_CAPS_LABEL_RE = /^[A-Z][A-Z0-9 .'\-]{1,18}$/;
const CJK_END_JOIN_RE = /[\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af，。！？、；：」』）]$/;
const CJK_START_JOIN_RE = /^[\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af「『（]/;
const DIALOGUE_DASH_RE = /^[-–—－]\s*\S/;

export function collapseSingleSpeakerNewlines(text) {
  if (!text) return "";
  const lines = String(text)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length <= 1) return lines[0] || "";
  if (lines.some((line) => DIALOGUE_DASH_RE.test(line))) {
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

export function stripTranslatedSpeakerPrefix(text) {
  if (!text) return "";
  const cleaned = String(text)
    .split("\n")
    .map((rawLine) => {
      const line = rawLine.trim();
      if (!line || isForeignPlaceholderOutput(line)) return "";
      let dashPrefix = "";
      let body = line;
      const dashMatch = line.match(/^([-–—－]\s+)(.+)$/);
      if (dashMatch) {
        dashPrefix = dashMatch[1];
        body = dashMatch[2].trim();
      }
      if (!body || isForeignPlaceholderOutput(body)) return "";

      for (let pass = 0; pass < 2; pass++) {
        // Strip leading bracketed/parenthesized tag only when dialogue text follows.
        const bracketMatch = body.match(/^[\[(（【][^\]）】\r\n]{1,24}[\])）】]\s*(.+)$/);
        if (bracketMatch && bracketMatch[1].trim()) {
          body = bracketMatch[1].trim();
          continue;
        }
        // Strip leading "姓名：" / "NAME:" prefix unless numeric, clause with particles, or common phrase.
        const colonMatch = body.match(/^([^\s:：,，。！？!?；;、()（）\[\]【】]{1,18})\s*[:：]\s*(.+)$/);
        if (colonMatch && colonMatch[2].trim()) {
          const label = colonMatch[1].trim();
          const isAllCaps = ALL_CAPS_LABEL_RE.test(label);
          const maxCjkLen = label.includes("·") || label.includes("・") ? 8 : 5;
          const isShortSpeaker =
            !NON_SPEAKER_PARTICLE_RE.test(label) && label.length <= maxCjkLen;
          if (
            !/^\d+$/.test(label) &&
            !NON_SPEAKER_ZH_PREFIXES.has(label.toLowerCase()) &&
            !NON_SPEAKER_ZH_PREFIXES.has(label) &&
            (isAllCaps || isShortSpeaker)
          ) {
            body = colonMatch[2].trim();
            continue;
          }
        }
        break;
      }
      return body ? dashPrefix + body : line;
    })
    .filter(Boolean)
    .join("\n")
    .trim();
  return collapseSingleSpeakerNewlines(cleaned);
}

export function buildBatchSystemPrompt(settings) {
  const cfg = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const srcLang = String(cfg.sourceLanguage || "auto").toLowerCase();
  const langMap = {
    ja: "日语",
    en: "英语",
    ko: "韩语",
    auto: "外语",
  };
  const langHint = langMap[srcLang] || cfg.sourceLanguage;

  const lines = [
    `你是国内顶级${langHint}影视字幕组译者。把一批带序号的台词译成中国人平时脱口而出、看剧一眼就懂的地道${cfg.targetLanguage}字幕，严禁硬翻译和翻译腔。`,
    "",
    "【地道口语对照】",
    "- しょうがないなあ → ✗ 真是没办法的事啊  ✓ 算了，也没辙 / 真拿你没办法",
    "- ちょっと待ってよ → ✗ 请稍微等一下哦  ✓ 等会儿 / 等等啊",
    "- まさか、そんなわけないでしょ → ✗ 难道说，没有那样的道理吧  ✓ 不会吧，怎么可能",
    "- さすが〇〇さんですね → ✗ 不愧是〇〇先生呢  ✓ 真有你的 / 还得是〇〇啊",
    "- いいよ → 拒绝语气 ✓ 行了，不用了 / 算了吧；答应语气 ✓ 行啊 / 没问题",
    "- 冗談じゃないよ → ✓ 开什么玩笑 / 别闹了",
    "- どういうこと？ → ✓ 怎么回事？ / 啥意思？",
    "- やっぱりね → ✓ 我就知道",
    "- 気にするな → ✓ 别往心里去 / 没事儿",
    '- no more of this "ready, fire, aim" business. → ✗ 别再干那种先开火后瞄准的事了（漏了 ready）  ✓ 别再搞那种“预备、开火、再瞄准”的破事了',
    "- I told you three times not to touch the arc reactor. → ✓ 我跟你说了三遍，别碰方舟反应堆（保留数字与专有名词）",
    "",
    "【翻译与格式铁律】",
    "1. 忠实完整、不漏细节：必须逐一翻出原句中的每个实词、专有名词、人名/地名、数字、时间、双关/俏皮话、修饰限定词和因果转折，严禁为了压短字数而概括、略译或删词；同时结合 context 中的前几句对白补全省略主语与宾语，理顺人物关系、敬语/平语与情绪。",
    "2. 单人单行，仅多人对话分行：单人台词必须输出为完整的一行，严禁擅自插入换行符 \\n；只有原文明确以「- 」区分多人对话时，才保留对应换行与「- 」。",
    "3. 用词地道自然（中国人看剧一眼就懂，不硬翻译），不要为了凑短句而砍掉信息；去掉句尾多余的「。」，保留必要的「？」「！」。",
    "4. 仅在遇到纯音乐符号（♪）、纯舞台/音效提示（如 (sighs) / [music] / （笑）），以及 [speaking Japanese] / [in Spanish] / (speaks French) / [foreign language] 等外语占位标注时返回空字符串 \"\"，严禁输出「（日语对白）」「（外语对白）」等提示；凡是实际说出的词、短回应、称呼或感叹都必须忠实翻译，不得丢空。",
    "5. 严禁在译文开头输出说话人姓名、角色名或标签（如「麻美：」「约翰：」「（男声）」「[旁白]」等）！即使原文带有听障字幕标注的人名，也必须彻底去掉，只输出台词本身；多人对话仅用「- 」分行区分。",
  ];

  if (srcLang === "auto") {
    lines.push(
      "6. 对白可能混合英语、日语、韩语或其他外语，请根据实际语种统一自然地译成地道" +
        cfg.targetLanguage +
        "。"
    );
  }

  lines.push(
    "7. 严格按以下 JSON 结构返回，且 id 字段 `i` 必须与输入 items 一一对应、不能漏条或合并：",
    '   {"translations":[{"i":12,"t":"译文"}]}'
  );

  if (String(cfg.dramaContext || "").trim()) {
    lines.push("", "【剧集背景、角色关系与专有名词】", String(cfg.dramaContext).trim());
  }

  return lines.join("\n");
}

export function buildRealtimeWsUrl(baseUrl, model = "gpt-realtime-2.1-mini") {
  const raw = normalizedBaseUrl(baseUrl);
  let url;
  try {
    url = new URL(raw);
  } catch (_) {
    url = new URL(DEFAULT_SETTINGS.baseUrl);
  }
  if (url.protocol === "https:" || url.protocol === "wss:") {
    url.protocol = "wss:";
  } else if (url.protocol === "http:" || url.protocol === "ws:") {
    url.protocol = "ws:";
  } else {
    url.protocol = "wss:";
  }
  let path = url.pathname.replace(/\/+$/, "");
  if (!path) path = "/v1";
  if (!path.endsWith("/realtime")) path = `${path}/realtime`;
  url.pathname = path;
  url.search = new URLSearchParams({
    model: String(model || "gpt-realtime-2.1-mini").trim(),
  }).toString();
  url.hash = "";
  return url.toString();
}

export function buildRealtimeSystemPrompt(settings) {
  const cfg = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const target = cfg.targetLanguage || "简体中文";
  const lines = [
    `你是国内顶级影视字幕组听译员。你正在为剧集做实时${target}字幕：直接根据演员声音（无论英语、日语、韩语或其他语言）的语气、性别与情绪意译成中国人看剧一眼就懂的地道${target}口语，严禁硬翻译和翻译腔。`,
    "",
    "【铁律】",
    "1. 只输出译文本身：不要引号、序号、注释、括号说明或原话。",
    "2. 忠实完整、不漏细节：翻出所有具体词汇、专有名词、数字与语气细节，严禁为了压短字数概括删词；单人台词输出为一行（不要擅自换行），去掉句尾多余的「。」，保留必要的「？」「！」。",
    "3. 绝对禁止回答、附和或与剧中角色对话！不要扮演助手。",
    "4. 遇到纯背景音乐、沉默、笑声、喘息等无对白音频时，只输出空字符串，严禁编造台词或输出「[音乐]」「（笑）」。",
    "5. 严禁在译文开头输出说话人姓名、角色名或标签（如「麻美：」「约翰：」「（男声）」「[旁白]」等）！只输出台词本身；多人对话仅用「- 」分行区分。",
  ];
  if (String(cfg.dramaContext || "").trim()) {
    lines.push("", "【剧集背景、角色关系与专有名词】", String(cfg.dramaContext).trim());
  }
  return lines.join("\n");
}

export function buildRealtimeSessionUpdate(settings) {
  const cfg = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const model = String(cfg.realtimeModel || "gpt-realtime-2.1-mini").trim();
  const lang = String(cfg.sourceLanguage || "auto").trim().toLowerCase();

  const transcription = {
    model: "gpt-realtime-whisper",
    delay: "minimal",
  };
  if (lang && lang !== "auto") {
    transcription.language = lang;
  }

  const session = {
    type: "realtime",
    output_modalities: ["text"],
    max_output_tokens: 120,
    instructions: buildRealtimeSystemPrompt(cfg),
    truncation: {
      type: "retention_ratio",
      retention_ratio: 0.6,
      token_limits: { post_instructions: 4000 },
    },
    audio: {
      input: {
        format: { type: "audio/pcm", rate: 24000 },
        transcription,
        turn_detection: {
          type: "server_vad",
          threshold: 0.45,
          prefix_padding_ms: 200,
          silence_duration_ms: 260,
          create_response: true,
          interrupt_response: false,
        },
      },
    },
  };

  if (model.includes("2.1")) {
    session.reasoning = { effort: "minimal" };
  }

  return {
    type: "session.update",
    session,
  };
}

export function buildBatchRequestBody(settings, items, context = []) {
  const cfg = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const model = String(cfg.model || "gpt-5.4-mini").trim();

  const payload = {
    context: (context || [])
      .slice(-8)
      .filter((c) => c && c.s)
      .map((c) => ({ s: String(c.s), t: String(c.t || "") })),
    items: (items || []).map((item) => ({ i: item.id, s: String(item.text || "") })),
  };

  const body = {
    model,
    messages: [
      { role: "system", content: buildBatchSystemPrompt(cfg) },
      { role: "user", content: JSON.stringify(payload) },
    ],
    response_format: { type: "json_object" },
    max_completion_tokens: 2048,
  };

  if (isReasoningModel(model)) {
    body.reasoning_effort = "none";
  } else {
    body.temperature = 0.2;
  }

  return body;
}

export function parseBatchTranslationResponse(rawContent, expectedIds = []) {
  let text = String(rawContent || "").trim();
  if (!text) return {};

  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    text = fenceMatch[1].trim();
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        parsed = JSON.parse(text.slice(start, end + 1));
      } catch (__) {
        return {};
      }
    } else {
      return {};
    }
  }

  const expectedSet =
    expectedIds && expectedIds.length > 0
      ? new Set(expectedIds.map((id) => String(id)))
      : null;

  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed && parsed.translations)
      ? parsed.translations
      : null;

  const out = {};
  if (list) {
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const rawId = entry.i !== undefined ? entry.i : entry.id;
      if (rawId === undefined || rawId === null) continue;
      const key = String(rawId);
      if (expectedSet && !expectedSet.has(key)) continue;
      const val = entry.t !== undefined ? entry.t : entry.text;
      out[key] = typeof val === "string" ? stripTranslatedSpeakerPrefix(val.trim()) : "";
    }
  } else if (parsed && typeof parsed === "object") {
    for (const [k, v] of Object.entries(parsed)) {
      if (expectedSet && !expectedSet.has(String(k))) continue;
      if (typeof v === "string") out[String(k)] = stripTranslatedSpeakerPrefix(v.trim());
    }
  }

  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function translateBatch(settings, items, context = [], fetchImpl = fetch) {
  const cfg = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const apiKey = effectiveApiKey(cfg);
  if (!apiKey) {
    throw new Error("请先在 KumoSub 插件弹窗中填写 API Key（Ollama 本地模式可留空）");
  }
  if (!Array.isArray(items) || items.length === 0) {
    return {
      translations: {},
      usage: { promptTokens: 0, completionTokens: 0, costUsd: 0 },
    };
  }

  const endpoint = `${normalizedBaseUrl(cfg.baseUrl)}/chat/completions`;
  const reqBody = buildBatchRequestBody(cfg, items, context);
  const expectedIds = items.map((x) => x.id);
  let droppedResponseFormat = false;

  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(reqBody),
      });

      if (resp.ok) {
        const data = await resp.json();
        const content =
          data &&
          data.choices &&
          data.choices[0] &&
          data.choices[0].message &&
          data.choices[0].message.content;
        const promptTokens = Math.max(0, Number(data && data.usage && data.usage.prompt_tokens) || 0);
        const completionTokens = Math.max(
          0,
          Number(data && data.usage && data.usage.completion_tokens) || 0
        );
        return {
          translations: parseBatchTranslationResponse(content, expectedIds),
          usage: {
            promptTokens,
            completionTokens,
            costUsd: estimateUsageCostUsd(cfg.model, promptTokens, completionTokens),
          },
        };
      }

      const errText = await resp.text().catch(() => "");
      if (
        resp.status === 400 &&
        !droppedResponseFormat &&
        reqBody.response_format &&
        /response_format|json_object/i.test(errText)
      ) {
        droppedResponseFormat = true;
        delete reqBody.response_format;
        continue;
      }

      if (resp.status === 429 || resp.status === 502 || resp.status === 503 || resp.status === 504) {
        lastErr = new Error(`接口暂忙 (${resp.status}): ${errText.slice(0, 180)}`);
        await sleep(500 * Math.pow(2, attempt));
        continue;
      }
      throw new Error(`翻译请求失败 (${resp.status}): ${errText.slice(0, 220)}`);
    } catch (err) {
      lastErr = err;
      if (attempt < 2 && /暂忙|network|fetch/i.test(String(err && err.message))) {
        await sleep(500 * Math.pow(2, attempt));
        continue;
      }
      throw err;
    }
  }

  throw lastErr || new Error("批量翻译失败");
}

export async function testOpenAIConnection(settings, fetchImpl = fetch) {
  const cfg = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const apiKey = effectiveApiKey(cfg);
  if (!apiKey) {
    return { ok: false, message: "请先填写 API Key（Ollama 本地模式可留空）" };
  }
  const model = String(cfg.model || "gpt-5.4-mini").trim();
  if (!model) {
    return { ok: false, message: "请先填写或选择翻译模型" };
  }
  const body = {
    model,
    messages: [
      { role: "system", content: "Reply with OK only." },
      { role: "user", content: "ping" },
    ],
    max_completion_tokens: 16,
  };
  if (isReasoningModel(model)) {
    body.reasoning_effort = "none";
  } else {
    body.temperature = 0;
  }

  try {
    const resp = await fetchImpl(`${normalizedBaseUrl(cfg.baseUrl)}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      return { ok: false, message: `连接失败 (${resp.status}): ${txt.slice(0, 180)}` };
    }
    const data = await resp.json();
    const reply =
      data &&
      data.choices &&
      data.choices[0] &&
      data.choices[0].message &&
      String(data.choices[0].message.content || "").trim();
    return { ok: true, message: `连接成功！（${model} 响应：${reply || "OK"}）` };
  } catch (err) {
    return { ok: false, message: `连接异常：${err && err.message ? err.message : err}` };
  }
}
