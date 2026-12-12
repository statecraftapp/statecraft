// Statecraft build driver.
//
// The daemon runs this with Node and passes the path of a `DriverInput` JSON
// file as the first argument.
// The driver builds the design system with the user's own bundler and prints
// one line of JSON, a `DriverResult`, as the last line of stdout. Build logs go
// to stderr.
//
// Exit codes: 0 when the build succeeds, 1 when it fails.

import { readFileSync } from 'node:fs';
import { unresolvedStyle } from './styleErrors';
import { buildWithVite } from './adapters/vite';
import { buildWithWebpack } from './adapters/webpack';
import { buildWithAstro, serveWithAstro } from './adapters/astro';
import { buildWithNuxt, serveWithNuxt } from './adapters/nuxt';
import { buildWithRollup, serveWithRollup } from './adapters/rollup';
import { buildWithTsdown, serveWithTsdown } from './adapters/tsdown';
import { buildWithTsup, serveWithTsup } from './adapters/tsup';
import { serveWithWebpack } from './serveWebpack';
import { serveWithVite, type ServeInput } from './serve';
import path from 'node:path';
import { tailwindWarning } from './tailwindCheck';
import { checkClassScanner, classScannerNotes } from './frameSources';
import { bundlerCommand, commandLineWarning, setCommandLine, type CommandLine } from './commandLine';
import { DriverError, type BundlerId, type DriverInput, type DriverResult, type DriverSuccess } from './types';
import { EXCLUDED_SETTINGS_MODE, printExcludedSettings } from './excludedSettings';

const RESULT_PREFIX = 'STATECRAFT_BUILD_RESULT ';

let commandLine: CommandLine | null = null;

/** The suggestion, with a line naming repo files that read the command line. */
function withArgvNote(suggestion: string | undefined): string | undefined {
  const warning = commandLine ? commandLineWarning(commandLine.stop(), commandLine.shown) : null;
  if (!warning) return suggestion;
  return suggestion ? `${suggestion}\n\n${warning.message}` : warning.message;
}

async function main(): Promise<DriverResult> {
  // The daemon passes the path of a JSON file. Without one, read stdin.
  const inputPath = process.argv[2];
  const input = JSON.parse(readFileSync(inputPath ?? 0, 'utf8')) as DriverInput;
  styles = input.styles ?? [];
  // Logs from the user's bundler must not mix with the result line.
  console.log = console.error;
  console.info = console.error;
  if (process.argv[3] === EXCLUDED_SETTINGS_MODE) return printExcludedSettings(input);
  const bundler = input.bundler;
  const serve = process.argv[3] === 'serve';
  commandLine = setCommandLine(bundlerCommand(bundler, serve, input), input.bundlerArgs ?? [], input.configRoot, input.repoRoot);
  if (serve) {
    // Reads are reported by builds only. A server runs until stopped.
    commandLine.stop();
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
  const result = await build(input, bundler);
  const argvWarning = commandLineWarning(commandLine.stop(), commandLine.shown);
  if (argvWarning) result.warnings.push(argvWarning);
  result.notes.push(...classScannerNotes(input.classScanner));
  const warning = tailwindWarning(path.join(input.scratch, 'dist'));
  if (warning) result.warnings.push(warning);
  return result;
}

async function build(input: DriverInput, bundler: BundlerId): Promise<DriverSuccess> {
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

/**
 * The user's plugin that threw, if the error names one. Rollup sets `plugin` on
 * the error. Rolldown collects errors in `errors` and writes
 * `[plugin <name>]` in the message.
 */
function failingUserPlugin(err: unknown): string | null {
  const e = err as { plugin?: unknown; errors?: Array<{ plugin?: unknown }>; message?: string };
  const names = [e?.plugin, ...(e?.errors ?? []).map((x) => x?.plugin)];
  for (const m of String(e?.message ?? '').matchAll(/\[plugin ([^\]\s]+)\]/g)) names.push(m[1]);
  const own = (n: string) => n.startsWith('statecraft:') || n.startsWith('vite:') || n.startsWith('builtin:') || n.startsWith('rolldown:');
  return (names.find((n): n is string => typeof n === 'string' && !own(n)) ?? null);
}

/** The manifest's `build.styles`, kept for error messages. */
let styles: string[] = [];

function styleSuggestion(message: string): string | undefined {
  const name = unresolvedStyle(message, styles);
  if (!name) return undefined;
  return `\`${name}\` in \`build.styles\` is not a file in the repo, so a plugin in the bundler config must supply it. Check that the config loads that plugin and that \`build.pluginFilter.exclude\` in statecraft.yaml does not list it.`;
}

function emit(result: DriverResult, code: number): void {
  // Exit only after the pipe has taken the line, or the daemon can miss it.
  process.stdout.write(`\n${RESULT_PREFIX}${JSON.stringify(result)}\n`, () => process.exit(code));
}

main().then(
  (result) => emit(result, 0),
  (err: unknown) => {
    if (err instanceof DriverError) {
      emit({ ok: false, error: { title: err.title, detail: err.detail, suggestion: withArgvNote(err.suggestion ?? styleSuggestion(err.detail ?? '')) } }, 1);
    } else {
      const e = err as Error;
      console.error(e?.stack ?? String(err));
      const plugin = failingUserPlugin(err);
      emit({
        ok: false,
        error: {
          title: plugin ? `The \`${plugin}\` plugin failed` : 'Build failed',
          detail: e?.message ?? String(err),
          suggestion: withArgvNote(
            styleSuggestion(e?.message ?? String(err)) ??
              (plugin
                ? `If this plugin is only needed for the whole app, add \`${plugin}\` to \`build.pluginFilter.exclude\` in statecraft.yaml.`
                : undefined),
          ),
        },
      }, 1);
    }
  },
);
