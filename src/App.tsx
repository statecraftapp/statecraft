import { useCallback, useEffect, useMemo, useState } from 'react'
import type { Id } from '../convex/_generated/dataModel'
import { DetailsCard } from './components/chrome/DetailsCard'
import { StatusToolbar } from './components/chrome/StatusToolbar'
import { CanvasIframe, type CanvasConnectionStatus } from './components/CanvasIframe'
import type { CanvasBridgePorts } from './bridge/parentBridge'
import { onPortMessage, postOnPort, type CommandPortMessage, type ErrorPortMessage } from './bridge/protocol'
import { useParentDesignSystemBridge } from './bridge/parentDesignSystemBridge'
import { useImageUploadBridge } from './bridge/useImageUploadBridge'
import { useCommentBridge } from './bridge/useCommentBridge'
import { useStickyNoteBridge } from './bridge/useStickyNoteBridge'
import { SelectionInspector } from './components/inspector/SelectionInspector'
import { InspectorHint } from './components/inspector/InspectorHint'
import { DockProvider } from './components/dock/DockContext'
import { PanelDock } from './components/dock/PanelDock'
import { DockWindows } from './components/dock/DockWindows'
import { CanvasLoadingOverlay } from './components/CanvasLoadingOverlay'
import { ShortcutsOverlay } from './components/ShortcutsOverlay'
import { OnboardingDesignSystemWindow } from './components/onboarding/OnboardingDesignSystemWindow'
import { isProjectHydrated } from './services/projectPersistence'
import { useStateRenderStatusReporter } from './services/stateRenderStatusReporter'
import { useStateSourceValidation } from './services/useStateSourceValidation'
import { useProject } from './store/ProjectContext'
import { useDesignSystem } from './store/DesignSystemContext'
import { adapterScopeNames } from './adapters/resolver'
import { setRuntimeError, clearRuntimeError } from './utils/runtimeErrorStore'
import { Stack, Text } from './ui'
import './App.css'

// The canvas region is rendered by `<CanvasIframe />` in `mode="full"`:
// a cross-origin sandboxed iframe on the canvas origin. Editor
// chrome (Sidebar / Toolbar / RightPanel) and the canvas iframe
// communicate over MessageChannel ports established at boot. See
// plans/ok-can-you-compressed-firefly.md for the bridge protocol.

function App() {
  const { projects, activeProjectId, activeSnapshotId, activeSnapshotBody, activeWorkspaceId, pendingOnboardingProjectId, dismissOnboarding, selectOnboardingDesignSystem, addComment, addStickyNote } = useProject();
  const { setActiveAdapterId, activeAdapter, activeAdapterStatus, effectiveAdapterId, themeMode, setPreviewAdapterId } = useDesignSystem();
  const [canvasBridgePorts, setCanvasBridgePorts] = useState<CanvasBridgePorts | null>(null);
  // Canvas connection status from CanvasIframe's watchdog. Only used to make
  // the overlay label honest: a "reconnecting" auto-reload loop reads
  // "Reconnecting to canvas…" instead of a frozen-looking "Connecting canvas…".
  const [canvasConnStatus, setCanvasConnStatus] = useState<CanvasConnectionStatus>('connecting');
  const [showTransitions, setShowTransitions] = useState(true);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [viewerWidthOverride, setViewerWidthOverride] = useState<number | 'auto' | null>(null);
  // Drops when the canvas iframe posts `canvas-ready` (all state-frame
  // iframes inside it have painted). Reset to false on project change
  // so the overlay re-covers the iframe while it boots into the new
  // project. The single overlay spans the whole boot (project hydrate
  // → Y.Doc sync → DS bundle load → frame paint), mirroring the
  // pre-isolation single-fade behaviour, instead of flashing through
  // the iframe's intermediate boot shells.
  const [canvasReady, setCanvasReady] = useState(false);
  // Streamed progress signals from the canvas. The DS-bundle download
  // surfaces as `bundle-progress` (bytes loaded vs Content-Length, if
  // present); per-frame paint count surfaces as `frame-ready-progress`
  // (n/m). Both reset on project switch so a fresh boot starts clean.
  const [bundleProgress, setBundleProgress] = useState<{ loaded: number; total: number | null } | null>(null);
  const [frameProgress, setFrameProgress] = useState<{ ready: number; total: number } | null>(null);
  // Reset boot-progress state during render rather than in a useEffect when
  // the active project changes. A post-commit useEffect leaves `canvasReady`
  // stale for the first render of a new project. Combined with the
  // similarly-stale `activeProjection` making `isProjectHydrated` evaluate
  // truthy against the previous project's states, `showOverlay` flips
  // false for one frame and the iframe's boot shell flashes through
  // before the next render covers it again. React's "adjust state during
  // render on prop change" pattern resolves it in a single commit.
  const [trackedProjectId, setTrackedProjectId] = useState<string | null>(activeProjectId);
  if (trackedProjectId !== activeProjectId) {
    setTrackedProjectId(activeProjectId);
    setCanvasReady(false);
    setBundleProgress(null);
    setFrameProgress(null);
  }

  // Toolbar zoom widget bridges over the command port. Percentage
  // updates flow inbound via `zoom-changed`; +/-/reset buttons emit
  // outbound `zoom-in`/`zoom-out`/`reset-zoom`. The canvas's
  // useCanvasTransform owns the actual scale state.
  const [zoomPercent, setZoomPercent] = useState<number | undefined>(undefined);
  const postZoomCommand = useCallback(
    (kind: 'zoom-in' | 'zoom-out' | 'reset-zoom') => {
      if (!canvasBridgePorts) return;
      postOnPort<CommandPortMessage>(canvasBridgePorts.commandPort, { kind });
    },
    [canvasBridgePorts],
  );
  const zoomInFn = useMemo(() => () => postZoomCommand('zoom-in'), [postZoomCommand]);
  const zoomOutFn = useMemo(() => () => postZoomCommand('zoom-out'), [postZoomCommand]);
  const resetZoomFn = useMemo(() => () => postZoomCommand('reset-zoom'), [postZoomCommand]);

  // Center-on-frame: Sidebar / RightPanel comment clicks ask the canvas
  // to pan + zoom to a specific state frame. Stable callback over the
  // command port so the canvas receives scroll-to-state messages.
  const centerOnFrameFn = useCallback(
    (frameId: string, targetScale?: number) => {
      const ports = canvasBridgePorts;
      if (!ports) return;
      postOnPort<CommandPortMessage>(ports.commandPort, {
        kind: 'scroll-to-state',
        stateId: frameId,
        targetScale,
      });
    },
    [canvasBridgePorts],
  );

  // Center-on-element: the transition inspector's "jump to source element"
  // chip. The editor can't reach the element — it lives inside the canvas
  // iframe and then inside the per-state frame iframe — so it hands the canvas
  // the durable pid and lets it resolve, pan and enter the frame (issue #242).
  const centerOnElementFn = useCallback(
    (stateId: string, pid: string, targetScale?: number) => {
      const ports = canvasBridgePorts;
      if (!ports) return;
      postOnPort<CommandPortMessage>(ports.commandPort, {
        kind: 'scroll-to-element',
        stateId,
        pid,
        targetScale,
      });
    },
    [canvasBridgePorts],
  );

  // Cmd+/ opens the shortcut cheat sheet. Two listeners, because focus is
  // usually inside the cross-origin canvas iframe and its keydowns never reach
  // this window: the canvas forwards a `show-shortcuts` command (as it already
  // does for Cmd+Z), and we listen here for when focus is on editor chrome.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === '/' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setShowShortcuts(v => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    const ports = canvasBridgePorts;
    if (!ports) return;
    return onPortMessage<CommandPortMessage>(ports.commandPort, (msg) => {
      if (msg.kind === 'show-shortcuts') setShowShortcuts(v => !v);
    });
  }, [canvasBridgePorts]);

  // Active project reference
  const activeProject = projects.find(b => b.id === activeProjectId);

  const handleCanvasBridgeReady = useCallback((ports: CanvasBridgePorts) => {
    setCanvasBridgePorts(ports);
    onPortMessage<CommandPortMessage>(ports.commandPort, (msg) => {
      if (msg.kind === 'zoom-changed') {
        // Toolbar zoom percentage display tracks the canvas's scale.
        setZoomPercent(Math.round(msg.scale * 100));
      } else if (msg.kind === 'canvas-ready') {
        // Canvas has finished painting frames — drop the loading overlay.
        setCanvasReady(true);
      } else if (msg.kind === 'frame-ready-progress') {
        setFrameProgress({ ready: msg.ready, total: msg.total });
      } else if (msg.kind === 'bundle-progress') {
        setBundleProgress({ loaded: msg.loaded, total: msg.total });
      }
    });
    // Mirror canvas-side runtime errors into the editor's local store so
    // `useStateRenderStatusReporter` picks them up and writes to Convex.
    // Sidebar's per-state error indicators also read from this store, so
    // a canvas-thrown JSX error surfaces both in the sidebar dot and in
    // <project>/_status.md via the daemon.
    onPortMessage<ErrorPortMessage>(ports.errorPort, (msg) => {
      if (msg.kind === 'runtime-error') {
        setRuntimeError(msg.stateId, msg.message);
      } else if (msg.kind === 'runtime-error-cleared') {
        clearRuntimeError(msg.stateId);
      }
    });
  }, []);

  // Push the active design system spec (YAML + signed bundle URLs) to
  // the canvas iframe whenever it changes. The canvas cannot reach
  // Convex, so this hook supplies its adapter data.
  // Push the project's chosen DS to the canvas as soon as we know which
  // row to send, without waiting for the editor's local
  // `resolveCustomAdapter` to settle. The canvas runs its own resolver in
  // parallel; gating the bridge on `activeAdapter` (which stays
  // PLACEHOLDER until the editor side finishes loading) means heavy npm
  // bundles or slow installs leave the canvas without a DS and the iframes
  // never mount → "Preparing canvas…" sticks forever.
  useParentDesignSystemBridge({
    ports: canvasBridgePorts,
    workspaceId: activeWorkspaceId,
    // Use the effective id rather than the raw selection (issue #164). The
    // canvas is the one surface handed an adapter id rather than a resolved
    // adapter, so passing `selectedAdapterId` here renders the canvas against
    // Live while the inspector and panels show Preview. The toggle then
    // appears to do nothing, because the only visible surface never changes.
    activeAdapterId: effectiveAdapterId,
  });

  // Push theme mode to the canvas. Editor owns the toggle (lives in
  // DesignSystemContext, mirrored to localStorage); canvas's
  // CanvasDesignSystemContext receives this command and re-themes its
  // adapter materialisation.
  useEffect(() => {
    if (!canvasBridgePorts) return;
    postOnPort<CommandPortMessage>(canvasBridgePorts.commandPort, {
      kind: 'set-theme-mode',
      mode: themeMode,
    });
  }, [canvasBridgePorts, themeMode]);

  // Push the viewed snapshot's body to the canvas. Snapshot bodies are
  // externalized to Convex (which the canvas can't read); the editor fetches
  // the body and hands it over so the canvas can render the frozen version.
  useEffect(() => {
    if (!canvasBridgePorts) return;
    postOnPort<CommandPortMessage>(canvasBridgePorts.commandPort, {
      kind: 'set-snapshot-view-body',
      snapshotId: activeSnapshotId,
      body: activeSnapshotBody,
    });
  }, [canvasBridgePorts, activeSnapshotId, activeSnapshotBody]);

  // Auto-switch design system when opening a project
  useEffect(() => {
    if (activeProject?.designSystemId) {
      setActiveAdapterId(activeProject.designSystemId);
    }
  }, [activeProject?.designSystemId, setActiveAdapterId]);

  // Snapshots always render against Live (issue #164, decision 6 / risk 9).
  // The snapshot bridge carries only the body, no design system, so a historical
  // snapshot viewed while previewing would silently render against the pending
  // bundle and record nothing useful. A snapshot records how something looked
  // at the time, so opening one leaves Preview.
  useEffect(() => {
    if (activeSnapshotId) setPreviewAdapterId(null);
  }, [activeSnapshotId, setPreviewAdapterId]);

  // Push canvas-side render errors to Convex so the daemon can surface
  // them in `<project>/_status.md`. Deferred to a real (non-pending)
  // project id; pending ids haven't been persisted to Convex yet so any
  // mutation against them would 404. Stable string ids only.
  const reportingProjectId = useMemo<Id<'projects'> | null>(
    () =>
      activeProjectId && !activeProjectId.startsWith('p-pending-')
        ? (activeProjectId as Id<'projects'>)
        : null,
    [activeProjectId],
  );
  const reportingStateIds = useMemo(
    () => (activeProject?.states ?? []).map((s) => s.id),
    [activeProject?.states],
  );
  const reportingScope = useMemo(
    () => Object.fromEntries(adapterScopeNames(activeAdapter).map((k) => [k, true])),
    [activeAdapter],
  );
  useStateRenderStatusReporter(reportingProjectId, reportingStateIds, reportingScope);

  // Canvas image drop / paste (issue #198): the cross-origin canvas ships a
  // dropped/pasted File up the command port; this hook uploads it to Convex
  // `_storage` and replies with a framework-aware <img> snippet. Reuses the
  // non-pending project guard (a pending id isn't persisted yet so the upload
  // mutations would 404).
  useImageUploadBridge({
    ports: canvasBridgePorts,
    projectId: reportingProjectId,
    framework: activeProject?.framework ?? 'react',
  });

  // Comments written on the canvas. Same boundary as the image drop above: a
  // comment needs an author (and fires a notification), and the cross-origin
  // canvas has no Convex auth, so it ships the text up and the editor's own
  // addComment does the write. Without this, every canvas comment was
  // 'Anonymous' and silent.
  useCommentBridge({ ports: canvasBridgePorts, addComment });

  // Sticky notes placed on the canvas. Same boundary again: a note is signed by
  // its author, so the editor does the write. Without this, every note was
  // unattributed and its signature could never be turned on.
  useStickyNoteBridge({ ports: canvasBridgePorts, addStickyNote });

  // Keep each state's / canvas-element's parse error a pure function of its
  // committed source: set and cleared automatically on source change,
  // regardless of which panels are open or whether the canvas frame is
  // mounted. Owns the `parse`-kind lifecycle the render-time AST helpers used
  // to (unreliably) drive. Mounted above the early returns below so the hook
  // always runs (rules of hooks).
  useStateSourceValidation(activeProject ?? null);

  // No active project at all (workspace-only view / between projects).
  // Show the chrome-less skeleton; there is no point mounting the iframe yet.
  if (!activeProjectId || !activeProject) {
    return (
      <div className="app-container">
        <div className="sidebar" aria-hidden />
        <main className="main-content">
          <div className="toolbar" aria-hidden />
          <div className="canvas-area" style={{ position: 'relative' }}>
            <CanvasLoadingOverlay />
          </div>
        </main>
      </div>
    );
  }

  // New-project onboarding window — shows only for the just-created project
  // (one-shot signal from ProjectContext). Fixed overlay, so placement in the
  // tree doesn't matter; rendered in both branches below for safety.
  const onboardingWindow =
    pendingOnboardingProjectId === activeProjectId && activeWorkspaceId ? (
      <OnboardingDesignSystemWindow
        workspaceId={activeWorkspaceId}
        onClose={dismissOnboarding}
        onSelect={selectOnboardingDesignSystem}
      />
    ) : null

  // Fallback if a project exists but has no states. The Sidebar still
  // renders so the user can add one.
  if (activeProject.states.length === 0) {
    return (
      <DockProvider>
        <div className="app-container app-canvas-first">
          <DetailsCard />
          <Stack grow align="center" justify="center" padding={8}>
            <Text tone="secondary">Please add a State to begin.</Text>
          </Stack>
          {onboardingWindow}
        </div>
      </DockProvider>
    )
  }

  // Has active project (may or may not be fully hydrated). Mount the
  // iframe immediately so it boots in parallel with the editor's Y.Doc
  // fetch; the CanvasLoadingOverlay sits on top until the iframe posts
  // `canvas-ready`. We also gate on `isProjectHydrated` because until
  // the Y.Doc body lands the canvas wouldn't have anything to paint
  // even if it tried. Keeping the overlay up through that window
  // avoids visible activity in the iframe's boot shells.
  const showOverlay = !canvasReady || !isProjectHydrated(activeProject);

  // Phased overlay label: each branch maps to a real boot signal so the
  // user sees which step they're waiting on instead of a static spinner.
  // Bundle progress is only meaningful while the DS is `pending`; once it
  // flips to `ready` we know the import resolved and we're waiting on
  // frame paint. `total` may be null when the server didn't send a
  // Content-Length header (chunk-encoded), so fall back to a byte counter.
  const bundlePercent = bundleProgress?.total
    ? Math.min(100, Math.round((100 * bundleProgress.loaded) / bundleProgress.total))
    : null;
  const bundleKb = bundleProgress ? Math.round(bundleProgress.loaded / 1024) : 0;
  const overlayLabel =
    !canvasBridgePorts
      ? canvasConnStatus === 'reconnecting'
        ? 'Reconnecting to canvas…'
        : 'Connecting canvas…'
      : !isProjectHydrated(activeProject)
        ? 'Loading project…'
        : activeAdapterStatus.kind === 'pending'
          ? bundlePercent !== null
            ? `Loading design system… ${bundlePercent}%`
            : bundleProgress
              ? `Loading design system… ${bundleKb} KB`
              : `Loading ${activeAdapterStatus.name}…`
          : frameProgress && frameProgress.ready < frameProgress.total
            ? `Rendering states ${frameProgress.ready}/${frameProgress.total}…`
            : 'Preparing canvas…';

  return (
    <DockProvider>
      <div className="app-container app-canvas-first">
        <main className="main-content">
          <div className="canvas-area" style={{ position: 'relative' }}>
            <CanvasIframe projectId={activeProjectId} onReady={handleCanvasBridgeReady} onStatusChange={setCanvasConnStatus} mode="full" />
            <SelectionInspector centerOnElement={centerOnElementFn ?? undefined} />
            <InspectorHint />
            {showOverlay && <CanvasLoadingOverlay label={overlayLabel} />}
          </div>
        </main>
        <DetailsCard centerOnFrame={centerOnFrameFn ?? undefined} viewerWidthOverride={viewerWidthOverride} onViewerWidthChange={setViewerWidthOverride} />
        <StatusToolbar zoomPercent={zoomPercent} onResetZoom={resetZoomFn ?? undefined} onZoomIn={zoomInFn ?? undefined} onZoomOut={zoomOutFn ?? undefined} onShowShortcuts={() => setShowShortcuts(true)} />
        {showShortcuts && <ShortcutsOverlay onClose={() => setShowShortcuts(false)} />}
        <PanelDock centerOnFrame={centerOnFrameFn ?? undefined} />
        <DockWindows centerOnFrame={centerOnFrameFn ?? undefined} showTransitions={showTransitions} onToggleTransitions={() => setShowTransitions(v => !v)} />
        {onboardingWindow}
      </div>
    </DockProvider>
  )
}

export default App
