/* ==========================================================================
   PicToPDF Shared Media, Blob, Dimension & Formatting Helpers
   ========================================================================== */

import { STATE } from './state.js?v=90';
import { blobVault } from './blobVault.js?v=90';

export function isMobileDevice() {
    return typeof navigator !== 'undefined' && (
        /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
        (navigator.maxTouchPoints > 1 && typeof window !== 'undefined' && window.innerWidth < 1024)
    );
}

export function closeAllCachedBitmaps(exceptFileObj = null) {
    for (let i = 0; i < STATE.files.length; i++) {
        const f = STATE.files[i];
        if (f && f !== exceptFileObj && f._cachedBitmap) {
            try { f._cachedBitmap.close(); } catch (_) { }
            f._cachedBitmap = null;
        }
    }
}

export function setCachedBitmap(fileObj, bitmap) {
    if (!fileObj || !bitmap) return;
    if (fileObj._cachedBitmap && fileObj._cachedBitmap !== bitmap) {
        try { fileObj._cachedBitmap.close(); } catch (_) { }
    }
    if (isMobileDevice()) {
        closeAllCachedBitmaps(fileObj);
    } else {
        let openCount = 0;
        for (let i = 0; i < STATE.files.length; i++) {
            const f = STATE.files[i];
            if (f && f !== fileObj && f._cachedBitmap) {
                openCount++;
                if (openCount >= 4) {
                    try { f._cachedBitmap.close(); } catch (_) { }
                    f._cachedBitmap = null;
                }
            }
        }
    }
    fileObj._cachedBitmap = bitmap;
}

export async function getOriginalBlob(fileObj) {
    if (!fileObj) return null;
    if (fileObj._origBlobKey) {
        const stored = await blobVault.get(fileObj._origBlobKey);
        if (stored) return stored;
    }
    if (fileObj._originalFileRef) return fileObj._originalFileRef;
    if (fileObj.originalFile) return fileObj.originalFile;
    if (!fileObj.isEdited && fileObj.file) return fileObj.file;
    const url = fileObj.originalPreviewUrl || fileObj.originalDataUrl;
    if (url && typeof url === 'string') {
        try {
            const res = await fetch(url);
            return await res.blob();
        } catch (_) { }
    }
    return null;
}

export async function getCurrentBlob(fileObj) {
    if (!fileObj) return null;
    if (fileObj._curBlobKey) {
        const stored = await blobVault.get(fileObj._curBlobKey);
        if (stored) return stored;
    }
    if (fileObj._currentFileRef) return fileObj._currentFileRef;
    if (fileObj.file) return fileObj.file;
    const orig = await getOriginalBlob(fileObj);
    if (orig) return orig;
    const url = fileObj.previewUrl || fileObj.dataUrl;
    if (url && typeof url === 'string') {
        try {
            const res = await fetch(url);
            return await res.blob();
        } catch (_) { }
    }
    return null;
}

export async function setEditedBlob(fileObj, blob) {
    if (!fileObj || !blob) return;
    const prevKey = fileObj._curBlobKey;
    const nextKey = `cur-${fileObj.id}-${(fileObj.editCount || 0) + 1}`;
    await blobVault.put(nextKey, blob);
    fileObj._curBlobKey = nextKey;
    fileObj._currentFileRef = null;
    if (prevKey && prevKey !== fileObj._origBlobKey && prevKey !== nextKey) {
        blobVault.delete(prevKey);
    }
}

export async function clearEditedBlob(fileObj) {
    if (!fileObj) return;
    const prevKey = fileObj._curBlobKey;
    fileObj._curBlobKey = fileObj._origBlobKey || null;
    fileObj._currentFileRef = fileObj._originalFileRef || null;
    if (prevKey && prevKey !== fileObj._origBlobKey) {
        await blobVault.delete(prevKey);
    }
}

export function loadImageElementFromBlob(blob) {
    return new Promise((resolve, reject) => {
        if (!blob) {
            reject(new Error('Missing image blob'));
            return;
        }
        const objUrl = URL.createObjectURL(blob);
        const img = new Image();
        img.decoding = 'async';
        img.onload = () => {
            URL.revokeObjectURL(objUrl);
            resolve(img);
        };
        img.onerror = () => {
            URL.revokeObjectURL(objUrl);
            reject(new Error('Could not decode image'));
        };
        img.src = objUrl;
    });
}


export function showToast(message, options = {}) {
    const {
        type = 'info',
        actionLabel = null,
        onAction = null,
        duration = actionLabel ? 6000 : (type === 'error' ? 4500 : 3200)
    } = options;

    let toast = document.getElementById('appToast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'appToast';
        toast.className = 'toast-notification';
        toast.setAttribute('role', 'status');
        toast.setAttribute('aria-live', 'polite');
        document.body.appendChild(toast);
    }

    toast.className = 'toast-notification';
    if (type === 'error' || type === 'success' || type === 'warning') {
        toast.classList.add(`toast-${type}`);
    }

    toast.innerHTML = '';
    const msgSpan = document.createElement('span');
    msgSpan.className = 'toast-message';
    msgSpan.textContent = message;
    toast.appendChild(msgSpan);

    if (actionLabel && typeof onAction === 'function') {
        const actionBtn = document.createElement('button');
        actionBtn.type = 'button';
        actionBtn.className = 'toast-action-btn';
        actionBtn.textContent = actionLabel;
        actionBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (toast.timeoutId) clearTimeout(toast.timeoutId);
            toast.classList.remove('show');
            onAction();
        });
        toast.appendChild(actionBtn);
    }

    requestAnimationFrame(() => {
        toast.classList.add('show');
    });

    if (toast.timeoutId) clearTimeout(toast.timeoutId);
    toast.timeoutId = setTimeout(() => {
        toast.classList.remove('show');
    }, duration);
}

export function getCustomBaseFilename(fallback) {
    const raw = (STATE.settings.outputFilename || '').trim();
    if (!raw) return fallback;
    const cleaned = raw
        .replace(/\.(pdf|zip|jpg|jpeg|png)$/i, '')
        .replace(/[\\/:*?"<>|]+/g, '')
        .trim();
    return cleaned || fallback;
}

// Fast <1ms binary JPEG header parser (reads width/height without decoding the full image)
export async function getFastImageDimensions(blob) {
    if (blob && (blob.type === 'image/jpeg' || blob.type === 'image/jpg')) {
        try {
            const slice = blob.slice(0, 65536);
            const buffer = await slice.arrayBuffer();
            const view = new DataView(buffer);
            if (view.byteLength >= 4 && view.getUint16(0, false) === 0xFFD8) {
                let offset = 2;
                while (offset + 9 < view.byteLength) {
                    if (view.getUint8(offset) !== 0xFF) break;
                    const marker = view.getUint8(offset + 1);
                    if (marker === 0xFF) {
                        offset++;
                        continue;
                    }
                    if (marker === 0xC0 || marker === 0xC1 || marker === 0xC2) {
                        const height = view.getUint16(offset + 5, false);
                        const width = view.getUint16(offset + 7, false);
                        if (width > 0 && height > 0) {
                            return { width, height };
                        }
                        break;
                    }
                    const segLength = view.getUint16(offset + 2, false);
                    if (segLength < 2) break;
                    offset += 2 + segLength;
                }
            }
        } catch (_) { }
    }

    if (typeof createImageBitmap === 'function') {
        let bmp = null;
        try {
            bmp = await createImageBitmap(blob);
            if (bmp && bmp.width > 0 && bmp.height > 0) {
                return { width: bmp.width, height: bmp.height };
            }
        } catch (_) {
        } finally {
            if (bmp) {
                try { bmp.close(); } catch (_) { }
            }
        }
    }

    try {
        const img = await loadImageElementFromBlob(blob);
        return {
            width: img.naturalWidth || img.width,
            height: img.naturalHeight || img.height
        };
    } catch (_) {
        return null;
    }
}

export async function createMicroThumbnail(blob, maxSize = 160) {
    if (!blob) return null;
    let bmp = null;
    try {
        if (typeof createImageBitmap === 'function') {
            bmp = await createImageBitmap(blob);
        }
    } catch (_) {
        bmp = null;
    }

    if (bmp) {
        let canvas = null;
        try {
            const scale = Math.min(1, maxSize / Math.max(bmp.width, bmp.height));
            const w = Math.max(1, Math.round(bmp.width * scale));
            const h = Math.max(1, Math.round(bmp.height * scale));
            if (typeof OffscreenCanvas !== 'undefined') {
                canvas = new OffscreenCanvas(w, h);
                const ctx = canvas.getContext('2d', { willReadFrequently: true }) || canvas.getContext('2d');
                ctx.drawImage(bmp, 0, 0, w, h);
                const thumbBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.75 });
                if (thumbBlob) return URL.createObjectURL(thumbBlob);
            }
            const domCanvas = document.createElement('canvas');
            domCanvas.width = w;
            domCanvas.height = h;
            const ctx = domCanvas.getContext('2d', { willReadFrequently: true }) || domCanvas.getContext('2d');
            ctx.drawImage(bmp, 0, 0, w, h);
            const thumbBlob = await new Promise(resolve => domCanvas.toBlob(resolve, 'image/jpeg', 0.75));
            domCanvas.width = 0;
            domCanvas.height = 0;
            if (thumbBlob) return URL.createObjectURL(thumbBlob);
        } catch (_) {
        } finally {
            if (canvas) {
                try { canvas.width = 0; canvas.height = 0; } catch (_) { }
            }
            try { bmp.close(); } catch (_) { }
        }
    }

    try {
        const img = await loadImageElementFromBlob(blob);
        const srcW = img.naturalWidth || img.width;
        const srcH = img.naturalHeight || img.height;
        if (!srcW || !srcH) return null;
        const scale = Math.min(1, maxSize / Math.max(srcW, srcH));
        const w = Math.max(1, Math.round(srcW * scale));
        const h = Math.max(1, Math.round(srcH * scale));
        const domCanvas = document.createElement('canvas');
        domCanvas.width = w;
        domCanvas.height = h;
        const ctx = domCanvas.getContext('2d', { willReadFrequently: true }) || domCanvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        const thumbBlob = await new Promise(resolve => domCanvas.toBlob(resolve, 'image/jpeg', 0.75));
        domCanvas.width = 0;
        domCanvas.height = 0;
        return thumbBlob ? URL.createObjectURL(thumbBlob) : null;
    } catch (_) {
        return null;
    }
}

export function formatFileSize(bytes) {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

export function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}


export function hasFiles(types) {
    if (!types) return false;
    for (let i = 0; i < types.length; i++) {
        if (types[i] === 'Files' || types[i] === 'application/x-moz-file') return true;
    }
    return false;
}

export function prewarmFileBitmap(fileObj) {
    if (!fileObj || typeof createImageBitmap !== 'function') return Promise.resolve(null);
    if (fileObj._cachedBitmap) return Promise.resolve(fileObj._cachedBitmap);
    if (fileObj._bitmapPromise) return fileObj._bitmapPromise;

    if (isMobileDevice()) {
        closeAllCachedBitmaps(fileObj);
    }
    const task = getCurrentBlob(fileObj).then(blob => {
        if (!blob || fileObj._cachedBitmap) return fileObj._cachedBitmap || null;
        return createImageBitmap(blob).then(bmp => {
            if (!bmp) return null;
            if (!fileObj._cachedBitmap) {
                setCachedBitmap(fileObj, bmp);
                return bmp;
            }
            try { bmp.close(); } catch (_) { }
            return fileObj._cachedBitmap;
        });
    }).catch(() => null).finally(() => {
        if (fileObj._bitmapPromise === task) {
            fileObj._bitmapPromise = null;
        }
    });
    fileObj._bitmapPromise = task;
    return task;
}

/**
 * Adds roving ArrowLeft/ArrowRight/ArrowUp/ArrowDown/Home/End keyboard navigation to tablists & radiogroups.
 */
export function bindArrowKeyNav(container, itemSelector, options = {}) {
    if (!container || typeof container.addEventListener !== 'function') return;
    const { wrap = true, activateOnMove = true, vertical = false } = options;

    container.addEventListener('keydown', (e) => {
        const items = Array.from(container.querySelectorAll(itemSelector)).filter(el => !el.disabled);
        if (items.length === 0) return;

        const currentIdx = items.indexOf(document.activeElement);
        if (currentIdx === -1) return;

        const nextKey = vertical ? 'ArrowDown' : 'ArrowRight';
        const prevKey = vertical ? 'ArrowUp' : 'ArrowLeft';
        let nextIdx = -1;

        if (e.key === nextKey || (!vertical && e.key === 'ArrowDown')) {
            nextIdx = wrap ? (currentIdx + 1) % items.length : Math.min(items.length - 1, currentIdx + 1);
        } else if (e.key === prevKey || (!vertical && e.key === 'ArrowUp')) {
            nextIdx = wrap ? (currentIdx - 1 + items.length) % items.length : Math.max(0, currentIdx - 1);
        } else if (e.key === 'Home') {
            nextIdx = 0;
        } else if (e.key === 'End') {
            nextIdx = items.length - 1;
        }

        if (nextIdx === -1 || nextIdx === currentIdx) return;
        e.preventDefault();
        items[nextIdx].focus();
        if (activateOnMove) items[nextIdx].click();
    });
}

export function syncSliderFill(slider) {
    if (!slider || !slider.style || typeof slider.style.setProperty !== 'function') return;
    const min = parseFloat(slider.min);
    const max = parseFloat(slider.max);
    const val = parseFloat(slider.value);
    const lo = Number.isFinite(min) ? min : 0;
    const hi = Number.isFinite(max) && max > lo ? max : 100;
    const pct = Math.max(0, Math.min(100, ((val - lo) / (hi - lo)) * 100));
    slider.style.setProperty('--slider-pct', `${pct.toFixed(1)}%`);
}

let _globalRangeTouchGuardInitialized = false;

/**
 * Globally enforces horizontal-drag commit intent on touchscreens for all <input type="range"> controls
 * (card compression, Edit Filter, and Edit Resizer sliders) so vertical scrolling never shifts values.
 */
export function initGlobalRangeTouchGuard() {
    if (_globalRangeTouchGuardInitialized || typeof document === 'undefined') return;
    _globalRangeTouchGuardInitialized = true;

    const sessions = new WeakMap();
    let activeSlider = null;

    const getRangeTarget = (target) => {
        if (!target || typeof target.closest !== 'function') return null;
        return target.closest('input[type="range"]');
    };

    const finishSession = (slider, cancelled = false) => {
        if (!slider) return;
        if (activeSlider === slider) activeSlider = null;
        const session = sessions.get(slider);
        if (!session) return;
        if (session.isTouch && (cancelled || !session.committed)) {
            slider.value = session.startValue;
            syncSliderFill(slider);
            session.aborted = true;
        }
        setTimeout(() => {
            if (sessions.get(slider) === session) {
                sessions.delete(slider);
            }
        }, 0);
    };

    document.addEventListener('pointerdown', (e) => {
        const slider = getRangeTarget(e.target);
        if (!slider || slider.disabled) return;
        activeSlider = slider;
        sessions.set(slider, {
            pointerId: e.pointerId,
            isTouch: e.pointerType === 'touch',
            startValue: slider.value,
            startX: e.clientX,
            startY: e.clientY,
            committed: e.pointerType !== 'touch',
            aborted: false
        });
    }, { capture: true });

    document.addEventListener('pointermove', (e) => {
        const slider = getRangeTarget(e.target) || activeSlider;
        if (!slider) return;
        const session = sessions.get(slider);
        if (!session || !session.isTouch || session.aborted || session.committed) return;
        if (session.pointerId !== e.pointerId) return;

        const dx = Math.abs(e.clientX - session.startX);
        const dy = Math.abs(e.clientY - session.startY);
        if (dy >= 8 && dy > dx) {
            session.aborted = true;
            slider.value = session.startValue;
        } else if (dx >= 6 && dx >= dy) {
            session.committed = true;
        }
    }, { capture: true });

    const blockUncommittedTouchEvent = (e) => {
        const slider = getRangeTarget(e.target);
        if (!slider) return;
        const session = sessions.get(slider);
        if (!session || !session.isTouch || session.committed) return;
        slider.value = session.startValue;
        syncSliderFill(slider);
        e.stopImmediatePropagation();
    };

    document.addEventListener('input', blockUncommittedTouchEvent, { capture: true });
    document.addEventListener('change', blockUncommittedTouchEvent, { capture: true });

    document.addEventListener('pointerup', (e) => {
        finishSession(getRangeTarget(e.target) || activeSlider, false);
    }, { capture: true });
    document.addEventListener('pointercancel', (e) => {
        finishSession(getRangeTarget(e.target) || activeSlider, true);
    }, { capture: true });
    document.addEventListener('touchend', (e) => {
        finishSession(getRangeTarget(e.target) || activeSlider, false);
    }, { capture: true, passive: true });
    if (typeof window !== 'undefined') {
        window.addEventListener('pointerup', () => {
            if (activeSlider) finishSession(activeSlider, false);
        }, { capture: true });
        window.addEventListener('pointercancel', () => {
            if (activeSlider) finishSession(activeSlider, true);
        }, { capture: true });
    }
}

