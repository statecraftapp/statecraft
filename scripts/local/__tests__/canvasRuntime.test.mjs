import assert from 'node:assert/strict';
import test from 'node:test';
import { transform } from 'sucrase';
import { canvasRuntimeVirtualEntries } from '../../../vite.canvas-runtime.config.ts';

test('canvas runtime virtual entry builds react-live with production Sucrase JSX transform', () => {
  const plugin = canvasRuntimeVirtualEntries();
  const reactLiveId = plugin.resolveId('virtual:statecraft-react-live');
  assert.ok(reactLiveId, 'virtual:statecraft-react-live resolves');
  assert.equal(plugin.resolveId('other-module'), null);

  const source = plugin.load(reactLiveId);
  assert.ok(source, 'virtual:statecraft-react-live loads source');
  assert.match(source, /production:\s*true/, 'Sucrase runs with production: true');

  // Verify the exact Sucrase options emit production React.createElement without __self/__source.
  const out = transform('<Badge>Draft</Badge>', {
    transforms: ['jsx', 'typescript'],
    production: true,
  }).code;
  assert.match(out, /React\.createElement\(Badge/);
  assert.doesNotMatch(out, /__self|__source/);
});

