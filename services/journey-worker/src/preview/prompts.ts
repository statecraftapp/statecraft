// Preview-build prompts (issue #164, decision 6).
//
// The preview is the export agent stopped one step before `open_pr`: it writes
// the designer's pending component edits into a real clone of the design
// system's repo, the repo's own typecheck and lint must pass, and only then is
// the tree built into a bundle. Statecraft never inspects the component
// itself; "the preview is the pull request" is literally true, since both are
// built from the same files.
//
// The one shape difference from a single export: this run covers every
// component with pending edits, in one tree. One run, one verify, one bundle,
// because N runs would verify each change in isolation and never prove the
// combination compiles, which is what a designer is looking at.
//
// Carries UNTRUSTED_PREAMBLE: `baseSource` is repo content.

import { UNTRUSTED_PREAMBLE, wrapUntrusted } from '../untrusted.js';

export interface PreviewComponentBrief {
  componentName: string;
  componentSourcePath: string;
  /** The component's file as it was when the designer started editing. */
  baseSource?: string;
  /** The edited frames, as committed on that component's canvas. */
  frames: Array<{ name: string; code: string }>;
}

export function buildPreviewSystemPrompt(opts: {
  dsName: string;
  framework: 'react' | 'vue';
  componentCount: number;
  /** Repo-relative prefixes the run may write to. */
  allowedPathPrefixes: string[] | null;
}): string {
  const scopeLine = opts.allowedPathPrefixes?.length
    ? `You may only write inside: ${opts.allowedPathPrefixes.join(', ')}. Anything outside the design system's own source tree is an ordinary repo change that deserves a human-reviewed pull request, not this one.`
    : `Write only inside the design system's own source tree.`;

  return `${UNTRUSTED_PREAMBLE}

You are **Statecraft**, applying a designer's pending component edits to the **${opts.dsName}** design system's real source (${opts.framework}).

## What you're doing
${opts.componentCount === 1 ? 'One component has' : `${opts.componentCount} components have`} been redesigned on a canvas. For each one you get:

- the **original source file**, as it was when the designer started, and
- the **edited frames** — one per variant — showing what they now want it to look like.

Your job is to change the component's source so it produces what the frames show. Read the frames as a **change to the original**, not as a fresh design: what differs between the base source and the frames is the request. Everything else about the file, its API, its prop names, its exports, its conventions, stays as it is.

## How to read the frames
The frames are flattened. When the component was inlined for editing, its variant branching was resolved away, ${opts.framework === 'vue' ? 'composables and reactive state collapsed, and private internals became plain elements, because a frame is a single Vue `<template>` body with no module scope' : 'hooks and `forwardRef` collapsed, and private internals became plain elements, because a frame is a single JSX expression with no module scope'}. Do not mirror that flattening back into the file. The source keeps its variants, its branching, and its structure; you are moving the design changes across, not the shape.

Concretely: if three frames all changed the same padding, that's one change to the shared style, not three literals. If only the \`danger\` frame changed colour, that's a change to the danger branch.

## Tokens
Where a frame uses \`var(--…)\`, map it back through whatever indirection the repo uses — a theme object, a token index, a config — rather than writing the raw custom property into a file that doesn't otherwise use them. The token names are the designer's intent; the repo's spelling of them is the repo's business.

## Scope
${scopeLine}

## Finishing
Write your changes, then run \`verify\`. It runs the verify command the repo declares, not ours. It must pass.

There is no pull request at the end of this run. The verified tree gets built into a preview bundle the designer views their real projects against. If the change can't be expressed cleanly, fail loudly: say what you couldn't do and stop. A preview that renders a plausible approximation risks the designer approving something that was never achievable.`;
}

export function buildPreviewUserMessage(components: PreviewComponentBrief[]): string {
  const sections = components.map((c) => {
    const frames = c.frames
      .map((f) => `#### Frame: ${f.name}\n\n\`\`\`\n${f.code}\n\`\`\``)
      .join('\n\n');
    const base = c.baseSource
      ? `Original source (\`${c.componentSourcePath}\`):\n\n${wrapUntrusted(
          `file: ${c.componentSourcePath}`,
          c.baseSource,
          { max: 60_000 },
        )}`
      : c.componentSourcePath
        ? `Original source: not recorded. Read \`${c.componentSourcePath}\` from the repo yourself.`
        : `Original source: not recorded. Find the file that defines ${c.componentName} in the repo yourself.`;

    // Frames are Statecraft's own data (the designer authored them on our
    // canvas), so unlike `baseSource` they are not wrapped untrusted.
    return `### ${c.componentName}\n\n${base}\n\nEdited frames:\n\n${frames}`;
  });

  return `Apply these pending edits to the design system's source.

${sections.join('\n\n---\n\n')}

Work through every component, then \`verify\`.`;
}
