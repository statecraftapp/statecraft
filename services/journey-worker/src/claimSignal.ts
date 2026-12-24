// Wakes the claim loop when the run queue changes.
//
// The worker subscribes to `workerClaims.nextClaimable` over a Backend
// WebSocket. Backend pushes a new value whenever the next claimable run
// changes, and the claim loop then claims at once. The loop also wakes when a
// run finishes, and on a slow fallback timer in case the subscription drops.

import { BackendClient } from '../../../server/runtime/browserClient.js';
import WebSocket from 'ws';
import { api } from '../../../backend/_generated/api.js';
import { log } from './log.js';
import { describeError } from './errors.js';

/**
 * A one-slot wake signal. `wait` resolves after `ms`, or as soon as `wake` is
 * called. A `wake` with nobody waiting is kept, so the next `wait` returns at
 * once and a change that lands mid-claim is not missed.
 */
export class Wakeup {
  private pending = false;
  private release: (() => void) | null = null;

  wake(): void {
    if (this.release) {
      const release = this.release;
      this.release = null;
      release();
    } else {
      this.pending = true;
    }
  }

  wait(ms: number): Promise<void> {
    if (this.pending) {
      this.pending = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.release = null;
        resolve();
      }, ms);
      this.release = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
}

/**
 * Subscribe to the run queue and call `onChange` each time the next
 * claimable run changes. Returns a function that closes the subscription.
 */
export function subscribeToQueue(
  backendUrl: string,
  serviceToken: string,
  onChange: () => void,
): () => Promise<void> {
  const client = new BackendClient(backendUrl, {
    webSocketConstructor: WebSocket as unknown as typeof globalThis.WebSocket,
  });
  client.onUpdate(
    api.workerClaims.nextClaimable,
    { serviceToken },
    () => onChange(),
    (err) => log.warn('queue subscription error', { error: describeError(err) }),
  );
  return () => client.close();
}
