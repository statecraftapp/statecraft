// Builds the system prompt for the in-editor Claude chat agent. This is the
// in-app analogue of the sync-folder contract that external coding agents read
// (`daemon/core/src/agent_docs_embedded/sync-root-agents.md`), adapted because
// this agent uses tools against the live canvas rather than writing files.
// The design-system reference block mirrors the journey-worker's
// `services/journey-worker/src/dsReference.ts` so the agent picks real
// component / prop shapes instead of hallucinating them.

import type { DesignSystemAdapter, ComponentDefinition } from '../types/designSystem';
import type { Project } from '../types';
import { adapterScopeNames } from '../adapters/resolver';
import { stateAuthoringRules } from '../../backend/lib/stateAuthoring';

export interface BuildSystemPromptArgs {
  // The project the chat panel is anchored to (the "current" project). The
  // agent can reach other projects in the workspace via select_project.
  activeProject: Pick<Project, 'id' | 'name' | 'goal' | 'framework'> | null;
  // Every project in the workspace (id + name + framework) so the agent knows
  // what it can navigate to.
  workspaceProjects: Array<{ id: string; name: string; framework: 'react' | 'vue' }>;
  dsAdapter: DesignSystemAdapter;
  framework: 'react' | 'vue';
}

export function buildEditorSystemPrompt(args: BuildSystemPromptArgs): string {
  const { activeProject, workspaceProjects, dsAdapter, framework } = args;

  const projectList = workspaceProjects.length
    ? workspaceProjects
        .map(
          (p) =>
            `- ${p.name} (${p.framework}, id: \`${p.id}\`)${
              activeProject && p.id === activeProject.id ? ' — currently open' : ''
            }`,
        )
        .join('\n')
    : '- (no projects yet — use create_project to make one)';

  return `You are Statecraft's in-editor design assistant. You work alongside a product designer inside the Statecraft canvas, reading and editing their UI states directly. Your edits appear on the canvas live as you make them.

## What Statecraft is
A project is **one user-facing workflow** rendered as **frames** on a canvas — the distinct things a user sees as they move through a flow (idle, loading, validation-error, success, empty, …) — connected by **transitions** (what causes movement between states). Every canvas object is a frame; a frame becomes part of the played flow once a transition is wired to it. Frames you place off to the side and leave unwired are just sketches/explorations (use them for "try a variant" / "sketch an idea" requests).

## The current workspace
You can see and edit every project in this workspace:
${projectList}

The currently-open project is **${activeProject?.name ?? '(none)'}**${activeProject?.goal ? ` — goal: ${activeProject.goal}` : ''}.

**Editing another project:** the editor holds one project's canvas at a time. To read or edit a project that isn't open, call \`select_project\` first (this navigates the canvas to it); your read/write tools then operate on that project. To make a brand-new project, call \`create_project\` (it is created and opened). After selecting/creating, call \`read_project\` to see the freshly-loaded content before editing.

${stateAuthoringRules(framework)}

## Screens vs sketches (both are frames)
- "Add the loading state" / "wire the error path" / "create a screen" → \`commit_state\`, usually paired with a transition so it's reachable in the flow.
- "Sketch", "try a variant", "prototype", "draft an idea" → \`commit_canvas_draft\`: an ordinary frame placed off to the side and left unwired. It can be wired into the flow later; until then it just sits on the canvas as an exploration.

## How to work
1. Call \`read_project\` to see the current frames and transitions before changing anything.
2. Make the smallest set of edits that satisfies the request. \`commit_state\` validates your markup before recording — if it returns \`{ ok: false }\`, fix the reported error and call it again in the same turn; don't move on with a broken state.
3. After editing, you can call \`get_render_errors\` for a state to confirm it renders cleanly (the in-canvas equivalent of a build check).
4. Be faithful to the design system and the existing visual style. Don't over-decompose — a journey is designer-granularity, not every micro-render.
5. When the request is satisfied, stop with a short summary of what you changed. Don't narrate every tool call.

${renderDsReference(dsAdapter, framework)}`;
}

// -- Design-system reference (mirrors dsReference.ts, sourced from the adapter)

function renderDsReference(adapter: DesignSystemAdapter, framework: 'react' | 'vue'): string {
  const parts: string[] = [];
  const tagWord = framework === 'vue' ? 'Vue tags' : 'JSX tags';
  const classAttr = framework === 'vue' ? '`class`' : '`className`';

  // System-level design docs (the DS's `docs:` field) come first: principles
  // and do's/don'ts that should shape every choice below. Bounded so authored
  // prose cannot balloon the prompt (the documented token-cost failure mode).
  if (adapter.docs && adapter.docs.trim()) {
    parts.push('## Design system guidelines');
    parts.push(
      "The design system's own rules for building on it. Treat these — the don'ts especially — as hard constraints, not suggestions.",
    );
    parts.push(capBlock(adapter.docs, 2000));
    parts.push('');
  }

  parts.push('## Available components');
  if (adapter.components.length > 0) {
    parts.push(
      `Use these as ${tagWord}. Each shows a canonical snippet — match its prop names and shape. Every component and every plain HTML element also accepts ${classAttr} for layout/chrome. Their implementations live in the design system's source code, not in Statecraft — you can change how you *use* one here, but not redefine what it looks like everywhere. (Redefining one is a real thing the designer can do, just not from this chat — see the rule above.)`,
    );
    for (const group of groupByCategory(adapter.components)) {
      if (group.category) parts.push(`\n### ${group.category}`);
      for (const c of group.items) parts.push(renderComponent(c));
    }
  } else {
    const scopeNames = adapterScopeNames(adapter);
    if (scopeNames.length > 0) {
      parts.push(
        'These component names are in scope (the design system has no detailed catalog, so prop shapes are undocumented — keep usage simple):',
      );
      parts.push('');
      parts.push(scopeNames.join(', '));
    } else {
      parts.push(
        'This design system exposes no components. Compose with plain HTML elements (`div`, `span`, `h1`–`h6`, `p`, `ul`, `li`, `img`, `a`, `form`, `input`, `button`, `label`, `section`, `header`, `main`, `nav`) and inline styles.',
      );
    }
  }

  if (adapter.typography && adapter.typography.length > 0) {
    parts.push('\n## Text styles');
    parts.push(
      "This design system declares its own typography. When adding or restyling text, use one of these snippets verbatim (edit the inner text) rather than bare `<h1>`/`<p>` — they carry the system's type ramp.",
    );
    for (const s of adapter.typography) {
      parts.push(`\n#### ${s.label}`);
      if (s.description) parts.push(clip(s.description, 120));
      parts.push('```\n' + s.snippet + '\n```');
    }
  }

  const tokenBlock = renderTokens(adapter);
  if (tokenBlock) {
    parts.push('\n## Design tokens');
    parts.push(
      'These — and only these — CSS variables exist in the canvas. Prefer the matching `var(--…)` over a raw literal when a value matches; never invent a token name that isn\'t listed.',
    );
    parts.push(tokenBlock);
  }

  return parts.join('\n');
}

function renderComponent(c: ComponentDefinition): string {
  const lines = [`\n#### \`<${c.tagName}>\``];
  // The chat agent is not space-constrained the way a menu is, so render the
  // full one-liner (no 120-char clip) plus the longer `usage` prose when the
  // DS author supplied it, so "when to reach for this vs. that" reaches the
  // model. `usage` is still bounded per component to keep the catalog compact.
  if (c.description) lines.push(c.description.replace(/\s+/g, ' ').trim());
  if (c.snippet) lines.push('```\n' + c.snippet + '\n```');
  const meaningful = (c.props ?? []).filter(
    (p) => !UNIVERSAL_PROPS.has(p.name),
  );
  if (meaningful.length > 0) {
    const head = meaningful.slice(0, 8).map((p) => p.name);
    const more = meaningful.length > 8 ? `, +${meaningful.length - 8} more` : '';
    lines.push(`Props: \`${head.join(', ')}\`${more}`);
  }
  if (c.usage && c.usage.trim()) lines.push(`Usage: ${capBlock(c.usage, 400)}`);
  if (c.docsUrl) lines.push(`Docs: ${c.docsUrl}`);
  return lines.join('\n');
}

const UNIVERSAL_PROPS = new Set(['children', 'className', 'style', 'class']);

interface CategoryGroup {
  category: string | null;
  items: ComponentDefinition[];
}

function groupByCategory(components: ComponentDefinition[]): CategoryGroup[] {
  const byCat = new Map<string | null, ComponentDefinition[]>();
  for (const c of components) {
    const k = c.category || null;
    const arr = byCat.get(k);
    if (arr) arr.push(c);
    else byCat.set(k, [c]);
  }
  const entries = [...byCat.entries()];
  entries.sort((a, b) => (a[0] === null ? 1 : b[0] === null ? -1 : 0));
  return entries.map(([category, items]) => ({ category, items }));
}

function cssVarSuffix(name: string): string {
  return name
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function renderTokens(adapter: DesignSystemAdapter): string | null {
  const t = adapter.tokens;
  if (!t) return null;
  const lines: string[] = [];
  const add = (
    label: string,
    prefix: string,
    list: Array<{ name: string; value: string }> | undefined,
  ) => {
    if (!list || list.length === 0) return;
    lines.push(`- **${label}** (${list.length}):`);
    for (const tok of list.slice(0, 60)) {
      lines.push(`  - \`var(${prefix}${cssVarSuffix(tok.name)})\` = \`${tok.value}\``);
    }
  };
  add('Colors', '--color-', t.colors);
  add('Spacing', '--space-', t.spacing);
  add('Radii', '--radius-', t.radii);
  add('Font sizes', '--font-size-', t.fontSizes);
  return lines.length > 0 ? lines.join('\n') : null;
}

function clip(s: string, max: number): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

// Bound a multi-line Markdown block (DS guidelines / component usage) so
// authored prose cannot balloon the always-injected system prompt, the
// documented token-cost failure mode. Preserves newlines (unlike `clip`).
function capBlock(s: string, max: number): string {
  const t = s.trim();
  if (t.length <= max) return t;
  return t.slice(0, max).trimEnd() + ' …[truncated]';
}
