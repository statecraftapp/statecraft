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
 * Suppresses redundant frontend `updateStatus` writes within 60s when the
 * ok/not-ok verdict is unchanged (avoids spamming on tab focus / workspace
 * switches) and avoids overwriting fresh CLI/daemon-written status.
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
    // Fire-and-forget cache write; viewer-role callers no-op server-side.
    void mutate({ designSystemId: row._id, status }).catch(() => {});
}

// Fallback adapter while workspace YAML design systems are loading.
const PLACEHOLDER_ADAPTER: DesignSystemAdapter = {
    id: '__loading__',
    name: 'Loading…',
    scope: {},
    components: [],
    reactIframeLoad: { scopeNames: [] },
};

// Re-exported from `./designSystemContextTypes` so the canvas bundle can share
// these types without importing this editor-only provider.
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
     * Equals the resolved adapter when `activeAdapterStatus.kind === 'ready'`,
     * otherwise a placeholder with empty scope. Render surfaces that evaluate
     * JSX must check `activeAdapterStatus` instead.
     */
    activeAdapter: DesignSystemAdapter;
    activeAdapterStatus: AdapterStatus;
    /** User/project intent. Persists regardless of resolution outcome. */
    selectedAdapterId: string | null;
    setActiveAdapterId: (id: string) => void;
    /**
     * Session-only preview override layered above `selectedAdapterId`. Never written to
     * localStorage or `project.designSystemId`, and auto-cleared on `selectedAdapterId`
     * change (project switch) so a session cannot stay silently stuck on Preview.
     */
    previewAdapterId: string | null;
    setPreviewAdapterId: (id: string | null) => void;
    /**
     * Effective adapter ID (`previewAdapterId ?? selectedAdapterId`). Used by
     * surfaces that take a raw ID (e.g. `useParentDesignSystemBridge`).
     */
    effectiveAdapterId: string | null;
    /** True while viewing a preview (read-only; editing, snapshots, handoff, and Share/Play are disabled). */
    isPreviewing: boolean;
    /**
     * Component edits covered by the active preview, or null when not previewing.
     * Derived once here so comments stamped while previewing match what is on screen.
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
    /** True once the Backend rows query has returned at least once; distinguishes `missing` from `none`. */
    rowsLoaded: boolean;
    _setRowsLoaded: (loaded: boolean) => void;
    /**
     * Current theme mode (light/dark). The resolver pre-evaluates provider
     * props per mode via `$mode` markers, so changing this swaps the active
     * provider tree without reloading the library.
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
    // Default to light (ignoring OS dark mode) so previews render consistently
    // across machines until explicitly toggled.
    return 'light';
};

export const DesignSystemProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const [adapters, setAdapters] = useState<DesignSystemAdapter[]>([]);
    const [customErrors, setCustomErrors] = useState<CustomAdapterError[]>([]);
    const [customPending, setCustomPending] = useState<CustomAdapterPending[]>([]);
    const [selectedAdapterId, setSelectedAdapterId] = useState<string | null>(readInitialSelectedId);
    // Session-only; never persisted to localStorage.
    const [previewAdapterId, setPreviewAdapterId] = useState<string | null>(null);
    const [rowsLoaded, setRowsLoaded] = useState<boolean>(false);
    const [iframeFrames, setIframeFramesState] = useState<boolean>(readInitialIframeFlag);
    const [themeMode, setThemeModeState] = useState<ThemeMode>(readInitialThemeMode);

    // Resolved ID used by all render surfaces (canvas bridge, inspector,
    // palette, Play route) so preview mode works without per-surface branching.
    const effectiveAdapterId = previewAdapterId ?? selectedAdapterId;
    const isPreviewing = previewAdapterId !== null;

    const previewComponentsInView = useMemo(() => {
        if (!previewAdapterId) return null;
        const row = adapters.find((a) => a.id === previewAdapterId);
        return row?.previewCoveredComponents ?? null;
    }, [adapters, previewAdapterId]);

    // Clear preview override on project/selection change.
    useEffect(() => {
        setPreviewAdapterId(null);
    }, [selectedAdapterId]);

    const activeAdapterStatus = useMemo<AdapterStatus>(() => {
        // Before any selection is made, fall back to the first ready adapter.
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
        // If rows have loaded, the referenced design system was deleted. While still
        // loading, report `pending` instead of `none` so FrameBody shows a loading
        // state rather than rendering JSX against PLACEHOLDER_ADAPTER's empty scope.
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

    // Force 'light' when the active design system doesn't declare multiple theme
    // modes (e.g. if 'dark' is stored in localStorage from a prior DS). The stored
    // preference is preserved for dark-capable systems.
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
    // Slim query without YAML bodies; bodies are fetched below only for cache misses.
    const rows = useQuery(
        api.designSystems.listSlimForWorkspace,
        workspaceId ? { workspaceId } : 'skip',
    );
    const updateStatus = useMutation(api.designSystems.updateStatus);

    // Resolves `bundle:<storageId>` references to signed download URLs.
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
        const misses: (typeof rows)[number][] = [];

        for (const row of rows) {
            if (isUnpublishedPreview(row)) continue;
            const cached = cacheRef.current.get(row._id);
            if (cached && cached.updatedAt === row.updatedAt) {
                // Patch metadata fields on cache hits so row-level updates propagate
                // without forcing a full re-resolve.
                const needsFramework = !cached.adapter.framework;
                const needsCreatedAt = cached.adapter.createdAt === undefined;
                const needsPrReviewRunId =
                    cached.adapter.prReviewRunId !== row.prReviewRunId ||
                    cached.adapter.previewOfDesignSystemId !== row.previewOfDesignSystemId ||
                    // Compare covered components so preview rebuilds update comment captions.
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
            pending.push({ id: row._id, name: row.name });
            misses.push(row);
        }

        cacheRef.current = nextCache;
        _setCustomState({ adapters: syncAdapters, errors, pending });

        if (misses.length === 0) return;

        void (async () => {
            let yamlById: Map<string, string>;
            try {
                const bodies = await backend.query(api.designSystems.getBodiesByIds, {
                    ids: misses.map((m) => m._id),
                });
                yamlById = new Map(bodies.map((b) => [b._id as string, b.yaml]));
            } catch (err) {
                // Report fetch failures as errors instead of leaving rows stuck in pending.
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
                    // Log resolution failures; project views don't render an error banner.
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
