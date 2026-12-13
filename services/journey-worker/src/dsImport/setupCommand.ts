// A command a failed build offers the user to run, such as the folder's
// install command (`daemon/core/src/setup_command.rs`). The CLI puts it on
// the status JSON's `error.command`. The worker never runs it. It records it
// on the run, and the run page shows it with a button in Local mode.

import { promises as fs } from 'node:fs';
import path from 'node:path';

export interface OfferedSetupCommand {
  command: string;
  cwd: string;
  reason: string;
  source: 'installCommand' | 'packageManager' | 'nodeVersionManager' | 'corepack';
}

const SOURCES = new Set(['installCommand', 'packageManager', 'nodeVersionManager', 'corepack']);

/** The offered command on a CLI error, or undefined when it has none or the
 * shape is wrong. */
export function offeredSetupCommand(error: unknown): OfferedSetupCommand | undefined {
  const raw = (error as { command?: unknown } | null | undefined)?.command;
  if (!raw || typeof raw !== 'object') return undefined;
  const { command, cwd, reason, source } = raw as Record<string, unknown>;
  if (
    typeof command !== 'string' ||
    !command.trim() ||
    typeof cwd !== 'string' ||
    !cwd.trim() ||
    typeof reason !== 'string' ||
    typeof source !== 'string' ||
    !SOURCES.has(source)
  ) {
    return undefined;
  }
  return { command, cwd, reason, source: source as OfferedSetupCommand['source'] };
}

/**
 * The manifest a folder import keeps in its build folder when its build stops
 * with a command to run. The daemon checks the command against this file
 * before it runs it, since the design system is not registered yet. The same
 * name as `IMPORT_SETUP_MANIFEST` in `daemon/core/src/setup_command.rs`, and
 * `buildDir` is `<cache>/ds-build/<runId>` (see `localBuildDir`).
 */
export const IMPORT_SETUP_MANIFEST = 'setup-manifest.yaml';

/** Keep a copy of the manifest the build used, for the daemon to check the
 * offered command against. */
export async function keepSetupManifest(buildDir: string, manifestPath: string): Promise<void> {
  await fs.copyFile(manifestPath, path.join(buildDir, IMPORT_SETUP_MANIFEST));
}

/** The command a CLI error offers, with the build's manifest kept beside it.
 * The command is returned even if the copy fails: the page still shows it,
 * and the daemon then refuses to run it. */
export async function keepOfferedCommand(
  buildDir: string,
  manifestPath: string,
  error: unknown,
): Promise<OfferedSetupCommand | undefined> {
  const command = offeredSetupCommand(error);
  if (!command) return undefined;
  await keepSetupManifest(buildDir, manifestPath).catch(() => undefined);
  return command;
}
