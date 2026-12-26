/**
 * Cache keys for component preview screenshots.
 *
 * - `namespace`: design system and render environment (bundle generation,
 *   frame CSS/tokens/fonts, framework, theme, DPR, slot size). Stored as a
 *   column so a republish, token edit, or theme switch invalidates and sweeps
 *   the whole namespace at once.
 * - `key`: namespace plus a hash of the snippet.
 */

import type { DesignSystemAdapter } from '../../types/designSystem';

/**
 * Synchronous 64-bit FNV-1a (two 32-bit lanes, hex). SubtleCrypto is async
 * and this runs per tile during layout.
 */
export function hash64(s: string): string {
    // Two independent FNV-1a lanes with different offset bases for 64 bits of state.
    let a = 0x811c9dc5;
    let b = 0x01000193;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        a ^= c;
        // a *= 16777619, via shifts to stay in 32-bit int space
        a = (a + ((a << 1) + (a << 4) + (a << 7) + (a << 8) + (a << 24))) >>> 0;
        b ^= c + i;
        b = (b + ((b << 1) + (b << 5) + (b << 9) + (b << 15))) >>> 0;
    }
    return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

/**
 * Extracts the `bundleContentHash` segment from `/api/ds-assets/<dsId>/<hash>/<path>`.
 * Returns null for other URL shapes (esm.sh, blob, dev-server), in which case
 * callers hash the full URL.
 */
function bundleGeneration(url: string | undefined): string | null {
    if (!url) return null;
    const m = /\/api\/ds-assets\/[^/]+\/([^/]+)\//.exec(url);
    return m ? m[1] : null;
}

/**
 * Key representing everything about a design system that affects rendering:
 * the bundle generation (changes on republish) and a hash of frame
 * CSS/tokens/fonts/Tailwind plus iframe load config (changes on YAML edits
 * without republishing).
 */
export function dsRenderKey(adapter: DesignSystemAdapter): string {
    const bundleUrl = adapter.reactIframeLoad?.bundleJsUrl ?? adapter.vueIframeLoad?.bundleJsUrl;
    const gen = bundleGeneration(bundleUrl) ?? (bundleUrl ? hash64(bundleUrl) : 'nobundle');

    let env = '';
    try {
        env = JSON.stringify([
            adapter.frameGlobalCss ?? '',
            adapter.frameTokensCss ?? '',
            adapter.frameStylesheets ?? [],
            adapter.frameFonts ?? [],
            adapter.frameTailwind ?? null,
            // Plain render config only (`frameComponent` is a live React component and is excluded).
            adapter.reactIframeLoad ?? null,
            adapter.vueIframeLoad ?? null,
        ]);
    } catch {
        // Fallback to a per-session key if anything in the config is non-serialisable.
        env = String(Date.now());
    }
    return `${gen}.${hash64(env)}`;
}

export interface ShotNamespaceInput {
    renderKey: string;
    framework: 'react' | 'vue';
    theme: string;
    dpr: number;
    slotW: number;
    slotH: number;
}

/** Cache namespace for a (design system generation, render environment) pair. */
export function shotNamespace(a: ShotNamespaceInput): string {
    return `${a.renderKey}:${a.framework}:${a.theme}:${a.dpr}:${a.slotW}x${a.slotH}`;
}

export function shotSnippetHash(snippet: string): string {
    return hash64(snippet);
}

export function shotKey(ns: string, snippet: string): string {
    return `${ns}#${shotSnippetHash(snippet)}`;
}
