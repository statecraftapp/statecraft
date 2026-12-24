// Canonical entry point for the daemon-side design-system validator.
//
// Shared by three call sites: the `statecraft live register` CLI (pre-upload),
// the tray watcher (after a local YAML edit lands in Backend), and the
// periodic daemon health check. The same function also underpins the
// frontend's own resolver flow, so what the daemon validates and what the
// canvas validates at render time stay aligned; a regression in one shows up
// in the other.
//
// Layered as:
//   - **Phase 1** (always): Zod schema validation via `parseDesignSystemYaml`.
//     Catches invalid YAML, missing/misshaped fields, locked-peer overrides
//     and bad URLs, i.e. the whole structural envelope.
//   - **Phase 2** (post-parse, unless `skipBundleFetch`): test-load the
//     referenced npm / url / host modules through a Node ESM loader hook
//     that translates `https://esm.sh/…` into a fetch+compile. Verifies
//     the declared `scope:` exports exist, `providers[].import` names
//     exist, and `styleCache` runtime packages can be loaded: everything
//     the frontend's `resolveCustomAdapter` would catch at editor open
//     time, without rendering anything.
//
// Runtime requirement: when Phase 2 is active, Node must have been launched
// with `--experimental-loader=<validate-ds-loader.mjs>`. The daemon writes
// the loader next to the validator bundle on first use; see `daemon/core/
// src/validator.rs`.

import type { DesignSystemYaml } from './yamlSchema';
import { parseDesignSystemYaml } from './yamlSchema';
import { findSelfReferentialTokens } from './tokenCssPrefixes';
import type { ParseError } from './yamlSchema';
import {
  ResolveError,
  buildEsmShUrl,
  buildScope,
  computeBaseExternals,
  formatResolveErrorHint,
} from './resolverShared';

export type ValidationPhase = 'yaml' | 'resolver' | 'peers' | 'none';

export interface ValidationError {
  path: string;
  message: string;
  hintTitle?: string;
  hintSuggestion?: string;
}

export interface ValidationResult {
  ok: boolean;
  phase: ValidationPhase;
  errors: ValidationError[];
  warnings: ValidationError[];
  meta: {
    validatorVersion: string;
    durationMs: number;
    yamlBytes: number;
  };
}

export interface ValidationOptions {
  /**
   * Skip the resolver test-load phase entirely. The CLI import flow sets
   * this while the YAML still carries `bundle:<placeholder>`. The real
   * storage URL only exists after upload, so there is nothing for the
   * resolver to fetch yet. Phase 2 validation picks up again via the
   * watcher path once Backend has rewritten the placeholder.
   */
  skipBundleFetch?: boolean;
}

/**
 * Bump when the validator's output shape or behaviour changes in a way the
 * Rust parser or downstream consumers care about. Written into every
 * result's `meta.validatorVersion` so stale artifacts are identifiable.
 */
export const VALIDATOR_VERSION = '2.0.0';

export async function validateDesignSystem(
  yaml: string,
  options: ValidationOptions = {},
): Promise<ValidationResult> {
  const t0 = Date.now();
  const yamlBytes = yaml.length;

  const parsed = parseDesignSystemYaml(yaml);
  if (!parsed.ok) {
    return {
      ok: false,
      phase: 'yaml',
      errors: parsed.errors.map(mapParseError),
      warnings: [],
      meta: meta(t0, yamlBytes),
    };
  }

  // Warnings survive every later branch, so compute them once here. A
  // self-referential token is not an error on purpose (issue #301): refusing
  // the document would drop the canvas to the placeholder adapter and blank
  // every frame in the workspace, which is strictly worse than the bug. The
  // resolver drops the entry so the design system's own value stands; this is
  // what stops that being silent.
  const warnings = selfReferentialTokenWarnings(parsed.data);

  // Phase 2 — test-load. For CLI import with `skipBundleFetch`, the YAML
  // still has `bundle:<placeholder>`, so there's nothing to fetch. Skip
  // the resolver entirely in that case; the watcher path (post-upload)
  // will cover it.
  if (options.skipBundleFetch) {
    return {
      ok: true,
      phase: 'none',
      errors: [],
      warnings,
      meta: meta(t0, yamlBytes),
    };
  }

  try {
    await validateResolver(parsed.data);
  } catch (err) {
    return {
      ok: false,
      phase: 'resolver',
      errors: [resolverErrorToValidationError(err)],
      warnings,
      meta: meta(t0, yamlBytes),
    };
  }

  return {
    ok: true,
    phase: 'none',
    errors: [],
    warnings,
    meta: meta(t0, yamlBytes),
  };
}

/**
 * Token entries that declare a custom property and then read it back
 * (issue #301).
 *
 * These are dropped by the resolver rather than emitted, because emitting one
 * both fails to resolve AND overrides the design system's own declaration at
 * `:root` — so "pass this token through" became "delete this token", with every
 * signal green. On `mondaycom/vibe` that killed three tokens at once and showed
 * up as white-on-white cells and missing flex gaps.
 */
function selfReferentialTokenWarnings(yaml: DesignSystemYaml): ValidationError[] {
  return findSelfReferentialTokens(
    yaml.tokens as unknown as Record<string, unknown>,
    yaml.shadcnTheme,
  ).map((t) => ({
    path: t.path,
    message:
      `\`${t.path}\` is \`var(${t.property})\` — the property this entry declares, so it reads ` +
      `itself. That is invalid at computed-value time, and because the overlay is emitted at ` +
      `\`:root\` after the design system's stylesheet it also overrides the real value. The entry ` +
      `has been dropped, so the design system's own \`${t.property}\` stands.`,
    hintTitle: 'A token that passes itself through deletes itself.',
    hintSuggestion:
      `Delete the entry. A \`tokens:\` value only needs writing when it differs from the design ` +
      `system's; to keep the design system's value, say nothing. Aliasing a DIFFERENT property ` +
      `(\`var(--color-brand)\` under a different key) is fine and unaffected.`,
  }));
}

function meta(t0: number, yamlBytes: number): ValidationResult['meta'] {
  return {
    validatorVersion: VALIDATOR_VERSION,
    durationMs: Date.now() - t0,
    yamlBytes,
  };
}

function mapParseError(err: ParseError): ValidationError {
  return { path: err.path, message: err.message };
}

function resolverErrorToValidationError(err: unknown): ValidationError {
  const message = err instanceof Error ? err.message : String(err);
  const hint = formatResolveErrorHint(message);
  return {
    path: '',
    message,
    ...(hint
      ? {
          hintTitle: hint.title,
          hintSuggestion: hint.suggestion,
        }
      : {}),
  };
}

// -----------------------------------------------------------------------
// Phase 2 — test-load
// -----------------------------------------------------------------------

/**
 * Port of the validation-relevant subset of
 * `resolveCustomAdapter` in `resolver.ts`, minus every React-dependent
 * path (cache wrapper construction, provider wrapping, theme-mode
 * resolution). Exercises the same esm.sh fetches, the same `buildScope`
 * checks and the same provider-import lookups, so the daemon catches the same
 * "missing export / 404 / bad peer" failures the editor would show.
 *
 * Throws on failure. Callers should catch and classify.
 */
async function validateResolver(yaml: DesignSystemYaml): Promise<void> {
  const baseExternals = computeBaseExternals(yaml.peers);

  // Primary module.
  if (yaml.source.kind === 'npm') {
    const src = yaml.source;
    const pkgLabel = `${src.npm}@${src.version}${src.subpath ?? ''}`;
    const url = buildEsmShUrl(src.npm, src.version, {
      subpath: src.subpath,
      external: [...baseExternals, ...src.external],
      deps: src.deps,
    });
    const mod = await dynamicEsmImport(url, pkgLabel);
    buildScope(mod, yaml.scope, pkgLabel, yaml.scopeNamespace);
    validateProviders(mod, yaml.providers, pkgLabel);
  } else if (yaml.source.kind === 'host') {
    // HOST_MODULES lives in the browser adapter bundle; the daemon has no
    // access to it. Host-sourced DSes are rare and only used for code the
    // host app ships itself, so YAML-level validation is as far as we can go
    // here: accept and move on. If the host module key is unknown, the
    // frontend fails at render time with a clear error.
  }

  // Additional modules. Each has its own scope list that has to resolve.
  for (const mod of yaml.additionalModules) {
    const label = `${mod.npm}@${mod.version}${mod.subpath ?? ''}`;
    const url = buildEsmShUrl(mod.npm, mod.version, {
      subpath: mod.subpath,
      external: [...baseExternals, ...mod.external],
      deps: mod.deps,
    });
    const loaded = await dynamicEsmImport(url, label);
    buildScope(loaded, mod.scope, label, mod.scopeNamespace);
  }
}

// Same shape as resolver.ts's internal dynamicEsmImport, kept inline so we do
// not have to export it from resolver.ts (which pulls in React).
async function dynamicEsmImport(url: string, label: string): Promise<Record<string, unknown>> {
  try {
    return (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
  } catch (err) {
    // Mirror resolver.ts: walk the cause chain so the underlying error
    // surfaces. Without this, a Vite-side "error loading dynamically
    // imported module" hides whatever actually failed inside the bundle.
    const parts: string[] = [];
    let current: unknown = err;
    while (current) {
      if (current instanceof Error) {
        parts.push(current.message);
        current = (current as Error & { cause?: unknown }).cause;
      } else {
        parts.push(String(current));
        current = null;
      }
    }
    const message = parts.join(' — caused by: ') || 'unknown error';
    throw new ResolveError(`Failed to load ${label}. ${message}`);
  }
}

function validateProviders(
  mod: Record<string, unknown>,
  providers: DesignSystemYaml['providers'],
  pkgLabel: string,
): void {
  for (const provider of providers) {
    if (!(provider.import in mod)) {
      throw new ResolveError(
        `Provider import "${provider.import}" not found in ${pkgLabel}`,
      );
    }
    for (const sibling of provider.siblings) {
      if (!(sibling.import in mod)) {
        throw new ResolveError(
          `Provider sibling "${sibling.import}" not found in ${pkgLabel}`,
        );
      }
    }
  }
}

