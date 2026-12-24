// The name the connect dialog starts with: the `slug:` that statecraft.yaml
// declares. The folder name is never used, since it often differs from the
// design system's name (`client` for `librechat-client`).

export interface InitialSlug {
  /** The declared slug, or an empty string when there is none. */
  slug: string
  /** Why the manifest could not be read, for the field's error. */
  error: string | null
}

/**
 * The declared slug. When the manifest cannot be read, the slug is empty and
 * `error` says why, so the user can fix the file before registering it.
 */
export async function initialSlug(
  manifestPath: string,
  read: (manifestPath: string) => Promise<string | null>,
): Promise<InitialSlug> {
  try {
    return { slug: (await read(manifestPath))?.trim() ?? '', error: null }
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e)
    return { slug: '', error: `Statecraft cannot read ${manifestPath}: ${reason}` }
  }
}
