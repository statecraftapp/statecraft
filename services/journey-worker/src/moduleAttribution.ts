// Name the module that threw.
//
// The render harness evaluates a design system's bundle to find out whether
// its components mount. When the bundle throws while its module graph is
// evaluating, before a single component renders, the agent used to get
// `Bundle evaluation threw: Cannot read properties of undefined (reading '_s')`
// and nothing else. That message names neither a file nor a library, and the
// offending call is routinely several imports away from any component the
// manifest mentions: issue #257's two repos reached a Pinia store through a
// composable and a router through a store barrel.
//
// Two changes make the throw addressable, and both live here:
//
//   1. `statecraft publish --build-only --emit-bundle` now builds with
//      `build.sourcemap`, so each emitted chunk has a `.map` beside it.
//   2. The harness compiles each chunk with `vm.compileFunction` under its
//      real path and hands Babel the chunk's map as `inputSourceMap`, so
//      Babel's ESM→CJS output map composes through to the repo's own sources.
//
// What survives is a stack frame like `/…/assets/index-a1b2.js:1:14812` which
// this module walks back to `src/common/composables/useDevice.ts:4:19`.
//
// Everything here is best-effort by construction. A bundle built by an older
// CLI has no maps, a published-URL bundle has no local chunks at all, and a
// throw can happen inside a peer we supplied rather than in the bundle. In
// every one of those cases the caller keeps the unmapped message: attribution
// is extra information, never a precondition.

import { readFileSync } from 'node:fs';
import { dirname, resolve as resolvePath } from 'node:path';
import { TraceMap, originalPositionFor, type EncodedSourceMap } from '@jridgewell/trace-mapping';

/** `//# sourceMappingURL=<url>` — last occurrence wins, per the convention. */
const SOURCE_MAPPING_URL_RE = /\/\/[#@]\s*sourceMappingURL=([^\s'"]+)\s*$/gm;

/**
 * Read the source map a built file points at.
 *
 * Handles both shapes Vite can emit: a sibling `.map` file (what a lib build
 * writes) and an inline `data:` URL. Returns `null` for anything unreadable.
 * A missing map is the normal state of a bundle built by a CLI that predates
 * the flag.
 */
export function readSourceMap(filePath: string, code: string): EncodedSourceMap | null {
    let url: string | undefined;
    for (const m of code.matchAll(SOURCE_MAPPING_URL_RE)) url = m[1];
    if (!url) return null;
    try {
        if (url.startsWith('data:')) {
            const comma = url.indexOf(',');
            if (comma < 0) return null;
            const payload = url.slice(comma + 1);
            const json = url.slice(0, comma).includes(';base64')
                ? Buffer.from(payload, 'base64').toString('utf8')
                : decodeURIComponent(payload);
            return JSON.parse(json) as EncodedSourceMap;
        }
        return JSON.parse(
            readFileSync(resolvePath(dirname(filePath), url), 'utf8'),
        ) as EncodedSourceMap;
    } catch {
        return null;
    }
}

/**
 * Frames V8 writes for code compiled by `vm.compileFunction`, which carry the
 * `filename` we passed rather than `<anonymous>`. Both shapes appear:
 * `at fn (/path/file.js:12:3)` and the bare `at /path/file.js:12:3`.
 */
const STACK_FRAME_RE = /\(?((?:\/|[A-Za-z]:\\)[^\s()]+?):(\d+):(\d+)\)?\s*$/;

/**
 * Walk a stack back to the design system's own source, and say where.
 *
 * Two rules apply. A frame is ours only if its file is a key in `maps`: a
 * frame inside the worker's React or Vue is simply absent and gets skipped,
 * since a peer's internals are never the answer to "what in this design
 * system threw?" Of the frames that are ours, the first one outside
 * `node_modules` wins.
 *
 * The second rule matters because a module-scope Pinia call throws inside
 * Pinia, so the top frame maps to
 * `node_modules/.pnpm/pinia@3.0.4…/dist/pinia.mjs:1711`, which is accurate but
 * tells the reader nothing they can act on. The caller one frame down is
 * `src/common/composables/useDevice.ts:4`, which is the line that has to
 * change. Measured on `un-pany/v3-admin-vite`, the repo the issue was filed
 * from.
 *
 * Returns `undefined` when nothing can be said, and a bare `file:line:col`
 * when the frame is ours but unmapped (no map emitted): the emitted chunk is
 * still more than the agent had before.
 */
export function attributeStack(
    stack: string | undefined,
    maps: Map<string, TraceMap | null>,
    /**
     * Directory the bundle was read from. Only used to shorten an unmapped
     * frame: `assets/index-a1b2.js` rather than the full path of whatever
     * temp directory the CLI emitted into, which tells the reader nothing.
     */
    baseDir?: string,
): string | undefined {
    if (!stack) return undefined;
    let fallback: string | undefined;
    for (const raw of stack.split('\n')) {
        const line = raw.trim();
        if (!line.startsWith('at ')) continue;
        const m = STACK_FRAME_RE.exec(line);
        if (!m) continue;
        const [, file, lineNo, colNo] = m;
        if (!maps.has(file)) continue;
        const map = maps.get(file);
        const shortFile =
            baseDir && file.startsWith(`${baseDir}/`) ? file.slice(baseDir.length + 1) : file;
        let where = `${shortFile}:${lineNo}:${colNo}`;
        let vendored = false;
        if (map) {
            try {
                const pos = originalPositionFor(map, {
                    line: Number(lineNo),
                    column: Number(colNo) - 1,
                });
                if (pos.source) {
                    // Vite writes sources relative to the scratch, so they
                    // arrive as `../src/foo.ts`. Keep the repo's own shape by
                    // dropping the walk-up prefix rather than resolving to an
                    // absolute path inside a scratch directory nobody will
                    // look in.
                    const source = pos.source.replace(/^(\.\.\/)+/, '');
                    const col = pos.column === null ? '' : `:${pos.column + 1}`;
                    where = `${source}:${pos.line ?? lineNo}${col}`;
                    vendored = /(^|\/)node_modules\//.test(source);
                }
            } catch {
                // A malformed map is not worth failing a render check over.
            }
        }
        if (!vendored) return where;
        fallback ??= where;
    }
    return fallback;
}

/** Parse a raw map into a `TraceMap`, or `null` if it is unusable. */
export function toTraceMap(map: unknown): TraceMap | null {
    if (!map) return null;
    try {
        return new TraceMap(map as EncodedSourceMap);
    } catch {
        return null;
    }
}
