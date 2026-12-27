// Remembered local repository folder for HandoffModal.
// Lookup precedence: design system -> project -> workspace.

export interface RememberedFolderKeys {
  designSystemId?: string | null;
  projectId?: string | null;
  workspaceId?: string | null;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const KEY_PREFIX = 'statecraft:handoffFolder';

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function storageKeys(keys: RememberedFolderKeys): string[] {
  const out: string[] = [];
  if (keys.designSystemId) out.push(`${KEY_PREFIX}:ds:${keys.designSystemId}`);
  if (keys.projectId) out.push(`${KEY_PREFIX}:project:${keys.projectId}`);
  if (keys.workspaceId) out.push(`${KEY_PREFIX}:ws:${keys.workspaceId}`);
  return out;
}

/** Read the most specific remembered folder matching `ds` -> `project` -> `ws`. */
export function readRememberedFolder(
  keys: RememberedFolderKeys,
  storage: StorageLike | null = defaultStorage(),
): string | null {
  if (!storage) return null;
  for (const key of storageKeys(keys)) {
    try {
      const value = storage.getItem(key)?.trim();
      if (value) return value;
    } catch {
      // Ignore storage access errors (private browsing / sandbox).
    }
  }
  return null;
}

/** Persist `folder` across all provided scopes (`ds`, `project`, `ws`). */
export function saveRememberedFolder(
  folder: string,
  keys: RememberedFolderKeys,
  storage: StorageLike | null = defaultStorage(),
): void {
  const trimmed = folder.trim();
  if (!storage || !trimmed) return;
  for (const key of storageKeys(keys)) {
    try {
      storage.setItem(key, trimmed);
    } catch {
      // Ignore storage quota/access errors.
    }
  }
}

/** Clear remembered folder entries for all provided scopes. */
export function clearRememberedFolder(
  keys: RememberedFolderKeys,
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!storage) return;
  for (const key of storageKeys(keys)) {
    try {
      storage.removeItem(key);
    } catch {
      // Ignore storage access errors.
    }
  }
}

/** Extract the final folder name for compact labels and CTA copy (`Apply to acme-web`). */
export function folderBasename(folder: string): string {
  const normalized = folder.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) || normalized : normalized;
}

/** Shorten home-directory prefixes (`/Users/<name>` or `/home/<name>`) to `~`. */
export function compactFolderPath(folder: string): string {
  return folder.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~');
}
