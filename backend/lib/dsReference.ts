// Renders a compact design-system reference block for the extract /
// refinement system prompts. This is the data the agent uses to pick the
// right component, prop names, and prop shapes — without it, the agent
// hallucinates prop shapes (e.g., `OAuthOptions options={[{provider, label}]}`
// instead of the YAML's documented `{id, text, icon, onClick}` shape).
//
// Shared by the journey-worker and Backend's MCP endpoint (`read_design_system`),
// so every agent reads one reference.
//
// Source of truth is `ParsedDs` (backend/lib/dsScope.ts),
// which carries `components[]`, `tokens`, and `scopeNamespaces`. The block
// is concise — we drop enum option lists and default values to keep token
// usage bounded — but never elide the snippet, which is the single most
// information-dense field for shape-correctness.

import type { ParsedDs, DsComponentMeta, DsComponentProp } from './dsScope';

const MAX_DESC_LEN = 120;
const MAX_PROPS_INLINE = 8;

interface RenderArgs {
  parsedDs: ParsedDs;
  framework: 'react' | 'vue';
}

export function renderDsReferenceBlock(args: RenderArgs): string {
  const { parsedDs, framework } = args;
  const parts: string[] = [];

  // System-level design docs (the DS's `docs:` field) lead — principles and
  // do's/don'ts that shape every choice below. Bounded so authored prose can't
  // balloon this per-journey prompt (the documented token-cost failure mode).
  if (parsedDs.docs && parsedDs.docs.trim()) {
    parts.push('## Design system guidelines');
    parts.push(
      "The design system's own rules for building on it. Treat these — the don'ts especially — as hard constraints, not suggestions.",
    );
    parts.push(capBlock(parsedDs.docs, 2000));
    parts.push('');
  }

  // Styling-and-layout note. Surfaced at the top because past extracts
  // stripped chrome — the agent assumed only listed components were
  // allowed and emitted bare wrapper divs with no styling. The reference
  // below intentionally drops the universal `className` / `style` props
  // from each component's prop line; this section is the single place
  // where the agent learns those props exist and that plain HTML elements
  // are also valid for chrome.
  parts.push('## Styling and layout');
  parts.push(renderStylingNote(parsedDs.stylingMode, framework));
  parts.push('');

  // Component list. Grouped by category if any component carries one;
  // otherwise rendered as one flat list. Components without a `tagName`
  // skipped (filtered upstream in parseDs).
  if (parsedDs.components.length > 0) {
    parts.push('## Available components');
    parts.push(
      framework === 'vue'
        ? 'Use these as Vue tags. Each one shows a canonical snippet — match its prop names and shape.'
        : 'Use these as JSX tags. Each one shows a canonical snippet — match its prop names and shape.',
    );

    const grouped = groupByCategory(parsedDs.components);
    for (const { category, items } of grouped) {
      if (category) parts.push(`\n### ${category}`);
      for (const c of items) {
        parts.push(renderComponent(c));
      }
    }

    // Everything else the YAML puts in scope. A `components:` block documents
    // the components worth a prop table, but `scope:` is what the runtime
    // actually binds — and the gap between them is mostly icons, which
    // component snippets keep referencing (`Icon={IconPlus}`) without ever
    // saying which ones exist. Withholding the list exactly when the DS is
    // best documented is what invited agents to guess plausible sibling names
    // and ship JSX that ReferenceErrors on the canvas.
    const documented = new Set(parsedDs.components.map((c) => c.tagName));
    const undocumented = parsedDs.scope
      .map(boundName)
      .filter((n) => !documented.has(n));
    if (undocumented.length > 0) {
      // Truncate on a name boundary, never mid-identifier — a half-written
      // name reads as a real one. And say so when it happens, because the
      // "exhaustive" claim below stops being true the moment we cut.
      const shown: string[] = [];
      let budget = SCOPE_LIST_CHAR_BUDGET;
      for (const name of undocumented) {
        if (budget - name.length - 2 < 0) break;
        budget -= name.length + 2;
        shown.push(name);
      }
      const truncated = shown.length < undocumented.length;
      parts.push('\n### Also in scope');
      parts.push(
        truncated
          ? `Usable by name but not documented above — mostly icons and small primitives. ${shown.length} of ${undocumented.length} shown; others exist but aren't listed here, so prefer a name you can see.`
          : 'Usable by name but not documented above — mostly icons and small primitives. **This list is exhaustive: a name that is not here or in the catalog above is not available, however plausible it looks.**',
      );
      parts.push('');
      parts.push(shown.join(', '));
    }
  } else if (parsedDs.scope.length > 0) {
    // No components block authored — fall back to the v1 scope dump.
    parts.push('## Available components');
    parts.push(
      'Only these component names are exposed. The design-system YAML has no detailed `components:` block, so prop shapes aren\'t documented — read the source code on the repo to learn the real prop interfaces before using each one.',
    );
    parts.push('');
    parts.push(parsedDs.scope.join(', '));
  }

  // Namespace bindings (e.g., `<Icons.Heart>` style usage). Surface only
  // when the YAML actually declares them — otherwise the prompt invites
  // hallucination.
  if (parsedDs.scopeNamespaces.length > 0) {
    parts.push('\n## Namespace bindings');
    parts.push(
      `These names bind entire modules under a dotted path. Use as \`<${parsedDs.scopeNamespaces[0]}.MemberName>\`:`,
    );
    parts.push(parsedDs.scopeNamespaces.map((ns) => `- \`${ns}\``).join('\n'));
  }

  // Tokens as CSS variables. Statecraft exposes `tokens.*` as
  // `var(--<group>-<key>)` inside every state iframe. The block lists
  // each token with its resolved value so the agent can match by value
  // when the source uses a literal — `#0069ff` in the source ↔
  // `var(--color-primary)` in the canvas — without having to trust the
  // source's theme-constant *name* (which can drift from the YAML).
  const tokenLines = renderTokensBlock(parsedDs);
  if (tokenLines) {
    parts.push('\n## Design tokens');
    parts.push(
      'These — and ONLY these — CSS variables exist in the canvas. Each token shows its resolved value; **before you write a hex/rgb literal, scan this list and use the matching `var(--…)` if one exists**. Token names preserve the YAML key\'s casing (a source constant `textFaint` is `var(--color-textFaint)`). Do not invent a `var(--…)` name that isn\'t listed (an undefined CSS variable renders as nothing) — but DO swap a literal for a token when the value matches. Why this matters: literals freeze at extraction time and ignore later rebrands of the design system; tokens follow them.',
    );
    parts.push(tokenLines);
  }

  // Worked examples for "what if the source repo uses a component that
  // isn't in the scope above". This is the gap left by the original
  // single-sentence instruction; concrete examples are far stickier.
  parts.push('\n## When the source repo uses a component you don\'t have');
  parts.push(
    `If the journey's source code uses a component not in the list above:
- **Decompose**: \`<EmailField label="Email" />\` → \`<FormField><Label>Email</Label><Input type="email" /></FormField>\`. Reproduce the *visual intent*, not the source structure.
- **Substitute the closest layout primitive**: a custom \`<PageShell>\` becomes \`<ContentWrapper>\` (or whatever your scope's outer container is). A custom \`<Section>\` is usually just a \`<Card>\` or a \`<div>\` with spacing.
- **Inline the icon as an SVG**: if your scope has no icon component, inline a minimal SVG matching the source's icon style — most apps use a stroke set like Lucide/Feather: \`<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="…"/></svg>\`. **Do NOT use an emoji or Unicode glyph** (📥, ✓, 🗑) — they render with inconsistent sizing/color and visibly cheapen the result. Reuse the source's actual icon path data when you can find it; otherwise approximate the shape.
- **Never invent a new component name**. The validator will reject any tag not in the list above; the canvas would error at render time anyway.

## Putting a component where it belongs
A component's \`Usage:\` note above is not advice, it is the component's contract with its parent. Several of these render **more than one root element**, or roots carrying grid/flex classes meant for a specific container — so where you put them changes what they look like.

- When a Usage note names the parent a component must sit in, **reproduce that parent exactly and put the component directly inside it**, as its own child.
- **Do not add a wrapper** between them, and do not give that wrapper its own layout. An extra \`<div>\` with its own \`display: grid\` re-parents the component's roots into a grid they weren't written for, and their column spans then mean something different: four cards written to span 3 of 12 become four cards spanning 3 of 4, i.e. one per row.
- If the layout still looks wrong, the fix is the parent's own classes — not another level of nesting.`,
  );

  return parts.join('\n');
}

// The styling note is the single place the agent learns that plain HTML
// elements accept className/style and how chrome should be styled. It branches
// on whether Tailwind is actually loaded into the canvas frame for this DS
// (parsedDs.stylingMode), because utility classes are dead weight when it isn't.
function renderStylingNote(
  stylingMode: 'tailwind' | 'inline',
  framework: 'react' | 'vue',
): string {
  const classAttr = framework === 'vue' ? '`class`' : '`className`';
  if (stylingMode === 'tailwind') {
    const verb = framework === 'vue' ? 'class values' : 'className values';
    const copy = framework === 'vue' ? 'wrapping markup' : 'wrapping JSX';
    return `Every component listed below AND every plain HTML element (\`<div>\`, \`<header>\`, \`<main>\`, \`<aside>\`, \`<nav>\`, …) accepts ${classAttr}. **The utility classes the source repo uses resolve in the canvas** — either the frame loads Tailwind, or the design system's own compiled stylesheet already contains them — so use the same ones you see in the source files (\`flex\`, \`min-h-screen\`, \`bg-surface-50\`, \`px-5\`, \`border-b\`, \`gap-3\`, \`grid-cols-12\`, \`col-span-3\`, …). For chrome and page-level layout — backgrounds, headers, sidebars, page wrappers, spacing — copy the source's ${copy} verbatim onto plain HTML elements, including its ${verb}. Do NOT translate the source's classes into inline \`style\` objects here, and do not add extra wrappers to reproduce a layout the classes already produce. \`commit_state\` checks every class you write against the stylesheet this design system actually shipped and tells you the nearest real name if one is missing — so a class that turns out not to exist comes back as a correction, not as a silently unstyled element. Style an element inline only when the class it needs is genuinely absent. Only the *interactive* contents (buttons, cards, inputs, dialogs) need to come from the component catalog below.`;
  }
  // Inline mode: Tailwind is NOT loaded into this DS's canvas frame.
  const styleAttr = framework === 'vue' ? '`:style`' : '`style={{}}`';
  const example =
    framework === 'vue'
      ? '`:style="{ display: \'grid\', gridTemplateColumns: \'200px 1fr\', background: \'#0b0c10\' }"`'
      : '`style={{ display: \'grid\', gridTemplateColumns: \'200px 1fr\', background: \'#0b0c10\' }}`';
  return `Every component listed below AND every plain HTML element (\`<div>\`, \`<header>\`, \`<main>\`, \`<aside>\`, \`<nav>\`, …) accepts ${classAttr} and a ${styleAttr} object. **This design system does NOT load Tailwind into the canvas**, so utility classes like \`flex\`, \`grid-cols-[200px_1fr]\`, \`bg-[#0b0c10]\` render NOTHING — they produce unstyled markup. Style chrome and page-level layout (backgrounds, headers, sidebars, page wrappers, spacing) with inline ${styleAttr} objects instead. Get the values by reading the source's own style definitions — \`styled\`/\`css\` template literals (styled-components / Linaria / Emotion), CSS Modules, or plain CSS — and translate the declarations into a style object. e.g. \`styled.div\\\`display:grid;grid-template-columns:200px 1fr;background:#0b0c10\\\`\` → ${example}. For each color/length value you find in the source, **scan the Design tokens section below first**: each token shows its resolved value, so a source \`#0069ff\` that matches \`var(--color-primary)\` = \`#0069ff\` should become \`var(--color-primary)\`, not the literal. Only when no listed token has the value should you fall back to the raw literal (\`#0b0c10\`, \`16px\`). Don't invent a \`var(--…)\` name that isn't listed (an undefined CSS variable renders as nothing). Why this matters: literals freeze at extraction time and ignore design-system rebrands; tokens follow them. The DS components carry their own compiled styles — do not restyle them; only the *interactive* contents come from the component catalog below.`;
}

function renderComponent(c: DsComponentMeta): string {
  const heading = `\n#### \`<${c.tagName}>\``;
  const desc = c.description ? clipLine(c.description) : undefined;
  const snippet = c.snippet ? `\`\`\`\n${c.snippet}\n\`\`\`` : undefined;
  const propsLine = renderPropsInline(c.props);
  const lines = [heading];
  if (desc) lines.push(desc);
  if (snippet) lines.push(snippet);
  if (propsLine) lines.push(propsLine);
  if (c.usage && c.usage.trim()) lines.push(`Usage: ${capBlock(c.usage, 400)}`);
  if (c.docsUrl) lines.push(`Docs: ${c.docsUrl}`);
  return lines.join('\n');
}

function renderPropsInline(props: DsComponentProp[]): string | undefined {
  if (!props || props.length === 0) return undefined;
  // Skip the universal `children` / `className` / `style` triplet — they're
  // implicit on every component and not worth a line each.
  const meaningful = props.filter((p) => !UNIVERSAL_PROPS.has(p.name));
  if (meaningful.length === 0) return undefined;

  const head = meaningful.slice(0, MAX_PROPS_INLINE).map((p) => {
    const type = p.type ? `:${p.type}` : '';
    return `${p.name}${type}`;
  });
  const more = meaningful.length > MAX_PROPS_INLINE ? `, +${meaningful.length - MAX_PROPS_INLINE} more` : '';
  return `Props: \`${head.join(', ')}\`${more}`;
}

const UNIVERSAL_PROPS = new Set(['children', 'className', 'style']);

function clipLine(s: string): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_DESC_LEN ? flat.slice(0, MAX_DESC_LEN - 1) + '…' : flat;
}

// Bound a multi-line Markdown block (DS guidelines / component usage) so
// authored prose can't balloon this per-journey prompt. Preserves newlines
// (unlike `clipLine`, which flattens to a single line for menu descriptions).
// ~3k tokens of bare identifiers, which comfortably fits a curated icon set
// (Twenty UI declares 434). It rides the cached system prompt, so it's paid
// for once per run, not once per turn. A DS that declares thousands of names
// gets cut, and the copy says so.
const SCOPE_LIST_CHAR_BUDGET = 12000;

// `scope:` entries may be written `Source as Alias`; the alias is the name the
// runtime binds and therefore the only one an agent can write. Mirrors
// SCOPE_ALIAS_RE in src/adapters/resolverShared.ts.
function boundName(entry: string): string {
  const m = /^([\w$]+)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(entry.trim());
  return m ? m[2] : entry.trim();
}

function capBlock(s: string, max: number): string {
  const t = s.trim();
  if (t.length <= max) return t;
  return t.slice(0, max).trimEnd() + ' …[truncated]';
}

interface CategoryGroup {
  category: string | null;
  items: DsComponentMeta[];
}

function groupByCategory(components: DsComponentMeta[]): CategoryGroup[] {
  const byCat = new Map<string | null, DsComponentMeta[]>();
  for (const c of components) {
    const k = c.category ?? null;
    const arr = byCat.get(k);
    if (arr) arr.push(c);
    else byCat.set(k, [c]);
  }
  // Stable iteration order: nulls last, otherwise insertion order from
  // the YAML.
  const entries = [...byCat.entries()];
  entries.sort((a, b) => {
    if (a[0] === null) return 1;
    if (b[0] === null) return -1;
    return 0;
  });
  return entries.map(([category, items]) => ({ category, items }));
}

// Mirror of `cssVarSuffix` in src/adapters/resolver.ts — keep the two in sync.
// The resolver emits each token as `<prefix><cssVarSuffix(key)>`, preserving
// case and only collapsing illegal-in-an-identifier characters to `-`. So a
// YAML key `textFaint` becomes `--color-textFaint` (case-faithful to source)
// and `in_progress` becomes `--color-in-progress`.
function cssVarSuffix(name: string): string {
  return name
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function renderTokensBlock(parsedDs: ParsedDs): string | null {
  const t = parsedDs.tokens;
  const lines: string[] = [];
  // varPrefix values match TOKEN_CSS_PREFIX in src/adapters/resolver.ts exactly.
  // Each token is rendered with its resolved value (`var(--…)` = `<value>`) so
  // the agent can match a source literal back to a token without having to
  // trust the source's theme-constant *name*. Non-scalar values (nested
  // objects) are skipped — Statecraft only mirrors scalar tokens to CSS vars.
  const addGroup = (group: string, varPrefix: string, raw: Record<string, unknown> | undefined) => {
    if (!raw || typeof raw !== 'object') return;
    const entries = Object.entries(raw).filter(
      ([, v]) => typeof v === 'string' || typeof v === 'number',
    );
    if (entries.length === 0) return;
    lines.push(`- **${group}** (${entries.length}):`);
    for (const [key, value] of entries) {
      lines.push(
        `  - \`var(${varPrefix}${cssVarSuffix(key)})\` = \`${String(value)}\``,
      );
    }
  };
  addGroup('Colors', '--color-', t.colors);
  addGroup('Spacing', '--space-', t.spacing);
  addGroup('Radii', '--radius-', t.radii);
  addGroup('Font sizes', '--font-size-', t.fontSizes);
  return lines.length > 0 ? lines.join('\n') : null;
}
