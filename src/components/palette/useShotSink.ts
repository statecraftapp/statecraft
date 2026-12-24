import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useBackend, useQuery } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import type { ShotSink } from './paletteCaptureRig';
import { ShotStore } from './shotStore';

/**
 * Backend-backed store for palette component screenshots.
 *
 * Shots are shared rather than per-browser: a second machine, a teammate or a
 * cleared cache pays nothing for a catalog somebody has already captured. It
 * also means the capture work is naturally split — the query is live, so as one
 * client's shots land, every other open panel sees them and drops those
 * components from its own queue.
 *
 * `save` is the mint -> POST -> record flow used by canvas image upload
 * (`src/bridge/useImageUploadBridge.ts`) and avatars.
 */
export function useShotSink(
    designSystemId: string | null,
    ns: string,
): ShotSink {
    const backend = useBackend();
    // `DesignSystemContext` hands out a placeholder adapter with the literal id
    // `__loading__` while a real one resolves. A Backend id never contains an
    // underscore, and passing a non-id to a `v.id()` validator throws during
    // render — which would take the whole panel down, not just the previews.
    const usable = !!designSystemId && !designSystemId.startsWith('__');
    const dsId = (usable ? designSystemId : null) as Id<'designSystems'> | null;

    const rows = useQuery(
        api.designSystemShots.listForNamespace,
        dsId ? { designSystemId: dsId, ns } : 'skip',
    );

    // Query results land in a per-hash subscription store rather than in the
    // sink's identity. That keeps this hook's return value stable as shots
    // arrive, so the capture context does not change, so the tile list does not
    // re-render several hundred times over a cold catalog. See shotStore.ts.
    const storeRef = useRef<ShotStore | null>(null);
    if (!storeRef.current) storeRef.current = new ShotStore();
    const store = storeRef.current;

    useEffect(() => {
        if (rows === undefined) return;
        const m = new Map<string, string>();
        for (const r of rows) m.set(r.snippetHash, r.url);
        store.replaceAll(m);
    }, [rows, store]);

    // A namespace change means every stored url refers to the wrong generation.
    useEffect(() => { store.clear(); }, [store, dsId, ns]);

    // Sweep superseded namespaces once per (design system, namespace). A
    // republish or a theme switch strands a whole catalog of PNGs that nothing
    // will ever read again but that still take up storage. Bounded
    // server-side, so loop while it reports more.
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
                    return; // Best effort; a failed sweep costs storage, not correctness.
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
        // Publish immediately rather than waiting for the query to round-trip,
        // so the tile that asked paints as soon as its PNG exists.
        store.set(snippetHash, result.url);
        return result.url;
    }, [backend, dsId, ns, store]);

    // Deliberately NOT re-memoized when a shot arrives — that is what `store`
    // is for. This changes only when the design system, namespace or loading
    // state does.
    return useMemo<ShotSink>(() => ({
        // Not ready until the query has answered. Capturing before then would
        // re-shoot a catalog that is already stored.
        ready: dsId !== null && rowsLoaded,
        store,
        lookup: (hash) => store.get(hash),
        save,
    }), [dsId, rowsLoaded, save, store]);
}
