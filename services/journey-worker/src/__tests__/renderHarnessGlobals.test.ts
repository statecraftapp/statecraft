import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { renderDsComponents } from '../renderHarness';

// Temporary folders made by these tests. They are removed when the file's tests end.
const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

test('a flag the bundle sets on globalThis and reads by bare name loads', async () => {
  // vue-i18n's feature flags work this way: set on `globalThis` when unset, then read bare.
  const dir = tempDir('sc-harness-globals-');
  const bundle = path.join(dir, 'bundle.js');
  writeFileSync(
    bundle,
    [
      'import { jsx } from "react/jsx-runtime";',
      'if (typeof __PROBE_FLAG__ !== "boolean") globalThis.__PROBE_FLAG__ = false;',
      'const mode = __PROBE_FLAG__ ? "on" : "off";',
      'export const Probe = () => jsx("span", { children: mode });',
      '',
    ].join('\n'),
  );
  const result = await renderDsComponents({ framework: 'react', bundleJsPath: bundle, components: [{ name: 'Probe', snippet: '<Probe />' }] });
  assert.equal(result.ok, true);
  assert.equal((globalThis as Record<string, unknown>).__PROBE_FLAG__, undefined);
});

test('a name the bundle never set still fails with the original error', async () => {
  const dir = tempDir('sc-harness-globals-');
  const bundle = path.join(dir, 'bundle.js');
  writeFileSync(
    bundle,
    [
      'import { jsx } from "react/jsx-runtime";',
      'const mode = __NEVER_SET__ ? "on" : "off";',
      'export const Probe = () => jsx("span", { children: mode });',
      '',
    ].join('\n'),
  );
  const result = await renderDsComponents({ framework: 'react', bundleJsPath: bundle, components: [{ name: 'Probe', snippet: '<Probe />' }] });
  assert.equal(result.ok, false);
  assert.match(String(result.fatal?.message), /__NEVER_SET__ is not defined/);
});

test("a module's own binding with a browser global's name loads", async () => {
  // Vue's runtime declares `const Text`, and jsdom has a global `Text`.
  const dir = tempDir('sc-harness-globals-');
  writeFileSync(path.join(dir, 'chunk.js'), 'export const Text = Symbol.for("v-txt");\nexport const Node = 1;\n');
  const bundle = path.join(dir, 'bundle.js');
  writeFileSync(
    bundle,
    [
      'import { jsx } from "react/jsx-runtime";',
      'import { Text } from "./chunk.js";',
      'export const Probe = () => jsx("span", { children: String(Text.description) });',
      '',
    ].join('\n'),
  );
  const result = await renderDsComponents({ framework: 'react', bundleJsPath: bundle, components: [{ name: 'Probe', snippet: '<Probe />' }] });
  assert.equal(result.ok, true, JSON.stringify(result.fatal ?? result.results));
});

test('a bundle that reads the text encoders from globalThis loads', async () => {
  // @bufbuild/protobuf, used by Memos, throws "encoding API missing" without them.
  const dir = tempDir('sc-harness-globals-');
  const bundle = path.join(dir, 'bundle.js');
  writeFileSync(
    bundle,
    [
      'import { jsx } from "react/jsx-runtime";',
      'const g = globalThis;',
      'if (!g.TextEncoder || !g.TextDecoder) throw new Error("encoding API missing");',
      'const text = new g.TextDecoder("utf-8", { ignoreBOM: true }).decode(new g.TextEncoder().encode("Café"));',
      'export const Probe = () => jsx("span", { children: text });',
      '',
    ].join('\n'),
  );
  const result = await renderDsComponents({ framework: 'react', bundleJsPath: bundle, components: [{ name: 'Probe', snippet: '<Probe />' }] });
  assert.equal(result.ok, true, String(result.fatal?.message));
});
