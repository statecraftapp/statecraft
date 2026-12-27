// Bridges the per-state in-memory error stores (runtimeErrorStore +
// parseErrorStore) to Backend's `stateRenderStatus` table so the daemon
// can surface canvas-side render errors in `<project>/_status.md`.
//
// The hook subscribes to every state in the active project and pushes
// the merged (parse + runtime) status to the `report` mutation, debounced
// per-state to avoid keystroke-level write spam. When both error stores
// are empty for a state, it sends nulls so the Backend row is deleted.
// See `backend/stateRenderStatus.ts` for the upsert/delete contract.
//
// Mounted from ProjectContext when a project is active; tears down on
// project switch.

import { useEffect, useRef } from 'react';
import { useBackend } from '../../server/runtime/react';
import type { Id } from '../../backend/_generated/dataModel';
import { api } from '../../backend/_generated/api';
import {
    subscribeRuntimeError,
    getRuntimeError,
} from '../utils/runtimeErrorStore';
import {
    subscribeParseError,
    getParseError,
} from '../utils/parseErrorStore';
import {
    formatRuntimeErrorHint,
    extractOffendingComponent,
} from '../adapters/runtimeErrorHints';

const DEBOUNCE_MS = 800;

// Identifies which client wrote the row. Daemon uses this for telemetry
// and to distinguish frontend writes from CLI / future surface writes.
// Bumped if we change the wire shape so old rows can be ignored cleanly.
const CLIENT_VERSION = 'web@1';

interface ParseErrorPayload {
    message: string;
    line?: number;
    column?: number;
}

interface RuntimeErrorPayload {
    message: string;
    hintTitle?: string;
    hintSuggestion?: string;
    offendingComponent?: string;
    stack?: string;
    componentStack?: string;
}

interface Snapshot {
    parseError: ParseErrorPayload | null;
    runtimeError: RuntimeErrorPayload | null;
}

function snapshotsEqual(a: Snapshot, b: Snapshot): boolean {
    // Cheap structural compare via JSON. The payloads are tiny and shaped
    // identically by `computeSnapshot`, so key-order isn't a concern.
    return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Subscribe to runtime + parse error stores for every state in the active
 * project and report changes to Backend. No-op when `projectId` is null
 * (project not yet selected, or pending creation).
 *
 * `scope` is the active design system's render scope. It is passed through to
 * `formatRuntimeErrorHint` so runtime errors land in the daemon with the
 * same diagnostic hint the in-canvas error card shows.
 */
export function useStateRenderStatusReporter(
    projectId: Id<'projects'> | null,
    stateIds: string[],
    scope: Record<string, unknown> | null,
): void {
    const backend = useBackend();
    // Per-state record of "what we last sent" so we don't fire identical
    // mutations on every cosmetic store re-emit.
    const lastSentRef = useRef<Map<string, Snapshot>>(new Map());
    // Per-state debounce timer.
    const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

    // Re-key the dependency on the joined ids so adding/removing a state
    // re-runs the effect (resubscribes), but reordering doesn't.
    const stateKey = stateIds.slice().sort().join(',');

    useEffect(() => {
        if (!projectId) return;

        const computeSnapshot = (stateId: string): Snapshot => {
            const parseRaw = getParseError(stateId);
            const runtimeRaw = getRuntimeError(stateId);
            const parseError: ParseErrorPayload | null = parseRaw
                ? {
                      message: parseRaw.message,
                      ...(parseRaw.line !== null && { line: parseRaw.line }),
                      ...(parseRaw.column !== null && { column: parseRaw.column }),
                  }
                : null;
            let runtimeError: RuntimeErrorPayload | null = null;
            if (runtimeRaw) {
                const hint = formatRuntimeErrorHint(
                    runtimeRaw.message,
                    scope ?? undefined,
                    runtimeRaw.componentStack,
                );
                const offending = extractOffendingComponent(
                    runtimeRaw.message,
                    runtimeRaw.componentStack,
                );
                runtimeError = {
                    message: runtimeRaw.message,
                    ...(hint?.title && { hintTitle: hint.title }),
                    ...(hint?.suggestion && { hintSuggestion: hint.suggestion }),
                    ...(offending && { offendingComponent: offending }),
                    ...(runtimeRaw.stack && { stack: runtimeRaw.stack }),
                    ...(runtimeRaw.componentStack && { componentStack: runtimeRaw.componentStack }),
                };
            }
            return { parseError, runtimeError };
        };

        const flush = (stateId: string) => {
            const current = computeSnapshot(stateId);
            const prev = lastSentRef.current.get(stateId);
            if (prev && snapshotsEqual(prev, current)) return;
            lastSentRef.current.set(stateId, current);

            // Best-effort: ignore failures (network down, perms changed).
            // The next genuine change will retry, and the daemon's stale
            // window protects against losing transient updates.
            void backend
                .mutation(api.stateRenderStatus.report, {
                    projectId,
                    stateId,
                    parseError: current.parseError,
                    runtimeError: current.runtimeError,
                    clientVersion: CLIENT_VERSION,
                })
                .catch(() => {
                    // Drop the cached snapshot so the next change forces a retry.
                    lastSentRef.current.delete(stateId);
                });
        };

        const schedule = (stateId: string) => {
            const existing = timersRef.current.get(stateId);
            if (existing) clearTimeout(existing);
            const t = setTimeout(() => {
                timersRef.current.delete(stateId);
                flush(stateId);
            }, DEBOUNCE_MS);
            timersRef.current.set(stateId, t);
        };

        const unsubs: Array<() => void> = [];
        for (const stateId of stateIds) {
            unsubs.push(subscribeRuntimeError(stateId, () => schedule(stateId)));
            unsubs.push(subscribeParseError(stateId, () => schedule(stateId)));
            // Push the current state too, which covers the case where errors
            // already existed before this hook subscribed (e.g. project
            // switch where the canvas immediately re-throws).
            schedule(stateId);
        }

        // Capture a stable handle to the timers map so cleanup uses the
        // same reference even if React re-uses the ref across remounts.
        const timers = timersRef.current;
        const lastSent = lastSentRef.current;
        return () => {
            for (const t of timers.values()) clearTimeout(t);
            timers.clear();
            for (const u of unsubs) u();
            // Don't clear lastSent: if the same project/states resubscribe
            // (common during HMR) we want to skip a redundant initial flush.
            void lastSent;
        };
    }, [projectId, stateKey, scope, backend]);
}
