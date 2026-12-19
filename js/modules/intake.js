/* ==========================================================================
   PicToPDF File Upload, PDF Rasterization, Clipboard Paste & Batch Quality
   ========================================================================== */

import { STATE, DOM } from './state.js?v=92';
import { blobVault } from './blobVault.js?v=90';
import {
    isMobileDevice,
    closeAllCachedBitmaps,
    showToast,
    getFastImageDimensions,
    createMicroThumbnail,
    formatFileSize
} from './mediaHelpers.js?v=99';
import {
    getTrueHardwarePowerForHeic,
    prewarmHeicWorker,
    transcodeHeicIfNeeded
} from './heic.js?v=99';
import {
    updateSizeBadge,
    processQualityRatio,
    getFileSizeFingerprint,
    debouncedRecalculate
} from './compression.js?v=99';
import { updateStickyProgress } from './pdfExport.js?v=99';
import { updateUIState } from './workspaceUI.js?v=108';

/* ==========================================================================
   File Reading & Loading State Mechanics
   ========================================================================== */
export function handleFileSelection(e) {
    const files = e.target.files;
    if (files && files.length > 0) {
        processFiles(files);
    }
}

export function applyLargeUploadDefaults() {
    STATE.settings.pageSize = 'original';
    STATE.settings.imageQuality = 100;
    STATE.settings.batchQuality = '100';

    if (DOM.pageSize) DOM.pageSize.value = 'original';
    if (DOM.globalQuality) DOM.globalQuality.value = '100';
    if (DOM.orientationGroup) DOM.orientationGroup.style.display = 'none';
    if (DOM.imageFittingGroup) DOM.imageFittingGroup.style.display = 'none';

    STATE.files.forEach(fileObj => {
        fileObj.quality = 100;
        fileObj.exactPdfSize = (fileObj.currentBytes || fileObj.originalBytes) + 1500;
        fileObj.sizeFingerprint = getFileSizeFingerprint(fileObj);
    });

    DOM.imageListContainer.querySelectorAll('.inline-quality-slider').forEach(slider => {
        slider.value = 100;
    });
    DOM.imageListContainer.querySelectorAll('.inline-quality-badge').forEach(badge => {
        badge.textContent = 'Original';
    });
}

/* ==========================================================================
   Clipboard & Paste Mechanics
   ========================================================================== */
export async function handlePasteEvent(e) {
    const activeEl = document.activeElement;
    if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable)) {
        if (activeEl.type === 'text' || activeEl.type === 'password' || activeEl.type === 'textarea' || activeEl.isContentEditable) {
            return;
        }
    }

    const clipboardData = e.clipboardData || window.clipboardData;
    if (!clipboardData) return;

    const filesToProcess = [];

    if (clipboardData.files && clipboardData.files.length > 0) {
        for (let i = 0; i < clipboardData.files.length; i++) {
            filesToProcess.push(clipboardData.files[i]);
        }
    }

    if (filesToProcess.length === 0 && clipboardData.items) {
        const items = clipboardData.items;
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item.kind === 'file') {
                const blob = item.getAsFile();
                if (blob) {
                    const ext = blob.type ? (blob.type.includes('pdf') ? 'pdf' : blob.type.split('/')[1]) : 'png';
                    const fileName = blob.name && blob.name !== 'image.png' && blob.name !== 'blob'
                        ? blob.name
                        : `Pasted-Item-${Date.now()}-${i + 1}.${ext === 'jpeg' ? 'jpg' : ext}`;
                    const file = new File([blob], fileName, { type: blob.type || (ext === 'pdf' ? 'application/pdf' : 'image/png') });
                    filesToProcess.push(file);
                }
            } else if (item.kind === 'string' && item.type === 'text/plain') {
                item.getAsString((text) => {
                    const trimmed = text.trim();
                    if (trimmed.startsWith('data:image/') || trimmed.startsWith('data:application/pdf')) {
                        try {
                            const isPdf = trimmed.includes('data:application/pdf');
                            const ext = isPdf ? 'pdf' : 'png';
                            const file = dataURLtoFile(trimmed, `Pasted-DataUrl-${Date.now()}.${ext}`);
                            if (file) {
                                triggerPasteFeedback(1);
                                processFiles([file]);
                            }
                        } catch (err) {
                            console.warn("Failed to parse pasted base64 data URL:", err);
                        }
                    }
                });
            }
        }
    }

    if (filesToProcess.length > 0) {
        e.preventDefault();
        triggerPasteFeedback(filesToProcess.length);
        processFiles(filesToProcess);
    }
}

export async function handlePasteButtonClick(e) {
    if (e) {
        e.preventDefault();
        e.stopPropagation();
    }

    if (navigator.clipboard && typeof navigator.clipboard.read === 'function') {
        try {
            const clipboardItems = await navigator.clipboard.read();
            const pastedFiles = [];

            for (let i = 0; i < clipboardItems.length; i++) {
                const item = clipboardItems[i];
                for (const type of item.types) {
                    if (type.startsWith('image/') || type === 'application/pdf') {
                        const blob = await item.getType(type);
                        const isPdf = type === 'application/pdf';
                        const ext = isPdf ? 'pdf' : type.split('/')[1];
                        const fileName = `Pasted-Item-${Date.now()}-${i + 1}.${ext === 'jpeg' ? 'jpg' : ext}`;
                        const file = new File([blob], fileName, { type });
                        pastedFiles.push(file);
                        break;
                    }
                }
            }

            if (pastedFiles.length > 0) {
                triggerPasteFeedback(pastedFiles.length);
                processFiles(pastedFiles);
                return;
            } else {
                showToast("No images or PDFs found in clipboard. Press Ctrl+V to paste your clipboard!");
                return;
            }
        } catch (err) {
            console.warn("Async clipboard read blocked or unavailable:", err);
            showToast("Press Ctrl+V (or Cmd+V) anywhere to paste your copied image or PDF!");
        }
    } else {
        showToast("Press Ctrl+V (or Cmd+V) anywhere to paste your copied image or PDF!");
    }
}

export function dataURLtoFile(dataurl, filename) {
    const arr = dataurl.split(',');
    const mimeMatch = arr[0].match(/:(.*?);/);
    const mime = mimeMatch ? mimeMatch[1] : 'image/png';
    const bstr = atob(arr[1]);
    let n = bstr.length;
    const u8arr = new Uint8Array(n);
    while (n--) {
        u8arr[n] = bstr.charCodeAt(n);
    }
    return new File([u8arr], filename, { type: mime });
}

export function triggerPasteFeedback(count) {
    if (DOM.dropZone) {
        DOM.dropZone.classList.add('dragover');
        setTimeout(() => {
            DOM.dropZone.classList.remove('dragover');
        }, 600);
    }
    showToast(`Pasted ${count} item${count > 1 ? 's' : ''} from clipboard!`);
}


export function applyBatchQuality(qualityVal) {
    const q = Math.max(10, Math.min(100, qualityVal));
    STATE.settings.imageQuality = q;
    STATE.settings.batchQuality = String(q);
    STATE.compiledCache = null;

    if (STATE.files.length === 0) return;

    STATE.files.forEach(fileObj => {
        fileObj.quality = q;
        fileObj.exactPdfSize = null;
        fileObj.sizeFingerprint = null;
    });

    DOM.imageListContainer.querySelectorAll('.inline-quality-slider').forEach(slider => {
        slider.value = q;
    });
    DOM.imageListContainer.querySelectorAll('.inline-quality-badge').forEach(badge => {
        badge.textContent = q === 100 ? 'Original' : `${q}%`;
    });
    DOM.imageListContainer.querySelectorAll('.individual-pdf-size-badge').forEach(badge => {
        updateSizeBadge(badge, 'Size', 'wait');
    });
    if (DOM.estimatedPdfSize) {
        updateSizeBadge(DOM.estimatedPdfSize, 'Total Estimate Size', 'wait');
    }

    debouncedRecalculate(null, 50);
    showToast(`Applied ${q === 100 ? 'Original (100%)' : q + '%'} quality to all ${STATE.files.length} item${STATE.files.length > 1 ? 's' : ''}`, { type: 'success' });
}

// Prompt the user for a password when an uploaded PDF is locked
function promptPdfPassword(fileName, { isRetry = false } = {}) {
    const modal = document.getElementById('pdfUnlockModal');
    const nameEl = document.getElementById('pdfUnlockFilename');
    const input = document.getElementById('pdfUnlockInput');
    const errorEl = document.getElementById('pdfUnlockError');
    const btnConfirm = document.getElementById('btnConfirmUnlock');
    const btnCancel = document.getElementById('btnCancelUnlock');

    if (!modal || !input || !btnConfirm || !btnCancel) {
        return Promise.resolve(null);
    }

    if (nameEl) nameEl.textContent = fileName;
    if (errorEl) errorEl.textContent = isRetry ? 'Incorrect password. Please try again.' : '';
    input.value = '';
    modal.classList.add('active');
    modal.setAttribute('aria-hidden', 'false');

    return new Promise(resolve => {
        const cleanup = (result) => {
            modal.classList.remove('active');
            modal.setAttribute('aria-hidden', 'true');
            btnConfirm.removeEventListener('click', onConfirm);
            btnCancel.removeEventListener('click', onCancel);
            input.removeEventListener('keydown', onKeyDown);
            modal.removeEventListener('click', onBackdrop);
            resolve(result);
        };
        const onConfirm = () => {
            const pwd = input.value;
            if (!pwd) {
                if (errorEl) errorEl.textContent = 'Please enter a password.';
                input.focus();
                return;
            }
            cleanup(pwd);
        };
        const onCancel = () => cleanup(null);
        const onKeyDown = (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                onConfirm();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                onCancel();
            }
        };
        const onBackdrop = (e) => {
            if (e.target === modal) onCancel();
        };

        btnConfirm.addEventListener('click', onConfirm);
        btnCancel.addEventListener('click', onCancel);
        input.addEventListener('keydown', onKeyDown);
        modal.addEventListener('click', onBackdrop);
        requestAnimationFrame(() => input.focus());
    });
}

const PDF_JS_WORKER_URL = 'lib/pdf-render-worker.js?v=4';
const PDF_PDFIUM_WORKER_URL = 'lib/pdfium-render-worker.js?v=2';
const PDF_PDFIUM_WASM_URL = 'lib/pdfium-fast.wasm?v=2';
const PDF_POOL_IDLE_TTL_MS = 90000;
const PDF_WASM_SIMD_PROBE = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
    0x03, 0x02, 0x01, 0x00,
    0x0a, 0x08, 0x01, 0x06, 0x00, 0x41, 0x00, 0xfd, 0x0f, 0x0b
]);
const pdfIdleWorkerPool = [];
let pdfPoolIdleTimer = null;
let activePdfWorkerCount = 0;
let _sharedPdfiumWasmModulePromise = null;
let _pdfiumEngineDisabled = false;
let _pdfJsLoadPromise = null;
const _wasmSentWorkers = new WeakSet();

async function ensurePdfJsLoaded() {
    if (typeof pdfjsLib !== 'undefined') {
        if (pdfjsLib.GlobalWorkerOptions) {
            pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';
        }
        return pdfjsLib;
    }
    if (_pdfJsLoadPromise) return _pdfJsLoadPromise;
    _pdfJsLoadPromise = new Promise((resolve, reject) => {
        if (typeof document === 'undefined' || !document.head) {
            reject(new Error('PDF.js fallback unavailable in non-DOM context'));
            return;
        }
        const script = document.createElement('script');
        script.src = 'lib/pdf.min.js';
        script.async = true;
        script.onload = () => {
            if (typeof pdfjsLib !== 'undefined') {
                if (pdfjsLib.GlobalWorkerOptions) {
                    pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';
                }
                resolve(pdfjsLib);
            } else {
                reject(new Error('PDF.js loaded without pdfjsLib global'));
            }
        };
        script.onerror = () => reject(new Error('Failed to load lib/pdf.min.js'));
        document.head.appendChild(script);
    }).catch((err) => {
        _pdfJsLoadPromise = null;
        throw err;
    });
    return _pdfJsLoadPromise;
}

export function supportsPdfiumWasm() {
    if (_pdfiumEngineDisabled) return false;
    if (typeof location !== 'undefined' && location.protocol === 'file:') return false;
    if (typeof WebAssembly !== 'object' || typeof WebAssembly.validate !== 'function') return false;
    try {
        return WebAssembly.validate(PDF_WASM_SIMD_PROBE);
    } catch (_) {
        return false;
    }
}

function getPreferredPdfEngine() {
    return (supportsPdfiumWasm() && canUsePdfWorkerPool()) ? 'pdfium' : 'pdfjs';
}

async function getSharedPdfiumWasmModule() {
    if (_pdfiumEngineDisabled) return null;
    if (_sharedPdfiumWasmModulePromise) return _sharedPdfiumWasmModulePromise;

    _sharedPdfiumWasmModulePromise = (async () => {
        const res = await fetch(PDF_PDFIUM_WASM_URL);
        if (!res.ok) {
            throw new Error(`Failed to fetch PDFium WASM (${res.status})`);
        }
        if (typeof WebAssembly.compileStreaming === 'function') {
            try {
                return await WebAssembly.compileStreaming(res.clone());
            } catch (_) { }
        }
        const bytes = await res.arrayBuffer();
        return await WebAssembly.compile(bytes);
    })().catch((err) => {
        console.warn('PDFium WASM disabled, falling back to PDF.js:', err);
        _pdfiumEngineDisabled = true;
        _sharedPdfiumWasmModulePromise = null;
        return null;
    });

    return _sharedPdfiumWasmModulePromise;
}

function attachPdfiumWasmIfNeeded(worker, payload, wasmModule) {
    if (worker?._pdfEngine === 'pdfium' && wasmModule && !_wasmSentWorkers.has(worker)) {
        _wasmSentWorkers.add(worker);
        return { ...payload, wasmModule };
    }
    return payload;
}

export function getPdfWorkerPoolSize() {
    const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
    return isMobileDevice()
        ? Math.max(2, Math.min(3, cores))
        : Math.max(2, Math.min(6, cores));
}

function canUsePdfWorkerPool() {
    return typeof Worker === 'function'
        && typeof OffscreenCanvas === 'function'
        && typeof OffscreenCanvas.prototype?.convertToBlob === 'function';
}

function hasPdfEncryptMarker(bytes) {
    if (!bytes || bytes.length < 8) return false;
    // Scan header and tail trailer region in <0.5ms for ASCII "/Encrypt"
    const needle = [47, 69, 110, 99, 114, 121, 112, 116];
    const scanSlice = (start, end) => {
        const limit = end - needle.length;
        outer: for (let i = start; i <= limit; i++) {
            for (let j = 0; j < needle.length; j++) {
                if (bytes[i + j] !== needle[j]) continue outer;
            }
            return true;
        }
        return false;
    };
    const headEnd = Math.min(bytes.length, 65536);
    if (scanSlice(0, headEnd)) return true;
    const tailStart = Math.max(headEnd, bytes.length - 131072);
    return tailStart < bytes.length && scanSlice(tailStart, bytes.length);
}

function schedulePdfPoolCleanup() {
    if (pdfPoolIdleTimer) clearTimeout(pdfPoolIdleTimer);
    pdfPoolIdleTimer = setTimeout(() => {
        pdfPoolIdleTimer = null;
        while (pdfIdleWorkerPool.length > 0) {
            const worker = pdfIdleWorkerPool.pop();
            try { worker.terminate(); } catch (_) { }
        }
    }, PDF_POOL_IDLE_TTL_MS);
}

function spawnPdfWorker(engine) {
    const worker = new Worker(engine === 'pdfium' ? PDF_PDFIUM_WORKER_URL : PDF_JS_WORKER_URL);
    worker._pdfEngine = engine;
    worker._lastHeapBytes = 0;
    return worker;
}

export function prewarmPdfRenderWorkers(targetCount = getPdfWorkerPoolSize()) {
    try {
        if (typeof location !== 'undefined' && location.protocol === 'file:') return;
        const usePdfium = supportsPdfiumWasm();
        if (!canUsePdfWorkerPool()) return;
        if (!usePdfium) {
            ensurePdfJsLoaded().catch(() => { });
        }
        if (pdfPoolIdleTimer) {
            clearTimeout(pdfPoolIdleTimer);
            pdfPoolIdleTimer = null;
        }
        const engine = usePdfium ? 'pdfium' : 'pdfjs';
        const cappedTarget = Math.max(1, Math.min(getPdfWorkerPoolSize(), targetCount));
        while (pdfIdleWorkerPool.length + activePdfWorkerCount < cappedTarget) {
            pdfIdleWorkerPool.push(spawnPdfWorker(engine));
        }
        if (pdfIdleWorkerPool.length > 0) {
            schedulePdfPoolCleanup();
        }
        if (usePdfium) {
            getSharedPdfiumWasmModule().then((wasmModule) => {
                if (!wasmModule) {
                    terminatePdfRenderWorkers();
                    return;
                }
                for (const w of pdfIdleWorkerPool) {
                    if (w._pdfEngine === 'pdfium' && !_wasmSentWorkers.has(w)) {
                        _wasmSentWorkers.add(w);
                        try {
                            w.postMessage({ type: 'warmup', id: `warmup_${Date.now()}`, wasmModule });
                        } catch (_) { }
                    }
                }
            });
        }
    } catch (_) { }
}

export function terminatePdfRenderWorkers() {
    if (pdfPoolIdleTimer) {
        clearTimeout(pdfPoolIdleTimer);
        pdfPoolIdleTimer = null;
    }
    while (pdfIdleWorkerPool.length > 0) {
        const worker = pdfIdleWorkerPool.pop();
        try { worker.terminate(); } catch (_) { }
    }
}

function acquirePdfRenderWorkers(count, engine = getPreferredPdfEngine()) {
    if (pdfPoolIdleTimer) {
        clearTimeout(pdfPoolIdleTimer);
        pdfPoolIdleTimer = null;
    }
    const acquired = [];
    while (acquired.length < count && pdfIdleWorkerPool.length > 0) {
        const worker = pdfIdleWorkerPool.pop();
        if (worker._pdfEngine === engine) {
            acquired.push(worker);
        } else {
            try { worker.terminate(); } catch (_) { }
        }
    }
    while (acquired.length < count) {
        acquired.push(spawnPdfWorker(engine));
    }
    activePdfWorkerCount += acquired.length;
    return acquired;
}

function releasePdfRenderWorkers(workers, maxRetain = 4) {
    activePdfWorkerCount = Math.max(0, activePdfWorkerCount - workers.length);
    const preferredEngine = getPreferredPdfEngine();
    const maxWasmHeapBytes = isMobileDevice() ? 128 * 1024 * 1024 : 384 * 1024 * 1024;
    for (const worker of workers) {
        if (!worker) continue;
        const oversizedWasm = worker._pdfEngine === 'pdfium' && (worker._lastHeapBytes || 0) > maxWasmHeapBytes;
        const mismatchedEngine = worker._pdfEngine && worker._pdfEngine !== preferredEngine;
        if (!oversizedWasm && !mismatchedEngine && pdfIdleWorkerPool.length < maxRetain) {
            pdfIdleWorkerPool.push(worker);
        } else {
            try { worker.terminate(); } catch (_) { }
        }
    }
    if (pdfIdleWorkerPool.length > 0) {
        schedulePdfPoolCleanup();
    }
}

async function persistBlobWithBackpressure(key, blob) {
    const putPromise = blobVault.put(key, blob);
    const isMobile = isMobileDevice();
    const maxPendingCount = isMobile ? 16 : 32;
    const maxPendingBytes = isMobile ? 28 * 1024 * 1024 : 96 * 1024 * 1024;
    if (blobVault.pendingWriteCount >= maxPendingCount || blobVault.pendingWriteBytes >= maxPendingBytes) {
        await putPromise;
    } else {
        putPromise.catch(() => { });
    }
}

async function recordRenderedPdfPage({ pageNum, totalPages, baseName, res, pageRecords, persistTasks }) {
    if (res.pageBlob) {
        const { pageRecord, persistPromise, thumbReadyPromise } = persistPdfPageRecord({
            pageNum: res.pageNum,
            totalPages,
            baseName,
            pageBlob: res.pageBlob,
            thumbBlob: res.thumbBlob,
            origW: res.origW,
            origH: res.origH
        });
        if (thumbReadyPromise) {
            pageRecord.thumbUrl = await thumbReadyPromise;
        }
        pageRecords[res.pageNum - 1] = pageRecord;
        persistTasks.push(persistPromise);
    } else {
        pageRecords[(res.pageNum || pageNum) - 1] = null;
    }
}

function persistPdfPageRecord({ pageNum, totalPages, baseName, pageBlob, thumbBlob, origW, origH }) {
    const pageBytes = pageBlob.size;
    const pageName = `${baseName}-p${pageNum}.jpg`;
    const pageFile = new File([pageBlob], pageName, { type: 'image/jpeg' });
    const recordId = Date.now() + Math.random().toString(36).substr(2, 5);
    const origKey = `orig-${recordId}`;

    const persistPromise = persistBlobWithBackpressure(origKey, pageFile);
    let thumbUrl = thumbBlob ? URL.createObjectURL(thumbBlob) : null;
    const thumbReadyPromise = thumbUrl
        ? null
        : createMicroThumbnail(pageBlob, 160)
            .then((generatedThumb) => generatedThumb || URL.createObjectURL(pageBlob))
            .catch(() => URL.createObjectURL(pageBlob));

    const pageRecord = {
        id: recordId,
        _origBlobKey: origKey,
        _curBlobKey: origKey,
        _originalFileRef: null,
        _currentFileRef: null,
        isEdited: false,
        editCount: 0,
        thumbUrl,
        quality: 100,
        originalWidth: origW,
        originalHeight: origH,
        width: origW,
        height: origH,
        name: pageName,
        originalBytes: pageBytes,
        currentBytes: pageBytes,
        exactPdfSize: pageBytes + 1500,
        sizeText: formatFileSize(pageBytes),
        originalType: 'image/jpeg',
        type: 'image/jpeg',
        isPdfPage: true,
        pdfPageNum: pageNum,
        pdfTotalPages: totalPages
    };
    pageRecord.sizeFingerprint = getFileSizeFingerprint(pageRecord);
    return { pageRecord, persistPromise, thumbReadyPromise };
}

function callPdfRenderWorker(worker, payload, transfer = [], onPasswordPrompt = null) {
    return new Promise((resolve, reject) => {
        const id = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const onMessage = (ev) => {
            if (!ev.data || ev.data.id !== id) return;
            if (ev.data.type === 'needPassword') {
                if (!onPasswordPrompt) {
                    worker.postMessage({ type: 'passwordReply', id, password: null });
                    return;
                }
                Promise.resolve(onPasswordPrompt(ev.data.reason))
                    .then((pwd) => worker.postMessage({ type: 'passwordReply', id, password: pwd }))
                    .catch(() => worker.postMessage({ type: 'passwordReply', id, password: null }));
                return;
            }
            worker.removeEventListener('message', onMessage);
            worker.removeEventListener('error', onError);
            if (typeof ev.data.heapBytes === 'number') {
                worker._lastHeapBytes = ev.data.heapBytes;
            }
            if (ev.data.ok) resolve(ev.data);
            else {
                const err = new Error(ev.data.error || 'PDF worker execution failed');
                if (ev.data.errorName) err.name = ev.data.errorName;
                reject(err);
            }
        };
        const onError = (err) => {
            worker.removeEventListener('message', onMessage);
            worker.removeEventListener('error', onError);
            reject(new Error(err?.message || 'PDF worker crashed'));
        };
        worker.addEventListener('message', onMessage);
        worker.addEventListener('error', onError);
        worker.postMessage({ ...payload, id }, transfer);
    });
}

// Render all pages of a PDF cleanly using the warm multi-worker pool (lazy PDF.js fallback if needed)
export async function processPdfFile(file, {
    onPasswordWaitMs = null,
    progressPrefix = '',
    preloadedBufferPromise = null,
    keepCanvasBuffers = false,
    forcePdfJsFallback = false
} = {}) {
    const workerPoolSupported = canUsePdfWorkerPool();
    const wantsPdfium = !forcePdfJsFallback && workerPoolSupported && supportsPdfiumWasm();

    try {
        const wasmModulePromise = wantsPdfium ? getSharedPdfiumWasmModule() : Promise.resolve(null);
        const masterBytes = new Uint8Array(
            (preloadedBufferPromise ? await preloadedBufferPromise : null)
            || (await file.arrayBuffer())
        );
        const baseName = file.name.replace(/\.[^/.]+$/, "");
        const scale = 2.0;

        let verifiedPassword = undefined;
        let cancelledByUser = false;
        let totalPages = 0;
        let pageRecords = null;
        let completedCount = 0;

        const targetPoolSize = getPdfWorkerPoolSize();
        const maybeEncrypted = hasPdfEncryptMarker(masterBytes);
        const sharedPdfiumWasm = await wasmModulePromise;
        const activeEngine = (!forcePdfJsFallback && workerPoolSupported && sharedPdfiumWasm) ? 'pdfium' : 'pdfjs';
        if (activeEngine === 'pdfjs') {
            await ensurePdfJsLoaded().catch(() => null);
        }

        const promptWithWaitTracking = async (isRetry) => {
            const t0 = performance.now();
            const entered = await promptPdfPassword(file.name, { isRetry });
            if (onPasswordWaitMs) onPasswordWaitMs(performance.now() - t0);
            return entered;
        };

        // Throttle sticky progress updates cleanly at ~60ms rAF intervals for smooth 1..N updates
        let progressRafId = 0;
        let lastProgressPaintMs = 0;
        const cancelProgressRaf = () => {
            if (progressRafId && typeof cancelAnimationFrame === 'function') {
                cancelAnimationFrame(progressRafId);
                progressRafId = 0;
            }
        };
        const paintProgressText = () => {
            if (!DOM.stickyProgressText || totalPages <= 0) return;
            lastProgressPaintMs = performance.now();
            DOM.stickyProgressText.textContent = `${progressPrefix}Imported ${completedCount} of ${totalPages} pages...`;
        };
        const scheduleProgressPaint = (isFinal) => {
            if (!DOM.stickyProgressText) return;
            const now = performance.now();
            if (isFinal || now - lastProgressPaintMs >= 60 || typeof requestAnimationFrame !== 'function') {
                cancelProgressRaf();
                paintProgressText();
            } else if (!progressRafId) {
                progressRafId = requestAnimationFrame(() => {
                    progressRafId = 0;
                    paintProgressText();
                });
            }
        };
        const markPageDone = (pageIdx, record) => {
            pageRecords[pageIdx] = record;
            completedCount++;
            scheduleProgressPaint(completedCount >= totalPages);
        };

        let poolSucceeded = false;
        if (workerPoolSupported && (activeEngine === 'pdfium' || typeof pdfjsLib !== 'undefined')) {
            const activeWorkers = [];
            let healthyPool = true;
            try {
                // PDFium opens in <10ms, so probe numPages on 1 worker first before copying to extras;
                // PDF.js overlaps slow document parsing upfront for unencrypted files.
                const desiredUpfront = (activeEngine === 'pdfium' || maybeEncrypted) ? 1 : targetPoolSize;
                activeWorkers.push(...acquirePdfRenderWorkers(desiredUpfront, activeEngine));
                const primaryWorker = activeWorkers[0];
                const initialExtras = activeWorkers.slice(1);

                const onPrimaryNeedPassword = async (reason) => {
                    const incorrectCode = (typeof pdfjsLib !== 'undefined' && pdfjsLib.PasswordResponses)
                        ? pdfjsLib.PasswordResponses.INCORRECT_PASSWORD
                        : 2;
                    const isRetry = reason === incorrectCode;
                    const entered = await promptWithWaitTracking(isRetry);
                    if (entered === null) {
                        cancelledByUser = true;
                        return null;
                    }
                    verifiedPassword = entered;
                    if (DOM.stickyProgressText) {
                        DOM.stickyProgressText.textContent = `${progressPrefix}Unlocking ${file.name}...`;
                    }
                    return entered;
                };

                const primaryBuf = masterBytes.slice().buffer;
                const primaryInitPromise = callPdfRenderWorker(
                    primaryWorker,
                    attachPdfiumWasmIfNeeded(
                        primaryWorker,
                        { type: 'init', buffer: primaryBuf, interactivePassword: true },
                        sharedPdfiumWasm
                    ),
                    [primaryBuf],
                    onPrimaryNeedPassword
                );

                const parallelExtraInits = initialExtras.map((worker) => {
                    const copyBuf = masterBytes.slice().buffer;
                    return callPdfRenderWorker(
                        worker,
                        attachPdfiumWasmIfNeeded(
                            worker,
                            { type: 'init', buffer: copyBuf, interactivePassword: false },
                            sharedPdfiumWasm
                        ),
                        [copyBuf]
                    )
                        .then((res) => ({ worker, ok: true, res }))
                        .catch((err) => ({ worker, ok: false, err }));
                });

                const initRes = await primaryInitPromise;

                if (cancelledByUser || initRes.cancelled) {
                    await Promise.allSettled(parallelExtraInits);
                    await Promise.allSettled(activeWorkers.map(w => callPdfRenderWorker(w, { type: 'releaseDoc', shrinkCanvases: !keepCanvasBuffers })));
                    return [];
                }

                totalPages = initRes.numPages;
                pageRecords = new Array(totalPages);

                let extraWorkers = initialExtras;
                if (desiredUpfront === 1 && targetPoolSize > 1) {
                    const minPagesForMulti = maybeEncrypted ? 4 : 2;
                    const neededExtras = totalPages >= minPagesForMulti
                        ? Math.min(totalPages - 1, targetPoolSize - 1)
                        : 0;
                    if (neededExtras > extraWorkers.length) {
                        const more = acquirePdfRenderWorkers(neededExtras - extraWorkers.length, activeEngine);
                        activeWorkers.push(...more);
                        extraWorkers = [...extraWorkers, ...more];
                    }
                }

                let nextPageNum = 1;
                const inFlightPersistTasks = [];

                const runWorkerLoop = async (worker) => {
                    while (nextPageNum <= totalPages) {
                        const pageNum = nextPageNum++;
                        const res = await callPdfRenderWorker(worker, { type: 'renderPage', pageNum, scale });
                        await recordRenderedPdfPage({
                            pageNum,
                            totalPages,
                            baseName,
                            res,
                            pageRecords,
                            persistTasks: inFlightPersistTasks
                        });
                        completedCount++;
                        scheduleProgressPaint(completedCount >= totalPages);
                    }
                };

                await Promise.all([
                    runWorkerLoop(primaryWorker),
                    ...extraWorkers.map(async (worker, idx) => {
                        if (idx < parallelExtraInits.length) {
                            const parallelResult = await parallelExtraInits[idx];
                            if (!parallelResult.ok) {
                                if (parallelResult.err?.name === 'PasswordException' && verifiedPassword !== undefined && totalPages >= 4) {
                                    const copyBuf = masterBytes.slice().buffer;
                                    await callPdfRenderWorker(
                                        worker,
                                        attachPdfiumWasmIfNeeded(
                                            worker,
                                            { type: 'init', buffer: copyBuf, password: verifiedPassword },
                                            sharedPdfiumWasm
                                        ),
                                        [copyBuf]
                                    );
                                } else if (parallelResult.err?.name !== 'PasswordException') {
                                    throw parallelResult.err;
                                } else {
                                    return;
                                }
                            }
                        } else {
                            const copyBuf = masterBytes.slice().buffer;
                            await callPdfRenderWorker(
                                worker,
                                attachPdfiumWasmIfNeeded(
                                    worker,
                                    { type: 'init', buffer: copyBuf, password: verifiedPassword },
                                    sharedPdfiumWasm
                                ),
                                [copyBuf]
                            );
                        }
                        if (nextPageNum <= totalPages) {
                            await runWorkerLoop(worker);
                        }
                    })
                ]);

                cancelProgressRaf();
                await Promise.all(inFlightPersistTasks);
                await Promise.allSettled(activeWorkers.map(w => callPdfRenderWorker(w, { type: 'releaseDoc', shrinkCanvases: !keepCanvasBuffers })));
                poolSucceeded = true;
            } catch (poolErr) {
                healthyPool = false;
                cancelProgressRaf();
                console.warn(`Multi-worker PDF (${activeEngine}) pool fallback:`, poolErr);
                activePdfWorkerCount = Math.max(0, activePdfWorkerCount - activeWorkers.length);
                activeWorkers.forEach(w => { try { w.terminate(); } catch (_) { } });
            } finally {
                cancelProgressRaf();
                if (healthyPool && activeWorkers.length > 0) {
                    releasePdfRenderWorkers(activeWorkers, targetPoolSize);
                }
            }
        }

        if (!poolSucceeded) {
            await ensurePdfJsLoaded();
            const loadingTask = pdfjsLib.getDocument(
                verifiedPassword !== undefined
                    ? { data: masterBytes.slice(), password: verifiedPassword }
                    : { data: masterBytes.slice() }
            );
            loadingTask.onPassword = async (updatePassword, reason) => {
                const isRetry = reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD;
                const entered = await promptWithWaitTracking(isRetry);
                if (entered === null) {
                    cancelledByUser = true;
                    loadingTask.destroy();
                    return;
                }
                verifiedPassword = entered;
                if (DOM.stickyProgressText) {
                    DOM.stickyProgressText.textContent = `${progressPrefix}Unlocking ${file.name}...`;
                }
                updatePassword(entered);
            };

            let pdf;
            try {
                pdf = await loadingTask.promise;
            } catch (err) {
                if (cancelledByUser) return [];
                throw err;
            }

            if (!pageRecords) {
                totalPages = pdf.numPages;
                pageRecords = new Array(totalPages);
            }

            const persistTasks = [];
            for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
                if (pageRecords[pageNum - 1] !== undefined) continue;
                if (DOM.stickyProgressText) {
                    DOM.stickyProgressText.textContent = `${progressPrefix}Importing page ${pageNum} of ${totalPages}...`;
                }
                const page = await pdf.getPage(pageNum);
                const baseVP = page.getViewport({ scale: 1.0 });
                const maxBaseDim = Math.max(baseVP.width, baseVP.height);
                const pageScale = (!maxBaseDim || maxBaseDim * scale <= 2400)
                    ? scale
                    : Math.max(1.0, Math.min(scale, 2400 / maxBaseDim));
                const viewport = pageScale === 1.0 ? baseVP : page.getViewport({ scale: pageScale });
                const canvas = document.createElement('canvas');
                canvas.width = Math.max(1, Math.round(viewport.width));
                canvas.height = Math.max(1, Math.round(viewport.height));
                const ctx = canvas.getContext('2d', { alpha: false });

                await page.render({
                    canvasContext: ctx,
                    viewport,
                    intent: 'print',
                    annotationMode: pdfjsLib.AnnotationMode?.DISABLE ?? 0
                }).promise;
                const pageBlob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.98));
                canvas.width = 0;
                canvas.height = 0;
                page.cleanup();

                if (!pageBlob) {
                    markPageDone(pageNum - 1, null);
                    continue;
                }

                const origW = Math.max(1, Math.round(viewport.width / pageScale));
                const origH = Math.max(1, Math.round(viewport.height / pageScale));
                const { pageRecord, persistPromise, thumbReadyPromise } = persistPdfPageRecord({
                    pageNum,
                    totalPages,
                    baseName,
                    pageBlob,
                    thumbBlob: null,
                    origW,
                    origH
                });
                pageRecord.thumbUrl = await thumbReadyPromise;
                markPageDone(pageNum - 1, pageRecord);
                persistTasks.push(persistPromise);
            }
            cancelProgressRaf();
            await Promise.all(persistTasks);
            await pdf.destroy();
        }

        return pageRecords ? pageRecords.filter(Boolean) : [];
    } catch (err) {
        console.error("Failed to parse PDF file:", file.name, err);
        showToast(`Failed to import "${file.name}". It may be password-protected or corrupted.`, { type: 'error' });
        return [];
    }
}


// Optimized Modern Image Processing Pipeline:
// Tier 0 (Native) -> Tier 0.5 (WebCodecs Hardware) -> Tier 1 (WASM SIMD + Shared Module Pool) -> Tier 2/3 Fallbacks
export async function processSingleImageFile(file, options = {}) {
    const { silentToast = false, deferSizeCalc = false } = options;
    let fileToProcess = file;
    let resolvedType = file.type;
    let heicDims = null;
    let heicThumbBlob = null;
    let isHeicConverted = false;
    const ext = file.name ? file.name.split('.').pop().toLowerCase() : '';
    const isHeic = ext === 'heic' || ext === 'heif' || (resolvedType && (resolvedType.includes('heic') || resolvedType.includes('heif')));

    if (isHeic) {
        const heicResult = await transcodeHeicIfNeeded(file, { silentToast });
        fileToProcess = heicResult.file;
        resolvedType = heicResult.resolvedType;
        heicDims = heicResult.heicDims;
        heicThumbBlob = heicResult.heicThumbBlob;
        isHeicConverted = heicResult.isHeicConverted;
    }

    if (!resolvedType || resolvedType === 'application/octet-stream') {
        const fileExt = fileToProcess.name ? fileToProcess.name.split('.').pop().toLowerCase() : '';
        if (fileExt === 'png') resolvedType = 'image/png';
        else if (fileExt === 'webp') resolvedType = 'image/webp';
        else if (fileExt === 'svg') resolvedType = 'image/svg+xml';
        else if (fileExt === 'gif') resolvedType = 'image/gif';
        else resolvedType = 'image/jpeg';
    }

    // Fast dimensions: If already resolved from HEIC, bypass re-decoding
    let dims = heicDims;
    if (!dims) {
        dims = await getFastImageDimensions(fileToProcess);
    }

    if (!dims) {
        showToast(`Unable to decode "${fileToProcess.name}".`, { type: 'error' });
        return [];
    }

    const approxBytes = fileToProcess.size;
    let thumbUrl = null;
    if (heicThumbBlob) {
        thumbUrl = URL.createObjectURL(heicThumbBlob);
    } else {
        try {
            thumbUrl = await createMicroThumbnail(fileToProcess, 160);
        } catch (_) { }
    }
    if (!thumbUrl) {
        thumbUrl = URL.createObjectURL(fileToProcess);
    }

    const recordId = Date.now() + Math.random().toString(36).substr(2, 5);
    let origBlobKey = null;
    if (isHeicConverted) {
        origBlobKey = `orig-${recordId}`;
        await persistBlobWithBackpressure(origBlobKey, fileToProcess);
    }

    const fileRecord = {
        id: recordId,
        _origBlobKey: origBlobKey,
        _curBlobKey: origBlobKey,
        _originalFileRef: isHeicConverted ? null : fileToProcess,
        _currentFileRef: isHeicConverted ? null : fileToProcess,
        _wasHeicConverted: isHeicConverted,
        isEdited: false,
        editCount: 0,
        thumbUrl: thumbUrl,
        quality: 100,
        originalWidth: dims.width,
        originalHeight: dims.height,
        width: dims.width,
        height: dims.height,
        name: fileToProcess.name,
        originalBytes: approxBytes,
        currentBytes: approxBytes,
        exactPdfSize: approxBytes + 1500,
        sizeText: formatFileSize(approxBytes),
        originalType: resolvedType,
        type: resolvedType
    };

    const isJpeg = (resolvedType === 'image/jpeg' || resolvedType === 'image/jpg');
    if (!isJpeg) {
        if (deferSizeCalc) {
            fileRecord.exactPdfSize = null;
            fileRecord.sizeFingerprint = null;
            return [fileRecord];
        }
        try {
            const processed = await processQualityRatio(
                null,
                resolvedType,
                100,
                approxBytes,
                fileRecord,
                true
            );
            if (processed && processed.byteSize) {
                fileRecord.exactPdfSize = processed.byteSize + 1500;
            }
        } catch (_) { }
    }

    fileRecord.sizeFingerprint = getFileSizeFingerprint(fileRecord);

    return [fileRecord];
}

// Parse uploaded assets (Images, HEIC, and PDFs)
export async function processFiles(files) {
    const validFiles = Array.from(files).filter(f => {
        if (f.type && (f.type.startsWith('image/') || f.type === 'application/pdf')) {
            return true;
        }
        if (f.name) {
            const ext = f.name.split('.').pop().toLowerCase();
            const validExtensions = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'svg', 'heic', 'heif', 'bmp', 'tiff', 'pdf'];
            return validExtensions.includes(ext);
        }
        return false;
    });

    if (validFiles.length === 0) {
        showToast('Please select valid image files (JPEG, PNG, WebP, HEIC) or PDFs.', { type: 'error' });
        return;
    }

    let heicCount = 0;
    let pdfCount = 0;
    validFiles.forEach(file => {
        const ext = file.name ? file.name.split('.').pop().toLowerCase() : '';
        const isHeicFile = ext === 'heic' || ext === 'heif' || (file.type && (file.type.includes('heic') || file.type.includes('heif')));
        const isPdfFile = ext === 'pdf' || (file.type && file.type.includes('pdf'));
        if (isHeicFile) heicCount++;
        if (isPdfFile) pdfCount++;
    });

    if (heicCount > 0) {
        prewarmHeicWorker(heicCount);
    }
    if (pdfCount > 0) {
        prewarmPdfRenderWorkers(getPdfWorkerPoolSize());
    }

    if (heicCount > 0 || pdfCount > 0) {
        await new Promise(r => setTimeout(r, 16));
    }

    const batchStartMs = performance.now();
    const isBatch = validFiles.length > 1;

    // Show full-bar processing in sticky bar across the entire div
    updateStickyProgress(true, isBatch
        ? `Processing 1 of ${validFiles.length}...`
        : 'Processing file...');

    let lastProgressUpdateMs = 0;
    let progressRafId = 0;
    const scheduleProgressText = (completed, total, force = false) => {
        if (!DOM.stickyProgressText || total <= 1) return;
        const now = performance.now();
        if (!force && now - lastProgressUpdateMs < 80) {
            if (!progressRafId && typeof requestAnimationFrame === 'function') {
                progressRafId = requestAnimationFrame(() => {
                    progressRafId = 0;
                    lastProgressUpdateMs = performance.now();
                    if (DOM.stickyProgressText) {
                        DOM.stickyProgressText.textContent = completed > 0
                            ? `Processed ${completed} of ${total}...`
                            : `Processing ${total} images...`;
                    }
                });
            }
            return;
        }
        if (progressRafId && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(progressRafId);
            progressRafId = 0;
        }
        lastProgressUpdateMs = now;
        DOM.stickyProgressText.textContent = completed > 0
            ? `Processed ${completed} of ${total}`
            : `Processing ${total} images...`;
    };

    async function runParallelPool(items, worker, concurrency) {
        const results = new Array(items.length);
        let nextIndex = 0;
        let completedCount = 0;
        const total = items.length;
        const workers = Array.from({ length: Math.min(concurrency, total) }, async () => {
            while (nextIndex < total) {
                const index = nextIndex++;
                try {
                    results[index] = await worker(items[index], index);
                } catch (poolErr) {
                    console.error("Pool processing error for item", index, poolErr);
                    results[index] = [];
                }
                completedCount++;
                scheduleProgressText(completedCount, total, completedCount === total);
            }
        });
        await Promise.all(workers);
        if (progressRafId && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(progressRafId);
            progressRafId = 0;
        }
        return results;
    }

    try {
        let pausedPasswordWaitMs = 0;
        const resultsArray = new Array(validFiles.length);
        const imageItems = [];
        const pdfItems = [];

        validFiles.forEach((file, origIndex) => {
            const ext = file.name ? file.name.split('.').pop().toLowerCase() : '';
            const isPdf = ext === 'pdf' || (file.type && file.type === 'application/pdf');
            if (isPdf) {
                pdfItems.push({ file, origIndex });
            } else {
                imageItems.push({ file, origIndex });
            }
        });

        const runImageItems = async () => {
            if (imageItems.length === 0) return;
            const imgConcurrency = heicCount > 0
                ? getTrueHardwarePowerForHeic()
                : Math.max(4, Math.min(8, (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4));
            await runParallelPool(imageItems, async ({ file, origIndex }) => {
                resultsArray[origIndex] = await processSingleImageFile(file, {
                    silentToast: isBatch,
                    deferSizeCalc: isBatch
                }).catch(err => {
                    console.error("Skipping failed image file during extraction:", file.name, err);
                    return [];
                });
            }, imgConcurrency);
        };

        const processPdfBatchPdfium = async (sharedPdfiumWasm) => {
            const poolSize = getPdfWorkerPoolSize();
            const scale = 2.0;
            const jobs = pdfItems.map(({ file, origIndex }, idx) => {
                let resolveOpen;
                const openDonePromise = new Promise((r) => { resolveOpen = r; });
                return {
                    idx,
                    file,
                    origIndex,
                    baseName: file.name.replace(/\.[^/.]+$/, ''),
                    progressPrefix: `PDF ${idx + 1}/${pdfItems.length} · `,
                    status: 'pending',
                    bytes: null,
                    bufPromise: null,
                    password: undefined,
                    cancelled: false,
                    failed: false,
                    allowHelpers: false,
                    totalPages: 0,
                    nextPageNum: 1,
                    completedCount: 0,
                    activeWorkerCount: 0,
                    pageRecords: null,
                    inFlightPersist: [],
                    openDonePromise,
                    resolveOpen: () => {
                        if (resolveOpen) {
                            const fn = resolveOpen;
                            resolveOpen = null;
                            fn();
                        }
                    }
                };
            });

            const ensureJobBytes = (job) => {
                if (job.bytes) return Promise.resolve(job.bytes);
                if (!job.bufPromise) {
                    job.bufPromise = job.file.arrayBuffer()
                        .then((ab) => {
                            job.bytes = new Uint8Array(ab);
                            return job.bytes;
                        })
                        .finally(() => { job.bufPromise = null; });
                }
                return job.bufPromise;
            };

            const prefetchJobBuffer = (startIdx) => {
                for (let k = startIdx; k < Math.min(jobs.length, startIdx + 2); k++) {
                    if (jobs[k].status === 'pending' && !jobs[k].bytes && !jobs[k].bufPromise) {
                        ensureJobBytes(jobs[k]).catch(() => { });
                    }
                }
            };

            let passwordMutex = Promise.resolve();
            const withPasswordPromptLock = (fn) => {
                const next = passwordMutex.then(fn, fn);
                passwordMutex = next.catch(() => { });
                return next;
            };

            let nextPendingIdx = 0;
            let foregroundIdx = 0;
            let donePdfs = 0;
            let totalDonePages = 0;
            let twoPdfSeqMode = null;

            let batchRafId = 0;
            let lastBatchPaintMs = 0;
            const cancelBatchRaf = () => {
                if (batchRafId && typeof cancelAnimationFrame === 'function') {
                    cancelAnimationFrame(batchRafId);
                    batchRafId = 0;
                }
            };
            const paintBatchProgress = () => {
                if (!DOM.stickyProgressText) return;
                lastBatchPaintMs = performance.now();
                while (foregroundIdx < jobs.length && jobs[foregroundIdx].status === 'done') {
                    foregroundIdx++;
                }
                if (jobs.length === 2 && twoPdfSeqMode) {
                    const fg = jobs[Math.min(foregroundIdx, jobs.length - 1)];
                    if (fg.totalPages > 0) {
                        DOM.stickyProgressText.textContent = `${fg.progressPrefix}Imported ${fg.completedCount} of ${fg.totalPages} pages...`;
                    } else {
                        DOM.stickyProgressText.textContent = `${fg.progressPrefix}Loading ${fg.file.name}...`;
                    }
                } else {
                    DOM.stickyProgressText.textContent = `Imported ${donePdfs} of ${jobs.length} PDFs (${totalDonePages} pages)...`;
                }
            };
            const scheduleBatchProgress = (force = false) => {
                if (!DOM.stickyProgressText) return;
                const now = performance.now();
                if (force || now - lastBatchPaintMs >= 60 || typeof requestAnimationFrame !== 'function') {
                    cancelBatchRaf();
                    paintBatchProgress();
                } else if (!batchRafId) {
                    batchRafId = requestAnimationFrame(() => {
                        batchRafId = 0;
                        paintBatchProgress();
                    });
                }
            };

            prefetchJobBuffer(0);
            const workers = acquirePdfRenderWorkers(Math.min(poolSize, Math.max(2, jobs.length === 2 ? poolSize : Math.min(poolSize, jobs.length))), 'pdfium');
            // For 2-PDF batches, acquire full pool if jobs[0] turns out large (lazy in helper join or upfront poolSize)
            if (jobs.length === 2 && workers.length < poolSize) {
                workers.push(...acquirePdfRenderWorkers(poolSize - workers.length, 'pdfium'));
            }
            const healthyWorkers = [];
            const deadWorkers = [];

            const finalizeJobIfIdle = async (job) => {
                if (job.activeWorkerCount > 0) return;
                try {
                    await Promise.all(job.inFlightPersist);
                } finally {
                    job.bytes = null;
                    job.status = 'done';
                    donePdfs++;
                    resultsArray[job.origIndex] = (job.cancelled || job.failed || !job.pageRecords)
                        ? []
                        : job.pageRecords.filter(Boolean);
                    scheduleBatchProgress(true);
                }
            };

            const renderJobPagesOnWorker = async (worker, job, isOpener) => {
                let docOpenedOnWorker = true;
                try {
                    while (!job.cancelled && !job.failed && job.nextPageNum <= job.totalPages) {
                        const pageNum = job.nextPageNum++;
                        const res = await callPdfRenderWorker(worker, { type: 'renderPage', pageNum, scale });
                        await recordRenderedPdfPage({
                            pageNum,
                            totalPages: job.totalPages,
                            baseName: job.baseName,
                            res,
                            pageRecords: job.pageRecords,
                            persistTasks: job.inFlightPersist
                        });
                        job.completedCount++;
                        totalDonePages++;
                        scheduleBatchProgress(job.completedCount >= job.totalPages);
                    }
                } catch (renderErr) {
                    job.failed = true;
                    console.warn('PDFium batch render fallback triggered for', job.file.name, renderErr);
                    throw renderErr;
                } finally {
                    if (docOpenedOnWorker) {
                        await callPdfRenderWorker(worker, { type: 'releaseDoc', shrinkCanvases: false }).catch(() => { });
                    }
                    job.activeWorkerCount = Math.max(0, job.activeWorkerCount - 1);
                    if (isOpener) job.resolveOpen();
                    await finalizeJobIfIdle(job);
                }
            };

            const runWorkerOnJobQueue = async (worker, workerIdx) => {
                try {
                    while (true) {
                        let job = null;
                        let isOpener = false;

                        // In a 2-PDF batch, let worker 0 open jobs[0] (<10ms) first so 2x30p spreads cleanly on jobs[0]
                        if (jobs.length === 2 && workerIdx > 0 && twoPdfSeqMode === null) {
                            await jobs[0].openDonePromise;
                        }

                        // Priority 1: Join a multi-page rendering job with >= 3 unclaimed pages if in sequential mode or no pending jobs remain
                        const noPendingJobs = nextPendingIdx >= jobs.length;
                        if ((jobs.length === 2 && twoPdfSeqMode === true) || noPendingJobs) {
                            for (const candidate of jobs) {
                                if (
                                    candidate.status === 'rendering' &&
                                    candidate.allowHelpers &&
                                    !candidate.cancelled &&
                                    !candidate.failed &&
                                    (candidate.totalPages - candidate.nextPageNum + 1) >= 3
                                ) {
                                    job = candidate;
                                    break;
                                }
                            }
                        }

                        // Priority 2: Claim the next pending PDF (either concurrent small-PDF execution or tail overlap onto next PDF)
                        if (!job && nextPendingIdx < jobs.length) {
                            job = jobs[nextPendingIdx++];
                            job.status = 'opening';
                            isOpener = true;
                            prefetchJobBuffer(nextPendingIdx);
                        }

                        // Priority 3: If no pending jobs remain, re-check if any rendering job needs help (or await opening jobs)
                        if (!job) {
                            for (const candidate of jobs) {
                                if (
                                    candidate.status === 'rendering' &&
                                    candidate.allowHelpers &&
                                    !candidate.cancelled &&
                                    !candidate.failed &&
                                    (candidate.totalPages - candidate.nextPageNum + 1) >= 3
                                ) {
                                    job = candidate;
                                    break;
                                }
                            }
                            if (!job) {
                                const opening = jobs.filter(j => j.status === 'opening');
                                if (opening.length > 0) {
                                    await Promise.race(opening.map(j => j.openDonePromise));
                                    continue;
                                }
                                break;
                            }
                        }

                        if (isOpener) {
                            job.activeWorkerCount = 1;
                            try {
                                const bytes = await ensureJobBytes(job);
                                const maybeEnc = hasPdfEncryptMarker(bytes);
                                const initBuf = bytes.slice().buffer;
                                let initRes;

                                const openInteractive = () => withPasswordPromptLock(async () => {
                                    const interactiveBuf = bytes.slice().buffer;
                                    return callPdfRenderWorker(
                                        worker,
                                        attachPdfiumWasmIfNeeded(
                                            worker,
                                            { type: 'init', buffer: interactiveBuf, interactivePassword: true },
                                            sharedPdfiumWasm
                                        ),
                                        [interactiveBuf],
                                        async (reason) => {
                                            const isRetry = reason === 2;
                                            const t0 = performance.now();
                                            const entered = await promptPdfPassword(job.file.name, { isRetry });
                                            pausedPasswordWaitMs += (performance.now() - t0);
                                            if (entered === null) {
                                                job.cancelled = true;
                                                return null;
                                            }
                                            job.password = entered;
                                            return entered;
                                        }
                                    );
                                });

                                if (maybeEnc) {
                                    initRes = await openInteractive();
                                } else {
                                    try {
                                        initRes = await callPdfRenderWorker(
                                            worker,
                                            attachPdfiumWasmIfNeeded(
                                                worker,
                                                { type: 'init', buffer: initBuf, interactivePassword: false },
                                                sharedPdfiumWasm
                                            ),
                                            [initBuf]
                                        );
                                    } catch (e) {
                                        if (e?.name === 'PasswordException') {
                                            initRes = await openInteractive();
                                        } else {
                                            throw e;
                                        }
                                    }
                                }

                                if (job.cancelled || initRes.cancelled) {
                                    job.cancelled = true;
                                    job.activeWorkerCount--;
                                    if (jobs.length === 2 && job.idx === 0 && twoPdfSeqMode === null) twoPdfSeqMode = false;
                                    job.resolveOpen();
                                    await finalizeJobIfIdle(job);
                                    continue;
                                }

                                job.totalPages = initRes.numPages;
                                job.pageRecords = new Array(job.totalPages);
                                // Small <= 3p PDFs in multi-PDF batches stay on 1 worker so other workers process sibling PDFs
                                job.allowHelpers = job.totalPages >= 4 || (jobs.length === 2 && job.totalPages >= 2);
                                if (jobs.length === 2 && job.idx === 0 && twoPdfSeqMode === null) {
                                    twoPdfSeqMode = job.totalPages >= 4;
                                }
                                job.status = 'rendering';
                                job.resolveOpen();
                                scheduleBatchProgress(true);
                            } catch (openErr) {
                                job.failed = true;
                                job.activeWorkerCount--;
                                if (jobs.length === 2 && job.idx === 0 && twoPdfSeqMode === null) twoPdfSeqMode = false;
                                job.resolveOpen();
                                await finalizeJobIfIdle(job);
                                throw openErr;
                            }
                            await renderJobPagesOnWorker(worker, job, true);
                        } else {
                            // Synchronously claim helper slot & slice buffer before awaiting worker init
                            if (job.cancelled || job.failed || !job.bytes || (job.totalPages - job.nextPageNum + 1) < 3) {
                                continue;
                            }
                            job.activeWorkerCount++;
                            const helperBuf = job.bytes.slice().buffer;
                            try {
                                await callPdfRenderWorker(
                                    worker,
                                    attachPdfiumWasmIfNeeded(
                                        worker,
                                        { type: 'init', buffer: helperBuf, password: job.password },
                                        sharedPdfiumWasm
                                    ),
                                    [helperBuf]
                                );
                            } catch (helperErr) {
                                job.activeWorkerCount = Math.max(0, job.activeWorkerCount - 1);
                                await finalizeJobIfIdle(job);
                                throw helperErr;
                            }
                            await renderJobPagesOnWorker(worker, job, false);
                        }
                    }
                    healthyWorkers.push(worker);
                } catch (_) {
                    deadWorkers.push(worker);
                    try { worker.terminate(); } catch (__) { }
                }
            };

            try {
                await Promise.all(workers.map((w, idx) => runWorkerOnJobQueue(w, idx)));
            } finally {
                cancelBatchRaf();
                activePdfWorkerCount = Math.max(0, activePdfWorkerCount - deadWorkers.length);
                if (healthyWorkers.length > 0) {
                    await Promise.allSettled(healthyWorkers.map(w => callPdfRenderWorker(w, { type: 'releaseDoc', shrinkCanvases: true })));
                    releasePdfRenderWorkers(healthyWorkers, poolSize);
                }
            }

            // Fallback any individually failed PDF cleanly through PDF.js
            for (const job of jobs) {
                if (job.failed && !job.cancelled) {
                    try {
                        resultsArray[job.origIndex] = await processPdfFile(job.file, {
                            forcePdfJsFallback: true,
                            progressPrefix: job.progressPrefix,
                            onPasswordWaitMs: (waitMs) => { pausedPasswordWaitMs += waitMs; }
                        });
                    } catch (fbErr) {
                        console.error('Skipping failed PDF file after fallback:', job.file.name, fbErr);
                        resultsArray[job.origIndex] = [];
                    }
                }
            }
        };

        const runPdfItems = async () => {
            if (pdfItems.length === 0) return;
            if (pdfItems.length > 1 && canUsePdfWorkerPool() && supportsPdfiumWasm()) {
                const sharedPdfiumWasm = await getSharedPdfiumWasmModule();
                if (sharedPdfiumWasm) {
                    await processPdfBatchPdfium(sharedPdfiumWasm);
                    return;
                }
            }
            let preloadedBufferPromise = null;
            for (let i = 0; i < pdfItems.length; i++) {
                const { file, origIndex } = pdfItems[i];
                const curBufferPromise = preloadedBufferPromise;
                preloadedBufferPromise = (i + 1 < pdfItems.length)
                    ? pdfItems[i + 1].file.arrayBuffer().catch(() => null)
                    : null;

                const progressPrefix = pdfItems.length > 1 ? `PDF ${i + 1}/${pdfItems.length} · ` : '';
                if (DOM.stickyProgressText) {
                    DOM.stickyProgressText.textContent = `${progressPrefix}Loading ${file.name}...`;
                }
                try {
                    resultsArray[origIndex] = await processPdfFile(file, {
                        progressPrefix,
                        preloadedBufferPromise: curBufferPromise,
                        keepCanvasBuffers: i < pdfItems.length - 1,
                        onPasswordWaitMs: (waitMs) => { pausedPasswordWaitMs += waitMs; }
                    });
                } catch (pdfErr) {
                    console.error("Skipping failed PDF file during extraction:", file.name, pdfErr);
                    resultsArray[origIndex] = [];
                }
            }
        };

        // Run standard images (non-HEIC) concurrently with PDFs; run heavy HEIC WASM before PDFs to avoid core contention
        if (heicCount === 0 && imageItems.length > 0 && pdfItems.length > 0) {
            await Promise.all([runImageItems(), runPdfItems()]);
        } else {
            await runImageItems();
            await runPdfItems();
        }

        const allRecords = resultsArray.flat().filter(rec => rec !== null && rec !== undefined);
        let heicConvertedCount = 0;
        let pdfImportedCount = 0;
        allRecords.forEach(rec => {
            if (rec._wasHeicConverted) heicConvertedCount++;
            if (rec.isPdfPage) pdfImportedCount++;
            delete rec._wasHeicConverted;
        });

        if (allRecords.length > 0) {
            if (STATE.settings.batchQuality !== 'custom') {
                const presetQ = parseInt(STATE.settings.batchQuality || '100', 10);
                if (!isNaN(presetQ) && presetQ !== 100) {
                    allRecords.forEach(rec => {
                        rec.quality = presetQ;
                        rec.exactPdfSize = null;
                        rec.sizeFingerprint = null;
                    });
                }
            }
            STATE.files.push(...allRecords);
            STATE.activePageIdx = STATE.files.length - 1;
            if (STATE.files.length > 50) {
                applyLargeUploadDefaults();
            }
            updateUIState();

            if (STATE.files.length <= 50 && allRecords.some(rec => !rec.sizeFingerprint)) {
                debouncedRecalculate(null, 30);
            }

            const totalElapsedSecs = (Math.max(0, performance.now() - batchStartMs - pausedPasswordWaitMs) / 1000).toFixed(1);
            if (pdfImportedCount > 0 && heicConvertedCount > 0) {
                showToast(`Imported ${pdfImportedCount} PDF pages and ${heicConvertedCount} HEIC images in ${totalElapsedSecs}s`, { type: 'success' });
            } else if (pdfImportedCount > 0) {
                showToast(`Imported ${pdfImportedCount} PDF page${pdfImportedCount > 1 ? 's' : ''} in ${totalElapsedSecs}s`, { type: 'success' });
            } else if (isBatch && heicConvertedCount > 0) {
                showToast(`Converted ${heicConvertedCount} HEIC image${heicConvertedCount > 1 ? 's' : ''} in ${totalElapsedSecs}s`, { type: 'success' });
            }

            // Bitmaps are decoded on-demand or just-in-time on slider touch/hover to prevent bulk memory spikes
        }
    } finally {
        DOM.fileInput.value = '';
        updateStickyProgress(false);
    }
}
