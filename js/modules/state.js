/**
 * state.js - Central Application State, DOM Elements, and Constants
 */

// App State Management
export const STATE = {
    files: [],            // List of uploaded image structures
    activePageIdx: 0,     // Selected page for the virtual preview canvas
    theme: 'dark',        // Application color theme (dark or light)
    accent: 'classic',    // Color palette preset (classic default or 8 multi-color palettes)
    textScale: 'default', // Typography scale preset (compact, default, large)
    tone: 'balanced',     // Surface comfort tone (balanced, warm, contrast)
    compiling: false,     // Conversion status tracker
    compiledCache: null,  // Cached compiled document block
    settings: {
        pageSize: 'original',    // 'original', 'a4', 'letter', 'legal', 'a3'
        orientation: 'auto',     // 'auto', 'portrait', 'landscape'
        margin: 'none',          // 'none', 'thin', 'normal'
        imageFitting: 'fit',     // 'fit', 'fill', 'stretch'
        imageQuality: 100,       // Default 100% (Original lossless quality, zero upload compression)
        mergeMode: 'single',     // 'single' (one combined PDF) or 'separate' (separate files)
        enablePassword: false,   // Whether password protection is enabled
        pdfPassword: '',         // The password for encryption
        watermarkText: '',       // Custom text to stamp diagonally on every page
        outputFilename: '',      // Optional custom export filename
        batchQuality: '100'      // Batch quality preset ('100', '85', '70', '50', 'custom')
    }
};

if (typeof window !== 'undefined') {
    window.STATE = STATE;
}

const doc = typeof document !== 'undefined' ? document : null;
const byId = (id) => (doc ? doc.getElementById(id) : null);
const qs = (sel) => (doc ? doc.querySelector(sel) : null);

// DOM Cache Elements
export const DOM = {
    body: doc ? doc.body : null,
    btnThemeToggle: byId('btnThemeToggle'),
    btnHeaderMore: byId('btnHeaderMore'),
    headerDisplayMenuWrapper: byId('headerDisplayMenuWrapper'),
    headerDisplayMenu: byId('headerDisplayMenu'),
    dropZone: byId('dropZone'),
    globalDropOverlay: byId('globalDropOverlay'),
    fileInput: byId('fileInput'),
    btnBrowse: byId('btnBrowse'),
    btnPaste: byId('btnPaste'),
    emptyStateHero: byId('emptyStateHero'),
    heroDropTarget: byId('heroDropTarget'),
    heroBtnBrowse: byId('heroBtnBrowse'),
    heroBtnPaste: byId('heroBtnPaste'),
    imageListCard: byId('imageListCard'),
    imageListContainer: byId('imageListContainer'),
    fileCount: byId('fileCount'),
    btnReverseOrder: byId('btnReverseOrder'),
    btnClearAll: byId('btnClearAll'),
    pageSize: byId('pageSize'),
    orientationGroup: byId('orientationGroup'),
    imageFittingGroup: byId('imageFittingGroup'),
    virtualPreviewCanvas: byId('virtualPreviewCanvas'),
    previewPlaceholder: byId('previewPlaceholder'),
    previewPagination: byId('previewPagination'),
    currentPreviewPage: byId('currentPreviewPage'),
    totalPreviewPages: byId('totalPreviewPages'),
    prevPreview: byId('prevPreview'),
    nextPreview: byId('nextPreview'),
    sizeIndicatorGroup: byId('sizeIndicatorGroup'),
    estimatedPdfSize: byId('estimatedPdfSize'),
    settingsHeader: byId('settingsHeader'),
    settingsCard: qs('.settings-card'),
    togglePasswordBtn: byId('togglePasswordBtn'),
    enablePassword: byId('enablePassword'),
    passwordInputContainer: byId('passwordInputContainer'),
    pdfPassword: byId('pdfPassword'),
    watermarkText: byId('watermarkText'),
    outputFilename: byId('outputFilename'),
    globalQuality: byId('globalQuality'),
    accentSelector: byId('accentSelector'),
    paletteActiveName: byId('paletteActiveName'),
    textScaleSelector: byId('textScaleSelector'),
    toneSelector: byId('toneSelector'),

    // Bottom Sticky Action Bar Elements
    bottomStickyBar: byId('bottomStickyBar'),
    stickyBarContainer: qs('.sticky-bar-container'),
    stickyActionsGroup: qs('.sticky-actions-group'),
    stickyProgressContainer: byId('stickyProgressContainer'),
    stickyProgressText: byId('stickyProgressText'),
    stickyPdfDropdown: byId('stickyPdfDropdown'),
    btnStickyExportPdf: byId('btnStickyExportPdf'),
    btnStickySeparatePdf: byId('btnStickySeparatePdf'),
    btnStickySinglePdf: byId('btnStickySinglePdf'),
    stickyImgDropdown: byId('stickyImgDropdown'),
    btnStickySaveImages: byId('btnStickySaveImages'),
    btnStickySeparateImages: byId('btnStickySeparateImages'),
    btnStickyZipImages: byId('btnStickyZipImages'),

    // Edit Modal Elements
    editModal: byId('editModal'),
    closeEditModal: byId('closeEditModal'),
    toggleFullScreenEdit: byId('toggleFullScreenEdit'),
    cropSourceImage: byId('cropSourceImage'),
    cropWorkspace: byId('cropWorkspace'),
    cropBox: byId('cropBox'),
    cropAspectRatio: byId('cropAspectRatio'),
    btnCancelEdit: byId('btnCancelEdit'),
    btnApplyEdit: byId('btnApplyEdit'),
    cropResizeHandle: byId('cropResizeHandle'),

    // Perspective Crop Elements
    togglePerspective: byId('togglePerspective'),
    perspectiveSvg: byId('perspectiveSvg'),
    perspectivePolygon: byId('perspectivePolygon'),
    perspectiveHandles: byId('perspectiveHandles'),
    phTl: byId('ph-tl'),
    phTr: byId('ph-tr'),
    phBr: byId('ph-br'),
    phBl: byId('ph-bl'),

    // Edit Modal Additional Tools
    btnResizer: byId('btnResizer'),
    tabCrop: byId('tab-crop'),
    tabFilters: byId('tab-filters'),
    tabLayout: byId('tab-layout'),
    tabResizer: byId('tab-resizer'),
    btnRotateLeft: byId('btnRotateLeft'),
    btnRotateRight: byId('btnRotateRight'),
    btnFlipH: byId('btnFlipH'),
    btnFlipV: byId('btnFlipV'),

    // Resizer
    btnResizeModePx: byId('btnResizeModePx'),
    btnResizeModePct: byId('btnResizeModePct'),
    resizePxGroup: byId('resizePxGroup'),
    resizePercentGroup: byId('resizePercentGroup'),
    resizeWidth: byId('resizeWidth'),
    resizeHeight: byId('resizeHeight'),
    resizeLockAspect: byId('resizeLockAspect'),
    btnResizeFit: byId('btnResizeFit'),
    btnResizeStretch: byId('btnResizeStretch'),
    resizerFitOverlay: byId('resizerFitOverlay'),
    resizerFitHint: byId('resizerFitHint'),
    resizePercentRange: byId('resizePercentRange'),
    resizePercentInput: byId('resizePercentInput'),
    valResizePercent: byId('valResizePercent'),
    resizeOutputBadge: byId('resizeOutputBadge'),
    btnResetResize: byId('btnResetResize'),

    // Filters
    filterBrightness: byId('filterBrightness'),
    filterContrast: byId('filterContrast'),
    filterGrayscale: byId('filterGrayscale'),
    filterSepia: byId('filterSepia'),
    valBrightness: byId('valBrightness'),
    valContrast: byId('valContrast'),
    valGrayscale: byId('valGrayscale'),
    valSepia: byId('valSepia'),
    btnResetFilters: byId('btnResetFilters'),

    // Per-image Layout Overrides
    overridePageSize: byId('overridePageSize'),
    overrideMargin: byId('overrideMargin')
};

// Standard Paper Presets Dimensions in Points (72 points = 1 inch)
export const PAGE_PRESETS = {
    a4: { name: 'A4', width: 595.28, height: 841.89 },
    letter: { name: 'US Letter', width: 612.00, height: 792.00 },
    legal: { name: 'US Legal', width: 612.00, height: 1008.00 },
    a3: { name: 'A3', width: 841.89, height: 1190.55 }
};

// Standard Margin Sizes in Points
export const MARGIN_SIZES = {
    none: 0,
    thin: 36,     // 0.5 inches
    normal: 72    // 1.0 inch
};
