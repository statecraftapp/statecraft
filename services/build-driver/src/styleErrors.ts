// Name a `build.styles` entry that a plugin was meant to supply, when the build cannot find it.

import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * A `build.styles` entry that is not a file, named in a failure to resolve
 * it. Such an entry, like UnoCSS's `uno.css`, comes from a plugin.
 */
export function unresolvedStyle(message: string, entries: string[]): string | null {
  if (!/resolve|not found|cannot find|can't find/i.test(message)) return null;
  for (const entry of entries) {
    if (path.isAbsolute(entry) && existsSync(entry)) continue;
    const name = path.basename(entry);
    if (message.includes(name)) return name;
  }
  return null;
}
