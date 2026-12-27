import { useEffect, useState } from 'react';
import { sanitizeComponentStack, sanitizeStack } from './stackTrace';

export interface RuntimeError {
    message: string;
    at: number;
    source?: 'react' | 'vue';
    stack?: string;
    componentStack?: string;
}

export interface RuntimeErrorDetails {
    source?: 'react' | 'vue';
    stack?: string | null;
    componentStack?: string | null;
}

type Listener = (err: RuntimeError | null) => void;
type AnyListener = (stateId: string, err: RuntimeError | null) => void;

const errors = new Map<string, RuntimeError>();
const listeners = new Map<string, Set<Listener>>();
const anyListeners = new Set<AnyListener>();

const emit = (stateId: string) => {
    const value = errors.get(stateId) ?? null;
    const subs = listeners.get(stateId);
    if (subs) for (const cb of subs) cb(value);
    for (const cb of anyListeners) cb(stateId, value);
};

export const setRuntimeError = (
    stateId: string,
    message: string,
    details?: RuntimeErrorDetails,
): void => {
    const source = details?.source;
    const stack = sanitizeStack(details?.stack);
    const componentStack = sanitizeComponentStack(details?.componentStack);
    const existing = errors.get(stateId);
    if (
        existing
        && existing.message === message
        && existing.source === source
        && existing.stack === stack
        && existing.componentStack === componentStack
    ) {
        return;
    }
    errors.set(stateId, {
        message,
        at: Date.now(),
        ...(source ? { source } : {}),
        ...(stack ? { stack } : {}),
        ...(componentStack ? { componentStack } : {}),
    });
    emit(stateId);
};

export const clearRuntimeError = (stateId: string): void => {
    if (!errors.has(stateId)) return;
    errors.delete(stateId);
    emit(stateId);
};

/** Subscribe to every runtime error change across all states. Used by the
 * canvas-isolation bridge to forward canvas-side errors to the editor. */
export const subscribeAnyRuntimeError = (cb: AnyListener): (() => void) => {
    anyListeners.add(cb);
    return () => { anyListeners.delete(cb); };
};

export const getRuntimeError = (stateId: string): RuntimeError | null => {
    return errors.get(stateId) ?? null;
};

export const subscribeRuntimeError = (stateId: string, cb: Listener): (() => void) => {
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

export const useRuntimeError = (stateId: string | null | undefined): RuntimeError | null => {
    const [value, setValue] = useState<RuntimeError | null>(() =>
        stateId ? getRuntimeError(stateId) : null,
    );
    useEffect(() => {
        if (!stateId) {
            setValue(null);
            return;
        }
        setValue(getRuntimeError(stateId));
        return subscribeRuntimeError(stateId, setValue);
    }, [stateId]);
    return value;
};
