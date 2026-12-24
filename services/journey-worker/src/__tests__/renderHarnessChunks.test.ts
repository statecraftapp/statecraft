import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { ownRuntimeWithoutServerRenderer, renderStates } from '../renderHarness';
import { relativeImports } from '../bundleTree';
import type { ParsedDs } from '../yamlScope';

// A code-split bundle as the asset route serves it: the entry imports a
// runtime chunk by relative address, and that chunk imports another.
const FILES: Record<string, string> = {
  '/api/ds-assets/ds1/hash1/bundle.js': [
    'import{jsx as e}from"react/jsx-runtime";',
    'import{label as t}from"./assets/rolldown-runtime-W-g5d7YK.js";',
    'export const Chip=()=>e("span",{children:t});',
    '',
  ].join('\n'),
  '/api/ds-assets/ds1/hash1/assets/rolldown-runtime-W-g5d7YK.js': [
    'import{word as w}from"./words-1.js";',
    'export const label="Chip "+w;',
    '',
  ].join('\n'),
  '/api/ds-assets/ds1/hash1/assets/words-1.js': 'export const word="ready";\n',
};

async function serve(t: test.TestContext): Promise<string> {
  const server = http.createServer((req, res) => {
    const body = FILES[req.url ?? ''];
    if (body === undefined) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/javascript' }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function parsedDs(bundleJsUrl: string): ParsedDs {
  return {
    scope: ['Chip'],
    scopeNamespaces: [],
    bundleExports: ['Chip'],
    hasFrame: false,
    framework: 'react',
    components: [],
    tokens: {} as ParsedDs['tokens'],
    tailwindInFrame: false,
    stylingMode: 'inline',
    bundleJsUrl,
    bundleCssUrl: null,
    manifestPath: null,
  };
}

test('a published bundle loads the chunks it imports from its own address', async (t) => {
  const origin = await serve(t);
  const result = await renderStates({
    parsedDs: parsedDs(`${origin}/api/ds-assets/ds1/hash1/bundle.js`),
    states: [{ stateId: 's1', name: 'Default', jsx: '<Chip />' }],
  });
  assert.equal(result.fatal, undefined, result.fatal?.message);
  assert.equal(result.ok, true, JSON.stringify(result.results));
});

test('a chunk the server does not have is reported as a load failure', async (t) => {
  const origin = await serve(t);
  FILES['/api/ds-assets/ds1/hash2/bundle.js'] = 'import{x}from"./assets/missing.js";export const Chip=()=>x;\n';
  t.after(() => delete FILES['/api/ds-assets/ds1/hash2/bundle.js']);
  const result = await renderStates({
    parsedDs: parsedDs(`${origin}/api/ds-assets/ds1/hash2/bundle.js`),
    states: [{ stateId: 's1', name: 'Default', jsx: '<Chip />' }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.results[0]?.error?.category, 'bundle_load_failed');
  assert.match(result.results[0]?.error?.message ?? '', /missing\.js/);
});

test('relative imports are found in static, side-effect and dynamic forms', () => {
  const found = relativeImports(
    'import{a}from"./a.js";export*from"../b.js";import"./c.js";const d=()=>import("./d.js");import x from "react";',
  );
  assert.deepEqual(found.sort(), ['../b.js', './a.js', './c.js', './d.js']);
});

// A bundle from the repo's own bundler, reduced. Its components and its
// `peers/react.js` share one React chunk, as in Memos (React 19) and Twenty.
// The stand-in React makes elements the worker's React 18 cannot render, so
// the check passes only when it renders with the bundle's own React.
const OWN_REACT_CHUNK = [
  'export const Fragment = "fragment";',
  'export function createElement(type, props, ...children) {',
  '  return { ownReact: true, type, props: { ...(props || {}), children } };',
  '}',
  '',
].join('\n');

const OWN_SERVER = [
  'export function renderToStaticMarkup(el) {',
  '  if (!el || el.ownReact !== true) throw new Error("rendered with another React");',
  '  const out = typeof el.type === "function" ? el.type(el.props) : el;',
  '  if (!out || out.ownReact !== true) throw new Error("a component used another React");',
  '  return "<span></span>";',
  '}',
  '',
].join('\n');

function ownReactFiles(hash: string, withServer: boolean): string[] {
  const base = `/api/ds-assets/ds1/${hash}`;
  const files: Record<string, string> = {
    [`${base}/bundle.js`]: 'import { createElement } from "./assets/react-1.js";\nexport const Chip = () => createElement("span", null, "Chip");\n',
    [`${base}/assets/react-1.js`]: OWN_REACT_CHUNK,
    [`${base}/peers/react.js`]: 'export * from "../assets/react-1.js";\n',
  };
  if (withServer) files[`${base}/peers/react-dom__server.js`] = OWN_SERVER;
  Object.assign(FILES, files);
  return Object.keys(files);
}

test("frames render with the bundle's own React, as the canvas does", async (t) => {
  const origin = await serve(t);
  const added = ownReactFiles('own1', true);
  t.after(() => added.forEach((k) => delete FILES[k]));
  const result = await renderStates({
    parsedDs: parsedDs(`${origin}/api/ds-assets/ds1/own1/bundle.js`),
    states: [
      { stateId: 's1', name: 'Default', jsx: '<Chip />' },
      { stateId: 's2', name: 'Wrapped', jsx: '<div><Chip /></div>' },
    ],
  });
  assert.equal(result.skipped, undefined);
  assert.equal(result.ok, true, JSON.stringify(result.results));
  assert.equal(result.results.length, 2);
});

test('a bundle with its own React but no server renderer is not checked, and nothing fails', async (t) => {
  const origin = await serve(t);
  const added = ownReactFiles('own2', false);
  t.after(() => added.forEach((k) => delete FILES[k]));
  const result = await renderStates({
    parsedDs: parsedDs(`${origin}/api/ds-assets/ds1/own2/bundle.js`),
    states: [{ stateId: 's1', name: 'Default', jsx: '<Chip />' }],
  });
  assert.equal(result.skipped, ownRuntimeWithoutServerRenderer('react'));
  assert.deepEqual(result.results, []);
  assert.equal(result.ok, true);
});
