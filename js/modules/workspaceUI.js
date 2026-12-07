/* ==========================================================================
   PicToPDF Workspace Grid, Virtual Layout Preview, Undo Stash & Delegated Card Actions
   ========================================================================== */

import { STATE, DOM, PAGE_PRESETS, MARGIN_SIZES } from './state.js?v=87';
import { blobVault } from './blobVault.js?v=89';
import {
    hasFiles,
    prewarmFileBitmap,
    closeAllCachedBitmaps,
    getCurrentBlob,
    showToast,
    formatFileSize
} from './mediaHelpers.js?v=94';
import {
    updateSizeBadge,
    clearQualityCacheForFile,
    clearAllCompressionCaches,
    processQualityRatio,
    getFileSizeFingerprint,
    debouncedRecalculate,
    recalculateEstimatedPDFSize
} from './compression.js?v=94';
import { terminateAllHeicWorkers } from './heic.js?v=94';
import { closeAllStickyDropdowns } from './pdfExport.js?v=94';

let _listDelegationInitialized = false;
let _scrollbarRafId = 0;
let _touchScrollTimer = null;
let _cardActionHandlers = {
    openEditInterface: () => { },
    downloadSingleImage: () => { },
    downloadSinglePDF: () => { },
    resetEdits: () => { }
};

/**
 * Synchronizes the custom overlay scrollbar thumb geometry and visibility with the image list scroll state.
 */
function syncListOverlayScrollbar() {
    const list = DOM.imageListContainer;
    if (!list) return;
    const pane = list.closest('.unified-files-pane');
    const track = document.getElementById('listOverlayScrollbar');
    const thumb = document.getElementById('listOverlayThumb');
    if (!pane || !track || !thumb) return;

    const scrollHeight = list.scrollHeight;
    const clientHeight = list.clientHeight;
    const maxScroll = scrollHeight - clientHeight;

    if (maxScroll <= 1 || clientHeight <= 0) {
        pane.classList.remove('has-scroll');
        return;
    }

    pane.classList.add('has-scroll');
    const trackHeight = track.clientHeight || clientHeight;
    const thumbHeight = Math.max(28, Math.round((clientHeight / scrollHeight) * trackHeight));
    const maxThumbTop = Math.max(0, trackHeight - thumbHeight);
    const thumbTop = maxThumbTop * (list.scrollTop / maxScroll);

    thumb.style.height = `${thumbHeight}px`;
    thumb.style.transform = `translateY(${thumbTop}px)`;
}

function scheduleListScrollbarSync() {
    if (typeof requestAnimationFrame === 'undefined') return;
    if (_scrollbarRafId) return;
    _scrollbarRafId = requestAnimationFrame(() => {
        _scrollbarRafId = 0;
        syncListOverlayScrollbar();
    });
}

/**
 * Initializes scroll synchronization, resize observation, and pointer drag controls for the overlay scrollbar.
 */
function initListOverlayScrollbar() {
    const list = DOM.imageListContainer;
    if (!list) return;
    const pane = list.closest('.unified-files-pane');
    const track = document.getElementById('listOverlayScrollbar');
    const thumb = document.getElementById('listOverlayThumb');
    if (!pane || !track || !thumb) return;

    let dragState = null;

    list.addEventListener('scroll', () => {
        scheduleListScrollbarSync();
        pane.classList.add('is-scrolling');
        clearTimeout(_touchScrollTimer);
        _touchScrollTimer = setTimeout(() => {
            pane.classList.remove('is-scrolling');
        }, 700);
    }, { passive: true });

    window.addEventListener('resize', scheduleListScrollbarSync, { passive: true });

    if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(scheduleListScrollbarSync);
        ro.observe(list);
    }

    const onDragMove = (e) => {
        if (!dragState || e.pointerId !== dragState.pointerId) return;
        const deltaY = e.clientY - dragState.startY;
        if (dragState.maxThumbTop <= 0) return;
        list.scrollTop = dragState.startScrollTop + (deltaY / dragState.maxThumbTop) * dragState.maxScroll;
    };

    const endDrag = (e) => {
        if (!dragState) return;
        if (e && e.pointerId !== undefined && dragState.pointerId !== e.pointerId) return;
        dragState = null;
        pane.classList.remove('is-dragging');
        window.removeEventListener('pointermove', onDragMove);
        window.removeEventListener('pointerup', endDrag);
        window.removeEventListener('pointercancel', endDrag);
    };

    window.addEventListener('blur', () => endDrag(null));

    thumb.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        const maxScroll = list.scrollHeight - list.clientHeight;
        if (maxScroll <= 1) return;
        const trackHeight = track.clientHeight;
        const thumbHeight = thumb.offsetHeight;
        const maxThumbTop = Math.max(0, trackHeight - thumbHeight);
        if (maxThumbTop <= 0) return;

        e.preventDefault();
        e.stopPropagation();

        dragState = {
            pointerId: e.pointerId,
            startY: e.clientY,
            startScrollTop: list.scrollTop,
            maxScroll,
            maxThumbTop
        };
        pane.classList.add('is-dragging');
        window.addEventListener('pointermove', onDragMove);
        window.addEventListener('pointerup', endDrag);
        window.addEventListener('pointercancel', endDrag);
    });

    track.addEventListener('pointerdown', (e) => {
        if (e.target === thumb || e.button !== 0) return;
        const maxScroll = list.scrollHeight - list.clientHeight;
        if (maxScroll <= 1) return;

        e.preventDefault();
        e.stopPropagation();

        const rect = track.getBoundingClientRect();
        const thumbHeight = thumb.offsetHeight || 28;
        const maxThumbTop = Math.max(1, rect.height - thumbHeight);
        const clickTop = Math.max(0, Math.min(maxThumbTop, e.clientY - rect.top - thumbHeight / 2));
        list.scrollTop = (clickTop / maxThumbTop) * maxScroll;
    });

    scheduleListScrollbarSync();
}

export function initWorkspaceListDelegation(handlers = {}) {
    _cardActionHandlers = { ..._cardActionHandlers, ...handlers };
    if (_listDelegationInitialized || !DOM.imageListContainer) return;
    _listDelegationInitialized = true;
    initListOverlayScrollbar();

    const list = DOM.imageListContainer;

    const getCardContext = (target) => {
        if (!target || typeof target.closest !== 'function') return null;
        const itemNode = target.closest('.image-item-node');
        if (!itemNode) return null;
        const index = parseInt(itemNode.dataset.index, 10);
        if (Number.isNaN(index) || !STATE.files[index]) return null;
        return { itemNode, index, fileObj: STATE.files[index] };
    };

    list.addEventListener('click', (e) => {
        if (e.target.closest('.inline-quality-control')) {
            e.stopPropagation();
            return;
        }
        const actionBtn = e.target.closest('button[data-action]');
        if (actionBtn) {
            if (actionBtn.disabled) return;
            const ctx = getCardContext(actionBtn);
            if (!ctx) return;
            const { index } = ctx;
            switch (actionBtn.dataset.action) {
                case 'edit':
                    _cardActionHandlers.openEditInterface(index);
                    break;
                case 'save-image':
                    _cardActionHandlers.downloadSingleImage(index);
                    break;
                case 'save-pdf':
                    _cardActionHandlers.downloadSinglePDF(index);
                    break;
                case 'reset':
                    _cardActionHandlers.resetEdits(index);
                    break;
                case 'move-up':
                    swapFiles(index, index - 1);
                    break;
                case 'remove':
                    removeFile(index);
                    break;
                case 'move-down':
                    swapFiles(index, index + 1);
                    break;
            }
            return;
        }

        if (e.target.closest('button') || e.target.closest('i') || e.target.closest('input')) return;
        const ctx = getCardContext(e.target);
        if (!ctx || STATE.activePageIdx === ctx.index) return;
        STATE.activePageIdx = ctx.index;
        updateUIState({ activeOnly: true });
    });

    const SLIDER_NAV_KEYS = new Set([
        'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
        'PageUp', 'PageDown', 'Home', 'End'
    ]);
    const pointerSliderSessions = new WeakMap();
    const keySliderGuards = new WeakMap();
    let activePointerSlider = null;

    const restoreSliderCachedSize = (slider, session, { resetValue = false } = {}) => {
        if (!slider || !session) return;
        const ctx = getCardContext(slider);
        if (!ctx) return;
        if (resetValue) {
            slider.value = String(session.startValue);
            ctx.fileObj.quality = session.startValue;
            const badge = ctx.itemNode.querySelector('.inline-quality-badge');
            if (badge) badge.textContent = session.startValue === 100 ? 'Original' : `${session.startValue}%`;
        }
        const currentFp = getFileSizeFingerprint(ctx.fileObj);
        if (session.prevExactPdfSize && session.prevFingerprint === currentFp) {
            ctx.fileObj.exactPdfSize = session.prevExactPdfSize;
            ctx.fileObj.sizeFingerprint = session.prevFingerprint;
            const sizeBadge = ctx.itemNode.querySelector('.individual-pdf-size-badge');
            if (sizeBadge) updateSizeBadge(sizeBadge, 'Size', session.prevExactPdfSize);
            if (DOM.estimatedPdfSize) {
                if (STATE.files.every(f => f.exactPdfSize && f.sizeFingerprint === getFileSizeFingerprint(f))) {
                    const totalBytes = STATE.files.reduce((sum, f) => sum + (f.exactPdfSize || 0), 0);
                    updateSizeBadge(DOM.estimatedPdfSize, 'Total Estimate Size', totalBytes);
                } else {
                    updateSizeBadge(DOM.estimatedPdfSize, 'Total Estimate Size', 'wait');
                }
            }
        } else {
            debouncedRecalculate(ctx.index, 0);
        }
    };

    // ZERO CPU/GPU work on 'input' for 120 FPS buttery smooth sliding on mobile touchscreens and low-spec PCs
    list.addEventListener('input', (e) => {
        const slider = e.target.closest('.inline-quality-slider');
        if (!slider) return;
        const session = pointerSliderSessions.get(slider);
        if (session && session.isTouch && !session.committed) {
            // Keep slider steady until horizontal touch drag is confirmed (prevents accidental jumps while scrolling)
            slider.value = String(session.startValue);
            return;
        }
        if (session) session.inputChanged = true;
        const ctx = getCardContext(slider);
        if (!ctx) return;
        const val = parseInt(slider.value, 10);
        ctx.fileObj.quality = val;
        const badge = ctx.itemNode.querySelector('.inline-quality-badge');
        if (badge) badge.textContent = val === 100 ? 'Original' : `${val}%`;
        ctx.fileObj.exactPdfSize = null;
        ctx.fileObj.sizeFingerprint = null;
        STATE.compiledCache = null;

        const sizeBadge = ctx.itemNode.querySelector('.individual-pdf-size-badge');
        if (sizeBadge) updateSizeBadge(sizeBadge, 'Size', 'wait');
        if (DOM.estimatedPdfSize) updateSizeBadge(DOM.estimatedPdfSize, 'Total Estimate Size', 'wait');
    });

    // Trigger compression on 'change', debouncing held keyboard arrow keys until key release
    list.addEventListener('change', (e) => {
        const slider = e.target.closest('.inline-quality-slider');
        if (!slider) return;
        const session = pointerSliderSessions.get(slider);
        if (session) {
            session.changeFired = true;
            if (session.isTouch && !session.committed) {
                restoreSliderCachedSize(slider, session, { resetValue: true });
                pointerSliderSessions.delete(slider);
                return;
            }
            pointerSliderSessions.delete(slider);
        }
        const ctx = getCardContext(slider);
        const targetIdx = ctx ? ctx.index : parseInt(slider.getAttribute('data-index'), 10);
        const ks = keySliderGuards.get(slider);
        if (ks && ks.active) {
            ks.changed = true;
            ks.targetIndex = targetIdx;
            // Hold off heavy Canvas re-encoding while arrow key repeat is in flight; keyup flushes at 0ms
            debouncedRecalculate(targetIdx, 600);
            return;
        }
        syncGlobalQualityDropdown();
        debouncedRecalculate(targetIdx, 0);
    });

    const handleSliderPrewarm = (e) => {
        const slider = e.target.closest('.inline-quality-slider');
        if (!slider) return;
        const ctx = getCardContext(slider);
        if (ctx) prewarmFileBitmap(ctx.fileObj);
    };
    list.addEventListener('pointerover', handleSliderPrewarm);
    list.addEventListener('focusin', handleSliderPrewarm);
    list.addEventListener('touchstart', handleSliderPrewarm, { passive: true });
    list.addEventListener('pointerdown', (e) => {
        const slider = e.target.closest('.inline-quality-slider');
        if (!slider) return;
        const ctx = getCardContext(slider);
        if (!ctx) return;
        activePointerSlider = slider;
        pointerSliderSessions.set(slider, {
            pointerId: e.pointerId,
            isTouch: e.pointerType === 'touch',
            startValue: ctx.fileObj.quality || 100,
            prevExactPdfSize: ctx.fileObj.exactPdfSize || null,
            prevFingerprint: ctx.fileObj.sizeFingerprint || null,
            startX: e.clientX,
            startY: e.clientY,
            committed: e.pointerType !== 'touch',
            aborted: false,
            inputChanged: false,
            changeFired: false
        });
        ctx.itemNode.draggable = false;
        prewarmFileBitmap(ctx.fileObj);
    });
    list.addEventListener('pointermove', (e) => {
        const slider = e.target.closest('.inline-quality-slider');
        if (!slider) return;
        const session = pointerSliderSessions.get(slider);
        if (!session || !session.isTouch || session.aborted || session.committed) return;
        if (session.pointerId !== e.pointerId) return;
        const dx = Math.abs(e.clientX - session.startX);
        const dy = Math.abs(e.clientY - session.startY);
        if (dy >= 8 && dy > dx) {
            session.aborted = true;
            restoreSliderCachedSize(slider, session, { resetValue: true });
        } else if (dx >= 6 && dx >= dy) {
            session.committed = true;
        }
    });
    const finishPointerSliderGesture = (slider, cancelled = false) => {
        if (!slider) return;
        if (activePointerSlider === slider) activePointerSlider = null;
        const item = slider.closest('.image-item-node');
        if (item) item.draggable = true;

        const session = pointerSliderSessions.get(slider);
        if (!session) return;
        if (cancelled || (session.isTouch && !session.committed)) {
            restoreSliderCachedSize(slider, session, { resetValue: true });
            setTimeout(() => {
                if (pointerSliderSessions.get(slider) === session) {
                    pointerSliderSessions.delete(slider);
                }
            }, 0);
            return;
        }

        // Recover immediately if user dragged away and dropped back onto the exact starting value (native 'change' does not fire)
        setTimeout(() => {
            if (pointerSliderSessions.get(slider) !== session) return;
            pointerSliderSessions.delete(slider);
            if (!session.changeFired && session.inputChanged) {
                restoreSliderCachedSize(slider, session, { resetValue: false });
            }
        }, 0);
    };
    list.addEventListener('pointerup', (e) => {
        finishPointerSliderGesture(e.target.closest('.inline-quality-slider') || activePointerSlider, false);
    });
    list.addEventListener('pointercancel', (e) => {
        finishPointerSliderGesture(e.target.closest('.inline-quality-slider') || activePointerSlider, true);
    });
    list.addEventListener('pointerout', (e) => {
        const slider = e.target.closest('.inline-quality-slider');
        if (!slider) return;
        const item = slider.closest('.image-item-node');
        if (item) item.draggable = true;
    });
    list.addEventListener('touchend', (e) => {
        finishPointerSliderGesture(e.target.closest('.inline-quality-slider') || activePointerSlider, false);
    }, { passive: true });
    if (typeof window !== 'undefined') {
        window.addEventListener('pointerup', () => {
            if (activePointerSlider) finishPointerSliderGesture(activePointerSlider, false);
        });
        window.addEventListener('pointercancel', () => {
            if (activePointerSlider) finishPointerSliderGesture(activePointerSlider, true);
        });
    }

    const flushKeyboardSlider = (slider) => {
        const ks = keySliderGuards.get(slider);
        if (!ks || !ks.active) return;
        ks.active = false;
        const ctx = getCardContext(slider);
        const idx = ctx ? ctx.index : ks.targetIndex;
        if (ks.changed || (ctx && !ctx.fileObj.exactPdfSize)) {
            ks.changed = false;
            syncGlobalQualityDropdown();
            debouncedRecalculate(idx, 0);
        }
    };
    list.addEventListener('keydown', (e) => {
        const slider = e.target.closest('.inline-quality-slider');
        if (!slider || !SLIDER_NAV_KEYS.has(e.key)) return;
        const ctx = getCardContext(slider);
        let ks = keySliderGuards.get(slider);
        if (!ks) {
            ks = { active: false, changed: false, targetIndex: null };
            keySliderGuards.set(slider, ks);
        }
        ks.active = true;
        ks.targetIndex = ctx ? ctx.index : parseInt(slider.getAttribute('data-index'), 10);
    });
    list.addEventListener('keyup', (e) => {
        const slider = e.target.closest('.inline-quality-slider');
        if (!slider || !SLIDER_NAV_KEYS.has(e.key)) return;
        flushKeyboardSlider(slider);
    });
    list.addEventListener('focusout', (e) => {
        const slider = e.target.closest('.inline-quality-slider');
        if (!slider) return;
        flushKeyboardSlider(slider);
    });

    // Delegated card drag-and-drop sorting
    list.addEventListener('dragstart', (e) => {
        const ctx = getCardContext(e.target);
        if (!ctx) return;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(ctx.index));
        ctx.itemNode.classList.add('dragging');
        setTimeout(() => { ctx.itemNode.style.opacity = '0.4'; }, 0);
    });

    list.addEventListener('dragend', (e) => {
        const item = e.target.closest('.image-item-node');
        if (item) {
            item.classList.remove('dragging');
            item.style.opacity = '1';
        }
        list.querySelectorAll('.image-item-node').forEach(node => {
            node.classList.remove('drag-over-top', 'drag-over-bottom');
        });
    });

    list.addEventListener('dragover', (e) => {
        if (e.dataTransfer && hasFiles(e.dataTransfer.types)) return;
        const item = e.target.closest('.image-item-node');
        if (!item) return;

        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        const rect = item.getBoundingClientRect();
        const relY = e.clientY - rect.top;
        item.classList.toggle('drag-over-top', relY < rect.height / 2);
        item.classList.toggle('drag-over-bottom', relY >= rect.height / 2);
    });

    list.addEventListener('dragleave', (e) => {
        const item = e.target.closest('.image-item-node');
        if (!item) return;
        if (e.relatedTarget && item.contains(e.relatedTarget)) return;
        item.classList.remove('drag-over-top', 'drag-over-bottom');
    });

    list.addEventListener('drop', (e) => {
        const item = e.target.closest('.image-item-node');
        if (!item) return;
        if (e.dataTransfer && hasFiles(e.dataTransfer.types)) {
            item.classList.remove('drag-over-top', 'drag-over-bottom');
            return;
        }

        e.stopPropagation();
        e.preventDefault();

        const dragIndex = parseInt(e.dataTransfer.getData('text/plain'), 10);
        const dropIndex = parseInt(item.dataset.index, 10);
        item.classList.remove('drag-over-top', 'drag-over-bottom');

        if (Number.isNaN(dragIndex) || Number.isNaN(dropIndex) || dragIndex === dropIndex) return;

        const movedItem = STATE.files.splice(dragIndex, 1)[0];
        if (!movedItem) return;

        const rect = item.getBoundingClientRect();
        const relY = e.clientY - rect.top;
        let finalIndex = dropIndex;
        if (dragIndex < dropIndex) {
            finalIndex = relY < rect.height / 2 ? dropIndex - 1 : dropIndex;
        } else {
            finalIndex = relY < rect.height / 2 ? dropIndex : dropIndex + 1;
        }

        STATE.files.splice(finalIndex, 0, movedItem);
        if (STATE.activePageIdx === dragIndex) {
            STATE.activePageIdx = finalIndex;
        } else if (STATE.activePageIdx > dragIndex && STATE.activePageIdx <= finalIndex) {
            STATE.activePageIdx--;
        } else if (STATE.activePageIdx < dragIndex && STATE.activePageIdx >= finalIndex) {
            STATE.activePageIdx++;
        }

        updateUIState();
    });
}

export function setMobileActiveTab(tabName) {
    const isPreview = tabName === 'preview';
    if (DOM.imageListCard) {
        DOM.imageListCard.setAttribute('data-active-tab', isPreview ? 'preview' : 'files');
    }
    const tabBtnFiles = document.getElementById('tabBtnFiles');
    const tabBtnPreview = document.getElementById('tabBtnPreview');
    if (tabBtnFiles) {
        tabBtnFiles.classList.toggle('active', !isPreview);
        tabBtnFiles.setAttribute('aria-selected', isPreview ? 'false' : 'true');
    }
    if (tabBtnPreview) {
        tabBtnPreview.classList.toggle('active', isPreview);
        tabBtnPreview.setAttribute('aria-selected', isPreview ? 'true' : 'false');
    }
    if (!isPreview) {
        scheduleListScrollbarSync();
    }
}


export function syncGlobalQualityDropdown() {
    if (!DOM.globalQuality) return;
    if (STATE.files.length === 0) {
        DOM.globalQuality.value = STATE.settings.batchQuality || '100';
        return;
    }
    const firstQ = STATE.files[0].quality || 100;
    const allSame = STATE.files.every(f => (f.quality || 100) === firstQ);
    const presets = new Set([100, 85, 70, 50]);
    if (allSame && presets.has(firstQ)) {
        DOM.globalQuality.value = String(firstQ);
        STATE.settings.batchQuality = String(firstQ);
    } else {
        DOM.globalQuality.value = 'custom';
        STATE.settings.batchQuality = 'custom';
    }
}


export function revokeFileObjectUrls(fileObj) {
    if (!fileObj) return;
    if (fileObj._cachedBitmap) {
        try { fileObj._cachedBitmap.close(); } catch (_) { }
        fileObj._cachedBitmap = null;
    }
    clearQualityCacheForFile(fileObj);
    if (fileObj.previewUrl && fileObj.previewUrl.startsWith('blob:')) {
        URL.revokeObjectURL(fileObj.previewUrl);
        fileObj.previewUrl = null;
    }
    if (fileObj.originalPreviewUrl && fileObj.originalPreviewUrl.startsWith('blob:') && fileObj.originalPreviewUrl !== fileObj.previewUrl) {
        URL.revokeObjectURL(fileObj.originalPreviewUrl);
        fileObj.originalPreviewUrl = null;
    }
    if (fileObj.thumbUrl && fileObj.thumbUrl.startsWith('blob:') && fileObj.thumbUrl !== fileObj.previewUrl) {
        URL.revokeObjectURL(fileObj.thumbUrl);
        fileObj.thumbUrl = null;
    }
    if (fileObj._origBlobKey) {
        blobVault.delete(fileObj._origBlobKey);
        fileObj._origBlobKey = null;
    }
    if (fileObj._curBlobKey) {
        blobVault.delete(fileObj._curBlobKey);
        fileObj._curBlobKey = null;
    }
    fileObj._originalFileRef = null;
    fileObj._currentFileRef = null;
    fileObj.file = null;
    fileObj.originalFile = null;
}

let _undoStash = null;

export function flushUndoStash() {
    if (!_undoStash) return;
    if (_undoStash.timer) clearTimeout(_undoStash.timer);
    _undoStash.entries.forEach(entry => revokeFileObjectUrls(entry.fileObj));
    _undoStash = null;
}

export function stashRemovedFiles(entries, prevActiveIdx, label) {
    flushUndoStash();
    const timer = setTimeout(() => {
        flushUndoStash();
    }, 7000);
    _undoStash = { entries, prevActiveIdx, timer };
    showToast(label, {
        type: 'info',
        actionLabel: 'Undo',
        duration: 6500,
        onAction: () => {
            if (!_undoStash) return;
            if (_undoStash.timer) clearTimeout(_undoStash.timer);
            const sorted = [..._undoStash.entries].sort((a, b) => a.index - b.index);
            sorted.forEach(entry => {
                const insertAt = Math.max(0, Math.min(entry.index, STATE.files.length));
                STATE.files.splice(insertAt, 0, entry.fileObj);
            });
            STATE.activePageIdx = Math.max(0, Math.min(_undoStash.prevActiveIdx, STATE.files.length - 1));
            _undoStash = null;
            STATE.compiledCache = null;
            updateUIState();
            recalculateEstimatedPDFSize();
            showToast('Restored removed items', { type: 'success' });
        }
    });
}

export function clearAllFiles() {
    if (STATE.files.length === 0) return;
    const entries = STATE.files.map((fileObj, index) => ({ index, fileObj }));
    const prevActive = STATE.activePageIdx;
    STATE.files = [];
    STATE.activePageIdx = 0;
    STATE.compiledCache = null;
    updateUIState();
    stashRemovedFiles(entries, prevActive, `Cleared ${entries.length} item${entries.length > 1 ? 's' : ''}`);
}

/* ==========================================================================
   UI Redrawing & Canvas Generation
   ========================================================================== */
export function updateActiveCardHighlight() {
    if (!DOM.imageListContainer) return;
    const nodes = DOM.imageListContainer.querySelectorAll('.image-item-node');
    nodes.forEach((node) => {
        const idx = parseInt(node.dataset.index, 10);
        node.classList.toggle('is-active', idx === STATE.activePageIdx);
    });
}

export function updateUIState(options = {}) {
    const { activeOnly = false } = options;
    const fileCount = STATE.files.length;
    if (typeof document !== 'undefined' && document.body) {
        document.body.classList.toggle('has-workspace', fileCount > 0);
    }
    if (DOM.fileCount) DOM.fileCount.textContent = fileCount;
    const desktopCount = document.getElementById('desktopFileCount');
    if (desktopCount) desktopCount.textContent = fileCount;

    if (DOM.btnReverseOrder) DOM.btnReverseOrder.disabled = !(fileCount > 1 && !STATE.compiling);

    if (fileCount === 0) {
        if (DOM.emptyStateHero) {
            DOM.emptyStateHero.style.display = 'flex';
        }
        if (DOM.imageListCard) {
            DOM.imageListCard.style.display = 'none';
        }
        setMobileActiveTab('files');

        if (DOM.btnStickyExportPdf) DOM.btnStickyExportPdf.disabled = true;
        if (DOM.btnStickySaveImages) DOM.btnStickySaveImages.disabled = true;
        if (DOM.bottomStickyBar) DOM.bottomStickyBar.classList.add('is-empty');
        closeAllStickyDropdowns();

        DOM.previewPlaceholder.style.display = 'flex';
        const existingSheet = DOM.virtualPreviewCanvas.querySelector('.virtual-pdf-sheet');
        if (existingSheet) existingSheet.remove();
        revokeActiveLayoutPreviewUrl();

        DOM.previewPagination.style.display = 'none';

        if (DOM.sizeIndicatorGroup) {
            DOM.sizeIndicatorGroup.style.display = 'none';
        }
    } else {
        if (DOM.emptyStateHero) {
            DOM.emptyStateHero.style.display = 'none';
        }
        DOM.imageListCard.style.display = 'flex';
        DOM.previewPlaceholder.style.display = 'none';

        if (!STATE.compiling) {
            if (DOM.btnStickyExportPdf) DOM.btnStickyExportPdf.disabled = false;
            if (DOM.btnStickySaveImages) DOM.btnStickySaveImages.disabled = false;
        }
        if (DOM.bottomStickyBar) DOM.bottomStickyBar.classList.remove('is-empty');

        if (STATE.activePageIdx >= fileCount) {
            STATE.activePageIdx = fileCount - 1;
        }
        if (STATE.activePageIdx < 0) {
            STATE.activePageIdx = 0;
        }

        if (activeOnly) {
            updateActiveCardHighlight();
            renderVirtualLayoutPreview();
            return;
        }

        recalculateEstimatedPDFSize();
        renderUploadedGrid();
        renderVirtualLayoutPreview();
    }
    syncGlobalQualityDropdown();
}

function isFileEdited(fileObj) {
    return Boolean(
        fileObj.isEdited ||
        fileObj.editCount ||
        fileObj.filters ||
        fileObj.rotation ||
        fileObj.flipH ||
        fileObj.flipV ||
        (fileObj.pageSizeOverride && fileObj.pageSizeOverride !== 'global') ||
        (fileObj.marginOverride && fileObj.marginOverride !== 'global') ||
        (fileObj.resize && fileObj.resize.dirty)
    );
}

function createImageCardElement(key) {
    const item = document.createElement('div');
    item.className = 'image-item-node animate-fade-in-up';
    item.setAttribute('draggable', 'true');
    item.dataset.fileId = key;

    item.innerHTML = `
        <div class="node-content-body">
            <div class="node-header">
                <img src="" alt="" class="node-thumbnail" loading="lazy" decoding="async">
                <div class="node-details">
                    <div class="node-title-row">
                        <h4><span class="node-order" title="Upload order">1</span><span class="node-name-text"></span></h4>
                    </div>
                    <div class="node-meta">
                        <span class="badge-dim"></span>
                        <span class="meta-divider"></span>
                        <span class="meta-text" title="Original File Size"></span>
                        <span class="meta-divider"></span>
                        <span class="badge individual-pdf-size-badge" data-index="0" title="Estimated PDF size for this page">
                            <span class="size-label">Size:</span>
                            <span class="size-number">0</span>
                            <span class="size-unit">KB</span>
                        </span>
                    </div>
                </div>
            </div>
            
            <div class="node-actions-row">
                <div class="inline-quality-control">
                    <span class="inline-quality-label">Quality:</span>
                    <input type="range" class="inline-quality-slider" data-index="0" min="10" max="100" value="100">
                    <span class="badge inline-quality-badge" data-index="0">Original</span>
                </div>
                
                <div class="node-action-buttons">
                    <button type="button" class="btn btn-secondary btn-crop-node" data-action="edit">
                        <i data-lucide="sliders"></i> Edit
                    </button>
                    <button type="button" class="btn btn-secondary btn-crop-node" data-action="save-image" title="Save page as image file">
                        <i data-lucide="image"></i> Save Image
                    </button>
                    <button type="button" class="btn btn-secondary btn-crop-node btn-save-pdf-node" data-action="save-pdf" title="Save page as PDF file">
                        <i data-lucide="file-text"></i> Save PDF
                    </button>
                </div>
            </div>
        </div>

        <div class="node-controls">
            <button type="button" class="btn-circle" title="Move Up" aria-label="Move page up" data-action="move-up">
                <i data-lucide="chevron-up"></i>
            </button>
            <button type="button" class="btn-circle btn-circle-delete" title="Remove image" aria-label="Remove page" data-action="remove">
                <i data-lucide="trash-2"></i>
            </button>
            <button type="button" class="btn-circle" title="Move Down" aria-label="Move page down" data-action="move-down">
                <i data-lucide="chevron-down"></i>
            </button>
        </div>
    `;
    return item;
}

function syncImageCardElement(item, fileObj, index, totalCount) {
    item.dataset.index = index;
    item.classList.toggle('is-active', index === STATE.activePageIdx);

    const isEdited = isFileEdited(fileObj);
    const thumbSrc = fileObj.thumbUrl || fileObj.previewUrl || fileObj.dataUrl || '';
    const thumbImg = item.querySelector('.node-thumbnail');
    if (thumbImg) {
        if (thumbImg.getAttribute('src') !== thumbSrc) thumbImg.src = thumbSrc;
        if (thumbImg.alt !== fileObj.name) thumbImg.alt = fileObj.name;
    }

    const orderEl = item.querySelector('.node-order');
    const orderStr = String(index + 1);
    if (orderEl && orderEl.textContent !== orderStr) orderEl.textContent = orderStr;

    const nameEl = item.querySelector('.node-name-text');
    if (nameEl && nameEl.textContent !== fileObj.name) nameEl.textContent = fileObj.name;

    const titleRow = item.querySelector('.node-title-row');
    if (titleRow) {
        const existingBadge = titleRow.querySelector('.cropped-badge');
        if (isEdited && !existingBadge) {
            const b = document.createElement('span');
            b.className = 'badge cropped-badge';
            b.textContent = 'Edited';
            titleRow.appendChild(b);
        } else if (!isEdited && existingBadge) {
            existingBadge.remove();
        }
    }

    const dimEl = item.querySelector('.badge-dim');
    const dimStr = `${fileObj.width} x ${fileObj.height} px`;
    if (dimEl && dimEl.textContent !== dimStr) dimEl.textContent = dimStr;

    const metaEl = item.querySelector('.meta-text');
    if (metaEl && metaEl.textContent !== fileObj.sizeText) metaEl.textContent = fileObj.sizeText;

    const sizeBadge = item.querySelector('.individual-pdf-size-badge');
    if (sizeBadge) {
        sizeBadge.setAttribute('data-index', String(index));
        const sizeIsCurrent = fileObj.exactPdfSize &&
            fileObj.sizeFingerprint === getFileSizeFingerprint(fileObj);
        if (sizeIsCurrent) {
            updateSizeBadge(sizeBadge, 'Size', fileObj.exactPdfSize, { animate: false });
        } else {
            updateSizeBadge(sizeBadge, 'Size', 'wait', { animate: false });
        }
    }

    const currentQuality = fileObj.quality || 100;
    const qualityLabel = currentQuality === 100 ? 'Original' : `${currentQuality}%`;
    const slider = item.querySelector('.inline-quality-slider');
    if (slider) {
        slider.setAttribute('data-index', String(index));
        slider.setAttribute('aria-label', `Compression quality for ${fileObj.name}`);
        if (Number(slider.value) !== currentQuality) slider.value = currentQuality;
    }
    const qBadge = item.querySelector('.inline-quality-badge');
    if (qBadge) {
        qBadge.setAttribute('data-index', String(index));
        if (qBadge.textContent !== qualityLabel) qBadge.textContent = qualityLabel;
    }

    const actionBtns = item.querySelector('.node-action-buttons');
    if (actionBtns) {
        const existingReset = actionBtns.querySelector('.btn-crop-node-reset');
        if (isEdited && !existingReset) {
            const resetBtn = document.createElement('button');
            resetBtn.type = 'button';
            resetBtn.className = 'btn-circle btn-crop-node-reset';
            resetBtn.dataset.action = 'reset';
            resetBtn.title = 'Reset edits';
            resetBtn.setAttribute('aria-label', `Reset edits for ${fileObj.name}`);
            resetBtn.innerHTML = '<i data-lucide="rotate-ccw"></i>';
            actionBtns.appendChild(resetBtn);
            if (typeof lucide !== 'undefined') lucide.createIcons({ nodes: [resetBtn] });
        } else if (!isEdited && existingReset) {
            existingReset.remove();
        }
    }

    const moveUp = item.querySelector('button[data-action="move-up"]');
    const moveDown = item.querySelector('button[data-action="move-down"]');
    if (moveUp) moveUp.disabled = (index === 0);
    if (moveDown) moveDown.disabled = (index === totalCount - 1);
}

export function renderUploadedGrid() {
    const list = DOM.imageListContainer;
    if (!list) return;

    const existingByKey = new Map();
    Array.from(list.children).forEach(child => {
        if (child.dataset && child.dataset.fileId) {
            existingByKey.set(child.dataset.fileId, child);
        }
    });

    const total = STATE.files.length;
    const activeKeys = new Set();
    const desiredNodes = [];
    const newNodes = [];

    STATE.files.forEach((fileObj, index) => {
        const key = fileObj.id !== undefined ? String(fileObj.id) : `idx-${index}`;
        activeKeys.add(key);

        let item = existingByKey.get(key);
        if (!item) {
            item = createImageCardElement(key);
            item.style.animationDelay = `${Math.min(index * 0.02, 0.3)}s`;
            newNodes.push(item);
        }
        syncImageCardElement(item, fileObj, index, total);
        desiredNodes.push(item);
    });

    existingByKey.forEach((node, key) => {
        if (!activeKeys.has(key)) node.remove();
    });

    let appendStart = -1;
    const childCount = list.children.length;
    if (desiredNodes.length > childCount) {
        let existingPrefixMatch = true;
        for (let i = 0; i < childCount; i++) {
            if (list.children[i] !== desiredNodes[i]) {
                existingPrefixMatch = false;
                break;
            }
        }
        if (existingPrefixMatch) {
            appendStart = childCount;
        }
    }

    if (appendStart !== -1 && appendStart < desiredNodes.length && typeof document.createDocumentFragment === 'function') {
        const frag = document.createDocumentFragment();
        for (let i = appendStart; i < desiredNodes.length; i++) {
            frag.appendChild(desiredNodes[i]);
        }
        list.appendChild(frag);
    } else {
        desiredNodes.forEach((item, index) => {
            const currentAtIdx = list.children[index];
            if (currentAtIdx !== item) {
                list.insertBefore(item, currentAtIdx || null);
            }
        });
    }

    if (newNodes.length > 0 && typeof lucide !== 'undefined') {
        lucide.createIcons({ nodes: newNodes });
    }
    scheduleListScrollbarSync();
}

export function reverseFilesOrder() {
    if (STATE.files.length < 2) return;
    const activeId = STATE.files[STATE.activePageIdx]?.id;
    STATE.files.reverse();
    if (activeId !== undefined) {
        const nextIdx = STATE.files.findIndex(f => f.id === activeId);
        if (nextIdx !== -1) STATE.activePageIdx = nextIdx;
    }
    STATE.compiledCache = null;
    updateUIState();
    showToast('Reversed page order', { type: 'info' });
}

export function swapFiles(idxA, idxB) {
    const temp = STATE.files[idxA];
    STATE.files[idxA] = STATE.files[idxB];
    STATE.files[idxB] = temp;

    if (STATE.activePageIdx === idxA) {
        STATE.activePageIdx = idxB;
    } else if (STATE.activePageIdx === idxB) {
        STATE.activePageIdx = idxA;
    }

    updateUIState();
}

export function removeFile(index) {
    const fileObj = STATE.files[index];
    if (!fileObj) return;
    const prevActive = STATE.activePageIdx;
    const removed = STATE.files.splice(index, 1)[0];
    if (STATE.activePageIdx >= STATE.files.length) {
        STATE.activePageIdx = Math.max(0, STATE.files.length - 1);
    }
    STATE.compiledCache = null;
    updateUIState();
    stashRemovedFiles([{ index, fileObj: removed }], prevActive, `Removed "${removed.name}"`);
}

let _activeLayoutPreview = { key: null, url: null };
let _previewRenderGen = 0;

export function revokeActiveLayoutPreviewUrl() {
    if (_activeLayoutPreview.url && _activeLayoutPreview.url.startsWith('blob:')) {
        URL.revokeObjectURL(_activeLayoutPreview.url);
    }
    _activeLayoutPreview.key = null;
    _activeLayoutPreview.url = null;
}

export function renderVirtualLayoutPreview() {
    const existingSheet = DOM.virtualPreviewCanvas.querySelector('.virtual-pdf-sheet');
    const activeFile = STATE.files[STATE.activePageIdx];
    if (!activeFile) {
        if (existingSheet) existingSheet.remove();
        revokeActiveLayoutPreviewUrl();
        return;
    }

    const previewKey = `${activeFile.id}:${activeFile.editCount || 0}`;
    const reuseSheet = Boolean(existingSheet && existingSheet.dataset.previewKey === previewKey);
    const sheet = reuseSheet ? existingSheet : document.createElement('div');
    if (!reuseSheet) {
        if (existingSheet) existingSheet.remove();
        sheet.className = 'virtual-pdf-sheet';
        sheet.dataset.previewKey = previewKey;
    }

    let pageW = 1;
    let pageH = 1.414;

    const usedPageSize = (activeFile.pageSizeOverride && activeFile.pageSizeOverride !== 'global') ? activeFile.pageSizeOverride : STATE.settings.pageSize;
    const usedMargin = (activeFile.marginOverride && activeFile.marginOverride !== 'global') ? activeFile.marginOverride : STATE.settings.margin;

    if (usedPageSize === 'original') {
        pageW = activeFile.width;
        pageH = activeFile.height;
    } else {
        const preset = PAGE_PRESETS[usedPageSize];
        let orient = STATE.settings.orientation;

        if (orient === 'auto') {
            orient = activeFile.width >= activeFile.height ? 'landscape' : 'portrait';
        }

        if (orient === 'portrait') {
            pageW = preset.width;
            pageH = preset.height;
        } else {
            pageW = preset.height;
            pageH = preset.width;
        }
    }

    sheet.style.aspectRatio = `${pageW} / ${pageH}`;

    let marginPercent = 0;
    if (usedMargin === 'thin') {
        marginPercent = 5;
    } else if (usedMargin === 'normal') {
        marginPercent = 10;
    }

    sheet.style.setProperty('--guide-margin', `${marginPercent}%`);
    sheet.style.padding = `${marginPercent}%`;

    const existingGuide = sheet.querySelector('.virtual-margin-guide');
    if (marginPercent > 0) {
        if (!existingGuide) {
            const guide = document.createElement('div');
            guide.className = 'virtual-margin-guide';
            sheet.appendChild(guide);
        }
    } else if (existingGuide) {
        existingGuide.remove();
    }

    let imgElement = sheet.querySelector('.virtual-sheet-image');
    if (!imgElement) {
        const gen = ++_previewRenderGen;
        imgElement = document.createElement('img');
        imgElement.className = 'virtual-sheet-image';
        imgElement.decoding = 'async';
        imgElement.alt = activeFile.name || 'PDF page preview';

        if (_activeLayoutPreview.key === previewKey && _activeLayoutPreview.url) {
            imgElement.src = _activeLayoutPreview.url;
        } else {
            if (activeFile.thumbUrl) {
                imgElement.src = activeFile.thumbUrl;
            }
            getCurrentBlob(activeFile).then((blob) => {
                if (!blob || gen !== _previewRenderGen) return;
                const freshUrl = URL.createObjectURL(blob);
                revokeActiveLayoutPreviewUrl();
                _activeLayoutPreview = { key: previewKey, url: freshUrl };
                if (imgElement.isConnected) {
                    imgElement.src = freshUrl;
                }
            }).catch(() => { });
        }
        sheet.appendChild(imgElement);
    }

    if (usedPageSize === 'original') {
        imgElement.style.objectFit = 'fill';
    } else {
        const fitting = STATE.settings.imageFitting;
        if (fitting === 'fit') {
            imgElement.style.objectFit = 'contain';
        } else if (fitting === 'fill') {
            imgElement.style.objectFit = 'cover';
        } else {
            imgElement.style.objectFit = 'fill';
        }
    }

    const isFullBleed = marginPercent === 0 && (
        usedPageSize === 'original' ||
        STATE.settings.imageFitting === 'fill' ||
        STATE.settings.imageFitting === 'stretch'
    );
    sheet.classList.toggle('is-full-bleed', isFullBleed);

    const watermarkStr = (STATE.settings.watermarkText || '').trim();
    const existingWatermark = sheet.querySelector('.virtual-watermark-overlay');
    if (watermarkStr) {
        if (existingWatermark) {
            if (existingWatermark.textContent !== watermarkStr) {
                existingWatermark.textContent = watermarkStr;
            }
        } else {
            const watermarkEl = document.createElement('div');
            watermarkEl.className = 'virtual-watermark-overlay';
            watermarkEl.textContent = watermarkStr;
            sheet.appendChild(watermarkEl);
        }
    } else if (existingWatermark) {
        existingWatermark.remove();
    }

    if (!reuseSheet) {
        DOM.virtualPreviewCanvas.appendChild(sheet);
    }

    if (STATE.files.length > 1) {
        DOM.previewPagination.style.display = 'flex';
        DOM.currentPreviewPage.textContent = STATE.activePageIdx + 1;
        DOM.totalPreviewPages.textContent = STATE.files.length;
    } else {
        DOM.previewPagination.style.display = 'none';
    }
}

export function navigatePreview(dir) {
    if (STATE.files.length === 0) return;
    STATE.activePageIdx = Math.max(0, Math.min(STATE.files.length - 1, STATE.activePageIdx + dir));
    updateUIState({ activeOnly: true });
}

export function cleanupWorkspaceMemoryOnExit() {
    flushUndoStash();
    for (let i = 0; i < STATE.files.length; i++) {
        revokeFileObjectUrls(STATE.files[i]);
    }
    STATE.files = [];
    STATE.activePageIdx = 0;
    STATE.compiledCache = null;
    revokeActiveLayoutPreviewUrl();
    clearAllCompressionCaches();
    terminateAllHeicWorkers();
    blobVault.clearSessionOnExit();
}

