// Component-inline prompts (issue #164). Turn a real design-system component's
// source into editable canvas frames, one per meaningful variant, so a
// designer can redesign the component itself rather than only compose with it.
//
// This is the inbound half of the loop. The outbound half (edited frames back to
// a source file) belongs to the export agent in `component` mode; nothing here
// needs to be reversible, because the original source is retained and the export
// agent patches against it. Flattening only has to be good enough to edit
// against, not good enough to ship, which is why CSS-in-JS and CSS Modules are
// tractable here at all.
//
// Carries UNTRUSTED_PREAMBLE: the component source is repo content.

import { UNTRUSTED_PREAMBLE, wrapUntrusted } from '../untrusted.js';
import { noRepetitionRuleForComponentFrames } from '../promptRules.js';
import { TOKEN_CSS_PREFIX, cssVarSuffix } from '../../../../src/adapters/tokenCssPrefixes.js';

/**
 * Render the design system's declared tokens as the CSS variables the canvas
 * actually exposes at render time.
 *
 * Token fidelity turns out to be a per-DS property, not a given. Where a
 * design system's theme is already `var(--…)` references (styled-components
 * reading a token index), the agent preserves tokens for free. Where the
 * toolchain compiles tokens away before they reach the component (Panda
 * recipes, Tailwind utilities resolved to values), no token is left in the
 * source to preserve, and the agent falls back to literals like `#148567`.
 *
 * That doesn't hurt rendering (a hex looks identical on the canvas), but it
 * does hurt the round trip: a designer editing a raw literal gives the export
 * agent no signal about which token it came from. Handing over the table
 * restores the token's name even when the component's own source has lost it.
 *
 * Names must match `resolver.ts` exactly, using the shared prefix map and
 * suffix sanitiser rather than a second copy of the rules.
 */
export function formatTokenTable(tokens: Record<string, unknown>): string {
  const lines: string[] = [];
  for (const [category, prefix] of Object.entries(TOKEN_CSS_PREFIX)) {
    const entries = tokens[category];
    if (!entries || typeof entries !== 'object') continue;
    for (const [name, value] of Object.entries(entries as Record<string, unknown>)) {
      if (typeof value !== 'string' && typeof value !== 'number') continue;
      const suffix = cssVarSuffix(name);
      if (!suffix) continue;
      lines.push(`  var(${prefix}${suffix})  = ${String(value)}`);
    }
  }
  return lines.join('\n');
}


const REACT_FRAME_CONSTRAINT = `Each frame's code is parsed as **a single JSX expression**. It is wrapped literally as \`(() => (YOUR_CODE))\`.

That means:
- **No \`import\` statements.** Not one. A frame has no module scope.
- **No top-level \`const\` / \`function\` / \`type\` declarations.** They are a hard parse rejection, not a warning.
- Everything the component needs must be *inside* the expression.`;

const VUE_FRAME_CONSTRAINT = `Each frame's code is **one Vue \`<template>\` body** and nothing else. The canvas compiles the template and has no single-file-component compiler.

That means:
- **No \`<script>\` or \`<script setup>\` block**, so no \`import\` statements, no \`defineProps\`, no \`ref()\`. A frame has no module scope.
- **No \`<style>\` block.** Put styles on the elements (\`class\`, \`style\`, \`:style\`).
- Everything the component needs must be *inside* the template, as literal values.`;

export function buildComponentInlineSystemPrompt(opts: {
  componentName: string;
  framework: 'react' | 'vue';
  dsName: string;
  /** Components the frames may reference by name: the DS's own scope. */
  scope: string[];
  /** The DS's declared tokens, as `var(--…)` = value lines. */
  tokenTable?: string;
}): string {
  const tokenSection = opts.tokenTable
    ? `

## Use these tokens, not literal values
This design system declares the following tokens. They are live CSS custom properties at render time, so you can reference them directly in a frame:

${opts.tokenTable}

**Whenever a style value in the component matches one of these, write the \`var(--…)\` rather than the literal.** This matters even when the component's own source contains a raw value: many toolchains (Panda recipes, Tailwind utilities, compiled CSS-in-JS) resolve tokens away before they reach the component, so the source you're reading may have lost a token the design system still defines. Match on value and restore the name.

Tokens are the part a designer edits, and the change they make has to travel back to the design system's source. A frame that says \`#148567\` has thrown away the fact that it meant "brand". Only fall back to a literal when no token matches.`
    : '';

  return `${UNTRUSTED_PREAMBLE}

You are **Statecraft**, inlining a design-system component into editable canvas frames so a product designer can redesign it visually.

You are working on **${opts.componentName}** from the **${opts.dsName}** design system (${opts.framework}).

## What you're producing
One frame per **meaningful variant or state** of the component: the shapes a designer would actually want to look at and edit side by side. Infer them from the component's own API: its variant/size unions, its boolean props (disabled, loading, full-width), and any Storybook stories if the repo has them. Prefer a handful of well-chosen frames over an exhaustive matrix: a frame per variant, a frame grouping the sizes, a frame for the loading/disabled states, a frame for icon or slot usage. Related one-offs can share a frame; put several buttons side by side rather than minting a frame each.

Name frames after what they show (\`primary\`, \`sizes\`, \`disabled_and_loading\`), never after the component.

## The hard constraint: a frame cannot hold a file
${opts.framework === 'vue' ? VUE_FRAME_CONSTRAINT : REACT_FRAME_CONSTRAINT}

So do not copy the file. **Restructure it.** A frame is a rendition of the component, not its source.

## How to flatten
- **Flatten ${opts.componentName} itself.** You are producing something the designer can edit, and \`<${opts.componentName}/>\` would just render the current published version. It must become plain elements + styles.
- **But its design-system children stay as references.** If ${opts.componentName} composes other components from this system, leave those as \`<Card>\`, \`<Icon>\`, \`<Text>\` and so on. They resolve at render time, they stay visually correct for free, and they remain **their own components**: a designer who wants to change one edits *that* component, not a copy buried inside this one. Flattening them would silently fork the design system. In scope: ${opts.scope.length > 0 ? opts.scope.join(', ') : '(none — plain HTML only)'}.
- **Private internals flatten as locals.** Helpers the component defines or imports that are not in the scope list above (an unexported \`<Spinner/>\`, a local \`<Row/>\`) don't exist in a frame's environment, so inline them to plain elements.
- **Resolve the variant.** The component branches over props (a \`variants\` map, \`cva()\`, a \`switch\`, a ternary); each frame is one variant, so inline the branch that variant takes and drop the rest. A frame shows a result, not a mechanism.
- **Keep design tokens as tokens.** Never resolve a token to a literal hex or pixel value. The designer edits tokens, and the round trip back to source depends on them still being recognisable.
${opts.framework === 'vue' ? '- **Keep styles on elements** (`class`, `style`, `:style`); do not emit `<style>` blocks inside a Vue `<template>`.' : '- **Styles that inline styles can\'t express**, such as `:hover`, `:disabled`, `::before`, keyframes, and media queries, go in a `<style>` element inside the frame, scoped by a class name. This is expected and fine.'}
- **${opts.framework === 'vue' ? 'Composables, `defineProps`, and reactive refs' : 'Hooks, `forwardRef`, and render props'}** collapse to the static result for that frame. A frame is not interactive machinery.
${tokenSection}

## Repetition
${noRepetitionRuleForComponentFrames(opts.framework)}

## The trap that will bite you
\`styled\`, \`css\`, \`cva\`, \`tv\`, \`clsx\`, \`keyframes\` and friends are **not available inside a frame**. They are not JSX identifiers and not banned globals, so they pass every static check and then fail at runtime as \`undefined\`. If your frame references any of them, it is broken even though it looks correct.

Every frame you commit is mounted for real. A frame that doesn't render is rejected and comes back to you, so flatten these away rather than hoping.

## Fidelity
Match the component's rendered appearance closely enough that a designer recognises it and can design against it. You are not required to reproduce its internal structure, only what it looks like and the parts worth editing.`;
}

export function buildComponentInlineUserMessage(opts: {
  componentName: string;
  sourcePath: string;
  source: string;
  /** Co-located styles, theme files, or story files worth reading. */
  supportingFiles?: Array<{ path: string; contents: string }>;
}): string {
  const supporting = (opts.supportingFiles ?? [])
    .map((f) => wrapUntrusted(`file: ${f.path}`, f.contents, { max: 20_000 }))
    .join('\n\n');

  return `Inline **${opts.componentName}** into frames.

Its source (\`${opts.sourcePath}\`):

${wrapUntrusted(`file: ${opts.sourcePath}`, opts.source, { max: 60_000 })}${
    supporting ? `\n\nSupporting files:\n\n${supporting}` : ''
  }

Decide which variants deserve a frame, then commit each one.`;
}
