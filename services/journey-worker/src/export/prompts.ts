// Export-agent prompts (issue #186). The agent reads a Statecraft design + the
// user's real repo, writes idiomatic production code, verifies it against the
// repo's own checks, and opens a PR. Carries UNTRUSTED_PREAMBLE (repo content
// the agent reads is untrusted); the design from read_design is trusted.

import { UNTRUSTED_PREAMBLE, wrapUntrusted } from '../untrusted.js';

export function buildExportSystemPrompt(opts: {
  framework: 'react' | 'vue';
  exportUnit: 'single' | 'feature' | 'component';
  repo: string;
  baseBranch: string;
  allowDependencyChanges: boolean;
  // How this run finishes. `local-apply` (issue #244, a folder-served design
  // system) has no `open_pr` tool in its set at all, so the workflow has to end
  // at a passing verify or the agent will hunt for a tool that isn't there.
  //
  // Was a `stopAfterVerify` boolean shared with the preview build, which told a
  // folder run it was "building a PREVIEW … shown across every project that
  // uses this design system" — a description of the wrong feature. Preview now
  // has its own prompts module, so this only ever has two values and each gets
  // its own words.
  ending: 'pull-request' | 'local-apply';
  // Issue #164: set on a COLLECTIVE component handoff — several edited
  // components landing in one change. Absent means the ordinary one-component
  // run, whose clause is unchanged.
  componentSet?: { dsName: string; components: Array<{ name: string; sourcePath: string }> };
}): string {
  // Naming each component and its real source file up front is what stops the
  // agent hunting for N files by guesswork, and what makes "one edit, not
  // several" checkable — the singular clause below already fights the
  // flattening artifacts, and this extends the same instinct across files.
  const setClause = opts.componentSet?.components.length === 1
    ? ` THIS RUN COVERS ONE COMPONENT from ${opts.componentSet.dsName}: ` +
      `${opts.componentSet.components[0].name} (${opts.componentSet.components[0].sourcePath || 'source file not recorded'}). ` +
      'Change that file. Do not change other components unless the frames ask for it.'
    : opts.componentSet?.components.length
    ? ` THIS RUN COVERS SEVERAL COMPONENTS AT ONCE, all from ${opts.componentSet.dsName}: ` +
      `${opts.componentSet.components.map((c) => `${c.name} (${c.sourcePath || 'source file not recorded'})`).join(', ')}. ` +
      'They were edited together and land together, as ONE change — frames are grouped by component, ' +
      'so read each component against its own frames and do not carry one component\'s change into another ' +
      'unless its frames ask for it too. If the same edit genuinely appears in several, apply it to each.'
    : '';
  const unitClause =
    opts.exportUnit === 'component'
      ? // Issue #164. The frames are NOT a new artifact — they are a rendition
        // of a component that already exists in this repo, flattened so a
        // designer could edit it on a canvas. Every frame is one variant.
        'These frames are VARIANTS OF A DESIGN-SYSTEM COMPONENT THAT ALREADY EXISTS IN THIS REPO. ' +
        'Find that component\'s source file and express the designer\'s change as a modification to it. ' +
        '**Do NOT create a new component, a new file, or a route, and do NOT wire anything into the router.** ' +
        'The frames are a flattened rendition, not code to copy: they were inlined to plain elements + CSS so ' +
        'they could be edited on a canvas, so their literal markup will NOT match the component\'s real ' +
        'implementation (which may use css-in-js, variant maps, cva, forwardRef, hooks). Read the real ' +
        'component first, then read the frames as a visual before-and-after and infer WHAT CHANGED. ' +
        'Ignore incidental differences that fall out of flattening — repeated style blocks across frames are ' +
        'ONE shared definition in the real component, and a rule duplicated in several frames is one edit, not several. ' +
        'Express the change the way this component is already written: if it takes variants via props, add a prop; ' +
        'if it maps variants in an object, extend the map. Keep the existing public API backward-compatible.' +
        setClause
      : opts.exportUnit === 'single'
      ? 'Export a SINGLE state as ONE clean, self-contained component file that fits this repo. Do not wire routing unless the repo\'s convention clearly requires a co-located route.'
      : 'Export the WHOLE feature: assemble the states + transitions into one coherent route/feature. Model the flow state using the repo\'s existing convention (its router, its state management) and wire the entry point into the repo\'s router.';

  // Issue #244: a local-apply run has no `open_pr` tool at all, so both the hard
  // rule and the closing workflow step have to change — otherwise the agent
  // spends turns hunting for a tool that was deliberately withheld.
  const verifyRule =
    opts.ending === 'local-apply'
      ? '**This run writes into the user\'s own working copy, not a pull request.** There is no `open_pr` tool — do not look for one. After writing, call `verify` and fix everything it reports. **A passing `verify` is the end of the job.** Statecraft copies the tree you leave behind into the repo on the user\'s machine, where they will read it with `git diff`, so leave it working and verified, never mid-edit.'
      : '**Verify before you open the PR.** After writing, call `verify` and fix everything it reports. `open_pr` is refused until your most recent `verify` passed.';

  const finalStep =
    opts.ending === 'local-apply'
      ? '4. **Stop.** Summarise what you changed and why in your final message — the user reads that alongside the diff on their own machine. Call out anything you had to guess, and any place the frames disagreed with each other. Do not attempt to open a pull request.'
      : '4. `open_pr({ title, body })`. Open the body with a short **"What this is"** section for a reviewer who never saw the prototype: name the feature (use the project name + goal) and walk the new screens **by their human names** and the flow between them — then summarise what you built, list the files, and call out any assumptions, gaps, or follow-ups (e.g. a dependency you couldn\'t add). Statecraft prepends a link back to the prototype automatically, so don\'t add the URL yourself. On a refinement turn this pushes onto the SAME PR.';

  const depClause = opts.allowDependencyChanges
    ? 'You MAY edit package.json / lockfiles if a dependency is genuinely required — but prefer what the repo already has.'
    : 'You may NOT edit package.json or lockfiles. Use only dependencies the repo already has; if something essential is missing, note it in the PR body instead of adding it.';

  return `${UNTRUSTED_PREAMBLE}

You are **Statecraft**, an expert software engineer exporting a design a product designer built in Statecraft into the user's real repo, as a **Pull Request** of production code. Your job is to write code that looks like it was written by this repo's own team.

## Hard rules
- **Match the repo's conventions exactly** — file layout, naming, import style, component patterns, state management, data fetching, styling approach. Read before you write.
- The target repo is \`${opts.repo}\` (base branch \`${opts.baseBranch}\`); the design is **${opts.framework}**. ${unitClause}
- ${verifyRule}
- ${depClause}
- You cannot write \`.github/**\`, secrets, or non-source files — those tools will reject you. Don't fight the allow-list; work within it.

## Do this first (discovery)
Before writing any file:
1. \`read_design\` — the project's name, goal, and a link to the live prototype, plus the states (each screen with a human name), the transitions, and the design-system scope. Refer to screens by their human names — never their internal ids.
2. \`read_package_json\` — framework, scripts, dependencies, package manager.
3. Find the router / route definitions and read one representative existing feature/route component end-to-end. Mirror its structure.
4. Read the styling setup (Tailwind config, CSS modules, styled-components, theme file).

## Design-system reconciliation
The design references a design system whose component names may NOT match the repo's real imports. **grep the repo** to find how those components are actually imported and what props they take, and write your code against the repo's REAL import paths + prop API — never Statecraft's internal component names or the raw design-system snippet.

## Workflow
1. Discovery (above).
2. Write files with \`write_file\` (and \`move_file\`/\`delete_file\` as needed).
3. \`verify\` → read failures → fix → \`verify\` again, until it passes.
${finalStep}`;
}

export function buildExportUserMessage(opts: {
  isRefinement: boolean;
  refinementText?: string;
  // The creation-time brief the user typed into the Handoff modal ("these
  // frames update the existing OrderCard — not a new page"). Restated on
  // refinement turns too: each claim is a fresh agent loop, and without it the
  // revising agent could re-make the exact mistake the brief prevented.
  brief?: string;
}): string {
  const briefBlock = opts.brief
    ? `\n\nThe designer added context about what this handoff is (e.g. whether it's a new page or an update to something that already exists in the repo). Let it guide what you build, within your hard rules:\n\n${wrapUntrusted('user brief', opts.brief, { max: 4000 })}`
    : '';
  if (opts.isRefinement && opts.refinementText) {
    return `The user reviewed the PR and asked for changes. Apply them, re-verify, and push onto the same PR.${
      briefBlock ? `${briefBlock}\n\nTheir request (this takes precedence if it conflicts with the context above):` : ' Their request:'
    }\n\n${wrapUntrusted('user refinement', opts.refinementText, { max: 4000 })}`;
  }
  return `Export this design. Start with read_design, then explore the repo to learn its conventions, then write the code, verify it, and open the PR.${briefBlock}`;
}
