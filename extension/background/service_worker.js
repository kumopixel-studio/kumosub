/* KumoSub MV3 background service worker: storage, layered cache & CORS-free API calls. */
import { clearAll, count as countDb, getMany, putMany } from "./cache_db.js";
import {
  DEFAULT_SETTINGS,
  testOpenAIConnection,
  translateBatch,
} from "./translator_core.js";

const STORAGE_KEY = "kumosub_settings";
const translationCache = new Map();
const MAX_MEMORY_ENTRIES = 6000;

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
    (partial.dramaContext !== undefined && partial.dramaContext !== current.dramaContext ||
      partial.model !== undefined && partial.model !== current.model ||
      partial.targetLanguage !== undefined && partial.targetLanguage !== current.targetLanguage ||
      partial.sourceLanguage !== undefined && partial.sourceLanguage !== current.sourceLanguage ||
      partial.provider !== undefined && partial.provider !== current.provider)
  ) {
    translationCache.clear();
    await clearAll().catch(() => {});
  }
  return next;
}

function cacheKey(settings, text) {
  const ctxHash = String(settings.dramaContext || "").trim().slice(0, 80);
  return `${settings.provider}|${settings.model}|${settings.sourceLanguage}|${settings.targetLanguage}|${ctxHash}|${text}`;
}

function putMemory(key, value) {
  if (translationCache.has(key)) translationCache.delete(key);
  if (translationCache.size >= MAX_MEMORY_ENTRIES) {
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
            putMemory(key, val);
            dbEntries.push({ key, value: val, ts: now });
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

  return false;
});
