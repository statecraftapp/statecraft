// The version of the rules that sync and the editor follow when they read and
// write a project's update log.
//
// Version 2.0.1 and earlier send no number. Their sync erases every frame when
// `_order.json` is half-written, so the server refuses them. Raise the number
// when an older app or sync could damage what this version stores. Keep it
// equal to `SYNC_VERSION` in daemon/core/src/backend_client.rs.
import { v } from '../../server/runtime/values';
import { throwAppError } from './appErrors';

export const SYNC_VERSION = 4;

/** The `Backend-Client` header that sync sends in version 2.0.1 and earlier. */
export const OLD_SYNC_CLIENT = 'rust-statecraft-0.0.1';

/** Optional, so a caller without it gets the message below and not a type error. */
export const syncVersionArg = v.optional(v.number());

export const OLD_SYNC_MESSAGE =
  'Update Statecraft on this computer. Syncing is paused. Your files have not been changed.';

export function requireSyncVersion(syncVersion: number | undefined): void {
  if (syncVersion === undefined || syncVersion < SYNC_VERSION) {
    throwAppError('PRECONDITION', { resource: 'sync', hint: 'old-version', message: OLD_SYNC_MESSAGE });
  }
}
