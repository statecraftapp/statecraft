// A React frame whose bundle fails to load must say so. It must not say that a
// component "isn't in this design system's scope", which points at the wrong
// fix. These tests run the frame's bootstrap module with stand-ins for React,
// react-live and the browser.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DesignSystemAdapter } from '../../../types/designSystem';
import { formatRuntimeErrorHint, extractOffendingComponent } from '../../../adapters/runtimeErrorHints';
import { buildReactFrameSrcdoc } from '../buildReactFrameSrcdoc';

const ORIGIN = 'http://canvas.localhost:6311';
const BUNDLE_URL = `${ORIGIN}/api/ds-assets/ds/hash/bundle.js`;
const LOAD_ERROR = 'Failed to resolve module specifier "node:http".';

(globalThis as unknown as { window: unknown }).window = { location: { origin: ORIGIN } };

interface El {
  type: unknown;
  props: Record<string, unknown> & { children?: unknown[] };
}

function srcdoc(): string {
  return buildReactFrameSrcdoc({
    id: 'ds',
    name: 'Sample',
    scope: {},
    components: [],
    typography: [],
    themeModes: ['light'],
    framework: 'react',
    reactIframeLoad: { bundleJsUrl: BUNDLE_URL, scopeNames: ['Button'] },
  } as unknown as DesignSystemAdapter);
}

/** Boot the frame, mount a state, and render it with `renderError` from react-live. */
async function renderFrame(bundle: () => unknown, renderError: string) {
  const doc = srcdoc();
  const config = /<script type="application\/json" data-sc-bundle="config">([\s\S]*?)<\/script>/.exec(doc)![1];
  const scripts = [...doc.matchAll(/<script type="module">\n([\s\S]*?)\n\s*<\/script>/g)];
  const body = scripts[scripts.length - 1][1];

  let context: unknown = null;
  const React = {
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): El => ({
      type,
      props: { ...(props ?? {}), children },
    }),
    useContext: () => context,
    useEffect: (fn: () => void) => fn(),
  };
  let rendered: El | null = null;
  const messages: Array<{ type: string; error?: string }> = [];
  const location = { origin: ORIGIN, href: 'about:srcdoc' };
  const win: Record<string, unknown> = {
    location,
    parent: { postMessage: (m: { type: string }) => messages.push(m) },
    addEventListener: () => {},
  };
  const modules: Record<string, () => unknown> = {
    react: () => ({ default: React }),
    'react-dom/client': () => ({ createRoot: () => ({ render: (t: El) => (rendered = t), unmount() {} }) }),
    'react-live': () => ({ LiveProvider: function LiveProvider() {}, LivePreview: function LivePreview() {}, LiveContext: {} }),
    [BUNDLE_URL]: bundle,
  };
  const importer = async (spec: string) => {
    const make = modules[spec];
    if (!make) throw new TypeError(`no module ${spec}`);
    return make();
  };
  const document = {
    querySelector: () => ({ textContent: config }),
    getElementById: () => ({}),
  };
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const run = new AsyncFunction('__import', 'window', 'document', 'location', 'fetch', body.replace(/\bimport\(/g, '__import('));
  await run(importer, win, document, location, async () => {});

  (win.__sc as { mount(code: string, opts: object): void }).mount('<Label />', { themeMode: 'light' });
  const find = (node: unknown): El | null => {
    if (!node || typeof node !== 'object') return null;
    const el = node as El;
    if (typeof el.type === 'function' && el.type.name === 'PreviewOrError') return el;
    for (const child of el.props?.children ?? []) {
      const hit = find(child);
      if (hit) return hit;
    }
    return null;
  };
  const preview = find(rendered);
  assert.ok(preview, 'the frame renders PreviewOrError');
  context = { error: renderError };
  const card = (preview.type as () => El)();
  const tree = (card.type as (p: unknown) => El)(card.props);
  const text: string[] = [];
  const collect = (node: unknown): void => {
    if (typeof node === 'string') text.push(node);
    else if (node && typeof node === 'object') for (const c of (node as El).props?.children ?? []) collect(c);
  };
  collect(tree);
  const renders = messages.filter((m) => m.type === 'sc:react-render');
  const reported = renders[renders.length - 1]?.error;
  return { text: text.join('\n'), reported };
}

test('a bundle that fails to load shows its load error, not the scope message', async () => {
  const { text, reported } = await renderFrame(() => {
    throw new TypeError(LOAD_ERROR);
  }, 'ReferenceError: Label is not defined');
  assert.match(text, /The design system’s bundle did not load\./);
  assert.ok(text.includes(LOAD_ERROR), text);
  assert.doesNotMatch(text, /scope/);
  assert.doesNotMatch(text, /<null>/);
  assert.ok(reported?.startsWith(`Failed to load design-system bundle: ${LOAD_ERROR}`), reported);
  assert.ok(reported?.includes('Label is not defined'), 'the render error stays in the details');
});

test('a bundle that loads but lacks the name shows the scope message', async () => {
  const { text, reported } = await renderFrame(() => ({ Button: function Button() {} }), 'ReferenceError: Label is not defined');
  assert.match(text, /Label isn’t in this design system’s scope\./);
  assert.match(text, /<Label> cannot render/);
  assert.equal(reported, 'ReferenceError: Label is not defined');
});

test('the editor names the bundle failure rather than the missing component', () => {
  const message = `Failed to load design-system bundle: ${LOAD_ERROR}\n\nReferenceError: Label is not defined`;
  const hint = formatRuntimeErrorHint(message, { Button: () => null });
  assert.equal(hint?.title, "The design system's bundle did not load.");
  assert.ok(hint?.suggestion.includes(LOAD_ERROR), hint?.suggestion);
  assert.equal(extractOffendingComponent(message), null);
});
