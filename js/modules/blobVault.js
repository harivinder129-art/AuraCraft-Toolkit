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
const CLOSED_SESSIONS_STORAGE_KEY = 'pictopdf_closed_vault_sessions_v1';
const STALE_AGE_MS = 6 * 60 * 60 * 1000;

const SESSION_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function readClosedSessions() {
    try {
        if (typeof localStorage === 'undefined') return [];
        const raw = localStorage.getItem(CLOSED_SESSIONS_STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter(id => typeof id === 'string' && id) : [];
    } catch (_) {
        return [];
    }
}

function writeClosedSessions(ids) {
    try {
        if (typeof localStorage === 'undefined') return;
        const trimmed = ids.slice(-24);
        if (trimmed.length === 0) {
            localStorage.removeItem(CLOSED_SESSIONS_STORAGE_KEY);
        } else {
            localStorage.setItem(CLOSED_SESSIONS_STORAGE_KEY, JSON.stringify(trimmed));
        }
    } catch (_) { }
}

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

function isStaleDbError(err) {
    if (!err) return false;
    const name = String(err.name || '');
    const msg = String(err.message || '');
    return (
        name === 'InvalidStateError' ||
        name === 'TransactionInactiveError' ||
        /closing|closed|not open|connection/i.test(msg)
    );
}

export class BlobVaultStore {
    constructor() {
        this._dbPromise = null;
        this._dbInstance = null;
        this._idbDisabled = false;
        this._hotCache = new Map();      // key -> { blob, size }
        this._hotBytes = 0;
        this._persistedKeys = new Set();
        this._fallbackBlobs = new Map(); // key -> { blob, size } (only when IDB unavailable or write fails)
        this._fallbackBytes = 0;
        this._pendingWrites = new Map(); // key -> Promise<boolean>
        this._inflightGets = new Map();  // key -> Promise<Blob|null>
        this._pendingBytes = 0;
        this._writeQueue = [];
        this._drainPromise = null;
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

    _invalidateDb(expectedDb = null) {
        if (!expectedDb || this._dbInstance === expectedDb || this._dbInstance === null) {
            this._dbPromise = null;
            this._dbInstance = null;
        }
    }

    async ensureConnection() {
        if (this._idbDisabled) return null;
        const db = await this._openDb();
        if (!db) return null;
        try {
            // Verify handle was not silently closed while tab slept in background
            const tx = db.transaction(STORE_NAME, 'readonly');
            if (typeof tx.abort === 'function') {
                try { tx.abort(); } catch (_) { }
            }
            return db;
        } catch (err) {
            if (isStaleDbError(err)) {
                this._invalidateDb(db);
                return await this._openDb();
            }
            return db;
        }
    }

    _openDb() {
        if (this._idbDisabled || typeof indexedDB === 'undefined') {
            this._idbDisabled = true;
            return Promise.resolve(null);
        }
        if (this._dbPromise) return this._dbPromise;

        const openPromise = new Promise((resolve) => {
            let settled = false;
            const finish = (db) => {
                if (settled) return;
                settled = true;
                if (!db) {
                    if (this._dbPromise === openPromise) {
                        this._dbPromise = null;
                        this._dbInstance = null;
                    }
                    this._idbDisabled = true;
                } else if (this._dbPromise === openPromise) {
                    this._dbInstance = db;
                }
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
                        this._invalidateDb(db);
                    };
                    db.onclose = () => {
                        this._invalidateDb(db);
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

        this._dbPromise = openPromise;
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

    get pendingWriteBytes() {
        return this._pendingBytes;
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
            pendingWrites: this._pendingWrites.size,
            pendingBytes: this._pendingBytes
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
                tx.oncomplete = () => resolve({ ok: true, isQuota: false, staleDb: false });
                tx.onerror = () => {
                    const err = tx.error || putErr;
                    resolve({ ok: false, isQuota: isQuotaError(err), staleDb: isStaleDbError(err) });
                };
                tx.onabort = () => {
                    const err = tx.error || putErr;
                    resolve({ ok: false, isQuota: isQuotaError(err), staleDb: isStaleDbError(err) });
                };
            } catch (err) {
                resolve({ ok: false, isQuota: isQuotaError(err), staleDb: isStaleDbError(err) });
            }
        });
    }

    _writeRecordsBatchToDb(db, entries) {
        return new Promise((resolve) => {
            try {
                const tx = db.transaction(STORE_NAME, 'readwrite');
                const store = tx.objectStore(STORE_NAME);
                const now = Date.now();
                let putErr = null;
                for (let i = 0; i < entries.length; i++) {
                    const { key, blob } = entries[i];
                    const storableBlob = (typeof File !== 'undefined' && blob instanceof File && typeof blob.slice === 'function')
                        ? blob.slice(0, blob.size, blob.type)
                        : blob;
                    const req = store.put({
                        key,
                        sessionId: SESSION_ID,
                        createdAt: now,
                        name: blob.name || '',
                        type: blob.type || 'image/jpeg',
                        blob: storableBlob
                    });
                    req.onerror = () => {
                        if (!putErr && req.error) putErr = req.error;
                    };
                }
                tx.oncomplete = () => resolve({ ok: true, isQuota: false, staleDb: false });
                tx.onerror = () => {
                    const err = tx.error || putErr;
                    resolve({ ok: false, isQuota: isQuotaError(err), staleDb: isStaleDbError(err) });
                };
                tx.onabort = () => {
                    const err = tx.error || putErr;
                    resolve({ ok: false, isQuota: isQuotaError(err), staleDb: isStaleDbError(err) });
                };
            } catch (err) {
                resolve({ ok: false, isQuota: isQuotaError(err), staleDb: isStaleDbError(err) });
            }
        });
    }

    _scheduleWriteDrain() {
        if (this._drainPromise) return this._drainPromise;
        this._drainPromise = Promise.resolve()
            .then(() => this._drainWriteQueue())
            .finally(() => {
                this._drainPromise = null;
                if (this._writeQueue.length > 0) {
                    this._scheduleWriteDrain();
                }
            });
        return this._drainPromise;
    }

    async _drainWriteQueue() {
        const CHUNK_SIZE = 12;
        while (this._writeQueue.length > 0) {
            const chunk = this._writeQueue.splice(0, CHUNK_SIZE);
            const active = [];
            for (let i = 0; i < chunk.length; i++) {
                const entry = chunk[i];
                if (this._writeTokens.get(entry.key) === entry.token) {
                    active.push(entry);
                } else {
                    entry.resolve(false);
                }
            }
            if (active.length === 0) continue;

            let activeDb = await this._openDb();
            if (!activeDb) {
                for (let i = 0; i < active.length; i++) {
                    const entry = active[i];
                    if (this._writeTokens.get(entry.key) === entry.token) {
                        this._setFallback(entry.key, entry.blob);
                    }
                    entry.resolve(false);
                }
                continue;
            }

            const writeChunk = (targetDb, items) => items.length === 1
                ? this._writeRecordToDb(targetDb, items[0].key, items[0].blob)
                : this._writeRecordsBatchToDb(targetDb, items);

            let stillCurrent = active.filter(e => this._writeTokens.get(e.key) === e.token);
            for (let i = 0; i < active.length; i++) {
                if (this._writeTokens.get(active[i].key) !== active[i].token) {
                    active[i].resolve(false);
                }
            }
            if (stillCurrent.length === 0) continue;

            let result = await writeChunk(activeDb, stillCurrent);
            if (!result.ok && result.staleDb) {
                this._invalidateDb(activeDb);
                activeDb = await this._openDb();
                stillCurrent = stillCurrent.filter(e => {
                    if (this._writeTokens.get(e.key) === e.token) return true;
                    e.resolve(false);
                    return false;
                });
                if (stillCurrent.length === 0) continue;
                if (activeDb) {
                    result = await writeChunk(activeDb, stillCurrent);
                }
            }
            if (!result.ok && result.isQuota) {
                await this.cleanupStaleRecords();
                stillCurrent = stillCurrent.filter(e => {
                    if (this._writeTokens.get(e.key) === e.token) return true;
                    e.resolve(false);
                    return false;
                });
                if (stillCurrent.length === 0) continue;
                if (activeDb) {
                    result = await writeChunk(activeDb, stillCurrent);
                }
            }

            for (let i = 0; i < stillCurrent.length; i++) {
                const entry = stillCurrent[i];
                if (this._writeTokens.get(entry.key) !== entry.token) {
                    entry.resolve(false);
                    continue;
                }
                if (result.ok) {
                    this._persistedKeys.add(entry.key);
                    this._deleteFallback(entry.key);
                    entry.resolve(true);
                } else {
                    this._setFallback(entry.key, entry.blob);
                    if (result.isQuota) {
                        this._quotaExceeded = true;
                        this._notifyStorageWarning('quota');
                    }
                    entry.resolve(false);
                }
            }
            this._trimHot();
        }
    }

    /**
     * Store a Blob in the bounded hot cache and persist via coalesced IndexedDB transactions.
     * Automatically purges stale records once on QuotaExceededError before falling back.
     */
    async put(key, blob) {
        if (!key || !blob) return;
        const token = (this._writeTokens.get(key) || 0) + 1;
        this._writeTokens.set(key, token);

        const size = blob.size || 0;
        this._persistedKeys.delete(key);
        this._deleteFallback(key);
        this._touchHot(key, blob);

        this._pendingBytes += size;
        let resolveWrite;
        const writePromise = new Promise((resolve) => {
            resolveWrite = resolve;
        });

        this._writeQueue.push({ key, blob, size, token, resolve: resolveWrite });
        this._pendingWrites.set(key, writePromise);
        this._scheduleWriteDrain();

        try {
            await writePromise;
        } finally {
            this._pendingBytes = Math.max(0, this._pendingBytes - size);
            if (this._pendingWrites.get(key) === writePromise) {
                this._pendingWrites.delete(key);
                this._trimHot();
            }
        }
    }

    _readRecordFromDb(db, key) {
        return new Promise((resolve) => {
            let settled = false;
            const finish = (res) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeoutId);
                resolve(res);
            };
            const timeoutId = setTimeout(() => finish({ ok: false, blob: null, staleDb: true }), 2500);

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
                        finish({ ok: true, blob: resolvedBlob, staleDb: false });
                    } else {
                        finish({ ok: true, blob: null, staleDb: false });
                    }
                };
                req.onerror = () => finish({ ok: false, blob: null, staleDb: isStaleDbError(req.error) });
                tx.onerror = () => finish({ ok: false, blob: null, staleDb: isStaleDbError(tx.error || req.error) });
                tx.onabort = () => finish({ ok: false, blob: null, staleDb: isStaleDbError(tx.error || req.error) });
            } catch (err) {
                finish({ ok: false, blob: null, staleDb: isStaleDbError(err) });
            }
        });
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

        if (this._inflightGets.has(key)) {
            return await this._inflightGets.get(key);
        }

        const getPromise = (async () => {
            let db = await this._openDb();
            if (!db) return null;

            let res = await this._readRecordFromDb(db, key);
            if (!res.ok && res.staleDb) {
                this._invalidateDb(db);
                db = await this._openDb();
                if (db) {
                    res = await this._readRecordFromDb(db, key);
                }
            }

            if (res.ok && res.blob) {
                this._persistedKeys.add(key);
                this._touchHot(key, res.blob);
                return res.blob;
            }
            return null;
        })();

        this._inflightGets.set(key, getPromise);
        try {
            return await getPromise;
        } finally {
            if (this._inflightGets.get(key) === getPromise) {
                this._inflightGets.delete(key);
            }
        }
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

    async _deleteMatchingFromDb(shouldDelete) {
        const db = await this._openDb();
        if (!db) return { deletedCount: 0, scannedCount: 0, completed: false };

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
                    if (shouldDelete(cursor.value)) {
                        try {
                            cursor.delete();
                            deletedCount++;
                        } catch (_) { }
                    }
                    cursor.continue();
                };
                tx.oncomplete = () => resolve({ deletedCount, scannedCount, completed: true });
                tx.onerror = () => resolve({ deletedCount, scannedCount, completed: false });
                tx.onabort = () => resolve({ deletedCount, scannedCount, completed: false });
            } catch (_) {
                resolve({ deletedCount, scannedCount, completed: false });
            }
        });
    }

    async cleanupStaleRecords({ maxAgeMs = STALE_AGE_MS } = {}) {
        const prevSession = this._prevTabSessionId;
        this._prevTabSessionId = null;
        const closedSet = new Set(readClosedSessions());
        const cutoff = Date.now() - maxAgeMs;

        const result = await this._deleteMatchingFromDb((val) => {
            if (!val) return false;
            const isPrevSameTab = Boolean(prevSession && val.sessionId === prevSession);
            const isClosedSession = Boolean(val.sessionId && val.sessionId !== SESSION_ID && closedSet.has(val.sessionId));
            const isExpired = Boolean(val.sessionId !== SESSION_ID && (val.createdAt || 0) < cutoff);
            return isPrevSameTab || isClosedSession || isExpired;
        });

        if (result.completed && closedSet.size > 0) {
            const remaining = readClosedSessions().filter(id => id === SESSION_ID || !closedSet.has(id));
            writeClosedSessions(remaining);
        }
        return { deletedCount: result.deletedCount, scannedCount: result.scannedCount };
    }

    clearSessionOnExit() {
        for (const key of this._pendingWrites.keys()) {
            this._writeTokens.set(key, (this._writeTokens.get(key) || 0) + 1);
        }
        while (this._writeQueue.length > 0) {
            const entry = this._writeQueue.shift();
            if (entry && typeof entry.resolve === 'function') {
                entry.resolve(false);
            }
        }
        this._pendingWrites.clear();
        this._pendingBytes = 0;
        this._hotCache.clear();
        this._hotBytes = 0;
        this._fallbackBlobs.clear();
        this._fallbackBytes = 0;
        this._persistedKeys.clear();

        // Persist closed marker synchronously so even abrupt process termination cleans IDB on next launch
        const closed = readClosedSessions();
        if (!closed.includes(SESSION_ID)) {
            closed.push(SESSION_ID);
            writeClosedSessions(closed);
        }

        const prevSession = this._prevTabSessionId;
        return this._deleteMatchingFromDb((val) => {
            if (!val) return false;
            return val.sessionId === SESSION_ID || Boolean(prevSession && val.sessionId === prevSession);
        }).catch(() => ({ deletedCount: 0, scannedCount: 0 }));
    }
}

export const blobVault = new BlobVaultStore();
