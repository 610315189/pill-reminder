/**
 * store.js —— 本地持久化（IndexedDB 优先，localStorage 兜底）
 *
 * 选择 IndexedDB 的原因：Service Worker 也能读取同一份数据，
 * 从而在页面被系统回收后依然可以检查「有没有到点但没签到的药」。
 */

export const DB_NAME = 'med-reminder';
export const DB_VERSION = 1;
export const STORE = 'kv';

export const KEYS = {
  meds: 'meds',
  logs: 'logs',
  settings: 'settings',
  alarms: 'alarms',
  episodes: 'episodes',
};

let dbPromise = null;
let useLocalStorage = false;

function hasIDB() {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null;
  } catch {
    return false;
  }
}

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    let req;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB 打开失败'));
    req.onblocked = () => reject(new Error('IndexedDB 被其他标签页阻塞'));
  });
  return dbPromise;
}

async function idbGet(key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key, value) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve(value);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function idbDelete(key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

function lsGet(key) {
  try {
    const raw = localStorage.getItem(`med-reminder:${key}`);
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

function lsSet(key, value) {
  try {
    localStorage.setItem(`med-reminder:${key}`, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function lsDelete(key) {
  try {
    localStorage.removeItem(`med-reminder:${key}`);
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* 对外 API                                                            */
/* ------------------------------------------------------------------ */

export function storageMode() {
  return useLocalStorage ? 'localStorage' : 'indexedDB';
}

export async function get(key, fallback) {
  if (!hasIDB()) useLocalStorage = true;
  if (!useLocalStorage) {
    try {
      const value = await idbGet(key);
      if (value !== undefined) return value;
    } catch (err) {
      console.warn('[store] IndexedDB 读取失败，降级到 localStorage', err);
      useLocalStorage = true;
    }
  }
  const value = lsGet(key);
  return value === undefined ? fallback : value;
}

export async function put(key, value) {
  if (!hasIDB()) useLocalStorage = true;
  if (!useLocalStorage) {
    try {
      await idbSet(key, value);
      return true;
    } catch (err) {
      console.warn('[store] IndexedDB 写入失败，降级到 localStorage', err);
      useLocalStorage = true;
    }
  }
  return lsSet(key, value);
}

/** 一次性读取全部业务数据 */
export async function loadAll() {
  const [meds, logs, settings, alarms, episodes] = await Promise.all([
    get(KEYS.meds, []),
    get(KEYS.logs, []),
    get(KEYS.settings, null),
    get(KEYS.alarms, {}),
    get(KEYS.episodes, []),
  ]);
  return {
    meds: Array.isArray(meds) ? meds : [],
    logs: Array.isArray(logs) ? logs : [],
    settings: settings && typeof settings === 'object' ? settings : null,
    alarms: alarms && typeof alarms === 'object' ? alarms : {},
    episodes: Array.isArray(episodes) ? episodes : [],
  };
}

export async function saveAll(state) {
  const jobs = [
    put(KEYS.meds, state.meds || []),
    put(KEYS.logs, state.logs || []),
  ];
  if (state.settings) jobs.push(put(KEYS.settings, state.settings));
  if (state.alarms) jobs.push(put(KEYS.alarms, state.alarms));
  if (state.episodes) jobs.push(put(KEYS.episodes, state.episodes));
  await Promise.all(jobs);
}

export async function clearAll() {
  if (!useLocalStorage && hasIDB()) {
    try {
      for (const key of Object.values(KEYS)) await idbDelete(key);
    } catch (err) {
      console.warn('[store] 清空 IndexedDB 失败', err);
    }
  }
  for (const key of Object.values(KEYS)) lsDelete(key);
}

/** 让 SW 与页面之间的数据尽量及时落盘（部分浏览器对 IDB 有写延迟） */
export async function flush() {
  try {
    const db = await openDB();
    return db;
  } catch {
    return null;
  }
}
