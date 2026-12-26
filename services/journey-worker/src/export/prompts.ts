// Export-agent prompts. Includes UNTRUSTED_PREAMBLE because repo files are untrusted;
// design data from read_design is trusted.

import { UNTRUSTED_PREAMBLE, wrapUntrusted } from '../untrusted.js';

export function buildExportSystemPrompt(opts: {
  framework: 'react' | 'vue';
  exportUnit: 'single' | 'feature' | 'component';
  repo: string;
  baseBranch: string;
  allowDependencyChanges: boolean;
  // How this run finishes. local-apply (folder-served design systems) has no open_pr
  // tool, so the workflow ends at a passing verify.
  ending: 'pull-request' | 'local-apply';
  // Set for collective component handoffs landing several edited components in one change.
  componentSet?: { dsName: string; components: Array<{ name: string; sourcePath: string }> };
}): string {
  // List target components and source paths up front so the agent doesn't guess files.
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
      ? // Frames are flattened renditions of an existing repo component, one variant per frame.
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

  // local-apply runs have no open_pr tool, so adjust both the verify rule and final step.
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
    : opts.ending === 'local-apply'
      ? 'You may NOT edit package.json or lockfiles. Use only dependencies the repo already has; if something essential is missing, note it in your final summary instead of adding it.'
      : 'You may NOT edit package.json or lockfiles. Use only dependencies the repo already has; if something essential is missing, note it in the PR body instead of adding it.';

  const deliveryPhrase =
    opts.ending === 'local-apply'
      ? "into the user's local working copy"
      : "into the user's real repo, as a **Pull Request** of production code";

  return `${UNTRUSTED_PREAMBLE}

You are **Statecraft**, an expert software engineer exporting a design a product designer built in Statecraft ${deliveryPhrase}. Your job is to write code that looks like it was written by this repo's own team.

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
  // Creation-time brief from the Handoff modal. Restated on refinement turns since
  // each claim starts a fresh agent loop.
  brief?: string;
  ending?: 'pull-request' | 'local-apply';
}): string {
  const briefBlock = opts.brief
    ? `\n\nThe designer added context about what this handoff is (e.g. whether it's a new page or an update to something that already exists in the repo). Let it guide what you build, within your hard rules:\n\n${wrapUntrusted('user brief', opts.brief, { max: 4000 })}`
    : '';
  const isLocalApply = opts.ending === 'local-apply';
  if (opts.isRefinement && opts.refinementText) {
    const refinementLead = isLocalApply
      ? 'The user reviewed the changes and asked for updates. Apply them and re-verify.'
      : 'The user reviewed the PR and asked for changes. Apply them, re-verify, and push onto the same PR.';
    return `${refinementLead}${
      briefBlock ? `${briefBlock}\n\nTheir request (this takes precedence if it conflicts with the context above):` : ' Their request:'
    }\n\n${wrapUntrusted('user refinement', opts.refinementText, { max: 4000 })}`;
  }
  const startLead = isLocalApply
    ? 'Export this design. Start with read_design, then explore the repo to learn its conventions, then write the code and verify it.'
    : 'Export this design. Start with read_design, then explore the repo to learn its conventions, then write the code, verify it, and open the PR.';
  return `${startLead}${briefBlock}`;
}
