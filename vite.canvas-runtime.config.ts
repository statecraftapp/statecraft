import { defineConfig, type Plugin } from 'vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Builds the canvas frame runtime ESM modules served from the canvas origin
// under `/canvas-runtime/`:
//   - `react-live.mjs`: Sucrase-based LiveProvider/LivePreview/LiveContext that
//     preserves full `Error.stack` and React `componentStack` on compile/eval
//     and render errors (replacing react-live@4.1.8's error-stringifying
//     internal ErrorBoundary). `react` stays a bare import so the frame's
//     importmap selects either the design system's React or `/vendor/`.
//   - `runtime-error-hints.mjs`: Shared `runtimeErrorHints` + `stackTrace`
//     helpers imported by both React and Vue srcdoc frames for hint parity.

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const REACT_LIVE_ENTRY = 'virtual:statecraft-react-live';
const HINTS_ENTRY = 'virtual:statecraft-runtime-error-hints';
const RESOLVED_REACT_LIVE = '\0' + REACT_LIVE_ENTRY;
const RESOLVED_HINTS = '\0' + HINTS_ENTRY;
const HINTS_SRC = path.resolve(__dirname, 'src/adapters/runtimeErrorHints.ts').replace(/\\/g, '/');
const STACK_SRC = path.resolve(__dirname, 'src/utils/stackTrace.ts').replace(/\\/g, '/');

const REACT_LIVE_SOURCE = `
import React, { Component, createContext, useCallback, useContext, useMemo, useState } from 'react';
import { transform } from 'sucrase';

export const LiveContext = createContext({
  code: '',
  element: null,
  error: null,
  errorStack: null,
  componentStack: null,
  reportRenderError: () => {},
});

const EMPTY_SCOPE = Object.freeze({});
const VALID_IDENT_RE = /^[$_a-zA-Z][$_a-zA-Z0-9]*$/;
const RESERVED_WORDS = new Set([
  'await','break','case','catch','class','const','continue','debugger','default',
  'delete','do','else','enum','export','extends','false','finally','for','function',
  'if','implements','import','in','instanceof','interface','let','new','null',
  'package','private','protected','public','return','static','super','switch',
  'this','throw','true','try','typeof','var','void','while','with','yield',
]);

function compileElement(code, scope) {
  const trimmed = String(code || '').trim().replace(/;\\s*$/, '');
  if (!trimmed) {
    return { element: () => null, error: null, errorStack: null };
  }
  try {
    const compiled = transform(trimmed, {
      transforms: ['jsx', 'typescript'],
      production: true,
    }).code.trim().replace(/;\\s*$/, '');
    const keys = Object.keys(scope || {}).filter(
      (k) => k !== 'React' && VALID_IDENT_RE.test(k) && !RESERVED_WORDS.has(k),
    );
    const values = keys.map((k) => scope[k]);
    const fn = new Function('React', ...keys, 'return (\\n' + compiled + '\\n);');
    const evaluated = fn(React, ...values);
    if (typeof evaluated === 'function') {
      return { element: evaluated, error: null, errorStack: null };
    }
    function StatePreview() {
      return React.createElement(React.Fragment, null, evaluated);
    }
    StatePreview.displayName = 'StatePreview';
    return { element: StatePreview, error: null, errorStack: null };
  } catch (err) {
    return {
      element: null,
      error: err instanceof Error ? err.toString() : String(err),
      errorStack: err && typeof err.stack === 'string' ? err.stack : null,
    };
  }
}

class FrameErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  componentDidCatch(err, info) {
    if (this.props.onError) this.props.onError(err, info);
  }
  render() {
    if (this.state.hasError) return null;
    return this.props.children;
  }
}

const scopeIds = new WeakMap();
let nextScopeId = 1;
function getScopeId(scope) {
  let id = scopeIds.get(scope);
  if (!id) {
    id = nextScopeId++;
    scopeIds.set(scope, id);
  }
  return id;
}

export function LiveProvider({ code, scope, children }) {
  const safeScope = scope || EMPTY_SCOPE;
  const compiled = useMemo(() => compileElement(code, safeScope), [code, safeScope]);
  const [renderErr, setRenderErr] = useState(null);
  const renderKey = String(code || '') + '\\0' + getScopeId(safeScope);
  const activeRenderErr = renderErr && renderErr.key === renderKey ? renderErr : null;

  const reportRenderError = useCallback((err, info) => {
    setRenderErr({
      key: renderKey,
      error: err instanceof Error ? err.toString() : String(err),
      errorStack: err && typeof err.stack === 'string' ? err.stack : null,
      componentStack: info && typeof info.componentStack === 'string' ? info.componentStack : null,
    });
  }, [renderKey]);

  const value = useMemo(() => ({
    code: String(code || ''),
    renderKey,
    element: compiled.element,
    error: compiled.error || (activeRenderErr ? activeRenderErr.error : null),
    errorStack: compiled.error ? compiled.errorStack : (activeRenderErr ? activeRenderErr.errorStack : null),
    componentStack: compiled.error ? null : (activeRenderErr ? activeRenderErr.componentStack : null),
    reportRenderError,
  }), [code, renderKey, compiled, activeRenderErr, reportRenderError]);

  return React.createElement(LiveContext.Provider, { value }, children);
}

export function LivePreview({ style, ...rest }) {
  const ctx = useContext(LiveContext);
  const Element = ctx && ctx.element;
  if (!Element) return React.createElement('div', { style, ...rest });
  return React.createElement(
    'div',
    { style, ...rest },
    React.createElement(
      FrameErrorBoundary,
      { key: ctx.renderKey || ctx.code, onError: ctx.reportRenderError },
      React.createElement(Element, null),
    ),
  );
}
`;

const HINTS_SOURCE = `
export { formatRuntimeErrorHint, extractOffendingComponent } from '${HINTS_SRC}';
export {
  sanitizeStack,
  sanitizeComponentStack,
  filterStackFrames,
  formatErrorForCopy,
  DEFAULT_VISIBLE_STACK_FRAMES,
} from '${STACK_SRC}';
`;

export function canvasRuntimeVirtualEntries(): Plugin {
  return {
    name: 'statecraft:canvas-runtime-virtual-entries',
    enforce: 'pre',
    resolveId(id) {
      const norm = id.replace(/\\/g, '/');
      if (norm === REACT_LIVE_ENTRY || norm.endsWith('/' + REACT_LIVE_ENTRY)) return RESOLVED_REACT_LIVE;
      if (norm === HINTS_ENTRY || norm.endsWith('/' + HINTS_ENTRY)) return RESOLVED_HINTS;
      return null;
    },
    load(id) {
      if (id === RESOLVED_REACT_LIVE) return REACT_LIVE_SOURCE;
      if (id === RESOLVED_HINTS) return HINTS_SOURCE;
      return null;
    },
  };
}

export default defineConfig({
  publicDir: false,
  plugins: [canvasRuntimeVirtualEntries()],
  define: { 'process.env.NODE_ENV': '"production"' },
  build: {
    outDir: path.resolve(__dirname, 'public/canvas-runtime'),
    emptyOutDir: true,
    minify: true,
    sourcemap: false,
    lib: {
      entry: {
        'react-live': REACT_LIVE_ENTRY,
        'runtime-error-hints': HINTS_ENTRY,
      },
      formats: ['es'],
      fileName: (_format, entryName) => `${entryName}.mjs`,
    },
    rollupOptions: {
      external: ['react', 'react-dom', 'react/jsx-runtime', 'react-dom/client'],
    },
  },
});
