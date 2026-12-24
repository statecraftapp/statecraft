/**
 * Cheap, stable content hash for snapshot bodies (cyrb53). Stored in the synced
 * Y.Doc so version dedupe and the lazy migration can tell whether two snapshots
 * are byte-identical without fetching the externalized body from Backend.
 *
 * Not cryptographic. A collision would at worst dedupe two near-identical
 * "before" restore points, which is harmless. Pure function (no Backend/DOM), so
 * it is safe to call from the cross-origin canvas iframe.
 */
export function hashSnapshotData(json: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < json.length; i++) {
    const ch = json.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}
