import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { sucraseProduction } from '../../../vite.canvas-runtime.config.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(path.join(root, 'package.json'));

test("react-live's import of sucrase goes to the production wrapper", async () => {
  const plugin = sucraseProduction();
  const reactLive = path.join(root, 'node_modules/react-live/dist/index.mjs');
  const id = await plugin.resolveId('sucrase', reactLive);
  assert.ok(id, 'react-live gets the wrapper');
  assert.equal(await plugin.resolveId('sucrase', path.join(root, 'src/x.ts')), null, 'other importers get sucrase itself');
  assert.equal(await plugin.resolveId('sucrase', undefined), null);

  // Run the wrapper against the real Sucrase.
  const source = plugin.load(id);
  const dir = fs.mkdtempSync(path.join(root, 'node_modules/.statecraft-test-'));
  try {
    const file = path.join(dir, 'wrapper.mjs');
    fs.writeFileSync(file, source.replace("from 'sucrase'", `from ${JSON.stringify(require.resolve('sucrase'))}`).replace("export * from 'sucrase'", `export * from ${JSON.stringify(require.resolve('sucrase'))}`));
    const { transform } = await import(file);
    const out = transform('<Badge>Draft</Badge>', { transforms: ['jsx', 'imports'] }).code;
    assert.match(out, /React\.createElement\(Badge/);
    assert.doesNotMatch(out, /__self|__source/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
