/* ==========================================================================
   PicToPDF Sticky Export Bar, PDF Compilation & Image Download Engine
   ========================================================================== */

import { STATE, DOM } from './state.js?v=87';
import {
    isMobileDevice,
    getCurrentBlob,
    getCustomBaseFilename,
    showToast,
    delay
} from './mediaHelpers.js?v=94';
import {
    qualityRatioCache,
    getQualityCacheBucketKey,
    processQualityRatio,
    getPageDimensionsAndImageBounds,
    getFileSizeFingerprint
} from './compression.js?v=94';

const { jsPDF } = window.jspdf;

let _onUpdateUIState = () => { };
let _onSetAdvancedSettingsOpen = () => { };
const _activeSinglePdfSaves = new Set();
const _activeSingleImageSaves = new Set();

export function setPdfExportCallbacks({ updateUIState, setAdvancedSettingsOpen } = {}) {
    if (typeof updateUIState === 'function') _onUpdateUIState = updateUIState;
    if (typeof setAdvancedSettingsOpen === 'function') _onSetAdvancedSettingsOpen = setAdvancedSettingsOpen;
}

export function toggleStickyDropdown(dropdownEl, options = {}) {
    if (!dropdownEl) return;
    const { focusFirst = false, focusLast = false } = options;
    const wasOpen = dropdownEl.classList.contains('is-open');
    closeAllStickyDropdowns();
    if (!wasOpen || focusFirst || focusLast) {
        _onSetAdvancedSettingsOpen(false);
        dropdownEl.classList.add('is-open');
        const trigger = dropdownEl.querySelector('.sticky-action-btn');
        if (trigger) trigger.setAttribute('aria-expanded', 'true');
        if (focusFirst || focusLast) {
            const items = Array.from(dropdownEl.querySelectorAll('[role="menuitem"]:not([disabled])'));
            const target = focusLast ? items[items.length - 1] : items[0];
            if (target) target.focus();
        }
    }
}

export function closeAllStickyDropdowns() {
    document.querySelectorAll('.sticky-dropdown-wrapper').forEach(wrapper => {
        wrapper.classList.remove('is-open');
        const trigger = wrapper.querySelector('.sticky-action-btn');
        if (trigger) trigger.setAttribute('aria-expanded', 'false');
    });
}

export function initStickyMenuAccessibility() {
    document.querySelectorAll('.sticky-dropdown-wrapper').forEach(wrapper => {
        const trigger = wrapper.querySelector('.sticky-action-btn');
        const menuCard = wrapper.querySelector('.sticky-menu-card');
        if (trigger) {
            trigger.addEventListener('keydown', (e) => {
                if (trigger.disabled) return;
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    toggleStickyDropdown(wrapper, {
                        focusFirst: e.key === 'ArrowDown',
                        focusLast: e.key === 'ArrowUp'
                    });
                }
            });
        }
        if (menuCard) {
            menuCard.addEventListener('keydown', (e) => {
                const items = Array.from(menuCard.querySelectorAll('[role="menuitem"]:not([disabled])'));
                if (items.length === 0) return;
                const currentIdx = items.indexOf(document.activeElement);

                if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    items[(currentIdx + 1) % items.length].focus();
                } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    items[(currentIdx - 1 + items.length) % items.length].focus();
                } else if (e.key === 'Home') {
                    e.preventDefault();
                    items[0].focus();
                } else if (e.key === 'End') {
                    e.preventDefault();
                    items[items.length - 1].focus();
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    closeAllStickyDropdowns();
                    if (trigger) trigger.focus();
                } else if (e.key === 'Tab') {
                    closeAllStickyDropdowns();
                }
            });
        }
    });
}

export function updateStickyProgress(show, text = '') {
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
export function setStickyActionsDisabled(disabled) {
    if (DOM.btnStickyExportPdf) DOM.btnStickyExportPdf.disabled = disabled;
    if (DOM.btnStickySaveImages) DOM.btnStickySaveImages.disabled = disabled;
}

// 1st: Export PDF -> Single PDF (Multi-page)
export async function exportSinglePDF() {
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
        _onUpdateUIState();
    }
}

// 1st: Export PDF -> Separate PDFs (Batch individual PDFs)
export async function exportSeparatePDFs() {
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
        _onUpdateUIState();
    }
}

export async function resolveImageBlobForExport(fileObj, forceJpeg = true) {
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
export async function saveSeparateImages() {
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
        _onUpdateUIState();
    }
}

// 2nd: Save Images -> Zip Images (All images packaged into .zip)
// Save Images -> Zip Images (Uses already-compressed cache directly, 0% extra GPU)
export async function saveZipImages() {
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
        _onUpdateUIState();
    }
}

/* ==========================================================================
   Image Extraction & Saving
   ========================================================================== */
// Per-card "Save Image" button: uses cache directly
export async function downloadSingleImage(index) {
    const fileObj = STATE.files[index];
    if (!fileObj || _activeSingleImageSaves.has(fileObj.id)) return;

    const btn = document.querySelector(`.image-item-node[data-file-id="${fileObj.id}"] [data-action="save-image"]`)
        || document.querySelector(`.image-item-node[data-index="${index}"] [data-action="save-image"]`);
    _activeSingleImageSaves.add(fileObj.id);
    if (btn) btn.disabled = true;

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
    } finally {
        _activeSingleImageSaves.delete(fileObj.id);
        const activeBtn = (btn && btn.isConnected)
            ? btn
            : document.querySelector(`.image-item-node[data-file-id="${fileObj.id}"] [data-action="save-image"]`);
        if (activeBtn) activeBtn.disabled = false;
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

export async function compilePDFDocument(progressCallback, cancellationToken = null, forceMode = null) {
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
export function applyWatermark(doc, pageConfig, text) {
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

function findCardSavePdfButton(fileObj, fallbackIndex) {
    if (fileObj && fileObj.id !== undefined) {
        const byId = document.querySelector(`.image-item-node[data-file-id="${fileObj.id}"] .btn-save-pdf-node`);
        if (byId) return byId;
    }
    return document.querySelector(`.image-item-node[data-index="${fallbackIndex}"] .btn-save-pdf-node`);
}

function setSavePdfButtonSaving(btn, isSaving) {
    if (!btn) return;
    btn.disabled = isSaving;
    if (isSaving) {
        btn.setAttribute('aria-busy', 'true');
        btn.innerHTML = '<i data-lucide="loader" class="spin"></i> Saving...';
    } else {
        btn.removeAttribute('aria-busy');
        btn.innerHTML = '<i data-lucide="file-text"></i> Save PDF';
    }
    if (typeof lucide !== 'undefined') {
        lucide.createIcons({ nodes: [btn] });
    }
}

// Per-card "Save PDF" button: uses cache directly
export async function downloadSinglePDF(index) {
    const fileObj = STATE.files[index];
    if (!fileObj || _activeSinglePdfSaves.has(fileObj.id)) return;

    _activeSinglePdfSaves.add(fileObj.id);
    const btn = findCardSavePdfButton(fileObj, index);
    setSavePdfButtonSaving(btn, true);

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
        _activeSinglePdfSaves.delete(fileObj.id);
        const activeBtn = (btn && btn.isConnected) ? btn : findCardSavePdfButton(fileObj, STATE.files.indexOf(fileObj));
        setSavePdfButtonSaving(activeBtn, false);
        _onUpdateUIState();
    }
}
