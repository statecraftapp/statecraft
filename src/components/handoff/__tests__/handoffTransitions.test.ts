import assert from 'node:assert/strict'
import test from 'node:test'
import { handoffTransitionLines } from '../handoffTransitions'

const PROJECT = {
  states: [
    { id: 'cart', name: 'Cart' },
    { id: 'checkout', name: 'Checkout' },
    { id: 'done', name: '' },
  ],
  transitions: [
    { fromStateId: 'cart', toStateId: 'checkout', label: 'Pay' },
    { fromStateId: 'checkout', toStateId: 'done', label: '  ' },
  ],
}

test('the handoff task lists each transition by state name and label', () => {
  assert.deepEqual(handoffTransitionLines(PROJECT), ['Cart -> Checkout, "Pay"', 'Checkout -> done'])
})

test('with selected states, the task lists only transitions that start from them', () => {
  assert.deepEqual(handoffTransitionLines(PROJECT, ['checkout']), ['Checkout -> done'])
  assert.deepEqual(handoffTransitionLines(PROJECT, []), handoffTransitionLines(PROJECT))
})

test('a journey with no transitions gives an empty list', () => {
  assert.deepEqual(handoffTransitionLines({ states: PROJECT.states, transitions: [] }), [])
})
