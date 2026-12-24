import React, {
    createContext, useContext, useCallback, useEffect, useMemo, useRef, useState,
    useSyncExternalStore,
} from 'react';
import {
    onPortMessage,
    postOnPort,
    type CaptureSurfaceToCanvasMessage,
    type CaptureSurfaceToEditorMessage,
} from '../../bridge/surfaceBridge';
import { useDesignSystem } from '../../store/DesignSystemContext';
import type { DesignSystemAdapter, ThemeMode } from '../../types/designSystem';
import { CanvasSurfaceFrame } from '../frameHost/CanvasSurfaceFrame';
import type { ShotStore } from './shotStore';

/**
 * Offscreen component screenshot coordinator (issue #311: rendering + DOM
 * rasterization run inside `canvas.html?surface=capture` on `canvas.<host>`,
 * while Backend `ShotSink` lookup/upload stays here on `editor.<host>`).
 */

/* ------------------------------------------------------------------- types */

export type CaptureOutcome =
    | { status: 'ok'; url: string }
    | { status: 'failed'; reason: 'blank' | 'error' | 'timeout' | 'disabled' | 'cancelled'; message?: string };

export interface ShotSink {
    ready: boolean;
    store: ShotStore;
    lookup(snippetHash: string): string | undefined;
    save(snippetHash: string, blob: Blob, width: number, height: number): Promise<string>;
}

export interface PaletteCaptureApi {
    enabled: boolean;
    epoch: number;
    store: ShotStore | null;
    frameBackground: string | null;
    request(snippetHash: string, snippet: string): Promise<CaptureOutcome>;
    bump(snippetHash: string): void;
}

const DISABLED: PaletteCaptureApi = {
    enabled: false,
    epoch: 0,
    store: null,
    frameBackground: null,
    request: async () => ({ status: 'failed', reason: 'disabled' }),
    bump: () => {},
};

const Ctx = createContext<PaletteCaptureApi>(DISABLED);
export function usePaletteCapture(): PaletteCaptureApi { return useContext(Ctx); }

/* --------------------------------------------------------------- handshake */

const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

const RIG_STALL_TIMEOUT_MS = 12000;
const JOB_TIMEOUT_MS = 15000;

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
        p.then(
            (v) => { clearTimeout(t); resolve(v); },
            (e) => { clearTimeout(t); reject(e); },
        );
    });
}

/* -------------------------------------------------------------- controller */

interface Job {
    snippet: string;
    resolvers: Array<(o: CaptureOutcome) => void>;
}

type RemoteCaptureResponse = Extract<CaptureSurfaceToEditorMessage, { kind: 'capture:result' }>;

interface RigState {
    surfaceReady: boolean;
    runOnCanvas: ((snippet: string, slotW: number, slotH: number) => Promise<RemoteCaptureResponse>) | null;
    slotW: number;
    slotH: number;
    sink: ShotSink;
    onBackground: (bg: string) => void;
}

class CaptureController {
    private pending = new Map<string, Job>();
    private order: string[] = [];
    private running = false;
    private generation = 0;
    private jobToken = 0;
    state: RigState | null = null;

    reset(): void {
        this.generation++;
        for (const [, job] of this.pending) {
            for (const r of job.resolvers) r({ status: 'failed', reason: 'cancelled' });
        }
        this.pending.clear();
        this.order = [];
        this.running = false;
    }

    request(hash: string, snippet: string): Promise<CaptureOutcome> {
        const sink = this.state?.sink;
        const hit = sink?.lookup(hash);
        if (hit) return Promise.resolve({ status: 'ok', url: hit });
        return new Promise<CaptureOutcome>((resolve) => {
            const existing = this.pending.get(hash);
            if (existing) { existing.resolvers.push(resolve); this.bump(hash); return; }
            this.pending.set(hash, { snippet, resolvers: [resolve] });
            this.order.push(hash);
            void this.kick();
        });
    }

    bump(hash: string): void {
        const i = this.order.indexOf(hash);
        if (i === -1 || i === this.order.length - 1) return;
        this.order.splice(i, 1);
        this.order.push(hash);
    }

    async kick(): Promise<void> {
        if (this.running) return;
        const s = this.state;
        if (!s || !s.surfaceReady || !s.runOnCanvas || !s.sink.ready) return;
        const hash = this.order.pop();
        if (hash === undefined) return;
        const job = this.pending.get(hash);
        if (!job) { void this.kick(); return; }
        this.running = true;
        const gen = this.generation;
        const token = ++this.jobToken;
        let outcome: CaptureOutcome;
        try {
            outcome = await withTimeout(
                this.runJob(hash, job.snippet, s, gen, () => this.jobToken === token),
                JOB_TIMEOUT_MS,
                'capture',
            );
        } catch (e) {
            this.jobToken++;
            outcome = { status: 'failed', reason: 'error', message: String((e as Error)?.message ?? e) };
        } finally {
            this.running = false;
        }
        this.pending.delete(hash);
        if (gen === this.generation) {
            for (const r of job.resolvers) r(outcome);
        }
        await delay(0);
        void this.kick();
    }

    private async runJob(
        hash: string, snippet: string, s: RigState, gen: number, alive: () => boolean,
    ): Promise<CaptureOutcome> {
        const runOnCanvas = s.runOnCanvas;
        if (!runOnCanvas) return { status: 'failed', reason: 'cancelled' };

        const res = await runOnCanvas(snippet, s.slotW, s.slotH);
        if (res.frameBackground) s.onBackground(res.frameBackground);
        if (gen !== this.generation || !alive()) return { status: 'failed', reason: 'cancelled' };

        if (res.outcome.status === 'failed') {
            return res.outcome;
        }

        try {
            const url = await s.sink.save(hash, res.outcome.blob, res.outcome.width, res.outcome.height);
            return { status: 'ok', url };
        } catch (e) {
            return { status: 'failed', reason: 'error', message: `save: ${String((e as Error)?.message ?? e)}` };
        }
    }
}

/* ---------------------------------------------------------------- provider */

export const PaletteCaptureProvider: React.FC<{
    adapter: DesignSystemAdapter;
    framework: 'react' | 'vue';
    slotWidth: number;
    slotHeight: number;
    sink: ShotSink;
    children: React.ReactNode;
}> = ({ adapter, framework, slotWidth, slotHeight, sink, children }) => {
    const { themeMode } = useDesignSystem();
    const effectiveThemeMode: ThemeMode =
        (adapter.themeModes?.length ?? 0) > 1 ? themeMode : 'light';

    const [port, setPort] = useState<MessagePort | null>(null);
    const [surfaceReady, setSurfaceReady] = useState(false);
    const [frameBackground, setFrameBackground] = useState<string | null>(null);
    const [epoch, setEpoch] = useState(0);

    const nextRequestIdRef = useRef(0);
    const inFlightRef = useRef(
        new Map<
            number,
            {
                resolve: (msg: RemoteCaptureResponse) => void;
                reject: (err: Error) => void;
            }
        >(),
    );

    const controllerRef = useRef<CaptureController | null>(null);
    if (!controllerRef.current) controllerRef.current = new CaptureController();
    const controller = controllerRef.current;

    useEffect(() => {
        const inFlight = inFlightRef.current;
        if (!port) {
            setSurfaceReady(false);
            for (const [, pending] of inFlight) {
                pending.reject(new Error('capture surface disconnected'));
            }
            inFlight.clear();
            return;
        }
        return onPortMessage<CaptureSurfaceToEditorMessage>(port, (msg) => {
            if (msg.kind === 'capture:ready') {
                setSurfaceReady(true);
            } else if (msg.kind === 'capture:result') {
                const entry = inFlight.get(msg.requestId);
                if (entry) {
                    inFlight.delete(msg.requestId);
                    entry.resolve(msg);
                }
            }
        });
    }, [port]);

    useEffect(() => {
        if (!port) return;
        setSurfaceReady(false);
        postOnPort<CaptureSurfaceToCanvasMessage>(port, {
            kind: 'capture:init',
            adapter,
            framework,
            themeMode: effectiveThemeMode,
            slotWidth,
            slotHeight,
        });
    }, [port, adapter, framework, effectiveThemeMode, slotWidth, slotHeight]);

    const runOnCanvas = useMemo(() => {
        if (!port) return null;
        return (snippet: string, slotW: number, slotH: number): Promise<RemoteCaptureResponse> =>
            new Promise<RemoteCaptureResponse>((resolve, reject) => {
                const requestId = ++nextRequestIdRef.current;
                inFlightRef.current.set(requestId, { resolve, reject });
                postOnPort<CaptureSurfaceToCanvasMessage>(port, {
                    kind: 'capture:run',
                    requestId,
                    snippet,
                    slotW,
                    slotH,
                });
            });
    }, [port]);

    controller.state = {
        surfaceReady,
        runOnCanvas,
        slotW: slotWidth,
        slotH: slotHeight,
        sink,
        onBackground: (bg) => setFrameBackground((prev) => (prev === bg ? prev : bg)),
    };

    useEffect(() => {
        controller.reset();
        setFrameBackground(null);
        setEpoch((e) => e + 1);
    }, [controller, adapter.id, framework, effectiveThemeMode, slotWidth, slotHeight]);

    useEffect(() => {
        void controller.kick();
    }, [controller, surfaceReady, runOnCanvas, sink, sink.ready]);

    const ready = surfaceReady && sink.ready;
    const [stalled, setStalled] = useState(false);
    useEffect(() => {
        if (ready) { setStalled(false); return; }
        const t = setTimeout(() => {
            const missing = [
                !port && 'capture surface never connected',
                port && !surfaceReady && 'capture surface never booted',
                !sink.ready && 'shots query never answered',
            ].filter(Boolean).join(', ');
            console.warn(
                `[palette-capture] rig unusable after ${RIG_STALL_TIMEOUT_MS}ms (${missing}); ` +
                'falling back to live previews',
            );
            setStalled(true);
        }, RIG_STALL_TIMEOUT_MS);
        return () => clearTimeout(t);
    }, [ready, port, surfaceReady, sink.ready]);

    useEffect(() => () => { controller.reset(); }, [controller]);

    const api = useMemo<PaletteCaptureApi>(() => ({
        enabled: !stalled,
        epoch,
        store: sink.store,
        frameBackground,
        request: (hash, snippet) => controller.request(hash, snippet),
        bump: (hash) => controller.bump(hash),
    }), [controller, epoch, frameBackground, sink, stalled]);

    return (
        <Ctx.Provider value={api}>
            {children}
            <RigFrame
                key={`${adapter.id}:${framework}`}
                slotWidth={slotWidth}
                slotHeight={slotHeight}
                onPort={setPort}
            />
        </Ctx.Provider>
    );
};

const RigFrame: React.FC<{
    slotWidth: number;
    slotHeight: number;
    onPort: (port: MessagePort | null) => void;
}> = ({ slotWidth, slotHeight, onPort }) => (
    <div
        aria-hidden
        data-sc-palette-rig=""
        style={{
            position: 'fixed', left: -9999, top: 0,
            width: slotWidth, height: slotHeight,
            pointerEvents: 'none',
        }}
    >
        <CanvasSurfaceFrame
            surface="capture"
            ariaLabel="Component preview capture"
            onPort={onPort}
        />
    </div>
);

/** Subscribe to one component's screenshot. */
export function useShot(store: ShotStore | null, hash: string): string | undefined {
    return useSyncExternalStore(
        useCallback((cb) => (store ? store.subscribe(hash, cb) : () => {}), [store, hash]),
        useCallback(() => store?.get(hash), [store, hash]),
        useCallback(() => undefined, []),
    );
}
