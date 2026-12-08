// Export write allow-list: the primary defense for the flipped threat model
// (issue #186). Import's guarantee was capability containment (a hijacked agent
// could only emit validateStateCode-checked JSX). Export gives the agent repo
// write + PR-open capability, so the defense shifts to gate-on-write: the
// same check runs at the write_file/delete_file/move_file tool boundary and is
// re-run over every staged path in the open_pr commit builder (two gates, like
// the pr-review keyFiles pattern). See .claude/docs/agent-security.md.

import { isSensitivePath } from '../untrusted.js';

// Source extensions the export agent is allowed to write. Broader than
// untrusted.SOURCE_EXTENSIONS (adds docs/assets a real feature PR touches) but
// still an allow-list — no shell scripts, no binaries, no dotfiles-by-default.
const WRITABLE_EXTENSIONS = new Set([
  'tsx', 'ts', 'jsx', 'js', 'mjs', 'cjs', 'vue', 'svelte',
  'css', 'scss', 'sass', 'less', 'json', 'html', 'md', 'mdx',
  'svg', 'txt', 'yml', 'yaml', 'graphql', 'gql',
]);

const LOCKFILES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'npm-shrinkwrap.json', 'bun.lockb',
]);

// Toolchain-executed config is a distinct sensitive class: an eslint/vite/etc.
// config or a CI descriptor is code that runs at verify/build/CI time, not
// inert source, yet it carries a benign source extension (.js/.ts/.yml) that
// the WRITABLE_EXTENSIONS allow-list would wave through. Deny it by default,
// host-agnostic, and gate it behind the same explicit `allowDependencyChanges`
// escape hatch as package.json/lockfiles. `.github/**` is not here: it stays
// an unconditional block below (it runs in the customer's CI with their
// secrets, so no escape hatch should ever open it). Matched against the
// canonical path. See issue #210 Finding 3.
const EXECUTABLE_CONFIG_PATTERNS: RegExp[] = [
  /(^|\/)[^/]+\.config\.(js|cjs|mjs|ts|mts|cts)$/i, // vite/webpack/rollup/babel/vitest/jest/postcss/tailwind/eslint.config.*
  /(^|\/)\.eslintrc(\.[^/]+)?$/i,
  /(^|\/)\.gitlab-ci\.ya?ml$/i,
  /(^|\/)\.circleci\//i,
  /(^|\/)\.vscode\//i,
  /(^|\/)\.husky\//i,
  /(^|\/)Jenkinsfile(\.[^/]+)?$/i,
  /(^|\/)azure-pipelines\.ya?ml$/i,
  /(^|\/)bitbucket-pipelines\.ya?ml$/i,
];

export interface WriteGuardResult {
  ok: boolean;
  reason?: string;
}

// Canonicalize a repo-relative path to one stable form so the write-time gate,
// the open_pr re-validation gate, and the staged-map key all agree. Without
// this, `./.github/x` and `././.github/x` slipped past `/^\.github\//` (which
// only saw a stripped-once form) while still committing into `.github/**`, a
// split-brain between the gate and the staged key (issue #210 Finding 3).
//
// Backslashes → `/`; every leading `./` removed; `.`/empty segments dropped
// (collapsing `//` and `/./`). `..` segments and a leading `/` are preserved so
// checkWritablePath can reject them explicitly rather than silently normalizing
// a traversal away.
export function canonicalizeRel(relPath: string): string {
  const slashed = relPath.replace(/\\/g, '/').trim().replace(/^(?:\.\/)+/, '');
  const hadLeadingSlash = slashed.startsWith('/');
  const segments = slashed.split('/').filter((seg) => seg !== '' && seg !== '.');
  const joined = segments.join('/');
  return hadLeadingSlash ? `/${joined}` : joined;
}

// Returns ok:false + a self-correctable reason when `relPath` may not be
// written. `allowDependencyChanges` is the only user-set escape hatch (opens
// package.json + lockfiles); it comes from the run row, never the agent.
//
// `allowedPathPrefixes` confines writes to one or more repo subtrees (issue
// #164, risk 7). Every other rule here is kind-based (extension,
// sensitive-name, dependency-class) and says nothing about where in the repo a
// write lands. That's fine for a normal export, which legitimately adds a route
// or component wherever the repo's conventions put one.
//
// It is not enough for a component-edit run. Per `agent-security.md`, the
// primary defense across every agent loop is that output passes through
// `validateStateCode`'s component allow-list, and editing component source
// leaves that path entirely, producing the design system every project in the
// workspace renders against. That matters most for preview runs, which build
// and serve that output to the whole workspace with no human reading a diff;
// a pull request at least gets reviewed.
//
// Scope to the design system's source tree, not to one component file: a
// file-level scope is both too weak and too strong.
//
// Too weak, because an agent that can rewrite `Button.tsx` is already rewriting
// the bundle every project in the workspace renders against; the marginal
// containment a file scope adds over a tree scope is small.
//
// Too strong, because a component's implementation legitimately spans files:
// shadcn's `Dialog` splits into Header/Content/Footer, a component pairs with a
// co-located stylesheet, and private internals (the unexported helpers that
// inlining flattens into the frames, since they don't exist in a frame's
// environment) often live in their own module. Editing a flattened internal
// means writing the file it came from. (Design-system-scoped children are a
// different case: those stay as `<Button/>` references in the frames precisely
// so they remain their own components, and edits to them belong to their own
// component project.) The set of files one change touches therefore isn't
// knowable at mint time.
//
// The honest boundary is "inside the design system" vs "elsewhere in the repo".
// Anything outside is a repo change that deserves an ordinary, human-reviewed
// handoff.
//
// Must be resolved before the agent runs, from the DS manifest's `entry`
// directory, not from anything the agent says. If the agent could set or widen
// it, it would be self-authorising and buy nothing.
//
// Undefined means unscoped (normal export behaviour). An empty array is not the
// same as undefined: it denies everything, which is the safe reading of "a
// scope was requested but resolved to nothing".
export function checkWritablePath(
  relPath: string,
  allowDependencyChanges: boolean,
  allowedPathPrefixes?: readonly string[],
): WriteGuardResult {
  if (typeof relPath !== 'string' || relPath.trim() === '') {
    return { ok: false, reason: 'empty path' };
  }
  // Canonicalize once and test only the canonical form from here on, so this
  // gate and the staged-map key (which also uses canonicalizeRel) can never
  // disagree about what a path is.
  const normalized = canonicalizeRel(relPath);

  if (normalized === '' || normalized.startsWith('/')) {
    return { ok: false, reason: 'absolute paths are not allowed — use a repo-relative path' };
  }
  if (normalized.split('/').some((seg) => seg === '..')) {
    return { ok: false, reason: 'path escapes the repo root' };
  }
  // .github/** runs in CI with the repo's secrets, so it is never writable by
  // the agent, and (unlike the executable-config class below) no escape hatch opens it.
  if (/^\.github\//.test(normalized)) {
    return { ok: false, reason: '.github/** is blocked (CI workflows run with repo secrets)' };
  }
  if (isSensitivePath(normalized)) {
    return { ok: false, reason: 'matches a sensitive-file pattern; refusing to write secrets/credentials' };
  }

  const base = normalized.split('/').pop() ?? '';
  if (!allowDependencyChanges) {
    if (LOCKFILES.has(base)) {
      return { ok: false, reason: 'lockfiles are blocked unless the export was created with "allow dependency changes"' };
    }
    if (base === 'package.json') {
      return { ok: false, reason: 'package.json is blocked unless the export was created with "allow dependency changes"' };
    }
    for (const pat of EXECUTABLE_CONFIG_PATTERNS) {
      if (pat.test(normalized)) {
        return {
          ok: false,
          reason:
            'toolchain/CI config (build config, .eslintrc, CI descriptors, .vscode, .husky, …) runs as code at verify/build/CI time and is blocked unless the export was created with "allow dependency changes"',
        };
      }
    }
  }

  const ext = base.includes('.') ? base.split('.').pop()!.toLowerCase() : '';
  if (!WRITABLE_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      reason: `extension ".${ext}" is not in the writable allow-list — export only writes source/style/markup/docs files`,
    };
  }

  // Location gate, last: a path must clear every kind-based rule above and sit
  // inside the run's declared scope. Prefixes are canonicalized the same way as
  // the path so `./src/components/` and `src/components` behave identically,
  // and a directory prefix only matches on a segment boundary: `src/components`
  // must not authorise `src/components-legacy/x.tsx`.
  if (allowedPathPrefixes !== undefined) {
    const inScope = allowedPathPrefixes.some((raw) => {
      const prefix = canonicalizeRel(raw);
      if (prefix === '' || prefix.startsWith('/') || prefix.split('/').includes('..')) return false;
      return normalized === prefix || normalized.startsWith(`${prefix}/`);
    });
    if (!inScope) {
      return {
        ok: false,
        reason:
          `outside the design system's source tree — this run may only write within: ${
            allowedPathPrefixes.length > 0 ? allowedPathPrefixes.join(', ') : '(nothing)'
          }. Editing other components in that tree is expected and allowed (components compose); ` +
          `changing code elsewhere in the repo is a separate, reviewable handoff. If the change ` +
          `genuinely requires it, say so in your summary instead of working around this.`,
      };
    }
  }

  return { ok: true };
}

/**
 * The design system's source tree, derived from its manifest `entry`.
 *
 * `entry: src/components/index.ts` → `src/components`. That directory is what
 * the DS bundle is actually built from, which makes it the honest containment
 * boundary for a component-edit run: everything the design system is made of is
 * inside it (so composed components and shared sub-primitives are editable),
 * and everything that isn't the design system is outside it.
 *
 * Returns `undefined` when the entry can't be read, which leaves the run
 * unscoped rather than accidentally denying everything. That's the deliberate
 * choice: a failed scope resolution shouldn't silently turn into "the agent can
 * write nothing", producing a mystifying run failure. The caller logs it.
 */
export function dsSourceTreeFromEntry(entry: string | undefined): string[] | undefined {
  if (!entry || typeof entry !== 'string') return undefined;
  const canonical = canonicalizeRel(entry);
  if (!canonical || canonical.startsWith('/') || canonical.split('/').includes('..')) return undefined;
  const segments = canonical.split('/');
  // Drop the filename; an entry that is a bare directory keeps all segments.
  const dir = segments[segments.length - 1].includes('.') ? segments.slice(0, -1) : segments;
  if (dir.length === 0) return undefined;
  return [dir.join('/')];
}
