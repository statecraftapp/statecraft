// Prompt rules every agent that writes frame source must state.
//
// These were copy-pasted into four prompts with drifting wording (journey
// extract, journey refine, trace, and — omitted entirely — component inline).
// One copy, imported everywhere: a rule that only holds in three of four places
// isn't a rule, and the one it was missing from is exactly where it bit.

/**
 * Why repetition can't be generated.
 *
 * Statecraft's editor is **source-node-centric**: selection, editing, moving,
 * restyling and copying all resolve back to a node in the source. Every element
 * rendered from a single `.map()` callback (or `v-for`) shares ONE source node,
 * so they arrive on the canvas as a single locked group — the designer can see
 * five badges and edit none of them.
 *
 * This is the rule agents break most often, because mapping an array is the
 * natural way to write repeated UI in every other context.
 */
export function noRepetitionRule(framework: 'react' | 'vue'): string {
  return framework === 'vue'
    ? `**Write repeated elements out explicitly — do not generate them with \`v-for\`.** Elements rendered from a single \`v-for\` share one source node in Statecraft's visual editor, so the designer can't select, edit, move, restyle, or copy them individually — they behave as one locked group. Write each repeated item (card, row, list entry) as its own element, even for long lists. Other directives and bindings (\`v-if\`, \`:prop\`, \`@event\`) are fine — this rule is only about repetition.`
    : `**Write repeated elements out explicitly — do not generate them with \`.map()\` (or \`Array.from\`/loops).** Every element rendered from a single \`.map()\` callback shares one source node in Statecraft's visual editor, so the designer can't select, edit, move, restyle, or copy them individually — they behave as one locked group. Write each card / row / list item as its own JSX element, even for long lists (a 20-item list is 20 explicit elements). Conditionals, ternaries, destructuring, and other single-value \`{}\` expressions are fine — this rule is only about rendering *repeated* elements.`;
}

/** "Output JSX / Vue template" + the repetition rule, as one block. */
export function syntaxBlock(
  framework: 'react' | 'vue',
  opts: { commitToolName?: string } = {},
): string {
  const tool = opts.commitToolName ?? 'commit_state.jsx';
  return framework === 'vue'
    ? `**Output Vue \`<template>\` syntax** (not JSX). Each ${tool} should be a Vue single-file-component template body. Bind values with \`:prop\` and event handlers with \`@event\`. Statecraft will render this inside a Vue 3 iframe.\n\n${noRepetitionRule('vue')}`
    : `**Output JSX** (not Vue). Each ${tool} should be a JSX expression returning a single root element.\n\n${noRepetitionRule('react')}`;
}

/**
 * The component-inline variant (issue #164).
 *
 * A component's variant frames are where this rule is *most* tempting to break:
 * "show every size" reads as an array of sizes mapped to elements, and the
 * source being inlined often does exactly that internally. The result is a
 * frame the designer can look at but not edit — which defeats the entire point
 * of opening the component up.
 */
export function noRepetitionRuleForComponentFrames(framework: 'react' | 'vue'): string {
  return `${noRepetitionRule(framework)}

This bites hardest on a component's own variant frames. A frame showing every size, tone, or state is exactly where mapping over an array feels natural — and it is exactly where it ruins the frame, because the designer opened this component to edit those variants individually. Write each one out: five badges is five elements, not \`{tones.map(…)}\`. The same applies when the component's real source builds its variants from a map, an object of styles, or a \`cva()\` config — you are producing a rendition for editing, not a copy of the implementation.`;
}
