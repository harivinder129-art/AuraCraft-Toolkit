/**
 * blobVault.js - Hybrid IndexedDB + Bounded LRU In-Memory Blob Store
 *
 * Offloads heavy generated image Blobs (HEIC conversions, PDF pages, edited outputs)
 * to IndexedDB so mobile browsers do not exhaust renderer/Blob memory on large batches,
 * while maintaining a bounded hot LRU cache and transparent in-memory fallback when
 * IndexedDB is unavailable or quota-limited.
 */

const DB_NAME = 'pictopdf_blob_vault_v1';
const STORE_NAME = 'blobs';
const TAB_SESSION_STORAGE_KEY = 'pictopdf_vault_tab_session';
const STALE_AGE_MS = 6 * 60 * 60 * 1000;

const SESSION_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function isMobileEnv() {
    return typeof navigator !== 'undefined' && (
        /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
        (navigator.maxTouchPoints > 1 && typeof window !== 'undefined' && window.innerWidth < 1024)
    );
}

function getHotBudget() {
    if (isMobileEnv()) {
        return { maxCount: 4, maxBytes: 24 * 1024 * 1024 };
    }
    return { maxCount: 12, maxBytes: 120 * 1024 * 1024 };
}

class BlobVaultStore {
    constructor() {
        this._dbPromise = null;
        this._idbDisabled = false;
        this._hotCache = new Map();     // key -> { blob, size }
        this._hotBytes = 0;
        this._persistedKeys = new Set();
        this._fallbackBlobs = new Map(); // key -> blob (when IDB unavailable or write fails)
        this._pendingWrites = new Map(); // key -> Promise<boolean>
        this._prevTabSessionId = null;

        try {
            if (typeof sessionStorage !== 'undefined') {
                this._prevTabSessionId = sessionStorage.getItem(TAB_SESSION_STORAGE_KEY);
                sessionStorage.setItem(TAB_SESSION_STORAGE_KEY, SESSION_ID);
            }
        } catch (_) { }
    }

    _openDb() {
        if (this._idbDisabled || typeof indexedDB === 'undefined') {
            return Promise.resolve(null);
        }
        if (this._dbPromise) return this._dbPromise;

        this._dbPromise = new Promise((resolve) => {
            let settled = false;
            const finish = (db) => {
                if (settled) return;
                settled = true;
                if (!db) this._idbDisabled = true;
                resolve(db);
            };

            const timeoutId = setTimeout(() => finish(null), 2000);

            try {
                const req = indexedDB.open(DB_NAME, 1);
                req.onupgradeneeded = (e) => {
                    const db = e.target.result;
                    if (!db.objectStoreNames.contains(STORE_NAME)) {
                        db.createObjectStore(STORE_NAME, { keyPath: 'key' });
                    }
                };
                req.onsuccess = (e) => {
                    clearTimeout(timeoutId);
                    const db = e.target.result;
                    db.onversionchange = () => {
                        try { db.close(); } catch (_) { }
                        this._dbPromise = null;
                    };
                    finish(db);
                };
                req.onerror = () => {
                    clearTimeout(timeoutId);
                    finish(null);
                };
                req.onblocked = () => {
                    clearTimeout(timeoutId);
                    finish(null);
                };
            } catch (_) {
                clearTimeout(timeoutId);
                finish(null);
            }
        });

        return this._dbPromise;
    }

    _touchHot(key, blob) {
        if (!key || !blob) return;
        const prev = this._hotCache.get(key);
        if (prev) {
            this._hotBytes -= prev.size;
            this._hotCache.delete(key);
        }
        const size = blob.size || 0;
        this._hotCache.set(key, { blob, size });
        this._hotBytes += size;
        this._trimHot();
    }

    _trimHot() {
        const { maxCount, maxBytes } = getHotBudget();
        if (this._hotCache.size <= maxCount && this._hotBytes <= maxBytes) return;

        for (const [key, entry] of this._hotCache.entries()) {
            if (this._hotCache.size <= maxCount && this._hotBytes <= maxBytes) break;
            // Only evict entries that are safely persisted in IndexedDB
            if (!this._persistedKeys.has(key)) continue;
            this._hotCache.delete(key);
            this._hotBytes = Math.max(0, this._hotBytes - entry.size);
        }
    }

    get pendingWriteCount() {
        return this._pendingWrites.size;
    }

    /**
     * Store a Blob in the bounded hot cache and persist asynchronously to IndexedDB.
     * Falls back transparently to in-memory storage if IndexedDB fails or quota overflows.
     */
    async put(key, blob) {
        if (!key || !blob) return;
        this._persistedKeys.delete(key);
        this._fallbackBlobs.delete(key);
        this._touchHot(key, blob);

        const writePromise = (async () => {
            const db = await this._openDb();
            if (!db) {
                this._fallbackBlobs.set(key, blob);
                return false;
            }

            // Convert File to plain Blob view to maximize cross-browser IDB compatibility
            const storableBlob = (typeof File !== 'undefined' && blob instanceof File)
                ? blob.slice(0, blob.size, blob.type)
                : blob;

            return await new Promise((resolve) => {
                try {
                    const tx = db.transaction(STORE_NAME, 'readwrite');
                    const store = tx.objectStore(STORE_NAME);
                    store.put({
                        key,
                        sessionId: SESSION_ID,
                        createdAt: Date.now(),
                        name: blob.name || '',
                        type: blob.type || 'image/jpeg',
                        blob: storableBlob
                    });
                    tx.oncomplete = () => {
                        this._persistedKeys.add(key);
                        this._fallbackBlobs.delete(key);
                        this._trimHot();
                        resolve(true);
                    };
                    tx.onerror = () => {
                        this._fallbackBlobs.set(key, blob);
                        resolve(false);
                    };
                    tx.onabort = () => {
                        this._fallbackBlobs.set(key, blob);
                        resolve(false);
                    };
                } catch (_) {
                    this._fallbackBlobs.set(key, blob);
                    resolve(false);
                }
            });
        })();

        this._pendingWrites.set(key, writePromise);
        try {
            await writePromise;
        } finally {
            if (this._pendingWrites.get(key) === writePromise) {
                this._pendingWrites.delete(key);
            }
        }
    }

    async get(key) {
        if (!key) return null;

        const hot = this._hotCache.get(key);
        if (hot) {
            this._touchHot(key, hot.blob);
            return hot.blob;
        }

        const fb = this._fallbackBlobs.get(key);
        if (fb) {
            return fb;
        }

        const pending = this._pendingWrites.get(key);
        if (pending) {
            try { await pending; } catch (_) { }
            const afterHot = this._hotCache.get(key);
            if (afterHot) return afterHot.blob;
            const afterFb = this._fallbackBlobs.get(key);
            if (afterFb) return afterFb;
        }

        const db = await this._openDb();
        if (!db) return null;

        return await new Promise((resolve) => {
            try {
                const tx = db.transaction(STORE_NAME, 'readonly');
                const req = tx.objectStore(STORE_NAME).get(key);
                req.onsuccess = () => {
                    const rec = req.result;
                    if (rec && rec.blob) {
                        let resolvedBlob = rec.blob;
                        if (rec.name && typeof File !== 'undefined' && !(resolvedBlob instanceof File)) {
                            try {
                                resolvedBlob = new File([resolvedBlob], rec.name, {
                                    type: rec.type || resolvedBlob.type || 'image/jpeg'
                                });
                            } catch (_) { }
                        }
                        this._persistedKeys.add(key);
                        this._touchHot(key, resolvedBlob);
                        resolve(resolvedBlob);
                    } else {
                        resolve(null);
                    }
                };
                req.onerror = () => resolve(null);
            } catch (_) {
                resolve(null);
            }
        });
    }

    async delete(key) {
        if (!key) return;
        const hot = this._hotCache.get(key);
        if (hot) {
            this._hotBytes = Math.max(0, this._hotBytes - hot.size);
            this._hotCache.delete(key);
        }
        this._fallbackBlobs.delete(key);
        this._persistedKeys.delete(key);

        const db = await this._openDb();
        if (!db) return;

        try {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).delete(key);
        } catch (_) { }
    }

    async cleanupStaleRecords() {
        const db = await this._openDb();
        if (!db) return;

        const prevSession = this._prevTabSessionId;
        this._prevTabSessionId = null;
        const cutoff = Date.now() - STALE_AGE_MS;

        try {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            const req = store.openCursor();
            req.onsuccess = (e) => {
                const cursor = e.target.result;
                if (!cursor) return;
                const val = cursor.value;
                const isPrevSameTab = Boolean(prevSession && val && val.sessionId === prevSession);
                const isExpired = Boolean(val && val.sessionId !== SESSION_ID && (val.createdAt || 0) < cutoff);
                if (isPrevSameTab || isExpired) {
                    try { cursor.delete(); } catch (_) { }
                }
                cursor.continue();
            };
        } catch (_) { }
    }
}

export const blobVault = new BlobVaultStore();
