import test from 'node:test';
import assert from 'node:assert/strict';

import { STATE, PAGE_PRESETS, MARGIN_SIZES } from '../js/modules/state.js?v=87';
import {
    formatFileSize,
    getCustomBaseFilename,
    hasFiles,
    getFastImageDimensions
} from '../js/modules/mediaHelpers.js?v=92';
import {
    getPageDimensionsAndImageBounds,
    getQualityCacheBucketKey,
    evictQualityCacheBucket,
    clearQualityCacheForFile,
    getFileSizeFingerprint,
    qualityRatioCache
} from '../js/modules/compression.js?v=92';

test('PAGE_PRESETS and MARGIN_SIZES expose expected point geometry', () => {
    assert.deepEqual(PAGE_PRESETS.a4, { name: 'A4', width: 595.28, height: 841.89 });
    assert.deepEqual(PAGE_PRESETS.letter, { name: 'US Letter', width: 612, height: 792 });
    assert.equal(MARGIN_SIZES.none, 0);
    assert.equal(MARGIN_SIZES.thin, 36);
    assert.equal(MARGIN_SIZES.normal, 72);
});

test('formatFileSize formats zero, bytes, KB, and MB accurately', () => {
    assert.equal(formatFileSize(0), '0 Bytes');
    assert.equal(formatFileSize(512), '512 Bytes');
    assert.equal(formatFileSize(1024), '1 KB');
    assert.equal(formatFileSize(1536), '1.5 KB');
    assert.equal(formatFileSize(2 * 1024 * 1024), '2 MB');
});

test('getCustomBaseFilename strips extensions and invalid filename characters', () => {
    const prev = STATE.settings.outputFilename;
    try {
        STATE.settings.outputFilename = '';
        assert.equal(getCustomBaseFilename('pictopdf_compiled'), 'pictopdf_compiled');

        STATE.settings.outputFilename = '  Q4: Report/Draft?.pdf  ';
        assert.equal(getCustomBaseFilename('fallback'), 'Q4 ReportDraft');

        STATE.settings.outputFilename = '///:::***.zip';
        assert.equal(getCustomBaseFilename('fallback'), 'fallback');
    } finally {
        STATE.settings.outputFilename = prev;
    }
});

test('hasFiles detects standard browser File drag payloads', () => {
    assert.equal(hasFiles(null), false);
    assert.equal(hasFiles(['text/plain']), false);
    assert.equal(hasFiles(['text/plain', 'Files']), true);
    assert.equal(hasFiles(['application/x-moz-file']), true);
});

test('getFastImageDimensions extracts width and height from JPEG SOF0 binary header', async () => {
    // Minimal valid JPEG SOI + SOF0 segment encoding height=480 (0x01E0), width=640 (0x0280)
    const jpegHeader = new Uint8Array([
        0xFF, 0xD8,             // SOI
        0xFF, 0xC0,             // SOF0 marker
        0x00, 0x0B,             // segment length (11 bytes)
        0x08,                   // precision
        0x01, 0xE0,             // height = 480
        0x02, 0x80,             // width = 640
        0x01, 0x01, 0x11, 0x00  // component info
    ]);
    const blob = new Blob([jpegHeader], { type: 'image/jpeg' });
    const dims = await getFastImageDimensions(blob);
    assert.deepEqual(dims, { width: 640, height: 480 });
});

test('getPageDimensionsAndImageBounds computes original, portrait, landscape, fit, fill, and stretch bounds', () => {
    const origNoMargin = getPageDimensionsAndImageBounds(1200, 800, 'original', 'auto', 'none', 'fit');
    assert.equal(origNoMargin.pageW, 595.28);
    assert.ok(Math.abs(origNoMargin.pageH - 595.28 * (800 / 1200)) < 1e-6);
    assert.equal(origNoMargin.imgX, 0);
    assert.equal(origNoMargin.imgY, 0);
    assert.equal(origNoMargin.imgW, origNoMargin.pageW);
    assert.equal(origNoMargin.imgH, origNoMargin.pageH);

    // Auto orientation selects portrait when height > width on A4 with thin margin (36pt)
    const a4Fit = getPageDimensionsAndImageBounds(1000, 2000, 'a4', 'auto', 'thin', 'fit');
    assert.equal(a4Fit.pageW, PAGE_PRESETS.a4.width);
    assert.equal(a4Fit.pageH, PAGE_PRESETS.a4.height);
    const printableH = PAGE_PRESETS.a4.height - 72;
    assert.ok(Math.abs(a4Fit.imgH - printableH) < 1e-6);
    assert.ok(Math.abs(a4Fit.imgW - printableH * 0.5) < 1e-6);
    assert.ok(a4Fit.imgX > 36);
    assert.equal(a4Fit.imgY, 36);

    // Auto orientation selects landscape when width >= height on US Letter with fill
    const letterFill = getPageDimensionsAndImageBounds(2000, 1000, 'letter', 'auto', 'none', 'fill');
    assert.equal(letterFill.pageW, PAGE_PRESETS.letter.height);
    assert.equal(letterFill.pageH, PAGE_PRESETS.letter.width);
    assert.equal(letterFill.imgH, letterFill.pageH);
    assert.equal(letterFill.imgW, 1224);

    // Original page size with thin margins inset proportionally
    const origThin = getPageDimensionsAndImageBounds(1000, 1000, 'original', 'auto', 'thin', 'fit');
    assert.equal(origThin.imgX, 36);
    assert.equal(origThin.imgW, origThin.pageW - 72);
    assert.equal(origThin.imgH, origThin.pageW - 72);

    // Stretch fills printable bounds exactly
    const letterStretch = getPageDimensionsAndImageBounds(800, 1600, 'letter', 'portrait', 'normal', 'stretch');
    assert.equal(letterStretch.imgX, 72);
    assert.equal(letterStretch.imgY, 72);
    assert.equal(letterStretch.imgW, PAGE_PRESETS.letter.width - 144);
    assert.equal(letterStretch.imgH, PAGE_PRESETS.letter.height - 144);
});

test('quality cache bucket helpers key, evict, and fingerprint edits accurately', () => {
    const fileObj = {
        id: 'file-42',
        editCount: 2,
        quality: 85,
        previewUrl: 'blob:mock-preview',
        pageSizeOverride: 'a4',
        marginOverride: 'thin'
    };

    const key = getQualityCacheBucketKey(fileObj);
    assert.equal(key, 'file-42:2');

    qualityRatioCache.set(key, new Map([[85, { blob: null, url: 'blob:dummy' }]]));
    qualityRatioCache.set('file-42:1', new Map([[100, { blob: null, url: 'blob:old' }]]));
    assert.equal(qualityRatioCache.has('file-42:2'), true);

    clearQualityCacheForFile(fileObj);
    assert.equal(qualityRatioCache.has('file-42:2'), false);
    assert.equal(qualityRatioCache.has('file-42:1'), false);

    evictQualityCacheBucket('nonexistent-bucket');
    const fp1 = getFileSizeFingerprint(fileObj);
    fileObj.quality = 70;
    const fp2 = getFileSizeFingerprint(fileObj);
    assert.notEqual(fp1, fp2);
});
