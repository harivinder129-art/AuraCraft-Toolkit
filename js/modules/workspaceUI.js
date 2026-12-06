/* ==========================================================================
   PicToPDF Workspace Grid, Virtual Layout Preview, Undo Stash & Delegated Card Actions
   ========================================================================== */

import { STATE, DOM, PAGE_PRESETS, MARGIN_SIZES } from './state.js?v=87';
import { blobVault } from './blobVault.js?v=86';
import {
    hasFiles,
    prewarmFileBitmap,
    closeAllCachedBitmaps,
    getCurrentBlob,
    showToast,
    formatFileSize
} from './mediaHelpers.js?v=92';
import {
    updateSizeBadge,
    clearQualityCacheForFile,
    processQualityRatio,
    getFileSizeFingerprint,
    debouncedRecalculate,
    recalculateEstimatedPDFSize
} from './compression.js?v=92';
import { closeAllStickyDropdowns } from './pdfExport.js?v=92';

let _listDelegationInitialized = false;
let _cardActionHandlers = {
    openEditInterface: () => { },
    downloadSingleImage: () => { },
    downloadSinglePDF: () => { },
    resetEdits: () => { }
};

export function initWorkspaceListDelegation(handlers = {}) {
    _cardActionHandlers = { ..._cardActionHandlers, ...handlers };
    if (_listDelegationInitialized || !DOM.imageListContainer) return;
    _listDelegationInitialized = true;

    DOM.imageListContainer.addEventListener('click', (e) => {
        const actionBtn = e.target.closest('button[data-action]');
        if (!actionBtn || actionBtn.disabled) return;
        const itemNode = actionBtn.closest('.image-item-node');
        if (!itemNode) return;
        const index = parseInt(itemNode.dataset.index, 10);
        if (Number.isNaN(index)) return;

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

export function renderUploadedGrid() {
    DOM.imageListContainer.innerHTML = '';
    const gridFragment = document.createDocumentFragment();

    STATE.files.forEach((fileObj, index) => {
        const item = document.createElement('div');
        item.className = 'image-item-node animate-fade-in-up';
        item.style.animationDelay = `${Math.min(index * 0.02, 0.3)}s`;
        item.setAttribute('draggable', 'true');
        item.dataset.index = index;

        const isFirst = index === 0;
        const isLast = index === STATE.files.length - 1;

        const isEdited = Boolean(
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
        const sizeIsCurrent = fileObj.exactPdfSize &&
            fileObj.sizeFingerprint === getFileSizeFingerprint(fileObj);
        const individualSize = sizeIsCurrent ? fileObj.exactPdfSize : 0;

        const currentQuality = fileObj.quality || 100;
        const qualityLabel = currentQuality === 100 ? 'Original' : `${currentQuality}%`;
        const thumbSrc = fileObj.thumbUrl || fileObj.previewUrl || fileObj.dataUrl || '';

        item.innerHTML = `
            <div class="node-content-body">
                <div class="node-header">
                    <img src="${thumbSrc}" alt="${fileObj.name}" class="node-thumbnail" loading="lazy" decoding="async">
                    <div class="node-details">
                        <div class="node-title-row">
                            <h4><span class="node-order" title="Upload order">${index + 1}</span>${fileObj.name}</h4>
                            ${isEdited ? `
                            <button type="button" class="btn-circle btn-crop-node-reset" data-action="reset" title="Reset edits" aria-label="Reset edits">
                                <i data-lucide="rotate-ccw"></i>
                            </button>` : ''}
                        </div>
                        <div class="node-meta">
                            <span class="badge-dim">${fileObj.width} x ${fileObj.height} px</span>
                            ${isEdited ? '<span class="badge cropped-badge">Edited</span>' : ''}
                            <span class="meta-divider"></span>
                            <span class="meta-text" title="Original File Size">${fileObj.sizeText}</span>
                            <span class="meta-divider"></span>
                            <span class="badge individual-pdf-size-badge" data-index="${index}" title="Estimated PDF size for this page">
                                <span class="size-label">Size:</span>
                                <span class="size-number">${individualSize ? formatFileSize(individualSize).split(' ')[0] : '0'}</span>
                                <span class="size-unit">${individualSize ? formatFileSize(individualSize).split(' ')[1] : 'KB'}</span>
                            </span>
                        </div>
                    </div>
                </div>
                
                <div class="node-actions-row">
                    <!-- Per-Image Compression Slider -->
                    <div class="inline-quality-control">
                        <span class="inline-quality-label">Quality:</span>
                        <input type="range" class="inline-quality-slider" data-index="${index}" min="10" max="100" value="${currentQuality}">
                        <span class="badge inline-quality-badge" data-index="${index}">${qualityLabel}</span>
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
                <button type="button" class="btn-circle" title="Move Up" ${isFirst ? 'disabled' : ''} data-action="move-up">
                    <i data-lucide="chevron-up"></i>
                </button>
                <button type="button" class="btn-circle btn-circle-delete" title="Remove image" data-action="remove">
                    <i data-lucide="trash-2"></i>
                </button>
                <button type="button" class="btn-circle" title="Move Down" ${isLast ? 'disabled' : ''} data-action="move-down">
                    <i data-lucide="chevron-down"></i>
                </button>
            </div>
        `;

        const inlineSlider = item.querySelector('.inline-quality-slider');
        const inlineBadge = item.querySelector('.inline-quality-badge');
        const inlineControlRow = item.querySelector('.inline-quality-control');

        // ZERO CPU/GPU work on 'input' for 120 FPS buttery smooth sliding on mobile touchscreens and low-spec PCs
        inlineSlider.addEventListener('input', (e) => {
            const val = parseInt(e.target.value);
            fileObj.quality = val;
            inlineBadge.textContent = val === 100 ? 'Original' : `${val}%`;
            fileObj.exactPdfSize = null;
            fileObj.sizeFingerprint = null;
            STATE.compiledCache = null;

            // Immediately mark badges as calculating/waiting so user has instant feedback with 0ms drag lag
            const sizeBadge = item.querySelector('.individual-pdf-size-badge');
            if (sizeBadge) {
                updateSizeBadge(sizeBadge, 'Size', 'wait');
            }
            if (DOM.estimatedPdfSize) {
                updateSizeBadge(DOM.estimatedPdfSize, 'Total Estimate Size', 'wait');
            }
        });

        // Trigger compression strictly on 'change' (when user lifts their finger or releases mouse button)
        // Eliminates all mid-drag jank and computes real output size rapidly in a single pass
        inlineSlider.addEventListener('change', () => {
            syncGlobalQualityDropdown();
            debouncedRecalculate(parseInt(inlineSlider.getAttribute('data-index')), 0);
        });

        const preventDrag = () => { item.draggable = false; };
        const restoreDrag = () => { item.draggable = true; };
        const prewarmOnPointer = () => prewarmFileBitmap(fileObj);
        inlineSlider.addEventListener('pointerenter', prewarmOnPointer);
        inlineSlider.addEventListener('focus', prewarmOnPointer);
        inlineSlider.addEventListener('touchstart', prewarmOnPointer, { passive: true });
        inlineSlider.addEventListener('pointerdown', (e) => {
            preventDrag();
            prewarmOnPointer();
        });
        inlineSlider.addEventListener('pointerup', restoreDrag);
        inlineSlider.addEventListener('pointercancel', restoreDrag);
        inlineSlider.addEventListener('pointerleave', restoreDrag);
        inlineSlider.addEventListener('touchend', restoreDrag, { passive: true });

        inlineControlRow.addEventListener('click', (e) => {
            e.stopPropagation();
        });

        if (index === STATE.activePageIdx) {
            item.classList.add('is-active');
        }

        item.addEventListener('click', (e) => {
            if (e.target.closest('button') || e.target.closest('i') || e.target.closest('input')) return;
            if (STATE.activePageIdx === index) return;
            STATE.activePageIdx = index;
            updateUIState({ activeOnly: true });
        });

        item.addEventListener('dragstart', (e) => {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', index.toString());
            item.classList.add('dragging');
            setTimeout(() => { item.style.opacity = '0.4'; }, 0);
        });

        item.addEventListener('dragend', () => {
            item.classList.remove('dragging');
            item.style.opacity = '1';

            document.querySelectorAll('.image-item-node').forEach(node => {
                node.classList.remove('drag-over-top', 'drag-over-bottom');
            });
        });

        item.addEventListener('dragover', (e) => {
            if (e.dataTransfer && hasFiles(e.dataTransfer.types)) {
                return;
            }

            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';

            const rect = item.getBoundingClientRect();
            const relY = e.clientY - rect.top;
            if (relY < rect.height / 2) {
                item.classList.add('drag-over-top');
                item.classList.remove('drag-over-bottom');
            } else {
                item.classList.add('drag-over-bottom');
                item.classList.remove('drag-over-top');
            }
        });

        item.addEventListener('dragleave', () => {
            item.classList.remove('drag-over-top', 'drag-over-bottom');
        });

        item.addEventListener('drop', (e) => {
            if (e.dataTransfer && hasFiles(e.dataTransfer.types)) {
                item.classList.remove('drag-over-top', 'drag-over-bottom');
                return;
            }

            e.stopPropagation();
            e.preventDefault();

            const dragIndex = parseInt(e.dataTransfer.getData('text/plain'));
            const dropIndex = index;

            item.classList.remove('drag-over-top', 'drag-over-bottom');

            if (dragIndex === dropIndex || isNaN(dragIndex)) return;

            const movedItem = STATE.files.splice(dragIndex, 1)[0];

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
            } else {
                if (STATE.activePageIdx > dragIndex && STATE.activePageIdx <= finalIndex) {
                    STATE.activePageIdx--;
                } else if (STATE.activePageIdx < dragIndex && STATE.activePageIdx >= finalIndex) {
                    STATE.activePageIdx++;
                }
            }

            updateUIState();
        });

        gridFragment.appendChild(item);
    });
    DOM.imageListContainer.appendChild(gridFragment);

    if (typeof lucide !== 'undefined') {
        lucide.createIcons({ nodes: [DOM.imageListContainer] });
    }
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
    const oldSheet = DOM.virtualPreviewCanvas.querySelector('.virtual-pdf-sheet');
    if (oldSheet) oldSheet.remove();

    const activeFile = STATE.files[STATE.activePageIdx];
    if (!activeFile) {
        revokeActiveLayoutPreviewUrl();
        return;
    }

    const gen = ++_previewRenderGen;
    const sheet = document.createElement('div');
    sheet.className = 'virtual-pdf-sheet';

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

    if (marginPercent > 0) {
        const guide = document.createElement('div');
        guide.className = 'virtual-margin-guide';
        sheet.appendChild(guide);
    }

    const imgElement = document.createElement('img');
    imgElement.className = 'virtual-sheet-image';
    imgElement.decoding = 'async';

    const previewKey = `${activeFile.id}:${activeFile.editCount || 0}`;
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

    sheet.style.padding = `${marginPercent}%`;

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

    sheet.appendChild(imgElement);

    const watermarkStr = (STATE.settings.watermarkText || '').trim();
    if (watermarkStr) {
        const watermarkEl = document.createElement('div');
        watermarkEl.className = 'virtual-watermark-overlay';
        watermarkEl.textContent = watermarkStr;
        sheet.appendChild(watermarkEl);
    }

    DOM.virtualPreviewCanvas.appendChild(sheet);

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

