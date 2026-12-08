import type { ResolveErrorHint } from '../../adapters/resolver';

// The runtime-error card for a frame rendered INSIDE a user design system's
// own document (the IframeStateFrame portal path). That document loads neither
// our tokens nor our CSS Modules, so the library's RuntimeErrorCard would arrive
// unstyled. Everything here is inline and literal, like DebouncedLiveError's
// loading state, and picked to read on light and dark design systems alike.
// Out of scope for src/ui by rule (.claude/docs/ui-library.md, "Out of scope").
export function FrameErrorCard({
  message,
  hint,
  offendingComponent,
}: {
  message: string;
  hint?: ResolveErrorHint;
  offendingComponent?: string | null;
}) {
  const red = '#c0392b';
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
        {offendingComponent ? `\`<${offendingComponent}>\` cannot render` : "This state cannot render"}
      </div>
      {hint && (
        <div>
          <div style={{ fontWeight: 500, marginBottom: 4 }}>{hint.title}</div>
          <div style={{ opacity: 0.85 }}>{hint.suggestion}</div>
        </div>
      )}
      <details>
        <summary style={{ cursor: 'pointer', opacity: 0.8, fontSize: 12 }}>Technical details</summary>
        <pre
          style={{
            marginTop: 8,
            padding: 8,
            background: 'rgba(128, 128, 128, 0.12)',
            borderRadius: 6,
            fontSize: 12,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          }}
        >
          {message}
        </pre>
      </details>
    </div>
  );
}
