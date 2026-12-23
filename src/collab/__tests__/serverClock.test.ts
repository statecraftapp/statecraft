import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { serverNow, setServerTime } from '../serverClock'

test('corrects for a clock that differs from the server', () => {
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  try {
    assert.equal(serverNow(), 1_000_000)
    // The reply took 200 ms, and this clock is 1 hour fast.
    mock.timers.tick(200)
    setServerTime(1_000_100 - 3_600_000, 1_000_000)
    assert.equal(serverNow(), 1_000_200 - 3_600_000)
    mock.timers.tick(5_000)
    assert.equal(serverNow(), 1_005_200 - 3_600_000)
  } finally {
    mock.timers.reset()
  }
})
