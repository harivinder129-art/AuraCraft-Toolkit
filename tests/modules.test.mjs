import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { STATE, PAGE_PRESETS, MARGIN_SIZES } from '../js/modules/state.js?v=92';
import { BlobVaultStore } from '../js/modules/blobVault.js?v=90';
import {
    formatFileSize,
    getCustomBaseFilename,
    hasFiles,
    getFastImageDimensions,
    prewarmFileBitmap,
    initGlobalRangeTouchGuard
} from '../js/modules/mediaHelpers.js?v=99';
import {
    getPageDimensionsAndImageBounds,
    getQualityCacheBucketKey,
    evictQualityCacheBucket,
    clearQualityCacheForFile,
    clearAllCompressionCaches,
    getFileSizeFingerprint,
    qualityRatioCache
} from '../js/modules/compression.js?v=99';

test('PAGE_PRESETS and MARGIN_SIZES expose expected point geometry', () => {
    assert.deepEqual(PAGE_PRESETS.a4, { name: 'A4', width: 595.28, height: 841.89 });
    assert.deepEqual(PAGE_PRESETS.letter, { name: 'US Letter', width: 612, height: 792 });
    assert.equal(MARGIN_SIZES.none, 0);
    assert.equal(MARGIN_SIZES.thin, 36);
    assert.equal(MARGIN_SIZES.normal, 72);
});

test('formatFileSize formats zero, bytes, KB, and MB accurately', () => {
    assert.equal(formatFileSize(0), '0 Bytes');
    assert.equal(formatFileSize(512), '512 Bytes');
    assert.equal(formatFileSize(1024), '1 KB');
    assert.equal(formatFileSize(1536), '1.5 KB');
    assert.equal(formatFileSize(2 * 1024 * 1024), '2 MB');
});

test('getCustomBaseFilename strips extensions and invalid filename characters', () => {
    const prev = STATE.settings.outputFilename;
    try {
        STATE.settings.outputFilename = '';
        assert.equal(getCustomBaseFilename('pictopdf_compiled'), 'pictopdf_compiled');

        STATE.settings.outputFilename = '  Q4: Report/Draft?.pdf  ';
        assert.equal(getCustomBaseFilename('fallback'), 'Q4 ReportDraft');

        STATE.settings.outputFilename = '///:::***.zip';
        assert.equal(getCustomBaseFilename('fallback'), 'fallback');
    } finally {
        STATE.settings.outputFilename = prev;
    }
});

test('hasFiles detects standard browser File drag payloads', () => {
    assert.equal(hasFiles(null), false);
    assert.equal(hasFiles(['text/plain']), false);
    assert.equal(hasFiles(['text/plain', 'Files']), true);
    assert.equal(hasFiles(['application/x-moz-file']), true);
});

test('getFastImageDimensions extracts width and height from JPEG SOF0 binary header', async () => {
    // Minimal valid JPEG SOI + SOF0 segment encoding height=480 (0x01E0), width=640 (0x0280)
    const jpegHeader = new Uint8Array([
        0xFF, 0xD8,             // SOI
        0xFF, 0xC0,             // SOF0 marker
        0x00, 0x0B,             // segment length (11 bytes)
        0x08,                   // precision
        0x01, 0xE0,             // height = 480
        0x02, 0x80,             // width = 640
        0x01, 0x01, 0x11, 0x00  // component info
    ]);
    const blob = new Blob([jpegHeader], { type: 'image/jpeg' });
    const dims = await getFastImageDimensions(blob);
    assert.deepEqual(dims, { width: 640, height: 480 });
});

test('getPageDimensionsAndImageBounds computes original, portrait, landscape, fit, fill, and stretch bounds', () => {
    const origNoMargin = getPageDimensionsAndImageBounds(1200, 800, 'original', 'auto', 'none', 'fit');
    assert.equal(origNoMargin.pageW, 595.28);
    assert.ok(Math.abs(origNoMargin.pageH - 595.28 * (800 / 1200)) < 1e-6);
    assert.equal(origNoMargin.imgX, 0);
    assert.equal(origNoMargin.imgY, 0);
    assert.equal(origNoMargin.imgW, origNoMargin.pageW);
    assert.equal(origNoMargin.imgH, origNoMargin.pageH);

    // Auto orientation selects portrait when height > width on A4 with thin margin (36pt)
    const a4Fit = getPageDimensionsAndImageBounds(1000, 2000, 'a4', 'auto', 'thin', 'fit');
    assert.equal(a4Fit.pageW, PAGE_PRESETS.a4.width);
    assert.equal(a4Fit.pageH, PAGE_PRESETS.a4.height);
    const printableH = PAGE_PRESETS.a4.height - 72;
    assert.ok(Math.abs(a4Fit.imgH - printableH) < 1e-6);
    assert.ok(Math.abs(a4Fit.imgW - printableH * 0.5) < 1e-6);
    assert.ok(a4Fit.imgX > 36);
    assert.equal(a4Fit.imgY, 36);

    // Auto orientation selects landscape when width >= height on US Letter with fill
    const letterFill = getPageDimensionsAndImageBounds(2000, 1000, 'letter', 'auto', 'none', 'fill');
    assert.equal(letterFill.pageW, PAGE_PRESETS.letter.height);
    assert.equal(letterFill.pageH, PAGE_PRESETS.letter.width);
    assert.equal(letterFill.imgH, letterFill.pageH);
    assert.equal(letterFill.imgW, 1224);

    // Original page size with thin margins inset proportionally
    const origThin = getPageDimensionsAndImageBounds(1000, 1000, 'original', 'auto', 'thin', 'fit');
    assert.equal(origThin.imgX, 36);
    assert.equal(origThin.imgW, origThin.pageW - 72);
    assert.equal(origThin.imgH, origThin.pageW - 72);

    // Stretch fills printable bounds exactly
    const letterStretch = getPageDimensionsAndImageBounds(800, 1600, 'letter', 'portrait', 'normal', 'stretch');
    assert.equal(letterStretch.imgX, 72);
    assert.equal(letterStretch.imgY, 72);
    assert.equal(letterStretch.imgW, PAGE_PRESETS.letter.width - 144);
    assert.equal(letterStretch.imgH, PAGE_PRESETS.letter.height - 144);
});

test('quality cache bucket helpers key, evict, and fingerprint edits accurately', () => {
    const fileObj = {
        id: 'file-42',
        editCount: 2,
        quality: 85,
        previewUrl: 'blob:mock-preview',
        pageSizeOverride: 'a4',
        marginOverride: 'thin'
    };

    const key = getQualityCacheBucketKey(fileObj);
    assert.equal(key, 'file-42:2');

    qualityRatioCache.set(key, new Map([[85, { blob: null, url: 'blob:dummy' }]]));
    qualityRatioCache.set('file-42:1', new Map([[100, { blob: null, url: 'blob:old' }]]));
    assert.equal(qualityRatioCache.has('file-42:2'), true);

    clearQualityCacheForFile(fileObj);
    assert.equal(qualityRatioCache.has('file-42:2'), false);
    assert.equal(qualityRatioCache.has('file-42:1'), false);

    evictQualityCacheBucket('nonexistent-bucket');
    const fp1 = getFileSizeFingerprint(fileObj);
    fileObj.quality = 70;
    const fp2 = getFileSizeFingerprint(fileObj);
    assert.notEqual(fp1, fp2);
});

test('BlobVaultStore avoids hot+fallback memory duplication and deletes cleanly when IndexedDB is unavailable', async () => {
    const store = new BlobVaultStore();
    const b1 = new Blob([new Uint8Array(1024)], { type: 'image/jpeg' });
    const b2 = new Blob([new Uint8Array(2048)], { type: 'image/png' });

    await store.put('img-1', b1);
    await store.put('img-2', b2);

    const healthAfterPut = store.getStorageHealth();
    assert.equal(healthAfterPut.mode, 'memory-fallback');
    assert.equal(healthAfterPut.hotCount, 0);
    assert.equal(healthAfterPut.hotBytes, 0);
    assert.equal(healthAfterPut.fallbackCount, 2);
    assert.equal(healthAfterPut.fallbackBytes, 3072);

    const fetched = await store.get('img-1');
    assert.equal(fetched.size, 1024);

    await store.delete('img-1');
    const healthAfterDelete = store.getStorageHealth();
    assert.equal(healthAfterDelete.fallbackCount, 1);
    assert.equal(healthAfterDelete.fallbackBytes, 2048);
    assert.equal(await store.get('img-1'), null);
});

test('BlobVaultStore triggers single storage warning on QuotaExceededError after cleanup retry', async () => {
    const store = new BlobVaultStore();
    const warnings = [];
    store.setStorageWarningHandler((payload) => warnings.push(payload));

    let writeAttempts = 0;
    let cleanedUp = 0;
    store._openDb = async () => ({ mockDb: true });
    store.cleanupStaleRecords = async () => {
        cleanedUp++;
        return { deletedCount: 2, scannedCount: 5 };
    };
    store._writeRecordToDb = async () => {
        writeAttempts++;
        return { ok: false, isQuota: true };
    };

    const blob = new Blob([new Uint8Array(4096)], { type: 'image/jpeg' });
    await store.put('heavy-1', blob);
    await store.put('heavy-2', blob);

    // Each put tries write -> cleanup -> retry (2 writes * 2 puts = 4), while warning fires only once
    assert.equal(cleanedUp, 2);
    assert.equal(writeAttempts, 4);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].reason, 'quota');
    assert.equal(store.getStorageHealth().quotaExceeded, true);
    assert.equal(store.getStorageHealth().hotCount, 0);
    assert.equal(store.getStorageHealth().fallbackCount, 2);
});

test('BlobVaultStore.clearSessionOnExit clears RAM caches, marks closed session, and clearAllCompressionCaches revokes all URLs', async () => {
    const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const memStorage = new Map();
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        writable: true,
        value: {
            getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
            setItem: (k, v) => memStorage.set(k, String(v)),
            removeItem: (k) => memStorage.delete(k)
        }
    });
    try {
        const store = new BlobVaultStore();
        let deletedSessionRecords = 0;
        store._deleteMatchingFromDb = async (predicate) => {
            const matched = predicate({ key: 'cur-1', sessionId: 'other-tab', createdAt: Date.now() });
            assert.equal(matched, false);
            deletedSessionRecords++;
            return { deletedCount: 1, scannedCount: 1, completed: true };
        };

        await store.put('temp-1', new Blob([new Uint8Array(512)], { type: 'image/jpeg' }));
        assert.equal(store.getStorageHealth().fallbackCount, 1);

        await store.clearSessionOnExit();
        const health = store.getStorageHealth();
        assert.equal(health.hotCount, 0);
        assert.equal(health.fallbackCount, 0);
        assert.equal(health.persistedCount, 0);
        assert.equal(deletedSessionRecords, 1);
        const closed = JSON.parse(globalThis.localStorage.getItem('pictopdf_closed_vault_sessions_v1') || '[]');
        assert.equal(Array.isArray(closed) && closed.length, 1);

        let revokedCount = 0;
        qualityRatioCache.set('bucket-exit-1', new Map([[80, { revoke: () => { revokedCount++; } }]]));
        qualityRatioCache.set('bucket-exit-2', new Map([[70, { revoke: () => { revokedCount++; } }]]));
        clearAllCompressionCaches();
        assert.equal(qualityRatioCache.size, 0);
        assert.equal(revokedCount, 2);
    } finally {
        if (prevDesc) Object.defineProperty(globalThis, 'localStorage', prevDesc);
        else delete globalThis.localStorage;
    }
});

test('PWA manifest.json and sw.js precache all app files accurately without broken asset links', () => {
    const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
    const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));

    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3);
    for (const icon of manifest.icons) {
        const iconPath = path.join(rootDir, icon.src.split('?')[0]);
        assert.equal(fs.existsSync(iconPath), true, `Missing manifest icon: ${icon.src}`);
    }
    const purposes = manifest.icons.map(i => i.purpose);
    assert.equal(purposes.includes('any'), true);
    assert.equal(purposes.includes('maskable'), true);
    assert.equal(purposes.some(p => p.includes('any') && p.includes('maskable')), false);

    // Evaluate sw.js asset lists safely in a stubbed ServiceWorkerGlobalScope
    const swSrc = fs.readFileSync(path.join(rootDir, 'sw.js'), 'utf8');
    const sandbox = {
        self: { addEventListener: () => {} },
        caches: {},
        fetch: () => {},
        URL,
        Response
    };
    vm.runInNewContext(`${swSrc}\nglobalThis.__swTestExport = { CACHE_NAME, ASSETS_TO_CACHE, CORE_ASSETS };`, sandbox);
    const { ASSETS_TO_CACHE, CORE_ASSETS } = sandbox.__swTestExport;

    assert.ok(Array.isArray(CORE_ASSETS) && CORE_ASSETS.length > 10);
    for (const asset of ASSETS_TO_CACHE) {
        if (asset === './') continue;
        const cleanRel = asset.replace(/^\.\//, '').split('?')[0];
        assert.equal(fs.existsSync(path.join(rootDir, cleanRel)), true, `Missing SW cached asset: ${asset}`);
    }

    const indexHtml = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
    const cssMatch = indexHtml.match(/href="(css\/styles\.css\?v=\d+)"/);
    const appMatch = indexHtml.match(/src="(js\/app\.js\?v=\d+)"/);
    assert.ok(cssMatch && ASSETS_TO_CACHE.includes(`./${cssMatch[1]}`), 'SW missing exact index.html CSS version');
    assert.ok(appMatch && ASSETS_TO_CACHE.includes(`./${appMatch[1]}`), 'SW missing exact index.html app.js version');
});

test('sw.js handles partial optional install failures, cleans old caches, and serves offline fallbacks cleanly', async () => {
    const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
    const swSrc = fs.readFileSync(path.join(rootDir, 'sw.js'), 'utf8');

    const cacheStore = new Map([['pictopdf-v53', new Map()]]);
    const makeCacheObj = (map) => ({
        put: async (req, res) => {
            const key = typeof req === 'string' ? req : req.url;
            map.set(key, res);
        },
        keys: async () => Array.from(map.keys())
    });

    const mockCaches = {
        open: async (name) => {
            if (!cacheStore.has(name)) cacheStore.set(name, new Map());
            return makeCacheObj(cacheStore.get(name));
        },
        keys: async () => Array.from(cacheStore.keys()),
        delete: async (name) => cacheStore.delete(name),
        match: async (req) => {
            const url = typeof req === 'string' ? req : req.url;
            const relKey = url.startsWith('https://app.local/') ? `./${url.slice('https://app.local/'.length)}` : url;
            for (const map of cacheStore.values()) {
                if (map.has(url)) return map.get(url);
                if (map.has(relKey)) return map.get(relKey);
            }
            return undefined;
        }
    };

    const listeners = {};
    let offlineMode = false;
    const sandbox = {
        self: {
            location: { origin: 'https://app.local' },
            addEventListener: (evt, fn) => { listeners[evt] = fn; },
            skipWaiting: async () => {},
            clients: { claim: async () => {} }
        },
        caches: mockCaches,
        Request: class {
            constructor(url, opts = {}) { this.url = url; this.opts = opts; }
        },
        fetch: async (req) => {
            const url = typeof req === 'string' ? req : req.url;
            if (offlineMode) throw new TypeError('Network offline');
            if (url.includes('heic-simd-dec.wasm')) throw new Error('Simulated flaky 3G timeout on optional WASM');
            const body = `ok:${url}`;
            const makeRes = () => ({
                ok: true,
                status: 200,
                type: 'basic',
                clone: () => makeRes(),
                text: async () => body
            });
            return makeRes();
        },
        URL,
        Response
    };

    vm.runInNewContext(`${swSrc}\nglobalThis.__swMeta = { CACHE_NAME };`, sandbox);

    // 1. Install should still succeed when optional heavy WASM fails
    let installPromise;
    listeners.install({ waitUntil: (p) => { installPromise = p; } });
    await installPromise;
    assert.equal(cacheStore.get(sandbox.__swMeta.CACHE_NAME).has('./index.html'), true);

    // 2. Activate should delete stale caches cleanly
    let activatePromise;
    listeners.activate({ waitUntil: (p) => { activatePromise = p; } });
    await activatePromise;
    assert.equal(cacheStore.has('pictopdf-v53'), false);
    assert.equal(cacheStore.has(sandbox.__swMeta.CACHE_NAME), true);

    // 3. Offline navigate with query string returns cached shell; uncached sub-resource returns 503 Response
    offlineMode = true;
    let navRespPromise;
    listeners.fetch({
        request: { method: 'GET', url: 'https://app.local/index.html?theme=dark', mode: 'navigate' },
        respondWith: (p) => { navRespPromise = p; }
    });
    const navResp = await navRespPromise;
    assert.equal(navResp.status, 200);
    assert.equal(await navResp.text(), 'ok:./index.html');

    let missingRespPromise;
    listeners.fetch({
        request: { method: 'GET', url: 'https://app.local/missing-asset.js', mode: 'cors' },
        respondWith: (p) => { missingRespPromise = p; }
    });
    const missingResp = await missingRespPromise;
    assert.equal(missingResp instanceof Response, true);
    assert.equal(missingResp.status, 503);
});

test('BlobVaultStore coalesces concurrent puts into batch IDB transactions and tracks pending bytes', async () => {
    const store = new BlobVaultStore();
    const batchCalls = [];
    store._openDb = async () => ({ mockDb: true });
    store._writeRecordsBatchToDb = async (_db, entries) => {
        batchCalls.push(entries.map(e => e.key));
        return { ok: true, isQuota: false };
    };

    const blobs = Array.from({ length: 5 }, (_, i) =>
        new Blob([new Uint8Array(1024 * (i + 1))], { type: 'image/jpeg' })
    );
    const promises = blobs.map((blob, i) => store.put(`batch-${i}`, blob));
    assert.equal(store.pendingWriteCount, 5);
    assert.equal(store.pendingWriteBytes, 15360);

    await Promise.all(promises);
    assert.equal(store.pendingWriteCount, 0);
    assert.equal(store.pendingWriteBytes, 0);
    assert.deepEqual(batchCalls, [['batch-0', 'batch-1', 'batch-2', 'batch-3', 'batch-4']]);
});

test('initGlobalRangeTouchGuard blocks uncommitted touch scroll inputs while allowing horizontal drags', () => {
    const listeners = {};
    const prevDoc = globalThis.document;
    globalThis.document = {
        addEventListener: (type, fn) => {
            if (!listeners[type]) listeners[type] = [];
            listeners[type].push(fn);
        }
    };

    try {
        initGlobalRangeTouchGuard();
        const slider = {
            disabled: false,
            value: '100',
            closest: (sel) => (sel === 'input[type="range"]' ? slider : null)
        };
        const fire = (type, extra = {}) => {
            let stopped = false;
            const ev = {
                target: slider,
                pointerId: 1,
                pointerType: 'touch',
                clientX: 50,
                clientY: 100,
                stopImmediatePropagation: () => { stopped = true; },
                ...extra
            };
            for (const fn of (listeners[type] || [])) fn(ev);
            return stopped;
        };

        // Vertical swipe should block input & reset value
        fire('pointerdown', { clientX: 50, clientY: 100 });
        slider.value = '42';
        const vertInputStopped = fire('input');
        fire('pointermove', { clientX: 51, clientY: 115 });
        assert.equal(vertInputStopped, true);
        assert.equal(slider.value, '100');
        fire('pointerup');

        // Horizontal swipe >= 6px should commit and let input through
        fire('pointerdown', { pointerId: 2, clientX: 50, clientY: 100 });
        fire('pointermove', { pointerId: 2, clientX: 60, clientY: 101 });
        slider.value = '75';
        const horizInputStopped = fire('input');
        assert.equal(horizInputStopped, false);
        assert.equal(slider.value, '75');
        fire('pointerup', { pointerId: 2 });
    } finally {
        if (prevDoc === undefined) delete globalThis.document;
        else globalThis.document = prevDoc;
    }
});

test('BlobVaultStore reconnects automatically after idle InvalidStateError and prewarmFileBitmap shares in-flight promise', async () => {
    const store = new BlobVaultStore();
    let openCalls = 0;
    const expectedBlob = new Blob([new Uint8Array(768)], { type: 'image/jpeg' });
    const closedDb = { id: 'closed' };
    const healthyDb = { id: 'healthy' };
    store._dbPromise = Promise.resolve(closedDb);
    store._openDb = () => {
        if (store._dbPromise) return store._dbPromise;
        openCalls++;
        store._dbPromise = Promise.resolve(healthyDb);
        return store._dbPromise;
    };
    let readAttempts = 0;
    store._readRecordFromDb = async (db) => {
        readAttempts++;
        if (db === closedDb) return { ok: false, blob: null, staleDb: true };
        return { ok: true, blob: expectedBlob, staleDb: false };
    };

    const [gotA, gotB] = await Promise.all([store.get('resume-1'), store.get('resume-1')]);
    assert.equal(gotA.size, 768);
    assert.equal(gotB.size, 768);
    assert.equal(openCalls, 1);
    assert.equal(readAttempts, 2);

    const prevCreateBitmap = globalThis.createImageBitmap;
    let decodeCount = 0;
    const mockBmp = { width: 100, height: 100, close: () => {} };
    globalThis.createImageBitmap = async () => {
        decodeCount++;
        return mockBmp;
    };
    try {
        const fileObj = { id: 99, file: expectedBlob, _cachedBitmap: null };
        const [p1, p2] = await Promise.all([prewarmFileBitmap(fileObj), prewarmFileBitmap(fileObj)]);
        assert.equal(p1, mockBmp);
        assert.equal(p2, mockBmp);
        assert.equal(decodeCount, 1);
    } finally {
        if (prevCreateBitmap === undefined) delete globalThis.createImageBitmap;
        else globalThis.createImageBitmap = prevCreateBitmap;
    }
});

test('sw.js reuses cached immutable heavy WASM/vendor assets without re-fetching on cache upgrade', async () => {
    const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
    const swSrc = fs.readFileSync(path.join(rootDir, 'sw.js'), 'utf8');

    const cachedWasm = { ok: true, status: 200, type: 'basic', clone: () => cachedWasm, text: async () => 'cached-wasm' };
    const oldCacheMap = new Map([
        ['./lib/pdfium-fast.wasm?v=2', cachedWasm],
        ['./lib/libheif.wasm?v=63', cachedWasm],
        ['./lib/jspdf.umd.min.js', cachedWasm],
        ['./index.html', { ok: true, status: 200, type: 'basic', clone: () => ({}), text: async () => 'old-html' }]
    ]);
    const cacheStore = new Map([['pictopdf-v97', oldCacheMap]]);
    const fetchedUrls = [];

    const mockCaches = {
        open: async (name) => {
            if (!cacheStore.has(name)) cacheStore.set(name, new Map());
            const m = cacheStore.get(name);
            return { put: async (req, res) => m.set(typeof req === 'string' ? req : req.url, res), keys: async () => Array.from(m.keys()) };
        },
        keys: async () => Array.from(cacheStore.keys()),
        delete: async (name) => cacheStore.delete(name),
        match: async (req) => {
            const url = typeof req === 'string' ? req : req.url;
            for (const map of cacheStore.values()) {
                if (map.has(url)) return map.get(url);
            }
            return undefined;
        }
    };

    const listeners = {};
    const sandbox = {
        self: {
            location: { origin: 'https://app.local' },
            addEventListener: (evt, fn) => { listeners[evt] = fn; },
            skipWaiting: async () => {},
            clients: { claim: async () => {} }
        },
        caches: mockCaches,
        Request: class { constructor(url, opts = {}) { this.url = url; this.opts = opts; } },
        fetch: async (req) => {
            const url = typeof req === 'string' ? req : req.url;
            fetchedUrls.push(url);
            const res = { ok: true, status: 200, type: 'basic', clone: () => res, text: async () => `fresh:${url}` };
            return res;
        },
        URL,
        Response
    };

    vm.runInNewContext(`${swSrc}\nglobalThis.__swMeta = { CACHE_NAME };`, sandbox);

    let installPromise;
    listeners.install({ waitUntil: (p) => { installPromise = p; } });
    await installPromise;

    assert.equal(fetchedUrls.includes('./lib/pdfium-fast.wasm?v=2'), false, 'Should reuse cached PDFium WASM without network fetch');
    assert.equal(fetchedUrls.includes('./lib/libheif.wasm?v=63'), false, 'Should reuse cached libheif WASM without network fetch');
    assert.equal(fetchedUrls.includes('./lib/jspdf.umd.min.js'), false, 'Should reuse cached jspdf without network fetch');
    assert.equal(fetchedUrls.includes('./index.html'), true, 'Should still fetch fresh unversioned index.html');
    const newCache = cacheStore.get(sandbox.__swMeta.CACHE_NAME);
    assert.equal(newCache.get('./lib/pdfium-fast.wasm?v=2'), cachedWasm);
});
