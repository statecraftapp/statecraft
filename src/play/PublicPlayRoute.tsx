import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from '@tanstack/react-router';
import { CanvasLoadingOverlay } from '../components/CanvasLoadingOverlay';
import {
  IframeStateFrame,
  IframeReadyPayload,
} from '../canvas/IframeStateFrame';
import { RuntimeErrorCard } from '../components/RuntimeErrorCard';
import { useFrameMountStatus } from '../components/frameHost/useFrameMountStatus';
import { useDesignSystem } from '../store/DesignSystemContext';
import { wrapMultiRootJsx } from '../utils/astUtils';
import { closestDeep, deepEventTarget } from '../utils/stampElementIds';
import { resolveTransitionMarker } from '../utils/resolveTransitionMarker';
import { usePublicPlayData } from './usePublicPlayData';
import { Stack, Text } from '../ui';

export function PublicPlayRoute() {
  // `shareSlug` is the opaque play-URL identifier; see the route definition
  // in `PublicPlayApp.tsx` and the resolver in `backend/play.ts`.
  const { shareSlug, stateId } = useParams({ strict: false }) as {
    shareSlug: string;
    stateId: string;
  };
  const navigate = useNavigate();
  const data = usePublicPlayData(shareSlug ?? null);
  const ds = useDesignSystem();

  // Register the resolved adapter into DesignSystemContext so the
  // effective-themeMode clamp in DesignSystemContext.tsx respects the
  // adapter's themeModes (otherwise PLACEHOLDER_ADAPTER's undefined
  // themeModes forces 'light' on every Play render, regardless of what the
  // designer was previewing in the editor). Also seeds any future consumer
  // that reads `useDesignSystem().activeAdapter` from inside the Play tree.
  useEffect(() => {
    if (data.kind !== 'ready') return;
    ds._setCustomState({ adapters: [data.adapter], errors: [], pending: [] });
    ds._setRowsLoaded(true);
    ds.setActiveAdapterId(data.adapter.id);
    // Carry themeMode across origins via the URL. `editor.*` and `play.*`
    // don't share localStorage, so without this a designer's dark-mode
    // preview would open as light in Play. Only writes when the URL has the
    // param. Otherwise let the provider's localStorage / clamp behaviour
    // win, so DS-provided themes that paint their own background are not
    // overridden by a Play-side default.
    const params = new URLSearchParams(window.location.search);
    const theme = params.get('theme');
    if (theme === 'light' || theme === 'dark') {
      ds.setThemeMode(theme);
    }
    // Deliberately only re-running on `data`. The `ds` callbacks are stable
    // from the provider and including them would re-fire on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const project = data.kind === 'ready' ? data.project : null;
  const state = project?.states.find((s) => s.id === stateId);
  const framework = project?.framework ?? 'react';
  // Vue source goes to the in-iframe Vue runtime untouched. React source needs
  // the multi-root wrapper so a state with sibling top-level JSX still parses.
  const playCode = useMemo(
    () => (framework === 'vue' ? (state?.code ?? '') : wrapMultiRootJsx(state?.code ?? '')),
    [state?.code, framework],
  );

  const [framePayload, setFramePayload] = useState<IframeReadyPayload | null>(null);
  const [fontsReady, setFontsReady] = useState(false);
  // How far the frame has got, and any runtime error it reported. Covers both
  // frameworks: the Vue bootstrap posts `sc:vue-*` and the React realm posts
  // `sc:react-*`. Until this was shared, Play listened for the Vue pair only,
  // so a React design system that threw was a silent blank page here.
  const { stage: frameStage, error: frameError } = useFrameMountStatus(framePayload, `${stateId}\n${playCode}`);

  useEffect(() => {
    if (!framePayload) {
      setFontsReady(false);
      return;
    }
    let cancelled = false;
    const doc = framePayload.innerDocument as Document & { fonts?: FontFaceSet };
    const finish = () => {
      if (cancelled) return;
      requestAnimationFrame(() => {
        if (!cancelled) setFontsReady(true);
      });
    };
    if (doc.fonts && typeof doc.fonts.ready?.then === 'function') {
      doc.fonts.ready.then(finish, finish);
    } else {
      finish();
    }
    return () => {
      cancelled = true;
      setFontsReady(false);
    };
  }, [framePayload]);

  useEffect(() => {
    if (!framePayload || !project) return;
    const doc = framePayload.innerDocument;
    const onClick = (e: MouseEvent) => {
      // `composedPath()[0]` rather than `e.target`: shadow-boundary retargeting
      // rewrites the target to the outermost host, which would hide a stamped node
      // inside a DS component's shadow root.
      const target = deepEventTarget(e);
      if (!target) return;
      const el = closestDeep(target, '[data-transition]');
      if (!el) return;
      const marker = el.getAttribute('data-transition');
      if (!marker) return;
      const transition = resolveTransitionMarker(project.transitions, marker, stateId);
      if (!transition) return;
      e.preventDefault();
      e.stopPropagation();
      navigate({
        to: `/p/${shareSlug}/s/${transition.toStateId}`,
      });
    };
    doc.addEventListener('click', onClick, true);
    return () => doc.removeEventListener('click', onClick, true);
  }, [framePayload, project, stateId, shareSlug, navigate]);

  const terminalMessage =
    data.kind === 'not-found'
      ? 'Preview not found.'
      : data.kind === 'error'
        ? data.message
        : data.kind === 'ready' && !state
          ? 'State not found.'
          : null;

  const allReady =
    data.kind === 'ready' &&
    !!state &&
    framePayload != null &&
    fontsReady &&
    frameStage === 'mounted';

  // Two timers, answering different questions.
  //
  // `grace` (3s) is the original escape hatch: it only releases the overlay
  // once there is a terminal message to show, so a transient "not found"
  // during the sync-ordering window still gets masked while a genuinely
  // broken link still reveals itself at the same speed as before.
  //
  // `bound` (15s) is the backstop for a frame that never reports a mount. It
  // reveals whatever is there rather than spinning forever, and is not the
  // normal path: `allReady` now waits on a real mount signal, so the overlay
  // no longer lifts over a frame that has not painted (issue #264).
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

  const overlayHidden =
    allReady || frameError != null || (terminalMessage != null && grace) || bound;

  // Name the step being waited on, the way the editor canvas overlay does.
  // Every branch maps to a real signal, so no progress is fabricated.
  const overlayLabel =
    data.kind === 'loading'
      ? data.phase === 'design-system'
        ? 'Loading design system…'
        : 'Loading preview…'
      : frameStage === 'booting' || frameStage === 'importing'
        ? 'Loading design system…'
        : frameStage === 'rendering'
          ? 'Rendering…'
          : 'Preparing preview…';

  // Backdrop behind the transparent iframe. If the project pinned a custom
  // `frameBackground` (the per-project Properties-panel setting that also
  // tints the editor canvas's `.canvas-container`), use it, so Play matches
  // what the designer sees in the editor. Otherwise fall back to
  // `--ink-0` so DS themes that paint their own background still show
  // through naturally. Forcing white here broke dark and themed DSes.
  const containerStyle: React.CSSProperties = {
    position: 'fixed',
    inset: 0,
    overflow: 'hidden',
    background: project?.frameBackground?.trim() || 'var(--ink-0)',
  };

  return (
    <div style={containerStyle}>
      {terminalMessage ? (
        <Stack height="100%" align="center" justify="center" padding={8}>
          <Text tone="secondary" align="center">
            {terminalMessage}
          </Text>
        </Stack>
      ) : data.kind === 'ready' && state ? (
        <>
          <IframeStateFrame
            codeToRender={playCode}
            stateId={state.id}
            adapter={data.adapter}
            selectedElementIds={[]}
            hoveredElementId={null}
            onReady={setFramePayload}
            scrollable
            framework={framework}
          />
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
                // Above the loading overlay's 500: an error that arrives while
                // we are still waiting answers the wait, so it should not be
                // queued behind the overlay.
                zIndex: 600,
              }}
            >
              <RuntimeErrorCard message={frameError} />
            </div>
          ) : null}
        </>
      ) : null}
      <CanvasLoadingOverlay hidden={overlayHidden} label={overlayLabel} />
    </div>
  );
}
