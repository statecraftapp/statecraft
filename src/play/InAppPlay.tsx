import { useEffect, useMemo, useState } from 'react';
import { IframeStateFrame, type IframeReadyPayload } from '../canvas/IframeStateFrame';
import { RuntimeErrorCard } from '../components/RuntimeErrorCard';
import { useFrameMountStatus } from '../components/frameHost/useFrameMountStatus';
import type { Project } from '../types';
import type { DesignSystemAdapter } from '../types/designSystem';
import { wrapMultiRootJsx } from '../utils/astUtils';
import { closestDeep, deepEventTarget } from '../utils/stampElementIds';
import { resolveTransitionMarker } from '../utils/resolveTransitionMarker';
import { Modal, Stack, Text } from '../ui';

/**
 * Play inside the editor window, for Local mode.
 *
 * A team server opens Play on a separate address so a shared preview cannot
 * read the editor's sign-in (`PublicPlayRoute`). Local mode has one user and
 * nobody else can open its addresses, so Play stays in the app. It renders
 * the editor's own copy of the project with the editor's design system, so
 * during a design system preview it plays the preview version.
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
  const [stateId, setStateId] = useState(startStateId);
  const state = project.states.find((s) => s.id === stateId);
  const framework = project.framework ?? 'react';
  // Vue source goes to the in-iframe Vue runtime as it is. React source needs
  // the multi-root wrapper so a state with sibling top-level JSX still parses.
  const code = useMemo(
    () => (framework === 'vue' ? (state?.code ?? '') : wrapMultiRootJsx(state?.code ?? '')),
    [state?.code, framework],
  );
  const [framePayload, setFramePayload] = useState<IframeReadyPayload | null>(null);
  const { error: frameError } = useFrameMountStatus(framePayload);

  // A click on an element with `data-transition` moves to the target state.
  useEffect(() => {
    if (!framePayload) return;
    const doc = framePayload.innerDocument;
    const onClick = (e: MouseEvent) => {
      const target = deepEventTarget(e);
      if (!target) return;
      const marker = closestDeep(target, '[data-transition]')?.getAttribute('data-transition');
      if (!marker) return;
      const transition = resolveTransitionMarker(project.transitions, marker, stateId);
      if (!transition) return;
      e.preventDefault();
      e.stopPropagation();
      setStateId(transition.toStateId);
    };
    doc.addEventListener('click', onClick, true);
    return () => doc.removeEventListener('click', onClick, true);
  }, [framePayload, project.transitions, stateId]);

  const width = typeof state?.width === 'number' ? state.width : 1024;
  const height = Math.min(900, Math.round(width * (width < 500 ? 2 : 0.7)));

  return (
    <Modal title={state?.name || 'Play'} onClose={onClose} width={width} padding={0}>
      {state ? (
        <Stack gap={0} width="100%" height={`min(${height}px, 75vh)`}>
          {frameError ? (
            <Stack padding={3}>
              <RuntimeErrorCard message={frameError} />
            </Stack>
          ) : null}
          <IframeStateFrame
            codeToRender={code}
            stateId={state.id}
            adapter={adapter}
            selectedElementIds={[]}
            hoveredElementId={null}
            onReady={setFramePayload}
            scrollable
            framework={framework}
          />
        </Stack>
      ) : (
        <Stack padding={5}>
          <Text tone="secondary">This frame no longer exists.</Text>
        </Stack>
      )}
    </Modal>
  );
}
