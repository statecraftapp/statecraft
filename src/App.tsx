import { useCallback, useEffect, useMemo, useState } from 'react'
import type { Id } from '../backend/_generated/dataModel'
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
import './App.css'

// The canvas is rendered in a cross-origin sandboxed iframe (`<CanvasIframe />`)
// and communicates with editor chrome over MessageChannel ports.

function App() {
  const { projects, activeProjectId, activeSnapshotId, activeSnapshotBody, activeWorkspaceId, pendingOnboardingProjectId, dismissOnboarding, selectOnboardingDesignSystem, addComment, addStickyNote } = useProject();
  const { setActiveAdapterId, activeAdapter, activeAdapterStatus, effectiveAdapterId, themeMode, setPreviewAdapterId } = useDesignSystem();
  const [canvasBridgePorts, setCanvasBridgePorts] = useState<CanvasBridgePorts | null>(null);
  // Tracks CanvasIframe watchdog state so the overlay distinguishes "Reconnecting..." from "Connecting...".
  const [canvasConnStatus, setCanvasConnStatus] = useState<CanvasConnectionStatus>('connecting');
  const [showTransitions, setShowTransitions] = useState(true);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [viewerWidthOverride, setViewerWidthOverride] = useState<number | 'auto' | null>(null);
  // Cleared on project change and set when the canvas posts `canvas-ready`,
  // keeping a single loading overlay across hydration, DS load, and frame paint.
  const [canvasReady, setCanvasReady] = useState(false);
  // Streamed progress from the canvas: DS bundle bytes and painted frame count.
  const [bundleProgress, setBundleProgress] = useState<{ loaded: number; total: number | null } | null>(null);
  const [frameProgress, setFrameProgress] = useState<{ ready: number; total: number } | null>(null);
  // Reset boot state during render on project change so `showOverlay` stays
  // true on the first commit instead of flashing the iframe boot shell.
  const [trackedProjectId, setTrackedProjectId] = useState<string | null>(activeProjectId);
  if (trackedProjectId !== activeProjectId) {
    setTrackedProjectId(activeProjectId);
    setCanvasReady(false);
    setBundleProgress(null);
    setFrameProgress(null);
  }

  // Zoom state lives in the canvas (`useCanvasTransform`); synced over commandPort.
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

  // Pan/zoom the canvas to a specific state frame.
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

  // Pan/zoom the canvas to a specific element by durable pid inside a state frame.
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

  // Cmd+/ toggles shortcuts. Listened to both on window (editor chrome focus)
  // and via commandPort (canvas iframe focus).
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

  const activeProject = projects.find(b => b.id === activeProjectId);

  const handleCanvasBridgeReady = useCallback((ports: CanvasBridgePorts) => {
    setCanvasBridgePorts(ports);
    onPortMessage<CommandPortMessage>(ports.commandPort, (msg) => {
      if (msg.kind === 'zoom-changed') {
        setZoomPercent(Math.round(msg.scale * 100));
      } else if (msg.kind === 'canvas-ready') {
        setCanvasReady(true);
      } else if (msg.kind === 'frame-ready-progress') {
        setFrameProgress({ ready: msg.ready, total: msg.total });
      } else if (msg.kind === 'bundle-progress') {
        setBundleProgress({ loaded: msg.loaded, total: msg.total });
      }
    });
    // Mirror canvas runtime errors into the local store for `useStateRenderStatusReporter`
    // and sidebar error indicators.
    onPortMessage<ErrorPortMessage>(ports.errorPort, (msg) => {
      if (msg.kind === 'runtime-error') {
        setRuntimeError(msg.stateId, msg.message);
      } else if (msg.kind === 'runtime-error-cleared') {
        clearRuntimeError(msg.stateId);
      }
    });
  }, []);

  // Push the active design system spec (YAML + signed bundle URLs) to the canvas
  // as soon as the row ID is known, without waiting for the editor's local resolver.
  useParentDesignSystemBridge({
    ports: canvasBridgePorts,
    workspaceId: activeWorkspaceId,
    // Pass `effectiveAdapterId` (not `selectedAdapterId`) so preview mode updates the canvas.
    activeAdapterId: effectiveAdapterId,
  });

  // Sync theme mode to CanvasDesignSystemContext.
  useEffect(() => {
    if (!canvasBridgePorts) return;
    postOnPort<CommandPortMessage>(canvasBridgePorts.commandPort, {
      kind: 'set-theme-mode',
      mode: themeMode,
    });
  }, [canvasBridgePorts, themeMode]);

  // Push fetched snapshot body to the canvas (which cannot query Backend directly).
  useEffect(() => {
    if (!canvasBridgePorts) return;
    postOnPort<CommandPortMessage>(canvasBridgePorts.commandPort, {
      kind: 'set-snapshot-view-body',
      snapshotId: activeSnapshotId,
      body: activeSnapshotBody,
    });
  }, [canvasBridgePorts, activeSnapshotId, activeSnapshotBody]);

  useEffect(() => {
    if (activeProject?.designSystemId) {
      setActiveAdapterId(activeProject.designSystemId);
    }
  }, [activeProject?.designSystemId, setActiveAdapterId]);

  // Exit preview mode when viewing a snapshot; snapshots render against the live DS.
  useEffect(() => {
    if (activeSnapshotId) setPreviewAdapterId(null);
  }, [activeSnapshotId, setPreviewAdapterId]);

  // Report render errors to Backend for `<project>/_status.md`, skipping unsaved `p-pending-*` IDs.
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

  // Upload files dropped/pasted in the unauthenticated canvas iframe and reply with an `<img>` snippet.
  useImageUploadBridge({
    ports: canvasBridgePorts,
    projectId: reportingProjectId,
    framework: activeProject?.framework ?? 'react',
  });

  // Handle canvas comments editor-side so author identity and notifications are applied.
  useCommentBridge({ ports: canvasBridgePorts, addComment });

  // Handle canvas sticky notes editor-side so author identity is applied.
  useStickyNoteBridge({ ports: canvasBridgePorts, addStickyNote });

  // Validate committed state source for parse errors. Mounted above early returns for rules of hooks.
  useStateSourceValidation(activeProject ?? null);

  // No active project; render skeleton without mounting the canvas iframe.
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

  // One-shot onboarding window for newly created projects.
  const onboardingWindow =
    pendingOnboardingProjectId === activeProjectId && activeWorkspaceId ? (
      <OnboardingDesignSystemWindow
        workspaceId={activeWorkspaceId}
        onClose={dismissOnboarding}
        onSelect={selectOnboardingDesignSystem}
      />
    ) : null

  // Keep loading overlay up until hydration and initial frame paint complete
  // (or until the bridge connects when the project has no frames).
  const showOverlay = activeProject.states.length === 0
    ? !canvasBridgePorts
    : !canvasReady || !isProjectHydrated(activeProject);

  // Phased loading label; falls back to byte count when Content-Length is absent.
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
