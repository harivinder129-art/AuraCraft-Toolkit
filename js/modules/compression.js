/* ==========================================================================
   PicToPDF Client-Side Compression, Canvas Pool & Size Estimation Engine
   ========================================================================== */

import { STATE, DOM, PAGE_PRESETS, MARGIN_SIZES } from './state.js?v=87';
import {
    isMobileDevice,
    setCachedBitmap,
    getCurrentBlob,
    loadImageElementFromBlob,
    formatFileSize,
    delay
} from './mediaHelpers.js?v=96';

export function updateSizeBadge(badge, label, bytes, options = {}) {
    if (!badge) return;
    const { animate = true } = options;

    const isWaiting = typeof bytes === 'string' && bytes.toLowerCase() === 'wait';
    const formatted = isWaiting ? 'wait' : (typeof bytes === 'number' ? formatFileSize(bytes) : String(bytes || ''));
    const match = formatted.match(/^([\d.]+)\s*(Bytes|KB|MB)$/i);
    const number = isWaiting ? 'wait' : (match ? match[1] : formatted);
    const unit = isWaiting ? '' : (match ? match[2] : '');

    let labelEl = badge.querySelector('.size-label');
    let numberEl = badge.querySelector('.size-number');
    let unitEl = badge.querySelector('.size-unit');

    if (isWaiting) {
        badge.classList.add('badge-waiting');
    } else {
        badge.classList.remove('badge-waiting');
    }

    let valueChanged = true;
    if (!labelEl || !numberEl || !unitEl) {
        badge.innerHTML = `
            <span class="size-label">${label}</span>
            <span class="size-number">${number}</span>
            <span class="size-unit">${unit}</span>
        `;
        labelEl = badge.querySelector('.size-label');
        numberEl = badge.querySelector('.size-number');
        unitEl = badge.querySelector('.size-unit');
    } else {
        labelEl.textContent = `${label}:`;
        valueChanged = numberEl.textContent !== number || unitEl.textContent !== unit;
        if (!valueChanged) return;
        numberEl.textContent = number;
        unitEl.textContent = unit;
    }

    if (!animate) return;

    if (badge._sizeAnimationTimer) {
        clearTimeout(badge._sizeAnimationTimer);
    }
    numberEl.classList.remove('size-number-updating');
    void numberEl.offsetWidth;
    numberEl.classList.add('size-number-updating');
    badge._sizeAnimationTimer = setTimeout(() => {
        numberEl.classList.remove('size-number-updating');
    }, 180);
}

export function clearQualityCacheForFile(fileObj) {
    if (!fileObj) return;
    const prefix = `${fileObj.id}:`;
    for (const key of Array.from(qualityRatioCache.keys())) {
        if (typeof key === 'string' && key.startsWith(prefix)) {
            evictQualityCacheBucket(key);
        }
    }
    if (fileObj.previewUrl) evictQualityCacheBucket(fileObj.previewUrl);
    if (fileObj.dataUrl) evictQualityCacheBucket(fileObj.dataUrl);
}

// Built-in client-side compression
let activeCanvasTasks = 0;
const canvasTaskWaiters = [];
export const qualityRatioCache = new Map();

export function getQualityCacheBucketKey(fileObj, fallbackSource = null) {
    if (fileObj && fileObj.id !== undefined) {
        return `${fileObj.id}:${fileObj.editCount || 0}`;
    }
    return fallbackSource;
}

export function evictQualityCacheBucket(bucketKey) {
    const bucket = qualityRatioCache.get(bucketKey);
    if (!bucket) return;
    qualityRatioCache.delete(bucketKey);
    for (const entryPromise of bucket.values()) {
        if (entryPromise && typeof entryPromise.revoke === 'function') {
            try { entryPromise.revoke(); } catch (_) { }
            continue;
        }
        Promise.resolve(entryPromise).then((res) => {
            if (res && typeof res.revoke === 'function') res.revoke();
        }).catch(() => { });
    }
}

function getCanvasConcurrency() {
    if (isMobileDevice()) return 1;
    const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 2;
    // On dual-core or low-core laptops, 1 task at a time avoids memory and bus contention
    if (cores <= 4) return 1;
    return Math.min(3, Math.floor(cores / 2));
}

async function runCanvasTask(task) {
    const concurrency = getCanvasConcurrency();

    activeCanvasTasks++;
    if (activeCanvasTasks > concurrency) {
        await new Promise(resolve => canvasTaskWaiters.push(resolve));
    }

    try {
        return await task();
    } finally {
        activeCanvasTasks--;
        const next = canvasTaskWaiters.shift();
        if (next) next();
    }
}

let _sharedOffscreenCanvas = null;
let _sharedCtx = null;
let _sharedCanvasCleanupTimer = null;

function getSharedOffscreenCanvas(width, height) {
    if (_sharedCanvasCleanupTimer) {
        clearTimeout(_sharedCanvasCleanupTimer);
        _sharedCanvasCleanupTimer = null;
    }
    if (!_sharedOffscreenCanvas) {
        _sharedOffscreenCanvas = new OffscreenCanvas(width, height);
        // willReadFrequently: true keeps canvas in CPU RAM with SIMD, bypassing heavy GPU readback & 95% GPU lock
        _sharedCtx = _sharedOffscreenCanvas.getContext('2d', { willReadFrequently: true });
    } else if (_sharedOffscreenCanvas.width !== width || _sharedOffscreenCanvas.height !== height) {
        _sharedOffscreenCanvas.width = width;
        _sharedOffscreenCanvas.height = height;
    }
    return { canvas: _sharedOffscreenCanvas, ctx: _sharedCtx };
}

function scheduleSharedCanvasCleanup() {
    if (_sharedCanvasCleanupTimer) clearTimeout(_sharedCanvasCleanupTimer);
    const timeoutMs = isMobileDevice() ? 15000 : 20000;
    _sharedCanvasCleanupTimer = setTimeout(() => {
        _sharedCanvasCleanupTimer = null;
        if (_sharedOffscreenCanvas) {
            _sharedOffscreenCanvas.width = 0;
            _sharedOffscreenCanvas.height = 0;
            _sharedOffscreenCanvas = null;
            _sharedCtx = null;
        }
    }, timeoutMs);
}

// Persistent DOM Canvas using native toBlob with zero DOM tree mutation
let _sharedDomCanvas = null;
let _sharedDomCtx = null;
let _sharedDomCleanupTimer = null;

function getSharedDomCanvas(width, height) {
    if (_sharedDomCleanupTimer) {
        clearTimeout(_sharedDomCleanupTimer);
        _sharedDomCleanupTimer = null;
    }
    if (!_sharedDomCanvas) {
        _sharedDomCanvas = document.getElementById('appCompressionCanvas');
        if (!_sharedDomCanvas) {
            _sharedDomCanvas = document.createElement('canvas');
            _sharedDomCanvas.style.display = 'none';
        }
        _sharedDomCtx = _sharedDomCanvas.getContext('2d', { willReadFrequently: true }) || _sharedDomCanvas.getContext('2d');
    }
    if (_sharedDomCanvas.width !== width || _sharedDomCanvas.height !== height) {
        _sharedDomCanvas.width = width;
        _sharedDomCanvas.height = height;
    }
    return { canvas: _sharedDomCanvas, ctx: _sharedDomCtx };
}

function scheduleSharedDomCanvasCleanup() {
    if (_sharedDomCleanupTimer) clearTimeout(_sharedDomCleanupTimer);
    const timeoutMs = isMobileDevice() ? 15000 : 20000;
    _sharedDomCleanupTimer = setTimeout(() => {
        _sharedDomCleanupTimer = null;
        if (_sharedDomCanvas) {
            _sharedDomCanvas.width = 0;
            _sharedDomCanvas.height = 0;
        }
    }, timeoutMs);
}

function buildQualityResult(jpegBlob) {
    let _dataUrl = null;
    let _uint8Array = null;
    let _blobUrl = null;

    return {
        get url() {
            if (!_blobUrl && jpegBlob) _blobUrl = URL.createObjectURL(jpegBlob);
            return _blobUrl;
        },
        blob: jpegBlob,
        format: 'JPEG',
        byteSize: jpegBlob.size,
        revoke() {
            if (_blobUrl) {
                URL.revokeObjectURL(_blobUrl);
                _blobUrl = null;
            }
        },
        async getDataUrl() {
            if (!_dataUrl) {
                _dataUrl = await new Promise((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(reader.result);
                    reader.onerror = reject;
                    reader.readAsDataURL(jpegBlob);
                });
            }
            return _dataUrl;
        },
        async getUint8Array() {
            if (!_uint8Array) {
                _uint8Array = new Uint8Array(await jpegBlob.arrayBuffer());
            }
            return _uint8Array;
        }
    };
}

// Fast Hardware-Accelerated Quality Compressor (Exact Original Dimensions, Single-Pass)
export async function processQualityRatio(sourceData, mimeType, quality, knownByteSize = null, fileObj = null, onlyByteSize = false, keepBitmap = false) {
    const isJpeg = (mimeType === 'image/jpeg' || mimeType === 'image/jpg');

    if (quality === 100 && isJpeg) {
        let byteSize = knownByteSize;
        if (byteSize === null && typeof sourceData === 'string') {
            const headerIndex = sourceData.indexOf(',');
            const dataLength = headerIndex !== -1 ? sourceData.length - headerIndex - 1 : sourceData.length;
            byteSize = Math.round(dataLength * 0.75);
        }
        return {
            url: sourceData,
            format: 'JPEG',
            byteSize: byteSize || (fileObj ? fileObj.currentBytes || fileObj.originalBytes : null),
            getUint8Array: async () => {
                if (fileObj) {
                    const blob = await getCurrentBlob(fileObj);
                    if (blob) {
                        try {
                            return new Uint8Array(await blob.arrayBuffer());
                        } catch (_) { }
                    }
                }
                if (typeof sourceData === 'string' && (sourceData.startsWith('blob:') || sourceData.startsWith('data:'))) {
                    try {
                        const res = await fetch(sourceData);
                        return new Uint8Array(await res.arrayBuffer());
                    } catch (_) { }
                }
                return null;
            }
        };
    }

    const bucketKey = getQualityCacheBucketKey(fileObj, sourceData);
    let qualityCache = bucketKey ? qualityRatioCache.get(bucketKey) : null;
    if (bucketKey && !qualityCache) {
        qualityCache = new Map();
        qualityRatioCache.set(bucketKey, qualityCache);
        const maxBuckets = isMobileDevice() ? 16 : 64;
        while (qualityRatioCache.size > maxBuckets) {
            evictQualityCacheBucket(qualityRatioCache.keys().next().value);
        }
    }
    const cacheKey = `${quality}|${mimeType}`;
    if (qualityCache && qualityCache.has(cacheKey)) {
        return qualityCache.get(cacheKey);
    }

    const processingPromise = runCanvasTask(async () => {
        let sourceBlob = null;
        if (fileObj) {
            sourceBlob = await getCurrentBlob(fileObj);
        } else if (typeof sourceData === 'string') {
            try {
                const response = await fetch(sourceData);
                sourceBlob = await response.blob();
            } catch (_) { }
        } else if (sourceData instanceof Blob) {
            sourceBlob = sourceData;
        }

        // Step 1: Pre-warm / reuse decoded ImageBitmap (0ms subsequent draw lag; share in-flight prewarm decode)
        let bitmap = fileObj ? fileObj._cachedBitmap : null;
        if (!bitmap && fileObj && fileObj._bitmapPromise) {
            try {
                await fileObj._bitmapPromise;
                bitmap = fileObj._cachedBitmap || null;
            } catch (_) { }
        }
        let createdTempBitmap = false;
        if (!bitmap && sourceBlob && typeof createImageBitmap === 'function') {
            try {
                bitmap = await createImageBitmap(sourceBlob);
                createdTempBitmap = true;
                if (fileObj && (!onlyByteSize || keepBitmap || !isMobileDevice())) {
                    setCachedBitmap(fileObj, bitmap);
                    createdTempBitmap = false;
                }
            } catch (_) { }
        }

        const width = bitmap ? bitmap.width : (fileObj ? fileObj.width : 0);
        const height = bitmap ? bitmap.height : (fileObj ? fileObj.height : 0);

        try {
            // Primary Method: Fast Shared DOM Canvas + toBlob with willReadFrequently (Low CPU, 0% GPU spike)
            if (bitmap && width && height) {
                try {
                    const { canvas, ctx } = getSharedDomCanvas(width, height);
                    ctx.fillStyle = '#FFFFFF';
                    ctx.fillRect(0, 0, width, height);
                    ctx.drawImage(bitmap, 0, 0);

                    const jpegBlob = await new Promise((resolve, reject) => {
                        canvas.toBlob(blob => {
                            if (blob) resolve(blob);
                            else reject(new Error('Canvas toBlob failed'));
                        }, 'image/jpeg', quality / 100);
                    });

                    scheduleSharedDomCanvasCleanup();
                    return buildQualityResult(jpegBlob);
                } catch (_) { }
            }

            // Secondary Method: OffscreenCanvas convertToBlob (fallback when DOM canvas is unavailable)
            if (bitmap && typeof OffscreenCanvas !== 'undefined') {
                try {
                    const { canvas, ctx } = getSharedOffscreenCanvas(width, height);
                    ctx.fillStyle = '#FFFFFF';
                    ctx.fillRect(0, 0, width, height);
                    ctx.drawImage(bitmap, 0, 0);

                    const jpegBlob = await canvas.convertToBlob({
                        type: 'image/jpeg',
                        quality: quality / 100
                    });

                    scheduleSharedCanvasCleanup();
                    return buildQualityResult(jpegBlob);
                } catch (_) { }
            }

            // Ultimate fallback (standard Image element with toBlob)
            const img = sourceBlob
                ? await loadImageElementFromBlob(sourceBlob)
                : await new Promise((resolve, reject) => {
                    const el = new Image();
                    el.onload = () => resolve(el);
                    el.onerror = reject;
                    el.src = sourceData;
                });

            const { canvas, ctx } = getSharedDomCanvas(img.naturalWidth || img.width, img.naturalHeight || img.height);
            ctx.fillStyle = '#FFFFFF';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(img, 0, 0);
            const fallbackBlob = await new Promise(resolve => {
                canvas.toBlob(resolve, 'image/jpeg', quality / 100);
            });
            scheduleSharedDomCanvasCleanup();
            if (fallbackBlob) {
                return buildQualityResult(fallbackBlob);
            }
            const compressedUrl = canvas.toDataURL('image/jpeg', quality / 100);
            const headerIdx = compressedUrl.indexOf(',');
            const dataLength = headerIdx !== -1 ? compressedUrl.length - headerIdx - 1 : compressedUrl.length;
            return {
                url: compressedUrl,
                format: 'JPEG',
                byteSize: Math.round(dataLength * 0.75)
            };
        } finally {
            if (createdTempBitmap && bitmap) {
                try { bitmap.close(); } catch (_) { }
            }
        }
    });

    if (qualityCache) {
        qualityCache.set(cacheKey, processingPromise);
        if (qualityCache.size > 4) {
            const oldestKey = qualityCache.keys().next().value;
            const oldestVal = qualityCache.get(oldestKey);
            qualityCache.delete(oldestKey);
            Promise.resolve(oldestVal).then(r => { if (r && r.revoke) r.revoke(); }).catch(() => { });
        }
    }
    return processingPromise;
}

export function getPageDimensionsAndImageBounds(imgW, imgH, pageSize, orientation, marginType, imageFitting) {
    let pageW = 0;
    let pageH = 0;

    if (pageSize === 'original') {
        const targetW = 595.28;
        pageW = targetW;
        pageH = targetW * (imgH / imgW);

        const margin = MARGIN_SIZES[marginType] || 0;

        if (margin === 0) {
            return {
                pageW: pageW,
                pageH: pageH,
                imgX: 0,
                imgY: 0,
                imgW: pageW,
                imgH: pageH
            };
        } else {
            const drawW = pageW - (margin * 2);
            const drawH = drawW * (imgH / imgW);
            const imgX = drawW > 0 ? margin : 0;
            const imgY = drawW > 0 ? (pageH - drawH) / 2 : 0;

            return {
                pageW: pageW,
                pageH: pageH,
                imgX: imgX,
                imgY: imgY,
                imgW: drawW > 0 ? drawW : pageW,
                imgH: drawH > 0 ? drawH : pageH
            };
        }
    }

    const preset = PAGE_PRESETS[pageSize];
    let orient = orientation;

    if (orient === 'auto') {
        orient = imgW >= imgH ? 'landscape' : 'portrait';
    }

    if (orient === 'portrait') {
        pageW = preset.width;
        pageH = preset.height;
    } else {
        pageW = preset.height;
        pageH = preset.width;
    }

    const margin = MARGIN_SIZES[marginType];
    const printableW = pageW - (margin * 2);
    const printableH = pageH - (margin * 2);

    let imgX = margin;
    let imgY = margin;
    let drawW = printableW;
    let drawH = printableH;

    const pageRatio = printableW / printableH;
    const imgRatio = imgW / imgH;

    if (imageFitting === 'fit') {
        if (imgRatio > pageRatio) {
            drawW = printableW;
            drawH = printableW / imgRatio;
            imgY = margin + (printableH - drawH) / 2;
        } else {
            drawH = printableH;
            drawW = printableH * imgRatio;
            imgX = margin + (printableW - drawW) / 2;
        }
    } else if (imageFitting === 'fill') {
        if (imgRatio > pageRatio) {
            drawH = printableH;
            drawW = printableH * imgRatio;
            imgX = margin + (printableW - drawW) / 2;
        } else {
            drawW = printableW;
            drawH = printableW / imgRatio;
            imgY = margin + (printableH - drawH) / 2;
        }
    } else {
        drawW = printableW;
        drawH = printableH;
    }

    return {
        pageW: pageW,
        pageH: pageH,
        imgX: imgX,
        imgY: imgY,
        imgW: drawW,
        imgH: drawH
    };
}

export function getFileSizeFingerprint(fileObj) {
    return [
        fileObj.id,
        fileObj.editCount || 0,
        fileObj.quality || 100,
        STATE.settings.pageSize,
        STATE.settings.orientation,
        STATE.settings.margin,
        STATE.settings.imageFitting,
        STATE.settings.mergeMode,
        fileObj.pageSizeOverride || 'global',
        fileObj.marginOverride || 'global',
        STATE.settings.enablePassword ? STATE.settings.pdfPassword : '',
        STATE.settings.watermarkText || ''
    ].join('|');
}

let sizeBadgeUpdateFrame = null;
let imageEstimateGeneration = 0;
const _dirtyBadgeIndexes = new Set();

export function clearAllCompressionCaches() {
    imageEstimateGeneration++;
    _dirtyBadgeIndexes.clear();
    if (_recalcDebounceTimer !== null) {
        clearTimeout(_recalcDebounceTimer);
        _recalcDebounceTimer = null;
    }
    if (sizeBadgeUpdateFrame !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(sizeBadgeUpdateFrame);
        sizeBadgeUpdateFrame = null;
    }
    if (_sharedCanvasCleanupTimer) {
        clearTimeout(_sharedCanvasCleanupTimer);
        _sharedCanvasCleanupTimer = null;
    }
    if (_sharedOffscreenCanvas) {
        try {
            _sharedOffscreenCanvas.width = 0;
            _sharedOffscreenCanvas.height = 0;
        } catch (_) { }
        _sharedOffscreenCanvas = null;
        _sharedCtx = null;
    }
    if (_sharedDomCleanupTimer) {
        clearTimeout(_sharedDomCleanupTimer);
        _sharedDomCleanupTimer = null;
    }
    if (_sharedDomCanvas) {
        try {
            _sharedDomCanvas.width = 0;
            _sharedDomCanvas.height = 0;
        } catch (_) { }
    }
    for (const key of Array.from(qualityRatioCache.keys())) {
        evictQualityCacheBucket(key);
    }
}

export function scheduleSizeBadgeUpdates(dirtyIndex = null) {
    if (dirtyIndex !== null && dirtyIndex !== undefined) {
        _dirtyBadgeIndexes.add(dirtyIndex);
    }
    if (sizeBadgeUpdateFrame !== null) return;
    sizeBadgeUpdateFrame = requestAnimationFrame(() => {
        sizeBadgeUpdateFrame = null;
        if (_dirtyBadgeIndexes.size > 0 && _dirtyBadgeIndexes.size < 24 && DOM.imageListContainer) {
            const batchIndices = Array.from(_dirtyBadgeIndexes);
            _dirtyBadgeIndexes.clear();
            const animate = batchIndices.length <= 4;
            for (let i = 0; i < batchIndices.length; i++) {
                const idx = batchIndices[i];
                const fileObj = STATE.files[idx];
                const badge = DOM.imageListContainer.querySelector(`.individual-pdf-size-badge[data-index="${idx}"]`);
                if (fileObj && badge) {
                    const sizeIsCurrent = fileObj.exactPdfSize &&
                        fileObj.sizeFingerprint === getFileSizeFingerprint(fileObj);
                    updateSizeBadge(badge, 'Size', sizeIsCurrent ? fileObj.exactPdfSize : 'wait', { animate });
                }
            }
        } else {
            _dirtyBadgeIndexes.clear();
            updateIndividualSizeBadges({ animate: false });
        }
        updateEstimatedTotalFromIndividualSizes();
    });
}

async function processStaleIndexesInBatches(indexes, generation, keepBitmap = false) {
    const batchSize = getCanvasConcurrency();
    let lastUiFlushMs = performance.now();
    let processedSinceYield = 0;

    for (let start = 0; start < indexes.length; start += batchSize) {
        if (generation !== imageEstimateGeneration) return;
        const batch = indexes.slice(start, start + batchSize);
        await Promise.all(batch.map(index =>
            calculateSingleImagePdfSize(STATE.files[index], index, generation, false, keepBitmap)
        ));
        processedSinceYield += batch.length;
        const now = performance.now();
        if (processedSinceYield >= 8 || now - lastUiFlushMs >= 80) {
            lastUiFlushMs = now;
            processedSinceYield = 0;
            scheduleSizeBadgeUpdates();
            await new Promise(resolve => requestAnimationFrame(resolve));
        }
    }
    scheduleSizeBadgeUpdates();
}

async function calculateSingleImagePdfSize(fileObj, index, generation, notifyUi = true, keepBitmap = false) {
    if (!fileObj || generation !== imageEstimateGeneration) return;
    const quality = fileObj.quality || 100;
    const processedImage = await processQualityRatio(
        null,
        fileObj.type,
        quality,
        fileObj.currentBytes || fileObj.originalBytes,
        fileObj,
        true,
        keepBitmap
    );
    if (generation !== imageEstimateGeneration) return;
    const fingerprint = getFileSizeFingerprint(fileObj);
    const exactSize = (processedImage.byteSize || 0) + 1500;

    if (STATE.files[index] === fileObj && getFileSizeFingerprint(fileObj) === fingerprint) {
        fileObj.exactPdfSize = exactSize;
        fileObj.sizeFingerprint = fingerprint;
        _dirtyBadgeIndexes.add(index);
        if (notifyUi) {
            scheduleSizeBadgeUpdates(index);
        }
    }
}

export function updateEstimatedTotalFromIndividualSizes() {
    const allCalculated = STATE.files.length > 0 && STATE.files.every(fileObj => {
        return Boolean(fileObj.exactPdfSize) && fileObj.sizeFingerprint === getFileSizeFingerprint(fileObj);
    });

    if (!allCalculated) {
        if (DOM.estimatedPdfSize) {
            updateSizeBadge(DOM.estimatedPdfSize, 'Total Estimate Size', 'wait');
        }
        return;
    }

    const totalSize = STATE.files.reduce((sum, fileObj) => sum + fileObj.exactPdfSize, 0);
    if (DOM.estimatedPdfSize) {
        updateSizeBadge(DOM.estimatedPdfSize, 'Total Estimate Size', totalSize);
    }
}

let _recalcDebounceTimer = null;
export function debouncedRecalculate(targetIndex = null, delay = 400) {
    if (_recalcDebounceTimer !== null) {
        clearTimeout(_recalcDebounceTimer);
    }
    _recalcDebounceTimer = setTimeout(() => {
        _recalcDebounceTimer = null;
        recalculateEstimatedPDFSize(targetIndex);
    }, delay);
}

export function recalculateEstimatedPDFSize(targetIndex = null) {
    if (STATE.files.length === 0) {
        if (DOM.sizeIndicatorGroup) {
            DOM.sizeIndicatorGroup.style.display = 'none';
        }
        return;
    }

    if (DOM.sizeIndicatorGroup) {
        DOM.sizeIndicatorGroup.style.display = 'inline-flex';
    }

    const staleIndexes = [];

    STATE.files.forEach((fileObj, index) => {
        if (targetIndex !== null && index !== targetIndex) return;

        const fingerprint = getFileSizeFingerprint(fileObj);
        if (fileObj.sizeFingerprint === fingerprint && fileObj.exactPdfSize) {
            return;
        }

        const quality = fileObj.quality || 100;
        const isJpeg = (fileObj.type === 'image/jpeg' || fileObj.type === 'image/jpg');
        if (quality === 100 && isJpeg) {
            const bytes = fileObj.currentBytes || fileObj.originalBytes || 0;
            fileObj.exactPdfSize = bytes + 1500;
            fileObj.sizeFingerprint = fingerprint;
        } else {
            fileObj.exactPdfSize = null;
            staleIndexes.push(index);
        }
    });

    updateIndividualSizeBadges();
    updateEstimatedTotalFromIndividualSizes();

    if (staleIndexes.length > 0) {
        imageEstimateGeneration++;
        const keepActiveBitmap = targetIndex !== null;
        processStaleIndexesInBatches(staleIndexes, imageEstimateGeneration, keepActiveBitmap)
            .catch(error => console.warn('Failed to calculate individual image size:', error));
    }
}

export function updateIndividualSizeBadges(options = {}) {
    const badges = DOM.imageListContainer.querySelectorAll('.individual-pdf-size-badge');
    const animate = options.animate !== undefined ? options.animate : badges.length <= 8;
    badges.forEach(badge => {
        const idx = parseInt(badge.getAttribute('data-index'));
        const fileObj = STATE.files[idx];
        if (fileObj) {
            const sizeIsCurrent = fileObj.exactPdfSize &&
                fileObj.sizeFingerprint === getFileSizeFingerprint(fileObj);
            if (sizeIsCurrent) {
                updateSizeBadge(badge, 'Size', fileObj.exactPdfSize, { animate });
            } else {
                updateSizeBadge(badge, 'Size', 'wait', { animate });
            }
        }
    });
}
