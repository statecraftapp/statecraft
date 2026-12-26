/**
 * Split an array into consecutive chunks of at most `size` items.
 * Used to fan large `getBytes` ID lists across bounded backend queries.
 */
export function chunk<T>(arr: readonly T[], size: number): T[][] {
  if (size <= 0) throw new Error('chunk size must be positive');
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

/** Update IDs fetched per `getBytes` call to keep each response bounded. */
export const YJS_BYTES_CHUNK_SIZE = 8;
