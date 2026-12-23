import assert from 'node:assert/strict'
import test from 'node:test'
import { ciPublishCommand } from '../ciPublishCommand'

test('the CI publish command passes the required --manifest flag', () => {
  const command = ciPublishCommand('https://editor.example.com')
  assert.match(command, /^statecraft design-system publish /)
  assert.match(command, /--manifest statecraft\.yaml/)
  assert.match(command, /--server https:\/\/editor\.example\.com$/)
})

test('the CI publish command leaves the token to STATECRAFT_TOKEN', () => {
  assert.doesNotMatch(ciPublishCommand('https://editor.example.com'), /--token/)
})
