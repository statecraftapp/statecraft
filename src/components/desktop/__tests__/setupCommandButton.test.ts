import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CANCELLED_MESSAGE,
  RUN_LOST_MESSAGE,
  afterPoll,
  canCancel,
  lastRunStorageKey,
  restoredRun,
  runButtonState,
  setupCommandFinishedText,
  setupCommandPanelKey,
  verifySetupCommandText,
} from '../setupCommandButton'

const run = (state: 'running' | 'succeeded' | 'failed' | 'cancelled') => ({ runId: 'r1', state, output: [] })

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

test('Cancel shows only while the command runs', () => {
  assert.equal(canCancel(null), false)
  assert.equal(canCancel(run('running')), true)
  assert.equal(canCancel(run('succeeded')), false)
  assert.equal(canCancel(run('failed')), false)
  assert.equal(canCancel(run('cancelled')), false)
})

test('a cancelled command says Cancelled and offers the command again', () => {
  assert.deepEqual(afterPoll(run('cancelled')), { kind: 'finished', run: run('cancelled') })
  assert.equal(runButtonState(run('cancelled'), false), 'ready')
  assert.equal(CANCELLED_MESSAGE, 'Cancelled.')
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

test('a command export verify needs names the folder in the repository', () => {
  const reason = 'pnpm runs through Corepack, and Corepack is not installed.'
  assert.equal(
    verifySetupCommandText({ reason, folder: '.' }),
    `${reason} Statecraft does not run it. Run it on the computer that runs the Statecraft worker, in the repository's root folder. Then ask the agent to verify again.`,
  )
  assert.match(verifySetupCommandText({ reason }), /in the repository's root folder\./)
  assert.match(verifySetupCommandText({ reason, folder: 'packages/app' }), /in the folder packages\/app of the repository\./)
})

test('the finished text names the button that builds again', () => {
  assert.equal(setupCommandFinishedText(false, false), 'The command finished. Statecraft is building again.')
  assert.equal(setupCommandFinishedText(true, true), 'The command finished. Select Retry to build and publish again.')
  assert.equal(setupCommandFinishedText(true, false), 'The command finished. Start the import again to build with it.')
})

test('a panel loaded while its command runs shows Running and Cancel', () => {
  const running = { runId: 'r1', state: 'running' as const, output: ['resolving'], error: null }
  const restored = restoredRun(running, undefined)
  assert.deepEqual(restored, { kind: 'running', run: running })
  if (restored.kind !== 'running') return
  assert.equal(runButtonState(restored.run, false), 'running')
  assert.equal(canCancel(restored.run), true)
})

test('a panel loaded after its run ended shows how it ended, or that it was lost', () => {
  const failed = { runId: 'r1', state: 'failed' as const, output: [], error: 'exit 1' }
  assert.deepEqual(restoredRun(null, failed), { kind: 'finished', run: failed })
  // The stack restarted, so it no longer knows the run.
  assert.deepEqual(restoredRun(null, null), { kind: 'lost' })
  // This tab started nothing.
  assert.deepEqual(restoredRun(null, undefined), { kind: 'none' })
  assert.equal(
    lastRunStorageKey({ command: 'npm install', cwd: '/r' }),
    'statecraft.setupCommandRun:npm install\n/r',
  )
})
