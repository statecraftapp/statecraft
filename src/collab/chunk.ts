/**
 * Split an array into consecutive chunks of at most `size` items.
 *
 * Used to fan a large `getBytes` id list out across multiple Backend queries.
 * Each `yjsUpdates` row's `bytes` is <= ~1 MB (Backend per-document limit), so
 * a chunk of ~8 ids stays well under Backend's 16 MB per-query read budget.
 * A single all-at-once fetch on a heavily-edited project would otherwise throw
 * "Too many bytes read in a single function execution".
 */
export function chunk<T>(arr: readonly T[], size: number): T[][] {
  if (size <= 0) throw new Error('chunk size must be positive');
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

/** Ids per `getBytes` call. ~8 * <=1 MB ≈ <=8 MB, safely under the 16 MB cap. */
export const YJS_BYTES_CHUNK_SIZE = 8;
