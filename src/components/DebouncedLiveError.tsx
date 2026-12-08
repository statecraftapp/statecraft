import { CSSProperties, useContext, useEffect, useRef, useState } from 'react';
import { LiveContext, LivePreview } from 'react-live';
import { RuntimeErrorCard } from './RuntimeErrorCard';
import { FrameErrorCard } from './frameHost/FrameErrorCard';
import { formatRuntimeErrorHint, extractOffendingComponent } from '../adapters/runtimeErrorHints';
import { setRuntimeError, clearRuntimeError } from '../utils/runtimeErrorStore';

type LiveContextShape = { error?: string | null; element?: unknown; code?: string };

/**
 * Mount inside a `<LiveProvider>` to publish the provider's current `error`
 * to the per-state runtime error store. Cross-surface indicators (sidebar
 * dots, etc.) subscribe to that store to show which state is broken.
 * Renders nothing — it only bridges context to the store.
 */
export function ReportLiveError({ stateId }: { stateId: string }) {
  const { error } = useContext(LiveContext) as LiveContextShape;
  useEffect(() => {
    if (error) setRuntimeError(stateId, error);
    else clearRuntimeError(stateId);
  }, [stateId, error]);
  useEffect(() => () => clearRuntimeError(stateId), [stateId]);
  return null;
}

interface DebouncedLiveErrorProps {
  /** Delay before the real error is shown, in ms. */
  delay?: number;
  /** Styles applied to the loading placeholder shown during the grace window. */
  loadingStyle?: CSSProperties;
  /** Text shown during the grace window. */
  loadingText?: string;
  /** Scope from LiveProvider — used to generate hint suggestions. */
  scope?: Record<string, unknown>;
  /** `frame`: rendering inside a user design system's own document, where our
   *  tokens and CSS Modules are absent — use the self-contained card. */
  realm?: 'host' | 'frame';
}

/**
 * Replacement for react-live's <LiveError /> that masks transient errors for
 * `delay` ms. Use when an adapter may still be resolving (e.g. npm package
 * loading from esm.sh) so a brief compile error doesn't flash before the
 * component is ready.
 */
export function DebouncedLiveError({
  delay = 1500,
  loadingStyle,
  loadingText = 'Loading preview…',
  scope,
  realm = 'host',
}: DebouncedLiveErrorProps) {
  const { error } = useContext(LiveContext) as LiveContextShape;
  const [showError, setShowError] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (error) {
      if (timerRef.current == null && !showError) {
        timerRef.current = setTimeout(() => {
          setShowError(true);
          timerRef.current = null;
        }, delay);
      }
    } else {
      if (timerRef.current != null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (showError) setShowError(false);
    }
    return () => {
      if (timerRef.current != null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [error, delay, showError]);

  if (!error) return null;
  if (showError) {
    const hint = formatRuntimeErrorHint(error, scope);
    const offendingComponent = extractOffendingComponent(error);
    const Card = realm === 'frame' ? FrameErrorCard : RuntimeErrorCard;
    return <Card message={error} hint={hint} offendingComponent={offendingComponent} />;
  }
  return (
    <div
      data-sc-preview-loading="true"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 'var(--space-2)',
        width: '100%',
        height: '100%',
        fontSize: 'var(--fs-sm)',
        // Hardcoded colors rather than CSS variables: this component renders
        // inside preview iframes that don't import the host's variable
        // definitions, so `var(--text-2)` would fall back to default
        // and disappear against dark themes.
        color: 'rgba(170, 170, 170, 0.85)',
        ...loadingStyle,
      }}
    >
      <Spinner />
      <span>{loadingText}</span>
    </div>
  );
}

interface PreviewOrErrorProps {
  /** Style forwarded to react-live's LivePreview (for the happy path). */
  previewStyle?: CSSProperties;
  /** Debounce window before the error banner appears. Default 2000 ms. */
  delay?: number;
  /** Scope from LiveProvider — used to generate hint suggestions. */
  scope?: Record<string, unknown>;
  /** See DebouncedLiveError. The IframeStateFrame portal path is `frame`. */
  realm?: 'host' | 'frame';
}

/**
 * Reads `error` from LiveContext and renders EITHER `<LivePreview>` or the
 * debounced error banner — never both. Solves a layout bug where rendering
 * them as siblings inside a LiveProvider pushed the error below a
 * height:100% LivePreview, off the bottom of an `overflow: hidden` iframe
 * body (i.e. invisible). Use as a drop-in replacement for
 * `<LivePreview /> <DebouncedLiveError />` pairs.
 */
export function PreviewOrError({
  previewStyle,
  delay = 2000,
  scope,
  realm,
}: PreviewOrErrorProps) {
  const { error } = useContext(LiveContext) as LiveContextShape;
  if (error) {
    return <DebouncedLiveError delay={delay} scope={scope} realm={realm} />;
  }
  return <LivePreview style={previewStyle} />;
}

function Spinner() {
  return (
    <span
      style={{
        width: 14,
        height: 14,
        border: '2px solid rgba(128, 128, 128, 0.35)',
        borderTopColor: 'rgba(170, 170, 170, 0.85)',
        borderRadius: '50%',
        animation: 'statecraft-debounce-spin 0.8s linear infinite',
      }}
    >
      <style>{`@keyframes statecraft-debounce-spin { to { transform: rotate(360deg); } }`}</style>
    </span>
  );
}
