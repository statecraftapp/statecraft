import assert from 'node:assert/strict'
import test from 'node:test'
import { initialSlug } from '../manifestSlug'

test('the name comes from slug: in statecraft.yaml, trimmed', async () => {
  const read = async (p: string) => (p === '/r/vben/statecraft.yaml' ? ' vben-shadcn-ui ' : null)
  assert.deepEqual(await initialSlug('/r/vben/statecraft.yaml', read), { slug: 'vben-shadcn-ui', error: null })
})

test('a manifest with no slug gives an empty name and no error', async () => {
  assert.deepEqual(await initialSlug('/r/client/statecraft.yaml', async () => null), { slug: '', error: null })
  assert.deepEqual(await initialSlug('/r/client/statecraft.yaml', async () => '  '), { slug: '', error: null })
})

test('a manifest that cannot be read gives the reason', async () => {
  const read = async () => {
    throw new Error('invalid YAML at line 3')
  }
  assert.deepEqual(await initialSlug('/r/statecraft.yaml', read), {
    slug: '',
    error: 'Statecraft cannot read /r/statecraft.yaml: invalid YAML at line 3',
  })
})
