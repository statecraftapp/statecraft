import { useEffect, useState } from 'react';

export interface TransientHint {
    text: string;
    at: number;
}

type Listener = (hint: TransientHint | null) => void;

let current: TransientHint | null = null;
let clearTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<Listener>();

const emit = (): void => {
    for (const cb of listeners) cb(current);
};

const DEFAULT_DURATION_MS = 3000;

/**
 * Surface a one-line hint at the top of the canvas. Used when a no-op key
 * action would otherwise be silent (e.g. Backspace on the only top-level
 * element). Auto-clears after `durationMs`. Subsequent calls reset the timer
 * and replace the message; `at` ticks each call so React subscribers re-render
 * even when the same text is shown again.
 */
export const showHint = (text: string, durationMs = DEFAULT_DURATION_MS): void => {
    current = { text, at: Date.now() };
    if (clearTimer) clearTimeout(clearTimer);
    clearTimer = setTimeout(() => {
        current = null;
        clearTimer = null;
        emit();
    }, durationMs);
    emit();
};

export const clearHint = (): void => {
    if (clearTimer) {
        clearTimeout(clearTimer);
        clearTimer = null;
    }
    if (current === null) return;
    current = null;
    emit();
};

export const useTransientHint = (): TransientHint | null => {
    const [value, setValue] = useState<TransientHint | null>(current);
    useEffect(() => {
        setValue(current);
        listeners.add(setValue);
        return () => {
            listeners.delete(setValue);
        };
    }, []);
    return value;
};
