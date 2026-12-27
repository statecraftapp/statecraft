import { useEffect, useMemo, useRef, useState } from 'react';
import type { ResolveErrorHint } from '../../adapters/resolver';
import {
  DEFAULT_VISIBLE_STACK_FRAMES,
  filterStackFrames,
  formatErrorForCopy,
  sanitizeComponentStack,
  sanitizeStack,
} from '../../utils/stackTrace';

// The runtime-error card for a frame rendered INSIDE a user design system's
// own document (the IframeStateFrame portal path). That document loads neither
// our tokens nor our CSS Modules, so the library's RuntimeErrorCard would arrive
// unstyled. Everything here is inline and literal, like DebouncedLiveError's
// loading state, and picked to read on light and dark design systems alike.
// Out of scope for src/ui by rule (`ARCHITECTURE.md`, "Out of scope").
export function FrameErrorCard({
  message,
  hint,
  offendingComponent,
  stack,
  componentStack,
}: {
  message: string;
  hint?: ResolveErrorHint;
  offendingComponent?: string | null;
  stack?: string | null;
  componentStack?: string | null;
}) {
  const [showFullStack, setShowFullStack] = useState(false);
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const cleanStack = useMemo(() => sanitizeStack(stack), [stack]);
  const cleanComponentStack = useMemo(
    () => sanitizeComponentStack(componentStack),
    [componentStack],
  );
  const filtered = useMemo(
    () => filterStackFrames(cleanStack, DEFAULT_VISIBLE_STACK_FRAMES),
    [cleanStack],
  );
  const displayedStack = useMemo(() => {
    if (filtered.all.length === 0) return null;
    const frames = showFullStack ? filtered.all : filtered.visible;
    return frames.map((f) => f.display).join('\n');
  }, [filtered, showFullStack]);

  const handleCopy = () => {
    const text = formatErrorForCopy({
      message,
      hintTitle: hint?.title,
      hintSuggestion: hint?.suggestion,
      componentStack: cleanComponentStack,
      stack: cleanStack,
    });
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(() => {
        setCopied(true);
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = setTimeout(() => setCopied(false), 1800);
      }).catch(() => {});
    }
  };

  const red = '#c0392b';
  const preStyle = {
    margin: '4px 0 0',
    padding: 8,
    background: 'rgba(128, 128, 128, 0.12)',
    borderRadius: 6,
    fontSize: 12,
    whiteSpace: 'pre-wrap' as const,
    wordBreak: 'break-word' as const,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
  };
  const quietBtnStyle = {
    background: 'transparent',
    border: '1px solid rgba(192, 57, 43, 0.35)',
    borderRadius: 4,
    color: red,
    cursor: 'pointer',
    fontSize: 11,
    padding: '2px 8px',
  };

  return (
    <div
      style={{
        padding: 16,
        fontFamily: 'ui-sans-serif, system-ui, -apple-system, sans-serif',
        fontSize: 13,
        lineHeight: 1.45,
        color: red,
        background: 'rgba(192, 57, 43, 0.08)',
        border: '1px solid rgba(192, 57, 43, 0.35)',
        borderRadius: 6,
        minHeight: '100%',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
        gap: 8,
        boxSizing: 'border-box',
      }}
    >
      <div style={{ fontWeight: 600 }}>
        {offendingComponent ? `\`<${offendingComponent}>\` cannot render` : 'This state cannot render'}
      </div>
      {hint && (
        <div>
          <div style={{ fontWeight: 500, marginBottom: 4 }}>{hint.title}</div>
          <div style={{ opacity: 0.85 }}>{hint.suggestion}</div>
        </div>
      )}
      <details>
        <summary style={{ cursor: 'pointer', opacity: 0.8, fontSize: 12 }}>Technical details</summary>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
          <pre style={preStyle}>{message}</pre>
          {cleanComponentStack && (
            <div>
              <div style={{ fontSize: 11, fontWeight: 600, opacity: 0.8 }}>Component tree</div>
              <pre style={preStyle}>{cleanComponentStack}</pre>
            </div>
          )}
          {displayedStack && (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: 11, fontWeight: 600, opacity: 0.8 }}>Call stack</span>
                {filtered.hiddenCount > 0 && (
                  <button
                    type="button"
                    style={quietBtnStyle}
                    onClick={() => setShowFullStack((v) => !v)}
                  >
                    {showFullStack
                      ? 'Show fewer frames'
                      : `Show full stack (${filtered.all.length} frames)`}
                  </button>
                )}
              </div>
              <pre style={preStyle}>{displayedStack}</pre>
            </div>
          )}
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button type="button" style={quietBtnStyle} onClick={handleCopy}>
              {copied ? 'Copied' : 'Copy details'}
            </button>
          </div>
        </div>
      </details>
    </div>
  );
}
