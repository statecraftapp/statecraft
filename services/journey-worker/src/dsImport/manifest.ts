// Render the two YAML artifacts a finished DS-import publishes:
//   - dsYaml: the workspace's design-system YAML (`<slug>.yaml`), which must
//     validate against `parseDesignSystemYaml` in src/adapters/yamlSchema.ts
//   - statecraftYaml: the CI-publish manifest (`statecraft.yaml`), which the
//     user commits to their repo if they want CI-driven re-publishes later
//
// Phase 1 emits a `source: { none: true }` dsYaml since there is no real bundle
// yet. The shape mirrors `none_template` in
// daemon/core/src/design_system_templates.rs so the editor's validator accepts
// the row at insert time. Phase 3 will switch to
// `source: { live: true }` referencing the uploaded bundle storage ids.
//
// Required fields per the schema:
//   - name: string at the top level
//   - source: one of { none: true } | { css: true, ... } | { npm: ..., ... } | { host: ..., ... } | { live: true, ... }
//   - scope: array of strings, and an object form is a common mistake
//   - components[]: each requires { label, tagName, category, snippet }

import {
  TOKEN_CSS_PREFIX,
  cssVarSuffix,
  isSelfReferentialTokenValue,
} from '../../../../src/adapters/tokenCssPrefixes.js';
import type {
  ProposedComponent,
  ProposedComponentProp,
  ProposedConfigPatch,
} from '../backendClient.js';

export interface GeneratedManifest {
  statecraftYaml: string;
  dsYaml: string;
}

/**
 * The JSX the canvas palette inserts for a component: the agent's authored
 * `snippet`, falling back to a bare self-closing tag. Single source of truth
 * shared by the YAML renderer (below) and the render-validation harness, so
 * the bytes we render-check are byte-identical to what the palette will drop.
 */
export function componentInsertSnippet(c: ProposedComponent): string {
  return c.snippet?.trim() || `<${c.name} />`;
}

// Token categories `TokensZ` (src/adapters/yamlSchema.ts) accepts. We render
// only these so an unexpected category from the agent cannot fail `finalize`'s
// schema check. Order is fixed for stable, readable output.
const TOKEN_CATEGORIES = [
  'colors',
  'colorsDark',
  'spacing',
  'radii',
  'fontFamilies',
  'fontSizes',
  'fontWeights',
  'lineHeights',
  'letterSpacing',
  'shadows',
  'borderWidths',
  'breakpoints',
  'zIndex',
  'opacity',
  'durations',
  'easings',
] as const;

// Render the `tokens:` block from the agent's extracted tokens. Falls back to
// the empty colors/spacing/radii boilerplate when nothing usable was supplied,
// so the row always carries a well-formed (if empty) block.
function renderTokensLines(tokens: ProposedConfigPatch['tokens']): string[] {
  const out: string[] = [`tokens:`];
  let emittedAny = false;
  if (tokens && typeof tokens === 'object') {
    for (const category of TOKEN_CATEGORIES) {
      const entries = tokens[category];
      if (!entries || typeof entries !== 'object') continue;
      const prefix =
        TOKEN_CSS_PREFIX[category] ??
        (category === 'colorsDark' ? TOKEN_CSS_PREFIX.colors : undefined);
      const keys = Object.keys(entries).filter(
        (k) =>
          typeof entries[k] === 'string' &&
          entries[k].length > 0 &&
          // Issue #301. The agent is prompted to read a `:root { --color-…: … }`
          // block straight into `tokens:`, which produces the one shape that is
          // never a pass-through: `--color-x: var(--color-x)` is invalid at
          // computed-value time AND overrides the design system's own
          // declaration, so the entry deletes the token it names. Dropped here
          // rather than warned about downstream, because this is where it is
          // written and the correct manifest is the one with no entry at all.
          !(prefix && isSelfReferentialTokenValue(`${prefix}${cssVarSuffix(k)}`, String(entries[k]))),
      );
      if (keys.length === 0) continue;
      out.push(`  ${category}:`);
      for (const k of keys) out.push(`    ${yamlString(k)}: ${yamlString(String(entries[k]))}`);
      emittedAny = true;
    }
  }
  if (!emittedAny) {
    out.push(`  colors: {}`, `  spacing: {}`, `  radii: {}`);
  }
  return out;
}

// Render the `typography:` block from the agent's extracted text-style presets.
// Drops malformed entries and emits an empty list when nothing usable was
// supplied, so the editor surface always carries a well-formed block and stays
// byte-identical between dsYaml and statecraft.yaml for the strip round-trip.
function renderTypographyLines(typography: ProposedConfigPatch['typography']): string[] {
  const out: string[] = [`typography:`];
  const entries = Array.isArray(typography)
    ? typography.filter(
        (t) =>
          t &&
          typeof t.label === 'string' &&
          t.label.length > 0 &&
          typeof t.snippet === 'string' &&
          t.snippet.length > 0,
      )
    : [];
  if (entries.length === 0) {
    out.push(`  []`);
  } else {
    for (const t of entries) {
      out.push(`  - label: ${yamlString(t.label)}`, `    snippet: ${yamlString(t.snippet)}`);
    }
  }
  return out;
}

export function renderGeneratedManifest(args: {
  config: ProposedConfigPatch;
  components: ProposedComponent[];
  repo: string;
}): GeneratedManifest {
  const framework = args.config.framework ?? 'react';
  const name = (args.config.name ?? `Imported ${framework} DS`).trim() || 'Imported DS';
  const included = args.components.filter((c) => c.included);
  return {
    dsYaml: renderDsYaml({
      framework,
      name,
      docs: args.config.docs,
      components: included,
      repo: args.repo,
      styleCache: args.config.styleCache,
      peers: args.config.peers,
      tokens: args.config.tokens,
      typography: args.config.typography,
    }),
    statecraftYaml: renderStatecraftYaml(args.config, included, {
      name,
      styleCache: args.config.styleCache,
    }),
  };
}

// The editor-facing surface of a generated DS: everything the Backend row (and
// the canvas palette / Properties panel) needs, namely name, source, optional
// styleCache, stylesheets/globalCss, tokens, fallbackProps, scope, and the rich
// `components:` catalog. Rendered once and embedded verbatim into both the
// row-seed `dsYaml` and the committed `statecraft.yaml`, so that
// `strip_ci_only_blocks(statecraft.yaml)` yields the same editor surface the
// row was seeded with. That lets the daemon mirror the manifest onto the row on
// every rebuild without losing components (issue #49 follow-up): the manifest
// is the single document, and the build blocks are the CI-only tail.
function editorSurfaceLines(args: {
  name: string;
  // System-level design docs (Markdown) the agent distilled from the repo.
  // Emitted as a top-level `docs:` block scalar, a shared (non-CI) key, so it
  // survives strip_ci_only_blocks onto the row and reaches every agent.
  docs?: ProposedConfigPatch['docs'];
  components: ProposedComponent[];
  // Runtime CSS-in-JS engine the bundle injects styles through. Emitted as a
  // `styleCache:` block when set and not 'none', so the canvas resolver can
  // wrap each preview iframe in the matching cache provider. Without it,
  // bundles using emotion / styled-components / antd-cssinjs / griffel /
  // styletron leak styles into the host document and the resolver refuses to
  // load them.
  styleCache?: ProposedConfigPatch['styleCache'];
  // Per-design-system importmap pins (manifest `peers:`). Emitted here rather
  // than in `renderCiBuildBlocks` because it is a SHARED key: the build reads
  // the specifier to externalise it, and the ROW carries the url that the
  // frame importmap resolves that bare import against. Stripping it would
  // leave the bundle with a bare import and nothing to resolve it to.
  peers?: ProposedConfigPatch['peers'];
  // Design tokens the agent extracted from the repo's theme module. When
  // present (and carrying at least one category with values), rendered into
  // the `tokens:` block in place of the empty boilerplate.
  tokens?: ProposedConfigPatch['tokens'];
  // Text-style presets the agent extracted from the repo's typography
  // components or type ramp. Rendered into the `typography:` block, and drives
  // the canvas Text tool's style dropdown and the inspector's text-style
  // switcher.
  typography?: ProposedConfigPatch['typography'];
}): string[] {
  const lines: string[] = [`name: ${yamlString(args.name)}`];
  // Top-level `docs:` block scalar (when the agent distilled any). Placed
  // before `source:` so it reads as the system's header prose.
  if (args.docs && args.docs.trim()) {
    lines.push(``, ...renderYamlBlockScalar('docs', args.docs.trim(), 0));
  }
  lines.push(``, `source:`, `  live: true`);

  // Emit `styleCache:` only for a non-none kind. When it is absent or `none`,
  // leave the block off; `StyleCacheZ`'s `.default(...)` handles
  // `{ kind: none }`.
  if (args.peers && args.peers.length > 0) {
    lines.push(``, `peers:`);
    for (const peer of args.peers) {
      lines.push(`  - specifier: ${yamlString(peer.specifier)}`);
      lines.push(`    url: ${yamlString(peer.url)}`);
    }
  }
  if (args.styleCache && args.styleCache !== 'none') {
    lines.push(``, `styleCache:`, `  kind: ${args.styleCache}`);
  }

  // Mirror the boilerplate `none_template` ships so the row is a sensible
  // starting point: empty stylesheets and baseline fallbackProps. The `tokens:`
  // block is populated from the agent's extracted tokens when available, and
  // otherwise falls back to the empty colors/spacing/radii boilerplate.
  lines.push(
    ``,
    `stylesheets: []`,
    `globalCss: ""`,
    ``,
    ...renderTokensLines(args.tokens),
    ``,
    `fallbackProps:`,
    `  - name: children`,
    `    type: expression`,
    `    label: Content`,
    `  - name: className`,
    `    type: string`,
    `    label: Class Name`,
    `  - name: style`,
    `    type: expression`,
    `    label: Style Object`,
  );

  // scope is an array of export names; the schema rejects object form.
  lines.push(``, `scope:`);
  if (args.components.length === 0) {
    lines.push(`  []`);
  } else {
    for (const c of args.components) lines.push(`  - ${yamlString(c.name)}`);
  }

  // Each component needs label + tagName + category + snippet, plus a `props`
  // array so the Properties panel has editors to render. The renderer merges
  // the agent's authored props with a baseline of children / className /
  // style. The agent rarely thinks to include those, and the editor UI needs
  // them.
  lines.push(``, `components:`);
  if (args.components.length === 0) {
    lines.push(`  []`);
  } else {
    for (const c of args.components) {
      const snippet = componentInsertSnippet(c);
      lines.push(
        `  - label: ${yamlString(c.name)}`,
        `    tagName: ${yamlString(c.name)}`,
        `    category: ${yamlString(c.category?.trim() || 'Components')}`,
        `    snippet: ${yamlString(snippet)}`,
      );
      if (c.description?.trim()) {
        lines.push(`    description: ${yamlString(c.description.trim())}`);
      }
      if (c.usage?.trim()) {
        lines.push(...renderYamlBlockScalar('usage', c.usage.trim(), 4));
      }
      lines.push(`    props:`);
      for (const p of mergeWithBaselineProps(c.props ?? [])) lines.push(renderPropYaml(p));
    }
  }

  lines.push(``, ...renderTypographyLines(args.typography));

  return lines;
}

function renderDsYaml(args: {
  framework: 'react' | 'vue';
  name: string;
  docs?: ProposedConfigPatch['docs'];
  components: ProposedComponent[];
  repo: string;
  styleCache?: ProposedConfigPatch['styleCache'];
  peers?: ProposedConfigPatch['peers'];
  tokens?: ProposedConfigPatch['tokens'];
  typography?: ProposedConfigPatch['typography'];
}): string {
  const header = [
    `# Generated by Statecraft Import Design System from Repo`,
    `# Source repo: ${args.repo}`,
    `# Framework: ${args.framework}`,
    `#`,
    `# source.live signals to the canvas resolver that the bundle is hosted`,
    `# on Backend storage and to read bundleStorageId / bundleCssStorageId off`,
    `# the row. publishLiveManifestViaToken (the rotation mutation) also`,
    `# rejects rows whose yaml doesn't declare a live source, so this MUST`,
    `# stay live for the publish to succeed.`,
    ``,
  ];
  return (
    header
      .concat(
        editorSurfaceLines({
          name: args.name,
          docs: args.docs,
          components: args.components,
          styleCache: args.styleCache,
          peers: args.peers,
          tokens: args.tokens,
          typography: args.typography,
        }),
      )
      .join('\n') + '\n'
  );
}

function renderStatecraftYaml(
  config: ProposedConfigPatch,
  components: ProposedComponent[],
  editor: { name: string; styleCache?: ProposedConfigPatch['styleCache'] },
): string {
  // Single source of truth for this design system. The editor surface
  // (name / source / scope / components / tokens / fallbackProps) is emitted
  // first and is byte-identical to what `dsYaml` seeds the row with, so the
  // daemon's `strip_ci_only_blocks` mirror round-trips losslessly onto the row
  // (issue #49 follow-up). The CI-only build blocks (build / install /
  // tailwind.build / cssEngine / aliases / …) follow and are stripped before
  // the row is stored. Sections are present only when their config is
  // non-empty.
  const sections: string[] = [
    `# Generated by Statecraft Import Design System from Repo.`,
    `# Commit this next to your bundle entry. Build config (below) drives the`,
    `# daemon + CI build; scope/components (above) drive the canvas palette.`,
    `# Re-publish from CI with:`,
    `#   statecraft design-system publish --manifest statecraft.yaml --slug <slug> --server <editor address> --token $STATECRAFT_TOKEN`,
    ``,
  ];

  // Editor surface, shared verbatim with `dsYaml`. `source.live` here also
  // satisfies publishLiveManifestViaToken / load_manifest, which both require
  // the manifest to declare a live source.
  sections.push(
    ...editorSurfaceLines({
      name: editor.name,
      components,
      styleCache: editor.styleCache,
      // From `config` directly so the editor surface stays byte-identical to
      // `dsYaml` (both read the same extracted docs / peers / tokens /
      // typography), which the strip_ci_only_blocks round-trip requires.
      peers: config.peers,
      docs: config.docs,
      tokens: config.tokens,
      typography: config.typography,
    }),
  );

  sections.push(``, `# --- Build config (CI-only; stripped before the row is stored) ---`);
  // The CI build blocks are emitted by the shared `renderCiBuildBlocks` so this
  // durable manifest and the try_build minimal manifest (bundlerRunner.ts)
  // cannot drift on field shape. See that helper's comment for why.
  sections.push(...renderCiBuildBlocks(config));

  // `scope:` and `components:` are not re-emitted here. They are part of the
  // editor surface above, so they survive `strip_ci_only_blocks` onto the row.

  return sections.join('\n') + '\n';
}

// Shared CI-only build blocks: `build:` / `install:` / `tailwind.build:` /
// `cssEngine:` / `resolveConditions:` / `aliases:` / `scssShared:` / `defines:`.
// Emitted identically by both manifest emitters, the durable statecraft.yaml
// (renderStatecraftYaml, above) and the try_build minimal manifest
// (bundlerRunner.renderMinimalManifest). One emitter matters here because the
// Rust daemon reads only `tailwind.build` (live_source/manifest.rs), so when
// the try_build emitter previously drifted to a flat `tailwind:\n  mode:` shape
// it parsed as TailwindMode::None and shipped a 0-byte-CSS bundle while
// finalize built correctly, and the agent burned all its attempts chasing a
// phantom. The two emitters have to agree on every build field, so route both
// through here.
//
// `styleCache:` is deliberately not emitted here. The durable path carries it
// in the editor surface (for the strip_ci_only_blocks round-trip) while the
// minimal path emits it as a standalone block, so each caller handles
// styleCache itself.
export function renderCiBuildBlocks(config: ProposedConfigPatch): string[] {
  const out: string[] = [];
  const isRepoBundler = Boolean(config.bundler && config.bundler !== 'legacy');

  out.push(`build:`);
  if (config.framework) out.push(`  framework: ${config.framework}`);
  if (isRepoBundler) {
    out.push(`  bundler: ${config.bundler}`);
    if (config.bundlerConfig) out.push(`  bundlerConfig: ${yamlString(config.bundlerConfig)}`);
    if (config.bundlerRoot) out.push(`  bundlerRoot: ${yamlString(config.bundlerRoot)}`);
  }
  if (config.entrySource) {
    out.push(...renderYamlBlockScalar('entrySource', config.entrySource, 2));
  } else if (config.entry) out.push(`  entry: ${config.entry}`);
  if (config.frame) out.push(`  frame: ${config.frame}`);
  // Inline frame wrapper as a YAML literal block scalar. Mutually exclusive
  // with `frame` (the daemon rejects both), so only emit it when there is no
  // path frame.
  if (config.frameSource && !config.frame) {
    out.push(...renderYamlBlockScalar('frameSource', config.frameSource, 2));
    if (config.frameLanguage) out.push(`  frameLanguage: ${config.frameLanguage}`);
  }
  // App-install hook, independent of the wrapper above (a plugin library
  // normally needs both), with the same path-or-inline exclusivity.
  if (config.frameInstall) out.push(`  frameInstall: ${config.frameInstall}`);
  else if (config.frameInstallSource) {
    out.push(...renderYamlBlockScalar('frameInstallSource', config.frameInstallSource, 2));
  }
  // Legacy-only keys: when `build.bundler` selects the repo's own bundler, the
  // repo's own config supplies plugins and there is no built-in Vite scratch
  // package.json. Emit these only in legacy mode.
  if (!isRepoBundler) {
    // Extra Vite plugins the repo's own build applies and ours does not. Same
    // path-or-inline exclusivity again. It rides `build:`, so it is CI-only and
    // never reaches the editor row.
    if (config.plugins) out.push(`  plugins: ${config.plugins}`);
    else if (config.pluginsSource) {
      out.push(...renderYamlBlockScalar('pluginsSource', config.pluginsSource, 2));
    }
    // Scratch-only npm packages. Rides `build:` too, so CI-only.
    if (config.extraPackages && Object.keys(config.extraPackages).length > 0) {
      out.push('  extraPackages:');
      for (const [name, range] of Object.entries(config.extraPackages)) {
        out.push(`    ${JSON.stringify(name)}: ${JSON.stringify(range)}`);
      }
    }
  }

  if (
    config.installCwd ||
    config.installCommand ||
    config.packageManager ||
    config.skipInstall !== undefined ||
    config.runInstallScripts !== undefined ||
    config.workspaceBuildCommand ||
    config.verifyCommand ||
    (config.registry && Object.keys(config.registry).length > 0)
  ) {
    out.push(``, `install:`);
    // Quote both. These are free-form agent-authored strings (see the
    // `installCommand` / `installCwd` fields in dsImport/tools.ts, which apply
    // no shape validation), and this block is emitted into the durable
    // statecraft.yaml the user commits. A command containing `: `, a leading
    // `>`/`*`/`&`/`{`, or a trailing ` #` produces a mis-parsed or invalid
    // manifest, permanently. `workspaceBuildCommand` below already does this.
    if (config.installCwd) out.push(`  installCwd: ${yamlString(config.installCwd)}`);
    if (config.installCommand) out.push(`  installCommand: ${yamlString(config.installCommand)}`);
    if (config.packageManager) out.push(`  packageManager: ${yamlString(config.packageManager)}`);
    if (config.skipInstall) out.push(`  skipInstall: true`);
    if (config.runInstallScripts) out.push(`  runInstallScripts: true`);
    if (config.workspaceBuildCommand)
      out.push(`  workspaceBuildCommand: ${yamlString(config.workspaceBuildCommand)}`);
    if (config.verifyCommand)
      out.push(`  verifyCommand: ${yamlString(config.verifyCommand)}`);
    if (config.registry && Object.keys(config.registry).length > 0) {
      out.push(`  registry:`);
      // Sorted, so a re-render of an unchanged config produces an unchanged
      // manifest. Both sides quoted: a scope key opens with `@`, which YAML
      // reserves.
      for (const scope of Object.keys(config.registry).sort()) {
        out.push(`    ${yamlString(scope)}: ${yamlString(config.registry[scope])}`);
      }
    }
  }

  if (config.nodeVersion) {
    out.push(``, `node:`);
    if (config.nodeManager) out.push(`  manager: ${config.nodeManager}`);
    // Always quoted: unquoted `22.10` parses as float `22.1` and is refused.
    out.push(`  version: ${yamlQuotedString(config.nodeVersion)}`);
  }

  // Legacy-only CSS / resolver blocks: in repo-bundler mode, the repo's own
  // bundler config already handles Tailwind, CSS engines, resolve conditions,
  // and SCSS preprocessors.
  if (!isRepoBundler) {
    // Tailwind build config is nested under `tailwind.build:`, the only shape the
    // Rust `load_manifest` parses (and `strip_ci_only_blocks` strips). A flat
    // `tailwind:\n  mode:` silently parses as no-Tailwind on the Rust side.
    if (config.tailwindMode && config.tailwindMode !== 'none') {
      out.push(``, `tailwind:`, `  build:`);
      out.push(`    mode: ${config.tailwindMode}`);
      if (config.tailwindGlobalsCss?.length) {
        out.push(`    globalsCss:`);
        for (const p of config.tailwindGlobalsCss) out.push(`      - ${p}`);
      }
      if (config.tailwindConfig) out.push(`    config: ${config.tailwindConfig}`);
      if (config.tailwindContent?.length) {
        out.push(`    content:`);
        for (const p of config.tailwindContent) out.push(`      - ${yamlString(p)}`);
      }
    }

    if (config.cssEngine) {
      out.push(``, `cssEngine: ${config.cssEngine}`);
      if (config.pandaConfig) out.push(`pandaConfig: ${config.pandaConfig}`);
    }

    if (config.resolveConditions?.length) {
      out.push(``, `resolveConditions:`);
      for (const c of config.resolveConditions) out.push(`  - ${c}`);
    }
  }

  if (config.aliases?.length) {
    out.push(``, `aliases:`);
    for (const a of config.aliases) {
      out.push(`  - name: ${yamlString(a.name)}`);
      // Sibling keys of a list item sit at indent 4, so the block scalar's
      // body lands at 6, which is what renderYamlBlockScalar's keyIndent + 2
      // gives.
      if (a.source) out.push(...renderYamlBlockScalar('source', a.source, 4));
      else if (a.path) out.push(`    path: ${yamlString(a.path)}`);
    }
  }

  if (!isRepoBundler) {
    // Scalar or list (issue #249). A single path stays a scalar, which is what
    // most manifests are, and a one-element sequence reads as churn in a diff.
    const scssShared = Array.isArray(config.scssShared)
      ? config.scssShared.filter((s) => s.trim())
      : config.scssShared?.trim()
        ? [config.scssShared.trim()]
        : [];
    if (scssShared.length === 1) {
      out.push(``, `scssShared: ${yamlString(scssShared[0])}`);
    } else if (scssShared.length > 1) {
      out.push(``, `scssShared:`);
      for (const s of scssShared) out.push(`  - ${yamlString(s)}`);
    }

    if (config.scssLoadPaths?.length) {
      out.push(``, `scssLoadPaths:`);
      for (const p of config.scssLoadPaths) out.push(`  - ${yamlString(p)}`);
    }
  }

  if (config.defines?.length) {
    out.push(``, `defines:`);
    for (const d of config.defines) {
      out.push(`  - key: ${yamlString(d.key)}`);
      out.push(`    value: ${yamlQuotedString(d.value)}`);
    }
  }

  return out;
}

// Mirror of `yamlString` in src/adapters/yamlSchema.ts:
//   bare scalar when the content is safe word/URL chars (no leading @);
//   otherwise JSON-escape to a double-quoted YAML scalar.
function yamlString(s: string): string {
  if (/^[\w\-./@]+$/.test(s) && !s.startsWith('@')) return s;
  return JSON.stringify(s);
}

// Render a multi-line string as a YAML literal block scalar (`key: |`).
// Content lines are indented two spaces past the key so YAML treats them
// as the block body. Used for `build.frameSource` in the durable
// statecraft.yaml manifest.
function renderYamlBlockScalar(key: string, value: string, keyIndent: number): string[] {
  const keyPad = ' '.repeat(keyIndent);
  const bodyPad = ' '.repeat(keyIndent + 2);
  const out = [`${keyPad}${key}: |`];
  for (const line of value.replace(/\n+$/, '').split('\n')) {
    out.push(line.length ? `${bodyPad}${line}` : '');
  }
  return out;
}

// Always-quoted form. Use it for fields the schema requires to be strings even
// when the content looks like a YAML literal (`false`, `0`, `null`, `yes`,
// version-like dotted numbers). The YAML loader parses bare scalars to their
// typed form, which then fails Zod's `z.string()` check downstream.
function yamlQuotedString(s: string): string {
  return JSON.stringify(s);
}

// Baseline props every emitted component picks up unless the agent already
// supplied them. Lifted from `none_template`'s `fallbackProps` so behaviour
// matches the rest of the editor. `none_template` applies them as a catch-all
// for elements outside `components[]`, but listed components need their own
// props, so we copy them onto each emitted entry.
const BASELINE_PROPS: ProposedComponentProp[] = [
  { name: 'children', type: 'expression', label: 'Content', group: 'content' },
  { name: 'className', type: 'string', label: 'Class Name', group: 'appearance' },
  { name: 'style', type: 'expression', label: 'Style Object', group: 'appearance' },
];

function mergeWithBaselineProps(authored: ProposedComponentProp[]): ProposedComponentProp[] {
  const seen = new Set(authored.map((p) => p.name));
  const out = [...authored];
  for (const baseline of BASELINE_PROPS) {
    if (!seen.has(baseline.name)) out.push(baseline);
  }
  return out;
}

function renderPropYaml(prop: ProposedComponentProp): string {
  const label = prop.label?.trim() || humanise(prop.name);
  const lines = [
    `      - name: ${yamlString(prop.name)}`,
    `        type: ${prop.type}`,
    `        label: ${yamlString(label)}`,
  ];
  if (prop.defaultValue !== undefined && prop.defaultValue !== '') {
    // The schema accepts string | number | boolean. We emit a quoted string
    // for stability: it keeps the on-disk YAML uniform across existing demos
    // and avoids YAML's auto-typing ambiguity (`false`, `0`, `null`, `yes`).
    lines.push(
      `        defaultValue: ${yamlQuotedString(String(prop.defaultValue))}`,
    );
  }
  if (prop.group) lines.push(`        group: ${prop.group}`);
  if (prop.options && prop.options.length > 0) {
    lines.push(`        options:`);
    for (const o of prop.options) {
      lines.push(`          - label: ${yamlString(o.label)}`);
      lines.push(`            value: ${yamlQuotedString(String(o.value))}`);
    }
  }
  return lines.join('\n');
}

function humanise(camelOrKebab: string): string {
  const spaced = camelOrKebab
    .replace(/[-_]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim();
  if (!spaced) return camelOrKebab;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}
