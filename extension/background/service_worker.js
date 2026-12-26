/* KumoSub MV3 background service worker: storage, layered cache, CORS-free API & live audio relay. */
import { clearAll, count as countDb, getMany, putMany } from "./cache_db.js";
import {
  DEFAULT_SETTINGS,
  testOpenAIConnection,
  translateBatch,
} from "./translator_core.js";

const STORAGE_KEY = "kumosub_settings";
const OFFSCREEN_URL = "offscreen/offscreen.html";
const translationCache = new Map();
const MAX_MEMORY_ENTRIES = 6000;

const liveSession = {
  active: false,
  tabId: null,
  status: "",
  error: "",
};

async function getSettings() {
  const result = await chrome.storage.local.get(STORAGE_KEY);
  const stored = result && result[STORAGE_KEY];
  return { ...DEFAULT_SETTINGS, ...(stored || {}) };
}

async function saveSettings(partial) {
  const current = await getSettings();
  const next = { ...current, ...(partial || {}) };
  await chrome.storage.local.set({ [STORAGE_KEY]: next });
  if (
    partial &&
    ((partial.dramaContext !== undefined && partial.dramaContext !== current.dramaContext) ||
      (partial.model !== undefined && partial.model !== current.model) ||
      (partial.targetLanguage !== undefined && partial.targetLanguage !== current.targetLanguage) ||
      (partial.sourceLanguage !== undefined && partial.sourceLanguage !== current.sourceLanguage) ||
      (partial.provider !== undefined && partial.provider !== current.provider))
  ) {
    translationCache.clear();
    await clearAll().catch(() => {});
  }
  return next;
}

function cacheKey(settings, text) {
  const ctxHash = String(settings.dramaContext || "").trim().slice(0, 80);
  return `v4|${settings.provider}|${settings.model}|${settings.sourceLanguage}|${settings.targetLanguage}|${ctxHash}|${text}`;
}

function putMemory(key, value) {
  if (translationCache.has(key)) translationCache.delete(key);
  if (translationCache.size >= MAX_MEMORY_ENTRIES) {
    const firstKey = translationCache.keys().next().value;
    if (firstKey !== undefined) translationCache.delete(firstKey);
  }
  translationCache.set(key, value);
}

let creatingOffscreen = null;
async function ensureOffscreenDocument() {
  if (typeof chrome.runtime.getContexts === "function") {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
    });
    if (contexts && contexts.length > 0) return;
  }
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_URL,
        reasons: ["USER_MEDIA", "AUDIO_PLAYBACK"],
        justification: "Live tab audio capture for uncaptioned video subtitle translation.",
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  await creatingOffscreen;
}

function notifyTab(tabId, payload) {
  if (tabId == null) return;
  try {
    chrome.tabs.sendMessage(tabId, payload, () => {
      void chrome.runtime.lastError;
    });
  } catch (_) {}
}

async function stopLiveAudio() {
  const prevTabId = liveSession.tabId;
  liveSession.active = false;
  liveSession.tabId = null;
  liveSession.status = "已停止实时听译";
  liveSession.error = "";
  try {
    await chrome.runtime.sendMessage({ type: "OFFSCREEN_STOP_AUDIO" });
  } catch (_) {}
  if (prevTabId != null) {
    notifyTab(prevTabId, {
      type: "LIVE_AUDIO_STATUS",
      active: false,
      status: liveSession.status,
      error: "",
    });
  }
  return { ok: true };
}

async function startLiveAudio(tabId, streamId) {
  const settings = await getSettings();
  const provider = String(settings.provider || "openai").trim().toLowerCase();
  if (provider !== "openai" && provider !== "custom") {
    return {
      ok: false,
      error: "实时听译目前仅支持 OpenAI（或兼容 OpenAI Realtime API 的自定义端点）",
    };
  }
  if (!String(settings.apiKey || "").trim()) {
    return { ok: false, error: "请先在「模型配置」中填写 OpenAI API Key" };
  }
  if (!streamId || tabId == null) {
    return { ok: false, error: "未能获取标签页音频权限，请在播放页重试" };
  }

  await ensureOffscreenDocument();
  liveSession.active = true;
  liveSession.tabId = tabId;
  liveSession.status = "正在启动实时听译...";
  liveSession.error = "";

  const resp = await chrome.runtime.sendMessage({
    type: "OFFSCREEN_START_AUDIO",
    tabId,
    streamId,
    settings,
  });
  if (!resp || !resp.ok) {
    liveSession.active = false;
    liveSession.tabId = null;
    liveSession.error = (resp && resp.error) || "启动实时听译失败";
    notifyTab(tabId, {
      type: "LIVE_AUDIO_STATUS",
      active: false,
      status: "",
      error: liveSession.error,
    });
    return { ok: false, error: liveSession.error };
  }

  notifyTab(tabId, {
    type: "LIVE_AUDIO_STATUS",
    active: true,
    status: liveSession.status,
    error: "",
  });
  return { ok: true };
}

if (chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    if (liveSession.active && liveSession.tabId === tabId) {
      stopLiveAudio().catch(() => {});
    }
  });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const type = message && message.type;

  if (type === "GET_SETTINGS") {
    getSettings()
      .then((settings) => sendResponse({ ok: true, settings }))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }

  if (type === "SAVE_SETTINGS") {
    saveSettings(message.settings)
      .then((settings) => sendResponse({ ok: true, settings }))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }

  if (type === "TEST_CONNECTION") {
    (async () => {
      const saved = await getSettings();
      const effective = { ...saved, ...(message.settings || {}) };
      return testOpenAIConnection(effective);
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, message: String((err && err.message) || err) }));
    return true;
  }

  if (type === "TRANSLATE_BATCH") {
    (async () => {
      const settings = await getSettings();
      const items = Array.isArray(message.items) ? message.items : [];
      const context = Array.isArray(message.context) ? message.context : [];
      const result = {};
      const notInMemory = [];
      let cacheHits = 0;

      for (const item of items) {
        const key = cacheKey(settings, item.text);
        if (translationCache.has(key)) {
          result[String(item.id)] = translationCache.get(key);
          cacheHits++;
        } else {
          notInMemory.push({ item, key });
        }
      }

      const missing = [];
      if (notInMemory.length > 0) {
        const dbHits = await getMany(notInMemory.map((x) => x.key)).catch(() => new Map());
        for (const entry of notInMemory) {
          if (dbHits.has(entry.key)) {
            const val = dbHits.get(entry.key);
            result[String(entry.item.id)] = val;
            putMemory(entry.key, val);
            cacheHits++;
          } else {
            missing.push(entry.item);
          }
        }
      }

      let usage = { promptTokens: 0, completionTokens: 0, costUsd: 0 };
      if (missing.length > 0) {
        const freshRes = await translateBatch(settings, missing, context);
        const fresh = freshRes && freshRes.translations ? freshRes.translations : {};
        usage = freshRes && freshRes.usage ? freshRes.usage : usage;

        const dbEntries = [];
        const now = Date.now();
        for (const item of missing) {
          const idStr = String(item.id);
          if (Object.prototype.hasOwnProperty.call(fresh, idStr)) {
            const val = fresh[idStr];
            const key = cacheKey(settings, item.text);
            result[idStr] = val;
            if (val) {
              putMemory(key, val);
              dbEntries.push({ key, value: val, ts: now });
            }
          }
        }
        if (dbEntries.length > 0) {
          putMany(dbEntries).catch(() => {});
        }
      }

      return { ok: true, translations: result, usage, cacheHits, apiCount: missing.length };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }

  if (type === "CLEAR_CACHE") {
    translationCache.clear();
    clearAll()
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }

  if (type === "GET_CACHE_STATS") {
    countDb()
      .then((entries) => sendResponse({ ok: true, entries }))
      .catch(() => sendResponse({ ok: true, entries: translationCache.size }));
    return true;
  }

  if (type === "FETCH_SUBTITLE_URL") {
    (async () => {
      const rawUrls = Array.isArray(message.urls) ? message.urls : [];
      const urls = rawUrls
        .filter((u) => typeof u === "string" && /^https?:\/\//i.test(u.trim()))
        .map((u) => u.trim())
        .slice(0, 6);
      if (!urls.length) {
        return { ok: false, error: "无可用的字幕下载链接" };
      }
      const MAX_BYTES = 5 * 1024 * 1024;
      let lastErr = "字幕下载失败";
      for (const url of urls) {
        try {
          const resp = await fetch(url, { credentials: "omit" });
          if (!resp.ok) {
            lastErr = `字幕请求失败 (${resp.status})`;
            continue;
          }
          const cl = Number(resp.headers.get("content-length") || "0");
          if (cl > MAX_BYTES) {
            lastErr = "字幕文件超过大小上限";
            continue;
          }
          const body = await resp.text();
          if (body.length < 16 || body.length > MAX_BYTES) {
            lastErr = "字幕内容为空或异常";
            continue;
          }
          return { ok: true, body, url };
        } catch (err) {
          lastErr = String((err && err.message) || err);
        }
      }
      return { ok: false, error: lastErr };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }

  if (type === "START_LIVE_AUDIO") {
    startLiveAudio(message.tabId, message.streamId)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }

  if (type === "STOP_LIVE_AUDIO") {
    stopLiveAudio()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }

  if (type === "GET_LIVE_AUDIO_STATUS") {
    sendResponse({ ok: true, ...liveSession });
    return false;
  }

  if (type === "OFFSCREEN_LIVE_UPDATE") {
    notifyTab(message.tabId, {
      type: "LIVE_AUDIO_SUBTITLE",
      sourceText: message.sourceText || "",
      translatedText: message.translatedText || "",
      final: Boolean(message.final),
    });
    return false;
  }

  if (type === "OFFSCREEN_LIVE_STATUS") {
    if (message.tabId != null && (message.tabId === liveSession.tabId || message.active)) {
      liveSession.active = Boolean(message.active);
      liveSession.tabId = message.active ? message.tabId : null;
      liveSession.status = message.status || "";
      liveSession.error = message.error || "";
    }
    notifyTab(message.tabId, {
      type: "LIVE_AUDIO_STATUS",
      active: Boolean(message.active),
      status: message.status || "",
      error: message.error || "",
    });
    return false;
  }

  return false;
});
