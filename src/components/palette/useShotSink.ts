import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useBackend, useQuery } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import type { ShotSink } from './paletteCaptureRig';
import { ShotStore } from './shotStore';

/**
 * Backend-backed store for palette component screenshots.
 *
 * Shots are shared across clients via a live query, so as one client uploads
 * screenshots, other open panels receive them and skip re-capturing those
 * components.
 *
 * `save` follows the mint -> POST -> record flow used by canvas image uploads
 * (`src/bridge/useImageUploadBridge.ts`) and avatars.
 */
export function useShotSink(
    designSystemId: string | null,
    ns: string,
): ShotSink {
    const backend = useBackend();
    // `DesignSystemContext` returns a `__loading__` placeholder id while
    // resolving; passing a non-id to a `v.id()` validator throws during render.
    const usable = !!designSystemId && !designSystemId.startsWith('__');
    const dsId = (usable ? designSystemId : null) as Id<'designSystems'> | null;

    const rows = useQuery(
        api.designSystemShots.listForNamespace,
        dsId ? { designSystemId: dsId, ns } : 'skip',
    );

    // Store query results in a per-hash store instead of changing the sink
    // identity, so the tile list does not re-render as shots stream in. See shotStore.ts.
    const storeRef = useRef<ShotStore | null>(null);
    if (!storeRef.current) storeRef.current = new ShotStore();
    const store = storeRef.current;

    useEffect(() => {
        if (rows === undefined) return;
        const m = new Map<string, string>();
        for (const r of rows) m.set(r.snippetHash, r.url);
        store.replaceAll(m);
    }, [rows, store]);

    // A namespace change invalidates every stored url.
    useEffect(() => { store.clear(); }, [store, dsId, ns]);

    // Sweep superseded namespaces once per (design system, namespace) to free
    // orphaned PNGs. The mutation is bounded server-side, so loop while `more`.
    const sweptRef = useRef<string | null>(null);
    const rowsLoaded = rows !== undefined;
    useEffect(() => {
        if (!dsId || !rowsLoaded) return;
        const key = `${dsId}:${ns}`;
        if (sweptRef.current === key) return;
        sweptRef.current = key;
        let cancelled = false;
        void (async () => {
            for (let i = 0; i < 20 && !cancelled; i++) {
                try {
                    const r = await backend.mutation(api.designSystemShots.sweepStaleNamespaces, {
                        designSystemId: dsId, keepNs: ns,
                    });
                    if (!r.more) return;
                } catch {
                    return; // Best effort; a failed sweep only leaks storage.
                }
            }
        })();
        return () => { cancelled = true; };
    }, [backend, dsId, ns, rowsLoaded]);

    const save = useCallback(async (
        snippetHash: string, blob: Blob, width: number, height: number,
    ): Promise<string> => {
        if (!dsId) throw new Error('no design system');
        const uploadUrl = await backend.mutation(api.designSystemShots.generateUploadUrl, {
            designSystemId: dsId,
        });
        const res = await fetch(uploadUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'image/png' },
            body: blob,
        });
        if (!res.ok) throw new Error(`upload failed: ${res.status}`);
        const { storageId } = (await res.json()) as { storageId: Id<'_storage'> };
        const result = await backend.mutation(api.designSystemShots.record, {
            designSystemId: dsId, ns, snippetHash, storageId, width, height,
        });
        if (!result.ok) throw new Error(result.error.message ?? 'record failed');
        // Publish immediately so the requesting tile paints before the query round-trips.
        store.set(snippetHash, result.url);
        return result.url;
    }, [backend, dsId, ns, store]);

    // Keep sink identity stable as shots arrive; changes only on design system,
    // namespace, or initial load state.
    return useMemo<ShotSink>(() => ({
        // Wait for the initial query before capturing to avoid re-shooting stored shots.
        ready: dsId !== null && rowsLoaded,
        store,
        lookup: (hash) => store.get(hash),
        save,
    }), [dsId, rowsLoaded, save, store]);
}
