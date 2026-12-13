import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDesignSystemYaml } from '../yamlSchema';

const parseNode = (node: string) => parseDesignSystemYaml(`source:\n  live: true\nnode: ${node}\n`);

test('a node block with only a version is accepted, to build with the Node on PATH', () => {
  for (const [written, want] of [
    ['{ version: 22.12.0 }', '22.12.0'],
    ['{ version: 22 }', '22'],
    ['{ version: "22.12" }', '22.12'],
  ]) {
    const result = parseNode(written);
    assert.ok(result.ok, written);
    if (!result.ok) continue;
    assert.deepEqual(result.data.node, { version: want }, written);
  }
});

test('a node block with a manager needs an exact version', () => {
  const ok = parseNode('{ manager: fnm, version: 22.12.0 }');
  assert.ok(ok.ok);
  const short = parseNode('{ manager: fnm, version: 22 }');
  assert.equal(short.ok, false);
  if (short.ok) return;
  assert.equal(short.errors[0]?.path, 'node.version');
});

test('a node block with a range or no version is refused', () => {
  assert.equal(parseNode('{ version: ">=22" }').ok, false);
  assert.equal(parseNode('{ manager: nvm }').ok, false);
  assert.equal(parseNode('{ manager: asdf, version: 22.12.0 }').ok, false);
});
