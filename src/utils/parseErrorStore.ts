export type ParseErrorKind = 'parse' | 'banned-identifier';

export interface ParseError {
    message: string;
    line: number | null;
    column: number | null;
    at: number;
    /**
     * `parse` = Babel / @vue/compiler-dom syntax failure. `banned-identifier`
     * = the AST walker found a security-policy violation (`window`,
     * `fetch`, `document.cookie`, and so on; see `BANNED_GLOBALS` in
     * `scripts/validate-state.ts`). The canvas's IframeStateFrame
     * gates rendering on the latter so banned code never reaches
     * react-live / vue eval.
     */
    kind: ParseErrorKind;
    /** For `banned-identifier`: the identifier or member-access pattern. */
    identifier?: string;
}

type Listener = (err: ParseError | null) => void;

const errors = new Map<string, ParseError>();
const listeners = new Map<string, Set<Listener>>();

const emit = (stateId: string) => {
    const subs = listeners.get(stateId);
    if (!subs) return;
    const value = errors.get(stateId) ?? null;
    for (const cb of subs) cb(value);
};

// Babel error messages end with `(line:col)` when they have location info.
// Stripping the "unknown: " prefix makes the messages readable to non-coders.
const LOCATION_RE = /\((\d+):(\d+)\)\s*$/;
const UNKNOWN_PREFIX_RE = /^(?:unknown|\S+\.\S+):\s*/;

export const parseErrorFromException = (err: unknown): ParseError => {
    const raw = err instanceof Error ? err.message : String(err);
    const cleaned = raw.replace(UNKNOWN_PREFIX_RE, '');
    const match = cleaned.match(LOCATION_RE);
    const message = match ? cleaned.slice(0, match.index).trim() : cleaned.trim();
    return {
        message,
        line: match ? Number(match[1]) : null,
        column: match ? Number(match[2]) : null,
        at: Date.now(),
        kind: 'parse',
    };
};

export const setParseError = (stateId: string, err: unknown): void => {
    // Preserve any existing `banned-identifier` error. Babel parse failures are
    // downstream noise from broken edits made after a security violation
    // landed, and the security error is the actionable one, so it must not be
    // overwritten. Cleared on the next `clearParseError` call.
    const existing = errors.get(stateId);
    if (existing?.kind === 'banned-identifier') return;
    errors.set(stateId, parseErrorFromException(err));
    emit(stateId);
};

export const setBannedIdentifierError = (
    stateId: string,
    identifier: string,
    line: number | null,
    column: number | null,
): void => {
    errors.set(stateId, {
        message:
            `\`${identifier}\` is not allowed in state code (security policy — it can read auth tokens or exfiltrate via the network). ` +
            `Use component props / local state instead.`,
        line,
        column,
        at: Date.now(),
        kind: 'banned-identifier',
        identifier,
    });
    emit(stateId);
};

export const clearParseError = (stateId: string): void => {
    if (!errors.has(stateId)) return;
    errors.delete(stateId);
    emit(stateId);
};

export const getParseError = (stateId: string): ParseError | null => {
    return errors.get(stateId) ?? null;
};

export const subscribeParseError = (stateId: string, cb: Listener): (() => void) => {
    let subs = listeners.get(stateId);
    if (!subs) {
        subs = new Set();
        listeners.set(stateId, subs);
    }
    subs.add(cb);
    return () => {
        const s = listeners.get(stateId);
        if (!s) return;
        s.delete(cb);
        if (s.size === 0) listeners.delete(stateId);
    };
};

// React hook, kept here to centralize the debounce. The debounce sits at the
// UI layer so the store itself stays synchronous truth. Keystroke-level
// flashing is hidden by the subscriber rather than by the writer.
import { useEffect, useState } from 'react';

export const useParseError = (stateId: string | null | undefined, debounceMs = 600): ParseError | null => {
    const [value, setValue] = useState<ParseError | null>(() =>
        stateId ? getParseError(stateId) : null,
    );

    useEffect(() => {
        if (!stateId) {
            setValue(null);
            return;
        }
        let timer: ReturnType<typeof setTimeout> | null = null;
        const apply = (next: ParseError | null) => {
            if (timer) clearTimeout(timer);
            if (next === null) {
                // Clear immediately. Users want the "broken" state to disappear
                // the moment their code parses, not 600ms later.
                setValue(null);
            } else {
                timer = setTimeout(() => setValue(next), debounceMs);
            }
        };
        setValue(getParseError(stateId));
        const unsub = subscribeParseError(stateId, apply);
        return () => {
            if (timer) clearTimeout(timer);
            unsub();
        };
    }, [stateId, debounceMs]);

    return value;
};
