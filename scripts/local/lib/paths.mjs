import os from 'node:os';
import path from 'node:path';

// Everything the local stack owns lives under one directory, beside the
// daemon's own state (`~/.statecraft/`), so deleting it is a full reset.
export function defaultDataDir() {
  return path.join(os.homedir(), '.statecraft', 'local');
}

export function layout(dataDir) {
  return {
    dataDir,
    secrets: path.join(dataDir, 'secrets.json'),
    state: path.join(dataDir, 'stack.json'),
    convexDir: path.join(dataDir, 'convex'),
    sqlite: path.join(dataDir, 'convex', 'convex_local_backend.sqlite3'),
    storage: path.join(dataDir, 'convex', 'storage'),
    binDir: path.join(dataDir, 'bin'),
    logs: path.join(dataDir, 'logs'),
    // Repos the worker keeps to run design systems' dev servers. On the data
    // volume, so the dev servers come back after a restart or redeploy.
    hosted: path.join(dataDir, 'hosted'),
    // The worker's kept repository clones and design-system build output.
    cache: path.join(dataDir, 'cache'),
  };
}

export function platformKey() {
  return `${process.platform}-${process.arch}`;
}
