import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from '@tanstack/react-router';
import {
  onPortMessage,
  postOnPort,
  type PlaySurfaceToCanvasMessage,
  type PlaySurfaceToEditorMessage,
} from '../bridge/surfaceBridge';
import { useProject } from '../store/ProjectContext';
import { useDesignSystem } from '../store/DesignSystemContext';
import { AdapterStatusCard } from '../components/AdapterStatusCard';
import { CanvasLoadingOverlay } from '../components/CanvasLoadingOverlay';
import { CanvasSurfaceFrame } from '../components/frameHost/CanvasSurfaceFrame';
import type { FrameStage } from '../components/frameHost/useFrameMountStatus';
import { RuntimeErrorCard } from '../components/RuntimeErrorCard';
import { wrapMultiRootJsx } from '../utils/astUtils';
import { Stack, Text } from '../ui';

interface PlayFrameStatus {
  frameReady: boolean;
  stage: FrameStage;
  fontsReady: boolean;
  error: string | null;
}

const INITIAL_STATUS: PlayFrameStatus = {
  frameReady: false,
  stage: 'booting',
  fontsReady: false,
  error: null,
};

export function PlayRoute() {
  const { workspaceId, projectId, stateId } = useParams({
    from: '/w/$workspaceId/p/$projectId/play/$stateId',
  });
  const navigate = useNavigate();
  const { projects } = useProject();
  const { activeAdapter, activeAdapterStatus, themeMode } = useDesignSystem();

  const project = projects.find((p) => p.id === projectId);
  const state = project?.states.find((s) => s.id === stateId);
  const framework = project?.framework ?? 'react';
  const playCode = useMemo(
    () => (framework === 'vue' ? (state?.code ?? '') : wrapMultiRootJsx(state?.code ?? '')),
    [state?.code, framework],
  );

  const [port, setPort] = useState<MessagePort | null>(null);
  const [status, setStatus] = useState<PlayFrameStatus>(INITIAL_STATUS);

  const navContextRef = useRef({ workspaceId, projectId, navigate });
  navContextRef.current = { workspaceId, projectId, navigate };

  useEffect(() => {
    if (!port) {
      setStatus(INITIAL_STATUS);
      return;
    }
    return onPortMessage<PlaySurfaceToEditorMessage>(port, (msg) => {
      if (msg.kind === 'play:status') {
        setStatus({
          frameReady: msg.frameReady,
          stage: msg.stage,
          fontsReady: msg.fontsReady,
          error: msg.error,
        });
      } else if (msg.kind === 'play:navigate') {
        const { workspaceId: wsId, projectId: projId, navigate: nav } = navContextRef.current;
        nav({
          to: '/w/$workspaceId/p/$projectId/play/$stateId',
          params: { workspaceId: wsId, projectId: projId, stateId: msg.toStateId },
        });
      }
    });
  }, [port]);

  const adapterReady =
    activeAdapterStatus.kind === 'ready' || activeAdapterStatus.kind === 'none';
  const adapterBroken =
    activeAdapterStatus.kind === 'error' || activeAdapterStatus.kind === 'missing';
  const hasContext = projects.length > 0 && !!project && !!state;
  const notFound = projects.length > 0 && (!project || !state);

  useEffect(() => {
    if (!port || !adapterReady) return;
    postOnPort<PlaySurfaceToCanvasMessage>(port, {
      kind: 'play:set-adapter',
      adapter: activeAdapter,
    });
  }, [port, adapterReady, activeAdapter]);

  useEffect(() => {
    if (!port || !hasContext || !adapterReady || !project || !state) return;
    postOnPort<PlaySurfaceToCanvasMessage>(port, {
      kind: 'play:render',
      stateId: state.id,
      codeToRender: playCode,
      framework,
      themeMode,
      transitions: project.transitions,
    });
  }, [port, hasContext, adapterReady, project, state, playCode, framework, themeMode]);

  const { frameReady, stage: frameStage, fontsReady, error: frameError } = status;
  const allReady =
    hasContext &&
    adapterReady &&
    frameReady &&
    fontsReady &&
    frameStage === 'mounted';

  // The overlay covers the viewport on first mount and lifts when the frame
  // has actually painted. Two timers back that up: a 3s grace that releases
  // it once there is a terminal message to show, and a 15s bound for a frame
  // that never reports a mount. Mirrors `src/play/PublicPlayRoute.tsx`.
  const [grace, setGrace] = useState(false);
  const [bound, setBound] = useState(false);
  useEffect(() => {
    const g = setTimeout(() => setGrace(true), 3000);
    const b = setTimeout(() => setBound(true), 15000);
    return () => {
      clearTimeout(g);
      clearTimeout(b);
    };
  }, []);
  const terminal = adapterBroken || notFound;
  const overlayHidden =
    allReady || frameError != null || (terminal && grace) || bound;

  const overlayLabel = !hasContext
    ? 'Loading project…'
    : activeAdapterStatus.kind === 'pending'
      ? 'Loading design system…'
      : frameStage === 'booting' || frameStage === 'importing'
        ? 'Loading design system…'
        : frameStage === 'rendering'
          ? 'Rendering…'
          : 'Preparing preview…';

  const containerStyle: React.CSSProperties = {
    position: 'fixed',
    inset: 0,
    overflow: 'hidden',
    background: project?.frameBackground?.trim() || 'var(--ink-0)',
  };

  return (
    <div style={containerStyle}>
      {adapterBroken ? (
        <Stack height="100%" align="center" justify="center" padding={8}>
          <Stack maxWidth={640} width="100%">
            <AdapterStatusCard status={activeAdapterStatus} />
          </Stack>
        </Stack>
      ) : notFound ? (
        <Stack height="100%" align="center" justify="center">
          <Text tone="secondary">{!project ? 'Project not found.' : 'State not found.'}</Text>
        </Stack>
      ) : (
        hasContext &&
        adapterReady &&
        state && (
          <CanvasSurfaceFrame
            surface="play"
            ariaLabel="Prototype preview"
            onPort={setPort}
          />
        )
      )}
      {frameError ? (
        <div
          style={{
            position: 'absolute',
            top: '1rem',
            left: '1rem',
            right: '1rem',
            maxWidth: 720,
            margin: '0 auto',
            pointerEvents: 'auto',
            // Above the loading overlay's 500 — see PublicPlayRoute.
            zIndex: 600,
          }}
        >
          <RuntimeErrorCard message={frameError} />
        </div>
      ) : null}
      <CanvasLoadingOverlay hidden={overlayHidden} label={overlayLabel} />
    </div>
  );
}
