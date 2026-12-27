/**
 * Stack trace and React/Vue component stack sanitization, frame classification,
 * and formatting utilities.
 *
 * Used across the canvas runtime, editor error cards, and backend/daemon
 * reporting pipeline. Must stay free of DOM/React imports so it can be
 * bundled cleanly into `/canvas-runtime/runtime-error-hints.mjs` and tested
 * directly under Node.
 */

export const MAX_STACK_LINES = 20;
export const MAX_STACK_BYTES = 3072; // 3 KB
export const MAX_COMPONENT_STACK_LINES = 15;
export const MAX_COMPONENT_STACK_BYTES = 1536; // 1.5 KB
export const DEFAULT_VISIBLE_STACK_FRAMES = 8;

export interface StackFrame {
    raw: string;
    display: string;
    isInternal: boolean;
}

export interface FilteredStack {
    visible: StackFrame[];
    all: StackFrame[];
    hiddenCount: number;
}

// Strips `?query` parameters from URLs (including pre-signed `/api/ds-assets/`
// tokens) while preserving `:line:col` suffixes and surrounding delimiters.
const URL_QUERY_RE = /((?:\b(?:https?:\/\/|blob:https?:\/\/)|(?<![\w])\/)[^\s):?#]+)\?[^\s):]+/g;
const ABOUT_SRCDOC_RE = /\babout:srcdoc\b/g;

// Internal component wrappers stripped from React/Vue component stacks so users
// see only their state's component tree.
const INTERNAL_COMPONENT_NAMES = new Set([
    'LiveProvider',
    'StateLiveProvider',
    'LivePreview',
    'PreviewOrError',
    'FrameErrorBoundary',
    'CanvasRouterIsolation',
    'MemoryRouter',
    'Router',
    'WouterRouter',
    'Shell',
    'ErrorBoundary',
    'StatePreview',
    'StateLivePreview',
    'Anonymous',
]);

// Patterns identifying framework/runtime internals in JS call stacks.
const INTERNAL_FRAME_PATTERNS: RegExp[] = [
    /react-dom/i,
    /\bscheduler\b/i,
    /react-live/i,
    /canvas-runtime\/react-live/i,
    /\bStateLiveProvider\b/,
    /\bFrameErrorBoundary\b/,
    /\bCanvasRouterIsolation\b/,
    /\bPreviewOrError\b/,
    /node_modules\/react(?:-dom)?\//i,
    /\/vendor\/react(?:-dom)?[@/]/i,
    /\/vendor\/vue[@/]/i,
    /vue\.esm-browser/i,
    /vue\.runtime/i,
    /@vue\/runtime-/i,
    /\/@vite\/client/i,
];

function utf8ByteLength(str: string): number {
    if (typeof TextEncoder !== 'undefined') {
        return new TextEncoder().encode(str).length;
    }
    return str.length;
}

function truncateToBytes(str: string, maxBytes: number): string {
    if (utf8ByteLength(str) <= maxBytes) return str;
    // Truncate on line boundaries first, then character boundaries if a single
    // line exceeds the budget.
    const lines = str.split('\n');
    const kept: string[] = [];
    let bytes = 0;
    for (const line of lines) {
        const sep = kept.length > 0 ? 1 : 0;
        const lineBytes = utf8ByteLength(line);
        if (bytes + sep + lineBytes <= maxBytes) {
            kept.push(line);
            bytes += sep + lineBytes;
        } else {
            if (kept.length === 0) {
                // Single line is larger than maxBytes: slice conservatively.
                let end = Math.min(line.length, maxBytes);
                while (end > 0 && utf8ByteLength(line.slice(0, end)) > maxBytes - 1) {
                    end -= 1;
                }
                return line.slice(0, end) + '…';
            }
            break;
        }
    }
    return kept.join('\n');
}

function cleanFrameLine(line: string): string {
    return line
        .replace(URL_QUERY_RE, '$1')
        .replace(ABOUT_SRCDOC_RE, '<frame>')
        .trimEnd();
}

/**
 * Sanitize a raw JS `Error.stack`:
 * - Strips `?query` params from all URLs (preventing signed asset token leaks).
 * - Normalizes `about:srcdoc` to `<frame>`.
 * - Drops empty lines and caps at `maxLines` lines and `maxBytes` UTF-8 bytes.
 */
export function sanitizeStack(
    raw: string | null | undefined,
    maxLines = MAX_STACK_LINES,
    maxBytes = MAX_STACK_BYTES,
): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;

    const lines = trimmed
        .split(/\r?\n/)
        .map(cleanFrameLine)
        .filter((l) => l.trim().length > 0)
        .slice(0, maxLines);

    if (lines.length === 0) return undefined;
    const joined = lines.join('\n');
    return truncateToBytes(joined, maxBytes);
}

// Matches React (`at Card (...)` / `in Card (...)`) or Vue (`at <Card> ...`)
// component stack lines to extract the component name.
const COMPONENT_FRAME_RE = /^\s*(?:at|in)\s+<?([A-Za-z_$][\w$.-]*)>?/;

/**
 * Sanitize a React `ErrorInfo.componentStack` or Vue ancestor stack:
 * - Strips internal Statecraft/router/live-provider wrapper frames.
 * - Strips `?query` params from URLs and normalizes `about:srcdoc`.
 * - Caps at `maxLines` lines and `maxBytes` UTF-8 bytes.
 */
export function sanitizeComponentStack(
    raw: string | null | undefined,
    maxLines = MAX_COMPONENT_STACK_LINES,
    maxBytes = MAX_COMPONENT_STACK_BYTES,
): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;

    const lines: string[] = [];
    for (const rawLine of trimmed.split(/\r?\n/)) {
        const cleaned = cleanFrameLine(rawLine).trim();
        if (!cleaned) continue;
        const m = COMPONENT_FRAME_RE.exec(cleaned);
        if (m && INTERNAL_COMPONENT_NAMES.has(m[1])) continue;
        lines.push(cleaned);
        if (lines.length >= maxLines) break;
    }

    if (lines.length === 0) return undefined;
    return truncateToBytes(lines.join('\n'), maxBytes);
}

/**
 * Returns true if a single JS stack frame belongs to React, Vue, scheduler,
 * react-live, or Statecraft's internal frame wrappers rather than user/DS code.
 */
export function isInternalFrame(line: string): boolean {
    for (const re of INTERNAL_FRAME_PATTERNS) {
        if (re.test(line)) return true;
    }
    return false;
}

const ERROR_HEADER_RE = /^\s*(?:[A-Za-z_$][\w$]*Error|Error|DOMException):/;

/**
 * Parse a sanitized (or raw) stack string into classified frames, omitting the
 * leading `Error: message` header line when stack frames follow it.
 */
export function parseStackFrames(stack: string): StackFrame[] {
    const lines = stack
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

    if (lines.length === 0) return [];
    const startIdx = lines.length > 1 && ERROR_HEADER_RE.test(lines[0]) ? 1 : 0;

    return lines.slice(startIdx).map((raw) => ({
        raw,
        display: cleanFrameLine(raw),
        isInternal: isInternalFrame(raw),
    }));
}

/**
 * Filter a stack trace to the top `limit` user/DS frames (hiding internal
 * React/Vue/scheduler/react-live frames). If every frame is internal, falls
 * back to showing the top `limit` frames so the user still sees a trace.
 */
export function filterStackFrames(
    stack: string | null | undefined,
    limit = DEFAULT_VISIBLE_STACK_FRAMES,
): FilteredStack {
    if (!stack) return { visible: [], all: [], hiddenCount: 0 };
    const all = parseStackFrames(stack);
    if (all.length === 0) return { visible: [], all: [], hiddenCount: 0 };

    const userFrames = all.filter((f) => !f.isInternal);
    const preferred = userFrames.length > 0 ? userFrames : all;
    const visible = preferred.slice(0, limit);
    const hiddenCount = Math.max(0, all.length - visible.length);
    return { visible, all, hiddenCount };
}

/**
 * Extract user/DS component names (PascalCase or hyphenated Vue custom tags)
 * from a React or Vue component stack, skipping internal wrappers and plain
 * lowercase HTML tags.
 */
export function extractComponentNamesFromStack(
    componentStack: string | null | undefined,
): string[] {
    if (!componentStack) return [];
    const names: string[] = [];
    for (const rawLine of componentStack.split(/\r?\n/)) {
        const m = COMPONENT_FRAME_RE.exec(rawLine.trim());
        if (!m) continue;
        const name = m[1];
        if (INTERNAL_COMPONENT_NAMES.has(name)) continue;
        // Skip native lowercase HTML elements (div, span, button), keep
        // PascalCase components and kebab-case custom elements (my-button).
        if (!/^[A-Z]/.test(name) && !name.includes('-')) continue;
        names.push(name);
    }
    return names;
}

export interface CopyErrorDetails {
    message: string;
    hintTitle?: string;
    hintSuggestion?: string;
    componentStack?: string | null;
    stack?: string | null;
}

/**
 * Format runtime error details as a clean Markdown block for clipboard copy.
 */
export function formatErrorForCopy(details: CopyErrorDetails): string {
    const sections: string[] = [];
    sections.push('### Runtime Error\n```\n' + details.message.trim() + '\n```');
    if (details.hintTitle || details.hintSuggestion) {
        const hintLines: string[] = [];
        if (details.hintTitle) hintLines.push(`**Hint:** ${details.hintTitle}`);
        if (details.hintSuggestion) hintLines.push(details.hintSuggestion);
        sections.push(hintLines.join('\n'));
    }
    if (details.componentStack && details.componentStack.trim()) {
        sections.push('#### Component tree\n```\n' + details.componentStack.trim() + '\n```');
    }
    if (details.stack && details.stack.trim()) {
        sections.push('#### Call stack\n```\n' + details.stack.trim() + '\n```');
    }
    return sections.join('\n\n');
}
