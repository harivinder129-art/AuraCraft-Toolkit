/* ==========================================================================
   PicToPDF HEIC/HEIF Hardware & WASM Transcoding Engine
   ========================================================================== */

import { isMobileDevice, showToast } from './mediaHelpers.js?v=95';

let _nativeHeicSupported = null;
let _webcodecsHeicSupported = null;
let _webcodecsConsecutiveFailures = 0;
let _webcodecsAnySuccess = false;
const _unsupportedHevcCodecs = new Set();
let _webcodecsSupportProbePromise = null;
const _loadedFallbackScripts = new Map();

function loadScriptOnce(src) {
    if (_loadedFallbackScripts.has(src)) {
        return _loadedFallbackScripts.get(src);
    }
    const promise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = src;
        script.async = true;
        script.onload = () => resolve();
        script.onerror = () => {
            _loadedFallbackScripts.delete(src);
            reject(new Error(`Failed to load script: ${src}`));
        };
        document.head.appendChild(script);
    });
    _loadedFallbackScripts.set(src, promise);
    return promise;
}

/**
 * Shared canvas helper for Tier 0 (Native) and Tier 0.5 (WebCodecs) ImageBitmap results.
 */
export async function encodeImageBitmapToJpegAndThumb(bmp, quality = 0.85) {
    const w = bmp.width;
    const h = bmp.height;
    let oc = null;
    let tc = null;
    try {
        oc = typeof OffscreenCanvas !== 'undefined'
            ? new OffscreenCanvas(w, h)
            : document.createElement('canvas');
        oc.width = w;
        oc.height = h;
        const ctx = oc.getContext('2d');
        ctx.drawImage(bmp, 0, 0);

        let thumbPromise = Promise.resolve(null);
        try {
            const scale = Math.min(1, 160 / Math.max(w, h));
            const tw = Math.max(1, Math.round(w * scale));
            const th = Math.max(1, Math.round(h * scale));
            tc = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(tw, th) : document.createElement('canvas');
            tc.width = tw;
            tc.height = th;
            const tctx = tc.getContext('2d');
            tctx.drawImage(bmp, 0, 0, tw, th);
            if (tc.convertToBlob) {
                thumbPromise = tc.convertToBlob({ type: 'image/jpeg', quality: 0.75 }).catch(() => null);
            } else if (tc.toBlob) {
                thumbPromise = new Promise(r => tc.toBlob(r, 'image/jpeg', 0.75));
            }
        } catch (_) { }

        const fullPromise = oc.convertToBlob
            ? oc.convertToBlob({ type: 'image/jpeg', quality })
            : (oc.toBlob ? new Promise(r => oc.toBlob(r, 'image/jpeg', quality)) : Promise.resolve(null));

        const [blob, thumbBlob] = await Promise.all([fullPromise, thumbPromise]);
        return { blob, thumbBlob: thumbBlob || null, width: w, height: h };
    } finally {
        if (tc) { try { tc.width = 0; tc.height = 0; } catch (_) { } }
        if (oc) { try { oc.width = 0; oc.height = 0; } catch (_) { } }
    }
}

// Shared WebAssembly.Module cache (compiled once per session, shared across all workers)
let _sharedHeicWasmPromise = null;

function supportsWasmSimdMemory64() {
    try {
        if (typeof WebAssembly === 'undefined' || typeof WebAssembly.validate !== 'function') {
            return false;
        }
        const simdProbe = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);
        if (!WebAssembly.validate(simdProbe)) {
            return false;
        }
        // heic-simd-dec.wasm uses Memory64 (address: 'i64'); verify engine support before compiling
        new WebAssembly.Memory({ initial: 1n, maximum: 1n, address: 'i64' });
        return true;
    } catch (_) {
        return false;
    }
}

async function compileSharedWasmFromUrl(url) {
    const response = await fetch(url, { credentials: 'same-origin' });
    if (!response.ok) {
        throw new Error(`Failed to fetch WASM binary (${response.status}): ${url}`);
    }
    if (typeof WebAssembly.compileStreaming === 'function') {
        try {
            return await WebAssembly.compileStreaming(response.clone());
        } catch (_) {
            // Fall back to ArrayBuffer compile when server does not send application/wasm
        }
    }
    const bytes = await response.arrayBuffer();
    return await WebAssembly.compile(bytes);
}

function getSharedHeicWasmSpec() {
    if (_sharedHeicWasmPromise) {
        return _sharedHeicWasmPromise;
    }

    _sharedHeicWasmPromise = (async () => {
        if (typeof location !== 'undefined' && location.protocol === 'file:') {
            throw new Error('WASM fetch is restricted under file:// origin');
        }

        if (supportsWasmSimdMemory64()) {
            try {
                const wasmModule = await compileSharedWasmFromUrl('lib/heic-simd-dec.wasm?v=63');
                return { codecKind: 'simd', wasmModule };
            } catch (simdErr) {
                console.warn('[HEIC] WASM SIMD module load failed, falling back to 32-bit libheif.wasm:', simdErr);
            }
        }

        const wasmModule = await compileSharedWasmFromUrl('lib/libheif.wasm?v=63');
        return { codecKind: 'libheif', wasmModule };
    })().catch((err) => {
        _sharedHeicWasmPromise = null;
        throw err;
    });

    return _sharedHeicWasmPromise;
}

// Tier 0.5: WebCodecs VideoDecoder (hardware-accelerated HEVC on iGPU/GPU media engines)
let _webcodecsActiveCount = 0;
const _webcodecsWaitQueue = [];

function acquireWebCodecsSlot() {
    const maxSlots = Math.min(3, getTrueHardwarePowerForHeic());
    if (_webcodecsActiveCount < maxSlots) {
        _webcodecsActiveCount++;
        return Promise.resolve();
    }
    return new Promise(resolve => _webcodecsWaitQueue.push(resolve));
}

function releaseWebCodecsSlot() {
    _webcodecsActiveCount = Math.max(0, _webcodecsActiveCount - 1);
    if (_webcodecsWaitQueue.length > 0) {
        _webcodecsActiveCount++;
        const next = _webcodecsWaitQueue.shift();
        next();
    }
}

export function isWebCodecsRuntimeAvailable() {
    return typeof VideoDecoder === 'function' &&
        typeof EncodedVideoChunk === 'function' &&
        typeof OffscreenCanvas !== 'undefined' &&
        typeof createImageBitmap === 'function';
}

async function ensureHeicWebCodecsLoaded() {
    if (typeof window !== 'undefined' && window.HeicDecoder && typeof window.HeicDecoder.decodeHeic === 'function') {
        return window.HeicDecoder;
    }
    await loadScriptOnce('lib/heic-webcodecs.js?v=63');
    const api = (typeof window !== 'undefined' && window.HeicDecoder) || (typeof HeicDecoder !== 'undefined' ? HeicDecoder : null);
    if (!api || typeof api.decodeHeic !== 'function') {
        throw new Error('HeicDecoder WebCodecs parser unavailable');
    }
    return api;
}

export async function probeHardwareHeicSupportOnce() {
    if (_nativeHeicSupported === true) {
        return { native: true, webcodecs: Boolean(_webcodecsHeicSupported) };
    }
    if (_webcodecsHeicSupported === false && _nativeHeicSupported === false) {
        return { native: false, webcodecs: false };
    }
    if (!_webcodecsSupportProbePromise) {
        _webcodecsSupportProbePromise = (async () => {
            try {
                const api = await ensureHeicWebCodecsLoaded();
                const report = await api.probeSupport();
                const nativeOk = Boolean(report && report.native);
                const wcOk = Boolean(report && report.webcodecs);
                _nativeHeicSupported = nativeOk;
                _webcodecsHeicSupported = wcOk;
                return { native: nativeOk, webcodecs: wcOk };
            } catch (_) {
                return { native: false, webcodecs: false };
            }
        })();
    }
    return _webcodecsSupportProbePromise;
}

export async function decodeHeicWithWebCodecs(bytes, quality = 0.85) {
    if (!isWebCodecsRuntimeAvailable() || _webcodecsHeicSupported === false) {
        return null;
    }

    const api = await ensureHeicWebCodecsLoaded();
    let plan = null;
    let primaryCodec = null;
    try {
        plan = api.planDecode(bytes);
        primaryCodec = plan && plan.tileGroups && plan.tileGroups[0] ? plan.tileGroups[0].codec : null;
    } catch (_) {
        if (!_webcodecsAnySuccess && ++_webcodecsConsecutiveFailures >= 2) {
            _webcodecsHeicSupported = false;
        }
        return null;
    }

    if (primaryCodec && _unsupportedHevcCodecs.has(primaryCodec)) {
        return null;
    }

    await acquireWebCodecsSlot();
    let decoded = null;
    try {
        decoded = await api.decodeHeic(bytes, {
            strategy: 'webcodecs',
            colorSpace: 'srgb'
        });
        if (!decoded || !decoded.image) {
            if (!_webcodecsAnySuccess && ++_webcodecsConsecutiveFailures >= 2) {
                _webcodecsHeicSupported = false;
            }
            return null;
        }
        _webcodecsHeicSupported = true;
        _webcodecsAnySuccess = true;
        _webcodecsConsecutiveFailures = 0;
        return await encodeImageBitmapToJpegAndThumb(decoded.image, quality);
    } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        if (primaryCodec && (msg.includes('No HEVC decoder configuration') || msg.includes('VideoDecoder'))) {
            _unsupportedHevcCodecs.add(primaryCodec);
        }
        const probe = await probeHardwareHeicSupportOnce();
        if ((!probe.webcodecs && msg.includes('No HEVC decoder configuration')) ||
            (!_webcodecsAnySuccess && ++_webcodecsConsecutiveFailures >= 2)) {
            _webcodecsHeicSupported = false;
        }
        return null;
    } finally {
        if (decoded && decoded.image) {
            try { decoded.image.close(); } catch (_) { }
        }
        releaseWebCodecsSlot();
    }
}

// Dynamic Multi-Threaded HEIC Worker Pool with Shared WebAssembly.Module
class HeicWorkerItem {
    constructor() {
        this.worker = new Worker('lib/heic-worker.js?v=64');
        this.busy = false;
        this.currentResolve = null;
        this.currentReject = null;
        this.currentTimeout = null;
        this._sentCodecKinds = new Set();

        this.worker.onmessage = (e) => {
            const data = e.data;
            if (data && data.type === 'warmed') {
                return;
            }
            if (this.currentTimeout) {
                clearTimeout(this.currentTimeout);
                this.currentTimeout = null;
            }
            const resolve = this.currentResolve;
            const reject = this.currentReject;
            this.currentResolve = null;
            this.currentReject = null;
            this.busy = false;

            processNextHeicJob();

            if (resolve) {
                if (!data || !data.success) {
                    reject(new Error((data && data.error) || 'WASM HEIC decoding failed'));
                } else {
                    resolve(data);
                }
            }
        };

        this.worker.onerror = (err) => {
            if (this.currentTimeout) {
                clearTimeout(this.currentTimeout);
                this.currentTimeout = null;
            }
            const reject = this.currentReject;
            this.currentResolve = null;
            this.currentReject = null;
            this.busy = false;

            try { this.worker.terminate(); } catch (_) { }
            const idx = _heicWorkers.indexOf(this);
            if (idx !== -1) _heicWorkers.splice(idx, 1);

            processNextHeicJob();

            if (reject) {
                reject(new Error(err && err.message ? err.message : 'HEIC Worker error'));
            }
        };
    }

    warmup(spec) {
        try {
            if (spec && spec.wasmModule && !this._sentCodecKinds.has(spec.codecKind)) {
                try {
                    this.worker.postMessage({
                        type: 'warmup',
                        codecKind: spec.codecKind,
                        wasmModule: spec.wasmModule
                    });
                    this._sentCodecKinds.add(spec.codecKind);
                    return;
                } catch (_) {
                    // Structured clone fallback below
                }
            }
            this.worker.postMessage({
                type: 'warmup',
                codecKind: spec ? spec.codecKind : 'simd'
            });
        } catch (_) { }
    }

    terminate() {
        try {
            this.worker.terminate();
        } catch (_) { }
    }

    execute(job) {
        this.busy = true;
        this.currentResolve = job.resolve;
        this.currentReject = job.reject;
        this.currentTimeout = setTimeout(() => {
            if (this.currentReject) {
                const rej = this.currentReject;
                this.currentResolve = null;
                this.currentReject = null;
                this.busy = false;
                try { this.worker.terminate(); } catch (_) { }
                const idx = _heicWorkers.indexOf(this);
                if (idx !== -1) _heicWorkers.splice(idx, 1);
                processNextHeicJob();
                rej(new Error('WASM HEIC worker timed out (45s)'));
            }
        }, 45000);

        const payload = {
            id: job.id,
            buffer: job.buffer,
            quality: job.quality,
            generateThumb: true,
            codecKind: job.codecKind || 'simd'
        };

        if (job.wasmModule && !this._sentCodecKinds.has(payload.codecKind)) {
            payload.wasmModule = job.wasmModule;
        }

        try {
            this.worker.postMessage(payload, [job.buffer]);
            if (payload.wasmModule) {
                this._sentCodecKinds.add(payload.codecKind);
            }
        } catch (postErr) {
            if (payload.wasmModule) {
                delete payload.wasmModule;
                this.worker.postMessage(payload, [job.buffer]);
            } else {
                throw postErr;
            }
        }
    }
}

const _heicWorkers = [];
const _heicJobQueue = [];
let _heicPoolIdleTimer = null;
let _heicWorkerMsgId = 0;

/**
 * Evaluates real hardware power for heavy HEIC conversion.
 * Balances CPU cores AND device RAM (navigator.deviceMemory) to prevent out-of-memory crashes.
 * Caps mobile at 2-3 workers to avoid OOM crashes; scales up to 8 on multi-core desktops.
 */
export function getTrueHardwarePowerForHeic() {
    const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
    const isMobile = isMobileDevice();
    const ram = (typeof navigator !== 'undefined' && navigator.deviceMemory) || 4; // RAM in GB

    let safePower = 2; // Guaranteed minimum parallel on all devices

    if (isMobile) {
        // Mobile tab memory limits are strictly capped (~800MB - 1GB).
        // Only high-end flagship phones (8+ cores AND 6GB+ RAM) can safely run 3 HEIC decodes.
        // Budget/mid phones with <=4GB RAM are capped at 2 parallel to prevent OOM tab crash.
        if (cores >= 8 && ram >= 6) {
            safePower = 3;
        } else {
            safePower = 2;
        }
    } else {
        // Desktop / Laptop PCs with high RAM and active cooling
        if (cores >= 12 && ram >= 16) {
            safePower = 8;
        } else if (cores >= 8 && ram >= 8) {
            safePower = 7;
        } else if (cores >= 6 && ram >= 8) {
            safePower = 5;
        } else if (cores >= 2 && ram >= 6) {
            safePower = 4;
        } else {
            safePower = 2;
        }
    }

    return safePower;
}

export function terminateIdleHeicWorkers(keepCount = 0) {
    while (_heicWorkers.length > keepCount) {
        const idx = _heicWorkers.findIndex(w => !w.busy);
        if (idx === -1) break;
        const [w] = _heicWorkers.splice(idx, 1);
        w.terminate();
    }
}

export function terminateAllHeicWorkers() {
    if (_heicPoolIdleTimer) {
        clearTimeout(_heicPoolIdleTimer);
        _heicPoolIdleTimer = null;
    }
    while (_heicJobQueue.length > 0) {
        const job = _heicJobQueue.shift();
        if (job && typeof job.reject === 'function') {
            try { job.reject(new Error('App closed')); } catch (_) { }
        }
    }
    while (_heicWorkers.length > 0) {
        const w = _heicWorkers.pop();
        try { w.terminate(); } catch (_) { }
    }
}

export function scheduleHeicPoolCleanup() {
    if (_heicPoolIdleTimer) {
        clearTimeout(_heicPoolIdleTimer);
        _heicPoolIdleTimer = null;
    }
    if (_heicJobQueue.length > 0 || _heicWorkers.length === 0) return;

    const isMobile = isMobileDevice();
    const firstDelay = isMobile ? 4000 : 10000;
    const keepStandby = isMobile ? 0 : 1;

    _heicPoolIdleTimer = setTimeout(() => {
        _heicPoolIdleTimer = null;
        if (_heicJobQueue.length > 0) return;
        terminateIdleHeicWorkers(keepStandby);
        if (keepStandby > 0 && _heicWorkers.length > 0) {
            _heicPoolIdleTimer = setTimeout(() => {
                _heicPoolIdleTimer = null;
                if (_heicJobQueue.length === 0) {
                    terminateIdleHeicWorkers(0);
                }
            }, 15000);
        }
    }, firstDelay);
}

export async function prewarmHeicWorker(targetCount = 2) {
    try {
        if (typeof location !== 'undefined' && location.protocol === 'file:') {
            return;
        }
        // Skip WASM prewarming when hardware decoding (Tier 0 / Tier 0.5) is available
        if (_nativeHeicSupported === true || _webcodecsHeicSupported === true) {
            return;
        }
        if (_nativeHeicSupported === null || _webcodecsHeicSupported === null) {
            const probe = await probeHardwareHeicSupportOnce();
            if (probe.native || probe.webcodecs) {
                return;
            }
        }

        const spec = await getSharedHeicWasmSpec().catch(() => null);
        if (_heicPoolIdleTimer) {
            clearTimeout(_heicPoolIdleTimer);
            _heicPoolIdleTimer = null;
        }
        const target = Math.min(Math.max(1, targetCount), getTrueHardwarePowerForHeic());
        while (_heicWorkers.length < target) {
            const item = new HeicWorkerItem();
            item.warmup(spec);
            _heicWorkers.push(item);
        }
        scheduleHeicPoolCleanup();
    } catch (_) { }
}

function processNextHeicJob() {
    if (_heicJobQueue.length === 0) {
        scheduleHeicPoolCleanup();
        return;
    }

    if (_heicPoolIdleTimer) {
        clearTimeout(_heicPoolIdleTimer);
        _heicPoolIdleTimer = null;
    }

    let idleWorker = _heicWorkers.find(w => !w.busy);

    if (!idleWorker && _heicWorkers.length < getTrueHardwarePowerForHeic()) {
        idleWorker = new HeicWorkerItem();
        _heicWorkers.push(idleWorker);
    }

    if (!idleWorker) return;

    const job = _heicJobQueue.shift();
    idleWorker.execute(job);
}

/**
 * Fast WebAssembly HEIC/HEIF Decoder via Dedicated Web Worker Pool + Shared WebAssembly.Module
 */
export function decodeHeicWithWasmWorker(file, quality = 0.82, preloadedBuffer = null) {
    return new Promise(async (resolve, reject) => {
        try {
            const spec = await getSharedHeicWasmSpec();
            const buffer = preloadedBuffer || await file.arrayBuffer();
            const msgId = ++_heicWorkerMsgId;

            _heicJobQueue.push({
                id: msgId,
                buffer,
                quality,
                codecKind: spec.codecKind,
                wasmModule: spec.wasmModule,
                resolve: async (data) => {
                    if (data.blob) {
                        return resolve({
                            blob: data.blob,
                            thumbBlob: data.thumbBlob || null,
                            width: data.width,
                            height: data.height,
                            codec: data.codec || spec.codecKind
                        });
                    }

                    // Fallback for rawData if OffscreenCanvas not supported in worker
                    if (data.rawData) {
                        const canvas = document.createElement('canvas');
                        try {
                            canvas.width = data.width;
                            canvas.height = data.height;
                            const ctx = canvas.getContext('2d');
                            const imgData = new ImageData(data.rawData, data.width, data.height);
                            ctx.putImageData(imgData, 0, 0);

                            let thumbBlob = null;
                            try {
                                const scale = Math.min(1, 160 / Math.max(data.width, data.height));
                                const tw = Math.max(1, Math.round(data.width * scale));
                                const th = Math.max(1, Math.round(data.height * scale));
                                const tc = document.createElement('canvas');
                                tc.width = tw;
                                tc.height = th;
                                const tctx = tc.getContext('2d');
                                tctx.drawImage(canvas, 0, 0, tw, th);
                                thumbBlob = await new Promise(r => tc.toBlob(tb => {
                                    tc.width = 0;
                                    tc.height = 0;
                                    r(tb || null);
                                }, 'image/jpeg', 0.75));
                            } catch (_) { }

                            canvas.toBlob((blob) => {
                                canvas.width = 0;
                                canvas.height = 0;
                                if (blob) {
                                    resolve({
                                        blob,
                                        thumbBlob,
                                        width: data.width,
                                        height: data.height,
                                        codec: data.codec || spec.codecKind
                                    });
                                } else {
                                    reject(new Error('Canvas toBlob failed'));
                                }
                            }, 'image/jpeg', quality);
                        } catch (canvasErr) {
                            canvas.width = 0;
                            canvas.height = 0;
                            reject(canvasErr);
                        }
                        return;
                    }

                    reject(new Error('Worker returned empty image data'));
                },
                reject: (err) => reject(err)
            });

            processNextHeicJob();
        } catch (setupErr) {
            reject(setupErr);
        }
    });
}

/**
 * Main-Thread WebAssembly HEIC Decoder (Tier 2 fallback if worker creation is blocked by file:// protocol)
 */
let _mainThreadWasmLock = Promise.resolve();
let _mainThreadLibheif = null;
let _mainThreadSimd = null;

async function decodePixelsOnDomCanvas(clampedData, width, height, quality) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    try {
        const ctx = canvas.getContext('2d');
        const imgData = new ImageData(clampedData, width, height);
        ctx.putImageData(imgData, 0, 0);

        let thumbBlob = null;
        try {
            const scale = Math.min(1, 160 / Math.max(width, height));
            const tw = Math.max(1, Math.round(width * scale));
            const th = Math.max(1, Math.round(height * scale));
            const tc = document.createElement('canvas');
            tc.width = tw;
            tc.height = th;
            const tctx = tc.getContext('2d');
            tctx.drawImage(canvas, 0, 0, tw, th);
            await new Promise(r => tc.toBlob(b => { thumbBlob = b; tc.width = 0; tc.height = 0; r(); }, 'image/jpeg', 0.75));
        } catch (_) { }

        return await new Promise((resolve, reject) => {
            canvas.toBlob((blob) => {
                if (blob) resolve({ blob, thumbBlob, width, height });
                else reject(new Error('Canvas toBlob failed'));
            }, 'image/jpeg', quality);
        });
    } finally {
        canvas.width = 0;
        canvas.height = 0;
    }
}

export function decodeHeicWithMainThreadWasm(buffer, quality = 0.82) {
    const run = async () => {
        const spec = await getSharedHeicWasmSpec();

        // Try Shared WASM SIMD on main thread first when supported
        if (spec.codecKind === 'simd') {
            try {
                if (!_mainThreadSimd) {
                    await loadScriptOnce('lib/heic-simd-dec.js?v=63');
                    if (typeof window !== 'undefined' && typeof window.createHeicSimdModule === 'function') {
                        window._icodec_ImageData = (data, width, height, depth) => ({ data, width, height, depth });
                        _mainThreadSimd = await window.createHeicSimdModule({
                            instantiateWasm(imports, cb) {
                                WebAssembly.instantiate(spec.wasmModule, imports).then((inst) => cb(inst, spec.wasmModule));
                                return {};
                            }
                        });
                    }
                }
                if (_mainThreadSimd) {
                    const res = _mainThreadSimd.decode(new Uint8Array(buffer));
                    if (res && !(res instanceof Error) && typeof res !== 'string' && res.data && res.width > 0 && res.height > 0) {
                        let clampedData = res.data;
                        const depth = res.depth || 8;
                        if (depth > 8) {
                            const pixelChannels = res.width * res.height * 4;
                            const src = new Uint16Array(res.data.buffer, res.data.byteOffset, pixelChannels);
                            clampedData = new Uint8ClampedArray(pixelChannels);
                            const scale = 255 / ((1 << depth) - 1);
                            for (let i = 0; i < pixelChannels; i++) {
                                clampedData[i] = (src[i] * scale + 0.5) | 0;
                            }
                        }
                        return await decodePixelsOnDomCanvas(clampedData, res.width, res.height, quality);
                    }
                }
            } catch (simdMainErr) {
                console.warn('[HEIC] Main-thread SIMD WASM fallback to 32-bit libheif:', simdMainErr);
            }
        }

        if (!_mainThreadLibheif) {
            if (typeof libheif === 'undefined' && (typeof window === 'undefined' || typeof window.libheif !== 'function')) {
                await loadScriptOnce('lib/libheif.js?v=63');
            }
            const factory = typeof libheif !== 'undefined' ? libheif : (typeof window !== 'undefined' ? window.libheif : null);
            if (typeof factory !== 'function') {
                throw new Error('libheif WebAssembly is not available on window');
            }
            const libheifModule = spec.codecKind === 'libheif'
                ? spec.wasmModule
                : await compileSharedWasmFromUrl('lib/libheif.wasm?v=63');
            _mainThreadLibheif = factory({
                instantiateWasm(imports, cb) {
                    const inst = new WebAssembly.Instance(libheifModule, imports);
                    return cb(inst, libheifModule);
                }
            });
        }

        let decoder = null;
        let images = null;
        let decodeResult = null;

        try {
            decoder = new _mainThreadLibheif.HeifDecoder();
            images = decoder.decode(new Uint8Array(buffer));

            if (!images || !images.length) {
                throw new Error('No HEIC/HEIF images found');
            }

            const img = images[0];
            const width = img.get_width();
            const height = img.get_height();

            if (!width || !height || width <= 0 || height <= 0) {
                throw new Error(`Invalid HEIC dimensions: ${width}x${height}`);
            }

            decodeResult = _mainThreadLibheif.heif_js_decode_image2(
                img.handle,
                _mainThreadLibheif.heif_colorspace.heif_colorspace_RGB,
                _mainThreadLibheif.heif_chroma.heif_chroma_interleaved_RGBA
            );

            if (!decodeResult || decodeResult.code || !decodeResult.channels || !decodeResult.channels.length) {
                throw new Error('HEIC native bitstream decode failed');
            }

            const channel = decodeResult.channels[0];
            let clampedData;
            if (channel.stride === width * 4) {
                clampedData = new Uint8ClampedArray(channel.data.buffer, channel.data.byteOffset, channel.data.byteLength).slice(0);
            } else {
                clampedData = new Uint8ClampedArray(width * height * 4);
                const w4 = width * 4;
                const stride = channel.stride;
                for (let y = 0; y < height; y++) {
                    clampedData.set(channel.data.subarray(y * stride, y * stride + w4), y * w4);
                }
            }

            if (decodeResult.image && _mainThreadLibheif.heif_image_release) {
                try { _mainThreadLibheif.heif_image_release(decodeResult.image); } catch (_) { }
                decodeResult.image = null;
            }
            img.free();
            for (let i = 1; i < images.length; i++) {
                try { images[i].free(); } catch (_) { }
            }
            images = null;

            if (decoder.decoder && _mainThreadLibheif.heif_context_free) {
                try { _mainThreadLibheif.heif_context_free(decoder.decoder); } catch (_) { }
                decoder.decoder = null;
            }
            decoder = null;

            return await decodePixelsOnDomCanvas(clampedData, width, height, quality);
        } finally {
            if (decodeResult && decodeResult.image && _mainThreadLibheif && _mainThreadLibheif.heif_image_release) {
                try { _mainThreadLibheif.heif_image_release(decodeResult.image); } catch (_) { }
            }
            if (images && images.length) {
                for (let i = 0; i < images.length; i++) {
                    try { images[i].free(); } catch (_) { }
                }
            }
            if (decoder && decoder.decoder && _mainThreadLibheif && _mainThreadLibheif.heif_context_free) {
                try { _mainThreadLibheif.heif_context_free(decoder.decoder); } catch (_) { }
            }
        }
    };

    const task = _mainThreadWasmLock.then(run, run);
    _mainThreadWasmLock = task.catch(() => { });
    return task;
}

export async function transcodeHeicIfNeeded(file, options = {}) {
    const { silentToast = false } = options;
    let fileToProcess = file;
    let resolvedType = file.type;
    let heicDims = null;
    let heicThumbBlob = null;
    let isHeicConverted = false;

    let convertedBlob = null;
    let tier0Failed = false;
    let tierUsed = '';
    let cachedArrayBuffer = null;
    const t0 = performance.now();

    if (_nativeHeicSupported === null || (_webcodecsHeicSupported === null && isWebCodecsRuntimeAvailable())) {
        await probeHardwareHeicSupportOnce();
    }

    // Tier 0: Safari / Apple hardware native decode (<50ms), skipped after first unsupported probe
    if (_nativeHeicSupported !== false) {
        let bmp = null;
        try {
            bmp = await createImageBitmap(file);
            if (bmp && bmp.width > 0 && bmp.height > 0) {
                const encoded = await encodeImageBitmapToJpegAndThumb(bmp, 0.85);
                if (encoded.blob) {
                    convertedBlob = encoded.blob;
                    isHeicConverted = true;
                    _nativeHeicSupported = true;
                    heicDims = { width: encoded.width, height: encoded.height };
                    heicThumbBlob = encoded.thumbBlob || null;
                    tierUsed = 'native';
                } else {
                    tier0Failed = true;
                }
            } else {
                tier0Failed = true;
            }
        } catch (_) {
            tier0Failed = true;
        } finally {
            if (bmp) { try { bmp.close(); } catch (_) { } }
        }
    }

    // Tier 0.5: Hardware-accelerated WebCodecs VideoDecoder (Chrome/Edge/Android media engine)
    if (!isHeicConverted && _webcodecsHeicSupported !== false && isWebCodecsRuntimeAvailable()) {
        try {
            cachedArrayBuffer = await file.arrayBuffer();
            const res = await decodeHeicWithWebCodecs(new Uint8Array(cachedArrayBuffer), 0.85);
            if (res && res.blob) {
                convertedBlob = res.blob;
                heicDims = { width: res.width, height: res.height };
                heicThumbBlob = res.thumbBlob || null;
                isHeicConverted = true;
                tierUsed = 'webcodecs';
                cachedArrayBuffer = null;
            }
        } catch (wcErr) {
            console.warn('[HEIC] WebCodecs hardware decode unavailable, falling back to WASM:', wcErr);
        }
    }

    // Tier 1: Dedicated Off-Main-Thread WASM SIMD Worker Pool (with Shared WebAssembly.Module)
    if (!isHeicConverted) {
        try {
            const res = await decodeHeicWithWasmWorker(file, 0.82, cachedArrayBuffer);
            cachedArrayBuffer = null; // Buffer transferred to worker
            if (res && res.blob) {
                convertedBlob = res.blob;
                heicDims = { width: res.width, height: res.height };
                heicThumbBlob = res.thumbBlob || null;
                isHeicConverted = true;
                tierUsed = res.codec === 'simd' ? 'wasm-simd' : 'wasm-libheif';
            }
        } catch (wasmWorkerErr) {
            cachedArrayBuffer = null;
            console.warn('[HEIC] Dedicated WASM worker unavailable, falling back:', wasmWorkerErr);
        }
    }

    // Tier 2: Main-Thread WebAssembly fallback (when Web Workers are unavailable or fail)
    if (!isHeicConverted) {
        try {
            const buf = await file.arrayBuffer();
            const res = await decodeHeicWithMainThreadWasm(buf, 0.82);
            if (res && res.blob) {
                convertedBlob = res.blob;
                heicDims = { width: res.width, height: res.height };
                heicThumbBlob = res.thumbBlob || null;
                isHeicConverted = true;
                tierUsed = 'wasm-main';
            }
        } catch (heicErr) {
            console.error('HEIC conversion failed for:', file.name, heicErr);
            showToast(`HEIC transcoding failed for "${file.name}".`, { type: 'error' });
            throw heicErr;
        }
    }

    if (isHeicConverted && tier0Failed && _nativeHeicSupported === null) {
        _nativeHeicSupported = false;
    }

    if (convertedBlob) {
        const newName = file.name.replace(/\.[^/.]+$/, "") + '.jpg';
        fileToProcess = new File([convertedBlob], newName, { type: 'image/jpeg' });
        resolvedType = 'image/jpeg';
    }

    const t1 = performance.now();
    const secs = ((t1 - t0) / 1000).toFixed(1);
    console.log(`[HEIC] Transcoded "${file.name}" via ${tierUsed || 'unknown'} in ${secs}s`);
    if (!silentToast && typeof showToast === 'function') {
        showToast(`HEIC converted in ${secs}s`);
    }

    return {
        file: fileToProcess,
        resolvedType,
        heicDims,
        heicThumbBlob,
        isHeicConverted
    };
}
