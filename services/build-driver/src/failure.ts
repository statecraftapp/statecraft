// The result the driver prints when a build fails, and the warnings that go
// with it.

import { unresolvedStyle } from './styleErrors';
import { DriverError, type DriverFailure, type DriverWarning } from './types';

/**
 * Warnings found before the build finished. The driver sends them with the
 * result whether the build succeeds or fails, because a warning can name the
 * fix for the failure.
 */
const collected: DriverWarning[] = [];

/** Keep a warning for the build result, even if the build then fails. */
export function warn(warning: DriverWarning): void {
  collected.push(warning);
}

/** The collected warnings, emptying the list. */
export function takeWarnings(): DriverWarning[] {
  return collected.splice(0);
}

/**
 * Names of the plugins from the user's bundler config, once the adapter has
 * read them. `null` until then.
 */
let userPlugins: Set<string> | null = null;

/** Record the plugins from the user's config, so a failure is blamed only on one of them. */
export function setUserPlugins(names: string[]): void {
  userPlugins = new Set(names);
}

/** The plugins from the user's config, if the adapter recorded them. */
export function userPluginNames(): string[] | undefined {
  return userPlugins ? [...userPlugins] : undefined;
}

/**
 * The user's plugin that threw, if the error names one. Rollup sets `plugin`
 * on the error. Rolldown collects errors in `errors` and writes
 * `[plugin <name>]` in the message.
 *
 * Once the adapter has recorded the plugins from the user's config, only
 * those count. The bundler's own plugins, such as Vite's `vite:css` or the
 * `externalize-deps` plugin that loads a Vite config, are not the user's, and
 * a user's plugin may also be named `vite:<something>`. Before that, names
 * with Statecraft's or the bundler's own prefixes do not count.
 */
export function failingUserPlugin(err: unknown): string | null {
  const e = err as { plugin?: unknown; errors?: Array<{ plugin?: unknown }>; message?: string };
  const names = [e?.plugin, ...(e?.errors ?? []).map((x) => x?.plugin)];
  for (const m of String(e?.message ?? '').matchAll(/\[plugin ([^\]\s]+)\]/g)) names.push(m[1]);
  const known = userPlugins;
  const own = (n: string) => n.startsWith('statecraft:') || n.startsWith('vite:') || n.startsWith('builtin:') || n.startsWith('rolldown:');
  const users = (n: string) => (known ? known.has(n) : !own(n));
  return names.find((n): n is string => typeof n === 'string' && users(n)) ?? null;
}

/**
 * The first line of an error that says what went wrong. Leaves out the
 * "Build failed with 1 error:" heading, esbuild's file position and the
 * `[plugin <name>]` tag.
 */
export function firstErrorLine(err: unknown): string {
  const e = err as { errors?: Array<{ text?: unknown; message?: unknown }>; message?: unknown };
  const first = e?.errors?.[0];
  const text = String(first?.text ?? first?.message ?? e?.message ?? err);
  const lines = text.split('\n').map((l) => l.trim());
  const line = lines.find((l) => l !== '' && !/^Build failed with \d+ errors?:?$/i.test(l)) ?? text.trim();
  return line
    .replace(/^\S+:\d+:\d+: ERROR: /, '')
    .replace(/\[plugin:? [^\]]+\]\s*/g, '')
    .trim();
}

function styleSuggestion(message: string, styles: string[]): string | undefined {
  const name = unresolvedStyle(message, styles);
  if (!name) return undefined;
  return `\`${name}\` in \`build.styles\` is not a file in the repo, so a plugin in the bundler config must supply it. Check that the config loads that plugin and that \`build.pluginFilter.exclude\` in statecraft.yaml does not list it.`;
}

export interface FailureContext {
  /** The manifest's `build.styles`. */
  styles: string[];
  /** Adds a line to the suggestion, such as one naming repo files that read the command line. */
  withNote: (suggestion: string | undefined) => string | undefined;
}

/** The failure result for an error thrown by the build. */
export function failureResult(err: unknown, ctx: FailureContext): DriverFailure {
  const warnings = takeWarnings();
  if (err instanceof DriverError) {
    return {
      ok: false,
      error: {
        title: err.title,
        detail: err.detail,
        suggestion: ctx.withNote(err.suggestion ?? styleSuggestion(err.detail ?? '', ctx.styles)),
      },
      warnings,
      plugins: userPluginNames(),
    };
  }
  const message = (err as Error)?.message ?? String(err);
  const plugin = failingUserPlugin(err);
  return {
    ok: false,
    error: {
      title: plugin ? `The \`${plugin}\` plugin failed` : 'Build failed',
      detail: message,
      suggestion: ctx.withNote(
        styleSuggestion(message, ctx.styles) ??
          (plugin ? `If this plugin is only needed for the whole app, add \`${plugin}\` to \`build.pluginFilter.exclude\` in statecraft.yaml.` : undefined),
      ),
    },
    warnings,
    plugins: userPluginNames(),
  };
}
