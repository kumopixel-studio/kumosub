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

function cacheKey(settings, itemOrText, mediaKey = "") {
  const ctxHash = String(settings.dramaContext || "").trim().slice(0, 80);
  const isObj = itemOrText && typeof itemOrText === "object";
  const text = isObj ? String(itemOrText.text || "") : String(itemOrText || "");
  const prevSig = isObj ? String(itemOrText.prevText || "").trim().slice(-28) : "";
  const nextSig = isObj ? String(itemOrText.nextText || "").trim().slice(0, 28) : "";
  const mKey = String(mediaKey || "").trim().slice(0, 48);
  return `v5|${settings.provider}|${settings.model}|${settings.sourceLanguage}|${settings.targetLanguage}|${ctxHash}|${mKey}|${prevSig}|${text}|${nextSig}`;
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
      const after = Array.isArray(message.after) ? message.after : [];
      const mediaTitle = String(message.mediaTitle || "");
      const mediaKey = String(message.mediaKey || "");
      const result = {};
      const entries = items.map((item) => ({
        item,
        key: cacheKey(settings, item, mediaKey),
        cached: false,
        value: "",
      }));
      const notInMemory = [];
      let cacheHits = 0;

      for (const entry of entries) {
        if (translationCache.has(entry.key)) {
          const val = translationCache.get(entry.key);
          if (val && String(val).trim()) {
            entry.cached = true;
            entry.value = val;
            result[String(entry.item.id)] = val;
            cacheHits++;
            continue;
          }
        }
        notInMemory.push(entry);
      }

      if (notInMemory.length > 0) {
        const dbHits = await getMany(notInMemory.map((x) => x.key)).catch(() => new Map());
        for (const entry of notInMemory) {
          if (dbHits.has(entry.key)) {
            const val = dbHits.get(entry.key);
            if (val && String(val).trim()) {
              entry.cached = true;
              entry.value = val;
              result[String(entry.item.id)] = val;
              putMemory(entry.key, val);
              cacheHits++;
            }
          }
        }
      }

      const missingIdxList = [];
      for (let idx = 0; idx < entries.length; idx++) {
        if (!entries[idx].cached) missingIdxList.push(idx);
      }

      let usage = { promptTokens: 0, completionTokens: 0, costUsd: 0 };
      if (missingIdxList.length > 0) {
        // Send contiguous slice so GPT never sees Swiss-cheese missing middle turns.
        const firstMiss = missingIdxList[0];
        const lastMiss = missingIdxList[missingIdxList.length - 1];
        const leadingCtx = entries.slice(0, firstMiss).map((e) => {
          const c = { s: e.item.text, t: e.value };
          if (Number(e.item.gap) >= 3) c.g = Number(e.item.gap);
          return c;
        });
        const trailingAfter = entries.slice(lastMiss + 1).map((e) => {
          const a = { s: e.item.text };
          if (Number(e.item.gap) >= 3) a.g = Number(e.item.gap);
          return a;
        });
        const effectiveContext = [...context, ...leadingCtx].slice(-12);
        const effectiveAfter = [...trailingAfter, ...after].slice(0, 6);
        const apiItems = entries.slice(firstMiss, lastMiss + 1).map((e) => e.item);

        const freshRes = await translateBatch(
          settings,
          apiItems,
          effectiveContext,
          (u, init) => fetch(u, init),
          {
            after: effectiveAfter,
            mediaTitle,
          }
        );
        const fresh = freshRes && freshRes.translations ? freshRes.translations : {};
        usage = freshRes && freshRes.usage ? freshRes.usage : usage;

        const dbEntries = [];
        const now = Date.now();
        for (let idx = firstMiss; idx <= lastMiss; idx++) {
          const entry = entries[idx];
          const idStr = String(entry.item.id);
          if (entry.cached) continue;
          if (Object.prototype.hasOwnProperty.call(fresh, idStr)) {
            const val = fresh[idStr];
            result[idStr] = val;
            if (val) {
              putMemory(entry.key, val);
              dbEntries.push({ key: entry.key, value: val, ts: now });
            }
          }
        }
        if (dbEntries.length > 0) {
          putMany(dbEntries).catch(() => {});
        }
      }

      return { ok: true, translations: result, usage, cacheHits, apiCount: missingIdxList.length };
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
