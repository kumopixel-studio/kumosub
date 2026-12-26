/* KumoSub MV3 background service worker: handles storage & CORS-free OpenAI calls. */
import {
  DEFAULT_SETTINGS,
  testOpenAIConnection,
  translateBatch,
} from "./translator_core.js";

const STORAGE_KEY = "kumosub_settings";
const translationCache = new Map();
const MAX_CACHE_ENTRIES = 6000;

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
    (partial.dramaContext !== undefined ||
      partial.model !== undefined ||
      partial.targetLanguage !== undefined)
  ) {
    translationCache.clear();
  }
  return next;
}

function cacheKey(settings, text) {
  const ctxHash = String(settings.dramaContext || "").trim().slice(0, 80);
  return `${settings.model}|${settings.targetLanguage}|${ctxHash}|${text}`;
}

function putCache(key, value) {
  if (translationCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = translationCache.keys().next().value;
    if (firstKey !== undefined) translationCache.delete(firstKey);
  }
  translationCache.set(key, value);
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const type = message && message.type;

  if (type === "GET_SETTINGS") {
    getSettings()
      .then((settings) => sendResponse({ ok: true, settings }))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message || err) }));
    return true;
  }

  if (type === "SAVE_SETTINGS") {
    saveSettings(message.settings)
      .then((settings) => sendResponse({ ok: true, settings }))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message || err) }));
    return true;
  }

  if (type === "TEST_CONNECTION") {
    (async () => {
      const saved = await getSettings();
      const effective = { ...saved, ...(message.settings || {}) };
      return testOpenAIConnection(effective);
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, message: String(err && err.message || err) }));
    return true;
  }

  if (type === "TRANSLATE_BATCH") {
    (async () => {
      const settings = await getSettings();
      const items = Array.isArray(message.items) ? message.items : [];
      const context = Array.isArray(message.context) ? message.context : [];
      const result = {};
      const missing = [];

      for (const item of items) {
        const key = cacheKey(settings, item.text);
        if (translationCache.has(key)) {
          result[String(item.id)] = translationCache.get(key);
        } else {
          missing.push(item);
        }
      }

      if (missing.length > 0) {
        const fresh = await translateBatch(settings, missing, context);
        for (const item of missing) {
          const idStr = String(item.id);
          if (Object.prototype.hasOwnProperty.call(fresh, idStr)) {
            result[idStr] = fresh[idStr];
            putCache(cacheKey(settings, item.text), fresh[idStr]);
          }
        }
      }

      return { ok: true, translations: result };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message || err) }));
    return true;
  }

  if (type === "CLEAR_CACHE") {
    translationCache.clear();
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
