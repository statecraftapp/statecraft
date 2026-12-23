// Statecraft build driver.
//
// The daemon runs this with Node and passes the path of a `DriverInput` JSON
// file as the first argument.
// The driver builds the design system with the user's own bundler and prints
// one line of JSON, a `DriverResult`, as the last line of stdout. Build logs go
// to stderr.
//
// Exit codes: 0 when the build succeeds, 1 when it fails.

import { readFileSync, rmSync } from 'node:fs';
import { failureResult, takeWarnings, userPluginNames, warn } from './failure';
import { buildWithVite } from './adapters/vite';
import { buildWithWebpack } from './adapters/webpack';
import { buildWithAstro, serveWithAstro } from './adapters/astro';
import { buildWithNuxt, serveWithNuxt } from './adapters/nuxt';
import { buildWithRollup, serveWithRollup } from './adapters/rollup';
import { buildWithTsdown, serveWithTsdown } from './adapters/tsdown';
import { buildWithTsup, serveWithTsup } from './adapters/tsup';
import { serveWithWebpack } from './serveWebpack';
import { registerServeReadyHook, SERVE_WARNING_PREFIX, serveWithVite, type ServeInput } from './serve';
import { watchServeRepoWrites, type ServeRepoWriteWatcher } from './repoWrites';
import path from 'node:path';
import { tailwindWarning } from './tailwindCheck';
import { checkClassScanner, classScannerNotes } from './frameSources';
import { bundlerCommand, commandLineWarning, setCommandLine, type CommandLine } from './commandLine';
import { DriverError, type BundlerId, type DriverInput, type DriverResult, type DriverSuccess } from './types';
import { EXCLUDED_SETTINGS_MODE, printExcludedSettings } from './excludedSettings';
import { withRealFolders } from './entry';
import { PACKAGE_EXPORTS_FILE } from './packageExports';

const RESULT_PREFIX = 'STATECRAFT_BUILD_RESULT ';

let commandLine: CommandLine | null = null;
let serveRepoWrites: ServeRepoWriteWatcher | null = null;

/** The suggestion, with a line naming repo files that read the command line. */
function withArgvNote(suggestion: string | undefined): string | undefined {
  const warning = commandLine ? commandLineWarning(commandLine.stop(), commandLine.shown) : null;
  if (!warning) return suggestion;
  return suggestion ? `${suggestion}\n\n${warning.message}` : warning.message;
}

async function main(): Promise<DriverResult> {
  // The daemon passes the path of a JSON file. Without one, read stdin.
  const inputPath = process.argv[2];
  const mode = process.argv[3];
  const input = withRealFolders(JSON.parse(readFileSync(inputPath ?? 0, 'utf8')) as DriverInput);
  styles = input.styles ?? [];
  // Logs from the user's bundler must not mix with the result line.
  console.log = console.error;
  console.info = console.error;
  const bundler = input.bundler;
  const serve = mode === 'serve';
  commandLine = setCommandLine(
    bundlerCommand(mode === EXCLUDED_SETTINGS_MODE ? 'vite' : bundler, serve, input),
    input.bundlerArgs ?? [],
    input.configRoot,
    input.repoRoot,
  );
  if (mode === EXCLUDED_SETTINGS_MODE) return printExcludedSettings(input);
  if (serve) {
    // Exit if the parent closes stdin before the server reaches ready and
    // installs its own shutdown listener.
    let serverReady = false;
    const earlyStdinStop = () => {
      if (!serverReady) process.exit(0);
    };
    process.stdin.on('end', earlyStdinStop);
    process.stdin.resume();

    serveRepoWrites = watchServeRepoWrites(input, (warning) => {
      process.stdout.write(`\n${SERVE_WARNING_PREFIX}${JSON.stringify(warning)}\n`);
    });
    registerServeReadyHook(() => {
      serverReady = true;
      process.stdin.off('end', earlyStdinStop);
      const extra = [];
      const argvWarning = commandLine ? commandLineWarning(commandLine.stop(), commandLine.shown) : null;
      if (argvWarning) extra.push(argvWarning);
      const repoWriteWarning = serveRepoWrites?.takeInitialWarning();
      if (repoWriteWarning) extra.push(repoWriteWarning);
      return extra;
    });
    if (bundler === 'vite') await serveWithVite(input as ServeInput);
    else if (bundler === 'rollup') await serveWithRollup(input as ServeInput);
    else if (bundler === 'tsup') await serveWithTsup(input as ServeInput);
    else if (bundler === 'tsdown') await serveWithTsdown(input as ServeInput);
    else if (bundler === 'nuxt') await serveWithNuxt(input as ServeInput);
    else if (bundler === 'astro') await serveWithAstro(input as ServeInput);
    else await serveWithWebpack(input as ServeInput, bundler);
    // The server keeps running. The result line is not used in this mode.
    return new Promise<DriverResult>(() => {});
  }
  checkClassScanner(input.classScanner, input.styles);
  // Record what the repo's plugins write during the build, such as a zip of
  // the output. Each write reaches the daemon's folder watcher as a change.
  const buildWrites = watchServeRepoWrites(input, () => {});
  let result: DriverSuccess;
  try {
    result = await build(input, bundler);
  } finally {
    buildWrites.stop();
  }
  result.repoWrites = buildWrites.absolutePaths();
  const argvWarning = commandLineWarning(commandLine.stop(), commandLine.shown);
  if (argvWarning) result.warnings.push(argvWarning);
  result.notes.push(...classScannerNotes(input.classScanner));
  const warning = tailwindWarning(path.join(input.scratch, 'dist'), bundler);
  if (warning) result.warnings.push(warning);
  return result;
}

async function build(input: DriverInput, bundler: BundlerId): Promise<DriverSuccess> {
  // Remove any stale export record from an earlier build with another bundler.
  rmSync(path.join(input.scratch, PACKAGE_EXPORTS_FILE), { force: true });
  switch (bundler) {
    case 'vite':
      return buildWithVite(input);
    case 'rollup':
      return buildWithRollup(input);
    case 'tsup':
      return buildWithTsup(input);
    case 'tsdown':
      return buildWithTsdown(input);
    case 'nuxt':
      return buildWithNuxt(input);
    case 'astro':
      return buildWithAstro(input);
    case 'webpack':
    case 'rspack':
    case 'rsbuild':
    case 'nextjs':
      return buildWithWebpack(input, bundler);
    default:
      throw new DriverError('Unsupported bundler', `\`${bundler}\` is not supported yet.`);
  }
}

/** The manifest's `build.styles`, kept for error messages. */
let styles: string[] = [];

function emit(result: DriverResult, code: number): void {
  // Exit only after the pipe has taken the line, or the daemon can miss it.
  process.stdout.write(`\n${RESULT_PREFIX}${JSON.stringify(result)}\n`, () => process.exit(code));
}

main().then(
  (result) => {
    if (result.ok) {
      result.warnings.unshift(...takeWarnings());
      result.plugins ??= userPluginNames();
    }
    emit(result, 0);
  },
  (err: unknown) => {
    const repoWriteWarning = serveRepoWrites?.takeInitialWarning();
    serveRepoWrites?.stop();
    if (repoWriteWarning) warn(repoWriteWarning);
    if (!(err instanceof DriverError)) console.error((err as Error)?.stack ?? String(err));
    emit(failureResult(err, { styles, withNote: withArgvNote }), 1);
  },
);
