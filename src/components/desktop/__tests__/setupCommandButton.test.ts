import assert from 'node:assert/strict'
import test from 'node:test'
import { RUN_LOST_MESSAGE, afterPoll, runButtonState, setupCommandPanelKey } from '../setupCommandButton'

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

test('a run lost to a restart stops waiting and offers the command again', () => {
  // The desktop app keeps runs in memory, so after a restart the poll gets null.
  const outcome = afterPoll(null)
  assert.deepEqual(outcome, { kind: 'lost' })
  // The panel clears its run, so the button is ready, and says the run was lost.
  assert.equal(runButtonState(null, false), 'ready')
  assert.match(RUN_LOST_MESSAGE, /restarted before the command finished/)
})

test('a second command for the same design system gets a new panel', () => {
  // After `nvm install 20` succeeds, the rebuild can fail again and offer
  // `pnpm install`. A new key mounts a new panel, with no run and a Run button.
  const first = setupCommandPanelKey({ command: 'nvm install 20', cwd: '/Users/sam/acme-ui' })
  const second = setupCommandPanelKey({ command: 'pnpm install', cwd: '/Users/sam/acme-ui' })
  const otherFolder = setupCommandPanelKey({ command: 'pnpm install', cwd: '/Users/sam/acme-ui/packages/ui' })
  assert.notEqual(first, second)
  assert.notEqual(second, otherFolder)
  assert.equal(second, setupCommandPanelKey({ command: 'pnpm install', cwd: '/Users/sam/acme-ui' }))
})

test('a poll follows a run until it ends', () => {
  assert.deepEqual(afterPoll(run('running')), { kind: 'running', run: run('running') })
  assert.deepEqual(afterPoll(run('succeeded')), { kind: 'finished', run: run('succeeded') })
  assert.deepEqual(afterPoll(run('failed')), { kind: 'finished', run: run('failed') })
})
