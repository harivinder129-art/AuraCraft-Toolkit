/**
 * heic-worker.js — Off-main-thread WebAssembly HEIC/HEIF Decoder Worker
 * 
 * Powered by libheif + libde265 compiled to native WebAssembly with OffscreenCanvas.
 * Optimized with persistent worker reuse, eager background warmup, zero-copy memory views,
 * and instant in-worker micro-thumbnail generation.
 */

'use strict';

let libheifModule = null;
let _workCanvas = null;
let _workCtx = null;
let _thumbCanvas = null;
let _thumbCtx = null;
let _canvasIdleTimer = null;

function getWorkCanvas(width, height) {
    if (_canvasIdleTimer) {
        clearTimeout(_canvasIdleTimer);
        _canvasIdleTimer = null;
    }
    if (!_workCanvas) {
        _workCanvas = new OffscreenCanvas(width, height);
        _workCtx = _workCanvas.getContext('2d', { willReadFrequently: true }) || _workCanvas.getContext('2d');
    } else if (_workCanvas.width !== width || _workCanvas.height !== height) {
        _workCanvas.width = width;
        _workCanvas.height = height;
    }
    return { canvas: _workCanvas, ctx: _workCtx };
}

function getThumbCanvas(width, height) {
    if (!_thumbCanvas) {
        _thumbCanvas = new OffscreenCanvas(width, height);
        _thumbCtx = _thumbCanvas.getContext('2d', { willReadFrequently: true }) || _thumbCanvas.getContext('2d');
    } else if (_thumbCanvas.width !== width || _thumbCanvas.height !== height) {
        _thumbCanvas.width = width;
        _thumbCanvas.height = height;
    }
    return { canvas: _thumbCanvas, ctx: _thumbCtx };
}

function scheduleCanvasCleanup() {
    if (_canvasIdleTimer) clearTimeout(_canvasIdleTimer);
    _canvasIdleTimer = setTimeout(() => {
        _canvasIdleTimer = null;
        if (_workCanvas) {
            _workCanvas.width = 0;
            _workCanvas.height = 0;
            _workCanvas = null;
            _workCtx = null;
        }
        if (_thumbCanvas) {
            _thumbCanvas.width = 0;
            _thumbCanvas.height = 0;
            _thumbCanvas = null;
            _thumbCtx = null;
        }
    }, 1500);
}

function getLibheif() {
    if (!libheifModule) {
        if (typeof libheif === 'undefined' && typeof self.libheif === 'undefined') {
            importScripts('libheif-bundle.js?v=60');
        }
        const factory = typeof libheif !== 'undefined' ? libheif : self.libheif;
        if (typeof factory !== 'function') {
            throw new Error('libheif WebAssembly module factory is not available');
        }
        libheifModule = factory();
    }
    return libheifModule;
}

// Eagerly warm up WASM binary on worker boot so zero time is lost on first file drop
setTimeout(() => {
    try { getLibheif(); } catch (_) { }
}, 0);

self.onmessage = async function (e) {
    if (!e.data) return;
    const { id, buffer, quality = 0.82, generateThumb = true, type } = e.data;

    // Handle pre-warm / heartbeat signal
    if (type === 'warmup') {
        try { getLibheif(); } catch (_) { }
        self.postMessage({ id, success: true, type: 'warmed' });
        return;
    }

    let decoder = null;
    let images = null;
    let decodeResult = null;
    let mod = null;

    try {
        mod = getLibheif();
        if (!mod || !mod.HeifDecoder) {
            throw new Error('HeifDecoder constructor not found in libheif module');
        }

        decoder = new mod.HeifDecoder();
        images = decoder.decode(new Uint8Array(buffer));

        if (!images || images.length === 0) {
            throw new Error('No HEIC/HEIF images found in input data');
        }

        const primaryImage = images[0];
        const width = primaryImage.get_width();
        const height = primaryImage.get_height();

        if (!width || !height || width <= 0 || height <= 0) {
            throw new Error(`Invalid HEIC image dimensions: ${width}x${height}`);
        }

        // Direct C++ embind decode: Bypasses JS timer overhead and avoids buffer cloning
        decodeResult = mod.heif_js_decode_image2(
            primaryImage.handle,
            mod.heif_colorspace.heif_colorspace_RGB,
            mod.heif_chroma.heif_chroma_interleaved_RGBA
        );

        if (!decodeResult || decodeResult.code || !decodeResult.channels || !decodeResult.channels.length) {
            throw new Error('HEIC native bitstream decode failed');
        }

        const channel = decodeResult.channels[0];
        let clampedData;
        if (channel.stride === width * 4) {
            // Instant zero-copy memory view directly over the WebAssembly linear memory
            clampedData = new Uint8ClampedArray(channel.data.buffer, channel.data.byteOffset, channel.data.byteLength);
        } else {
            clampedData = new Uint8ClampedArray(width * height * 4);
            const w4 = width * 4;
            const stride = channel.stride;
            for (let y = 0; y < height; y++) {
                clampedData.set(channel.data.subarray(y * stride, y * stride + w4), y * w4);
            }
        }

        // In-worker reusable OffscreenCanvas conversion directly to JPEG Blob
        if (typeof OffscreenCanvas !== 'undefined') {
            const { canvas, ctx } = getWorkCanvas(width, height);
            const imgData = new ImageData(clampedData, width, height);
            ctx.putImageData(imgData, 0, 0);

            // Clean up C++ image buffers now that pixels are committed to canvas surface
            if (decodeResult && decodeResult.image && mod.heif_image_release) {
                try { mod.heif_image_release(decodeResult.image); } catch (_) { }
                decodeResult.image = null;
            }
            primaryImage.free();
            for (let i = 1; i < images.length; i++) {
                try { images[i].free(); } catch (_) { }
            }
            images = null;

            if (decoder.decoder && mod.heif_context_free) {
                try { mod.heif_context_free(decoder.decoder); } catch (_) { }
                decoder.decoder = null;
            }
            decoder = null;

            if (typeof canvas.convertToBlob === 'function') {
                let thumbPromise = Promise.resolve(null);
                if (generateThumb) {
                    try {
                        const scale = Math.min(1, 160 / Math.max(width, height));
                        const thumbW = Math.max(1, Math.round(width * scale));
                        const thumbH = Math.max(1, Math.round(height * scale));
                        const { canvas: thumbCanvas, ctx: thumbCtx } = getThumbCanvas(thumbW, thumbH);
                        thumbCtx.drawImage(canvas, 0, 0, thumbW, thumbH);
                        thumbPromise = thumbCanvas.convertToBlob({ type: 'image/jpeg', quality: 0.75 }).catch(() => null);
                    } catch (_) { }
                }

                const [jpegBlob, thumbBlob] = await Promise.all([
                    canvas.convertToBlob({ type: 'image/jpeg', quality: quality }),
                    thumbPromise
                ]);
                scheduleCanvasCleanup();
                self.postMessage({ id, success: true, blob: jpegBlob, thumbBlob, width, height });
                return;
            }
        }

        // Fallback: Transfer raw buffer to main thread for canvas encoding
        const transferBuffer = clampedData.slice(0).buffer;
        self.postMessage(
            { id, success: true, rawData: new Uint8ClampedArray(transferBuffer), width, height },
            [transferBuffer]
        );

    } catch (err) {
        self.postMessage({
            id,
            success: false,
            error: err && err.message ? err.message : String(err)
        });
    } finally {
        if (decodeResult && decodeResult.image && mod && mod.heif_image_release) {
            try { mod.heif_image_release(decodeResult.image); } catch (_) { }
        }
        if (images && images.length) {
            for (let i = 0; i < images.length; i++) {
                try { images[i].free(); } catch (_) { }
            }
        }
        if (decoder && decoder.decoder && libheifModule && libheifModule.heif_context_free) {
            try { libheifModule.heif_context_free(decoder.decoder); } catch (_) { }
        }
    }
};
