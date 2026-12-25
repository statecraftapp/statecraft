// Anthropic tools for the design-system-import agent. Mirrors the journey
// agent's repo-exploration shape (list_files / read_file / grep) and adds
// DS-specific config / curation / publish tools.
//
// Phase 1: `try_build` is a stub that always succeeds (records an attempt but
// runs no real bundler). Phase 3 wires the real Rust bundler.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { existingFileInside, safeResolve } from '../pathInside.js';
import { z } from 'zod/v4';
import type {
  BackendClientWrapper,
  ProposedComponent,
  ProposedConfigPatch,
} from '../backendClient.js';
import type { Id } from '../../../../backend/_generated/dataModel.js';
import { renderGeneratedManifest, type GeneratedManifest } from './manifest.js';
import { wrapUntrusted } from '../untrusted.js';
import { parseDesignSystemYaml } from './yamlValidator.js';
import { runDryBuild, type StagedBuildArtifact } from './bundlerRunner.js';
import type { OfferedSetupCommand } from './setupCommand.js';
import type { ComponentRenderResult } from '../renderHarness.js';

interface DsTool {
  name: string;
  description: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  jsonSchema: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  inputSchema: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run: (args: any) => Promise<string>;
}

const betaZodTool = (opts: {
  name: string;
  description: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  inputSchema: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run: (args: any) => Promise<string>;
}): DsTool => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const jsonSchema = z.toJSONSchema(opts.inputSchema as any);
  return {
    name: opts.name,
    description: opts.description,
    inputSchema: opts.inputSchema,
    jsonSchema,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    run: async (args: any) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const parsed = (opts.inputSchema as any).parse(args);
      return opts.run(parsed);
    },
  };
};

const MAX_LIST_RESULTS = 200;
const MAX_GREP_RESULTS = 80;
const MAX_FILE_CHARS = 12_000;
const IGNORE_DIRS = new Set([
  '.git', 'node_modules', '.next', '.turbo', '.cache',
  '.pnpm-store', 'coverage', '.vercel', '_site',
]);

// Directories pruned to save tokens, not because their contents are
// irrelevant. The agent still needs to answer "does the artifact exist?". It
// proposes `entry: packages/ui/dist/index.js`, and if it cannot tell the
// difference between "I can't see dist/" and "dist/ isn't there", it ships a
// config that cannot build. So these are listed one level deep and not
// descended into.
//
// This is the bug that sank the 2026-08-07 import of a Yarn monorepo: `dist`
// was a flat ignore, the agent proposed an entry under it, and never set the
// `workspaceBuildCommand` that would have created it.
const SHALLOW_DIRS = new Set(['dist', 'build', 'out', 'lib', 'es', 'esm']);

// `.yarn` cannot be ignored wholesale, though the old flat-name check did.
// Yarn Berry keeps its pinned release binary, plugins and patches in here, and
// whether `.yarn/releases/<pinned>.cjs` exists decides whether `yarn install`
// can run at all (`.yarnrc.yml`'s `yarnPath:`). The daemon's folder server
// serves these subdirs on purpose (`YARN_SERVED_SUBDIRS` in folder_serve.rs)
// and the Rust bundler has a dedicated "Yarn's pinned release binary is
// missing" classifier, none of which the agent could see. Prune only the bulky,
// uninteresting halves.
const YARN_PRUNED_SUBDIRS = new Set([
  'cache', 'unplugged', 'install-state.gz', 'build-state.yml',
]);

// Repo-relative entry paths that live inside a build-output directory. These
// only exist after something builds them, and on a folder import they are never
// present at all: the daemon's folder server honours `.gitignore`, and every
// repo gitignores its own build output.
const BUILD_OUTPUT_ENTRY = /(^|\/)(dist|build|out|lib|es|esm)\//;

/**
 * Returns a hint when `entry` points at an artifact that does not exist and
 * nothing in the config will create it; `null` when the config is fine.
 */
async function checkEntryArtifact(
  repoRoot: string,
  config: { entry?: string; workspaceBuildCommand?: string },
): Promise<string | null> {
  const entry = config.entry;
  if (!entry || !BUILD_OUTPUT_ENTRY.test(entry)) return null;
  // A build command may legitimately produce it. Trust that and let the real
  // build adjudicate.
  if (config.workspaceBuildCommand) return null;
  let abs: string;
  try {
    abs = safeResolve(repoRoot, entry);
  } catch {
    return null; // path-escape is the resolver's error to raise, not ours
  }
  try {
    await fs.access(abs);
    return null; // it's there: a prebuilt artifact committed to the repo
  } catch {
    return (
      `\`entry\` is \`${entry}\`, which is inside a build-output directory, and that file does not exist in the repo. ` +
      `Build output is gitignored, so it is not present here even though it exists on the author's machine. ` +
      `Set \`workspaceBuildCommand\` to whatever produces it (the package's own build — e.g. \`yarn build\`, \`pnpm -F <pkg> build\`, \`npx nx build <pkg>\`; check the root package.json scripts for a monorepo-wide build) and try again. ` +
      `Alternatively point \`entry\` at the package's SOURCE barrel (e.g. \`src/index.ts\`) if the bundler can compile it directly. ` +
      `This cost you no build attempt.`
    );
  }
}

/**
 * Whether `walk` should descend into a directory, given its repo-relative path.
 * Path-aware on purpose, because a flat basename check cannot express
 * "`.yarn/plugins` yes, `.yarn/cache` no".
 */
function shouldDescend(relPath: string): boolean {
  const parts = relPath.split(path.sep);
  const name = parts[parts.length - 1];
  if (IGNORE_DIRS.has(name)) return false;
  if (parts[0] === '.yarn') {
    return parts.length === 1 ? true : !YARN_PRUNED_SUBDIRS.has(parts[1]);
  }
  // Build output: list the directory itself, don't recurse into it.
  if (SHALLOW_DIRS.has(name)) return false;
  return true;
}

export interface DsToolContext {
  client: BackendClientWrapper;
  serviceToken: string;
  runId: Id<'runs'>;
  repoRoot: string;
  // owner/name string, passed to renderGeneratedManifest's `repo` field so
  // the generated YAML comments carry the source reference.
  repoLabel: string;
  turnIndex: { next: number };
  // Latest proposed config + components. The tools update these locally as
  // they fire, and the worker forwards each update to Backend. Tracking them
  // here lets the manifest-renderer (in processRun) see the most recent state
  // without re-fetching from Backend.
  proposedConfig: ProposedConfigPatch;
  proposedComponents: ProposedComponent[];
  // try_build attempts counter. Capped at MAX_TRY_BUILD_ATTEMPTS by the
  // worker. Phase 1: stub, always reports ok.
  buildAttemptCount: { current: number };
  // Phase 6: tracks the classifiedError of recent failed try_builds (in
  // order). When the last 3 entries are all the same string, the next
  // try_build call short-circuits with a "stop trying" payload, since the
  // agent has failed the same way three times and more attempts will not help.
  // Successful builds and differently-classified failures both reset the
  // streak (we still record them; the "last 3" window slides).
  recentClassifiedErrors: { values: string[] };
  // Set by the `finalize` tool. The processRun loop reads it to know it
  // should exit the agent loop and call markDsReadyForPublish (which stages
  // the manifest on the row and lands the run in `idle` for user review).
  finalized: { value: boolean };
  // Phase 2.5: finalize renders + validates the manifest before flipping
  // `finalized`. On success, the rendered form is cached here so processRun
  // doesn't re-render. On failure, this stays null and the agent gets another
  // loop iteration to call propose_config / propose_components with
  // corrections.
  generatedManifest: { value: GeneratedManifest | null };
  // Tracks how many times the agent has tried (and failed) to validate at
  // finalize. Capped at MAX_FINALIZE_VALIDATION_ATTEMPTS; after that, the
  // tool surfaces a different shape that tells the agent to stop and give up.
  finalizeValidationAttempts: { current: number };
  // Render-validation results from the most recent successful try_build (one
  // entry per included component). processRun persists these to the run row
  // at stage time so the idle-review UI can badge each component. `null`
  // until the first successful build that ran a render check; stays the last
  // known good if a later build fails (failed builds don't render-check).
  lastRenderResults: { value: ComponentRenderResult[] | null };
  // Set when the most recent render check failed at the bundle level: the
  // bundle itself could not be evaluated (e.g. it imports a peer the runtime
  // cannot resolve), so every component fails from one shared cause rather
  // than N independent render errors. Distinct from per-component
  // `renderErrors`, which are advisory and frameSource-fixable; a bundle-level
  // failure is a build blocker the finalize gate refuses to publish over.
  // `null` when the last render check loaded the bundle cleanly.
  lastRenderBundleError: { value: string | null };
  // Local mode only: `repoRoot` is the user's own folder rather than a copy.
  // `visible` says which relative paths the agent may list and read, the same
  // set the daemon would serve (see `localFolder.ts`). `buildDir` is a
  // Statecraft-owned directory outside the folder where try_build writes its
  // manifest and bundle. The build scratch is in the folder's git-ignored
  // `.statecraft-live-build/` (see `localScratchDir`).
  localFolder?: { visible: (rel: string) => boolean; buildDir: string };
  // Local mode only: set when try_build found that the folder needs a command
  // run in it first, such as a package install. Holds the message for the
  // user, which names the folder and the commands. The agent loop stops and
  // the run fails with it, because Statecraft does not change the folder on
  // its own.
  folderSetupNeeded: { value: string | null };
  // The command that message offers the user to run, if any.
  folderSetupCommand: { value: OfferedSetupCommand | null };
  // Clean publish-ready staged bundle metadata from the most recent successful
  // try_build (cleared on a subsequent failed try_build). Consumed by
  // processRun on finalize to upload stagedBundle for <1s publish.
  lastStagedBuild: { value: StagedBuildArtifact | null };
}

/** Whether the agent may see `rel`. Always true outside Local mode. */
function isVisible(ctx: DsToolContext, rel: string): boolean {
  if (!ctx.localFolder) return true;
  return ctx.localFolder.visible(path.relative(ctx.repoRoot, path.resolve(ctx.repoRoot, rel)).split(path.sep).join('/'));
}

export const MAX_TRY_BUILD_ATTEMPTS = 5;
// Phase 2.5: how many times the agent can call finalize and fail the YAML
// schema validator before we surface the issue to the user. Three attempts
// matches the "two corrections + one retry" rhythm the Phase 1 smoke showed
// was sufficient for the agent to converge when given structured errors.
export const MAX_FINALIZE_VALIDATION_ATTEMPTS = 3;
// Phase 6: how many consecutive same-cause try_build failures before we
// short-circuit the next attempt. If the agent has failed the same way
// three times in a row, a fourth attempt almost certainly will not fix it, so
// surface the issue to the user instead of burning the iteration budget.
export const MAX_SAME_CAUSE_FAILURES = 3;

export function makeDsTools(ctx: DsToolContext) {
  const listFiles = betaZodTool({
    name: 'list_files',
    description:
      "List files in the repo matching a glob pattern (e.g. 'package.json', 'src/**/*.ts', 'tailwind.config.*'). Returns up to 200 results. Globs are relative to the repo root.",
    inputSchema: z.object({
      pattern: z.string().describe('Glob pattern relative to repo root'),
    }),
    run: async ({ pattern }: { pattern: string }) => {
      const matches = (await walkAndGlob(ctx.repoRoot, pattern, true)).filter((rel) => isVisible(ctx, rel));
      const truncated = matches.length > MAX_LIST_RESULTS;
      const head = matches.slice(0, MAX_LIST_RESULTS);
      // Paths are repo-authored, so wrap the list; keep the count line
      // trusted.
      return [
        `Found ${matches.length} match${matches.length === 1 ? '' : 'es'}${truncated ? ` (showing first ${MAX_LIST_RESULTS})` : ''}:`,
        wrapUntrusted('repo file paths', head.join('\n'), { max: MAX_LIST_RESULTS * 400 }),
      ].join('\n');
    },
  });

  const readFile = betaZodTool({
    name: 'read_file',
    description:
      'Read a file from the repo. Path is relative to repo root. Content truncated at 12,000 chars; pass `offset` to read further.',
    inputSchema: z.object({
      path: z.string(),
      offset: z.number().int().nonnegative().optional(),
    }),
    run: async ({ path: relPath, offset = 0 }: { path: string; offset?: number }) => {
      try {
        const abs = existingFileInside(ctx.repoRoot, relPath);
        if (!isVisible(ctx, relPath)) {
          return `Access to ${relPath} was denied (it matches a protected/secret path and cannot be read).`;
        }
        const stat = await fs.stat(abs);
        if (!stat.isFile()) return `Not a file: ${relPath}`;
        const buf = await fs.readFile(abs, 'utf8');
        const slice = buf.slice(offset, offset + MAX_FILE_CHARS);
        const truncated = buf.length > offset + MAX_FILE_CHARS;
        // Body is third-party repo source, so wrap it. `max` is above
        // MAX_FILE_CHARS so the default 8k cap does not re-truncate.
        return [
          `--- ${relPath} (${buf.length} chars${offset > 0 ? `, from ${offset}` : ''}${truncated ? `, truncated` : ''}) ---`,
          wrapUntrusted(`repo file: ${relPath}`, slice, { max: MAX_FILE_CHARS + 200 }),
        ].join('\n');
      } catch (err) {
        return `Error reading ${relPath}: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  });

  const grepTool = betaZodTool({
    name: 'grep',
    description:
      "Search for a regex pattern in files matching a glob. Returns up to 80 'path:line: content' lines. Use for finding usages, imports, exports.",
    inputSchema: z.object({
      pattern: z.string().describe('JavaScript regex pattern'),
      glob: z.string().optional(),
      flags: z.string().optional(),
    }),
    run: async ({ pattern, glob: globPat, flags = 'i' }: { pattern: string; glob?: string; flags?: string }) => {
      // Only stateless flags. `g` and `y` make the reused RegExp carry
      // `lastIndex` across the per-line `.test()`, silently skipping matches,
      // and they add nothing to a per-line boolean scan.
      const safeFlags = flags.replace(/[^ims]/g, '');
      let regex: RegExp;
      try {
        regex = new RegExp(pattern, safeFlags);
      } catch (err) {
        return `Invalid regex: ${err instanceof Error ? err.message : String(err)}`;
      }
      const pat = globPat ?? '**/*.{ts,tsx,js,jsx,vue,mjs,cjs,html,json,css}';
      const files = (await walkAndGlob(ctx.repoRoot, pat)).filter((rel) => isVisible(ctx, rel));
      const hits: string[] = [];
      for (const rel of files) {
        if (hits.length >= MAX_GREP_RESULTS) break;
        const abs = path.join(ctx.repoRoot, rel);
        let content: string;
        try {
          content = await fs.readFile(abs, 'utf8');
        } catch {
          continue;
        }
        const lines = content.split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (hits.length >= MAX_GREP_RESULTS) break;
          if (regex.test(lines[i])) {
            const trimmed = lines[i].trim().slice(0, 240);
            hits.push(`${rel}:${i + 1}: ${trimmed}`);
          }
        }
      }
      // Matched lines are repo-authored, so wrap them; keep the count
      // trusted.
      return hits.length
        ? `${hits.length} match${hits.length === 1 ? '' : 'es'}${hits.length >= MAX_GREP_RESULTS ? ' (capped)' : ''}:\n${wrapUntrusted('repo grep results', hits.join('\n'), { max: MAX_GREP_RESULTS * 400 })}`
        : 'No matches.';
    },
  });

  const readPackageJson = betaZodTool({
    name: 'read_package_json',
    description:
      "Read and parse a package.json from the repo. Returns name, version, packageManager, dependencies, devDependencies, exports map, and the lockfiles beside it. The package manager comes from the packageManager field only, never from the lockfiles. Use this BEFORE list_files when starting — it's the fastest way to find the framework, package manager and install location.",
    inputSchema: z.object({
      path: z
        .string()
        .optional()
        .describe('Path relative to repo root. Defaults to "package.json" at repo root.'),
    }),
    run: async ({ path: relPath = 'package.json' }: { path?: string }) => {
      try {
        const abs = existingFileInside(ctx.repoRoot, relPath);
        if (!isVisible(ctx, relPath)) {
          return `Access to ${relPath} was denied (it matches a protected/secret path and cannot be read).`;
        }
        const buf = await fs.readFile(abs, 'utf8');
        const pkg = JSON.parse(buf) as Record<string, unknown>;
        const subset = {
          name: pkg.name,
          version: pkg.version,
          private: pkg.private,
          type: pkg.type,
          packageManager: pkg.packageManager,
          main: pkg.main,
          module: pkg.module,
          exports: pkg.exports,
          dependencies: pkg.dependencies,
          devDependencies: pkg.devDependencies,
          peerDependencies: pkg.peerDependencies,
          workspaces: pkg.workspaces,
        };
        // List the lockfiles at the same directory level. They show the repo
        // layout. They do not choose the package manager.
        const pkgDir = path.dirname(abs);
        const lockSignals: string[] = [];
        for (const file of ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
          try {
            const stat = await fs.stat(path.join(pkgDir, file));
            if (stat.isFile()) lockSignals.push(file);
          } catch {
            // ignore missing
          }
        }
        // name/exports/dependency values are repo-controlled, so wrap the
        // summary.
        return wrapUntrusted(
          `repo package.json: ${relPath}`,
          JSON.stringify({ pkg: subset, lockfiles: lockSignals }, null, 2),
          { max: 40_000 },
        );
      } catch (err) {
        return `Error reading ${relPath}: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  });

  const proposeConfig = betaZodTool({
    name: 'propose_config',
    description:
      "Record (or update) your current best guess at the import configuration. Fields are partial-merged — call this multiple times as you discover more. Required fields by the time you call try_build: framework, entry. Other fields detected as needed.",
    inputSchema: z.object({
      framework: z.enum(['react', 'vue']).optional(),
      bundler: z
        .enum([
          'legacy',
          'vite',
          'webpack',
          'rspack',
          'rsbuild',
          'nextjs',
          'nuxt',
          'astro',
          'rollup',
          'tsup',
          'tsdown',
        ])
        .optional()
        .describe(
          "Which bundler builds the design system (`build.bundler`). When Statecraft detects a supported repo bundler (vite >= 4, webpack >= 5, rspack, rsbuild, nextjs >= 15, nuxt >= 3, astro, rollup >= 3, tsup >= 8, tsdown), it is pre-configured to build using the repo's own bundler and config. Set to `legacy` only if you need to fall back to Statecraft's built-in Vite bundler.",
        ),
      bundlerConfig: z
        .string()
        .optional()
        .describe(
          'Repo-relative path to the repo bundler config file (`build.bundlerConfig`), e.g. `webpack.config.js` or `packages/ui/vite.config.ts`. Required for webpack, rspack, rollup, tsup, and tsdown.',
        ),
      bundlerRoot: z
        .string()
        .optional()
        .describe(
          'Repo-relative directory containing the bundler config (`build.bundlerRoot`), for monorepo subpackages when the config is not at repo root.',
        ),
      name: z.string().optional().describe('Display name for the design system in the workspace'),
      docs: z
        .string()
        .optional()
        .describe(
          "System-level design documentation (Markdown) distilled from the repo's README / DESIGN.md / Storybook docs / MDX. Principles, layout/spacing conventions, and especially a **Don'ts** section. Handed verbatim to every design agent (the in-app chat, journey-import, and the on-disk CLI reference) so generated UI follows the system's rules, not just its component list. Keep it grounded in what the repo actually documents — don't invent rules — and bounded (a few short sections; the renderers cap it). Omit when the repo has no meaningful design guidance to distil.",
        ),
      slug: z.string().optional().describe('URL-safe identifier (lowercase, hyphens). Auto-derived from name if absent.'),
      entry: z.string().optional().describe('Path to the bundle entry file, relative to repo root. Mutually exclusive with `entrySource`.'),
      entrySource: z
        .string()
        .optional()
        .describe(
          "Inline entry module source, written into the build scratch. Use this when the repo has NO component barrel to point `entry` at — an app whose components are scattered, or a library like @nuxt/ui that ships only individual .vue files. Write the re-exports yourself: `export { default as UButton } from '@nuxt/ui/components/Button.vue'` and so on. Prefer this over generating a barrel into the repo from `workspaceBuildCommand`: a repo plus its statecraft.yaml should be a complete description of the build, and you must not write files into a repo you were handed. Relative imports are written against the REPO ROOT and rewritten for you; bare specifiers resolve from the repo's own node_modules. This module is STAR-re-exported by the bundle barrel, so it wants NAMED exports and no default. Watch for collisions: a name that two `export *` lines both carry is DROPPED, not merged — per the ESM spec an ambiguous star re-export is excluded — so `export * from '<ui-lib>'` beside `export * from './src/components/…'` silently loses the wrapper you wanted. When both a library and a local module export the same name, re-export that name EXPLICITLY from the one you want (`export { useModal } from './src/components/Modal';`); the star lines can stay, a named re-export shadows them.",
        ),
      installCwd: z.string().optional().describe('Where to run package install (default: repo root)'),
      packageManager: z
        .string()
        .regex(/^(npm|pnpm|yarn|bun)(@[A-Za-z0-9.+-]+)?$/, 'Expected npm, pnpm, yarn or bun, optionally with @<version> (e.g. pnpm@9.15.0)')
        .optional()
        .describe('Declared package manager (`npm`, `pnpm`, `yarn` or `bun`, optionally with `@<version>` such as `pnpm@9.15.0`). Statecraft never guesses from lockfiles; set this whenever package.json has no `packageManager` field, and include `@<version>` for pnpm so CI runners know which version to install.'),
      installCommand: z.string().optional().describe('Verbatim install command (overrides packageManager)'),
      skipInstall: z.boolean().optional(),
      runInstallScripts: z
        .boolean()
        .optional()
        .describe('Run install lifecycle scripts (postinstall etc.). Off by default; turn on for repos that need a generated artifact (Nuxt prepare, patch-package, native rebuilds).'),
      workspaceBuildCommand: z
        .string()
        .optional()
        .describe('Shell command run after install, before vite build (monorepos that must build workspace siblings first, e.g. `pnpm -r build`).'),
      verifyCommand: z
        .string()
        .optional()
        .describe('Optional verification command (`install.verifyCommand`) run after coding-agent handoffs, such as `pnpm run typecheck`. Set only when the repo clearly declares a typecheck/build check.'),
      nodeVersion: z
        .string()
        .regex(/^\d+(\.\d+){0,2}$/, 'Expected a numeric Node version such as "22.12.0" (all 3 parts required when nodeManager is set)')
        .optional()
        .describe('Node version written to `node.version` in statecraft.yaml (always quoted, e.g. "22.12.0"). Statecraft does not auto-read `.nvmrc` or `engines.node`; set this when the repo pins a specific Node version.'),
      nodeManager: z
        .enum(['nvm', 'fnm', 'volta'])
        .optional()
        .describe('Optional Node version manager (`node.manager`). Use `volta` on team/container servers (Volta is preinstalled there and fetches an exact pinned version on first use) or `fnm`/`nvm` when available on the host; requires a 3-part `nodeVersion` such as "22.12.0".'),
      registry: z
        .record(z.string(), z.string())
        .optional()
        .describe(
          "Scope → registry URL. `default` (or `*`) sets the base registry; anything else is a scope, with a leading `@` optional. Use this when the repo's `.npmrc` routes a scope at a private registry you have no token for AND the same packages are on public npm at matching versions — a redirect is then the whole fix. Prefer it over `installCommand`, which takes over the entire install line and so suppresses `packageManager` and `skipInstall`.",
        ),
      tailwindMode: z.enum(['v3', 'v4', 'none']).optional(),
      tailwindGlobalsCss: z.array(z.string()).optional(),
      tailwindConfig: z.string().optional(),
      tailwindContent: z
        .array(z.string())
        .optional()
        .describe(
          'Glob patterns supplementing the user tailwind config\'s `content:` array. Set when the user\'s config purges every utility class — typically when the config extends a shared preset whose `content:` paths resolve to an empty directory (dub\'s @dub/tailwind-config etc.). Repo-relative or absolute globs (e.g. ["packages/ui/src/**/*.{ts,tsx}"]).',
        ),
      cssEngine: z
        .enum(['vanilla-extract', 'linaria', 'pigment-css', 'stylex', 'compiled', 'macaron', 'panda'])
        .optional(),
      pandaConfig: z.string().optional(),
      resolveConditions: z.array(z.string()).optional(),
      aliases: z
        .array(
          z.object({
            name: z.string(),
            path: z.string().optional(),
            source: z.string().optional(),
          }),
        )
        .optional()
        .describe('Vite resolve.alias entries. Each needs EITHER `path` (repo-relative, e.g. {name: "@", path: "./src"}) OR `source` (inline module text, written into the build scratch) — never both. Use `source` whenever the alias target does not already exist in the repo: it keeps the shim inside statecraft.yaml instead of generating a file into the user\'s working tree, which you must not do. Bare imports in `source` resolve from the repo\'s own node_modules; write relative imports against the REPO ROOT and they are rewritten for you. NOTE an alias REPLACES whatever resolved that specifier before (including a vendor plugin\'s own resolution), so your source owns its entire export surface from then on — re-export the vendor stub explicitly if there was one.'),
      scssShared: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .describe('Repo-relative path (or ordered list of paths) to SCSS files prepended to every `<style lang="scss">` block (Vite additionalData). Common in Vue/SCSS-module codebases with shared tokens/mixins. Pass a list when the repo\'s vite config injects several modules — order matters, since a mixins file that uses a functions file must come after it.'),
      scssLoadPaths: z
        .array(z.string())
        .optional()
        .describe('Repo-relative directories added to Sass\'s load path (Vite loadPaths). Set this when the files you passed to `scssShared` are not self-contained — i.e. they themselves `@use \'abstracts/mixins\'` with a bare, non-relative specifier. Mirror the `loadPaths` in the repo\'s own vite config.'),
      defines: z
        .array(z.object({ key: z.string(), value: z.string() }))
        .optional()
        .describe('Vite `define:` build-time globals — key → JSON-encoded value. The value is embedded VERBATIM into the config and must already be valid JSON, so a string needs its own quotes inside the string: {key: "__APP_VERSION__", value: "\\"2.22.0\\""}, not value: "2.22.0" (Vite rejects that with "Invalid define value"). An object is {key: "BUILD_CONFIG", value: "{}"}; a boolean is {key: "__SSR__", value: "false"}. For repos that read build-time globals at module init.'),
      peers: z
        .array(z.object({ specifier: z.string(), url: z.string() }))
        .optional()
        .describe(
          "Per-design-system importmap pins: `[{ specifier: \"@tanstack/react-query\", url: \"https://esm.sh/@tanstack/react-query@5.62.0?external=react,react-dom\" }]`. RARELY NEEDED — one use. The bundle already carries the version the repo itself resolved for every styling library (styled-components, Emotion, clsx, tailwind-merge, class-variance-authority, @radix-ui/react-slot, styletron, @ant-design/cssinjs), so a v6 styled-components repo needs NO entry and `import { styled } from \"styled-components\"` just works. Only React, the routers and the Next shims come from the canvas. Use this field when the bundle bare-imports a package the repo does not itself resolve, which otherwise fails at load with \"does not resolve to a valid URL\". If a build fails with \"X is no longer supplied by the canvas\", the repo imports X without depending on it — fix that in the repo's dependencies or `extraPackages`, not here. Pin an EXACT version and mark the framework external (`?external=react,react-dom`, or `?external=vue`) so the peer shares the frame's own React/Vue rather than loading a second copy. The url must be on `https://esm.sh/` — the canvas CSP allows scripts from nowhere else. REFUSED at parse time: react, react-dom, react-dom/client, scheduler, react-router-dom, wouter, wouter/memory-location, @tanstack/react-router, next/link, next/navigation, next/router, vue, @vue/shared, @vue/runtime-core, @vue/runtime-dom, and anything under `react/` or `react-dom/`. Those must resolve to the same module as the host or the frame renders nothing, so do not attempt them — there is no version of the request that succeeds. Do NOT reach for `aliases` to redirect a package the canvas pins: Rollup tests its externals against the raw specifier BEFORE any resolver plugin runs, so an alias can never defeat one.",
        ),
      plugins: z
        .string()
        .optional()
        .describe(
          "Legacy bundler mode only (ignored when `bundler` is set to a repo bundler, which reads the repo's own config). Repo-relative path to an EXISTING module whose default export is an array of Vite plugins. Use only when such a file already exists; otherwise write the calls inline via `pluginsSource`.",
        ),
      pluginsSource: z
        .string()
        .optional()
        .describe(
          "Legacy bundler mode only (ignored when `bundler` is set to a repo bundler, which reads the repo's own config). Inline module source whose DEFAULT EXPORT IS AN ARRAY of Vite plugins, spread into Statecraft's built-in Vite config after the framework plugin. Use this in legacy mode to reproduce a build-time transform the repo's own bundler applies and our built-in Vite config does not. Copy the plugin calls out of the repo's own config, keeping their arguments: `import AutoImport from 'unplugin-auto-import/vite'; import Components from 'unplugin-vue-components/vite'; import { ElementPlusResolver } from 'unplugin-vue-components/resolvers'; export default [AutoImport({ imports: ['vue','pinia'], resolvers: [ElementPlusResolver()] }), Components({ resolvers: [ElementPlusResolver()] })];`. Bare imports are resolved from the build scratch, which sits inside the repo and so reaches the repo's own node_modules — but under pnpm ONLY A DIRECT DEPENDENCY is resolvable, so a package the repo gets transitively (a Nuxt app's `unplugin-vue-components`, pulled in by `@nuxt/kit`) fails with `ERR_MODULE_NOT_FOUND` naming a package that is plainly on disk. Add those to `extraPackages`. Use the same package specifiers the repo's config uses — including `/vite` subpath entries (`unplugin-auto-import/vite`), which every unplugin-based package ships regardless of which bundler the repo itself builds with. Do NOT add a `dts:` option (it writes files into the repo). Ordering is not yours to set: Vite plugins declare their own `enforce`, and ours are spread after the framework plugin. Mutually exclusive with `plugins`.",
        ),
      extraPackages: z
        .record(z.string(), z.string())
        .optional()
        .describe(
          "Legacy bundler mode only (ignored when `bundler` is set to a repo bundler). npm packages to install into the BUILD SCRATCH, as name -> semver range: `{ \"unplugin-vue-components\": \"^32.1.0\" }`. Three uses in legacy mode, none of which has another fix. (1) A package your `pluginsSource` or `frameInstallSource` imports that the repo only depends on TRANSITIVELY — pnpm will not resolve it and the build dies with `ERR_MODULE_NOT_FOUND` for a package that is on disk. (2) Pinning a package OUR scratch also installs, when the repo's own config was written against a different version — e.g. a repo whose `uno.config.ts` targets `unocss@66.7.5` while our default is `^66.9.1`, where `@unocss/core` then throws reading the config shape. (3) A package a REPO-OWNED file imports and the repo cannot resolve, which Rollup reports as `failed to resolve import \"X\" from \"<a file in the repo>\"` — Nuxt's generated `.nuxt/app.config.mjs` importing a transitive `defu` is the canonical case. A listed package is offered to ANY importer as a fallback, so this works; but it is a fallback only, so a package the repo CAN resolve keeps its own copy and listing it changes nothing. Listing a peer (`vue`, `react`) also changes nothing — peers resolve through the iframe importmap at render time and are never served from the scratch; to change WHICH version a peer resolves to, use `peers`. Do NOT use it to add a runtime dependency the repo could simply declare itself; that belongs in the repo. Never tell the user to `pnpm add` instead — writing to their package.json is what the manifest exists to avoid.",
        ),
      frame: z
        .string()
        .optional()
        .describe(
          'Path (repo-relative) to an EXISTING wrapper module whose default export wraps {children} (React) / has a <slot/> (Vue). Use only when such a file already exists in the repo. If the styling context is scattered (no single module to point at), author one inline via frameSource instead.',
        ),
      frameSource: z
        .string()
        .optional()
        .describe(
          "Inline source for a frame wrapper you author when no existing module fits. The bundle re-exports its default as `frameComponent` and the canvas wraps every rendered state in it — the way to reproduce containing-app context the entry barrel doesn't carry. React: `export default ({ children }) => <Providers>{children}</Providers>`. Vue: a `.vue` SFC rendering `<slot/>`. Common uses: import a repo-local global stylesheet so it enters the build (`import './src/styles/globals.css'`), mount a non-provider injector (Emotion `<GlobalStyles/>`), or wrap in a ThemeProvider/ChakraProvider/etc. Use this for any non-Tailwind styling context (Tailwind globals go through tailwindMode/tailwindGlobalsCss instead). IMPORTANT: write any relative imports RELATIVE TO THE REPO ROOT (e.g. `./src/styles/globals.css`). Mutually exclusive with `frame`.",
        ),
      frameLanguage: z
        .enum(['tsx', 'jsx', 'vue'])
        .optional()
        .describe('Language of frameSource; picks the file extension. Defaults from framework.'),
      frameInstallSource: z
        .string()
        .optional()
        .describe(
          "Vue only. Inline source for an APP-INSTALL HOOK — a plain module (not an SFC) whose default export takes the Vue `app`. The bundle re-exports it as `installFrame` and it runs on the frame's app before mount. This is the ONLY way to reach a library that installs as a plugin rather than as a wrapper component: Vuetify (`app.use(createVuetify({components, directives}))`), PrimeVue, vue-i18n, Pinia — `frameSource` is a component and cannot call `app.use()`. Read the repo's main.ts: whatever is passed to `app.use(...)` there belongs here. Usually set ALONGSIDE `frameSource` (Vuetify needs `createVuetify()` here AND a `<v-app><slot/></v-app>` wrapper there). Write relative imports RELATIVE TO THE REPO ROOT. Mutually exclusive with `frameInstall`. TWO further rules. (1) This module's BODY is evaluated before any component module, on purpose — so a plugin with an ambient instance can be set up there and will be in place when a component module calls a store at ITS module scope: `const pinia = createPinia(); setActivePinia(pinia);` at module scope, then `app.use(pinia)` inside the exported hook, sharing one instance. (2) A router installed here must use `createMemoryHistory()` — the canvas frame is an `about:srcdoc` document and web/hash history calls `history.replaceState` as it is constructed.",
        ),
      frameInstall: z
        .string()
        .optional()
        .describe(
          'Vue only. Path (repo-relative) to an EXISTING module whose default export takes the Vue `app`. Use only when such a file already exists in the repo; otherwise author one inline via frameInstallSource.',
        ),
      styleCache: z
        .enum(['none', 'emotion', 'antd-cssinjs', 'griffel', 'styled-components', 'styletron'])
        .optional()
        .describe(
          'Runtime CSS-in-JS engine the DS injects styles via. Distinct from cssEngine (which is for build-time compilers like vanilla-extract). See the analyze prompt\'s "Runtime CSS-in-JS (styleCache)" section for the package→kind signal map. If unsure, set anyway — try_build will hard-fail with the exact YAML snippet if wrong.',
        ),
      tokens: z
        .record(z.string(), z.record(z.string(), z.string()))
        .optional()
        .describe(
          "Design tokens read from the repo's theme/tokens module. A map of category → (token name → value), e.g. { colors: { bg: \"#0b0c10\", text: \"#e6e6e8\" }, spacing: { sm: \"8px\", md: \"12px\" }, radii: { md: \"6px\" }, fontSizes: { md: \"13px\" } }. Use the schema's category names (colors, colorsDark, spacing, radii, fontFamilies, fontSizes, fontWeights, lineHeights, letterSpacing, shadows, borderWidths, breakpoints, zIndex, opacity, durations, easings). Flatten the source's nested theme object into these flat key→value maps; values are strings (px/hex/etc). These become CSS variables (var(--color-bg), var(--space-sm), …) designers and the journey agent can reference instead of hard-coding values.",
        ),
      typography: z
        .array(
          z.object({
            label: z.string().describe('Designer-facing label, e.g. "Heading 1", "Body", "Caption".'),
            snippet: z
              .string()
              .describe(
                'JSX the canvas Text tool drops — ONE root element whose text content is exactly "Text". Use the DS\'s own typography component + the prop preset for this style (e.g. `<Heading size="7">Text</Heading>`, `<Text size="1" color="gray">Text</Text>`), or, for a classname-based type ramp, classname\'d HTML (e.g. `<p className="display-lg">Text</p>`).',
              ),
          }),
        )
        .optional()
        .describe(
          "Text-style presets for the canvas Text tool's style dropdown + the inspector's text-style switcher. Read the repo for its typography components (Heading / Text / Title / Typography) and their size/variant/level props, or its type-ramp classnames, then author one entry per common semantic style (Display, Heading 1–3, Body, Caption, …). Omit entirely for a DS with no typography system — the editor falls back to plain-HTML roles (h1–h6/p/…). Read-only repo work; no try_build needed.",
        ),
    }),
    run: async (input: ProposedConfigPatch) => {
      Object.assign(ctx.proposedConfig, input);
      await ctx.client.setProposedConfig(ctx.serviceToken, ctx.runId, input);
      await ctx.client.appendDsTurn(ctx.serviceToken, ctx.runId, {
        turnIndex: ctx.turnIndex.next++,
        role: 'tool',
        kind: 'tool_use',
        content: JSON.stringify({ tool: 'propose_config', input }),
      });
      // Return the merged ctx.proposedConfig so the agent can verify what is
      // actually staged. This catches the case where it called propose_config
      // but the value silently did not land (the worker hit a validation error
      // and swallowed it, or the agent misremembers what it last set). Without
      // it the only signal back to the agent was "Updated proposed config: X",
      // which echoes the input keys but does not prove they persisted.
      return JSON.stringify({
        ok: true,
        appliedKeys: Object.keys(input),
        mergedConfig: ctx.proposedConfig,
      });
    },
  });

  const proposeComponents = betaZodTool({
    name: 'propose_components',
    description:
      "Curate the final list of components to expose in the DS palette. Each entry: name (PascalCase, matches a bundle export), 1-sentence description, included flag (false to exclude utility hooks / context providers), optional category, snippet, and props array. **Always emit props for included components** — read the component's source (or its TypeScript interface / propTypes) to derive them. The Properties panel relies on these for the canvas's visual editors. Replaces the prior list entirely — pass everything you want each time.",
    inputSchema: z.object({
      components: z.array(
        z.object({
          name: z.string(),
          description: z.string(),
          usage: z
            .string()
            .optional()
            .describe(
              "Optional longer usage note (Markdown) distilled from the component's own docs / Storybook stories / JSDoc — when to reach for it vs. a sibling, and any gotchas or do's/don'ts. Distinct from the 1-sentence `description` (which is for menus); this is handed to the design agents. Omit when the component has no documented usage guidance beyond its description.",
            ),
          included: z.boolean(),
          snippet: z.string().optional(),
          category: z.string().optional(),
          props: z
            .array(
              z.object({
                name: z.string().describe('Prop name as it appears in the JSX (e.g. "variant", "size", "disabled")'),
                type: z.enum(['string', 'number', 'boolean', 'expression', 'color']).describe(
                  'string = free text, number = numeric input, boolean = toggle, expression = JSX/JS expression like {value} or () => {...}, color = color picker',
                ),
                label: z.string().optional().describe('Display label in the Properties panel; defaults to humanised name'),
                defaultValue: z.union([z.string(), z.number(), z.boolean()]).optional(),
                description: z.string().optional(),
                options: z
                  .array(
                    z.object({
                      label: z.string(),
                      value: z.union([z.string(), z.number(), z.boolean()]),
                    }),
                  )
                  .optional()
                  .describe('Set for enum-style props (e.g. variant=primary|secondary). Surfaces a dropdown.'),
                group: z
                  .enum(['layout', 'typography', 'appearance', 'content', 'state'])
                  .optional()
                  .describe('Groups props in the Properties panel.'),
              }),
            )
            .optional(),
        }),
      ),
    }),
    run: async ({ components }: { components: ProposedComponent[] }) => {
      ctx.proposedComponents.splice(0, ctx.proposedComponents.length, ...components);
      await ctx.client.setProposedComponents(ctx.serviceToken, ctx.runId, components);
      await ctx.client.appendDsTurn(ctx.serviceToken, ctx.runId, {
        turnIndex: ctx.turnIndex.next++,
        role: 'tool',
        kind: 'tool_use',
        content: JSON.stringify({
          tool: 'propose_components',
          count: components.length,
          included: components.filter((c) => c.included).length,
        }),
      });
      const includedNames = components
        .filter((c) => c.included)
        .map((c) => c.name)
        .slice(0, 12);
      return `Curated ${components.length} components (${components.filter((c) => c.included).length} included): ${includedNames.join(', ')}${components.filter((c) => c.included).length > 12 ? '…' : ''}`;
    },
  });

  const tryBuild = betaZodTool({
    name: 'try_build',
    description:
      "Run the real bundler with the current proposedConfig via `statecraft publish --build-only`. Returns { ok, phase, classifiedError?, hint?, bytes?, bundleExports?, warnings? }. Slow — minutes per call (install + bundle, no upload). Use it to verify your config when you think you have enough; on failure, read the hint, adjust proposedConfig, try again. Hard cap: 5 attempts per run.",
    inputSchema: z.object({}),
    run: async () => {
      if (ctx.buildAttemptCount.current >= MAX_TRY_BUILD_ATTEMPTS) {
        return JSON.stringify({
          ok: false,
          phase: 'install',
          classifiedError: 'attempt_cap_reached',
          hint: `You've used all ${MAX_TRY_BUILD_ATTEMPTS} try_build attempts for this run. Stop attempting builds. If your most recent try_build succeeded, call finalize. Otherwise, end your turn with a plain-text message naming the blocker and the one hint to give in a new import — the run will end as failed.`,
        });
      }
      // Phase 6: same-cause guard. If the last 3 failures share the same
      // classifiedError, the next attempt would almost certainly fail the
      // same way, so short-circuit without consuming an attempt and tell the
      // agent to stop. It does not fire after differently-classified failures
      // (genuine progress) or after a success.
      const recent = ctx.recentClassifiedErrors.values;
      if (
        recent.length >= MAX_SAME_CAUSE_FAILURES &&
        recent.slice(-MAX_SAME_CAUSE_FAILURES).every((e) => e === recent[recent.length - 1])
      ) {
        const stuckCause = recent[recent.length - 1];
        return JSON.stringify({
          ok: false,
          phase: 'install',
          classifiedError: 'same_cause_streak',
          stuckCause,
          hint: `Your last ${MAX_SAME_CAUSE_FAILURES} try_build attempts all failed with the same classified cause (\`${stuckCause}\`). A fourth attempt is unlikely to help — your understanding of one of the proposedConfig fields is probably wrong. Stop calling try_build. End your turn with a plain-text message that names the blocker in plain language and the one hint to give when starting a new import. The run will end as failed — do not imply it will publish.`,
        });
      }
      // Preflight: an entry under a build-output directory that does not exist
      // yet, with nothing configured to create it. The bundler would install
      // the whole repo first and only then discover the missing file, which on
      // a large monorepo is twenty minutes to learn something we can check in a
      // millisecond. Costs no attempt, because nothing was attempted.
      const missingArtifact = await checkEntryArtifact(ctx.repoRoot, ctx.proposedConfig);
      if (missingArtifact) {
        return JSON.stringify({
          ok: false,
          phase: 'build',
          classifiedError: 'entry_artifact_missing',
          hint: missingArtifact,
        });
      }

      const attemptId = `att_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      ctx.buildAttemptCount.current += 1;

      // Flip run status to `building` while the bundler is in flight so the
      // editor's PhaseBanner stops showing the static "Agent analysing"
      // copy and surfaces a clear "Building bundle (real toolchain)" signal
      // with a spinner. Real builds take 2–5 minutes for npm install + Vite
      // bundle on a fresh container, and without this signal the UI just
      // looks hung. Best-effort: swallow the patch error so a transient
      // Backend hiccup never blocks the actual build.
      try {
        await ctx.client.updateDsRun(ctx.serviceToken, ctx.runId, {
          status: 'building',
          currentPhase: `try_build (attempt ${ctx.buildAttemptCount.current}/${MAX_TRY_BUILD_ATTEMPTS})`,
        });
      } catch {
        // ignore
      }

      // Phase 6: cancel propagation. The agent loop's turn-boundary cancel
      // check only fires between tool calls, so a blocking 10-min build would
      // otherwise keep running for its full timeout after the user clicked
      // cancel. Spin up a parallel poller that checks the run's status every
      // 5s; on `cancel_requested`, abort the controller and bundlerRunner
      // SIGTERMs the active subprocess.
      const cancelController = new AbortController();
      const POLL_INTERVAL_MS = 5_000;
      const cancelPoller = setInterval(() => {
        ctx.client
          .getDsRunStatus(ctx.serviceToken, ctx.runId)
          .then((s) => {
            if (s?.status === 'cancel_requested' && !cancelController.signal.aborted) {
              cancelController.abort();
            }
          })
          .catch(() => {
            // ignore: a transient Backend blip shouldn't kill the build
          });
      }, POLL_INTERVAL_MS);

      let outcome;
      try {
        outcome = await runDryBuild({
          repoRoot: ctx.repoRoot,
          buildDir: ctx.localFolder?.buildDir,
          proposedConfig: ctx.proposedConfig,
          proposedComponents: ctx.proposedComponents,
          attemptId,
          signal: cancelController.signal,
        });
      } finally {
        clearInterval(cancelPoller);
        // Restore `analyzing` regardless of outcome so the agent loop's
        // next turn (read files / propose corrections) renders correctly.
        // Skip the restore on cancel: the agent loop will see
        // cancel_requested at its next boundary check and exit, and
        // processRun's cancel branch sets the final phase.
        if (!cancelController.signal.aborted) {
          try {
            await ctx.client.updateDsRun(ctx.serviceToken, ctx.runId, {
              status: 'analyzing',
              currentPhase: 'agent_running',
            });
          } catch {
            // ignore
          }
        }
      }
      // Track this attempt's outcome for the same-cause guard. Push the
      // classified-error string on failure; push an empty sentinel on success
      // (or a differently-classified failure), which breaks the streak either
      // way. We keep the full history rather than just the last 3, so the trim
      // is the slice in the guard above.
      ctx.recentClassifiedErrors.values.push(
        outcome.attempt.ok ? '__ok__' : outcome.attempt.classifiedError ?? 'build_failed',
      );
      ctx.lastStagedBuild.value = outcome.attempt.ok
        ? (outcome.stagedBuild ?? null)
        : null;
      if (outcome.payload.folderSetupNeeded) {
        ctx.folderSetupNeeded.value = outcome.payload.folderSetupNeeded;
        ctx.folderSetupCommand.value = outcome.payload.folderSetupCommand ?? null;
      }
      await ctx.client.recordBuildAttempt(
        ctx.serviceToken,
        ctx.runId,
        outcome.attempt,
        /* setLastSuccessfulConfig */ outcome.attempt.ok,
      );
      await ctx.client.appendDsTurn(ctx.serviceToken, ctx.runId, {
        turnIndex: ctx.turnIndex.next++,
        role: 'tool',
        kind: 'tool_use',
        content: JSON.stringify({
          tool: 'try_build',
          attemptId,
          ok: outcome.attempt.ok,
          phase: outcome.attempt.phase,
          classifiedError: outcome.attempt.classifiedError,
        }),
      });
      // 0-KB-CSS signal. A successful build that emits no CSS usually
      // means components will render unstyled, because the global stylesheet
      // never entered the build graph. We surface it as an advisory rather
      // than a failure, because a pure runtime CSS-in-JS library legitimately
      // emits 0 build CSS; suppress the warning when the agent has declared
      // such an engine via styleCache.
      const cssBytes = outcome.payload.bytes?.css ?? 0;
      const runtimeCssInJs =
        ctx.proposedConfig.styleCache !== undefined &&
        ctx.proposedConfig.styleCache !== 'none';
      const cssWarning =
        outcome.attempt.ok && cssBytes === 0 && !runtimeCssInJs
          ? "Build succeeded but emitted 0 KB of CSS — components will most likely render UNSTYLED on the canvas. The styling context the entry barrel relies on (a global stylesheet, CSS reset, or theme provider) never entered the bundle. Fix it: for Tailwind, check tailwindMode + tailwindGlobalsCss (+ tailwindContent if classes are being purged); otherwise add a `frameSource` that imports the global stylesheet (e.g. `import './src/styles/globals.css'`) and mounts any provider/injector the app uses. Then re-run try_build and confirm CSS bytes are non-zero. (If this DS injects all styles at runtime via CSS-in-JS, set styleCache and ignore this.)"
          : undefined;

      // Render-validation advisory. The build succeeded and we mounted each
      // included component (via its palette snippet, wrapped in the bundle's
      // frameComponent). `renderResults` is full per-component data we stash
      // for the idle-review UI; the agent only needs the failures as an
      // advisory. They are not failures, because components that genuinely
      // need runtime data may throw and the user makes the final call. Strip
      // the raw arrays from the spread so the tool_result stays focused.
      const {
        renderResults,
        renderSkipped,
        renderBundleError,
        renderBundleModule,
        freeIdentifiers,
        ...buildPayload
      } = outcome.payload;
      if (renderResults) ctx.lastRenderResults.value = renderResults;
      // Reset (or set) the bundle-level error each successful build that ran a
      // render check, so the finalize gate reflects the latest attempt rather
      // than a stale failure the agent has since fixed.
      if (!renderSkipped) ctx.lastRenderBundleError.value = renderBundleError ?? null;

      // A bundle-level load failure is not advisory. The bundle could not be
      // evaluated, so every component is broken from one shared cause (almost
      // always an externalized peer the runtime cannot resolve, rather than a
      // missing provider). Surface it as a single build blocker and skip the N
      // identical per-component renderErrors. The finalize gate refuses to
      // publish over this.
      // Writing to a read-only browser global is its own class, and the
      // generic hint below misdirects on it: it says "usually a peer the
      // runtime cannot resolve", so the agent goes looking through the config
      // while the fault is in source it wrote itself. A shim that does
      // `Object.assign(globalThis, …)` or `globalThis.navigator = …` throws on
      // `navigator`, `location`, `history` and friends, which are getter-only.
      // This is not a harness artefact: measured in WebKit, the identical
      // assignment throws in strict mode, and the canvas loads the bundle as an
      // ES module, so it is strict there too. Two runs of vue3-element-admin
      // burned their whole build budget on this.
      const readonlyGlobal = /Cannot set property (\w+) of|Attempted to assign to readonly property/.exec(
        renderBundleError ?? '',
      );
      const renderAdvisory = renderBundleError
        ? {
            renderBundleError,
            // Mapped back through the build's source maps, so it names the
            // repo's own file rather than a column in an emitted chunk.
            // Absent on an older CLI that emits no maps.
            renderBundleModule,
            renderHint: readonlyGlobal
              ? 'BUNDLE-LEVEL render failure: your own code assigned to a READ-ONLY browser global' +
                (readonlyGlobal[1] ? ` (\`${readonlyGlobal[1]}\`)` : '') +
                '. This is almost always a globals/auto-import shim you generated doing ' +
                '`Object.assign(globalThis, ns)` or `globalThis.X = …`: `navigator`, `location`, ' +
                '`history` and `document` are getter-only on the window object, and assigning to one ' +
                'throws. It is NOT a harness quirk and NOT a peer-resolution problem — the same ' +
                'assignment throws on the canvas, which loads the bundle as a (strict-mode) ES module, ' +
                'so this design system would be equally broken there. Fix it in the shim: skip any key ' +
                'already present, e.g. `for (const k of Object.keys(ns)) if (!(k in globalThis)) ' +
                'globalThis[k] = ns[k];`, or wrap each assignment in try/catch. Do NOT remove the shim ' +
                'wholesale if it is what supplies your auto-imported names, and do NOT change peers.'
              : 'BUNDLE-LEVEL render failure: the built bundle could not be evaluated, so NONE of the ' +
                'components render. This is a build blocker, not a per-component issue, and a `frameSource` ' +
                'provider will NOT fix it. The cause is in the message above — usually either the bundle ' +
                'imports a peer module the runtime cannot resolve (a framework primitive, a workspace ' +
                'package, a Node built-in), or a MODULE BODY did something that only works in the app. ' +
                (renderBundleModule
                  ? `The throw came from \`${renderBundleModule}\`. Open that file first. `
                  : '') +
                'On the second class: a bundle evaluates its WHOLE module graph on import, so anything a ' +
                'module body needs must already exist at that moment. An app gets away with calling a ' +
                'store (`useAppStore()`) or building a router (`createRouter(...)`) at module scope because ' +
                '`main.ts` installs the plugin first; a bundle has no such ordering. Two things you can do, ' +
                'in this order. (1) If the library has an AMBIENT install, do it in the MODULE BODY of ' +
                '`frameInstallSource` — that module is evaluated before any component module, on purpose. ' +
                'For Pinia: `const pinia = createPinia(); setActivePinia(pinia);` at module scope, then ' +
                '`app.use(pinia)` inside the exported hook, so both halves share one instance. (2) If the ' +
                'plugin only exists per-`app`, no ordering can help: leave the offending component OUT of ' +
                'the entry. Note the offending call is often SEVERAL IMPORTS AWAY — a barrel (`@/stores`) ' +
                'can drag in a router — so follow the import chain from the named file rather than guessing ' +
                'which component looks guilty. Routers are a special case worth checking on sight: a router ' +
                'built with web/hash history is fine, but one your `frameInstallSource` installs must use ' +
                '`createMemoryHistory()`. If it is a supported peer, adjust the config; if it is genuinely ' +
                'unsupported, STOP — do not finalize. End your turn with a plain-text explanation so the ' +
                'user can decide. Publishing a design system where nothing renders is never acceptable.',
          }
        : (() => {
            const renderErrors = (renderResults ?? [])
              .filter((r) => !r.ok && r.error)
              .map((r) => ({
                component: r.name,
                category: r.error!.category,
                message: r.error!.message.slice(0, 600),
              }));
            if (renderErrors.length === 0) return {};
            const includedCount = (renderResults ?? []).length;
            const allFailed =
              includedCount > 0 && renderErrors.length === includedCount;
            return {
              renderErrors,
              renderHint:
                `${renderErrors.length} of ${includedCount} component(s) BUILT but FAILED to render when mounted. ` +
                'A `missing_context` / `undefined`-access error almost always means the component ' +
                (ctx.proposedConfig.framework === 'vue'
                  ? 'reads from something your frame does not provide — an `inject()` with no matching ' +
                    '`provide`, a Pinia store with no active pinia, a `useRouter()` with no router — ' +
                    'author or extend `frameSource` to install the missing plugin/provider on the frame ' +
                    '(e.g. `app.use(createPinia())`, or `provide()` the theme the components expect), then '
                  : 'reads from a React context your frame does not provide (a `theme`, a query client, ' +
                    'a store) — author or extend `frameSource` to wrap children in the missing provider ' +
                    '(e.g. react-jss/MUI/styled-components `ThemeProvider` with the repo theme), then ') +
                'try_build again. If a component genuinely needs runtime data (a list/table), give ' +
                "its `snippet` minimal sample props/children instead. Per-component errors DON'T block " +
                'finalize and unresolved ones are shown to the user — BUT if ' +
                (allFailed
                  ? 'EVERY component fails (as here), treat it as a build problem: do NOT finalize a design system where nothing renders. Fix the shared cause or stop and explain in plain text.'
                  : 'most components fail, reconsider before finalizing.'),
            };
          })();

      // Free-identifier advisory. The bundle references these names, nothing
      // in it defines them, and when `runtimeVerified` is set they were still
      // undefined on the realm after the bundle had run and every component
      // had rendered. They throw `X is not defined` the moment the code that
      // touches them runs.
      //
      // A green render check does not clear them: it executes each component's
      // initial render only, and the offending line is usually behind a click,
      // a route or a tab. This check would have caught vue3-element-admin's
      // `ElMessage` (87 refs) before a whole run was spent on it.
      //
      // It advises rather than gates. The false-positive rate across the design
      // systems that already publish cleanly has not been measured, and a
      // threshold invented before that data exists would report wrongly.
      // Build-time constants are escalated from advisory to fatal.
      //
      // A name read at module scope, unconditionally, in a chunk the entry
      // statically imports throws before a single component evaluates, so a
      // green build there is not a working design system. Because a
      // ReferenceError stops at the first name, fixing them one per build costs
      // a full build each: `art-design-pro` has five from vue-i18n alone and
      // lost a whole import to that loop. The scan reports the complete set.
      //
      // Keyed on `loadFatal` rather than on the `/^__[A-Z0-9_]*__$/` shape it
      // used to test (issue #275), for two reasons. A module-scope
      // `ElMessage()` is as fatal as `__VUETIFY_VERSION__` and the shape test
      // missed it. And the daemon now fails these builds itself from this same
      // parser, so a shape-keyed arm here would fail `__FOO__` inside a
      // function body that the daemon lets through: two different answers on
      // two paths, the defect #275 was filed about. The shape now only chooses
      // the wording below.
      const usingRepoBundler = Boolean(
        ctx.proposedConfig.bundler && ctx.proposedConfig.bundler !== 'legacy',
      );
      const fatalNames = (freeIdentifiers?.free ?? [])
        .filter((f) => f.loadFatal === true)
        .map((f) => f.name);
      if (outcome.attempt.ok && fatalNames.length > 0) {
        const BUILD_TIME_CONSTANT = /^__[A-Z0-9_]*[A-Z][A-Z0-9_]*__$/;
        const sentinels = fatalNames.filter((n) => BUILD_TIME_CONSTANT.test(n));
        const others = fatalNames.filter((n) => !BUILD_TIME_CONSTANT.test(n));
        const yaml = sentinels.map((n) => `  - key: ${n}\n    value: "false"`).join('\n');
        return JSON.stringify({
          attemptId,
          ok: false,
          phase: 'build',
          classifiedError: 'undefined_build_time_constants',
          hint:
            `The build succeeded but the bundle reads ${fatalNames.length} name(s) at MODULE ` +
            `SCOPE that nothing defines: ${fatalNames.join(', ')}. Each throws ` +
            `"<name> is not defined" the moment the bundle is evaluated, before any component ` +
            `exists, so NOTHING renders — a green build here is not a working design system.\n\n` +
            `This is the COMPLETE set for this build. Fix all of them in one propose_config ` +
            `call and rebuild once; fixing them one at a time costs a full build per name, ` +
            `because the error stops at the first.\n\n` +
            (sentinels.length > 0
              ? `These look like build-time constants the repo's own bundler substitutes. Add ` +
                `them to \`defines\`:\n\ndefines:\n${yaml}\n\n` +
                `Use the value the repo's own config declares where you can find it (check its ` +
                `bundler config for \`define:\`); "false" is the right default for a feature flag. ` +
                `The value is embedded VERBATIM, so a STRING needs its own quotes inside it: ` +
                `value: "\\"1.2.3\\"".\n\n`
              : '') +
            (others.length > 0
              ? `${others.join(', ')} ${others.length === 1 ? 'is' : 'are'} not build-time ` +
                `constant(s), so \`defines\` is the wrong fix. ` +
                (usingRepoBundler
                  ? `Check whether the repo's bundler config points at the right \`bundlerConfig\` / \`bundlerRoot\`, or whether the app's own index.html supplied it with a script tag — in which case supply it from \`frameSource\` or drop the component.`
                  : `Either the repo's build applies a transform ours does not (an auto-import plugin is the usual one) — carry it over with \`pluginsSource\` — or the app's own index.html supplied it with a script tag, in which case supply it from \`frameSource\` or drop the component.`)
              : ''),
        });
      }

      // Everything the fatal arm above did not return on. A name in here is
      // read inside a function body, or only from a lazily-imported chunk. It
      // is real, but it does not stop the bundle loading.
      const freeNames = (freeIdentifiers?.free ?? []).filter((f) => f.loadFatal !== true);
      const verified = freeIdentifiers?.runtimeVerified === true;
      // A scan that could not read part of the chunk graph proves nothing when
      // it comes back empty, so say so rather than staying silent.
      const partialScan =
        outcome.attempt.ok && (freeIdentifiers?.missingChunks ?? 0) > 0
          ? `The free-identifier scan could not read ${freeIdentifiers!.missingChunks} of the bundle's chunks, so it covered only part of it. Treat a clean result here as "not checked".`
          : undefined;
      const freeWarning =
        outcome.attempt.ok && freeNames.length > 0
          ? `The built bundle references ${freeNames.length} name(s) that NOTHING defines: ` +
            freeNames
              .slice(0, 12)
              .map((f) => `\`${f.name}\` (${f.count} refs)`)
              .join(', ') +
            (freeNames.length > 12 ? `, +${freeNames.length - 12} more` : '') +
            '. ' +
            (verified
              ? 'These were confirmed missing AT RUNTIME: after the bundle loaded and every component rendered, each name was still undefined. They are not feature detection and not a library defining its own global — those were already filtered out. '
              : 'This is a STATIC read of the bundle and could not be confirmed at runtime (no component rendered, so nothing was loaded to check against). A name here may still be one the bundle defines itself as it evaluates. ') +
            'Each one throws `X is not defined` as soon as the code touching it runs, and a GREEN render check does NOT clear that: the render check only executes each component\'s first render, and these lines are usually behind a click, a route or a tab. ' +
            'There are two causes and they need DIFFERENT fixes, so identify which one each name is before changing anything. ' +
            (usingRepoBundler
              ? `(1) A BUILD-TIME DEFINE OR CONFIG MISMATCH — this build ran with \`build.bundler: ${ctx.proposedConfig.bundler}\` using the repo's own config. Check whether \`bundlerConfig\` / \`bundlerRoot\` points at the right config file, or add a missing build-time constant via \`defines\`. `
              : "(1) A BUILD TRANSFORM THE REPO RUNS AND WE DO NOT — in legacy mode our built-in bundler emits its own Vite config and never reads the repo's, so anything " +
                '`unplugin-auto-import` / `unplugin-vue-components` would have injected (`defineStore`, `ElMessage`, `useRoute`, `useI18n`, auto-registered tags) is left behind. ' +
                'Fix: set `pluginsSource` on propose_config, copying the plugin calls out of the repo\'s own bundler config with their arguments intact. A missing `define:` value belongs in `defines` the same way. ') +
            '(2) A GLOBAL NOTHING SUPPLIES — the repo\'s `index.html` loaded a script tag, or the component expects a host-provided library. No plugin fixes that: supply it from `frameSource` (import the package and assign it before use), or drop the component that needs it. ' +
            'Check the repo\'s `index.html` and its bundler config to tell the two apart. Then re-run try_build and confirm the name is gone.'
          : undefined;

      return JSON.stringify({
        attemptId,
        ...buildPayload,
        ...(cssWarning ? { cssWarning } : {}),
        ...(freeWarning
          ? {
              freeIdentifiers: freeNames,
              freeIdentifiersRuntimeVerified: verified,
              freeIdentifierWarning: freeWarning,
            }
          : {}),
        ...(partialScan ? { freeIdentifierScanPartial: partialScan } : {}),
        ...renderAdvisory,
      });
    },
  });

  const finalize = betaZodTool({
    name: 'finalize',
    description:
      "Signal that you're done iterating and ready to publish. Internally this renders the design-system YAML from your proposed_config + included proposed_components and validates it against the schema. **If validation fails, the tool returns the structured errors and you must call propose_config / propose_components with corrections, then call finalize again** — the run does NOT publish until validation passes. Only call once try_build has succeeded at least once.",
    inputSchema: z.object({
      // Optional summary the user sees on the success card. Defaults to a
      // worker-generated line if absent.
      summary: z.string().optional(),
    }),
    run: async ({ summary }: { summary?: string }) => {
      // Guard: finalize must follow at least one successful try_build, and
      // the most recent try_build must have succeeded. Otherwise the publish
      // step (which runs the same daemon gate as `--build-only`) would fail at
      // the same point try_build did, but on the user's confirmed publish
      // click, where the agent can no longer iterate. This caught real cases
      // where the agent saw the styleCache mismatch hint but finalized anyway,
      // deferring the failure to publish-time.
      const buildHistory = ctx.recentClassifiedErrors.values;
      const everSucceeded = buildHistory.includes('__ok__');
      const lastBuild =
        buildHistory.length > 0 ? buildHistory[buildHistory.length - 1] : null;
      if (!everSucceeded || (lastBuild !== null && lastBuild !== '__ok__')) {
        await ctx.client.appendDsTurn(ctx.serviceToken, ctx.runId, {
          turnIndex: ctx.turnIndex.next++,
          role: 'tool',
          kind: 'tool_use',
          content: JSON.stringify({
            tool: 'finalize',
            outcome: 'blocked_no_successful_build',
            lastBuildOutcome: lastBuild,
          }),
        });
        const reason = !everSucceeded
          ? 'no try_build has succeeded yet for this run'
          : `the most recent try_build failed (classifiedError: ${lastBuild})`;
        return JSON.stringify({
          ok: false,
          classifiedError: 'finalize_requires_successful_build',
          hint: `Cannot finalize: ${reason}. The publish step runs the same gate as try_build — finalizing now would just defer the failure. Fix the build first: read the failing try_build's hint, call propose_config (and/or propose_components) with corrections, then call try_build again until it returns ok:true. THEN call finalize.`,
        });
      }

      // Anti-dump gate: refuse to finalize when the last render check showed
      // catastrophic failure, meaning a bundle-level load failure (nothing
      // renders, from one shared cause) or every included component erroring.
      // Publishing a design system where almost no component renders is the
      // worst DS-import outcome (the dubinc/dub case: 91 components, all
      // broken). Per-component failures remain advisory; only all-failed and
      // bundle-level are blocked. Skipped render checks (Vue, old CLI, no
      // components) leave both signals null and do not trip this gate.
      const lastResults = ctx.lastRenderResults.value;
      const bundleErr = ctx.lastRenderBundleError.value;
      const allComponentsFailed =
        lastResults !== null &&
        lastResults.length > 0 &&
        lastResults.every((r) => !r.ok);
      if (bundleErr || allComponentsFailed) {
        await ctx.client.appendDsTurn(ctx.serviceToken, ctx.runId, {
          turnIndex: ctx.turnIndex.next++,
          role: 'tool',
          kind: 'tool_use',
          content: JSON.stringify({
            tool: 'finalize',
            outcome: 'blocked_render_catastrophic',
            bundleError: bundleErr ?? undefined,
            componentsChecked: lastResults?.length ?? 0,
          }),
        });
        return JSON.stringify({
          ok: false,
          classifiedError: 'render_check_catastrophic',
          ...(bundleErr ? { renderBundleError: bundleErr } : {}),
          hint: bundleErr
            ? `Cannot finalize: the build succeeded but the bundle could not be evaluated, so NONE of the components render (${bundleErr}). This is a build blocker. If the cause is a peer module the runtime can't resolve, it is NOT fixable via frameSource — and if the peer is genuinely unsupported, do NOT keep retrying. STOP and end your turn with a plain-text explanation of what's wrong so the user can decide. Publishing a design system where nothing renders is never acceptable.`
            : `Cannot finalize: every one of the ${lastResults?.length ?? 0} included components FAILED the render check. A design system where nothing renders must not be published. Identify the shared cause (a missing provider the components all need → author/extend frameSource; or a build/peer problem → fix the config). If you genuinely cannot make components render, STOP and end your turn with a plain-text explanation rather than finalizing.`,
        });
      }

      // Render the manifest from the current ctx state: the same call
      // processRun would have made post-loop. Rendering here runs the
      // validator before flipping `finalized`, ensuring the agent gets a
      // chance to correct YAML-shape errors before the run lands in
      // `publishing`.
      const included = ctx.proposedComponents.filter((c) => c.included);
      const manifest = renderGeneratedManifest({
        config: ctx.proposedConfig,
        components: ctx.proposedComponents,
        repo: ctx.repoLabel,
      });

      const validation = parseDesignSystemYaml(manifest.dsYaml);
      if (!validation.ok) {
        ctx.finalizeValidationAttempts.current += 1;
        await ctx.client.appendDsTurn(ctx.serviceToken, ctx.runId, {
          turnIndex: ctx.turnIndex.next++,
          role: 'tool',
          kind: 'tool_use',
          content: JSON.stringify({
            tool: 'finalize',
            outcome: 'validation_failed',
            attempt: ctx.finalizeValidationAttempts.current,
            errorCount: validation.errors.length,
          }),
        });

        // Cap reached, so return a different shape that tells the agent to
        // stop trying. With no manifest staged, the run ends as `failed`
        // post-loop (processRun's give-up branch); the user starts a new import.
        if (ctx.finalizeValidationAttempts.current >= MAX_FINALIZE_VALIDATION_ATTEMPTS) {
          return JSON.stringify({
            ok: false,
            classifiedError: 'finalize_validation_cap_reached',
            attempt: ctx.finalizeValidationAttempts.current,
            cap: MAX_FINALIZE_VALIDATION_ATTEMPTS,
            errors: validation.errors,
            hint: `You've used all ${MAX_FINALIZE_VALIDATION_ATTEMPTS} finalize attempts. Stop calling finalize. End your turn with a short plain-text message describing what's still wrong and the one thing to fix in a new import. Do NOT call finalize again — the run will end as failed.`,
          });
        }

        return JSON.stringify({
          ok: false,
          classifiedError: 'yaml_schema_invalid',
          attempt: ctx.finalizeValidationAttempts.current,
          cap: MAX_FINALIZE_VALIDATION_ATTEMPTS,
          errors: validation.errors,
          hint:
            'The rendered design-system YAML failed schema validation. Each error has a `path` pointing into the manifest (e.g. `components.0.props.0.defaultValue`). Fix by calling propose_components or propose_config with corrected values, then call finalize again. Common causes:\n' +
            "  - prop type must be one of: string, number, boolean, expression, color (the schema also accepts 'token' and 'icon' but those need extra fields)\n" +
            '  - components require non-empty label, tagName, category, snippet\n' +
            '  - scope must be an array of strings, not an object\n' +
            '  - source must use the `{ none: true }` / `{ live: true }` / etc shape, not `{ kind: ... }`',
          includedComponentCount: included.length,
        });
      }

      // Cache the validated manifest so processRun doesn't have to re-render.
      ctx.generatedManifest.value = manifest;
      ctx.finalized.value = true;
      await ctx.client.appendDsTurn(ctx.serviceToken, ctx.runId, {
        turnIndex: ctx.turnIndex.next++,
        role: 'tool',
        kind: 'tool_use',
        content: JSON.stringify({
          tool: 'finalize',
          outcome: 'validated',
          attempt: ctx.finalizeValidationAttempts.current + 1,
          summary,
        }),
      });
      return JSON.stringify({
        ok: true,
        message: 'YAML validated. The worker will assemble the manifest, mint the design system, and notify the user.',
        includedComponentCount: included.length,
      });
    },
  });

  return { listFiles, readFile, grepTool, readPackageJson, proposeConfig, proposeComponents, tryBuild, finalize };
}

// -- helpers ----

/**
 * `listBuildOutput` is opt-in and only `list_files` sets it. `grep` must not,
 * because its file set is read, and a `dist/` full of multi-MB minified bundles
 * would burn the token budget to say nothing. Existence is a listing question.
 */
async function walkAndGlob(
  root: string,
  pattern: string,
  listBuildOutput = false,
): Promise<string[]> {
  const regex = globToRegex(pattern);
  const out: string[] = [];
  await walk(root, '', out, regex, listBuildOutput);
  return out.sort();
}

async function walk(
  root: string,
  rel: string,
  out: string[],
  regex: RegExp,
  listBuildOutput: boolean,
): Promise<void> {
  if (out.length >= MAX_LIST_RESULTS * 4) return;
  const abs = path.join(root, rel);
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(abs, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const childRel = rel ? path.join(rel, entry.name) : entry.name;
    if (entry.isDirectory()) {
      if (!shouldDescend(childRel)) {
        // A build-output directory: list its immediate files but do not
        // recurse. One level is enough to answer "is there an index.js in
        // dist/?", which decides whether `workspaceBuildCommand` is required,
        // and it costs a few entries rather than a subtree.
        if (listBuildOutput && SHALLOW_DIRS.has(entry.name)) {
          await listShallow(root, childRel, out, regex);
        }
        continue;
      }
      await walk(root, childRel, out, regex, listBuildOutput);
    } else if (entry.isFile()) {
      if (regex.test(childRel)) out.push(childRel);
    }
  }
}

async function listShallow(
  root: string,
  rel: string,
  out: string[],
  regex: RegExp,
): Promise<void> {
  if (out.length >= MAX_LIST_RESULTS * 4) return;
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const childRel = path.join(rel, entry.name);
    if (regex.test(childRel)) out.push(childRel);
  }
}

function globToRegex(pattern: string): RegExp {
  const expanded = expandBraces(pattern);
  const alternatives = expanded.map(globPartToRegex).join('|');
  return new RegExp(`^(?:${alternatives})$`);
}

function expandBraces(p: string): string[] {
  const m = p.match(/^([^{]*)\{([^}]+)\}(.*)$/);
  if (!m) return [p];
  const [, pre, choices, post] = m;
  return choices.split(',').flatMap((c) => expandBraces(`${pre}${c}${post}`));
}

function globPartToRegex(p: string): string {
  let out = '';
  let i = 0;
  while (i < p.length) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        out += '.*';
        i += 2;
        if (p[i] === '/') i++;
      } else {
        out += '[^/]*';
        i++;
      }
    } else if (c === '?') {
      out += '[^/]';
      i++;
    } else if ('.+^$()|[]\\'.includes(c)) {
      out += '\\' + c;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}
