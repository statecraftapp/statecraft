import assert from 'node:assert/strict';
import { test } from 'node:test';
import { vueFlagDefaults, vueFlagsRollupPlugin } from '../vueFlags';

test("Vue's flags are defined for Vue design systems only", () => {
  assert.deepEqual(vueFlagDefaults({ framework: 'react', defines: [] }), {});
  assert.equal(vueFlagDefaults({ framework: 'vue', defines: [] }).__VUE_PROD_DEVTOOLS__, 'false');
});

test("a manifest define replaces Statecraft's value", () => {
  const flags = vueFlagDefaults({ framework: 'vue', defines: [['__VUE_OPTIONS_API__', 'false']] });
  assert.equal('__VUE_OPTIONS_API__' in flags, false);
});

test('the Rollup plugin replaces only whole flag names', () => {
  const plugin = vueFlagsRollupPlugin({ __VUE_PROD_DEVTOOLS__: 'false' });
  const out = plugin.transform('if (__VUE_PROD_DEVTOOLS__) x.__VUE_PROD_DEVTOOLS__ = 1;', '/a.js');
  assert.equal(out?.code, 'if (false) x.__VUE_PROD_DEVTOOLS__ = 1;');
  assert.equal(plugin.transform('a', '/a.css'), null);
});
