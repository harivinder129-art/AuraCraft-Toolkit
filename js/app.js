/* ==========================================================================
   PicToPDF Application Script (Modular Architecture Entry Point)
   ========================================================================== */

import { STATE, DOM } from './modules/state.js?v=90';
import { initTheme, toggleTheme, setAccentPalette, setTextScale, setVisualTone } from './modules/theme.js?v=91';
import { blobVault } from './modules/blobVault.js?v=90';
import { hasFiles, bindArrowKeyNav, initGlobalRangeTouchGuard, prewarmFileBitmap, showToast } from './modules/mediaHelpers.js?v=98';
import { debouncedRecalculate } from './modules/compression.js?v=98';
import {
    setPdfExportCallbacks,
    initStickyMenuAccessibility,
    toggleStickyDropdown,
    closeAllStickyDropdowns,
    exportSinglePDF,
    exportSeparatePDFs,
    saveSeparateImages,
    saveZipImages,
    downloadSingleImage,
    downloadSinglePDF
} from './modules/pdfExport.js?v=98';
import {
    isEditModalOpen,
    initEditEvents,
    openEditInterface,
    resetEdits,
    cleanupEditResources
} from './modules/editor.js?v=101';
import {
    setMobileActiveTab,
    initWorkspaceListDelegation,
    clearAllFiles,
    updateUIState,
    reverseFilesOrder,
    removeFile,
    renderVirtualLayoutPreview,
    navigatePreview,
    cleanupWorkspaceMemoryOnExit
} from './modules/workspaceUI.js?v=107';
import {
    handleFileSelection,
    handlePasteEvent,
    handlePasteButtonClick,
    applyBatchQuality,
    processFiles
} from './modules/intake.js?v=106';

if (typeof pdfjsLib !== 'undefined') {
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';
}

function setHeaderDisplayMenuOpen(isOpen) {
    const open = Boolean(isOpen);
    if (DOM.headerDisplayMenuWrapper) {
        DOM.headerDisplayMenuWrapper.classList.toggle('is-open', open);
    }
    if (DOM.headerDisplayMenu) {
        DOM.headerDisplayMenu.setAttribute('aria-hidden', open ? 'false' : 'true');
    }
    if (DOM.btnHeaderMore) {
        DOM.btnHeaderMore.classList.toggle('active', open);
        DOM.btnHeaderMore.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
}

function setAdvancedSettingsOpen(isOpen) {
    const open = Boolean(isOpen);
    if (open) setHeaderDisplayMenuOpen(false);
    if (DOM.settingsCard) {
        DOM.settingsCard.classList.toggle('collapsed', !open);
        DOM.settingsCard.setAttribute('aria-hidden', open ? 'false' : 'true');
    }
    if (DOM.settingsHeader) {
        DOM.settingsHeader.classList.toggle('active', open);
        DOM.settingsHeader.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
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
        if (group.classList.contains('display-control-selector')) return;
        const targetVal = group.classList.contains('margin-selector')
            ? STATE.settings.margin
            : STATE.settings.orientation;
        group.querySelectorAll('.tab-btn').forEach(btn => {
            const isMatch = btn.getAttribute('data-value') === targetVal;
            btn.classList.toggle('active', isMatch);
            btn.setAttribute('aria-checked', String(isMatch));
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
function initOfflineLifecycle() {
    window.addEventListener('offline', () => {
        showToast('Offline mode active — PicToPDF keeps running locally on your device.', { duration: 3500 });
    });
    window.addEventListener('online', () => {
        showToast('Back online.', { type: 'success', duration: 2500 });
    });

    // Clean up temporary caches, processed blobs, and worker memory when closing (preserve bfcache if persisted)
    window.addEventListener('pagehide', (e) => {
        if (e && e.persisted) return;
        cleanupEditResources();
        cleanupWorkspaceMemoryOnExit();
    });

    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState !== 'visible') return;
            blobVault.ensureConnection().catch(() => { });
            if (STATE.files.length > 0 && !isEditModalOpen()) {
                const activeFile = STATE.files[STATE.activePageIdx] || STATE.files[0];
                if (activeFile) prewarmFileBitmap(activeFile);
            }
        });
    }

    if ('serviceWorker' in navigator) {
        const hadController = Boolean(navigator.serviceWorker.controller);
        let notifiedUpdate = false;
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (!hadController || notifiedUpdate) return;
            notifiedUpdate = true;
            showToast('Offline app updated cleanly.', {
                type: 'success',
                actionLabel: 'Reload',
                onAction: () => window.location.reload()
            });
        });
    }
}

function initLaunchQueueHandler() {
    if (typeof window === 'undefined' || !('launchQueue' in window) || typeof window.launchQueue?.setConsumer !== 'function') {
        return;
    }
    window.launchQueue.setConsumer(async (launchParams) => {
        if (!launchParams || !Array.isArray(launchParams.files) || launchParams.files.length === 0) return;
        const files = [];
        for (const handle of launchParams.files) {
            if (handle && typeof handle.getFile === 'function') {
                try {
                    files.push(await handle.getFile());
                } catch (_) { }
            }
        }
        if (files.length > 0) {
            await processFiles(files);
        }
    });
}

document.addEventListener('DOMContentLoaded', () => {
    blobVault.cleanupStaleRecords().catch(() => { });
    blobVault.setStorageWarningHandler(() => {
        showToast('Device storage is low — keeping active files in memory. Export or clear unused pages to stay smooth.', {
            type: 'warning',
            duration: 6000
        });
    });
    blobVault.requestPersistentStorage({ onlyStandalone: true }).catch(() => { });
    initOfflineLifecycle();
    initLaunchQueueHandler();
    initTheme();
    loadPreferences();
    setPdfExportCallbacks({ updateUIState, setAdvancedSettingsOpen });
    initEditEvents({ updateUIState });
    initWorkspaceListDelegation({ openEditInterface, downloadSingleImage, downloadSinglePDF, resetEdits });
    initStickyMenuAccessibility();
    initEventListeners();
    if (typeof lucide !== 'undefined') {
        lucide.createIcons();
    }
    updateUIState();
});

/* ==========================================================================
   Event Bindings
   ========================================================================== */
function initEventListeners() {
    initGlobalRangeTouchGuard();

    const tabBtnFiles = document.getElementById('tabBtnFiles');
    const tabBtnPreview = document.getElementById('tabBtnPreview');
    if (tabBtnFiles && tabBtnPreview && DOM.imageListCard) {
        tabBtnFiles.addEventListener('click', () => {
            setMobileActiveTab('files');
        });

        tabBtnPreview.addEventListener('click', () => {
            setMobileActiveTab('preview');
            renderVirtualLayoutPreview();
        });

        bindArrowKeyNav(document.querySelector('.mobile-segmented-pill'), '.mobile-tab-btn', { activateOnMove: true });
    }

    if (DOM.settingsHeader && DOM.settingsCard) {
        DOM.settingsHeader.addEventListener('click', (e) => {
            e.stopPropagation();
            closeAllStickyDropdowns();
            setHeaderDisplayMenuOpen(false);
            setAdvancedSettingsOpen(DOM.settingsCard.classList.contains('collapsed'));
        });

        document.addEventListener('click', (e) => {
            if (!DOM.settingsCard.classList.contains('collapsed') && !DOM.settingsCard.contains(e.target) && e.target !== DOM.settingsHeader && !DOM.settingsHeader.contains(e.target)) {
                setAdvancedSettingsOpen(false);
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

    if (DOM.btnHeaderMore && DOM.headerDisplayMenuWrapper) {
        DOM.btnHeaderMore.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            closeAllStickyDropdowns();
            setAdvancedSettingsOpen(false);
            const willOpen = !DOM.headerDisplayMenuWrapper.classList.contains('is-open');
            setHeaderDisplayMenuOpen(willOpen);
        });

        document.addEventListener('click', (e) => {
            if (
                DOM.headerDisplayMenuWrapper.classList.contains('is-open') &&
                !DOM.headerDisplayMenuWrapper.contains(e.target)
            ) {
                setHeaderDisplayMenuOpen(false);
            }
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
            STATE.compiledCache = null;
            debouncedRecalculate(null, 150);
        });

        DOM.pdfPassword.addEventListener('input', (e) => {
            STATE.settings.pdfPassword = e.target.value;
            STATE.compiledCache = null;
            debouncedRecalculate(null, 250);
        });
    }

    if (DOM.watermarkText) {
        DOM.watermarkText.addEventListener('input', (e) => {
            STATE.settings.watermarkText = e.target.value;
            STATE.compiledCache = null;
            savePreferences();
            renderVirtualLayoutPreview();
            debouncedRecalculate(null, 250);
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
            setHeaderDisplayMenuOpen(false);
            toggleStickyDropdown(DOM.stickyPdfDropdown);
        });
    }

    if (DOM.btnStickySaveImages) {
        DOM.btnStickySaveImages.addEventListener('click', (e) => {
            e.stopPropagation();
            if (STATE.files.length === 0 || STATE.compiling) return;
            setHeaderDisplayMenuOpen(false);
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
            if (DOM.headerDisplayMenuWrapper && DOM.headerDisplayMenuWrapper.classList.contains('is-open')) {
                const restoreBtnFocus = DOM.headerDisplayMenu && DOM.headerDisplayMenu.contains(document.activeElement);
                setHeaderDisplayMenuOpen(false);
                if (restoreBtnFocus && DOM.btnHeaderMore) DOM.btnHeaderMore.focus();
            }
            if (DOM.settingsCard && !DOM.settingsCard.classList.contains('collapsed')) {
                setAdvancedSettingsOpen(false);
            }
            return;
        }

        if (isEditModalOpen() || STATE.files.length === 0 || STATE.compiling) return;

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
        if (group.classList.contains('display-control-selector')) return;
        const buttons = group.querySelectorAll('.tab-btn');
        buttons.forEach(btn => {
            btn.addEventListener('click', () => {
                buttons.forEach(b => {
                    b.classList.remove('active');
                    b.setAttribute('aria-checked', 'false');
                });
                btn.classList.add('active');
                btn.setAttribute('aria-checked', 'true');

                const value = btn.getAttribute('data-value');
                if (group.classList.contains('margin-selector')) {
                    STATE.settings.margin = value;
                } else {
                    STATE.settings.orientation = value;
                }
                STATE.compiledCache = null;
                savePreferences();
                updateUIState();
            });
        });
        bindArrowKeyNav(group, '.tab-btn', { activateOnMove: true });
    });

    if (DOM.accentSelector) {
        DOM.accentSelector.querySelectorAll('.accent-swatch-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                setAccentPalette(btn.getAttribute('data-value'));
            });
        });
        bindArrowKeyNav(DOM.accentSelector, '.accent-swatch-btn', { activateOnMove: true });
    }

    if (DOM.textScaleSelector) {
        DOM.textScaleSelector.querySelectorAll('.tab-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                setTextScale(btn.getAttribute('data-value'));
            });
        });
        bindArrowKeyNav(DOM.textScaleSelector, '.tab-btn', { activateOnMove: true });
    }

    if (DOM.toneSelector) {
        DOM.toneSelector.querySelectorAll('.tab-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                setVisualTone(btn.getAttribute('data-value'));
            });
        });
        bindArrowKeyNav(DOM.toneSelector, '.tab-btn', { activateOnMove: true });
    }
}

