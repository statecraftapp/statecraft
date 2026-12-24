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
    backendDir: path.join(dataDir, 'backend'),
    sqlite: path.join(dataDir, 'backend', 'statecraft.sqlite3'),
    // Left by version 1. Version 2 never opens or deletes it.
    sqliteV1: path.join(dataDir, 'backend', 'backend_local_backend.sqlite3'),
    storage: path.join(dataDir, 'backend', 'storage'),
    binDir: path.join(dataDir, 'bin'),
    logs: path.join(dataDir, 'logs'),
    // Repos the worker keeps to run design systems' dev servers. On the data
    // volume, so the dev servers come back after a restart or redeploy.
    hosted: path.join(dataDir, 'hosted'),
    // The worker's kept repository clones and design-system build output.
    // Each stack has its own, so a Local stack and a team server on the same
    // machine never share clones.
    cache: path.join(dataDir, 'cache'),
    // Team server only. The worker's temp folder, emptied on start. Builds
    // cannot reach it, as they could a folder in the system's temp folder.
    tmp: path.join(dataDir, 'tmp'),
    // Team server only. The build accounts' folders, and the folder for the
    // socket the worker asks for builds on.
    build: path.join(dataDir, 'build'),
    buildSocketDir: path.join(dataDir, 'build-socket'),
  };
}

/**
 * The folders in the data directory the worker writes to. On a team server
 * the worker runs as its own user, so the stack gives these to that user.
 */
export function workerDirs(p) {
  return [p.hosted, p.cache];
}

/** The worker's folder variables, the same in Local mode and on a team server. */
export function workerDirEnv(p) {
  return { STATECRAFT_HOSTED_DIR: p.hosted, STATECRAFT_CACHE_DIR: p.cache };
}

export function platformKey() {
  return `${process.platform}-${process.arch}`;
}
