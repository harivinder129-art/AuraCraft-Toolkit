/* ==========================================================================
   PicToPDF Edit Modal, Perspective Warp, Filters & Resizer Engine
   ========================================================================== */

import { STATE, DOM } from './state.js?v=87';
import {
    getOriginalBlob,
    setEditedBlob,
    clearEditedBlob,
    loadImageElementFromBlob,
    getFastImageDimensions,
    createMicroThumbnail,
    formatFileSize,
    showToast
} from './mediaHelpers.js?v=92';
import { clearQualityCacheForFile, recalculateEstimatedPDFSize } from './compression.js?v=92';

let _onUpdateUIState = () => { };
let _lastFocusedBeforeEdit = null;

let editState = {
    index: -1,
    dragging: false,
    resizing: false,
    startX: 0, startY: 0, startLeft: 0, startTop: 0, startWidth: 0, startHeight: 0,
    aspectRatio: 'free',
    rotation: 0,
    flipH: false,
    flipV: false,
    filters: { brightness: 100, contrast: 100, grayscale: 0, sepia: 0 },
    pageSizeOverride: 'global',
    marginOverride: 'global',
    cropFractions: { left: 0, top: 0, width: 1, height: 1 },
    perspectiveFractions: null,
    resizerDragging: false,
    resizerStartOffsetX: 0.5,
    resizerStartOffsetY: 0.5,
    resizerFitBounds: null,
    resize: {
        mode: 'px',
        fitMode: 'fit',
        fitOffsetX: 0.5,
        fitOffsetY: 0.5,
        width: 0,
        height: 0,
        percent: 100,
        lockAspect: false,
        dirty: false
    },
    tempDataUrl: null,
    perspectiveMode: false,
    perspectiveDraggingNode: null,
    perspectivePoints: [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 100, y: 100 },
        { x: 0, y: 100 }
    ]
};

let editPreviewFrame = null;
let editPreviewGeneration = 0;
let editPreviewTimer = null;
let editPreviewObjectUrl = null;
let _editSessionSource = { key: null, canvas: null, natW: 0, natH: 0 };

function clearEditSessionSource() {
    if (_editSessionSource.canvas) {
        _editSessionSource.canvas.width = 0;
        _editSessionSource.canvas.height = 0;
    }
    _editSessionSource = { key: null, canvas: null, natW: 0, natH: 0 };
}

function getEditFilterCss() {
    const f = editState.filters;
    return `brightness(${f.brightness}%) contrast(${f.contrast}%) grayscale(${f.grayscale}%) sepia(${f.sepia}%)`;
}

export function isEditModalOpen() {
    return Boolean(DOM.editModal && DOM.editModal.getAttribute('aria-hidden') === 'false');
}

function getEditModalFocusables() {
    if (!DOM.editModal) return [];
    const candidates = DOM.editModal.querySelectorAll(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
    );
    return Array.from(candidates).filter((el) => {
        const style = window.getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'hidden' && el.getClientRects().length > 0;
    });
}

function setActiveEditTab(targetBtn) {
    if (!targetBtn) return null;
    const tabId = targetBtn.getAttribute('data-tab');
    document.querySelectorAll('.edit-tab-btn').forEach((btn) => {
        const isTarget = btn === targetBtn;
        btn.classList.toggle('active', isTarget);
        btn.setAttribute('aria-selected', isTarget ? 'true' : 'false');
    });
    document.querySelectorAll('.edit-panel').forEach((panel) => {
        panel.classList.toggle('active', panel.id === tabId);
    });
    return document.getElementById(tabId);
}

export function openEditInterface(index) {
    const fileObj = STATE.files[index];
    if (!fileObj) return;

    clearEditSessionSource();
    editState.index = index;
    editState.aspectRatio = 'free';
    editState.perspectiveMode = false;
    DOM.togglePerspective.checked = false;

    editState.rotation = fileObj.rotation || 0;
    editState.flipH = Boolean(fileObj.flipH);
    editState.flipV = Boolean(fileObj.flipV);
    editState.cropFractions = { left: 0, top: 0, width: 1, height: 1 };
    editState.perspectiveFractions = null;
    editState.resizerDragging = false;
    editState.resizerFitBounds = null;
    editState.filters = fileObj.filters ? { ...fileObj.filters } : { brightness: 100, contrast: 100, grayscale: 0, sepia: 0 };
    editState.pageSizeOverride = fileObj.pageSizeOverride || 'global';
    editState.marginOverride = fileObj.marginOverride || 'global';
    editState.resize = fileObj.resize
        ? {
            fitMode: 'fit',
            fitOffsetX: 0.5,
            fitOffsetY: 0.5,
            lockAspect: false,
            ...fileObj.resize
        }
        : {
            mode: 'px',
            fitMode: 'fit',
            fitOffsetX: 0.5,
            fitOffsetY: 0.5,
            width: fileObj.width || 0,
            height: fileObj.height || 0,
            percent: 100,
            lockAspect: false,
            dirty: false
        };

    const editSidebar = DOM.editModal.querySelector('.edit-sidebar');
    if (editSidebar) editSidebar.classList.add('controls-open');
    DOM.editModal.classList.add('controls-open', 'is-crop-tab');
    DOM.editModal.classList.remove('is-stretch-preview');
    if (DOM.cropWorkspace) {
        DOM.cropWorkspace.style.width = '';
        DOM.cropWorkspace.style.height = '';
    }
    if (DOM.resizerFitOverlay) DOM.resizerFitOverlay.style.display = 'none';
    if (DOM.cropSourceImage) {
        DOM.cropSourceImage.style.filter = getEditFilterCss();
        DOM.cropSourceImage.removeAttribute('src');
    }

    DOM.cropAspectRatio.value = 'free';
    DOM.overridePageSize.value = editState.pageSizeOverride;
    DOM.overrideMargin.value = editState.marginOverride;

    DOM.filterBrightness.value = editState.filters.brightness;
    DOM.filterContrast.value = editState.filters.contrast;
    DOM.filterGrayscale.value = editState.filters.grayscale;
    DOM.filterSepia.value = editState.filters.sepia;

    updateFilterBadges();
    syncFilterPresetButtons();
    syncFlipButtonsUI();
    syncLockAspectButtonUI();
    syncResizerUI();

    _lastFocusedBeforeEdit = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';

    DOM.editModal.style.display = 'flex';
    DOM.editModal.setAttribute('aria-hidden', 'false');

    setActiveEditTab(document.querySelector('.edit-tab-btn[data-tab="tab-crop"]'));
    requestAnimationFrame(() => {
        if (!isEditModalOpen()) return;
        const initialFocus = document.querySelector('.edit-tab-btn.active') || getEditModalFocusables()[0];
        if (initialFocus) {
            try {
                initialFocus.focus({ preventScroll: true });
            } catch (_) {
                initialFocus.focus();
            }
        }
    });

    updateEditPreview(true);
}

const FILTER_PRESETS = {
    scan: { brightness: 112, contrast: 145, grayscale: 100, sepia: 0 },
    crisp: { brightness: 106, contrast: 125, grayscale: 0, sepia: 0 },
    warm: { brightness: 104, contrast: 105, grayscale: 0, sepia: 35 },
    soft: { brightness: 108, contrast: 90, grayscale: 0, sepia: 0 }
};

function syncFilterPresetButtons() {
    document.querySelectorAll('.filter-preset-btn').forEach(btn => {
        const preset = FILTER_PRESETS[btn.getAttribute('data-preset')];
        const isMatch = Boolean(
            preset &&
            editState.filters.brightness === preset.brightness &&
            editState.filters.contrast === preset.contrast &&
            editState.filters.grayscale === preset.grayscale &&
            editState.filters.sepia === preset.sepia
        );
        btn.classList.toggle('active', isMatch);
    });
}

function updateFilterBadges() {
    DOM.valBrightness.textContent = editState.filters.brightness + '%';
    DOM.valContrast.textContent = editState.filters.contrast + '%';
    DOM.valGrayscale.textContent = editState.filters.grayscale + '%';
    DOM.valSepia.textContent = editState.filters.sepia + '%';
}

function isCropTabActive() {
    return Boolean(DOM.tabCrop && DOM.tabCrop.classList.contains('active'));
}

function isResizerTabActive() {
    return Boolean(DOM.tabResizer && DOM.tabResizer.classList.contains('active'));
}

function captureCropFractions() {
    if (!DOM.cropSourceImage || !DOM.cropBox || !DOM.editModal) return;
    if (DOM.editModal.classList.contains('is-stretch-preview')) return;
    const dispW = parseFloat(DOM.cropWorkspace?.style.width) || DOM.cropSourceImage.clientWidth || 0;
    const dispH = parseFloat(DOM.cropWorkspace?.style.height) || DOM.cropSourceImage.clientHeight || 0;
    if (!dispW || !dispH) return;

    const l = parseFloat(DOM.cropBox.style.left);
    const t = parseFloat(DOM.cropBox.style.top);
    const w = parseFloat(DOM.cropBox.style.width);
    const h = parseFloat(DOM.cropBox.style.height);
    if (isNaN(w) || isNaN(h) || w <= 0 || h <= 0) return;

    editState.cropFractions = {
        left: Math.max(0, Math.min(1, (isNaN(l) ? 0 : l) / dispW)),
        top: Math.max(0, Math.min(1, (isNaN(t) ? 0 : t) / dispH)),
        width: Math.max(0.01, Math.min(1, w / dispW)),
        height: Math.max(0.01, Math.min(1, h / dispH))
    };
}

function capturePerspectiveFractions() {
    const dispW = parseFloat(DOM.cropWorkspace?.style.width) || DOM.cropSourceImage?.clientWidth || 0;
    const dispH = parseFloat(DOM.cropWorkspace?.style.height) || DOM.cropSourceImage?.clientHeight || 0;
    if (!dispW || !dispH) return;
    editState.perspectiveFractions = editState.perspectivePoints.map(pt => ({
        x: Math.max(0, Math.min(1, pt.x / dispW)),
        y: Math.max(0, Math.min(1, pt.y / dispH))
    }));
}

function getCoverCropRect(srcW, srcH, dstW, dstH, offsetX = 0.5, offsetY = 0.5) {
    if (srcW <= 0 || srcH <= 0 || dstW <= 0 || dstH <= 0) {
        return { cutX: 0, cutY: 0, cutW: srcW, cutH: srcH, needsCut: false, axis: null };
    }
    const srcRatio = srcW / srcH;
    const dstRatio = dstW / dstH;
    if (Math.abs(srcRatio - dstRatio) <= 0.005) {
        return { cutX: 0, cutY: 0, cutW: srcW, cutH: srcH, needsCut: false, axis: null };
    }
    if (dstRatio > srcRatio) {
        const cutW = srcW;
        const cutH = Math.max(1, Math.round(srcW / dstRatio));
        const maxShift = Math.max(0, srcH - cutH);
        const clampedOff = Math.max(0, Math.min(1, isNaN(offsetY) ? 0.5 : offsetY));
        return { cutX: 0, cutY: Math.round(maxShift * clampedOff), cutW, cutH, needsCut: true, axis: 'y' };
    }
    const cutH = srcH;
    const cutW = Math.max(1, Math.round(srcH * dstRatio));
    const maxShift = Math.max(0, srcW - cutW);
    const clampedOff = Math.max(0, Math.min(1, isNaN(offsetX) ? 0.5 : offsetX));
    return { cutX: Math.round(maxShift * clampedOff), cutY: 0, cutW, cutH, needsCut: true, axis: 'x' };
}

function getEditBaseDimensions() {
    const fileObj = STATE.files[editState.index];
    if (!fileObj) return { baseW: 1, baseH: 1 };

    const natW = fileObj._naturalWidth || fileObj.originalWidth || fileObj.width || 1;
    const natH = fileObj._naturalHeight || fileObj.originalHeight || fileObj.height || 1;
    const isQuarterTurn = editState.rotation % 180 !== 0;
    const rotW = isQuarterTurn ? natH : natW;
    const rotH = isQuarterTurn ? natW : natH;

    if (!editState.perspectiveMode && editState.cropFractions) {
        return {
            baseW: Math.max(1, Math.round(rotW * editState.cropFractions.width)),
            baseH: Math.max(1, Math.round(rotH * editState.cropFractions.height))
        };
    }
    return { baseW: Math.max(1, rotW), baseH: Math.max(1, rotH) };
}

function getComputedResizeTarget(srcW, srcH) {
    const r = editState.resize;
    if (!r || !r.dirty) return { targetW: srcW, targetH: srcH, pct: 100 };

    if (r.mode === 'percent') {
        const pct = Math.max(1, Math.min(500, Math.round(Number(r.percent) || 100)));
        return {
            targetW: Math.max(1, Math.min(10000, Math.round(srcW * (pct / 100)))),
            targetH: Math.max(1, Math.min(10000, Math.round(srcH * (pct / 100)))),
            pct
        };
    }

    const targetW = Math.max(1, Math.min(10000, Math.round(Number(r.width) || srcW)));
    const targetH = Math.max(1, Math.min(10000, Math.round(Number(r.height) || srcH)));
    return {
        targetW,
        targetH,
        pct: Math.max(1, Math.round((targetW / Math.max(1, srcW)) * 100))
    };
}

function syncLockAspectButtonUI() {
    if (!DOM.resizeLockAspect) return;
    const locked = Boolean(editState.resize.lockAspect);
    DOM.resizeLockAspect.classList.toggle('active', locked);
    DOM.resizeLockAspect.setAttribute('aria-pressed', String(locked));
    DOM.resizeLockAspect.innerHTML = `<i data-lucide="${locked ? 'lock' : 'unlock'}"></i>`;
    if (typeof lucide !== 'undefined') {
        lucide.createIcons({ nodes: [DOM.resizeLockAspect] });
    }
}

function syncResizerPreviewOverlay() {
    if (!DOM.editModal || !DOM.cropWorkspace || !DOM.cropSourceImage) return;

    const r = editState.resize;
    const inPxResizer = isResizerTabActive() && r.mode === 'px' && !r.lockAspect;
    if (!inPxResizer) {
        if (DOM.resizerFitOverlay) DOM.resizerFitOverlay.style.display = 'none';
        editState.resizerFitBounds = null;
        if (DOM.editModal.classList.contains('is-stretch-preview')) {
            DOM.editModal.classList.remove('is-stretch-preview');
            syncCropWorkspaceBounds(true);
        }
        return;
    }

    const { baseW, baseH } = getEditBaseDimensions();
    const { targetW, targetH } = getComputedResizeTarget(baseW, baseH);
    const ratioMismatch = Math.abs((targetW / Math.max(1, targetH)) - (baseW / Math.max(1, baseH))) > 0.005;

    if (!ratioMismatch) {
        if (DOM.resizerFitOverlay) DOM.resizerFitOverlay.style.display = 'none';
        editState.resizerFitBounds = null;
        if (DOM.editModal.classList.contains('is-stretch-preview')) {
            DOM.editModal.classList.remove('is-stretch-preview');
            syncCropWorkspaceBounds(true);
        }
        return;
    }

    if (r.fitMode === 'stretch') {
        if (DOM.resizerFitOverlay) DOM.resizerFitOverlay.style.display = 'none';
        editState.resizerFitBounds = null;
        const container = DOM.cropWorkspace.parentElement;
        if (container) {
            const pad = window.innerWidth <= 1000 ? 20 : 48;
            const availW = Math.max(80, container.clientWidth - pad);
            const availH = Math.max(80, Math.min(container.clientHeight - pad, window.innerWidth <= 1000 ? 600 : 440));
            const scale = Math.min(availW / targetW, availH / targetH);
            const stretchW = Math.max(36, Math.round(targetW * scale));
            const stretchH = Math.max(36, Math.round(targetH * scale));
            DOM.editModal.classList.add('is-stretch-preview');
            DOM.cropWorkspace.style.width = stretchW + 'px';
            DOM.cropWorkspace.style.height = stretchH + 'px';
        }
        return;
    }

    if (DOM.editModal.classList.contains('is-stretch-preview')) {
        DOM.editModal.classList.remove('is-stretch-preview');
        syncCropWorkspaceBounds(true);
    }

    const dispW = parseFloat(DOM.cropWorkspace.style.width) || DOM.cropSourceImage.clientWidth || 0;
    const dispH = parseFloat(DOM.cropWorkspace.style.height) || DOM.cropSourceImage.clientHeight || 0;
    if (!dispW || !dispH || !DOM.resizerFitOverlay) return;

    const cf = (!editState.perspectiveMode && editState.cropFractions)
        ? editState.cropFractions
        : { left: 0, top: 0, width: 1, height: 1 };
    const baseDispL = cf.left * dispW;
    const baseDispT = cf.top * dispH;
    const baseDispW = Math.max(1, cf.width * dispW);
    const baseDispH = Math.max(1, cf.height * dispH);

    const rect = getCoverCropRect(baseDispW, baseDispH, targetW, targetH, r.fitOffsetX, r.fitOffsetY);
    if (!rect.needsCut) {
        DOM.resizerFitOverlay.style.display = 'none';
        editState.resizerFitBounds = null;
        return;
    }

    DOM.resizerFitOverlay.style.display = 'block';
    DOM.resizerFitOverlay.style.left = Math.round(baseDispL + rect.cutX) + 'px';
    DOM.resizerFitOverlay.style.top = Math.round(baseDispT + rect.cutY) + 'px';
    DOM.resizerFitOverlay.style.width = rect.cutW + 'px';
    DOM.resizerFitOverlay.style.height = rect.cutH + 'px';

    if (DOM.resizerFitHint) {
        DOM.resizerFitHint.textContent = rect.axis === 'y'
            ? 'Drag vertically • top/bottom cut'
            : 'Drag horizontally • sides cut';
    }

    editState.resizerFitBounds = {
        baseDispL,
        baseDispT,
        baseDispW,
        baseDispH,
        cutW: rect.cutW,
        cutH: rect.cutH,
        axis: rect.axis
    };
}

function syncResizerUI(fromBaseChange = false) {
    if (!DOM.tabResizer) return;
    const { baseW, baseH } = getEditBaseDimensions();
    const r = editState.resize;

    if (!r.dirty) {
        r.width = baseW;
        r.height = baseH;
        r.percent = 100;
    }

    const isPct = r.mode === 'percent';
    if (DOM.btnResizeModePx) {
        DOM.btnResizeModePx.classList.toggle('active', !isPct);
        DOM.btnResizeModePx.setAttribute('aria-selected', !isPct ? 'true' : 'false');
    }
    if (DOM.btnResizeModePct) {
        DOM.btnResizeModePct.classList.toggle('active', isPct);
        DOM.btnResizeModePct.setAttribute('aria-selected', isPct ? 'true' : 'false');
    }
    if (DOM.resizePxGroup) DOM.resizePxGroup.style.display = isPct ? 'none' : 'flex';
    if (DOM.resizePercentGroup) DOM.resizePercentGroup.style.display = isPct ? 'flex' : 'none';

    if (DOM.btnResizeFit) {
        DOM.btnResizeFit.classList.toggle('active', r.fitMode !== 'stretch');
        DOM.btnResizeFit.setAttribute('aria-selected', r.fitMode !== 'stretch' ? 'true' : 'false');
    }
    if (DOM.btnResizeStretch) {
        DOM.btnResizeStretch.classList.toggle('active', r.fitMode === 'stretch');
        DOM.btnResizeStretch.setAttribute('aria-selected', r.fitMode === 'stretch' ? 'true' : 'false');
    }

    if (DOM.resizeWidth && (fromBaseChange || document.activeElement !== DOM.resizeWidth)) {
        DOM.resizeWidth.value = r.width || baseW;
    }
    if (DOM.resizeHeight && (fromBaseChange || document.activeElement !== DOM.resizeHeight)) {
        DOM.resizeHeight.value = r.height || baseH;
    }
    syncLockAspectButtonUI();

    const { targetW, targetH, pct } = getComputedResizeTarget(baseW, baseH);
    if (DOM.resizePercentRange) DOM.resizePercentRange.value = Math.min(200, Math.max(10, pct));
    if (DOM.resizePercentInput && (fromBaseChange || document.activeElement !== DOM.resizePercentInput)) {
        DOM.resizePercentInput.value = isPct ? r.percent : pct;
    }
    if (DOM.valResizePercent) DOM.valResizePercent.textContent = `${isPct ? r.percent : pct}%`;

    document.querySelectorAll('.resizer-pct-btn').forEach(btn => {
        const btnPct = parseInt(btn.getAttribute('data-pct'), 10);
        btn.classList.toggle('active', (isPct ? r.percent : pct) === btnPct);
    });

    if (DOM.resizeOutputBadge) {
        DOM.resizeOutputBadge.textContent = `${targetW} × ${targetH} px`;
    }

    syncResizerPreviewOverlay();
}

function syncFlipButtonsUI() {
    if (DOM.btnFlipH) {
        DOM.btnFlipH.classList.toggle('active', Boolean(editState.flipH));
        DOM.btnFlipH.setAttribute('aria-pressed', String(Boolean(editState.flipH)));
    }
    if (DOM.btnFlipV) {
        DOM.btnFlipV.classList.toggle('active', Boolean(editState.flipV));
        DOM.btnFlipV.setAttribute('aria-pressed', String(Boolean(editState.flipV)));
    }
}

function bakeTransformedImage(img, scale = 1, applyCssFilter = true) {
    const isQuarterTurn = editState.rotation % 180 !== 0;
    const baseW = isQuarterTurn ? img.height : img.width;
    const baseH = isQuarterTurn ? img.width : img.height;
    const cw = Math.max(1, Math.round(baseW * scale));
    const ch = Math.max(1, Math.round(baseH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d', { willReadFrequently: true }) || canvas.getContext('2d');
    if (applyCssFilter) {
        ctx.filter = getEditFilterCss();
    }
    ctx.translate(cw / 2, ch / 2);
    ctx.scale(editState.flipH ? -1 : 1, editState.flipV ? -1 : 1);
    ctx.rotate(editState.rotation * Math.PI / 180);
    ctx.drawImage(img, -img.width * scale / 2, -img.height * scale / 2, img.width * scale, img.height * scale);
    return canvas;
}

function syncCropWorkspaceBounds(preserveSelection = false) {
    if (!DOM.cropSourceImage || !DOM.cropWorkspace || !DOM.cropBox) return;

    const wasStretched = DOM.editModal && DOM.editModal.classList.contains('is-stretch-preview');
    if (wasStretched) DOM.editModal.classList.remove('is-stretch-preview');

    DOM.cropWorkspace.style.width = '';
    DOM.cropWorkspace.style.height = '';

    const displayedW = DOM.cropSourceImage.clientWidth;
    const displayedH = DOM.cropSourceImage.clientHeight;
    if (!displayedW || !displayedH) return;

    DOM.cropWorkspace.style.width = displayedW + 'px';
    DOM.cropWorkspace.style.height = displayedH + 'px';

    if (preserveSelection && editState.cropFractions) {
        const cf = editState.cropFractions;
        const minSize = Math.min(30, displayedW, displayedH);
        const boxW = Math.max(minSize, Math.min(displayedW, Math.round(cf.width * displayedW)));
        const boxH = Math.max(minSize, Math.min(displayedH, Math.round(cf.height * displayedH)));
        const boxL = Math.max(0, Math.min(displayedW - boxW, Math.round(cf.left * displayedW)));
        const boxT = Math.max(0, Math.min(displayedH - boxH, Math.round(cf.top * displayedH)));
        DOM.cropBox.style.left = boxL + 'px';
        DOM.cropBox.style.top = boxT + 'px';
        DOM.cropBox.style.width = boxW + 'px';
        DOM.cropBox.style.height = boxH + 'px';
        if (editState.perspectiveFractions) {
            editState.perspectivePoints = editState.perspectiveFractions.map(rp => ({
                x: Math.max(0, Math.min(displayedW, rp.x * displayedW)),
                y: Math.max(0, Math.min(displayedH, rp.y * displayedH))
            }));
        } else {
            editState.perspectivePoints = [
                { x: 0, y: 0 },
                { x: displayedW, y: 0 },
                { x: displayedW, y: displayedH },
                { x: 0, y: displayedH }
            ];
        }
    } else {
        DOM.cropBox.style.left = '0px';
        DOM.cropBox.style.top = '0px';
        DOM.cropBox.style.width = displayedW + 'px';
        DOM.cropBox.style.height = displayedH + 'px';
        editState.cropFractions = { left: 0, top: 0, width: 1, height: 1 };
        editState.perspectivePoints = [
            { x: 0, y: 0 },
            { x: displayedW, y: 0 },
            { x: displayedW, y: displayedH },
            { x: 0, y: displayedH }
        ];
        editState.perspectiveFractions = null;
    }

    updatePerspectiveUI();
    syncResizerUI(true);
}

function updateEditPreview(resetCropBox = false) {
    const fileObj = STATE.files[editState.index];
    if (!fileObj) return;
    if (editPreviewFrame !== null) {
        cancelAnimationFrame(editPreviewFrame);
    }
    if (editPreviewTimer !== null) {
        clearTimeout(editPreviewTimer);
    }

    const generation = ++editPreviewGeneration;
    editPreviewFrame = requestAnimationFrame(() => {
        editPreviewFrame = null;
        editPreviewTimer = setTimeout(async () => {
            editPreviewTimer = null;
            let previewCanvas = null;
            try {
                const currentFile = STATE.files[editState.index];
                if (!currentFile || generation !== editPreviewGeneration) return;

                const sessionKey = String(currentFile.id);
                if (_editSessionSource.key !== sessionKey || !_editSessionSource.canvas) {
                    const srcBlob = await getOriginalBlob(currentFile);
                    if (!srcBlob || generation !== editPreviewGeneration) return;
                    const srcImg = await loadImageElementFromBlob(srcBlob);
                    if (generation !== editPreviewGeneration) return;

                    const natW = srcImg.naturalWidth || srcImg.width;
                    const natH = srcImg.naturalHeight || srcImg.height;
                    currentFile._naturalWidth = natW;
                    currentFile._naturalHeight = natH;

                    const previewScale = Math.min(1, 1600 / Math.max(natW, natH));
                    const srcW = Math.max(1, Math.round(natW * previewScale));
                    const srcH = Math.max(1, Math.round(natH * previewScale));
                    const sessionCanvas = document.createElement('canvas');
                    sessionCanvas.width = srcW;
                    sessionCanvas.height = srcH;
                    const sCtx = sessionCanvas.getContext('2d', { willReadFrequently: true }) || sessionCanvas.getContext('2d');
                    sCtx.drawImage(srcImg, 0, 0, srcW, srcH);

                    clearEditSessionSource();
                    _editSessionSource = { key: sessionKey, canvas: sessionCanvas, natW, natH };
                }

                if (generation !== editPreviewGeneration || !_editSessionSource.canvas) return;
                previewCanvas = bakeTransformedImage(_editSessionSource.canvas, 1, false);
                const previewMime = currentFile.type === 'image/png' ? 'image/png' : 'image/jpeg';
                const blob = await new Promise((resolve) => {
                    previewCanvas.toBlob(resolve, previewMime, previewMime === 'image/jpeg' ? 0.88 : undefined);
                });
                if (!blob || generation !== editPreviewGeneration) return;

                const previewUrl = URL.createObjectURL(blob);
                if (editPreviewObjectUrl) URL.revokeObjectURL(editPreviewObjectUrl);
                editPreviewObjectUrl = previewUrl;
                editState.tempDataUrl = previewUrl;

                if (DOM.cropSourceImage) {
                    DOM.cropSourceImage.style.filter = getEditFilterCss();
                    DOM.cropSourceImage.onload = () => {
                        if (!resetCropBox) return;
                        setTimeout(() => syncCropWorkspaceBounds(false), 50);
                    };
                    DOM.cropSourceImage.onerror = () => {
                        showToast('Failed to render edit preview.', { type: 'error' });
                    };
                    DOM.cropSourceImage.src = previewUrl;
                }
            } catch (err) {
                console.error('Edit preview load failed:', err);
                if (generation === editPreviewGeneration) {
                    showToast('Could not load image for editing.', { type: 'error' });
                }
            } finally {
                if (previewCanvas) {
                    previewCanvas.width = 0;
                    previewCanvas.height = 0;
                }
            }
        }, 30);
    });
}

function updatePerspectiveUI() {
    if (editState.perspectiveMode) {
        DOM.cropBox.style.display = 'none';
        DOM.perspectiveSvg.style.display = 'block';
        DOM.perspectiveHandles.style.display = 'block';

        const pts = editState.perspectivePoints;
        DOM.perspectivePolygon.setAttribute('points', `${pts[0].x},${pts[0].y} ${pts[1].x},${pts[1].y} ${pts[2].x},${pts[2].y} ${pts[3].x},${pts[3].y}`);

        DOM.phTl.style.left = pts[0].x + 'px'; DOM.phTl.style.top = pts[0].y + 'px';
        DOM.phTr.style.left = pts[1].x + 'px'; DOM.phTr.style.top = pts[1].y + 'px';
        DOM.phBr.style.left = pts[2].x + 'px'; DOM.phBr.style.top = pts[2].y + 'px';
        DOM.phBl.style.left = pts[3].x + 'px'; DOM.phBl.style.top = pts[3].y + 'px';
    } else {
        DOM.cropBox.style.display = 'block';
        DOM.perspectiveSvg.style.display = 'none';
        DOM.perspectiveHandles.style.display = 'none';
    }
}

export function initEditEvents({ updateUIState } = {}) {
    if (typeof updateUIState === 'function') _onUpdateUIState = updateUIState;
    if (!DOM.cropBox) return;

    if (DOM.togglePerspective) {
        DOM.togglePerspective.addEventListener('change', (e) => {
            editState.perspectiveMode = e.target.checked;
            updatePerspectiveUI();
        });
    }

    document.querySelectorAll('.edit-tab-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            const target = e.currentTarget;
            const sidebar = DOM.editModal.querySelector('.edit-sidebar');
            const isMobile = window.innerWidth <= 1000;
            const isAlreadyActive = target.classList.contains('active');
            const isControlsOpen = sidebar && sidebar.classList.contains('controls-open');

            if (isMobile && isAlreadyActive && isControlsOpen) {
                sidebar.classList.remove('controls-open');
                DOM.editModal.classList.remove('controls-open');
                setTimeout(() => syncCropWorkspaceBounds(true), 220);
                return;
            }

            const panel = setActiveEditTab(target);
            if (!panel) return;
            DOM.editModal.classList.toggle('is-crop-tab', panel.id === 'tab-crop');
            if (panel.id === 'tab-crop') {
                updatePerspectiveUI();
            }
            if (panel.id === 'tab-resizer') {
                syncResizerUI(true);
            } else {
                syncResizerPreviewOverlay();
            }

            if (sidebar) {
                const wasOpen = sidebar.classList.contains('controls-open');
                sidebar.classList.add('controls-open');
                DOM.editModal.classList.add('controls-open');
                if (isMobile && !wasOpen) {
                    setTimeout(() => syncCropWorkspaceBounds(true), 220);
                }
            }
        });
    });

    const editTabList = DOM.editModal.querySelector('.edit-tabs');
    if (editTabList) {
        editTabList.addEventListener('keydown', (e) => {
            const tabs = Array.from(editTabList.querySelectorAll('.edit-tab-btn'));
            const currentIdx = tabs.indexOf(document.activeElement);
            if (currentIdx === -1 || tabs.length === 0) return;

            let nextIdx = -1;
            if (e.key === 'ArrowRight') nextIdx = (currentIdx + 1) % tabs.length;
            else if (e.key === 'ArrowLeft') nextIdx = (currentIdx - 1 + tabs.length) % tabs.length;
            else if (e.key === 'Home') nextIdx = 0;
            else if (e.key === 'End') nextIdx = tabs.length - 1;
            if (nextIdx === -1) return;

            e.preventDefault();
            tabs[nextIdx].focus();
            tabs[nextIdx].click();
        });
    }

    DOM.btnRotateLeft.addEventListener('click', () => { editState.rotation = (editState.rotation - 90) % 360; updateEditPreview(true); });
    DOM.btnRotateRight.addEventListener('click', () => { editState.rotation = (editState.rotation + 90) % 360; updateEditPreview(true); });
    if (DOM.btnFlipH) {
        DOM.btnFlipH.addEventListener('click', () => {
            editState.flipH = !editState.flipH;
            syncFlipButtonsUI();
            updateEditPreview(false);
        });
    }
    if (DOM.btnFlipV) {
        DOM.btnFlipV.addEventListener('click', () => {
            editState.flipV = !editState.flipV;
            syncFlipButtonsUI();
            updateEditPreview(false);
        });
    }

    const applyFilters = () => {
        editState.filters.brightness = parseInt(DOM.filterBrightness.value);
        editState.filters.contrast = parseInt(DOM.filterContrast.value);
        editState.filters.grayscale = parseInt(DOM.filterGrayscale.value);
        editState.filters.sepia = parseInt(DOM.filterSepia.value);
        updateFilterBadges();
        syncFilterPresetButtons();

        // GPU Real-Time hardware acceleration: apply CSS filter directly for instant 60 FPS slider response
        if (DOM.cropSourceImage) {
            DOM.cropSourceImage.style.filter = getEditFilterCss();
        }
    };

    const setFilterSliders = (values) => {
        DOM.filterBrightness.value = values.brightness;
        DOM.filterContrast.value = values.contrast;
        DOM.filterGrayscale.value = values.grayscale;
        DOM.filterSepia.value = values.sepia;
        applyFilters();
    };

    document.querySelectorAll('.filter-preset-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const preset = FILTER_PRESETS[btn.getAttribute('data-preset')];
            if (preset) setFilterSliders(preset);
        });
    });

    DOM.filterBrightness.addEventListener('input', () => applyFilters(false));
    DOM.filterContrast.addEventListener('input', () => applyFilters(false));
    DOM.filterGrayscale.addEventListener('input', () => applyFilters(false));
    DOM.filterSepia.addEventListener('input', () => applyFilters(false));

    DOM.btnResetFilters.addEventListener('click', () => {
        setFilterSliders({ brightness: 100, contrast: 100, grayscale: 0, sepia: 0 });
    });

    DOM.overridePageSize.addEventListener('change', (e) => { editState.pageSizeOverride = e.target.value; });
    DOM.overrideMargin.addEventListener('change', (e) => { editState.marginOverride = e.target.value; });

    if (DOM.btnResizeModePx && DOM.btnResizeModePct) {
        const setResizeMode = (mode) => {
            const { baseW, baseH } = getEditBaseDimensions();
            const prevTarget = getComputedResizeTarget(baseW, baseH);
            editState.resize.mode = mode;
            if (mode === 'px' && editState.resize.dirty) {
                editState.resize.width = prevTarget.targetW;
                editState.resize.height = prevTarget.targetH;
            } else if (mode === 'percent' && editState.resize.dirty) {
                editState.resize.percent = prevTarget.pct;
            }
            syncResizerUI(true);
        };
        DOM.btnResizeModePx.addEventListener('click', () => setResizeMode('px'));
        DOM.btnResizeModePct.addEventListener('click', () => setResizeMode('percent'));
    }

    const applyPercentValue = (rawPct) => {
        const pct = Math.max(1, Math.min(500, Math.round(Number(rawPct) || 100)));
        const { baseW, baseH } = getEditBaseDimensions();
        editState.resize.percent = pct;
        editState.resize.dirty = pct !== 100;
        editState.resize.width = Math.max(1, Math.round(baseW * (pct / 100)));
        editState.resize.height = Math.max(1, Math.round(baseH * (pct / 100)));
        syncResizerUI(true);
    };

    if (DOM.resizePercentRange) {
        DOM.resizePercentRange.addEventListener('input', (e) => applyPercentValue(e.target.value));
    }
    if (DOM.resizePercentInput) {
        DOM.resizePercentInput.addEventListener('change', (e) => applyPercentValue(e.target.value));
        DOM.resizePercentInput.addEventListener('input', (e) => {
            const raw = parseInt(e.target.value, 10);
            if (!isNaN(raw) && raw > 0) applyPercentValue(raw);
        });
    }
    document.querySelectorAll('.resizer-pct-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            applyPercentValue(parseInt(btn.getAttribute('data-pct'), 10));
        });
    });

    if (DOM.btnResizeFit && DOM.btnResizeStretch) {
        const setResizeFitMode = (fitMode) => {
            editState.resize.fitMode = fitMode;
            if (editState.resize.lockAspect) {
                editState.resize.lockAspect = false;
            }
            syncResizerUI(true);
        };
        DOM.btnResizeFit.addEventListener('click', () => setResizeFitMode('fit'));
        DOM.btnResizeStretch.addEventListener('click', () => setResizeFitMode('stretch'));
    }

    if (DOM.resizeLockAspect) {
        DOM.resizeLockAspect.addEventListener('click', () => {
            editState.resize.lockAspect = !editState.resize.lockAspect;
            if (editState.resize.lockAspect && editState.resize.width > 0) {
                const { baseW, baseH } = getEditBaseDimensions();
                editState.resize.height = Math.max(1, Math.round((editState.resize.width * baseH) / Math.max(1, baseW)));
                editState.resize.dirty = !(editState.resize.width === baseW && editState.resize.height === baseH);
                syncResizerUI(true);
            } else {
                syncLockAspectButtonUI();
                syncResizerPreviewOverlay();
            }
        });
    }

    const handlePxInput = (axis, rawValue, clampNow = false) => {
        const parsed = parseInt(rawValue, 10);
        if (isNaN(parsed) || parsed < 1) {
            if (clampNow) syncResizerUI(true);
            return;
        }
        const val = Math.min(10000, Math.max(1, parsed));
        const { baseW, baseH } = getEditBaseDimensions();
        if (axis === 'w') {
            editState.resize.width = val;
            if (editState.resize.lockAspect) {
                editState.resize.height = Math.max(1, Math.min(10000, Math.round((val * baseH) / Math.max(1, baseW))));
            }
        } else {
            editState.resize.height = val;
            if (editState.resize.lockAspect) {
                editState.resize.width = Math.max(1, Math.min(10000, Math.round((val * baseW) / Math.max(1, baseH))));
            }
        }
        editState.resize.dirty = !(editState.resize.width === baseW && editState.resize.height === baseH);
        syncResizerUI(false);
    };

    if (DOM.resizeWidth) {
        DOM.resizeWidth.addEventListener('input', (e) => handlePxInput('w', e.target.value, false));
        DOM.resizeWidth.addEventListener('change', (e) => handlePxInput('w', e.target.value, true));
    }
    if (DOM.resizeHeight) {
        DOM.resizeHeight.addEventListener('input', (e) => handlePxInput('h', e.target.value, false));
        DOM.resizeHeight.addEventListener('change', (e) => handlePxInput('h', e.target.value, true));
    }

    if (DOM.btnResetResize) {
        DOM.btnResetResize.addEventListener('click', () => {
            const { baseW, baseH } = getEditBaseDimensions();
            editState.resize.width = baseW;
            editState.resize.height = baseH;
            editState.resize.percent = 100;
            editState.resize.fitMode = 'fit';
            editState.resize.fitOffsetX = 0.5;
            editState.resize.fitOffsetY = 0.5;
            editState.resize.dirty = false;
            syncResizerUI(true);
        });
    }

    DOM.closeEditModal.addEventListener('click', closeEditInterface);
    DOM.btnCancelEdit.addEventListener('click', closeEditInterface);

    const mobileRevertEdit = document.getElementById('mobileRevertEdit');
    if (mobileRevertEdit) {
        mobileRevertEdit.addEventListener('click', () => {
            if (editState.index >= 0) {
                resetEdits(editState.index);
                closeEditInterface();
            }
        });
    }

    const mobileSaveEdit = document.getElementById('mobileSaveEdit');
    if (mobileSaveEdit) {
        mobileSaveEdit.addEventListener('click', applyImageEdits);
    }

    const toggleFullscreenFunc = () => {
        const mainArea = DOM.editModal.querySelector('.edit-main-area');
        const isEntering = !DOM.editModal.classList.contains('fullscreen-mode');

        DOM.editModal.classList.toggle('fullscreen-mode', isEntering);
        if (mainArea) {
            mainArea.classList.toggle('fullscreen-crop', isEntering);
        }

        if (DOM.toggleFullScreenEdit) {
            const icon = DOM.toggleFullScreenEdit.querySelector('i');
            if (icon) {
                icon.setAttribute('data-lucide', isEntering ? 'minimize' : 'maximize');
                if (typeof lucide !== 'undefined') lucide.createIcons();
            }
        }

        setTimeout(() => {
            if (!DOM.cropSourceImage || editState.index === -1) return;
            syncCropWorkspaceBounds(true);
        }, 50);
    };

    DOM.toggleFullScreenEdit.addEventListener('click', toggleFullscreenFunc);
    const exitCropBtn = document.getElementById('exitFullScreenCrop');
    if (exitCropBtn) {
        exitCropBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleFullscreenFunc();
        });
    }

    let editModalResizeTimer = null;
    window.addEventListener('resize', () => {
        if (!isEditModalOpen() || editState.index === -1) return;
        if (editModalResizeTimer !== null) clearTimeout(editModalResizeTimer);
        editModalResizeTimer = setTimeout(() => {
            editModalResizeTimer = null;
            requestAnimationFrame(() => syncCropWorkspaceBounds(true));
        }, 60);
    });

    window.addEventListener('keydown', (e) => {
        if (!isEditModalOpen()) return;
        if (e.key === 'Tab') {
            const focusables = getEditModalFocusables();
            if (focusables.length === 0) {
                e.preventDefault();
                return;
            }
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            const current = document.activeElement;
            if (e.shiftKey) {
                if (current === first || !DOM.editModal.contains(current)) {
                    e.preventDefault();
                    last.focus();
                }
            } else if (current === last || !DOM.editModal.contains(current)) {
                e.preventDefault();
                first.focus();
            }
            return;
        }
        if (e.key === 'Escape') {
            if (DOM.editModal.classList.contains('fullscreen-mode')) {
                toggleFullscreenFunc();
            } else {
                closeEditInterface();
            }
        } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            if (DOM.btnApplyEdit && !DOM.btnApplyEdit.disabled) {
                e.preventDefault();
                applyImageEdits();
            }
        }
    });

    DOM.editModal.addEventListener('mousedown', (e) => {
        if (e.target === DOM.editModal) {
            closeEditInterface();
        }
    });

    DOM.cropBox.addEventListener('pointerdown', (e) => {
        if (!isCropTabActive() || e.target.classList.contains('crop-handle')) return;
        e.preventDefault();

        endEditPointer();

        editState.dragging = true;
        editState.startX = e.clientX;
        editState.startY = e.clientY;
        editState.startLeft = parseInt(DOM.cropBox.style.left) || 0;
        editState.startTop = parseInt(DOM.cropBox.style.top) || 0;

        DOM.cropBox.setPointerCapture(e.pointerId);
    });

    if (DOM.resizerFitOverlay) {
        DOM.resizerFitOverlay.addEventListener('pointerdown', (e) => {
            if (!isResizerTabActive() || !editState.resizerFitBounds) return;
            e.preventDefault();
            e.stopPropagation();

            endEditPointer();
            editState.resizerDragging = true;
            editState.startX = e.clientX;
            editState.startY = e.clientY;
            editState.resizerStartOffsetX = editState.resize.fitOffsetX ?? 0.5;
            editState.resizerStartOffsetY = editState.resize.fitOffsetY ?? 0.5;

            DOM.resizerFitOverlay.setPointerCapture(e.pointerId);
        });
    }

    const cHandles = DOM.cropBox.querySelectorAll('.crop-handle');
    cHandles.forEach(handle => {
        const startCropDrag = (e, clientX, clientY) => {
            if (!isCropTabActive()) return;
            e.stopPropagation(); e.preventDefault();
            endEditPointer();

            editState.resizing = true;
            if (handle.classList.contains('tl')) editState.resizeNode = 'tl';
            else if (handle.classList.contains('tr')) editState.resizeNode = 'tr';
            else if (handle.classList.contains('bl')) editState.resizeNode = 'bl';
            else if (handle.classList.contains('br')) editState.resizeNode = 'br';
            else if (handle.classList.contains('t')) editState.resizeNode = 't';
            else if (handle.classList.contains('b')) editState.resizeNode = 'b';
            else if (handle.classList.contains('l')) editState.resizeNode = 'l';
            else if (handle.classList.contains('r')) editState.resizeNode = 'r';

            editState.startX = clientX;
            editState.startY = clientY;
            editState.startWidth = parseInt(DOM.cropBox.style.width) || 100;
            editState.startHeight = parseInt(DOM.cropBox.style.height) || 100;
            editState.startLeft = parseInt(DOM.cropBox.style.left) || 0;
            editState.startTop = parseInt(DOM.cropBox.style.top) || 0;

            handle.setPointerCapture(e.pointerId);
        };
        handle.addEventListener('pointerdown', (e) => startCropDrag(e, e.clientX, e.clientY));
    });

    const pHandles = [DOM.phTl, DOM.phTr, DOM.phBr, DOM.phBl];
    pHandles.forEach((handle, idx) => {
        if (!handle) return;
        const startDrag = (clientX, clientY) => {
            endEditPointer();
            editState.perspectiveDraggingNode = idx;
            editState.startX = clientX;
            editState.startY = clientY;
            editState.startLeft = editState.perspectivePoints[idx].x;
            editState.startTop = editState.perspectivePoints[idx].y;
        };
        handle.addEventListener('pointerdown', (e) => {
            if (!isCropTabActive()) return;
            e.stopPropagation(); e.preventDefault();
            startDrag(e.clientX, e.clientY);
            handle.setPointerCapture(e.pointerId);
        });
    });

    let editPointerFrame = null;
    let latestEditPointerEvent = null;
    window.addEventListener('pointermove', (e) => {
        if (editState.dragging || editState.resizing || editState.perspectiveDraggingNode !== null || editState.resizerDragging) {
            e.preventDefault();
            latestEditPointerEvent = e;
            if (editPointerFrame === null) {
                editPointerFrame = requestAnimationFrame(() => {
                    editPointerFrame = null;
                    if (latestEditPointerEvent) {
                        handlePointerMove(latestEditPointerEvent);
                        latestEditPointerEvent = null;
                    }
                });
            }
        }
    }, { passive: false });

    window.addEventListener('pointerup', endEditPointer);
    window.addEventListener('pointercancel', endEditPointer);

    DOM.cropAspectRatio.addEventListener('change', (e) => {
        editState.aspectRatio = e.target.value;
        applyCropAspectRatio();
    });

    DOM.btnApplyEdit.addEventListener('click', applyImageEdits);
}

function handlePointerMove(e) {
    if (editState.resizerDragging && editState.resizerFitBounds && DOM.resizerFitOverlay) {
        const b = editState.resizerFitBounds;
        const deltaX = e.clientX - editState.startX;
        const deltaY = e.clientY - editState.startY;
        const maxShiftX = Math.max(0, b.baseDispW - b.cutW);
        const maxShiftY = Math.max(0, b.baseDispH - b.cutH);

        if (maxShiftX > 0) {
            const nextOffX = Math.max(0, Math.min(1, editState.resizerStartOffsetX + (deltaX / maxShiftX)));
            editState.resize.fitOffsetX = nextOffX;
            DOM.resizerFitOverlay.style.left = Math.round(b.baseDispL + maxShiftX * nextOffX) + 'px';
        }
        if (maxShiftY > 0) {
            const nextOffY = Math.max(0, Math.min(1, editState.resizerStartOffsetY + (deltaY / maxShiftY)));
            editState.resize.fitOffsetY = nextOffY;
            DOM.resizerFitOverlay.style.top = Math.round(b.baseDispT + maxShiftY * nextOffY) + 'px';
        }
        return;
    }

    if (!editState.dragging && !editState.resizing && editState.perspectiveDraggingNode === null) return;

    const displayedW = DOM.cropSourceImage.clientWidth;
    const displayedH = DOM.cropSourceImage.clientHeight;

    if (editState.perspectiveDraggingNode !== null) {
        const deltaX = e.clientX - editState.startX;
        const deltaY = e.clientY - editState.startY;

        let newX = editState.startLeft + deltaX;
        let newY = editState.startTop + deltaY;

        newX = Math.max(0, Math.min(newX, displayedW));
        newY = Math.max(0, Math.min(newY, displayedH));

        editState.perspectivePoints[editState.perspectiveDraggingNode] = { x: newX, y: newY };
        capturePerspectiveFractions();
        updatePerspectiveUI();
        return;
    }

    if (editState.dragging) {
        const deltaX = e.clientX - editState.startX;
        const deltaY = e.clientY - editState.startY;

        let newLeft = editState.startLeft + deltaX;
        let newTop = editState.startTop + deltaY;

        const boxW = parseInt(DOM.cropBox.style.width);
        const boxH = parseInt(DOM.cropBox.style.height);

        newLeft = Math.max(0, Math.min(newLeft, displayedW - boxW));
        newTop = Math.max(0, Math.min(newTop, displayedH - boxH));

        DOM.cropBox.style.left = newLeft + 'px';
        DOM.cropBox.style.top = newTop + 'px';
        captureCropFractions();
    }

    if (editState.resizing) {
        const deltaX = e.clientX - editState.startX;
        const deltaY = e.clientY - editState.startY;

        let newW = editState.startWidth;
        let newH = editState.startHeight;
        let newL = editState.startLeft;
        let newT = editState.startTop;

        if (editState.resizeNode.includes('r')) {
            newW = editState.startWidth + deltaX;
        } else if (editState.resizeNode.includes('l')) {
            newW = editState.startWidth - deltaX;
            newL = editState.startLeft + deltaX;
        }

        if (editState.resizeNode.includes('b')) {
            newH = editState.startHeight + deltaY;
        } else if (editState.resizeNode.includes('t')) {
            newH = editState.startHeight - deltaY;
            newT = editState.startTop + deltaY;
        }

        if (newW < 30) {
            if (editState.resizeNode.includes('l')) newL -= (30 - newW);
            newW = 30;
        }
        if (newH < 30) {
            if (editState.resizeNode.includes('t')) newT -= (30 - newH);
            newH = 30;
        }

        if (newL < 0) { newW += newL; newL = 0; }
        if (newT < 0) { newH += newT; newT = 0; }
        if (newL + newW > displayedW) newW = displayedW - newL;
        if (newT + newH > displayedH) newH = displayedH - newT;

        if (editState.aspectRatio !== 'free') {
            const ratioParts = editState.aspectRatio.split(':').map(Number);
            const ratio = ratioParts[0] / ratioParts[1];

            newH = newW / ratio;

            if (editState.resizeNode.includes('t')) {
                newT = editState.startTop + (editState.startHeight - newH);
            }

            if (newT + newH > displayedH) {
                newH = displayedH - newT;
                newW = newH * ratio;
                if (editState.resizeNode.includes('l')) {
                    newL = editState.startLeft + (editState.startWidth - newW);
                }
            }

            if (newT < 0) {
                newH = newH + newT;
                newT = 0;
                newW = newH * ratio;
                if (editState.resizeNode.includes('l')) {
                    newL = editState.startLeft + (editState.startWidth - newW);
                }
            }
        }

        DOM.cropBox.style.width = newW + 'px';
        DOM.cropBox.style.height = newH + 'px';
        DOM.cropBox.style.left = newL + 'px';
        DOM.cropBox.style.top = newT + 'px';
        captureCropFractions();
    }
}

function endEditPointer() {
    if (editState.resizing || editState.dragging) {
        captureCropFractions();
        syncResizerUI(true);
    }
    if (editState.perspectiveDraggingNode !== null) {
        capturePerspectiveFractions();
    }
    editState.dragging = false;
    editState.resizing = false;
    editState.resizeNode = null;
    editState.perspectiveDraggingNode = null;
    editState.resizerDragging = false;
}

export function closeEditInterface() {
    ++editPreviewGeneration;
    if (editPreviewTimer !== null) {
        clearTimeout(editPreviewTimer);
        editPreviewTimer = null;
    }
    if (editPreviewObjectUrl) {
        URL.revokeObjectURL(editPreviewObjectUrl);
        editPreviewObjectUrl = null;
    }
    clearEditSessionSource();
    if (DOM.cropSourceImage) {
        DOM.cropSourceImage.onload = null;
        DOM.cropSourceImage.onerror = null;
        DOM.cropSourceImage.style.filter = '';
        DOM.cropSourceImage.removeAttribute('src');
    }
    if (DOM.editModal.contains(document.activeElement) && _lastFocusedBeforeEdit && _lastFocusedBeforeEdit.isConnected) {
        try {
            _lastFocusedBeforeEdit.focus({ preventScroll: true });
        } catch (_) {
            _lastFocusedBeforeEdit.focus();
        }
    }
    _lastFocusedBeforeEdit = null;
    DOM.editModal.setAttribute('aria-hidden', 'true');
    DOM.editModal.style.display = 'none';
    DOM.editModal.classList.remove('fullscreen-mode', 'controls-open', 'is-crop-tab', 'is-stretch-preview');
    if (DOM.resizerFitOverlay) DOM.resizerFitOverlay.style.display = 'none';
    const editSidebar = DOM.editModal.querySelector('.edit-sidebar');
    if (editSidebar) editSidebar.classList.remove('controls-open');
    const mainArea = DOM.editModal.querySelector('.edit-main-area');
    if (mainArea) {
        mainArea.classList.remove('fullscreen-crop');
    }
    if (DOM.toggleFullScreenEdit) {
        const icon = DOM.toggleFullScreenEdit.querySelector('i');
        if (icon) {
            icon.setAttribute('data-lucide', 'maximize');
            if (typeof lucide !== 'undefined') lucide.createIcons({ nodes: [DOM.toggleFullScreenEdit] });
        }
    }
    document.body.style.overflow = '';
    document.documentElement.style.overflow = '';
    editState.index = -1;
}

function applyCropAspectRatio() {
    if (editState.aspectRatio === 'free') return;

    const ratioParts = editState.aspectRatio.split(':').map(Number);
    const ratio = ratioParts[0] / ratioParts[1];

    const displayedW = DOM.cropSourceImage.clientWidth;
    const displayedH = DOM.cropSourceImage.clientHeight;

    let boxW = parseInt(DOM.cropBox.style.width);
    let boxH = boxW / ratio;

    if (parseInt(DOM.cropBox.style.top) + boxH > displayedH) {
        boxH = displayedH - parseInt(DOM.cropBox.style.top);
        boxW = boxH * ratio;
    }

    DOM.cropBox.style.width = Math.round(boxW) + 'px';
    DOM.cropBox.style.height = Math.round(boxH) + 'px';
    captureCropFractions();
    syncResizerUI(true);
}

function getPerspectiveTransform(pts) {
    let dx1 = pts[1].x - pts[2].x;
    let dx2 = pts[3].x - pts[2].x;
    let dx3 = pts[0].x - pts[1].x + pts[2].x - pts[3].x;
    let dy1 = pts[1].y - pts[2].y;
    let dy2 = pts[3].y - pts[2].y;
    let dy3 = pts[0].y - pts[1].y + pts[2].y - pts[3].y;

    let a31 = (dx3 * dy2 - dx2 * dy3) / (dx1 * dy2 - dx2 * dy1);
    let a32 = (dx1 * dy3 - dx3 * dy1) / (dx1 * dy2 - dx2 * dy1);
    let a11 = pts[1].x - pts[0].x + a31 * pts[1].x;
    let a12 = pts[3].x - pts[0].x + a32 * pts[3].x;
    let a13 = pts[0].x;
    let a21 = pts[1].y - pts[0].y + a31 * pts[1].y;
    let a22 = pts[3].y - pts[0].y + a32 * pts[3].y;
    let a23 = pts[0].y;

    return [a11, a12, a13, a21, a22, a23, a31, a32, 1];
}

function applyPerspectiveWarp(srcImg, pts, scaleX, scaleY) {
    const scaledPts = pts.map(p => ({ x: p.x * scaleX, y: p.y * scaleY }));

    const wTop = Math.hypot(scaledPts[1].x - scaledPts[0].x, scaledPts[1].y - scaledPts[0].y);
    const wBot = Math.hypot(scaledPts[2].x - scaledPts[3].x, scaledPts[2].y - scaledPts[3].y);
    const hLeft = Math.hypot(scaledPts[3].x - scaledPts[0].x, scaledPts[3].y - scaledPts[0].y);
    const hRight = Math.hypot(scaledPts[2].x - scaledPts[1].x, scaledPts[2].y - scaledPts[1].y);
    const outW = Math.max(1, Math.round((wTop + wBot) / 2));
    const outH = Math.max(1, Math.round((hLeft + hRight) / 2));

    const srcCanvas = document.createElement('canvas');
    srcCanvas.width = srcImg.width;
    srcCanvas.height = srcImg.height;
    const srcCtx = srcCanvas.getContext('2d', { willReadFrequently: true });
    srcCtx.drawImage(srcImg, 0, 0);
    const srcData = srcCtx.getImageData(0, 0, srcImg.width, srcImg.height).data;
    const srcW = srcImg.width;
    const srcH = srcImg.height;
    srcCanvas.width = 0;
    srcCanvas.height = 0;

    const outCanvas = document.createElement('canvas');
    outCanvas.width = outW;
    outCanvas.height = outH;
    const outCtx = outCanvas.getContext('2d', { willReadFrequently: true });
    const outImgData = outCtx.createImageData(outW, outH);
    const outData = outImgData.data;

    const H = getPerspectiveTransform(scaledPts);

    for (let r = 0; r < outH; r++) {
        const v = r / outH;
        for (let c = 0; c < outW; c++) {
            const u = c / outW;

            const w = H[6] * u + H[7] * v + H[8];
            const x = (H[0] * u + H[1] * v + H[2]) / w;
            const y = (H[3] * u + H[4] * v + H[5]) / w;

            const px = Math.round(x);
            const py = Math.round(y);

            const outIdx = (r * outW + c) * 4;
            if (px >= 0 && px < srcW && py >= 0 && py < srcH) {
                const srcIdx = (py * srcW + px) * 4;
                outData[outIdx] = srcData[srcIdx];
                outData[outIdx + 1] = srcData[srcIdx + 1];
                outData[outIdx + 2] = srcData[srcIdx + 2];
                outData[outIdx + 3] = srcData[srcIdx + 3];
            } else {
                outData[outIdx + 3] = 0;
            }
        }
    }

    outCtx.putImageData(outImgData, 0, 0);
    return outCanvas;
}

export async function applyImageEdits() {
    const index = editState.index;
    const fileObj = STATE.files[index];
    if (!fileObj) return;

    if (DOM.btnApplyEdit) {
        DOM.btnApplyEdit.disabled = true;
        DOM.btnApplyEdit.classList.add('is-processing');
    }

    await new Promise(resolve => requestAnimationFrame(resolve));

    let bakedCanvas = null;
    let finalCanvas = null;

    try {
        const cf = editState.cropFractions || { left: 0, top: 0, width: 1, height: 1 };
        const hasCrop = cf.left > 0.001 || cf.top > 0.001 || cf.width < 0.999 || cf.height < 0.999;
        const hasFilters = editState.filters.brightness !== 100 ||
            editState.filters.contrast !== 100 ||
            editState.filters.grayscale !== 0 ||
            editState.filters.sepia !== 0;
        const hasPixelTransforms = Boolean(
            editState.perspectiveMode ||
            hasCrop ||
            (editState.rotation % 360 !== 0) ||
            editState.flipH ||
            editState.flipV ||
            hasFilters ||
            (editState.resize && editState.resize.dirty)
        );

        if (!fileObj.isEdited && !hasPixelTransforms) {
            fileObj.pageSizeOverride = editState.pageSizeOverride;
            fileObj.marginOverride = editState.marginOverride;
            fileObj.sizeFingerprint = null;
            STATE.compiledCache = null;
            closeEditInterface();
            _onUpdateUIState();
            recalculateEstimatedPDFSize(index);
            return;
        }

        const srcBlob = await getOriginalBlob(fileObj);
        if (!srcBlob) throw new Error('Source image could not be loaded for editing');
        const img = await loadImageElementFromBlob(srcBlob);

        bakedCanvas = bakeTransformedImage(img, 1, true);
        const bakedW = bakedCanvas.width;
        const bakedH = bakedCanvas.height;

        if (DOM.editModal.classList.contains('is-stretch-preview')) {
            DOM.editModal.classList.remove('is-stretch-preview');
            syncCropWorkspaceBounds(true);
        }

        const displayedW = DOM.cropSourceImage.clientWidth || bakedW;
        const displayedH = DOM.cropSourceImage.clientHeight || bakedH;
        const scaleX = bakedW / displayedW;
        const scaleY = bakedH / displayedH;

        if (editState.perspectiveMode) {
            const pts = editState.perspectiveFractions
                ? editState.perspectiveFractions.map(rp => ({ x: rp.x * displayedW, y: rp.y * displayedH }))
                : editState.perspectivePoints;
            finalCanvas = applyPerspectiveWarp(bakedCanvas, pts, scaleX, scaleY);
        } else {
            const cropX = Math.max(0, Math.round(cf.left * bakedW));
            const cropY = Math.max(0, Math.round(cf.top * bakedH));
            const finalW = Math.max(1, Math.min(bakedW - cropX, Math.round(cf.width * bakedW)));
            const finalH = Math.max(1, Math.min(bakedH - cropY, Math.round(cf.height * bakedH)));

            finalCanvas = document.createElement('canvas');
            finalCanvas.width = finalW;
            finalCanvas.height = finalH;
            finalCanvas.getContext('2d', { willReadFrequently: true }).drawImage(
                bakedCanvas, cropX, cropY, finalW, finalH, 0, 0, finalW, finalH
            );
        }

        bakedCanvas.width = 0;
        bakedCanvas.height = 0;
        bakedCanvas = null;

        if (editState.resize && editState.resize.dirty) {
            const { targetW, targetH } = getComputedResizeTarget(finalCanvas.width, finalCanvas.height);
            const useCoverFit = editState.resize.mode === 'px' && !editState.resize.lockAspect && editState.resize.fitMode !== 'stretch';
            const srcRect = useCoverFit
                ? getCoverCropRect(finalCanvas.width, finalCanvas.height, targetW, targetH, editState.resize.fitOffsetX, editState.resize.fitOffsetY)
                : { cutX: 0, cutY: 0, cutW: finalCanvas.width, cutH: finalCanvas.height, needsCut: false };

            if (targetW !== finalCanvas.width || targetH !== finalCanvas.height || srcRect.needsCut) {
                const resizedCanvas = document.createElement('canvas');
                resizedCanvas.width = targetW;
                resizedCanvas.height = targetH;
                const resizedCtx = resizedCanvas.getContext('2d', { willReadFrequently: true });
                resizedCtx.imageSmoothingEnabled = true;
                resizedCtx.imageSmoothingQuality = 'high';
                resizedCtx.drawImage(
                    finalCanvas,
                    srcRect.cutX, srcRect.cutY, srcRect.cutW, srcRect.cutH,
                    0, 0, targetW, targetH
                );
                finalCanvas.width = 0;
                finalCanvas.height = 0;
                finalCanvas = resizedCanvas;
            }
        }

        const finalW = finalCanvas.width;
        const finalH = finalCanvas.height;
        const baseMime = fileObj.originalType || fileObj.type;
        const outputType = baseMime === 'image/png' ? 'image/png' : 'image/jpeg';
        const outputBlob = await new Promise(resolve => {
            finalCanvas.toBlob(resolve, outputType, outputType === 'image/jpeg' ? 0.98 : undefined);
        });
        if (!outputBlob) throw new Error('Could not encode edited image');

        finalCanvas.width = 0;
        finalCanvas.height = 0;
        finalCanvas = null;

        // 1. Invalidate old cached quality results and bitmaps
        if (fileObj._cachedBitmap) {
            try { fileObj._cachedBitmap.close(); } catch (_) { }
            fileObj._cachedBitmap = null;
        }
        clearQualityCacheForFile(fileObj);

        // 2. Store edited output in BlobVault (zero Base64 heap duplication)
        const editedFile = new File([outputBlob], fileObj.name, { type: outputType });
        await setEditedBlob(fileObj, editedFile);

        const nextThumb = await createMicroThumbnail(outputBlob, 160);
        if (fileObj.thumbUrl && fileObj.thumbUrl.startsWith('blob:')) {
            URL.revokeObjectURL(fileObj.thumbUrl);
        }
        if (fileObj.previewUrl && fileObj.previewUrl.startsWith('blob:') && fileObj.previewUrl !== fileObj.originalPreviewUrl) {
            URL.revokeObjectURL(fileObj.previewUrl);
            fileObj.previewUrl = null;
        }

        // 3. Assign updated metadata
        fileObj.isEdited = true;
        fileObj.editCount = (fileObj.editCount || 0) + 1;
        fileObj.type = outputType;
        fileObj.thumbUrl = nextThumb || URL.createObjectURL(outputBlob);
        fileObj.currentBytes = outputBlob.size;
        fileObj.width = finalW;
        fileObj.height = finalH;
        fileObj.sizeText = formatFileSize(outputBlob.size);
        fileObj.exactPdfSize = null;
        fileObj.sizeFingerprint = null;
        fileObj.rotation = editState.rotation;
        fileObj.flipH = editState.flipH;
        fileObj.flipV = editState.flipV;
        fileObj.filters = { ...editState.filters };
        fileObj.pageSizeOverride = editState.pageSizeOverride;
        fileObj.marginOverride = editState.marginOverride;
        if (editState.resize && editState.resize.dirty) {
            fileObj.resize = { ...editState.resize };
        } else {
            delete fileObj.resize;
        }
        STATE.compiledCache = null;

        closeEditInterface();
        _onUpdateUIState();
        recalculateEstimatedPDFSize(index);
    } catch (err) {
        console.error('Apply edits failed:', err);
        showToast('Could not save edits for this image.', { type: 'error' });
    } finally {
        if (bakedCanvas) {
            bakedCanvas.width = 0;
            bakedCanvas.height = 0;
        }
        if (finalCanvas) {
            finalCanvas.width = 0;
            finalCanvas.height = 0;
        }
        if (DOM.btnApplyEdit) {
            DOM.btnApplyEdit.disabled = false;
            DOM.btnApplyEdit.classList.remove('is-processing');
        }
    }
}

export async function resetEdits(index) {
    const fileObj = STATE.files[index];
    if (!fileObj) return;

    try {
        if (fileObj._cachedBitmap) {
            try { fileObj._cachedBitmap.close(); } catch (_) { }
            fileObj._cachedBitmap = null;
        }
        clearQualityCacheForFile(fileObj);
        await clearEditedBlob(fileObj);

        if (fileObj.previewUrl && fileObj.previewUrl.startsWith('blob:') && fileObj.previewUrl !== fileObj.originalPreviewUrl) {
            URL.revokeObjectURL(fileObj.previewUrl);
            fileObj.previewUrl = null;
        }
        if (fileObj.thumbUrl && fileObj.thumbUrl.startsWith('blob:') && fileObj.thumbUrl !== fileObj.originalPreviewUrl) {
            URL.revokeObjectURL(fileObj.thumbUrl);
            fileObj.thumbUrl = null;
        }

        fileObj.isEdited = false;
        fileObj.editCount = 0;
        fileObj.type = fileObj.originalType || fileObj.type;
        fileObj.currentBytes = fileObj.originalBytes;
        fileObj.width = fileObj.originalWidth || fileObj.width;
        fileObj.height = fileObj.originalHeight || fileObj.height;

        const origBlob = await getOriginalBlob(fileObj);
        if (origBlob) {
            if (!fileObj.originalWidth || !fileObj.originalHeight) {
                const dims = await getFastImageDimensions(origBlob);
                if (dims) {
                    fileObj.originalWidth = dims.width;
                    fileObj.originalHeight = dims.height;
                    fileObj.width = dims.width;
                    fileObj.height = dims.height;
                }
            }
            fileObj.thumbUrl = (await createMicroThumbnail(origBlob, 160)) || URL.createObjectURL(origBlob);
        }

        delete fileObj.rotation;
        delete fileObj.flipH;
        delete fileObj.flipV;
        delete fileObj.filters;
        delete fileObj.pageSizeOverride;
        delete fileObj.marginOverride;
        delete fileObj.resize;

        fileObj.exactPdfSize = null;
        fileObj.sizeFingerprint = null;
        fileObj.sizeText = formatFileSize(fileObj.originalBytes);
        STATE.compiledCache = null;

        _onUpdateUIState();
        recalculateEstimatedPDFSize(index);
    } catch (err) {
        console.error('Failed to reset edits:', err);
        showToast('Could not restore original image.', { type: 'error' });
    }
}
