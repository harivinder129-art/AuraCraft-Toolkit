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

function isQuotaError(err) {
    if (!err) return false;
    const name = String(err.name || '');
    const msg = String(err.message || '');
    return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' || /quota/i.test(msg);
}

export class BlobVaultStore {
    constructor() {
        this._dbPromise = null;
        this._idbDisabled = false;
        this._hotCache = new Map();      // key -> { blob, size }
        this._hotBytes = 0;
        this._persistedKeys = new Set();
        this._fallbackBlobs = new Map(); // key -> { blob, size } (only when IDB unavailable or write fails)
        this._fallbackBytes = 0;
        this._pendingWrites = new Map(); // key -> Promise<boolean>
        this._writeTokens = new Map();   // key -> monotonic write version token
        this._prevTabSessionId = null;
        this._quotaExceeded = false;
        this._warnedQuota = false;
        this._storageWarningHandler = null;

        try {
            if (typeof sessionStorage !== 'undefined') {
                this._prevTabSessionId = sessionStorage.getItem(TAB_SESSION_STORAGE_KEY);
                sessionStorage.setItem(TAB_SESSION_STORAGE_KEY, SESSION_ID);
            }
        } catch (_) { }
    }

    setStorageWarningHandler(handler) {
        this._storageWarningHandler = typeof handler === 'function' ? handler : null;
    }

    _notifyStorageWarning(reason) {
        if (this._warnedQuota || !this._storageWarningHandler) return;
        this._warnedQuota = true;
        try {
            this._storageWarningHandler({ reason, health: this.getStorageHealth() });
        } catch (_) { }
    }

    _removeFromHot(key) {
        const prev = this._hotCache.get(key);
        if (!prev) return;
        this._hotBytes = Math.max(0, this._hotBytes - prev.size);
        this._hotCache.delete(key);
    }

    _setFallback(key, blob) {
        this._removeFromHot(key);
        this._persistedKeys.delete(key);
        const prev = this._fallbackBlobs.get(key);
        if (prev) {
            this._fallbackBytes = Math.max(0, this._fallbackBytes - prev.size);
            this._fallbackBlobs.delete(key);
        }
        const size = blob && blob.size ? blob.size : 0;
        this._fallbackBlobs.set(key, { blob, size });
        this._fallbackBytes += size;
    }

    _deleteFallback(key) {
        const prev = this._fallbackBlobs.get(key);
        if (!prev) return;
        this._fallbackBytes = Math.max(0, this._fallbackBytes - prev.size);
        this._fallbackBlobs.delete(key);
    }

    _openDb() {
        if (this._idbDisabled || typeof indexedDB === 'undefined') {
            this._idbDisabled = true;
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
        this._removeFromHot(key);
        const size = blob.size || 0;
        this._hotCache.set(key, { blob, size });
        this._hotBytes += size;
        this._trimHot();
    }

    _trimHot() {
        const { maxCount, maxBytes } = getHotBudget();
        if (this._hotCache.size <= maxCount && this._hotBytes <= maxBytes) return;

        for (const [key] of this._hotCache.entries()) {
            if (this._hotCache.size <= maxCount && this._hotBytes <= maxBytes) break;
            // Evict entries safely persisted in IDB or redundant non-pending stale entries
            if (!this._persistedKeys.has(key) && this._pendingWrites.has(key)) continue;
            this._removeFromHot(key);
        }
    }

    get pendingWriteCount() {
        return this._pendingWrites.size;
    }

    getStorageHealth() {
        return {
            mode: this._idbDisabled ? 'memory-fallback' : 'indexeddb',
            quotaExceeded: this._quotaExceeded,
            hotCount: this._hotCache.size,
            hotBytes: this._hotBytes,
            fallbackCount: this._fallbackBlobs.size,
            fallbackBytes: this._fallbackBytes,
            persistedCount: this._persistedKeys.size,
            pendingWrites: this._pendingWrites.size
        };
    }

    async getStorageEstimate() {
        try {
            if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.estimate === 'function') {
                return await navigator.storage.estimate();
            }
        } catch (_) { }
        return null;
    }

    async requestPersistentStorage({ onlyStandalone = true } = {}) {
        try {
            if (typeof navigator === 'undefined' || !navigator.storage) return false;
            if (typeof navigator.storage.persisted === 'function') {
                const already = await navigator.storage.persisted();
                if (already) return true;
            }
            if (onlyStandalone && typeof window !== 'undefined') {
                const isStandalone = Boolean(
                    (typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches) ||
                    navigator.standalone === true
                );
                if (!isStandalone) return false;
            }
            if (typeof navigator.storage.persist === 'function') {
                return await navigator.storage.persist();
            }
        } catch (_) { }
        return false;
    }

    _writeRecordToDb(db, key, blob) {
        const storableBlob = (typeof File !== 'undefined' && blob instanceof File && typeof blob.slice === 'function')
            ? blob.slice(0, blob.size, blob.type)
            : blob;

        return new Promise((resolve) => {
            try {
                const tx = db.transaction(STORE_NAME, 'readwrite');
                const store = tx.objectStore(STORE_NAME);
                const req = store.put({
                    key,
                    sessionId: SESSION_ID,
                    createdAt: Date.now(),
                    name: blob.name || '',
                    type: blob.type || 'image/jpeg',
                    blob: storableBlob
                });
                let putErr = null;
                req.onerror = () => {
                    putErr = req.error || null;
                };
                tx.oncomplete = () => resolve({ ok: true, isQuota: false });
                tx.onerror = () => {
                    const err = tx.error || putErr;
                    resolve({ ok: false, isQuota: isQuotaError(err) });
                };
                tx.onabort = () => {
                    const err = tx.error || putErr;
                    resolve({ ok: false, isQuota: isQuotaError(err) });
                };
            } catch (err) {
                resolve({ ok: false, isQuota: isQuotaError(err) });
            }
        });
    }

    /**
     * Store a Blob in the bounded hot cache and persist asynchronously to IndexedDB.
     * Automatically purges stale records once on QuotaExceededError before falling back.
     */
    async put(key, blob) {
        if (!key || !blob) return;
        const token = (this._writeTokens.get(key) || 0) + 1;
        this._writeTokens.set(key, token);
        const isCurrentWrite = () => this._writeTokens.get(key) === token;

        this._persistedKeys.delete(key);
        this._deleteFallback(key);
        this._touchHot(key, blob);

        const writePromise = (async () => {
            const db = await this._openDb();
            if (!isCurrentWrite()) return false;
            if (!db) {
                this._setFallback(key, blob);
                return false;
            }

            let result = await this._writeRecordToDb(db, key, blob);
            if (!isCurrentWrite()) return false;
            if (!result.ok && result.isQuota) {
                await this.cleanupStaleRecords();
                if (!isCurrentWrite()) return false;
                result = await this._writeRecordToDb(db, key, blob);
            }
            if (!isCurrentWrite()) return false;

            if (result.ok) {
                this._persistedKeys.add(key);
                this._deleteFallback(key);
                this._trimHot();
                return true;
            }

            this._setFallback(key, blob);
            if (result.isQuota) {
                this._quotaExceeded = true;
                this._notifyStorageWarning('quota');
            }
            return false;
        })();

        this._pendingWrites.set(key, writePromise);
        try {
            await writePromise;
        } finally {
            if (this._pendingWrites.get(key) === writePromise) {
                this._pendingWrites.delete(key);
                this._trimHot();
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
            return fb.blob;
        }

        const pending = this._pendingWrites.get(key);
        if (pending) {
            try { await pending; } catch (_) { }
            const afterHot = this._hotCache.get(key);
            if (afterHot) return afterHot.blob;
            const afterFb = this._fallbackBlobs.get(key);
            if (afterFb) return afterFb.blob;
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
        this._writeTokens.set(key, (this._writeTokens.get(key) || 0) + 1);
        this._removeFromHot(key);
        this._deleteFallback(key);
        this._persistedKeys.delete(key);

        const db = await this._openDb();
        if (!db) return;

        return await new Promise((resolve) => {
            try {
                const tx = db.transaction(STORE_NAME, 'readwrite');
                tx.objectStore(STORE_NAME).delete(key);
                tx.oncomplete = () => resolve();
                tx.onerror = () => resolve();
                tx.onabort = () => resolve();
            } catch (_) {
                resolve();
            }
        });
    }

    async cleanupStaleRecords({ maxAgeMs = STALE_AGE_MS } = {}) {
        const db = await this._openDb();
        if (!db) return { deletedCount: 0, scannedCount: 0 };

        const prevSession = this._prevTabSessionId;
        this._prevTabSessionId = null;
        const cutoff = Date.now() - maxAgeMs;

        return await new Promise((resolve) => {
            let deletedCount = 0;
            let scannedCount = 0;
            try {
                const tx = db.transaction(STORE_NAME, 'readwrite');
                const store = tx.objectStore(STORE_NAME);
                const req = store.openCursor();
                req.onsuccess = (e) => {
                    const cursor = e.target.result;
                    if (!cursor) return;
                    scannedCount++;
                    const val = cursor.value;
                    const isPrevSameTab = Boolean(prevSession && val && val.sessionId === prevSession);
                    const isExpired = Boolean(val && val.sessionId !== SESSION_ID && (val.createdAt || 0) < cutoff);
                    if (isPrevSameTab || isExpired) {
                        try {
                            cursor.delete();
                            deletedCount++;
                        } catch (_) { }
                    }
                    cursor.continue();
                };
                tx.oncomplete = () => resolve({ deletedCount, scannedCount });
                tx.onerror = () => resolve({ deletedCount, scannedCount });
                tx.onabort = () => resolve({ deletedCount, scannedCount });
            } catch (_) {
                resolve({ deletedCount, scannedCount });
            }
        });
    }
}

export const blobVault = new BlobVaultStore();
