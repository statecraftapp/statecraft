// Best-effort source-map attribution for bundle evaluation errors.
// Chunks compiled via `vm.compileFunction` with composed Babel inputSourceMaps
// produce stack frames that walk back to repo-relative source positions.
// Falls back to unmapped messages when source maps are absent or unusable.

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
 * Walk a stack trace back to the first design-system source frame.
 *
 * Only frames whose file is in `maps` are considered (skipping peer internals),
 * and the first frame outside `node_modules` wins so library throws attribute
 * to the DS caller. Returns a repo-relative `file:line:col` (or unmapped chunk
 * position if no source map is available), or `undefined`.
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
