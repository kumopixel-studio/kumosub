/* KumoSub persistent translation cache backed by IndexedDB with in-memory fallback. */

const DB_NAME = "kumosub_cache_v1";
const DB_VERSION = 1;
const STORE_NAME = "translations";
const MAX_ENTRIES = 50000;

const memoryFallback = new Map();
let dbPromise = null;

function hasIndexedDB() {
  return typeof indexedDB !== "undefined" && indexedDB !== null;
}

function openDb() {
  if (!hasIndexedDB()) return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: "key" });
          store.createIndex("ts", "ts", { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        dbPromise = null;
        resolve(null);
      };
    } catch (_) {
      dbPromise = null;
      resolve(null);
    }
  });
  return dbPromise;
}

function pruneMemory() {
  while (memoryFallback.size > MAX_ENTRIES) {
    const firstKey = memoryFallback.keys().next().value;
    if (firstKey === undefined) break;
    memoryFallback.delete(firstKey);
  }
}

export async function getMany(keys) {
  const result = new Map();
  if (!Array.isArray(keys) || keys.length === 0) return result;

  const db = await openDb();
  if (!db) {
    for (const key of keys) {
      if (memoryFallback.has(key)) {
        const rec = memoryFallback.get(key);
        result.set(key, rec.value);
      }
    }
    return result;
  }

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      for (const key of keys) {
        const req = store.get(key);
        req.onsuccess = () => {
          if (req.result && typeof req.result.value === "string") {
            result.set(key, req.result.value);
          }
        };
      }
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => resolve(result);
      tx.onabort = () => resolve(result);
    } catch (_) {
      resolve(result);
    }
  });
}

async function pruneOldestIfNeeded(db) {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const countReq = store.count();
      countReq.onsuccess = () => {
        const total = Number(countReq.result) || 0;
        let toDelete = total - MAX_ENTRIES;
        if (toDelete <= 0) return;
        const idx = store.index("ts");
        const cursorReq = idx.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor || toDelete <= 0) return;
          cursor.delete();
          toDelete--;
          cursor.continue();
        };
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch (_) {
      resolve();
    }
  });
}

export async function putMany(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return;
  const now = Date.now();
  const normalized = entries
    .filter((entry) => entry && typeof entry.key === "string" && typeof entry.value === "string")
    .map((entry) => ({
      key: entry.key,
      value: entry.value,
      ts: typeof entry.ts === "number" ? entry.ts : now,
    }));
  if (normalized.length === 0) return;

  const db = await openDb();
  if (!db) {
    for (const entry of normalized) {
      if (memoryFallback.has(entry.key)) memoryFallback.delete(entry.key);
      memoryFallback.set(entry.key, entry);
    }
    pruneMemory();
    return;
  }

  await new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      for (const entry of normalized) {
        store.put(entry);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch (_) {
      resolve();
    }
  });

  await pruneOldestIfNeeded(db);
}

export async function clearAll() {
  memoryFallback.clear();
  const db = await openDb();
  if (!db) return;

  await new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch (_) {
      resolve();
    }
  });
}

export async function count() {
  const db = await openDb();
  if (!db) return memoryFallback.size;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).count();
      req.onsuccess = () => resolve(Number(req.result) || 0);
      req.onerror = () => resolve(0);
    } catch (_) {
      resolve(0);
    }
  });
}
