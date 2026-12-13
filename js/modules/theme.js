/**
 * theme.js - Theme, accent palette, text scale, and eye-comfort tone management
 */
import { STATE, DOM } from './state.js?v=90';

const THEME_STORAGE_KEY = 'pictopdf_theme';
const ACCENT_STORAGE_KEY = 'pictopdf_accent';
const TEXT_SCALE_STORAGE_KEY = 'pictopdf_text_scale';
const TONE_STORAGE_KEY = 'pictopdf_tone';

export const PALETTE_LABELS = {
    classic: 'Classic',
    'amber-forest': 'Amber Forest',
    'sand-sage': 'Sand Sage',
    'ochre-gold': 'Ochre Gold',
    'sky-amber': 'Sky Amber',
    'glacier-teal': 'Glacier Teal',
    'slate-mist': 'Slate Mist',
    'cobalt-ocean': 'Cobalt Ocean',
    'sunset-cobalt': 'Sunset Cobalt'
};

const VALID_ACCENTS = Object.keys(PALETTE_LABELS);
const LEGACY_ACCENT_ALIASES = {
    cobalt: 'cobalt-ocean',
    teal: 'glacier-teal',
    indigo: 'cobalt-ocean',
    graphite: 'slate-mist'
};
const VALID_SCALES = ['compact', 'default', 'large'];
const VALID_TONES = ['balanced', 'warm', 'contrast'];

const PALETTE_META_COLORS = {
    classic: { dark: '#000000', light: '#f1f2f6' },
    'amber-forest': { dark: '#111d19', light: '#f8efe9' },
    'sand-sage': { dark: '#151c1c', light: '#f8efe9' },
    'ochre-gold': { dark: '#1b1b16', light: '#f8efe5' },
    'sky-amber': { dark: '#1a1b18', light: '#f0f3d6' },
    'glacier-teal': { dark: '#141c17', light: '#ebf2fb' },
    'slate-mist': { dark: '#161c1b', light: '#edf1f8' },
    'cobalt-ocean': { dark: '#101c23', light: '#edf0fb' },
    'sunset-cobalt': { dark: '#131c22', light: '#f8eef6' }
};

const TONE_META_COLORS = {
    warm: { dark: '#171411', light: '#f2ede3' },
    contrast: { dark: '#06080c', light: '#edf1f7' }
};

function normalizeAccent(value) {
    if (VALID_ACCENTS.includes(value)) return value;
    return LEGACY_ACCENT_ALIASES[value] || null;
}

let _crossFadeTimer = 0;

function readStorage(key) {
    try {
        return localStorage.getItem(key);
    } catch (_) {
        return null;
    }
}

function writeStorage(key, value) {
    try {
        localStorage.setItem(key, value);
    } catch (_) { }
}

function runThemeCrossFade() {
    if (typeof document === 'undefined' || !document.documentElement) return;
    if (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        return;
    }
    const root = document.documentElement;
    root.classList.add('theme-transitioning');
    if (_crossFadeTimer) clearTimeout(_crossFadeTimer);
    _crossFadeTimer = setTimeout(() => {
        root.classList.remove('theme-transitioning');
        _crossFadeTimer = 0;
    }, 300);
}

export function syncAppearanceControlsUI() {
    if (DOM.paletteActiveName) {
        DOM.paletteActiveName.textContent = PALETTE_LABELS[STATE.accent] || 'Classic';
    }
    if (DOM.accentSelector) {
        DOM.accentSelector.querySelectorAll('.accent-swatch-btn').forEach(btn => {
            const active = btn.getAttribute('data-value') === STATE.accent;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-checked', String(active));
        });
    }
    if (DOM.textScaleSelector) {
        DOM.textScaleSelector.querySelectorAll('.tab-btn').forEach(btn => {
            const active = btn.getAttribute('data-value') === STATE.textScale;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-checked', String(active));
        });
    }
    if (DOM.toneSelector) {
        DOM.toneSelector.querySelectorAll('.tab-btn').forEach(btn => {
            const active = btn.getAttribute('data-value') === STATE.tone;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-checked', String(active));
        });
    }
}

export function applyTheme() {
    const isDark = STATE.theme === 'dark';
    const body = DOM.body || (typeof document !== 'undefined' ? document.body : null);
    if (!body) return;

    if (isDark) {
        body.classList.remove('light-theme');
        body.classList.add('dark-theme');
    } else {
        body.classList.remove('dark-theme');
        body.classList.add('light-theme');
    }

    const accent = normalizeAccent(STATE.accent) || 'classic';
    const textScale = VALID_SCALES.includes(STATE.textScale) ? STATE.textScale : 'default';
    const tone = VALID_TONES.includes(STATE.tone) ? STATE.tone : 'balanced';

    STATE.accent = accent;
    STATE.textScale = textScale;
    STATE.tone = tone;

    if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.setAttribute('data-text-scale', textScale);
    }
    body.setAttribute('data-accent', accent);
    body.setAttribute('data-text-scale', textScale);
    body.setAttribute('data-tone', tone);

    const themeColorMeta = document.querySelector('meta[name="theme-color"]');
    if (themeColorMeta) {
        const mode = isDark ? 'dark' : 'light';
        const resolvedMeta = (tone !== 'balanced' && TONE_META_COLORS[tone])
            ? TONE_META_COLORS[tone][mode]
            : (PALETTE_META_COLORS[accent] || PALETTE_META_COLORS.classic)[mode];
        themeColorMeta.setAttribute('content', resolvedMeta || '#000000');
    }

    const toggleBtn = DOM.btnThemeToggle || document.getElementById('btnThemeToggle');
    if (toggleBtn) {
        const nextMode = isDark ? 'Light' : 'Night';
        toggleBtn.setAttribute('title', `Switch to ${nextMode} Theme`);
        toggleBtn.setAttribute('aria-label', `Switch to ${nextMode} Theme`);
        const iconName = isDark ? 'sun' : 'moon';
        toggleBtn.innerHTML = `<i data-lucide="${iconName}"></i>`;
        if (typeof lucide !== 'undefined') {
            lucide.createIcons({ nodes: [toggleBtn] });
        }
    }

    syncAppearanceControlsUI();
}

export function initTheme() {
    const params = new URLSearchParams(window.location.search);
    const paramAccent = params.get('accent');
    const paramScale = params.get('scale');
    const paramTone = params.get('tone');

    const storedAccent = readStorage(ACCENT_STORAGE_KEY);
    const normalizedParam = normalizeAccent(paramAccent);
    const normalizedStored = normalizeAccent(storedAccent);
    if (normalizedParam) STATE.accent = normalizedParam;
    else if (normalizedStored) STATE.accent = normalizedStored;

    const storedScale = readStorage(TEXT_SCALE_STORAGE_KEY);
    if (VALID_SCALES.includes(paramScale)) STATE.textScale = paramScale;
    else if (VALID_SCALES.includes(storedScale)) STATE.textScale = storedScale;

    const storedTone = readStorage(TONE_STORAGE_KEY);
    if (VALID_TONES.includes(paramTone)) STATE.tone = paramTone;
    else if (VALID_TONES.includes(storedTone)) STATE.tone = storedTone;

    const paramTheme = params.get('theme');
    if (paramTheme === 'dark' || paramTheme === 'light') {
        STATE.theme = paramTheme;
        applyTheme();
        return;
    }

    const storedTheme = readStorage(THEME_STORAGE_KEY);
    if (storedTheme === 'dark' || storedTheme === 'light') {
        STATE.theme = storedTheme;
        applyTheme();
        return;
    }

    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    STATE.theme = prefersDark ? 'dark' : 'light';
    applyTheme();

    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
        if (readStorage(THEME_STORAGE_KEY) === 'dark' || readStorage(THEME_STORAGE_KEY) === 'light') return;
        runThemeCrossFade();
        STATE.theme = e.matches ? 'dark' : 'light';
        applyTheme();
    });
}

export function toggleTheme() {
    runThemeCrossFade();
    STATE.theme = STATE.theme === 'dark' ? 'light' : 'dark';
    writeStorage(THEME_STORAGE_KEY, STATE.theme);
    applyTheme();
}

export function setAccentPalette(accent) {
    const normalized = normalizeAccent(accent);
    if (!normalized || STATE.accent === normalized) return;
    runThemeCrossFade();
    STATE.accent = normalized;
    writeStorage(ACCENT_STORAGE_KEY, normalized);
    applyTheme();
}

export function setTextScale(scale) {
    if (!VALID_SCALES.includes(scale) || STATE.textScale === scale) return;
    STATE.textScale = scale;
    writeStorage(TEXT_SCALE_STORAGE_KEY, scale);
    applyTheme();
}

export function setVisualTone(tone) {
    if (!VALID_TONES.includes(tone) || STATE.tone === tone) return;
    runThemeCrossFade();
    STATE.tone = tone;
    writeStorage(TONE_STORAGE_KEY, tone);
    applyTheme();
}