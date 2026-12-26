/* KumoSub extension batch fansub translator (pure ES module, Node-testable). */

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
  sourceLanguage: "ja",
  targetLanguage: "简体中文",
  dramaContext: "",
  bilingual: true,
  sourceOnTop: true,
  hideNativeSubtitles: true,
  showSidePanel: false,
  zhFontSize: 26,
  srcFontSize: 15,
  bottomOffsetPct: 8,
  bgOpacity: 72,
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
    // Match dated snapshots like "gpt-5.4-mini-2026-01-01" longest-prefix first.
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

export function buildBatchSystemPrompt(settings) {
  const cfg = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const langMap = {
    ja: "日语",
    en: "英语",
    ko: "韩语",
    auto: "外语",
  };
  const langHint = langMap[String(cfg.sourceLanguage || "ja").toLowerCase()] || cfg.sourceLanguage;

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
    "",
    "【翻译与格式铁律】",
    "1. 结合 context 中的前几句对白和同一批前后句，补全省略主语与宾语，理顺人物关系、敬语/平语与情绪。",
    "2. 如果一条台词包含多行或多人对话（含换行符 \\n 或以「- 」区分），译文必须保留对应换行与说话人分隔，绝不能把两个人的话揉成一句。",
    "3. 节奏精炼自然（单行通常 4~24 字），去掉句尾多余的「。」，保留必要的「？」「！」。",
    "4. 遇到纯音乐符号、无意义语气词或（笑）/(BGM) 等舞台提示，保留空字符串 \"\"。",
    "5. 严格按以下 JSON 结构返回，且 id 字段 `i` 必须与输入 items 一一对应、不能漏条或合并：",
    '   {"translations":[{"i":12,"t":"译文"}]}',
  ];

  if (String(cfg.dramaContext || "").trim()) {
    lines.push("", "【剧集背景、角色关系与专有名词】", String(cfg.dramaContext).trim());
  }

  return lines.join("\n");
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
    // Prevent hidden reasoning tokens from adding latency or wasting output budget.
    body.reasoning_effort = "none";
  } else {
    body.temperature = 0.2;
  }

  return body;
}

export function parseBatchTranslationResponse(rawContent, expectedIds = []) {
  let text = String(rawContent || "").trim();
  if (!text) return {};

  // Strip optional markdown code fences if a custom compatible endpoint wraps JSON.
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    text = fenceMatch[1].trim();
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    // Try extracting the outermost JSON object.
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
      out[key] = typeof val === "string" ? val.trim() : "";
    }
  } else if (parsed && typeof parsed === "object") {
    for (const [k, v] of Object.entries(parsed)) {
      if (expectedSet && !expectedSet.has(String(k))) continue;
      if (typeof v === "string") out[String(k)] = v.trim();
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
        // Some OpenAI-compatible gateways/local models reject response_format.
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
