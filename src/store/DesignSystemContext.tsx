import React, {
    createContext,
    useContext,
    useState,
    useCallback,
    useMemo,
    useEffect,
    useRef,
} from 'react';
import { useBackend, useMutation, useQuery } from '../../server/runtime/react';
import { api } from '../../backend/_generated/api';
import type { Id } from '../../backend/_generated/dataModel';
import { DesignSystemAdapter, ThemeMode } from '../types/designSystem';
import { parseDesignSystemYaml } from '../adapters/yamlSchema';
import { isUnpublishedPreview } from '../adapters/designSystemVisibility';
import {
    resolveCustomAdapter,
    formatResolveErrorHint,
    type BundleUrlFetcher,
} from '../adapters/resolver';

const STORAGE_KEY = 'statecraft-active-ds';
const IFRAME_FLAG_KEY = 'statecraft-iframe-frames';
const THEME_MODE_KEY = 'statecraft-theme-mode';

/**
 * Suppress a frontend status write when the row already has a fresh
 * status with the same ok/not-ok verdict. Rationale: this hook runs on
 * every tab focus + every workspace switch, so without a guard we'd
 * spam the `designSystems:updateStatus` mutation hundreds of times
 * per minute across open tabs. 60 seconds is long enough to silence
 * drive-bys, short enough that a real regression (package yanked,
 * esm.sh 404) still surfaces to the daemon within one minute of the
 * next render.
 *
 * Also skips the write when the current row status was written by a
 * non-frontend source (CLI import, daemon watcher) and is fresh. In
 * that case, whoever just pushed the DS has the authoritative view and
 * we shouldn't overwrite with a potentially different render result.
 */
const STATUS_FRESH_WINDOW_MS = 60_000;

type StatusArg = {
    ok: boolean;
    phase: 'yaml' | 'resolver' | 'peers' | 'none';
    errors: Array<{
        path: string;
        message: string;
        hintTitle?: string;
        hintSuggestion?: string;
    }>;
    checkedAt: number;
    source: 'frontend';
};

function publishStatusIfFresh(
    mutate: (args: { designSystemId: Id<'designSystems'>; status: StatusArg }) => Promise<unknown>,
    row: {
        _id: Id<'designSystems'>;
        status?: {
            ok: boolean;
            checkedAt: number;
            source: string;
        };
    },
    status: StatusArg,
): void {
    if (row.status) {
        const age = status.checkedAt - row.status.checkedAt;
        const sameVerdict = row.status.ok === status.ok;
        if (age >= 0 && age < STATUS_FRESH_WINDOW_MS && sameVerdict) {
            return;
        }
    }
    // Fire-and-forget. Failure (transient network error, etc.) is
    // deliberately swallowed, since status is a cache rather than user data. A
    // viewer-role caller isn't a failure: the mutation no-ops for them
    // rather than throwing.
    void mutate({ designSystemId: row._id, status }).catch(() => {});
}

// Placeholder used as `activeAdapter` before any Backend-backed YAML design
// system has resolved. Every design system in the app is YAML-defined and
// workspace-scoped, so on cold load we have nothing to render until the
// first row settles. This stub keeps downstream code from needing null
// checks and produces an empty (but functional) preview in the meantime.
const PLACEHOLDER_ADAPTER: DesignSystemAdapter = {
    id: '__loading__',
    name: 'Loading…',
    scope: {},
    components: [],
    reactIframeLoad: { scopeNames: [] },
};

// Types moved to ./designSystemContextTypes.ts so the canvas-bundle's
// CanvasDesignSystemContext can import them without depending on this
// (editor-only) provider. Imported here for local use and re-exported
// so existing external callers don't need updating.
import type {
    AdapterStatus,
    CustomAdapterError,
    CustomAdapterPending,
} from './designSystemContextTypes';
export type {
    AdapterStatus,
    CustomAdapterError,
    CustomAdapterPending,
} from './designSystemContextTypes';

interface DesignSystemContextType {
    adapters: DesignSystemAdapter[];
    /**
     * Convenience accessor. Equals the resolved adapter when
     * `activeAdapterStatus.kind === 'ready'`; otherwise a harmless placeholder
     * with empty scope. Use this for metadata reads (name, components, tokens)
     * where a transient placeholder is fine. Render surfaces that evaluate JSX
     * must check `activeAdapterStatus` instead.
     */
    activeAdapter: DesignSystemAdapter;
    activeAdapterStatus: AdapterStatus;
    /** User/project intent. Persists regardless of resolution outcome. */
    selectedAdapterId: string | null;
    setActiveAdapterId: (id: string) => void;
    /**
     * Preview override (issue #164, decision 6). It is a way of looking
     * rather than a state the project enters: it sits above
     * `selectedAdapterId` rather than writing into it, so it never touches
     * localStorage and never touches `project.designSystemId`.
     *
     * Both of those matter. `selectedAdapterId` is localStorage-backed, so a
     * write would leak the preview across sessions and resurrect the "silently
     * left on Preview" hazard, where a Handoff generates a PR against a design
     * system state that doesn't exist in the repo. And `project.designSystemId`
     * is global to every viewer, which is the shape PR-review's
     * `dsRowOverrideId` already took and this decision deliberately rejects.
     *
     * Cleared automatically whenever `selectedAdapterId` changes (i.e. on
     * project switch), so being left on Preview is impossible by construction
     * rather than prevented by a warning.
     */
    previewAdapterId: string | null;
    setPreviewAdapterId: (id: string | null) => void;
    /**
     * The id every render surface must actually resolve through:
     * `previewAdapterId ?? selectedAdapterId`.
     *
     * This differs from `selectedAdapterId` in a way that matters. Most
     * surfaces read the resolved `activeAdapter` / `activeAdapterStatus` and so
     * pick the override up for free, but the canvas is fed an id directly
     * (`useParentDesignSystemBridge`), so passing the raw selection there
     * renders the canvas against Live while every other surface shows Preview.
     * Anything handed an adapter id rather than a resolved adapter wants this
     * field.
     */
    effectiveAdapterId: string | null;
    /** True while viewing against a preview. Read-only: no edit, snapshot or
     *  handoff, and Share/Play is disabled with a reason. */
    isPreviewing: boolean;
    /**
     * The component edits currently in view, or null when not previewing.
     *
     * Derived once here rather than at each consumer, because the answer must be
     * the same everywhere. It is stamped onto comments written while previewing
     * (decision 6), where a caption that disagrees with what was on screen would
     * mislead.
     */
    previewComponentsInView: string[] | null;
    iframeFrames: boolean;
    setIframeFrames: (on: boolean) => void;
    customErrors: CustomAdapterError[];
    customPending: CustomAdapterPending[];
    _setCustomState: (state: {
        adapters: DesignSystemAdapter[];
        errors: CustomAdapterError[];
        pending: CustomAdapterPending[];
    }) => void;
    /** True once the Backend rows query has returned at least once. Lets
     *  `activeAdapterStatus` distinguish `missing` (deleted DS) from `none`
     *  (still cold-loading).
     */
    rowsLoaded: boolean;
    _setRowsLoaded: (loaded: boolean) => void;
    /**
     * Current theme mode (light/dark). The resolver pre-evaluates provider
     * props per mode via `$mode` markers, so changing this instantly swaps
     * the active provider tree without reloading the library.
     */
    themeMode: ThemeMode;
    setThemeMode: (mode: ThemeMode) => void;
}

const readInitialIframeFlag = (): boolean => {
    if (typeof localStorage !== 'undefined') {
        const stored = localStorage.getItem(IFRAME_FLAG_KEY);
        if (stored === '1') return true;
        if (stored === '0') return false;
    }
    return true;
};

const DesignSystemContext = createContext<DesignSystemContextType | null>(null);

const readInitialSelectedId = (): string | null => {
    if (typeof localStorage !== 'undefined') {
        return localStorage.getItem(STORAGE_KEY);
    }
    return null;
};

const readInitialThemeMode = (): ThemeMode => {
    if (typeof localStorage !== 'undefined') {
        const stored = localStorage.getItem(THEME_MODE_KEY);
        if (stored === 'light' || stored === 'dark') return stored;
    }
    // Default light: a fresh preview renders both component and canvas light
    // until the designer explicitly switches to dark or the design system
    // defines a dark theme. We deliberately do not follow the OS preference, so
    // previews look identical on any machine instead of flipping dark on a
    // dark-mode Mac.
    return 'light';
};

export const DesignSystemProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const [adapters, setAdapters] = useState<DesignSystemAdapter[]>([]);
    const [customErrors, setCustomErrors] = useState<CustomAdapterError[]>([]);
    const [customPending, setCustomPending] = useState<CustomAdapterPending[]>([]);
    const [selectedAdapterId, setSelectedAdapterId] = useState<string | null>(readInitialSelectedId);
    // Deliberately not seeded from localStorage and never written to it. See
    // the `previewAdapterId` doc on the context type. Session-scoped by
    // construction: a reload lands you back on Live.
    const [previewAdapterId, setPreviewAdapterId] = useState<string | null>(null);
    const [rowsLoaded, setRowsLoaded] = useState<boolean>(false);
    const [iframeFrames, setIframeFramesState] = useState<boolean>(readInitialIframeFlag);
    const [themeMode, setThemeModeState] = useState<ThemeMode>(readInitialThemeMode);

    // The id every render surface resolves through: normally the user or project
    // selection, and the preview row while previewing. This one substitution
    // carries Preview to the canvas (via the `set-design-system` bridge), the
    // inspector, the components panel and the authed Play route, without any
    // of them knowing Preview exists.
    const effectiveAdapterId = previewAdapterId ?? selectedAdapterId;
    const isPreviewing = previewAdapterId !== null;

    // What the preview row we're resolving through was built from. Null unless
    // previewing, so a consumer can use its presence as the condition.
    const previewComponentsInView = useMemo(() => {
        if (!previewAdapterId) return null;
        const row = adapters.find((a) => a.id === previewAdapterId);
        return row?.previewCoveredComponents ?? null;
    }, [adapters, previewAdapterId]);

    // Drop the override whenever the underlying selection changes, which
    // App.tsx does on every project switch. Being "silently left on Preview"
    // is then impossible rather than merely discouraged (decision 6).
    useEffect(() => {
        setPreviewAdapterId(null);
    }, [selectedAdapterId]);

    // Canonical status. The effective id drives every render decision; we
    // never silently substitute a different adapter.
    const activeAdapterStatus = useMemo<AdapterStatus>(() => {
        // No explicit selection yet. Fall back to the first ready adapter so
        // fresh workspaces have something to render; this path only applies
        // before the user (or a project) ever picked a design system.
        if (effectiveAdapterId === null) {
            if (adapters.length > 0) return { kind: 'ready', adapter: adapters[0] };
            return { kind: 'none' };
        }
        const ready = adapters.find((a) => a.id === effectiveAdapterId);
        if (ready) return { kind: 'ready', adapter: ready };
        const err = customErrors.find((e) => e.id === effectiveAdapterId);
        if (err) {
            return {
                kind: 'error',
                name: err.name,
                message: err.message,
                hint: formatResolveErrorHint(err.message),
            };
        }
        const pending = customPending.find((p) => p.id === effectiveAdapterId);
        if (pending) return { kind: 'pending', name: pending.name };
        // Selection doesn't appear in any bucket. If rows have loaded, the
        // referenced design system was deleted; otherwise we're still waiting
        // on the initial sync. Surface that as `pending` rather than `none`, so
        // FrameBody short-circuits to the loading placeholder instead of
        // feeding PLACEHOLDER_ADAPTER's empty scope into LiveProvider, which
        // would otherwise throw `ReferenceError: <Component> is not defined`
        // on every JSX render until the row arrives.
        if (rowsLoaded) return { kind: 'missing', requestedId: effectiveAdapterId };
        return { kind: 'pending', name: effectiveAdapterId };
    }, [effectiveAdapterId, adapters, customErrors, customPending, rowsLoaded]);

    const activeAdapter =
        activeAdapterStatus.kind === 'ready'
            ? activeAdapterStatus.adapter
            : PLACEHOLDER_ADAPTER;

    const setActiveAdapterId = useCallback((id: string) => {
        setSelectedAdapterId(id);
        try {
            localStorage.setItem(STORAGE_KEY, id);
        } catch { /* storage unavailable */ }
    }, []);

    const _setCustomState = useCallback(
        ({
            adapters: nextAdapters,
            errors,
            pending,
        }: {
            adapters: DesignSystemAdapter[];
            errors: CustomAdapterError[];
            pending: CustomAdapterPending[];
        }) => {
            setAdapters(nextAdapters);
            setCustomErrors(errors);
            setCustomPending(pending);
        },
        [],
    );

    const _setRowsLoaded = useCallback((loaded: boolean) => {
        setRowsLoaded(loaded);
    }, []);

    const setIframeFrames = useCallback((on: boolean) => {
        setIframeFramesState(on);
        try {
            localStorage.setItem(IFRAME_FLAG_KEY, on ? '1' : '0');
        } catch { /* storage unavailable */ }
    }, []);

    const setThemeMode = useCallback((mode: ThemeMode) => {
        setThemeModeState(mode);
        try {
            localStorage.setItem(THEME_MODE_KEY, mode);
        } catch { /* storage unavailable */ }
    }, []);

    // Effective theme mode. Dark is only meaningful when the active design
    // system actually declares more than one theme mode (the same gate the
    // Sidebar toggle uses). Otherwise force 'light' so a DS with no dark theme
    // never renders dark, including when a stale 'dark' lingers in
    // localStorage from a previously-active DS with no toggle to undo it.
    // `data-theme` (and thus the iframe `color-scheme`) follows this, so a
    // light-only DS always gets the white artboard. The raw stored preference
    // is left untouched, so it reapplies if a dark-capable DS becomes active.
    const supportsDark = (activeAdapter.themeModes?.length ?? 0) > 1;
    const effectiveThemeMode: ThemeMode = supportsDark ? themeMode : 'light';

    const value = useMemo(
        () => ({
            adapters,
            activeAdapter,
            activeAdapterStatus,
            selectedAdapterId,
            setActiveAdapterId,
            previewAdapterId,
            setPreviewAdapterId,
            isPreviewing,
            previewComponentsInView,
            effectiveAdapterId,
            iframeFrames,
            setIframeFrames,
            customErrors,
            customPending,
            _setCustomState,
            rowsLoaded,
            _setRowsLoaded,
            themeMode: effectiveThemeMode,
            setThemeMode,
        }),
        [
            adapters,
            activeAdapter,
            activeAdapterStatus,
            selectedAdapterId,
            setActiveAdapterId,
            previewAdapterId,
            isPreviewing,
            previewComponentsInView,
            effectiveAdapterId,
            iframeFrames,
            setIframeFrames,
            customErrors,
            customPending,
            _setCustomState,
            rowsLoaded,
            _setRowsLoaded,
            effectiveThemeMode,
            setThemeMode,
        ],
    );

    return (
        <DesignSystemContext.Provider value={value}>
            {children}
        </DesignSystemContext.Provider>
    );
};

export const useDesignSystem = (): DesignSystemContextType => {
    const ctx = useContext(DesignSystemContext);
    if (!ctx) throw new Error('useDesignSystem must be used within DesignSystemProvider');
    return ctx;
};

type CacheEntry = {
    updatedAt: number;
    adapter: DesignSystemAdapter;
};

/**
 * Subscribes to the active workspace's design systems, resolves each YAML
 * (async for npm sources), and pushes results into the shared context.
 * Mount inside any workspace-scoped component (e.g. AppShell).
 */
export const useSyncWorkspaceDesignSystems = (
    workspaceId: Id<'workspaces'> | undefined,
) => {
    const { _setCustomState, _setRowsLoaded } = useDesignSystem();
    const backend = useBackend();
    // Slim: this subscription re-fires on every unrelated change to any design
    // system in the workspace, and the cache below means most of those re-fires
    // resolve nothing. Bodies are fetched by id, for cache misses only, in the
    // async phase of the effect.
    const rows = useQuery(
        api.designSystems.listSlimForWorkspace,
        workspaceId ? { workspaceId } : 'skip',
    );
    const updateStatus = useMutation(api.designSystems.updateStatus);

    // Callback for resolver → Backend. Created once per backend-client identity;
    // each bundle-sourced design system invokes it exactly once at resolve
    // time to turn `bundle:<storageId>` into a signed download URL.
    const fetchBundleUrls = useMemo<BundleUrlFetcher>(
        () => async (designSystemId: string) =>
            backend.query(api.designSystems.getBundleUrls, {
                designSystemId: designSystemId as Id<'designSystems'>,
            }),
        [backend],
    );

    const cacheRef = useRef<Map<string, CacheEntry>>(new Map());
    const resolveTokenRef = useRef(0);

    useEffect(() => {
        if (!workspaceId) {
            _setCustomState({ adapters: [], errors: [], pending: [] });
            _setRowsLoaded(false);
            cacheRef.current = new Map();
            return;
        }
        if (!rows) return;
        _setRowsLoaded(true);

        const token = ++resolveTokenRef.current;
        const syncAdapters: DesignSystemAdapter[] = [];
        const errors: CustomAdapterError[] = [];
        const pending: CustomAdapterPending[] = [];
        const nextCache = new Map<string, CacheEntry>();

        const asyncJobs: Array<{
            id: string;
            name: string;
            updatedAt: number;
            promise: Promise<DesignSystemAdapter>;
        }> = [];
        // Rows whose adapter has to be (re-)resolved this pass. Only these
        // have a YAML body worth fetching.
        const misses: (typeof rows)[number][] = [];

        for (const row of rows) {
            if (isUnpublishedPreview(row)) continue;
            const cached = cacheRef.current.get(row._id);
            if (cached && cached.updatedAt === row.updatedAt) {
                // Patch framework + createdAt + prReviewRunId +
                // installedFromBuiltinKey on every push (not just resolve) so
                // cache hits from before those fields existed pick up the row's
                // values without a forced re-resolve.
                const needsFramework = !cached.adapter.framework;
                const needsCreatedAt = cached.adapter.createdAt === undefined;
                const needsPrReviewRunId =
                    cached.adapter.prReviewRunId !== row.prReviewRunId ||
                    cached.adapter.previewOfDesignSystemId !== row.previewOfDesignSystemId ||
                    // A rebuild changes the covered set without changing the
                    // bundle's identity to this cache, so compare it too or a
                    // cache hit keeps captioning comments with the old list.
                    (cached.adapter.previewCoveredComponents ?? []).join(',') !==
                        (row.previewCoveredComponents ?? []).join(',');
                const needsInstalledFromBuiltinKey =
                    cached.adapter.installedFromBuiltinKey !==
                    row.installedFromBuiltinKey;
                const patchedAdapter =
                    needsFramework ||
                    needsCreatedAt ||
                    needsPrReviewRunId ||
                    needsInstalledFromBuiltinKey
                        ? {
                              ...cached.adapter,
                              framework: cached.adapter.framework ?? row.framework ?? 'react',
                              createdAt: cached.adapter.createdAt ?? row._creationTime,
                              prReviewRunId: row.prReviewRunId,
                              previewOfDesignSystemId: row.previewOfDesignSystemId,
                              previewCoveredComponents: row.previewCoveredComponents,
                              installedFromBuiltinKey: row.installedFromBuiltinKey,
                          }
                        : cached.adapter;
                syncAdapters.push(patchedAdapter);
                nextCache.set(row._id, { ...cached, adapter: patchedAdapter });
                continue;
            }
            // A miss. Its YAML isn't on the row any more, so it can't be parsed
            // here; the bodies are fetched together below, then parsed.
            pending.push({ id: row._id, name: row.name });
            misses.push(row);
        }

        cacheRef.current = nextCache;
        _setCustomState({ adapters: syncAdapters, errors, pending });

        if (misses.length === 0) return;

        // Fetch the missed bodies, parse them, then kick off async resolutions
        // and update state as each settles.
        void (async () => {
            let yamlById: Map<string, string>;
            try {
                const bodies = await backend.query(api.designSystems.getBodiesByIds, {
                    ids: misses.map((m) => m._id),
                });
                yamlById = new Map(bodies.map((b) => [b._id as string, b.yaml]));
            } catch (err) {
                // Every miss stays unresolved. Report them rather than leaving
                // the list stuck on "pending" forever, where a design system
                // that silently never appears is indistinguishable from one
                // that doesn't exist.
                if (token !== resolveTokenRef.current) return;
                const message = err instanceof Error ? err.message : String(err);
                console.error('[DesignSystem] design system body fetch failed', err);
                _setCustomState({
                    adapters: syncAdapters,
                    errors: misses.map((m) => ({ id: m._id, name: m.name, message })),
                    pending: [],
                });
                return;
            }
            if (token !== resolveTokenRef.current) return; // stale; a newer sync started

            for (const row of misses) {
                const parsed = parseDesignSystemYaml(yamlById.get(row._id) ?? '');
                if (!parsed.ok) {
                    errors.push({
                        id: row._id,
                        name: row.name,
                        message: parsed.errors
                            .map((e) => (e.path ? `${e.path}: ${e.message}` : e.message))
                            .join('; '),
                    });
                    publishStatusIfFresh(updateStatus, row, {
                        ok: false,
                        phase: 'yaml',
                        errors: parsed.errors.map((e) => ({ path: e.path, message: e.message })),
                        checkedAt: Date.now(),
                        source: 'frontend',
                    });
                    continue;
                }
                asyncJobs.push({
                    id: row._id,
                    name: row.name,
                    updatedAt: row.updatedAt,
                    promise: resolveCustomAdapter(
                        parsed.data,
                        row._id,
                        row.name,
                        row.builtinKey,
                        fetchBundleUrls,
                        row.framework ?? 'react',
                    ),
                });
            }

            const results = await Promise.allSettled(asyncJobs.map((j) => j.promise));
            if (token !== resolveTokenRef.current) return; // stale; a newer sync started

            const finalAdapters = [...syncAdapters];
            const finalErrors = [...errors];
            const finalPending: CustomAdapterPending[] = [];

            results.forEach((result, idx) => {
                const job = asyncJobs[idx];
                const row = rows.find((r) => r._id === job.id);
                if (result.status === 'fulfilled') {
                    const baseAdapter = result.value;
                    const adapter: DesignSystemAdapter = {
                        ...baseAdapter,
                        framework: row?.framework ?? 'react',
                        createdAt: row?._creationTime,
                        prReviewRunId: row?.prReviewRunId,
                        previewOfDesignSystemId: row?.previewOfDesignSystemId,
                        previewCoveredComponents: row?.previewCoveredComponents,
                        installedFromBuiltinKey: row?.installedFromBuiltinKey,
                    };
                    finalAdapters.push(adapter);
                    nextCache.set(job.id, { updatedAt: job.updatedAt, adapter });
                    if (row) {
                        publishStatusIfFresh(updateStatus, row, {
                            ok: true,
                            phase: 'none',
                            errors: [],
                            checkedAt: Date.now(),
                            source: 'frontend',
                        });
                    }
                } else {
                    const err = result.reason;
                    // Surface resolution failures in the console. The only UI
                    // for these is the Design Systems route; project views
                    // don't show a banner, so silent failures would otherwise
                    // manifest as adapters falling back to unrelated ones.
                    console.error(`[DesignSystem] resolve failed for "${job.name}"`, err);
                    const message = err instanceof Error ? err.message : String(err);
                    finalErrors.push({
                        id: job.id,
                        name: job.name,
                        message,
                    });
                    if (row) {
                        const hint = formatResolveErrorHint(message);
                        publishStatusIfFresh(updateStatus, row, {
                            ok: false,
                            phase: 'resolver',
                            errors: [
                                {
                                    path: '',
                                    message,
                                    ...(hint
                                        ? {
                                              hintTitle: hint.title,
                                              hintSuggestion: hint.suggestion,
                                          }
                                        : {}),
                                },
                            ],
                            checkedAt: Date.now(),
                            source: 'frontend',
                        });
                    }
                }
            });

            cacheRef.current = nextCache;
            _setCustomState({
                adapters: finalAdapters,
                errors: finalErrors,
                pending: finalPending,
            });
        })();
    }, [workspaceId, rows, backend, fetchBundleUrls, _setCustomState, _setRowsLoaded]);
};
