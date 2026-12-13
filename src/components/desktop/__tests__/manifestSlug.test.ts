import assert from 'node:assert/strict'
import test from 'node:test'
import { initialSlug } from '../manifestSlug'

test('the name comes from slug: in statecraft.yaml', async () => {
  const read = async (p: string) => (p === '/r/vben/statecraft.yaml' ? 'vben-shadcn-ui' : null)
  assert.equal(await initialSlug('/r/vben/statecraft.yaml', read), 'vben-shadcn-ui')
})

test('the name is empty when statecraft.yaml declares no slug', async () => {
  // The folder is `client`, and that must not become the name.
  assert.equal(await initialSlug('/r/LibreChat/client/statecraft.yaml', async () => null), '')
  assert.equal(await initialSlug('/r/client/statecraft.yaml', async () => '  '), '')
})

test('the name is empty when the manifest cannot be read', async () => {
  const read = async () => {
    throw new Error('manifest at /r/statecraft.yaml isn’t valid YAML')
  }
  assert.equal(await initialSlug('/r/statecraft.yaml', read), '')
})
