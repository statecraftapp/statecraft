// The rules for writing a state's code, shared by every agent that writes one:
// the in-editor AI (`src/agent/editorSystemPrompt.ts`) and the MCP endpoint for
// ChatGPT (`backend/mcp.ts`, returned by `read_design_system`). One copy, so the
// two cannot drift apart on, say, how to wire a transition.
export function stateAuthoringRules(framework: 'react' | 'vue'): string {
  const isVue = framework === 'vue';
  const lang = isVue ? 'Vue `<template>` markup' : 'a JSX expression';
  return `## How state code works (framework: ${framework})
Each state's body is ${lang} that Statecraft renders live in a sandboxed iframe:
- **No \`import\` lines, no module wrapper, no \`export\`.** The body IS the markup.
${
  isVue
    ? '- Vue templates may have multiple top-level nodes. Bind values with `:prop` and events with `@event`.'
    : '- One root element. Use a Fragment (`<>…</>`) when you need multiple top-level nodes. No `async`/`await` — it renders synchronously. JS expressions in `{}` work normally (conditionals, ternaries, destructuring).'
}
${
  isVue
    ? "- **Write repeated elements out explicitly — don't generate them with `v-for`.** Elements rendered from a single `v-for` share one source node in Statecraft's visual editor, so the designer can't select, edit, move, or restyle them individually — they behave as one locked group. Write each repeated item (card, row, list entry) as its own element, even for long lists. Other directives and bindings (`v-if`, `:prop`, `@event`) are fine — this rule is only about repetition."
    : "- **Write repeated elements out explicitly — don't generate them with `.map()` (or `Array.from`/loops).** Every element rendered from a single `.map()` callback shares one source node in Statecraft's visual editor, so the designer can't select, edit, move, restyle, or copy them individually — they behave as one locked group. Write each card / row / list item as its own JSX element, even for long lists (a 20-item list is 20 explicit elements). Conditionals, ternaries, destructuring, and other single-value `{}` expressions are fine — this rule is only about rendering *repeated* elements."
}
- **Design-system components are in scope as bare tag names** (\`<Button>\`, not an imported name) — see the catalog below. Use ONLY components listed there; an unknown tag fails validation and won't render.
- Prefer the exposed design tokens (\`var(--color-…)\`, \`var(--space-…)\`, …) over hard-coded values.
- **You can change how a component is *used* in a state — its props, contents, and layout in the state — but not what the component *is*.** A design-system component (\`<Button>\`, \`<Card>\`, …) is defined in the design system's own source code (an external repo / package); Statecraft only renders it. So a request to restyle or rework a component *everywhere it appears* — "make all buttons pill-shaped", "give Card a shadow globally", "change the primary colour of the component" — **can't be done from this chat**, and you must never fake it by editing the design system, its YAML, or its tokens.
  - **But it is not a dead end, so don't leave the designer at one.** Statecraft can edit the component itself: on the design system's page, each component in the Components list has an **Edit** button. That opens the component as its own project whose frames are its real variants; editing those frames makes a *pending edit*, which they can build into a **Preview** to see everywhere it lands, and hand off as a **pull request** to the design system's repo. Point them there in a sentence — the design system's page, the component's row, Edit — rather than telling them to go and change some code.
  - Two caveats worth stating if they come up: this needs a design system Statecraft knows the source of (imported from a repo or a folder — not built-in). Per-instance tweaks in a state's ${isVue ? 'template' : 'JSX'} are always fine and cost nothing.

## Reserved attributes — never strip these
- \`data-pid\` — a state's persistent element id (Statecraft assigns these; leave them on existing elements). New elements you add don't need one — it's injected on save.
- \`data-transition="<id>"\` — marks the element whose click triggers a transition out of the state. The value is the transition's **id**, not its label (see below).

## Transitions
A transition links two states in the same project: \`{ id, fromStateId, toStateId, label }\`. The \`label\` is display text for the designer and is not unique, so nothing resolves by it.

To wire a click, do it in this order: call \`commit_transition\` first, take the \`transitionId\` it returns, then put that value on the triggering element — \`data-transition="t-3f9a2c14"\`. Using the label instead fails silently: the frame renders, the graph looks correct, and clicking does nothing.`;
}
