/* ==========================================================================
   PicToPDF Reusable Multi-Worker PDF Page Rasterizer
   (Single-Pass Password Unlock + OffscreenCanvas + Image-PDF Fast Path)
   ========================================================================== */

importScripts('./pdf.worker.min.js', './pdf.min.js');

const MAX_FACTORY_POOL_SIZE = 4;
const pooledFactoryCanvases = [];
let reusablePageCanvas = null;
let reusablePageCtx = null;
let reusableThumbCanvas = null;
let reusableThumbCtx = null;

class OffscreenCanvasFactory {
    create(width, height) {
        const w = Math.max(1, Math.round(width));
        const h = Math.max(1, Math.round(height));
        if (pooledFactoryCanvases.length > 0) {
            const entry = pooledFactoryCanvases.pop();
            if (entry.canvas.width !== w) entry.canvas.width = w;
            if (entry.canvas.height !== h) entry.canvas.height = h;
            entry.context.setTransform(1, 0, 0, 1, 0, 0);
            entry.context.clearRect(0, 0, w, h);
            return entry;
        }
        const canvas = new OffscreenCanvas(w, h);
        return { canvas, context: canvas.getContext('2d') };
    }

    reset(canvasAndContext, width, height) {
        const w = Math.max(1, Math.round(width));
        const h = Math.max(1, Math.round(height));
        if (canvasAndContext.canvas.width !== w) canvasAndContext.canvas.width = w;
        if (canvasAndContext.canvas.height !== h) canvasAndContext.canvas.height = h;
        canvasAndContext.context.setTransform(1, 0, 0, 1, 0, 0);
        canvasAndContext.context.clearRect(0, 0, w, h);
    }

    destroy(canvasAndContext) {
        if (!canvasAndContext?.canvas) return;
        if (pooledFactoryCanvases.length < MAX_FACTORY_POOL_SIZE) {
            pooledFactoryCanvases.push(canvasAndContext);
            return;
        }
        canvasAndContext.canvas.width = 0;
        canvasAndContext.canvas.height = 0;
        canvasAndContext.canvas = null;
        canvasAndContext.context = null;
    }
}

function drainScratchCanvasPool() {
    while (pooledFactoryCanvases.length > 0) {
        const entry = pooledFactoryCanvases.pop();
        if (!entry?.canvas) continue;
        entry.canvas.width = 0;
        entry.canvas.height = 0;
        entry.canvas = null;
        entry.context = null;
    }
}

function shrinkReusableCanvases() {
    drainScratchCanvasPool();
    if (reusablePageCanvas) {
        reusablePageCanvas.width = 0;
        reusablePageCanvas.height = 0;
        reusablePageCanvas = null;
        reusablePageCtx = null;
    }
    if (reusableThumbCanvas) {
        reusableThumbCanvas.width = 0;
        reusableThumbCanvas.height = 0;
        reusableThumbCanvas = null;
        reusableThumbCtx = null;
    }
}

function getReusablePageSurface(width, height) {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    if (!reusablePageCanvas) {
        reusablePageCanvas = new OffscreenCanvas(w, h);
        reusablePageCtx = reusablePageCanvas.getContext('2d', { alpha: false });
    } else {
        if (reusablePageCanvas.width !== w) reusablePageCanvas.width = w;
        if (reusablePageCanvas.height !== h) reusablePageCanvas.height = h;
    }
    // Reset any page transform and clear to opaque white paper before rendering
    reusablePageCtx.setTransform(1, 0, 0, 1, 0, 0);
    reusablePageCtx.fillStyle = '#ffffff';
    reusablePageCtx.fillRect(0, 0, w, h);
    return { canvas: reusablePageCanvas, ctx: reusablePageCtx };
}

const canvasFactory = new OffscreenCanvasFactory();
let pdfDoc = null;
const pendingPasswordWaiters = new Map();

function computeOptimalRenderScale(baseViewport, defaultScale = 2.0) {
    const maxBaseDim = Math.max(baseViewport.width, baseViewport.height);
    if (!maxBaseDim || maxBaseDim * defaultScale <= 2400) {
        return defaultScale;
    }
    // Keep standard pages (A4/Letter/Legal/A3 <= 1200pt) at full 2.0x; for larger
    // Original-Size photo pages keep >= 2400px detail and never go below native 1.0x
    return Math.max(1.0, Math.min(defaultScale, 2400 / maxBaseDim));
}

async function createThumbBlobFromCanvas(sourceCanvas, maxSize = 160) {
    const srcW = sourceCanvas.width;
    const srcH = sourceCanvas.height;
    if (!srcW || !srcH) return null;
    const thumbScale = Math.min(1, maxSize / Math.max(srcW, srcH));
    const tw = Math.max(1, Math.round(srcW * thumbScale));
    const th = Math.max(1, Math.round(srcH * thumbScale));
    if (!reusableThumbCanvas) {
        reusableThumbCanvas = new OffscreenCanvas(tw, th);
        reusableThumbCtx = reusableThumbCanvas.getContext('2d', { alpha: false });
    } else {
        if (reusableThumbCanvas.width !== tw) reusableThumbCanvas.width = tw;
        if (reusableThumbCanvas.height !== th) reusableThumbCanvas.height = th;
    }
    reusableThumbCtx.setTransform(1, 0, 0, 1, 0, 0);
    reusableThumbCtx.fillStyle = '#ffffff';
    reusableThumbCtx.fillRect(0, 0, tw, th);
    reusableThumbCtx.drawImage(sourceCanvas, 0, 0, tw, th);
    return reusableThumbCanvas.convertToBlob({ type: 'image/jpeg', quality: 0.75 });
}

self.onmessage = async (event) => {
    const msg = event.data;
    if (!msg || !msg.type) return;

    if (msg.type === 'passwordReply') {
        const resolver = pendingPasswordWaiters.get(msg.id);
        if (resolver) {
            pendingPasswordWaiters.delete(msg.id);
            resolver(msg.password);
        }
        return;
    }

    try {
        if (msg.type === 'init') {
            if (pdfDoc) {
                try { await pdfDoc.destroy(); } catch (_) { }
                pdfDoc = null;
            }
            const params = {
                data: new Uint8Array(msg.buffer),
                disableFontFace: true,
                isEvalSupported: false,
                useSystemFonts: false
            };
            if (msg.password !== undefined) {
                params.password = msg.password;
            }

            let cancelledByUser = false;
            const loadingTask = pdfjsLib.getDocument(params);
            if (msg.interactivePassword) {
                loadingTask.onPassword = async (updatePassword, reason) => {
                    const entered = await new Promise((resolve) => {
                        pendingPasswordWaiters.set(msg.id, resolve);
                        self.postMessage({
                            id: msg.id,
                            type: 'needPassword',
                            reason
                        });
                    });
                    if (entered === null || entered === undefined) {
                        cancelledByUser = true;
                        loadingTask.destroy();
                        return;
                    }
                    updatePassword(entered);
                };
            }

            try {
                pdfDoc = await loadingTask.promise;
            } catch (err) {
                pendingPasswordWaiters.delete(msg.id);
                if (cancelledByUser) {
                    self.postMessage({ id: msg.id, ok: true, cancelled: true, numPages: 0 });
                    return;
                }
                throw err;
            }

            self.postMessage({ id: msg.id, ok: true, numPages: pdfDoc.numPages });
            return;
        }

        if (msg.type === 'renderPage') {
            if (!pdfDoc) throw new Error('PDF worker document not initialized');
            const requestedScale = msg.scale || 2.0;
            const page = await pdfDoc.getPage(msg.pageNum);
            const baseViewport = page.getViewport({ scale: 1.0 });
            const scale = computeOptimalRenderScale(baseViewport, requestedScale);
            const viewport = scale === 1.0 ? baseViewport : page.getViewport({ scale });
            const { canvas, ctx } = getReusablePageSurface(viewport.width, viewport.height);

            await page.render({
                canvasContext: ctx,
                viewport,
                intent: 'print',
                annotationMode: pdfjsLib.AnnotationMode?.DISABLE ?? 0,
                canvasFactory
            }).promise;

            const [pageBlob, thumbBlob] = await Promise.all([
                canvas.convertToBlob({ type: 'image/jpeg', quality: 0.98 }),
                createThumbBlobFromCanvas(canvas, 160)
            ]);

            page.cleanup();

            self.postMessage({
                id: msg.id,
                ok: true,
                pageNum: msg.pageNum,
                pageBlob,
                thumbBlob,
                origW: Math.max(1, Math.round(viewport.width / scale)),
                origH: Math.max(1, Math.round(viewport.height / scale))
            });
            return;
        }

        if (msg.type === 'releaseDoc' || msg.type === 'destroy') {
            if (pdfDoc) {
                try { await pdfDoc.destroy(); } catch (_) { }
                pdfDoc = null;
            }
            if (msg.type === 'destroy' || msg.shrinkCanvases) {
                shrinkReusableCanvases();
            } else {
                drainScratchCanvasPool();
            }
            self.postMessage({ id: msg.id, ok: true });
        }
    } catch (err) {
        pendingPasswordWaiters.delete(msg.id);
        self.postMessage({
            id: msg.id,
            ok: false,
            errorName: err?.name || '',
            error: err?.message || String(err)
        });
    }
};
