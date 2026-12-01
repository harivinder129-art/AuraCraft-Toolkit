/* ==========================================================================
   PicToPDF Application Script (Modular Architecture Entry Point)
   ========================================================================== */

import { STATE, DOM, PAGE_PRESETS, MARGIN_SIZES } from './modules/state.js?v=86';
import { initTheme, toggleTheme } from './modules/theme.js?v=86';
import { blobVault } from './modules/blobVault.js?v=86';

// Make jsPDF & PDF.js worker available via standard ES global or UMD
const { jsPDF } = window.jspdf;

if (typeof pdfjsLib !== 'undefined') {
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';
}

function isMobileDevice() {
    return typeof navigator !== 'undefined' && (
        /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
        (navigator.maxTouchPoints > 1 && typeof window !== 'undefined' && window.innerWidth < 1024)
    );
}

function closeAllCachedBitmaps(exceptFileObj = null) {
    for (let i = 0; i < STATE.files.length; i++) {
        const f = STATE.files[i];
        if (f && f !== exceptFileObj && f._cachedBitmap) {
            try { f._cachedBitmap.close(); } catch (_) { }
            f._cachedBitmap = null;
        }
    }
}

function setCachedBitmap(fileObj, bitmap) {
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

async function getOriginalBlob(fileObj) {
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

async function getCurrentBlob(fileObj) {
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

async function setEditedBlob(fileObj, blob) {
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

async function clearEditedBlob(fileObj) {
    if (!fileObj) return;
    const prevKey = fileObj._curBlobKey;
    fileObj._curBlobKey = fileObj._origBlobKey || null;
    fileObj._currentFileRef = fileObj._originalFileRef || null;
    if (prevKey && prevKey !== fileObj._origBlobKey) {
        await blobVault.delete(prevKey);
    }
}

function loadImageElementFromBlob(blob) {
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

const PREFS_STORAGE_KEY = 'pictopdf_preferences_v1';

function savePreferences() {
    try {
        const qualityVal = STATE.settings.batchQuality === 'custom'
            ? String(STATE.settings.imageQuality || 100)
            : STATE.settings.batchQuality;
        const payload = {
            pageSize: STATE.settings.pageSize,
            orientation: STATE.settings.orientation,
            margin: STATE.settings.margin,
            imageFitting: STATE.settings.imageFitting,
            batchQuality: qualityVal,
            watermarkText: STATE.settings.watermarkText || ''
        };
        localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(payload));
    } catch (_) { }
}

function syncSettingsUI() {
    if (DOM.pageSize) {
        DOM.pageSize.value = STATE.settings.pageSize;
        const showPageOptions = STATE.settings.pageSize !== 'original';
        if (DOM.orientationGroup) DOM.orientationGroup.style.display = showPageOptions ? 'flex' : 'none';
        if (DOM.imageFittingGroup) DOM.imageFittingGroup.style.display = showPageOptions ? 'flex' : 'none';
    }
    const imageFittingSelect = document.getElementById('imageFitting');
    if (imageFittingSelect) imageFittingSelect.value = STATE.settings.imageFitting;
    if (DOM.watermarkText) DOM.watermarkText.value = STATE.settings.watermarkText || '';
    if (DOM.globalQuality) DOM.globalQuality.value = STATE.settings.batchQuality || '100';

    document.querySelectorAll('.tab-selector').forEach(group => {
        const targetVal = group.classList.contains('margin-selector')
            ? STATE.settings.margin
            : STATE.settings.orientation;
        group.querySelectorAll('.tab-btn').forEach(btn => {
            btn.classList.toggle('active', btn.getAttribute('data-value') === targetVal);
        });
    });
}

function loadPreferences() {
    try {
        const raw = localStorage.getItem(PREFS_STORAGE_KEY);
        if (!raw) return;
        const saved = JSON.parse(raw);
        if (!saved || typeof saved !== 'object') return;
        if (['original', 'a4', 'letter', 'legal', 'a3'].includes(saved.pageSize)) {
            STATE.settings.pageSize = saved.pageSize;
        }
        if (['auto', 'portrait', 'landscape'].includes(saved.orientation)) {
            STATE.settings.orientation = saved.orientation;
        }
        if (['none', 'thin', 'normal'].includes(saved.margin)) {
            STATE.settings.margin = saved.margin;
        }
        if (['fit', 'fill', 'stretch'].includes(saved.imageFitting)) {
            STATE.settings.imageFitting = saved.imageFitting;
        }
        if (['100', '85', '70', '50'].includes(String(saved.batchQuality))) {
            STATE.settings.batchQuality = String(saved.batchQuality);
            STATE.settings.imageQuality = parseInt(saved.batchQuality, 10);
        }
        if (typeof saved.watermarkText === 'string') {
            STATE.settings.watermarkText = saved.watermarkText;
        }
        syncSettingsUI();
    } catch (_) { }
}

/* ==========================================================================
   Initialize & Theme Setup
   ========================================================================== */
document.addEventListener('DOMContentLoaded', () => {
    blobVault.cleanupStaleRecords().catch(() => { });
    initTheme();
    loadPreferences();
    initEventListeners();
    if (typeof lucide !== 'undefined') {
        lucide.createIcons();
    }
    updateUIState();
});

/* ==========================================================================
   Event Bindings
   ========================================================================== */
function hasFiles(types) {
    if (!types) return false;
    for (let i = 0; i < types.length; i++) {
        if (types[i] === 'Files' || types[i] === 'application/x-moz-file') return true;
    }
    return false;
}

function initEventListeners() {
    const tabBtnFiles = document.getElementById('tabBtnFiles');
    const tabBtnPreview = document.getElementById('tabBtnPreview');
    if (tabBtnFiles && tabBtnPreview && DOM.imageListCard) {
        tabBtnFiles.addEventListener('click', () => {
            DOM.imageListCard.setAttribute('data-active-tab', 'files');
            tabBtnFiles.classList.add('active');
            tabBtnPreview.classList.remove('active');
        });

        tabBtnPreview.addEventListener('click', () => {
            DOM.imageListCard.setAttribute('data-active-tab', 'preview');
            tabBtnPreview.classList.add('active');
            tabBtnFiles.classList.remove('active');
            if (typeof renderVirtualLayoutPreview === 'function') {
                renderVirtualLayoutPreview();
            }
        });
    }

    if (DOM.settingsHeader && DOM.settingsCard) {
        DOM.settingsHeader.addEventListener('click', (e) => {
            e.stopPropagation();
            if (typeof closeAllStickyDropdowns === 'function') {
                closeAllStickyDropdowns();
            }
            DOM.settingsCard.classList.toggle('collapsed');
            DOM.settingsHeader.classList.toggle('active', !DOM.settingsCard.classList.contains('collapsed'));
        });

        document.addEventListener('click', (e) => {
            if (!DOM.settingsCard.classList.contains('collapsed') && !DOM.settingsCard.contains(e.target) && e.target !== DOM.settingsHeader && !DOM.settingsHeader.contains(e.target)) {
                DOM.settingsCard.classList.add('collapsed');
                DOM.settingsHeader.classList.remove('active');
            }
        });
    }

    DOM.fileInput.addEventListener('change', handleFileSelection);

    if (DOM.btnThemeToggle) {
        DOM.btnThemeToggle.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            toggleTheme();
        });
    }

    if (DOM.btnBrowse) {
        DOM.btnBrowse.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            DOM.fileInput.click();
        });
    }

    if (DOM.btnPaste) {
        DOM.btnPaste.addEventListener('click', handlePasteButtonClick);
    }

    if (DOM.heroBtnBrowse) {
        DOM.heroBtnBrowse.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            DOM.fileInput.click();
        });
    }

    if (DOM.heroBtnPaste) {
        DOM.heroBtnPaste.addEventListener('click', handlePasteButtonClick);
    }

    if (DOM.heroDropTarget) {
        DOM.heroDropTarget.addEventListener('click', (e) => {
            if (e.target.closest('button') || e.target.closest('input')) return;
            DOM.fileInput.click();
        });
        ['dragenter', 'dragover'].forEach(eventName => {
            DOM.heroDropTarget.addEventListener(eventName, (e) => {
                e.preventDefault();
                DOM.heroDropTarget.classList.add('dragover');
            }, false);
        });
        ['dragleave', 'drop'].forEach(eventName => {
            DOM.heroDropTarget.addEventListener(eventName, (e) => {
                e.preventDefault();
                DOM.heroDropTarget.classList.remove('dragover');
            }, false);
        });
    }

    document.addEventListener('paste', handlePasteEvent);

    if (DOM.dropZone) {
        DOM.dropZone.addEventListener('click', (e) => {
            if (e.target.closest('button') || e.target.closest('input')) return;
            DOM.fileInput.click();
        });
    }

    ['dragenter', 'dragover'].forEach(eventName => {
        DOM.dropZone.addEventListener(eventName, (e) => {
            e.preventDefault();
            DOM.dropZone.classList.add('dragover');
        }, false);
    });

    ['dragleave', 'drop'].forEach(eventName => {
        DOM.dropZone.addEventListener(eventName, (e) => {
            e.preventDefault();
            DOM.dropZone.classList.remove('dragover');
        }, false);
    });

    let dragCounter = 0;

    window.addEventListener('dragenter', (e) => {
        e.preventDefault();
        if (e.dataTransfer && hasFiles(e.dataTransfer.types)) {
            dragCounter++;
            if (DOM.globalDropOverlay) {
                DOM.globalDropOverlay.style.display = 'flex';
                requestAnimationFrame(() => {
                    DOM.globalDropOverlay.classList.add('active');
                });
            }
        }
    });

    window.addEventListener('dragover', (e) => {
        e.preventDefault();
    });

    window.addEventListener('dragleave', (e) => {
        e.preventDefault();
        if (e.dataTransfer && hasFiles(e.dataTransfer.types)) {
            dragCounter--;
            if (dragCounter <= 0) {
                dragCounter = 0;
                if (DOM.globalDropOverlay) {
                    DOM.globalDropOverlay.classList.remove('active');
                    setTimeout(() => {
                        if (dragCounter <= 0) {
                            DOM.globalDropOverlay.style.display = 'none';
                        }
                    }, 300);
                }
            }
        }
    });

    window.addEventListener('drop', (e) => {
        e.preventDefault();
        dragCounter = 0;

        if (DOM.globalDropOverlay) {
            DOM.globalDropOverlay.classList.remove('active');
            DOM.globalDropOverlay.style.display = 'none';
        }

        if (DOM.dropZone) {
            DOM.dropZone.classList.remove('dragover');
        }

        const dt = e.dataTransfer;
        const files = dt.files;
        if (files && files.length > 0) {
            processFiles(files);
        }
    });

    if (DOM.btnReverseOrder) DOM.btnReverseOrder.addEventListener('click', reverseFilesOrder);
    DOM.btnClearAll.addEventListener('click', clearAllFiles);

    DOM.pageSize.addEventListener('change', (e) => {
        STATE.settings.pageSize = e.target.value;

        if (STATE.settings.pageSize === 'original') {
            DOM.orientationGroup.style.display = 'none';
            DOM.imageFittingGroup.style.display = 'none';
        } else {
            DOM.orientationGroup.style.display = 'flex';
            DOM.imageFittingGroup.style.display = 'flex';
        }

        savePreferences();
        updateUIState();
    });

    setupTabSelectors();

    const imageFittingSelect = document.getElementById('imageFitting');
    if (imageFittingSelect) {
        imageFittingSelect.addEventListener('change', (e) => {
            STATE.settings.imageFitting = e.target.value;
            savePreferences();
            updateUIState();
        });
    }

    if (DOM.togglePasswordBtn && DOM.enablePassword && DOM.passwordInputContainer && DOM.pdfPassword) {
        DOM.togglePasswordBtn.addEventListener('click', (e) => {
            if (e.target !== DOM.enablePassword) {
                DOM.enablePassword.checked = !DOM.enablePassword.checked;
                const event = new Event('change');
                DOM.enablePassword.dispatchEvent(event);
            }
        });

        DOM.enablePassword.addEventListener('change', (e) => {
            STATE.settings.enablePassword = e.target.checked;
            if (e.target.checked) {
                DOM.passwordInputContainer.style.display = 'block';
                DOM.pdfPassword.focus();
            } else {
                DOM.passwordInputContainer.style.display = 'none';
                DOM.pdfPassword.value = '';
                STATE.settings.pdfPassword = '';
            }
            updateUIState();
        });

        DOM.pdfPassword.addEventListener('input', (e) => {
            STATE.settings.pdfPassword = e.target.value;
            updateUIState();
        });
    }

    if (DOM.watermarkText) {
        DOM.watermarkText.addEventListener('input', (e) => {
            STATE.settings.watermarkText = e.target.value;
            savePreferences();
            updateUIState();
        });
    }

    if (DOM.globalQuality) {
        DOM.globalQuality.addEventListener('change', (e) => {
            const val = parseInt(e.target.value, 10);
            if (!isNaN(val)) {
                applyBatchQuality(val);
                savePreferences();
            }
        });
    }

    if (DOM.outputFilename) {
        DOM.outputFilename.addEventListener('input', (e) => {
            STATE.settings.outputFilename = e.target.value;
            STATE.compiledCache = null;
        });
    }

    DOM.prevPreview.addEventListener('click', () => navigatePreview(-1));
    DOM.nextPreview.addEventListener('click', () => navigatePreview(1));

    // Bottom Sticky Action Bar Events
    if (DOM.btnStickyExportPdf) {
        DOM.btnStickyExportPdf.addEventListener('click', (e) => {
            e.stopPropagation();
            if (STATE.files.length === 0 || STATE.compiling) return;
            toggleStickyDropdown(DOM.stickyPdfDropdown);
        });
    }

    if (DOM.btnStickySaveImages) {
        DOM.btnStickySaveImages.addEventListener('click', (e) => {
            e.stopPropagation();
            if (STATE.files.length === 0 || STATE.compiling) return;
            toggleStickyDropdown(DOM.stickyImgDropdown);
        });
    }

    if (DOM.btnStickySeparatePdf) {
        DOM.btnStickySeparatePdf.addEventListener('click', (e) => {
            e.stopPropagation();
            exportSeparatePDFs();
        });
    }

    if (DOM.btnStickySinglePdf) {
        DOM.btnStickySinglePdf.addEventListener('click', (e) => {
            e.stopPropagation();
            exportSinglePDF();
        });
    }

    if (DOM.btnStickySeparateImages) {
        DOM.btnStickySeparateImages.addEventListener('click', (e) => {
            e.stopPropagation();
            saveSeparateImages();
        });
    }

    if (DOM.btnStickyZipImages) {
        DOM.btnStickyZipImages.addEventListener('click', (e) => {
            e.stopPropagation();
            saveZipImages();
        });
    }

    // Dismiss sticky dropdowns when clicking outside
    document.addEventListener('click', (e) => {
        if (!e.target.closest('.sticky-dropdown-wrapper')) {
            closeAllStickyDropdowns();
        }
    });

    // Global desktop keyboard shortcuts
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            closeAllStickyDropdowns();
            if (DOM.settingsCard && !DOM.settingsCard.classList.contains('collapsed')) {
                DOM.settingsCard.classList.add('collapsed');
                if (DOM.settingsHeader) DOM.settingsHeader.classList.remove('active');
            }
            return;
        }

        const isEditOpen = DOM.editModal && DOM.editModal.style.display !== 'none';
        if (isEditOpen || STATE.files.length === 0 || STATE.compiling) return;

        const target = e.target;
        const tag = target && target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable)) {
            return;
        }
        if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;

        if (e.key === 'ArrowLeft') {
            if (STATE.activePageIdx > 0) {
                e.preventDefault();
                navigatePreview(-1);
            }
        } else if (e.key === 'ArrowRight') {
            if (STATE.activePageIdx < STATE.files.length - 1) {
                e.preventDefault();
                navigatePreview(1);
            }
        } else if (e.key === 'Delete') {
            e.preventDefault();
            removeFile(STATE.activePageIdx);
        }
    });
}

function setupTabSelectors() {
    const tabGroups = document.querySelectorAll('.tab-selector');
    tabGroups.forEach(group => {
        const buttons = group.querySelectorAll('.tab-btn');
        buttons.forEach(btn => {
            btn.addEventListener('click', () => {
                buttons.forEach(b => b.classList.remove('active'));
                btn.classList.add('active');

                const value = btn.getAttribute('data-value');
                if (group.classList.contains('margin-selector')) {
                    STATE.settings.margin = value;
                } else {
                    STATE.settings.orientation = value;
                }
                savePreferences();
                updateUIState();
            });
        });
    });
}

/* ==========================================================================
   File Reading & Loading State Mechanics
   ========================================================================== */
function handleFileSelection(e) {
    const files = e.target.files;
    if (files && files.length > 0) {
        processFiles(files);
    }
}

function applyLargeUploadDefaults() {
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
async function handlePasteEvent(e) {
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

async function handlePasteButtonClick(e) {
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

function dataURLtoFile(dataurl, filename) {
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

function triggerPasteFeedback(count) {
    if (DOM.dropZone) {
        DOM.dropZone.classList.add('dragover');
        setTimeout(() => {
            DOM.dropZone.classList.remove('dragover');
        }, 600);
    }
    showToast(`Pasted ${count} item${count > 1 ? 's' : ''} from clipboard!`);
}

function showToast(message, options = {}) {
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

function getCustomBaseFilename(fallback) {
    const raw = (STATE.settings.outputFilename || '').trim();
    if (!raw) return fallback;
    const cleaned = raw
        .replace(/\.(pdf|zip|jpg|jpeg|png)$/i, '')
        .replace(/[\\/:*?"<>|]+/g, '')
        .trim();
    return cleaned || fallback;
}

function syncGlobalQualityDropdown() {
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

function applyBatchQuality(qualityVal) {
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

// Render every page of an imported PDF document into crisp, high-resolution image records
async function processPdfFile(file) {
    if (typeof pdfjsLib === 'undefined') {
        showToast("PDF import failed: PDF.js library is not loaded.", { type: 'error' });
        return [];
    }

    try {
        const arrayBuffer = await file.arrayBuffer();
        const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
        const pageRecords = [];

        for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
            const page = await pdf.getPage(pageNum);
            const scale = 2.0;
            const viewport = page.getViewport({ scale: scale });

            const canvas = document.createElement('canvas');
            canvas.width = viewport.width;
            canvas.height = viewport.height;
            const ctx = canvas.getContext('2d', { willReadFrequently: true });

            await page.render({
                canvasContext: ctx,
                viewport: viewport
            }).promise;

            const pageBlob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.98));
            canvas.width = 0;
            canvas.height = 0;
            page.cleanup();

            if (!pageBlob) continue;

            const pageBytes = pageBlob.size;
            const pageName = `${file.name.replace(/\.[^/.]+$/, "")}-p${pageNum}.jpg`;
            const pageFile = new File([pageBlob], pageName, { type: 'image/jpeg' });
            const recordId = Date.now() + Math.random().toString(36).substr(2, 5);
            const origKey = `orig-${recordId}`;

            await blobVault.put(origKey, pageFile);
            const thumbUrl = (await createMicroThumbnail(pageBlob, 160)) || URL.createObjectURL(pageBlob);

            const origW = Math.round(viewport.width / scale);
            const origH = Math.round(viewport.height / scale);
            const pageRecord = {
                id: recordId,
                _origBlobKey: origKey,
                _curBlobKey: origKey,
                _originalFileRef: null,
                _currentFileRef: null,
                isEdited: false,
                editCount: 0,
                thumbUrl: thumbUrl,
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
                pdfTotalPages: pdf.numPages
            };
            pageRecord.sizeFingerprint = getFileSizeFingerprint(pageRecord);

            pageRecords.push(pageRecord);
        }

        pdf.destroy();
        return pageRecords;
    } catch (err) {
        console.error("Failed to parse PDF file:", file.name, err);
        showToast(`Failed to import "${file.name}". It may be password-protected or corrupted.`, { type: 'error' });
        return [];
    }
}

// Fast <1ms binary JPEG header parser (reads width/height without decoding the full image)
async function getFastImageDimensions(blob) {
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

async function createMicroThumbnail(blob, maxSize = 160) {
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

let _nativeHeicSupported = null;
let _webcodecsHeicSupported = null;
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
async function encodeImageBitmapToJpegAndThumb(bmp, quality = 0.85) {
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
        const ctx = oc.getContext('2d', { willReadFrequently: true }) || oc.getContext('2d');
        ctx.drawImage(bmp, 0, 0);

        let thumbPromise = Promise.resolve(null);
        try {
            const scale = Math.min(1, 160 / Math.max(w, h));
            const tw = Math.max(1, Math.round(w * scale));
            const th = Math.max(1, Math.round(h * scale));
            tc = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(tw, th) : document.createElement('canvas');
            tc.width = tw;
            tc.height = th;
            const tctx = tc.getContext('2d', { willReadFrequently: true }) || tc.getContext('2d');
            tctx.drawImage(oc, 0, 0, tw, th);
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

function isWebCodecsRuntimeAvailable() {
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

async function probeHardwareHeicSupportOnce() {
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
                if (nativeOk) _nativeHeicSupported = true;
                if (wcOk) _webcodecsHeicSupported = true;
                return { native: nativeOk, webcodecs: wcOk };
            } catch (_) {
                return { native: false, webcodecs: false };
            }
        })();
    }
    return _webcodecsSupportProbePromise;
}

async function decodeHeicWithWebCodecs(bytes, quality = 0.85) {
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
            return null;
        }
        _webcodecsHeicSupported = true;
        return await encodeImageBitmapToJpegAndThumb(decoded.image, quality);
    } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        if (primaryCodec && (msg.includes('No HEVC decoder configuration') || msg.includes('VideoDecoder'))) {
            _unsupportedHevcCodecs.add(primaryCodec);
        }
        const probe = await probeHardwareHeicSupportOnce();
        if (!probe.webcodecs && msg.includes('No HEVC decoder configuration')) {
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
function getTrueHardwarePowerForHeic() {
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

function terminateIdleHeicWorkers(keepCount = 0) {
    while (_heicWorkers.length > keepCount) {
        const idx = _heicWorkers.findIndex(w => !w.busy);
        if (idx === -1) break;
        const [w] = _heicWorkers.splice(idx, 1);
        w.terminate();
    }
}

function scheduleHeicPoolCleanup() {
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

async function prewarmHeicWorker(targetCount = 2) {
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
function decodeHeicWithWasmWorker(file, quality = 0.82, preloadedBuffer = null) {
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

function decodeHeicWithMainThreadWasm(buffer, quality = 0.82) {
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

// Optimized Modern Image Processing Pipeline:
// Tier 0 (Native) -> Tier 0.5 (WebCodecs Hardware) -> Tier 1 (WASM SIMD + Shared Module Pool) -> Tier 2/3 Fallbacks
async function processSingleImageFile(file, options = {}) {
    const { silentToast = false } = options;
    let fileToProcess = file;
    let resolvedType = file.type;
    let heicDims = null;
    let heicThumbBlob = null;
    let isHeicConverted = false;
    const ext = file.name ? file.name.split('.').pop().toLowerCase() : '';
    const isHeic = ext === 'heic' || ext === 'heif' || (resolvedType && (resolvedType.includes('heic') || resolvedType.includes('heif')));

    if (isHeic) {
        let convertedBlob = null;
        let tier0Failed = false;
        let tierUsed = '';
        let cachedArrayBuffer = null;
        const t0 = performance.now();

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
        const putPromise = blobVault.put(origBlobKey, fileToProcess);
        const backpressureLimit = isMobileDevice() ? 4 : 8;
        if (blobVault.pendingWriteCount >= backpressureLimit) {
            await putPromise;
        } else {
            putPromise.catch(() => { });
        }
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
async function processFiles(files) {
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
    let hasHeicOrPdf = false;
    validFiles.forEach(file => {
        const ext = file.name ? file.name.split('.').pop().toLowerCase() : '';
        const isHeicFile = ext === 'heic' || ext === 'heif' || (file.type && (file.type.includes('heic') || file.type.includes('heif')));
        const isPdfFile = ext === 'pdf' || (file.type && file.type.includes('pdf'));
        if (isHeicFile) heicCount++;
        if (isHeicFile || isPdfFile) hasHeicOrPdf = true;
    });

    if (heicCount > 0) {
        prewarmHeicWorker(heicCount);
    }

    if (hasHeicOrPdf) {
        await new Promise(r => setTimeout(r, 16));
    }

    const batchStartMs = performance.now();
    const isBatch = validFiles.length > 1;

    // Show full-bar processing in sticky bar across the entire div
    updateStickyProgress(true, isBatch
        ? `Processing 1 of ${validFiles.length}...`
        : 'Processing file...');

    async function runParallelPool(items, worker, concurrency) {
        const results = new Array(items.length);
        let nextIndex = 0;
        let completedCount = 0;
        const total = items.length;
        const workers = Array.from({ length: Math.min(concurrency, total) }, async () => {
            while (nextIndex < total) {
                const index = nextIndex++;
                if (DOM.stickyProgressText && total > 1) {
                    DOM.stickyProgressText.textContent = `Processing image ${index + 1} of ${total}...`;
                }
                try {
                    results[index] = await worker(items[index], index);
                } catch (poolErr) {
                    console.error("Pool processing error for item", index, poolErr);
                    results[index] = [];
                }
                completedCount++;
                if (DOM.stickyProgressText && total > 1) {
                    DOM.stickyProgressText.textContent = `Processed ${completedCount} of ${total}`;
                }
            }
        });
        await Promise.all(workers);
        return results;
    }

    try {
        const fileConcurrency = hasHeicOrPdf
            ? getTrueHardwarePowerForHeic()
            : Math.max(4, Math.min(8, (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4));

        const resultsArray = await runParallelPool(validFiles, async (file) => {
            const ext = file.name ? file.name.split('.').pop().toLowerCase() : '';
            const isPdf = ext === 'pdf' || (file.type && file.type === 'application/pdf');

            if (isPdf) {
                return await processPdfFile(file);
            } else {
                return await processSingleImageFile(file, { silentToast: isBatch }).catch(err => {
                    console.error("Skipping failed image file during extraction:", file.name, err);
                    return [];
                });
            }
        }, fileConcurrency);

        const allRecords = resultsArray.flat().filter(rec => rec !== null && rec !== undefined);
        let heicConvertedCount = 0;
        allRecords.forEach(rec => {
            if (rec._wasHeicConverted) heicConvertedCount++;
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

            if (isBatch && heicConvertedCount > 0) {
                const batchSecs = ((performance.now() - batchStartMs) / 1000).toFixed(1);
                showToast(`Converted ${heicConvertedCount} HEIC image${heicConvertedCount > 1 ? 's' : ''} in ${batchSecs}s`, { type: 'success' });
            }

            // Bitmaps are decoded on-demand or just-in-time on slider touch/hover to prevent bulk memory spikes
        }
    } finally {
        DOM.fileInput.value = '';
        updateStickyProgress(false);
    }
}
if (typeof window !== 'undefined') window.processFiles = processFiles;

function formatFileSize(bytes) {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function prewarmFileBitmap(fileObj) {
    if (!fileObj || fileObj._cachedBitmap || fileObj._prewarmingBitmap || typeof createImageBitmap !== 'function') return;
    if (isMobileDevice()) {
        closeAllCachedBitmaps(fileObj);
    }
    fileObj._prewarmingBitmap = true;
    getCurrentBlob(fileObj).then(blob => {
        if (!blob || fileObj._cachedBitmap) return null;
        return createImageBitmap(blob);
    }).then(bmp => {
        if (bmp) {
            if (!fileObj._cachedBitmap) {
                setCachedBitmap(fileObj, bmp);
            } else {
                try { bmp.close(); } catch (_) { }
            }
        }
    }).catch(() => { }).finally(() => {
        fileObj._prewarmingBitmap = false;
    });
}

function updateSizeBadge(badge, label, bytes) {
    if (!badge) return;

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
        const valueChanged = numberEl.textContent !== number || unitEl.textContent !== unit;
        numberEl.textContent = number;
        unitEl.textContent = unit;
        if (!valueChanged) return;
    }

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

function clearQualityCacheForFile(fileObj) {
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

function revokeFileObjectUrls(fileObj) {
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

function flushUndoStash() {
    if (!_undoStash) return;
    if (_undoStash.timer) clearTimeout(_undoStash.timer);
    _undoStash.entries.forEach(entry => revokeFileObjectUrls(entry.fileObj));
    _undoStash = null;
}

function stashRemovedFiles(entries, prevActiveIdx, label) {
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

function clearAllFiles() {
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
function updateActiveCardHighlight() {
    if (!DOM.imageListContainer) return;
    const nodes = DOM.imageListContainer.querySelectorAll('.image-item-node');
    nodes.forEach((node) => {
        const idx = parseInt(node.dataset.index, 10);
        node.classList.toggle('is-active', idx === STATE.activePageIdx);
    });
}

function updateUIState(options = {}) {
    const { activeOnly = false } = options;
    const fileCount = STATE.files.length;
    if (DOM.fileCount) DOM.fileCount.textContent = fileCount;
    const desktopCount = document.getElementById('desktopFileCount');
    if (desktopCount) desktopCount.textContent = fileCount;

    if (DOM.btnReverseOrder) DOM.btnReverseOrder.disabled = !(fileCount > 1 && !STATE.compiling);

    const tabBtnFiles = document.getElementById('tabBtnFiles');
    const tabBtnPreview = document.getElementById('tabBtnPreview');

    if (fileCount === 0) {
        if (DOM.emptyStateHero) {
            DOM.emptyStateHero.style.display = 'flex';
        }
        if (DOM.imageListCard) {
            DOM.imageListCard.style.display = 'none';
            DOM.imageListCard.setAttribute('data-active-tab', 'files');
        }
        if (tabBtnFiles) tabBtnFiles.classList.add('active');
        if (tabBtnPreview) tabBtnPreview.classList.remove('active');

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

function renderUploadedGrid() {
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
                        <h4><span class="node-order" title="Upload order">${index + 1}</span>${fileObj.name}</h4>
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
                        <button type="button" class="btn btn-secondary btn-crop-node" onclick="openEditInterface(${index})">
                            <i data-lucide="sliders"></i> Edit
                        </button>
                        <button type="button" class="btn btn-secondary btn-crop-node" onclick="downloadSingleImage(${index})" title="Save page as image file">
                            <i data-lucide="image"></i> Save Image
                        </button>
                        <button type="button" class="btn btn-secondary btn-crop-node btn-save-pdf-node" onclick="downloadSinglePDF(${index})" title="Save page as PDF file">
                            <i data-lucide="file-text"></i> Save PDF
                        </button>
                        ${isEdited ? `
                        <button type="button" class="btn btn-tertiary btn-crop-node btn-crop-node-reset" onclick="resetEdits(${index})">
                            <i data-lucide="rotate-ccw"></i> Reset
                        </button>` : ''}
                    </div>
                </div>
            </div>

            <div class="node-controls">
                <button type="button" class="btn-circle" title="Move Up" ${isFirst ? 'disabled' : ''} onclick="swapFiles(${index}, ${index - 1})">
                    <i data-lucide="chevron-up"></i>
                </button>
                <button type="button" class="btn-circle btn-circle-delete" title="Remove image" onclick="removeFile(${index})">
                    <i data-lucide="trash-2"></i>
                </button>
                <button type="button" class="btn-circle" title="Move Down" ${isLast ? 'disabled' : ''} onclick="swapFiles(${index}, ${index + 1})">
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

function reverseFilesOrder() {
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

function swapFiles(idxA, idxB) {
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

function removeFile(index) {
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

function revokeActiveLayoutPreviewUrl() {
    if (_activeLayoutPreview.url && _activeLayoutPreview.url.startsWith('blob:')) {
        URL.revokeObjectURL(_activeLayoutPreview.url);
    }
    _activeLayoutPreview.key = null;
    _activeLayoutPreview.url = null;
}

function renderVirtualLayoutPreview() {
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

function navigatePreview(dir) {
    if (STATE.files.length === 0) return;
    STATE.activePageIdx = Math.max(0, Math.min(STATE.files.length - 1, STATE.activePageIdx + dir));
    updateUIState({ activeOnly: true });
}

/* ==========================================================================
   Sticky Bottom Bar & Export Actions (PDFs & Images)
   ========================================================================== */
function toggleStickyDropdown(dropdownEl) {
    if (!dropdownEl) return;
    const wasOpen = dropdownEl.classList.contains('is-open');
    closeAllStickyDropdowns();
    if (!wasOpen) {
        if (DOM.settingsCard) DOM.settingsCard.classList.add('collapsed');
        if (DOM.settingsHeader) DOM.settingsHeader.classList.remove('active');
        dropdownEl.classList.add('is-open');
        const trigger = dropdownEl.querySelector('.sticky-action-btn');
        if (trigger) trigger.setAttribute('aria-expanded', 'true');
    }
}

function closeAllStickyDropdowns() {
    document.querySelectorAll('.sticky-dropdown-wrapper').forEach(wrapper => {
        wrapper.classList.remove('is-open');
        const trigger = wrapper.querySelector('.sticky-action-btn');
        if (trigger) trigger.setAttribute('aria-expanded', 'false');
    });
}

function updateStickyProgress(show, text = '') {
    const barContainer = DOM.stickyBarContainer || document.querySelector('.sticky-bar-container');
    if (barContainer) {
        const isCurrently = barContainer.classList.contains('is-processing');
        if (isCurrently !== !!show) {
            barContainer.classList.toggle('is-processing', !!show);
        }
    }

    if (DOM.stickyProgressContainer) {
        DOM.stickyProgressContainer.style.display = show ? 'inline-flex' : 'none';
    }
    if (DOM.stickyProgressText && text && DOM.stickyProgressText.textContent !== text) {
        DOM.stickyProgressText.textContent = text;
    }
}
function setStickyActionsDisabled(disabled) {
    if (DOM.btnStickyExportPdf) DOM.btnStickyExportPdf.disabled = disabled;
    if (DOM.btnStickySaveImages) DOM.btnStickySaveImages.disabled = disabled;
}

// 1st: Export PDF -> Single PDF (Multi-page)
async function exportSinglePDF() {
    if (STATE.files.length === 0 || STATE.compiling) return;
    closeAllStickyDropdowns();
    STATE.compiling = true;
    setStickyActionsDisabled(true);
    updateStickyProgress(true, 'Compiling Single PDF (0%)...');

    try {
        const fingerprint = STATE.files.map(f => f.id).join(',');
        const qFingerprint = STATE.files.map(f => f.quality || 100).join(',');

        let compiledResult = null;
        const compiledCacheMatches = STATE.compiledCache &&
            STATE.compiledCache.pageSize === STATE.settings.pageSize &&
            STATE.compiledCache.orientation === STATE.settings.orientation &&
            STATE.compiledCache.margin === STATE.settings.margin &&
            STATE.compiledCache.imageFitting === STATE.settings.imageFitting &&
            STATE.compiledCache.mergeMode === 'single' &&
            STATE.compiledCache.filesLength === STATE.files.length &&
            STATE.compiledCache.filesFingerprint === fingerprint &&
            STATE.compiledCache.qualitiesFingerprint === qFingerprint &&
            STATE.compiledCache.enablePassword === STATE.settings.enablePassword &&
            STATE.compiledCache.pdfPassword === STATE.settings.pdfPassword &&
            STATE.compiledCache.watermarkText === STATE.settings.watermarkText &&
            STATE.compiledCache.data;

        if (compiledCacheMatches) {
            compiledResult = STATE.compiledCache.data;
            updateStickyProgress(true, 'Saving Single PDF...');
        } else {
            compiledResult = await compilePDFDocument(async (curr, tot) => {
                const percent = Math.round((curr / tot) * 100);
                updateStickyProgress(true, `Compiling Single PDF (${percent}%)...`);
                if (curr % 4 === 0 || curr === tot) {
                    await new Promise(resolve => requestAnimationFrame(resolve));
                }
            }, null, 'single');
        }

        if (compiledResult && compiledResult.doc) {
            const pdfName = `${getCustomBaseFilename('pictopdf_compiled')}.pdf`;
            compiledResult.doc.save(pdfName);
            showToast(`Exported ${pdfName}`, { type: 'success' });
        }
    } catch (err) {
        console.error('Export Single PDF failed:', err);
        showToast('An error occurred while compiling your Single PDF.', { type: 'error' });
    } finally {
        STATE.compiling = false;
        updateStickyProgress(false);
        setStickyActionsDisabled(false);
        updateUIState();
    }
}

// 1st: Export PDF -> Separate PDFs (Batch individual PDFs)
async function exportSeparatePDFs() {
    if (STATE.files.length === 0 || STATE.compiling) return;
    closeAllStickyDropdowns();
    STATE.compiling = true;
    setStickyActionsDisabled(true);
    updateStickyProgress(true, 'Compiling PDFs (0%)...');

    try {
        const compiledResult = await compilePDFDocument(async (curr, tot) => {
            const percent = Math.round((curr / tot) * 100);
            updateStickyProgress(true, `Compiling PDFs (${percent}%)...`);
            if (curr % 4 === 0 || curr === tot) {
                await new Promise(resolve => requestAnimationFrame(resolve));
            }
        }, null, 'separate');

        if (compiledResult && compiledResult.docs) {
            const total = compiledResult.docs.length;
            const customBase = (STATE.settings.outputFilename || '').trim() ? getCustomBaseFilename('') : '';
            for (let i = 0; i < total; i++) {
                const imgData = STATE.files[i] || {};
                const cleanName = customBase || (imgData.name || `page_${i + 1}`).replace(/\.[^/.]+$/, "").replace(/[^\w\s-]/gi, '').trim().replace(/\s+/g, "_") || `page_${i + 1}`;
                const fileName = total > 1 ? `${cleanName}_page_${i + 1}.pdf` : `${cleanName}${customBase ? '' : '_converted'}.pdf`;
                updateStickyProgress(true, `Saving PDF ${i + 1} of ${total}...`);

                const blob = (compiledResult.blobs && compiledResult.blobs[i])
                    ? compiledResult.blobs[i]
                    : compiledResult.docs[i].output('blob');
                const blobUrl = URL.createObjectURL(blob);
                const link = document.createElement('a');
                link.href = blobUrl;
                link.download = fileName;
                document.body.appendChild(link);
                link.click();
                document.body.removeChild(link);
                setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);

                if (i < total - 1) {
                    await delay(350);
                }
            }
            showToast(`Exported ${total} separate PDF${total > 1 ? 's' : ''}!`, { type: 'success' });
        }
    } catch (err) {
        console.error('Export Separate PDFs failed:', err);
        showToast('An error occurred while compiling separate PDFs.', { type: 'error' });
    } finally {
        STATE.compiling = false;
        updateStickyProgress(false);
        setStickyActionsDisabled(false);
        updateUIState();
    }
}

async function resolveImageBlobForExport(fileObj, forceJpeg = true) {
    const quality = fileObj.quality || 100;
    const isNativeJpeg = fileObj.type === 'image/jpeg' || fileObj.type === 'image/jpg';
    const isUnedited = !fileObj.isEdited && (!fileObj.editCount || fileObj.editCount === 0);

    if (quality === 100 && (isNativeJpeg || (!forceJpeg && isUnedited))) {
        const directBlob = await getCurrentBlob(fileObj);
        if (directBlob) return directBlob;
    }

    const bucketKey = getQualityCacheBucketKey(fileObj);
    const qualityCache = bucketKey ? qualityRatioCache.get(bucketKey) : null;
    const cacheKey = `${quality}|${fileObj.type}`;

    if (qualityCache && qualityCache.has(cacheKey)) {
        const cached = await qualityCache.get(cacheKey);
        if (cached && cached.blob) return cached.blob;
        if (cached && cached.url) return await (await fetch(cached.url)).blob();
    }

    const processed = await processQualityRatio(
        null,
        fileObj.type,
        quality,
        fileObj.currentBytes || fileObj.originalBytes,
        fileObj,
        false
    );
    if (processed && processed.blob) return processed.blob;
    if (processed && processed.url) return await (await fetch(processed.url)).blob();
    return await getCurrentBlob(fileObj);
}

// Save Images -> Separate Images (Batch JPG downloads using cache directly), strictly jpg
async function saveSeparateImages() {
    if (STATE.files.length === 0 || STATE.compiling) return;
    closeAllStickyDropdowns();
    STATE.compiling = true;
    setStickyActionsDisabled(true);
    updateStickyProgress(true, 'Preparing JPG images...');

    try {
        const total = STATE.files.length;
        const customBase = (STATE.settings.outputFilename || '').trim() ? getCustomBaseFilename('') : '';
        for (let i = 0; i < total; i++) {
            const fileObj = STATE.files[i];
            updateStickyProgress(true, `Saving image ${i + 1} of ${total}...`);

            const cleanName = customBase || (fileObj.name || `image_${i + 1}`).replace(/\.[^/.]+$/, "").replace(/[^\w\s-]/gi, '').trim().replace(/\s+/g, "_") || `image_${i + 1}`;
            const fileName = total > 1 ? `${cleanName}_${i + 1}.jpg` : `${cleanName}${customBase ? '' : '_extracted'}.jpg`;

            const outBlob = await resolveImageBlobForExport(fileObj, true);
            if (!outBlob) {
                throw new Error(`Missing image data for "${fileObj.name}"`);
            }
            const downloadUrl = URL.createObjectURL(outBlob);

            const link = document.createElement('a');
            link.href = downloadUrl;
            link.download = fileName;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);

            setTimeout(() => URL.revokeObjectURL(downloadUrl), 10000);

            if (i < total - 1) {
                await delay(350);
            }
        }
        showToast(`Saved ${total} separate JPG image${total > 1 ? 's' : ''}!`, { type: 'success' });
    } catch (err) {
        console.error('Save Separate Images failed:', err);
        showToast('An error occurred while saving JPG images.', { type: 'error' });
    } finally {
        STATE.compiling = false;
        updateStickyProgress(false);
        setStickyActionsDisabled(false);
        updateUIState();
    }
}

// 2nd: Save Images -> Zip Images (All images packaged into .zip)
// Save Images -> Zip Images (Uses already-compressed cache directly, 0% extra GPU)
async function saveZipImages() {
    if (STATE.files.length === 0 || STATE.compiling) return;
    closeAllStickyDropdowns();

    if (typeof JSZip === 'undefined') {
        showToast('JSZip library is not loaded. Please refresh and try again.', { type: 'error' });
        return;
    }

    STATE.compiling = true;
    setStickyActionsDisabled(true);
    updateStickyProgress(true, 'Preparing images for ZIP...');

    try {
        const zip = new JSZip();
        const total = STATE.files.length;

        for (let i = 0; i < total; i++) {
            updateStickyProgress(true, `Adding image ${i + 1} of ${total}...`);
            const fileObj = STATE.files[i];
            const cleanName = (fileObj.name || `image_${i + 1}`).replace(/\.[^/.]+$/, "").replace(/[^\w\s-]/gi, '').trim().replace(/\s+/g, "_") || `image_${i + 1}`;
            const finalBlob = await resolveImageBlobForExport(fileObj, false);
            if (!finalBlob) {
                throw new Error(`Missing image data for "${fileObj.name}"`);
            }

            const ext = (finalBlob.type && finalBlob.type.includes('png')) ? 'png' : 'jpg';
            const fileName = total > 1 ? `${cleanName}_${i + 1}.${ext}` : `${cleanName}.${ext}`;

            zip.file(fileName, finalBlob);
        }

        updateStickyProgress(true, 'Compressing ZIP archive (0%)...');
        const zipBlob = await zip.generateAsync(
            { type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } },
            (meta) => {
                if (meta.percent) {
                    updateStickyProgress(true, `Compressing ZIP (${Math.round(meta.percent)}%)...`);
                }
            }
        );

        const zipName = `${getCustomBaseFilename('pictopdf_images')}.zip`;
        const zipUrl = URL.createObjectURL(zipBlob);
        const link = document.createElement('a');
        link.href = zipUrl;
        link.download = zipName;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setTimeout(() => URL.revokeObjectURL(zipUrl), 15000);

        showToast(`Saved ${total} images in ${zipName}`, { type: 'success' });
    } catch (err) {
        console.error('Save Zip Images failed:', err);
        showToast('An error occurred while creating the ZIP archive.', { type: 'error' });
    } finally {
        STATE.compiling = false;
        updateStickyProgress(false);
        setStickyActionsDisabled(false);
        updateUIState();
    }
}

/* ==========================================================================
   Image Extraction & Saving
   ========================================================================== */
// Per-card "Save Image" button: uses cache directly
async function downloadSingleImage(index) {
    const fileObj = STATE.files[index];
    if (!fileObj) return;

    try {
        const cleanName = fileObj.name.replace(/\.[^/.]+$/, "").replace(/[^\w\s-]/gi, '').replace(/\s+/g, "_");
        const fileName = `${cleanName}_extracted.jpg`;

        const outBlob = await resolveImageBlobForExport(fileObj, true);
        if (!outBlob) {
            throw new Error('Could not read image data');
        }
        const downloadUrl = URL.createObjectURL(outBlob);

        const link = document.createElement('a');
        link.href = downloadUrl;
        link.download = fileName;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);

        setTimeout(() => URL.revokeObjectURL(downloadUrl), 10000);
    } catch (err) {
        console.error("Failed to download image:", err);
        showToast("Failed to download image. Please try again.", { type: 'error' });
    }
}

function createPdfDocConfig(pageConfig) {
    const docConfig = {
        orientation: pageConfig.pageW > pageConfig.pageH ? 'l' : 'p',
        unit: 'pt',
        format: [pageConfig.pageW, pageConfig.pageH],
        compress: true
    };
    if (STATE.settings.enablePassword && STATE.settings.pdfPassword) {
        docConfig.encryption = {
            userPermissions: ["print", "modify", "copy", "annot-forms"],
            userPassword: STATE.settings.pdfPassword,
            ownerPassword: STATE.settings.pdfPassword
        };
    }
    return docConfig;
}

async function resolveProcessedImageSource(processedImage) {
    if (processedImage.getUint8Array) {
        const arr = await processedImage.getUint8Array();
        if (arr) return arr;
    } else if (processedImage.blob) {
        return new Uint8Array(await processedImage.blob.arrayBuffer());
    }
    return processedImage.url;
}

async function compilePDFDocument(progressCallback, cancellationToken = null, forceMode = null) {
    const count = STATE.files.length;
    if (count === 0) return null;

    const mode = forceMode || STATE.settings.mergeMode;

    if (mode === 'single') {
        let doc = null;
        const lookahead = isMobileDevice() ? 2 : 4;
        const pendingWindow = new Array(count);

        const enqueuePage = (idx) => {
            if (idx >= count || pendingWindow[idx]) return;
            const item = STATE.files[idx];
            pendingWindow[idx] = processQualityRatio(
                null,
                item.type,
                item.quality || 100,
                item.currentBytes || item.originalBytes,
                item,
                false
            );
        };

        for (let k = 0; k < Math.min(lookahead, count); k++) {
            enqueuePage(k);
        }

        for (let i = 0; i < count; i++) {
            if (cancellationToken && cancellationToken.cancelled) return null;
            if (progressCallback) await progressCallback(i, count);

            enqueuePage(i + lookahead);

            const imgData = STATE.files[i];
            const processedImage = await pendingWindow[i];
            pendingWindow[i] = null;

            const imageBytes = processedImage.byteSize || imgData.currentBytes || imgData.originalBytes;
            imgData.exactPdfSize = imageBytes + 1500;
            imgData.sizeFingerprint = getFileSizeFingerprint(imgData);

            const usedPageSize = (imgData.pageSizeOverride && imgData.pageSizeOverride !== 'global') ? imgData.pageSizeOverride : STATE.settings.pageSize;
            const usedMargin = (imgData.marginOverride && imgData.marginOverride !== 'global') ? imgData.marginOverride : STATE.settings.margin;

            const pageConfig = getPageDimensionsAndImageBounds(
                imgData.width,
                imgData.height,
                usedPageSize,
                STATE.settings.orientation,
                usedMargin,
                STATE.settings.imageFitting
            );

            const docConfig = createPdfDocConfig(pageConfig);

            if (i === 0) {
                doc = new jsPDF(docConfig);
            } else {
                doc.addPage([pageConfig.pageW, pageConfig.pageH], pageConfig.pageW > pageConfig.pageH ? 'l' : 'p');
            }

            const imageSource = await resolveProcessedImageSource(processedImage);

            doc.addImage(
                imageSource,
                processedImage.format,
                pageConfig.imgX,
                pageConfig.imgY,
                pageConfig.imgW,
                pageConfig.imgH
            );

            if (STATE.settings.watermarkText && STATE.settings.watermarkText.trim()) {
                applyWatermark(doc, pageConfig, STATE.settings.watermarkText.trim());
            }
        }

        if (progressCallback) await progressCallback(count, count);
        const blob = doc.output('blob');
        return { doc, blob, size: blob.size };
    } else {
        const docs = [];
        const blobs = [];
        let totalSize = 0;

        for (let i = 0; i < count; i++) {
            if (cancellationToken && cancellationToken.cancelled) return null;
            if (progressCallback) await progressCallback(i, count);

            const imgData = STATE.files[i];
            const quality = imgData.quality || 100;

            const processedImage = await processQualityRatio(
                null,
                imgData.type,
                quality,
                imgData.currentBytes || imgData.originalBytes,
                imgData,
                false
            );

            const usedPageSize = (imgData.pageSizeOverride && imgData.pageSizeOverride !== 'global') ? imgData.pageSizeOverride : STATE.settings.pageSize;
            const usedMargin = (imgData.marginOverride && imgData.marginOverride !== 'global') ? imgData.marginOverride : STATE.settings.margin;

            const pageConfig = getPageDimensionsAndImageBounds(
                imgData.width,
                imgData.height,
                usedPageSize,
                STATE.settings.orientation,
                usedMargin,
                STATE.settings.imageFitting
            );

            const itemDoc = new jsPDF(createPdfDocConfig(pageConfig));
            const itemImageSource = await resolveProcessedImageSource(processedImage);

            itemDoc.addImage(
                itemImageSource,
                processedImage.format,
                pageConfig.imgX,
                pageConfig.imgY,
                pageConfig.imgW,
                pageConfig.imgH
            );

            if (STATE.settings.watermarkText && STATE.settings.watermarkText.trim()) {
                applyWatermark(itemDoc, pageConfig, STATE.settings.watermarkText.trim());
            }

            const itemBlob = itemDoc.output('blob');
            totalSize += itemBlob.size;

            imgData.exactPdfSize = itemBlob.size;
            imgData.sizeFingerprint = getFileSizeFingerprint(imgData);

            docs.push(itemDoc);
            blobs.push(itemBlob);
        }

        if (progressCallback) await progressCallback(count, count);
        return { docs, blobs, size: totalSize };
    }
}
if (typeof window !== 'undefined') window.compilePDFDocument = compilePDFDocument;
function applyWatermark(doc, pageConfig, text) {
    const cleanText = (text || '').trim();
    if (!cleanText) return;

    const minDim = Math.min(pageConfig.pageW, pageConfig.pageH);
    const maxSpan = Math.hypot(pageConfig.pageW, pageConfig.pageH) * 0.68;
    let fontSize = Math.max(12, Math.min(220, minDim * 0.11));

    const hasGState = typeof doc.GState === 'function' &&
        typeof doc.setGState === 'function' &&
        typeof doc.saveGraphicsState === 'function' &&
        typeof doc.restoreGraphicsState === 'function';

    if (hasGState) doc.saveGraphicsState();
    try {
        if (hasGState) {
            doc.setGState(new doc.GState({ opacity: 0.36 }));
            doc.setTextColor(128, 128, 134);
        } else {
            doc.setTextColor(150, 150, 150);
        }
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(fontSize);
        const measuredW = typeof doc.getTextWidth === 'function' ? doc.getTextWidth(cleanText) : 0;
        if (measuredW > maxSpan && measuredW > 0) {
            fontSize = Math.max(10, fontSize * (maxSpan / measuredW));
            doc.setFontSize(fontSize);
        }
        doc.text(cleanText, pageConfig.pageW / 2, pageConfig.pageH / 2, {
            align: 'center',
            baseline: 'middle',
            angle: 45
        });
    } finally {
        if (hasGState) doc.restoreGraphicsState();
    }
}

// Built-in client-side compression
let activeCanvasTasks = 0;
const canvasTaskWaiters = [];
const qualityRatioCache = new Map();

function getQualityCacheBucketKey(fileObj, fallbackSource = null) {
    if (fileObj && fileObj.id !== undefined) {
        return `${fileObj.id}:${fileObj.editCount || 0}`;
    }
    return fallbackSource;
}

function evictQualityCacheBucket(bucketKey) {
    const bucket = qualityRatioCache.get(bucketKey);
    if (!bucket) return;
    qualityRatioCache.delete(bucketKey);
    for (const entryPromise of bucket.values()) {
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
    const timeoutMs = isMobileDevice() ? 4000 : 8000;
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
    const timeoutMs = isMobileDevice() ? 4000 : 8000;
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
async function processQualityRatio(sourceData, mimeType, quality, knownByteSize = null, fileObj = null, onlyByteSize = false) {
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

        // Step 1: Pre-warm / reuse decoded ImageBitmap (0ms subsequent draw lag)
        const hadCachedBitmap = Boolean(fileObj && fileObj._cachedBitmap);
        let bitmap = hadCachedBitmap ? fileObj._cachedBitmap : null;
        let createdTempBitmap = false;
        if (!bitmap && sourceBlob && typeof createImageBitmap === 'function') {
            try {
                bitmap = await createImageBitmap(sourceBlob);
                createdTempBitmap = true;
                if (fileObj && !(onlyByteSize && isMobileDevice())) {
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

function getPageDimensionsAndImageBounds(imgW, imgH, pageSize, orientation, marginType, imageFitting) {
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

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function getFileSizeFingerprint(fileObj) {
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

function scheduleSizeBadgeUpdates() {
    if (sizeBadgeUpdateFrame !== null) return;
    sizeBadgeUpdateFrame = requestAnimationFrame(() => {
        sizeBadgeUpdateFrame = null;
        updateIndividualSizeBadges();
        updateEstimatedTotalFromIndividualSizes();
    });
}

async function processStaleIndexesInBatches(indexes, generation) {
    const batchSize = getCanvasConcurrency();
    for (let start = 0; start < indexes.length; start += batchSize) {
        if (generation !== imageEstimateGeneration) return;
        const batch = indexes.slice(start, start + batchSize);
        await Promise.all(batch.map(index =>
            calculateSingleImagePdfSize(STATE.files[index], index, generation)
        ));
        await new Promise(resolve => requestAnimationFrame(resolve));
    }
    scheduleSizeBadgeUpdates();
}

async function calculateSingleImagePdfSize(fileObj, index, generation) {
    if (!fileObj || generation !== imageEstimateGeneration) return;
    const quality = fileObj.quality || 100;
    const processedImage = await processQualityRatio(
        null,
        fileObj.type,
        quality,
        fileObj.currentBytes || fileObj.originalBytes,
        fileObj,
        true
    );
    if (generation !== imageEstimateGeneration) return;
    const fingerprint = getFileSizeFingerprint(fileObj);
    const exactSize = (processedImage.byteSize || 0) + 1500;

    if (STATE.files[index] === fileObj && getFileSizeFingerprint(fileObj) === fingerprint) {
        fileObj.exactPdfSize = exactSize;
        fileObj.sizeFingerprint = fingerprint;
        scheduleSizeBadgeUpdates();
    }
}

function updateEstimatedTotalFromIndividualSizes() {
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
function debouncedRecalculate(targetIndex = null, delay = 400) {
    if (_recalcDebounceTimer !== null) {
        clearTimeout(_recalcDebounceTimer);
    }
    _recalcDebounceTimer = setTimeout(() => {
        _recalcDebounceTimer = null;
        recalculateEstimatedPDFSize(targetIndex);
    }, delay);
}

function recalculateEstimatedPDFSize(targetIndex = null) {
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
        processStaleIndexesInBatches(staleIndexes, imageEstimateGeneration)
            .catch(error => console.warn('Failed to calculate individual image size:', error));
    }
}

function updateIndividualSizeBadges() {
    const badges = DOM.imageListContainer.querySelectorAll('.individual-pdf-size-badge');
    badges.forEach(badge => {
        const idx = parseInt(badge.getAttribute('data-index'));
        const fileObj = STATE.files[idx];
        if (fileObj) {
            const sizeIsCurrent = fileObj.exactPdfSize &&
                fileObj.sizeFingerprint === getFileSizeFingerprint(fileObj);
            if (sizeIsCurrent) {
                updateSizeBadge(badge, 'Size', fileObj.exactPdfSize);
            } else {
                updateSizeBadge(badge, 'Size', 'wait');
            }
        }
    });
}

// ==========================================================================
// Edit Modal & Canvas Slicing Engine
// ==========================================================================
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

function openEditInterface(index) {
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

    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';

    DOM.editModal.style.display = 'flex';

    document.querySelectorAll('.edit-tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.edit-panel').forEach(p => p.classList.remove('active'));
    document.querySelector('[data-tab="tab-crop"]').classList.add('active');
    document.getElementById('tab-crop').classList.add('active');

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
    if (DOM.btnResizeModePx) DOM.btnResizeModePx.classList.toggle('active', !isPct);
    if (DOM.btnResizeModePct) DOM.btnResizeModePct.classList.toggle('active', isPct);
    if (DOM.resizePxGroup) DOM.resizePxGroup.style.display = isPct ? 'none' : 'flex';
    if (DOM.resizePercentGroup) DOM.resizePercentGroup.style.display = isPct ? 'flex' : 'none';

    if (DOM.btnResizeFit) DOM.btnResizeFit.classList.toggle('active', r.fitMode !== 'stretch');
    if (DOM.btnResizeStretch) DOM.btnResizeStretch.classList.toggle('active', r.fitMode === 'stretch');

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

document.addEventListener('DOMContentLoaded', () => {
    initEditEvents();
});

function initEditEvents() {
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

            document.querySelectorAll('.edit-tab-btn').forEach(b => b.classList.remove('active'));
            document.querySelectorAll('.edit-panel').forEach(p => p.classList.remove('active'));

            const panel = document.getElementById(target.getAttribute('data-tab'));
            target.classList.add('active');
            panel.classList.add('active');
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
        if (!DOM.editModal || DOM.editModal.style.display === 'none' || editState.index === -1) return;
        if (editModalResizeTimer !== null) clearTimeout(editModalResizeTimer);
        editModalResizeTimer = setTimeout(() => {
            editModalResizeTimer = null;
            requestAnimationFrame(() => syncCropWorkspaceBounds(true));
        }, 60);
    });

    window.addEventListener('keydown', (e) => {
        if (!DOM.editModal || DOM.editModal.style.display === 'none') return;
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

function closeEditInterface() {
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

async function applyImageEdits() {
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
            updateUIState();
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
        updateUIState();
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

async function resetEdits(index) {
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

        updateUIState();
        recalculateEstimatedPDFSize(index);
    } catch (err) {
        console.error('Failed to reset edits:', err);
        showToast('Could not restore original image.', { type: 'error' });
    }
}

// Per-card "Save PDF" button: uses cache directly
async function downloadSinglePDF(index) {
    const fileObj = STATE.files[index];
    if (!fileObj) return;

    const btn = document.querySelector(`.image-item-node[data-index="${index}"] .btn-save-pdf-node`);
    if (btn) btn.innerHTML = '<i data-lucide="loader" class="spin"></i> Saving...';
    if (typeof lucide !== 'undefined') {
        lucide.createIcons({ nodes: btn ? [btn] : undefined });
    }

    try {
        const quality = fileObj.quality || 100;
        const processedResult = await processQualityRatio(
            null,
            fileObj.type,
            quality,
            fileObj.currentBytes || fileObj.originalBytes,
            fileObj,
            false
        );

        const usedPageSize = (fileObj.pageSizeOverride && fileObj.pageSizeOverride !== 'global') ? fileObj.pageSizeOverride : STATE.settings.pageSize;
        const usedMargin = (fileObj.marginOverride && fileObj.marginOverride !== 'global') ? fileObj.marginOverride : STATE.settings.margin;

        const pageConfig = getPageDimensionsAndImageBounds(
            fileObj.width,
            fileObj.height,
            usedPageSize,
            STATE.settings.orientation,
            usedMargin,
            STATE.settings.imageFitting
        );

        const doc = new jsPDF(createPdfDocConfig(pageConfig));
        const singleImageSource = await resolveProcessedImageSource(processedResult);

        doc.addImage(
            singleImageSource,
            processedResult.format || 'JPEG',
            pageConfig.imgX,
            pageConfig.imgY,
            pageConfig.imgW,
            pageConfig.imgH
        );

        if (STATE.settings.watermarkText && STATE.settings.watermarkText.trim()) {
            applyWatermark(doc, pageConfig, STATE.settings.watermarkText.trim());
        }

        const originalName = fileObj.name.split('.')[0];
        doc.save(`${originalName}_PicToPDF.pdf`);
    } catch (err) {
        console.error("Failed to generate single PDF", err);
        showToast("Failed to generate PDF for this image.", { type: 'error' });
    } finally {
        updateUIState();
    }
}

// Expose card action functions to window for inline onclick handlers in ES modules
window.openEditInterface = openEditInterface;
window.downloadSingleImage = downloadSingleImage;
window.downloadSinglePDF = downloadSinglePDF;
window.resetEdits = resetEdits;
window.swapFiles = swapFiles;
window.removeFile = removeFile;
