import assert from 'node:assert/strict'
import test from 'node:test'
import { runButtonState } from '../setupCommandButton'

const run = (state: 'running' | 'succeeded' | 'failed') => ({ runId: 'r1', state, output: [] })

test('the Run button is ready before the command runs', () => {
  assert.equal(runButtonState(null, false), 'ready')
})

test('the Run button shows Running while the command starts or runs', () => {
  assert.equal(runButtonState(null, true), 'running')
  assert.equal(runButtonState(run('running'), false), 'running')
})

test('the Run button does not come back after the command succeeds', () => {
  // The status refreshes about 1 second later. Until then the panel stays.
  assert.equal(runButtonState(run('succeeded'), false), 'hidden')
})

test('the Run button comes back after the command fails, to try again', () => {
  assert.equal(runButtonState(run('failed'), false), 'ready')
})
