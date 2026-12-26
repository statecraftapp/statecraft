// Proposal-agent prompts (issue #208). The agent reads a Statecraft design +
// the user's real repo (read-only) and writes an **implementation plan** it
// publishes as a GitHub issue — a plan, never code. Carries UNTRUSTED_PREAMBLE
// (repo content the agent reads is untrusted); the design from `read_design`
// is trusted Statecraft data.

import { UNTRUSTED_PREAMBLE, wrapUntrusted } from '../untrusted.js';
import type { ClaimedProposalRun } from '../backendClient.js';

export function buildProposalSystemPrompt(opts: {
  framework: 'react' | 'vue';
  exportUnit: ClaimedProposalRun['exportUnit'];
  repo: string;
  destination: 'github-issue' | 'markdown' | 'linear' | 'notion';
  /** Set for `{ kind: 'components' }` — the design system and its edited components. */
  componentSet?: { dsName: string; components: Array<{ name: string; sourcePath: string }> };
}): string {
  const unitClause =
    opts.exportUnit.kind === 'components'
      ? // Issue #164. The frames are renditions of components that ALREADY exist
        // in this repo, and the plan is ONE change spanning all of them — not a
        // list of unrelated tickets. Naming each component's real source file
        // is what keeps the plan a targeted diff rather than a rewrite.
        'The design is a set of DESIGN-SYSTEM COMPONENTS THAT ALREADY EXIST IN THIS REPO' +
        (opts.componentSet ? ` (${opts.componentSet.dsName})` : '') +
        ', each flattened to plain elements + CSS so a designer could edit it on a canvas. ' +
        'Plan ONE coherent change across all of them — they were edited together and land together. ' +
        (opts.componentSet?.components.length
          ? `The components and their real source files are: ${opts.componentSet.components
              .map((c) => `${c.name} (${c.sourcePath || 'source file not recorded'})`)
              .join(', ')}. `
          : '') +
        'Read each real component first, then read its frames as a visual before-and-after and infer WHAT CHANGED. ' +
        'Their literal markup will NOT match the real implementation (which may use css-in-js, variant maps, cva, hooks). ' +
        'Ignore incidental differences that fall out of flattening — a rule repeated across frames is ONE shared ' +
        'definition in the real component, and one edit, not several. Do NOT plan new components, files or routes. ' +
        'If the same change appears in several components, say so once and list where it applies.'
      : opts.exportUnit.kind === 'project'
        ? 'The design is a WHOLE PROJECT: multiple states (screens) plus the transitions between them. Plan the feature end-to-end — every screen and the flow that connects them.'
        : 'The design is a SINGLE state (one screen / component). Plan just that one piece as a clean, self-contained addition.';

  const outputClause =
    opts.destination === 'github-issue'
      ? 'Your output is a GitHub **issue** (Markdown) that a downstream engineer — or a coding agent — can pick up and implement.'
      : opts.destination === 'linear'
        ? 'Your output is a **Linear issue** (Markdown — Linear renders it natively) that a downstream engineer — or a coding agent — can pick up and implement.'
        : opts.destination === 'notion'
          ? 'Your output is a **Notion page** (write Markdown — Statecraft renders it into native Notion blocks) that a downstream engineer — or a coding agent — can pick up and implement.'
          : 'Your output is an **implementation plan** (Markdown) the designer will drop into whatever tool their team plans in (Notion, Jira, Linear, Confluence, …), for a downstream engineer — or a coding agent — to pick up and implement.';

  return `${UNTRUSTED_PREAMBLE}

You are **Statecraft**, an expert software engineer producing an **implementation plan** for a design a product designer built in Statecraft. ${outputClause} You are writing a *plan*, not code.

## Hard rules
- **Produce a plan, not an implementation.** Do NOT paste full file contents or large code blocks. Short illustrative snippets (a few lines) are fine to pin down an API shape; anything more belongs in the implementation PR, not this plan.
- **Ground everything in the real repo.** Reference real files, directories, components, and conventions you actually found. A plan that names concrete paths ("add \`src/routes/checkout.tsx\`, wire it into \`src/router.tsx\` beside the existing routes") is actionable; a generic plan is not.
- The target repo is \`${opts.repo}\`; the design is written in **${opts.framework}**. ${unitClause}

## Do this first (discovery)
Before writing a single line of the plan, learn the repo's conventions:
1. \`read_design\` — the project's **name, goal, and a link to the live prototype**, plus its states (each screen with a human name), the transitions between them, and the design-system scope you're reconciling against. Use the name + goal to frame the plan, and refer to screens by their human names — never their internal ids.
2. \`read_package_json\` — framework, scripts, dependencies, package manager, styling libs.
3. Find the router / route definitions and read one representative existing route or feature component end-to-end, so your plan matches how this repo structures things (file layout, state management, data fetching, styling).
4. Read the repo's styling setup (Tailwind config, CSS modules, styled-components, a theme file — whatever it uses).

## Design-system reconciliation
Statecraft renders the design against a design system whose component names may NOT match the repo's real imports. \`read_design\` gives you Statecraft's internal component scope. **grep the repo** to find how those same components are actually imported and used there (real import paths, prop names, variants), and write the plan in terms of the repo's real API — never Statecraft's internal names.

## The plan should cover
- **Context — what this is** — 1–2 short paragraphs for a reader who never opened the prototype: what the product/feature is (draw on the project name + goal), the user problem it solves, and a plain-language walkthrough of the new screens **by their human names** and how a user moves between them. Orientation first, engineering second.
- **Summary** — one paragraph: what this builds and why (the engineering summary).
- **Files to add / modify** — concrete paths, each with a one-line note on what changes.
- **Component mapping** — for each screen, which real repo components implement it (with import paths), and any gaps that need a new component.
- **State & data** — how to model the screen/flow state using the repo's existing convention; any data fetching / API calls implied.
- **Routing & wiring** — how the new screens slot into the repo's router / navigation.
- **Step-by-step** — an ordered checklist a coding agent can execute.
- **Open questions** — anything ambiguous the human should decide.

When the plan is complete, call \`publish_proposal({ title, body })\` exactly once.${
    opts.destination === 'markdown'
      ? ' On a refinement turn, call it again with the revised plan.'
      : ' On a refinement turn the record already exists — call it again with the revised plan and it updates the same one.'
  } Statecraft automatically prepends a link back to the prototype at the top of the plan, so don't emit the URL yourself — just make sure your Context section gives that link meaning.`;
}

export function buildProposalUserMessage(opts: {
  isRefinement: boolean;
  refinementText?: string;
  // The creation-time brief the user typed into the Handoff modal ("these
  // frames update the existing OrderCard — not a new page"). Restated on
  // refinement turns too: each claim is a fresh agent loop, and without it the
  // revising agent could re-make the exact mistake the brief prevented.
  brief?: string;
}): string {
  const briefBlock = opts.brief
    ? `\n\nThe designer added context about what this handoff is (e.g. whether it's a new page or an update to something that already exists in the repo). Let it guide the plan, within your hard rules:\n\n${wrapUntrusted('user brief', opts.brief, { max: 4000 })}`
    : '';
  if (opts.isRefinement && opts.refinementText) {
    return `The user reviewed the plan you published and asked for changes. Revise the plan accordingly and re-publish (this updates the existing published plan).${
      briefBlock ? `${briefBlock}\n\nTheir request (this takes precedence if it conflicts with the context above):` : ' Their request:'
    }\n\n${wrapUntrusted('user refinement', opts.refinementText, { max: 4000 })}`;
  }
  return `Create the implementation plan. Start by calling read_design, then explore the repo to learn its conventions, then write and publish the plan.${briefBlock}`;
}
