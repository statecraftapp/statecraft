/**
 * The command CI runs to publish a `kind: live` design system with a
 * workspace token. The CLI reads the token from `STATECRAFT_TOKEN`, and
 * `--manifest` is required.
 */
export function ciPublishCommand(serverAddress: string): string {
  return `statecraft design-system publish --manifest statecraft.yaml --server ${serverAddress}`
}
