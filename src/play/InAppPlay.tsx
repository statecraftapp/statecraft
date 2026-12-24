import { useEffect, useMemo, useRef, useState } from 'react';
import { AdapterStatusCard } from '../components/AdapterStatusCard';
import { CanvasSurfaceFrame } from '../components/frameHost/CanvasSurfaceFrame';
import { RuntimeErrorCard } from '../components/RuntimeErrorCard';
import { useDesignSystem } from '../store/DesignSystemContext';
import type { Project } from '../types';
import type { DesignSystemAdapter } from '../types/designSystem';
import { wrapMultiRootJsx } from '../utils/astUtils';
import {
  INITIAL_PLAY_STATUS,
  listenToPlaySurface,
  sendPlayAdapter,
  sendPlayRender,
  type PlayFrameStatus,
} from './playSurfaceHost';
import { Modal, Stack, Text } from '../ui';

/**
 * Play inside the editor window, for Local mode.
 *
 * A team server opens Play on a separate address (`PublicPlayRoute`). Local
 * mode keeps Play in a modal, so it can show the editor's own copy of the
 * project and, during a design system preview, the preview version.
 *
 * The frame runs on the canvas origin through `CanvasSurfaceFrame`, the same
 * host the canvas and the palette use. Design-system code and state code come
 * from the user's repository or a teammate, so they must never run on the
 * editor's origin, where they would have the editor's sign-in and, in the tray
 * app, its native commands (issue #311).
 */
export function InAppPlay({
  project,
  startStateId,
  adapter,
  onClose,
}: {
  project: Project;
  startStateId: string;
  adapter: DesignSystemAdapter;
  onClose: () => void;
}) {
  const { activeAdapterStatus, themeMode } = useDesignSystem();
  const [stateId, setStateId] = useState(startStateId);
  const state = project.states.find((s) => s.id === stateId);
  const framework = project.framework ?? 'react';
  // Vue source goes to the in-iframe Vue runtime as it is. React source needs
  // the multi-root wrapper so a state with sibling top-level JSX still parses.
  const code = useMemo(
    () => (framework === 'vue' ? (state?.code ?? '') : wrapMultiRootJsx(state?.code ?? '')),
    [state?.code, framework],
  );

  const [port, setPort] = useState<MessagePort | null>(null);
  const [status, setStatus] = useState<PlayFrameStatus>(INITIAL_PLAY_STATUS);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!port) {
      setStatus(INITIAL_PLAY_STATUS);
      return;
    }
    // The modal closes on Escape in the editor window. With focus inside the
    // frame, the key press reaches only the frame, so it sends `play:escape`.
    return listenToPlaySurface(port, {
      onStatus: setStatus,
      onNavigate: setStateId,
      onEscape: () => onCloseRef.current(),
    });
  }, [port]);

  const adapterReady =
    activeAdapterStatus.kind === 'ready' || activeAdapterStatus.kind === 'none';
  const adapterBroken =
    activeAdapterStatus.kind === 'error' || activeAdapterStatus.kind === 'missing';

  useEffect(() => {
    if (!port || !adapterReady) return;
    sendPlayAdapter(port, adapter);
  }, [port, adapterReady, adapter]);

  useEffect(() => {
    if (!port || !adapterReady || !state) return;
    sendPlayRender(port, {
      stateId: state.id,
      codeToRender: code,
      framework,
      themeMode,
      transitions: project.transitions,
    });
  }, [port, adapterReady, state, code, framework, themeMode, project.transitions]);

  const width = typeof state?.width === 'number' ? state.width : 1024;
  const height = Math.min(900, Math.round(width * (width < 500 ? 2 : 0.7)));

  return (
    <Modal title={state?.name || 'Play'} onClose={onClose} width={width} padding={0}>
      {adapterBroken ? (
        <Stack padding={5}>
          <AdapterStatusCard status={activeAdapterStatus} />
        </Stack>
      ) : state ? (
        <Stack gap={0} width="100%" height={`min(${height}px, 75vh)`}>
          {status.error ? (
            <Stack padding={3}>
              <RuntimeErrorCard message={status.error} />
            </Stack>
          ) : null}
          <CanvasSurfaceFrame surface="play" ariaLabel="Prototype preview" onPort={setPort} />
        </Stack>
      ) : (
        <Stack padding={5}>
          <Text tone="secondary">This frame no longer exists.</Text>
        </Stack>
      )}
    </Modal>
  );
}
