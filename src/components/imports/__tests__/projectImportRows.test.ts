import assert from 'node:assert/strict'
import test from 'node:test'
import { projectImportRows } from '../projectImportRows'

test('the Import menu always offers to trace a page', () => {
  for (const figma of [true, false, undefined]) {
    const trace = projectImportRows(figma).find((r) => r.key === 'trace')
    assert.deepEqual(trace, {
      key: 'trace',
      label: 'Trace a page',
      status: 'Rebuild a live web page as a frame in your design system',
    })
  }
})

test('Figma shows only once the server says it has a Figma app', () => {
  assert.deepEqual(projectImportRows(true).map((r) => r.key), ['figma', 'trace', 'folder'])
  assert.deepEqual(projectImportRows(false).map((r) => r.key), ['trace', 'folder'])
  assert.deepEqual(projectImportRows(undefined).map((r) => r.key), ['trace', 'folder'])
})
