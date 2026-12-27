import React, {
  Component,
  createContext,
  CSSProperties,
  ErrorInfo,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { LiveContext, LivePreview } from 'react-live';
import { transform } from 'sucrase';
import { RuntimeErrorCard } from './RuntimeErrorCard';
import { FrameErrorCard } from './frameHost/FrameErrorCard';
import { formatRuntimeErrorHint, extractOffendingComponent } from '../adapters/runtimeErrorHints';
import { setRuntimeError, clearRuntimeError } from '../utils/runtimeErrorStore';
import { sanitizeComponentStack, sanitizeStack } from '../utils/stackTrace';

type LegacyLiveContextShape = {
  error?: string | null;
  errorStack?: string | null;
  componentStack?: string | null;
  element?: unknown;
  code?: string;
};

export interface StateLiveError {
  message: string;
  stack?: string;
  componentStack?: string;
}

interface StateLiveContextValue {
  code: string;
  renderKey: string;
  Element: React.ComponentType | null;
  error: StateLiveError | null;
  reportRenderError: (err: Error, info: ErrorInfo) => void;
}

const StateLiveContext = createContext<StateLiveContextValue | null>(null);

const EMPTY_SCOPE: Record<string, unknown> = Object.freeze({});
const VALID_IDENT_RE = /^[$_a-zA-Z][$_a-zA-Z0-9]*$/;
const RESERVED_WORDS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function',
  'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null',
  'package', 'private', 'protected', 'public', 'return', 'static', 'super', 'switch',
  'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
]);

const scopeIds = new WeakMap<Record<string, unknown>, number>();
let nextScopeId = 1;
function getScopeId(scope: Record<string, unknown>): number {
  let id = scopeIds.get(scope);
  if (!id) {
    id = nextScopeId++;
    scopeIds.set(scope, id);
  }
  return id;
}

function compileStateElement(
  code: string,
  scope: Record<string, unknown>,
): { Element: React.ComponentType | null; error: StateLiveError | null } {
  const trimmed = code.trim().replace(/;\s*$/, '');
  if (!trimmed) {
    return { Element: () => null, error: null };
  }
  try {
    const { code: compiled } = transform(trimmed, {
      transforms: ['jsx', 'typescript'],
      production: true,
    });
    const cleaned = compiled.trim().replace(/;\s*$/, '');
    const scopeKeys = Object.keys(scope).filter(
      (k) => k !== 'React' && VALID_IDENT_RE.test(k) && !RESERVED_WORDS.has(k),
    );
    const scopeValues = scopeKeys.map((k) => scope[k]);
    // eslint-disable-next-line no-new-func
    const fn = new Function('React', ...scopeKeys, `return (\n${cleaned}\n);`);
    const evaluated = fn(React, ...scopeValues);
    if (typeof evaluated === 'function') {
      const Comp = evaluated as React.ComponentType;
      return { Element: Comp, error: null };
    }
    const StatePreview: React.FC = () => <>{evaluated}</>;
    StatePreview.displayName = 'StatePreview';
    return { Element: StatePreview, error: null };
  } catch (err) {
    const message = err instanceof Error ? err.toString() : String(err);
    const stack = err instanceof Error ? sanitizeStack(err.stack) : undefined;
    return { Element: null, error: { message, stack } };
  }
}

interface FrameErrorBoundaryProps {
  onError: (err: Error, info: ErrorInfo) => void;
  children: ReactNode;
}

interface FrameErrorBoundaryState {
  hasError: boolean;
}

class FrameErrorBoundary extends Component<FrameErrorBoundaryProps, FrameErrorBoundaryState> {
  state: FrameErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): FrameErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(err: Error, info: ErrorInfo): void {
    this.props.onError(err, info);
  }

  render(): ReactNode {
    if (this.state.hasError) return null;
    return this.props.children;
  }
}

/**
 * Sucrase-based live JSX provider that preserves full `Error.stack` and
 * `ErrorInfo.componentStack` on both compile/eval and render errors (unlike
 * `react-live@4.1.8`, whose internal ErrorBoundary stringifies errors).
 */
export function StateLiveProvider({
  code,
  scope,
  children,
}: {
  code: string;
  scope?: Record<string, unknown>;
  children: ReactNode;
}) {
  const safeScope = scope ?? EMPTY_SCOPE;
  const compiled = useMemo(
    () => compileStateElement(code, safeScope),
    [code, safeScope],
  );
  const [renderError, setRenderError] = useState<{
    key: string;
    error: StateLiveError;
  } | null>(null);

  const renderKey = `${code}\0${getScopeId(safeScope)}`;
  const activeRenderError = renderError && renderError.key === renderKey ? renderError.error : null;

  const reportRenderError = useCallback(
    (err: Error, info: ErrorInfo) => {
      setRenderError({
        key: renderKey,
        error: {
          message: err instanceof Error ? err.toString() : String(err),
          stack: err instanceof Error ? sanitizeStack(err.stack) : undefined,
          componentStack: sanitizeComponentStack(info.componentStack),
        },
      });
    },
    [renderKey],
  );

  const value = useMemo<StateLiveContextValue>(
    () => ({
      code,
      renderKey,
      Element: compiled.Element,
      error: compiled.error ?? activeRenderError,
      reportRenderError,
    }),
    [code, renderKey, compiled.Element, compiled.error, activeRenderError, reportRenderError],
  );

  return <StateLiveContext.Provider value={value}>{children}</StateLiveContext.Provider>;
}

function useActiveLiveError(): StateLiveError | null {
  const stateCtx = useContext(StateLiveContext);
  const legacyCtx = useContext(LiveContext) as LegacyLiveContextShape | undefined;
  if (stateCtx) return stateCtx.error;
  if (legacyCtx?.error) {
    return {
      message: legacyCtx.error,
      stack: legacyCtx.errorStack ?? undefined,
      componentStack: legacyCtx.componentStack ?? undefined,
    };
  }
  return null;
}

/**
 * Publishes the enclosing `<StateLiveProvider>` / `<LiveProvider>`'s current
 * `error` (with stack and componentStack) to the per-state runtime error store
 * for cross-surface indicators. Renders nothing.
 */
export function ReportLiveError({ stateId }: { stateId: string }) {
  const activeError = useActiveLiveError();
  const message = activeError?.message ?? null;
  const stack = activeError?.stack;
  const componentStack = activeError?.componentStack;

  useEffect(() => {
    if (message) {
      setRuntimeError(stateId, message, {
        source: 'react',
        stack,
        componentStack,
      });
    } else {
      clearRuntimeError(stateId);
    }
  }, [stateId, message, stack, componentStack]);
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
  /** Scope from LiveProvider, used to generate hint suggestions. */
  scope?: Record<string, unknown>;
  /** Use `'frame'` inside preview iframes where host CSS tokens/modules are absent. */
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
  const activeError = useActiveLiveError();
  const error = activeError?.message ?? null;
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
    const hint = formatRuntimeErrorHint(error, scope, activeError?.componentStack);
    const offendingComponent = extractOffendingComponent(error, activeError?.componentStack);
    const Card = realm === 'frame' ? FrameErrorCard : RuntimeErrorCard;
    return (
      <Card
        message={error}
        hint={hint}
        offendingComponent={offendingComponent}
        stack={activeError?.stack}
        componentStack={activeError?.componentStack}
      />
    );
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
        // Hardcoded color because preview iframes do not define host CSS variables.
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
  /** Style forwarded to the preview container (for the happy path). */
  previewStyle?: CSSProperties;
  /** Debounce window before the error banner appears. Default 2000 ms. */
  delay?: number;
  /** Scope from LiveProvider, used to generate hint suggestions. */
  scope?: Record<string, unknown>;
  /** See `DebouncedLiveError`. The `IframeStateFrame` portal path uses `'frame'`. */
  realm?: 'host' | 'frame';
}

/**
 * Renders either the live preview or `<DebouncedLiveError>` from
 * `StateLiveContext` (or `react-live`'s `LiveContext` when mounted inside a
 * legacy `<LiveProvider>`).
 * Rendering them as siblings pushes the error below a `height: 100%` preview,
 * clipping it inside `overflow: hidden` iframes.
 */
export function PreviewOrError({
  previewStyle,
  delay = 2000,
  scope,
  realm,
}: PreviewOrErrorProps) {
  const stateCtx = useContext(StateLiveContext);
  const legacyCtx = useContext(LiveContext) as LegacyLiveContextShape | undefined;

  if (stateCtx) {
    if (stateCtx.error) {
      return <DebouncedLiveError delay={delay} scope={scope} realm={realm} />;
    }
    const Element = stateCtx.Element;
    return (
      <div style={previewStyle}>
        <FrameErrorBoundary key={stateCtx.renderKey} onError={stateCtx.reportRenderError}>
          {Element ? <Element /> : null}
        </FrameErrorBoundary>
      </div>
    );
  }

  if (legacyCtx?.error) {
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
