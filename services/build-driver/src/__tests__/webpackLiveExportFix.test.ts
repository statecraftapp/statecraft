import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixLiveExportTags } from '../adapters/webpackLiveExportFix';

class FakeParser {
  static VariableInfoFlags = { Normal: 0b010 };
  calls: { name: string; flags: number | undefined }[] = [];
  tagVariable(name: string, _tag: unknown, _data?: unknown, flags?: number) {
    this.calls.push({ name, flags });
  }
}

test('a live-export tag marks the name as declared', () => {
  const parser = new FakeParser();
  fixLiveExportTags(parser as any);
  parser.tagVariable('_', Symbol('live export'), {});
  assert.deepEqual(parser.calls, [{ name: '_', flags: 0b010 }]);
});

test('other tags and explicit flags are left alone', () => {
  const parser = new FakeParser();
  fixLiveExportTags(parser as any);
  parser.tagVariable('a', Symbol('harmony import'), {});
  parser.tagVariable('b', Symbol('live export'), {}, 0b100);
  assert.deepEqual(parser.calls, [
    { name: 'a', flags: undefined },
    { name: 'b', flags: 0b100 },
  ]);
});

test('a parser is wrapped once', () => {
  const parser = new FakeParser();
  fixLiveExportTags(parser as any);
  const wrapped = parser.tagVariable;
  fixLiveExportTags(parser as any);
  assert.equal(parser.tagVariable, wrapped);
});
