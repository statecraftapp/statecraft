// The name the connect dialog starts with: the `slug:` that statecraft.yaml
// declares. The folder name is never used, since it often differs from the
// design system's name (`client` for `librechat-client`).

/** The declared slug, or an empty string when there is none or the manifest
 * cannot be read. The user then types a name. */
export async function initialSlug(
  manifestPath: string,
  read: (manifestPath: string) => Promise<string | null>,
): Promise<string> {
  try {
    return (await read(manifestPath))?.trim() ?? ''
  } catch {
    return ''
  }
}
