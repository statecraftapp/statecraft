/**
 * Cache keys for component preview screenshots.
 *
 * A screenshot is only reusable while nothing that could change what the
 * snippet renders as has changed. That splits in two:
 *
 *   namespace — everything about the design system and the render environment:
 *               the bundle generation, the frame CSS/tokens/fonts, the
 *               framework, the theme, the device pixel ratio and the slot size.
 *   key       — the namespace plus a hash of the snippet itself.
 *
 * The namespace is the unit of invalidation: a republish, a token edit or a
 * theme switch lands every component in a fresh namespace at once, and the old
 * one is swept. That is why it is a stored column rather than something derived
 * per row.
 */

import type { DesignSystemAdapter } from '../../types/designSystem';

/**
 * 64-bit FNV-1a as two 32-bit lanes, hex. Synchronous, no crypto (SubtleCrypto
 * is async and this is called per tile during layout), no dependency.
 *
 * Collision risk is what matters here, not cryptographic strength: a collision
 * would show one component's screenshot on another's tile. At 64 bits, a
 * catalog would need ~2^32 distinct snippets before that is even worth pricing.
 */
export function hash64(s: string): string {
    // Two independent FNV-1a lanes with different offset bases, so the pair is
    // 64 bits of state rather than 32 bits computed twice.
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
 * The `<hash>` segment of a `/api/ds-assets/<dsId>/<hash>/<path>` URL, which is
 * the design system's `bundleContentHash` — the SHA-256 over its sorted asset
 * set. It is not on the adapter as a field, but the adapter carries the URL, so
 * no plumbing is needed.
 *
 * Returns null for any other URL shape (esm.sh, a blob, a dev-server path); the
 * caller falls back to hashing the whole URL, which is equally version-bearing
 * for esm.sh since it pins the version in the path.
 */
function bundleGeneration(url: string | undefined): string | null {
    if (!url) return null;
    const m = /\/api\/ds-assets\/[^/]+\/([^/]+)\//.exec(url);
    return m ? m[1] : null;
}

/**
 * Everything about a design system that can change what a snippet renders as,
 * as one string.
 *
 * Two halves, and both are load-bearing:
 *   - the bundle generation, which moves on a republish;
 *   - a hash of the frame's CSS/tokens/fonts/Tailwind and the iframe load
 *     config, which move on a YAML edit that never touches the bundle. A
 *     colour-token change is exactly that, and keying on the bundle alone would
 *     serve stale screenshots through it.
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
            // Serialisable render config: scope names, providers, extra modules,
            // peers. All plain data — `frameComponent` is a live React component
            // and is deliberately not reachable from here.
            adapter.reactIframeLoad ?? null,
            adapter.vueIframeLoad ?? null,
        ]);
    } catch {
        // Defensive: if anything in there is ever made non-serialisable, fall
        // back to a per-session key rather than a wrong one. Screenshots stop
        // being shared; they never go stale.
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

/** Everything but the snippet. One namespace per (design system generation, render environment). */
export function shotNamespace(a: ShotNamespaceInput): string {
    return `${a.renderKey}:${a.framework}:${a.theme}:${a.dpr}:${a.slotW}x${a.slotH}`;
}

/** The per-component key within a namespace. */
export function shotSnippetHash(snippet: string): string {
    return hash64(snippet);
}

export function shotKey(ns: string, snippet: string): string {
    return `${ns}#${shotSnippetHash(snippet)}`;
}
