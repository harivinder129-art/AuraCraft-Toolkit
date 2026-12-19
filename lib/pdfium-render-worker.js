/* ==========================================================================
   PicToPDF Reusable Multi-Worker PDFium WASM + Native Canvas JPEG Rasterizer
   (Shared WebAssembly.Module + PDFium RGBA -> Worker OffscreenCanvas SIMD JPEG
    with C++ libjpeg-turbo fallback + Zero-Copy Single-Pass Password Unlock)
   ========================================================================== */

importScripts('./pdfium-fast.js?v=2');

let _wasmInstancePromise = null;
let _sharedWasmModule = null;
let _hasOpenDoc = false;
let _pageCanvas = null;
let _pageCtx = null;
let _thumbCanvas = null;
let _thumbCtx = null;
const pendingPasswordWaiters = new Map();

const CAN_USE_OFFSCREEN_JPEG = (
    typeof OffscreenCanvas !== 'undefined' &&
    typeof OffscreenCanvas.prototype.convertToBlob === 'function'
);

function getReusableCanvas(existingCanvas, existingCtx, width, height) {
    if (!existingCanvas) {
        const canvas = new OffscreenCanvas(width, height);
        const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
        return { canvas, ctx };
    }
    if (existingCanvas.width !== width) existingCanvas.width = width;
    if (existingCanvas.height !== height) existingCanvas.height = height;
    return { canvas: existingCanvas, ctx: existingCtx };
}

function shrinkCanvases() {
    if (_pageCanvas) {
        _pageCanvas.width = 1;
        _pageCanvas.height = 1;
    }
    if (_thumbCanvas) {
        _thumbCanvas.width = 1;
        _thumbCanvas.height = 1;
    }
}

function getPdfiumInstance(wasmModule = null) {
    if (wasmModule && !_sharedWasmModule) {
        _sharedWasmModule = wasmModule;
    }
    if (_wasmInstancePromise) {
        return _wasmInstancePromise;
    }
    if (typeof self.createPdfiumFastModule !== 'function') {
        return Promise.reject(new Error('createPdfiumFastModule is not loaded'));
    }

    let rejectInstantiate = null;
    const instantiateFailPromise = new Promise((_, reject) => {
        rejectInstantiate = reject;
    });

    const opts = _sharedWasmModule
        ? {
            instantiateWasm(imports, cb) {
                WebAssembly.instantiate(_sharedWasmModule, imports).then((inst) => {
                    cb(inst, _sharedWasmModule);
                }).catch((err) => {
                    console.error('PDFium WASM instantiate failed:', err);
                    if (rejectInstantiate) rejectInstantiate(err);
                });
                return {};
            }
        }
        : {
            locateFile: (file) => (file === 'pdfium-fast.wasm' ? 'pdfium-fast.wasm?v=2' : file)
        };

    _wasmInstancePromise = Promise.race([
        self.createPdfiumFastModule(opts),
        instantiateFailPromise
    ]).then((mod) => {
        mod._pdfium_init();
        return mod;
    }).catch((err) => {
        _wasmInstancePromise = null;
        throw err;
    });

    return _wasmInstancePromise;
}

function withUtf8CString(mod, str, fn) {
    if (str === undefined || str === null) {
        return fn(0);
    }
    const byteLen = mod.lengthBytesUTF8(str) + 1;
    const ptr = mod._malloc(byteLen);
    if (!ptr) throw new Error('WASM out of memory allocating password string');
    mod.stringToUTF8(str, ptr, byteLen);
    try {
        return fn(ptr);
    } finally {
        mod._free(ptr);
    }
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
        if (msg.type === 'warmup') {
            await getPdfiumInstance(msg.wasmModule || null);
            self.postMessage({ id: msg.id, ok: true, warmed: true });
            return;
        }

        if (msg.type === 'init') {
            const mod = await getPdfiumInstance(msg.wasmModule || null);
            if (_hasOpenDoc) {
                mod._pdfium_close_doc(0);
                _hasOpenDoc = false;
            }

            const srcBytes = new Uint8Array(msg.buffer);
            const docPtr = mod._pdfium_alloc(srcBytes.length);
            if (!docPtr) {
                throw new Error('WASM failed to allocate PDF buffer');
            }
            mod.HEAPU8.set(srcBytes, docPtr);

            let numPages = withUtf8CString(mod, msg.password, (pwdPtr) =>
                mod._pdfium_open_doc(docPtr, srcBytes.length, pwdPtr)
            );

            let attempts = 0;
            while (numPages === -4) {
                if (!msg.interactivePassword) {
                    mod._pdfium_close_doc(0);
                    const pwdErr = new Error('Password required or incorrect');
                    pwdErr.name = 'PasswordException';
                    throw pwdErr;
                }

                const reason = attempts === 0 ? 1 : 2;
                attempts++;
                const entered = await new Promise((resolve) => {
                    pendingPasswordWaiters.set(msg.id, resolve);
                    self.postMessage({
                        id: msg.id,
                        type: 'needPassword',
                        reason
                    });
                });

                if (entered === null || entered === undefined) {
                    mod._pdfium_close_doc(1);
                    self.postMessage({ id: msg.id, ok: true, cancelled: true, numPages: 0 });
                    return;
                }

                numPages = withUtf8CString(mod, entered, (pwdPtr) =>
                    mod._pdfium_retry_open(pwdPtr)
                );
            }

            if (numPages < 0) {
                const openErr = new Error(`PDFium failed to open document (code ${numPages})`);
                if (numPages === -4) openErr.name = 'PasswordException';
                throw openErr;
            }

            _hasOpenDoc = true;
            self.postMessage({
                id: msg.id,
                ok: true,
                numPages,
                heapBytes: mod._pdfium_heap_bytes()
            });
            return;
        }

        if (msg.type === 'renderPage') {
            const mod = await getPdfiumInstance();
            if (!_hasOpenDoc) {
                throw new Error('PDFium worker document not initialized');
            }

            const scale = msg.scale || 2.0;
            // Mode 0 returns RGBA directly so Blink's native SIMD libjpeg-turbo handles JPEG encoding;
            // falls back to C++ libjpeg-turbo mode (98) only if OffscreenCanvas is unavailable.
            const jpegMode = CAN_USE_OFFSCREEN_JPEG ? 0 : 98;
            const resPtr = mod._pdfium_render_page(
                msg.pageNum - 1,
                scale,
                2400,
                jpegMode,
                CAN_USE_OFFSCREEN_JPEG ? 0 : 160,
                75
            );
            if (!resPtr) {
                throw new Error('PDFium renderPage returned null pointer');
            }

            const heapU32 = mod.HEAPU32;
            const heap32 = mod.HEAP32;
            const base = resPtr >> 2;
            const fullPtr = heapU32[base + 0];
            const fullSize = heapU32[base + 1];
            const thumbPtr = heapU32[base + 2];
            const thumbSize = heapU32[base + 3];
            const width = heap32[base + 4];
            const height = heap32[base + 5];
            const origW = heap32[base + 6];
            const origH = heap32[base + 7];
            const status = heap32[base + 8];

            if (status !== 0 || !fullPtr || !fullSize) {
                throw new Error(`PDFium page render failed (status ${status})`);
            }

            const heapU8 = mod.HEAPU8;
            let pageBlob;
            let thumbBlob = null;

            if (CAN_USE_OFFSCREEN_JPEG) {
                const backing = heapU8.buffer;
                const rgbaPixels = (typeof SharedArrayBuffer !== 'undefined' && backing instanceof SharedArrayBuffer)
                    ? new Uint8ClampedArray(heapU8.subarray(fullPtr, fullPtr + fullSize))
                    : new Uint8ClampedArray(backing, fullPtr, fullSize);
                const imgData = new ImageData(rgbaPixels, width, height);

                const pageSurface = getReusableCanvas(_pageCanvas, _pageCtx, width, height);
                _pageCanvas = pageSurface.canvas;
                _pageCtx = pageSurface.ctx;
                _pageCtx.putImageData(imgData, 0, 0);

                const tScale = Math.min(1, 160 / Math.max(width, height));
                const tw = Math.max(1, Math.round(width * tScale));
                const th = Math.max(1, Math.round(height * tScale));
                const thumbSurface = getReusableCanvas(_thumbCanvas, _thumbCtx, tw, th);
                _thumbCanvas = thumbSurface.canvas;
                _thumbCtx = thumbSurface.ctx;
                _thumbCtx.imageSmoothingEnabled = true;
                _thumbCtx.imageSmoothingQuality = 'high';
                _thumbCtx.drawImage(_pageCanvas, 0, 0, tw, th);

                [pageBlob, thumbBlob] = await Promise.all([
                    _pageCanvas.convertToBlob({ type: 'image/jpeg', quality: 0.98 }),
                    _thumbCanvas.convertToBlob({ type: 'image/jpeg', quality: 0.75 })
                ]);
            } else {
                pageBlob = new Blob([heapU8.subarray(fullPtr, fullPtr + fullSize)], { type: 'image/jpeg' });
                thumbBlob = (thumbPtr && thumbSize > 0)
                    ? new Blob([heapU8.subarray(thumbPtr, thumbPtr + thumbSize)], { type: 'image/jpeg' })
                    : null;
            }

            self.postMessage({
                id: msg.id,
                ok: true,
                pageNum: msg.pageNum,
                pageBlob,
                thumbBlob,
                origW,
                origH,
                heapBytes: mod._pdfium_heap_bytes()
            });
            return;
        }

        if (msg.type === 'releaseDoc' || msg.type === 'destroy') {
            if (msg.shrinkCanvases || msg.type === 'destroy') {
                shrinkCanvases();
            }
            if (_wasmInstancePromise) {
                const mod = await _wasmInstancePromise.catch(() => null);
                if (mod) {
                    mod._pdfium_close_doc(msg.shrinkCanvases || msg.type === 'destroy' ? 1 : 0);
                }
            }
            _hasOpenDoc = false;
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
