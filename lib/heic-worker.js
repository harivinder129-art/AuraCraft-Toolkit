/**
 * heic-worker.js — Off-main-thread WebAssembly HEIC/HEIF Decoder Worker
 *
 * Supports shared precompiled WebAssembly.Module instantiation (zero duplicate
 * compilation across workers) with two WASM backends:
 *   1. 'simd'    — libheif + libde265 compiled with -msimd128 (heic-simd-dec)
 *   2. 'libheif' — 32-bit portable libheif + libde265 WASM fallback
 * Outputs JPEG + 160px micro-thumbnail directly via reusable OffscreenCanvas.
 */

'use strict';

let _simdFactoryLoaded = false;
let _simdInstancePromise = null;
let _sharedSimdWasmModule = null;

let _libheifLoaded = false;
let _libheifInstance = null;
let _sharedLibheifWasmModule = null;

let _workCanvas = null;
let _workCtx = null;
let _thumbCanvas = null;
let _thumbCtx = null;
let _canvasIdleTimer = null;

// C++ embind callback used by heic-simd-dec.wasm to return decoded pixel buffers
self._icodec_ImageData = function (data, width, height, depth) {
    return { data, width, height, depth };
};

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

function getSimdDecoder(wasmModule) {
    if (wasmModule && !_sharedSimdWasmModule) {
        _sharedSimdWasmModule = wasmModule;
    }
    if (_simdInstancePromise) {
        return _simdInstancePromise;
    }
    if (!_simdFactoryLoaded && typeof self.createHeicSimdModule !== 'function') {
        importScripts('heic-simd-dec.js?v=63');
        _simdFactoryLoaded = true;
    }
    if (typeof self.createHeicSimdModule !== 'function') {
        return Promise.reject(new Error('heic-simd-dec module factory is not available'));
    }

    const opts = _sharedSimdWasmModule
        ? {
            instantiateWasm(imports, cb) {
                WebAssembly.instantiate(_sharedSimdWasmModule, imports).then((inst) => {
                    cb(inst, _sharedSimdWasmModule);
                });
                return {};
            }
        }
        : {
            locateFile: (file) => (file === 'heic-simd-dec.wasm' ? 'heic-simd-dec.wasm?v=63' : file)
        };

    _simdInstancePromise = self.createHeicSimdModule(opts).catch((err) => {
        _simdInstancePromise = null;
        throw err;
    });
    return _simdInstancePromise;
}

function getLibheifDecoder(wasmModule) {
    if (wasmModule && !_sharedLibheifWasmModule) {
        _sharedLibheifWasmModule = wasmModule;
    }
    if (_libheifInstance) {
        return _libheifInstance;
    }
    if (!_libheifLoaded && typeof libheif === 'undefined' && typeof self.libheif === 'undefined') {
        importScripts('libheif.js?v=63');
        _libheifLoaded = true;
    }
    const factory = typeof libheif !== 'undefined' ? libheif : self.libheif;
    if (typeof factory !== 'function') {
        throw new Error('libheif WebAssembly module factory is not available');
    }

    if (_sharedLibheifWasmModule) {
        _libheifInstance = factory({
            instantiateWasm(imports, cb) {
                const inst = new WebAssembly.Instance(_sharedLibheifWasmModule, imports);
                return cb(inst, _sharedLibheifWasmModule);
            }
        });
    } else {
        _libheifInstance = factory({
            locateFile: (file) => (file === 'libheif.wasm' ? 'libheif.wasm?v=63' : file)
        });
    }
    return _libheifInstance;
}

function downscaleHighBitDepthToRgba8(data, width, height, depth) {
    const pixelChannels = width * height * 4;
    if (data.byteLength < pixelChannels * 2) {
        throw new Error(`Unexpected ${depth}-bit pixel buffer length: ${data.byteLength}`);
    }
    const src = new Uint16Array(data.buffer, data.byteOffset, pixelChannels);
    const dst = new Uint8ClampedArray(pixelChannels);
    const maxVal = (1 << depth) - 1;
    const scale = 255 / maxVal;
    for (let i = 0; i < pixelChannels; i++) {
        dst[i] = (src[i] * scale + 0.5) | 0;
    }
    return dst;
}

async function decodeWithSimd(uint8View, wasmModule) {
    const mod = await getSimdDecoder(wasmModule);
    const res = mod.decode(uint8View);
    if (!res || res instanceof Error || typeof res === 'string' || !res.data) {
        const msg = typeof res === 'string'
            ? res
            : (res && res.message ? res.message : 'WASM SIMD HEIC decode failed');
        throw new Error(msg);
    }

    const width = res.width;
    const height = res.height;
    if (!width || !height || width <= 0 || height <= 0) {
        throw new Error(`Invalid HEIC image dimensions: ${width}x${height}`);
    }

    const depth = res.depth || 8;
    const clampedData = depth > 8
        ? downscaleHighBitDepthToRgba8(res.data, width, height, depth)
        : (res.data instanceof Uint8ClampedArray
            ? res.data
            : new Uint8ClampedArray(res.data.buffer, res.data.byteOffset, width * height * 4));

    return {
        clampedData,
        width,
        height,
        ownsBuffer: true,
        release: null
    };
}

function decodeWithLibheif(uint8View, wasmModule) {
    const mod = getLibheifDecoder(wasmModule);
    if (!mod || !mod.HeifDecoder) {
        throw new Error('HeifDecoder constructor not found in libheif module');
    }

    let decoder = null;
    let images = null;
    let decodeResult = null;

    const release = () => {
        if (decodeResult && decodeResult.image && mod.heif_image_release) {
            try { mod.heif_image_release(decodeResult.image); } catch (_) { }
            decodeResult.image = null;
        }
        if (images && images.length) {
            for (let i = 0; i < images.length; i++) {
                try { images[i].free(); } catch (_) { }
            }
            images = null;
        }
        if (decoder && decoder.decoder && mod.heif_context_free) {
            try { mod.heif_context_free(decoder.decoder); } catch (_) { }
            decoder.decoder = null;
        }
        decoder = null;
    };

    try {
        decoder = new mod.HeifDecoder();
        images = decoder.decode(uint8View);
        if (!images || images.length === 0) {
            throw new Error('No HEIC/HEIF images found in input data');
        }

        const primaryImage = images[0];
        const width = primaryImage.get_width();
        const height = primaryImage.get_height();
        if (!width || !height || width <= 0 || height <= 0) {
            throw new Error(`Invalid HEIC image dimensions: ${width}x${height}`);
        }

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
        let ownsBuffer = false;
        if (channel.stride === width * 4) {
            clampedData = new Uint8ClampedArray(channel.data.buffer, channel.data.byteOffset, channel.data.byteLength);
        } else {
            clampedData = new Uint8ClampedArray(width * height * 4);
            const w4 = width * 4;
            const stride = channel.stride;
            for (let y = 0; y < height; y++) {
                clampedData.set(channel.data.subarray(y * stride, y * stride + w4), y * w4);
            }
            ownsBuffer = true;
        }

        return { clampedData, width, height, ownsBuffer, release };
    } catch (err) {
        release();
        throw err;
    }
}

async function encodeDecodedToResponse(decoded, id, quality, generateThumb, codecUsed) {
    const { clampedData, width, height, ownsBuffer, release } = decoded;

    if (typeof OffscreenCanvas !== 'undefined') {
        const { canvas, ctx } = getWorkCanvas(width, height);
        const imgData = new ImageData(clampedData, width, height);
        ctx.putImageData(imgData, 0, 0);

        if (release) release();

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
                canvas.convertToBlob({ type: 'image/jpeg', quality }),
                thumbPromise
            ]);
            scheduleCanvasCleanup();
            self.postMessage({ id, success: true, blob: jpegBlob, thumbBlob, width, height, codec: codecUsed });
            return;
        }
    }

    // Fallback: Transfer raw RGBA buffer to main thread for DOM canvas encoding
    const transferBuffer = (ownsBuffer && clampedData.byteOffset === 0 && clampedData.byteLength === clampedData.buffer.byteLength)
        ? clampedData.buffer
        : clampedData.slice(0).buffer;
    if (release) release();
    self.postMessage(
        { id, success: true, rawData: new Uint8ClampedArray(transferBuffer), width, height, codec: codecUsed },
        [transferBuffer]
    );
}

self.onmessage = async function (e) {
    if (!e.data) return;
    const {
        id,
        buffer,
        quality = 0.82,
        generateThumb = true,
        type,
        codecKind = 'simd',
        wasmModule = null,
        fallbackWasmModule = null
    } = e.data;

    if (type === 'warmup' || type === 'init') {
        try {
            if (codecKind === 'simd') {
                await getSimdDecoder(wasmModule);
            } else {
                getLibheifDecoder(wasmModule);
            }
            self.postMessage({ id, success: true, type: 'warmed', codecKind });
        } catch (err) {
            self.postMessage({
                id,
                success: false,
                type: 'warmed',
                codecKind,
                error: err && err.message ? err.message : String(err)
            });
        }
        return;
    }

    let decoded = null;
    let codecUsed = codecKind;
    const inputBytes = new Uint8Array(buffer);

    try {
        if (codecKind === 'simd') {
            try {
                decoded = await decodeWithSimd(inputBytes, wasmModule);
            } catch (simdErr) {
                if (fallbackWasmModule) {
                    codecUsed = 'libheif';
                    decoded = decodeWithLibheif(inputBytes, fallbackWasmModule);
                } else {
                    throw simdErr;
                }
            }
        } else {
            decoded = decodeWithLibheif(inputBytes, wasmModule);
        }

        await encodeDecodedToResponse(decoded, id, quality, generateThumb, codecUsed);
        decoded = null;
    } catch (err) {
        if (decoded && decoded.release) {
            decoded.release();
        }
        self.postMessage({
            id,
            success: false,
            error: err && err.message ? err.message : String(err)
        });
    }
};
