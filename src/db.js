// Local IndexedDB storage for PDF Library (100% on-device, zero external upload)

const DB_NAME = "ipad_pdf_viewer_db";
const DB_VERSION = 1;
const STORE_META = "documents";
const STORE_BLOBS = "blobs";

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_META)) {
        const metaStore = db.createObjectStore(STORE_META, { keyPath: "id" });
        metaStore.createIndex("updatedAt", "updatedAt");
        metaStore.createIndex("lastOpenedAt", "lastOpenedAt");
      }
      if (!db.objectStoreNames.contains(STORE_BLOBS)) {
        db.createObjectStore(STORE_BLOBS, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

export function generateId() {
  if (crypto?.randomUUID) return crypto.randomUUID();
  return `doc_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export async function listDocuments() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_META, "readonly");
    const req = tx.objectStore(STORE_META).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export async function getDocumentMeta(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_META, "readonly");
    const req = tx.objectStore(STORE_META).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function getDocumentBytes(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_BLOBS, "readonly");
    const req = tx.objectStore(STORE_BLOBS).get(id);
    req.onsuccess = () => {
      const rec = req.result;
      if (!rec) return resolve(null);
      if (rec.bytes instanceof Uint8Array) return resolve(rec.bytes);
      if (rec.bytes instanceof ArrayBuffer) return resolve(new Uint8Array(rec.bytes));
      resolve(new Uint8Array(rec.bytes));
    };
    req.onerror = () => reject(req.error);
  });
}

function wrapStorageError(err) {
  if (err && (err.name === "QuotaExceededError" || err.code === 22)) {
    return new Error("端末の保存容量上限に達しました。不要なPDFを削除してからお試しください。");
  }
  return err;
}

export async function requestPersistentStorage() {
  if (navigator.storage?.persist) {
    try {
      return await navigator.storage.persist();
    } catch {
      return false;
    }
  }
  return false;
}

export async function saveDocument(meta, bytes) {
  const db = await openDB();
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_META, STORE_BLOBS], "readwrite");
    tx.objectStore(STORE_META).put(meta);
    tx.objectStore(STORE_BLOBS).put({ id: meta.id, bytes: data });
    tx.oncomplete = () => resolve(meta);
    tx.onerror = () => reject(wrapStorageError(tx.error));
    tx.onabort = () => reject(wrapStorageError(tx.error));
  });
}

export async function updateDocumentMeta(id, patch, { touchUpdatedAt = true } = {}) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_META, "readwrite");
    const store = tx.objectStore(STORE_META);
    const getReq = store.get(id);
    let updated = null;
    getReq.onsuccess = () => {
      const existing = getReq.result;
      if (!existing) return;
      updated = touchUpdatedAt
        ? { ...existing, ...patch, updatedAt: Date.now() }
        : { ...existing, ...patch };
      store.put(updated);
    };
    tx.oncomplete = () => resolve(updated);
    tx.onerror = () => reject(wrapStorageError(tx.error));
    tx.onabort = () => reject(wrapStorageError(tx.error));
  });
}

export async function replaceDocumentBytes(id, bytes, metaPatch = {}) {
  const db = await openDB();
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_META, STORE_BLOBS], "readwrite");
    const metaStore = tx.objectStore(STORE_META);
    const blobStore = tx.objectStore(STORE_BLOBS);
    const getReq = metaStore.get(id);
    let updated = null;
    getReq.onsuccess = () => {
      const existing = getReq.result;
      if (!existing) {
        tx.abort();
        return;
      }
      updated = {
        ...existing,
        ...metaPatch,
        size: data.byteLength,
        updatedAt: Date.now(),
      };
      metaStore.put(updated);
      blobStore.put({ id, bytes: data });
    };
    tx.oncomplete = () => {
      if (!updated) reject(new Error("Document not found"));
      else resolve(updated);
    };
    tx.onerror = () => reject(wrapStorageError(tx.error));
    tx.onabort = () => reject(wrapStorageError(tx.error || new Error("Document not found")));
  });
}

export async function deleteDocument(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_META, STORE_BLOBS], "readwrite");
    tx.objectStore(STORE_META).delete(id);
    tx.objectStore(STORE_BLOBS).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getStorageStats() {
  const docs = await listDocuments();
  const totalBytes = docs.reduce((acc, d) => acc + (d.size || 0), 0);
  let quota = null;
  let usage = null;
  if (navigator.storage?.estimate) {
    try {
      const est = await navigator.storage.estimate();
      quota = est.quota || null;
      usage = est.usage || null;
    } catch {
      // ignore
    }
  }
  return { count: docs.length, totalBytes, quota, usage };
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}
