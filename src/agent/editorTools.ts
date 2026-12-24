// Tool definitions for the in-editor Claude chat agent, bound to the live
// ProjectContext. The agent loop (editorAgentClient.ts) runs in the browser, so
// these tools mutate the active project's yjs doc directly — every write shows
// up on the canvas immediately and is a normal undoable step.
//
// Each tool returns a JSON string the model reads as its tool_result. Mutating
// tools call `ctx.recordCheckpoint(projectId)` before their first write so the
// per-turn rollback checkpoint can capture pre-edit content.

import * as Babel from '@babel/standalone';
import { parse as vueParse } from '@vue/compiler-dom';
import {
  wrapMultiRootJsx,
  validateStateJsx,
  ensurePersistentIds,
} from '../utils/astUtils';
import {
  validateVueTemplate,
  ensurePersistentIds as vueEnsurePersistentIds,
} from '../utils/vueAstUtils';
import { getParseError, clearParseError } from '../utils/parseErrorStore';
import { getRuntimeError } from '../utils/runtimeErrorStore';
import {
  projectFrameBox,
  draftRegionAnchor,
  findFreeDraftSlot,
  draftRect,
  type PlacementRect,
} from '../utils/draftPlacement';
import type { Project, State, Transition } from '../types';

export interface AnthropicTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

// The live surface the tools operate against. The ChatPanel supplies getters
// (reading refs) so each tool call sees the freshest project content, plus the
// ProjectContext mutators. `selectProject` / `createProject` resolve only once
// the target project's yjs doc is loaded and active.
export interface EditorToolContext {
  getActiveProject: () => Project | null;
  getActiveProjectId: () => string | null;
  getWorkspaceProjects: () => Array<{ id: string; name: string; framework: 'react' | 'vue' }>;
  getActiveDesignSystemId: () => string | null;

  selectProject: (projectId: string) => Promise<{ ok: boolean; error?: string }>;
  createProject: (args: {
    name: string;
    goal: string;
    designSystemId: string;
    framework: 'react' | 'vue';
  }) => Promise<{ ok: boolean; projectId?: string; error?: string }>;

  addState: (state: State) => void;
  updateStateCode: (stateId: string, code: string) => void;
  updateState: (stateId: string, updates: Partial<State>) => void;
  removeState: (stateId: string) => void;
  addTransition: (t: Transition) => void;
  updateTransition: (id: string, updates: Partial<Transition>) => void;
  removeTransition: (id: string) => void;
  // Every canvas object is a frame (a state) now. Drafts/sketches are created
  // as positioned frames via `addFrame`; edit/delete reuse the state mutators.
  addFrame: (frame: {
    id?: string;
    name?: string;
    x: number;
    y: number;
    width?: number;
    height?: number;
    code: string;
    order?: number;
  }) => void;

  // Snapshot the named project's current content into the turn checkpoint if
  // not already captured. Must be called before the first mutation of a turn.
  recordCheckpoint: (projectId: string) => void;
}

function uid(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

function slugFromName(name: string | undefined, fallbackId: string): string {
  const base = (name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || `sketch-${fallbackId.replace(/[^a-z0-9]/gi, '').slice(0, 8)}`;
}

// Explicit parse + banned-identifier check. The store-based validators
// (`validateStateJsx` / `validateVueTemplate`) fail open on parse errors, so we
// parse first to surface real syntax errors to the agent, then run the ban
// check (which writes to a scratch parse-error slot we read and clear).
const SCRATCH_STATE_ID = '__editor_chat_validate__';

function validateProposed(
  code: string,
  framework: 'react' | 'vue',
): { ok: true } | { ok: false; error: string } {
  if (!code.trim()) return { ok: false, error: 'Empty code.' };
  if (framework === 'vue') {
    try {
      vueParse(code, { comments: false });
    } catch (err) {
      return { ok: false, error: `Template parse error: ${err instanceof Error ? err.message : String(err)}` };
    }
    validateVueTemplate(SCRATCH_STATE_ID, code);
  } else {
    try {
      // @babel/standalone's bundled parser isn't in its published types.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (Babel as any).packages.parser.parse(`(() => (${wrapMultiRootJsx(code)}))`, {
        sourceType: 'module',
        plugins: ['jsx'],
        errorRecovery: false,
      });
    } catch (err) {
      return { ok: false, error: `JSX parse error: ${err instanceof Error ? err.message : String(err)}` };
    }
    validateStateJsx(SCRATCH_STATE_ID, code);
  }
  const banned = getParseError(SCRATCH_STATE_ID);
  clearParseError(SCRATCH_STATE_ID);
  if (banned && banned.kind === 'banned-identifier') {
    return { ok: false, error: `Disallowed identifier: ${banned.message}` };
  }
  return { ok: true };
}

function withPids(code: string, framework: 'react' | 'vue'): string {
  try {
    return framework === 'vue'
      ? vueEnsurePersistentIds(code)
      : ensurePersistentIds(code);
  } catch {
    return code;
  }
}

function stripPids(code: string): string {
  return code.replace(/ data-pid="[^"]*"/g, '');
}

export function makeEditorTools(ctx: EditorToolContext): {
  apiTools: AnthropicTool[];
  // Tool inputs are model-supplied JSON; each tool narrows its own shape.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  toolsByName: Map<string, (input: any) => Promise<string>>;
} {
  const fwOf = (p: Project | null): 'react' | 'vue' => p?.framework ?? 'react';

  const requireActive = (): Project | null => ctx.getActiveProject();

  // Footprints reserved by drafts created earlier in this turn. The active
  // project projection can lag a synchronous burst of tool calls (it refreshes
  // on React re-render), so without this two drafts committed in one response
  // would both read the same "existing" set and land on the same slot. This
  // closure lives for the whole turn (makeEditorTools is built once per turn).
  const reservedDraftRects: PlacementRect[] = [];

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tools: Array<AnthropicTool & { run: (input: any) => Promise<string> }> = [
    {
      name: 'list_projects',
      description:
        'List every project in the workspace (id, name, framework, state count) and which one is currently open. Use this to discover what exists before reading or editing.',
      input_schema: { type: 'object', properties: {}, additionalProperties: false },
      run: async () => {
        const activeId = ctx.getActiveProjectId();
        return JSON.stringify({
          projects: ctx.getWorkspaceProjects().map((p) => ({
            ...p,
            open: p.id === activeId,
          })),
        });
      },
    },
    {
      name: 'select_project',
      description:
        "Open a different project in the workspace so you can read and edit it. Navigates the canvas to it. After it resolves, call read_project to see the freshly-loaded content.",
      input_schema: {
        type: 'object',
        properties: { projectId: { type: 'string' } },
        required: ['projectId'],
        additionalProperties: false,
      },
      run: async ({ projectId }: { projectId: string }) => {
        const res = await ctx.selectProject(projectId);
        return JSON.stringify(
          res.ok
            ? { ok: true, message: `Opened project ${projectId}.` }
            : { ok: false, error: res.error ?? 'Could not open project.' },
        );
      },
    },
    {
      name: 'create_project',
      description:
        "Create a new project (one user-facing workflow) and open it. It inherits the current project's design system unless none is open. After it resolves you can commit states into it.",
      input_schema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          goal: { type: 'string', description: 'One-sentence description of the workflow.' },
          framework: { type: 'string', enum: ['react', 'vue'] },
        },
        required: ['name'],
        additionalProperties: false,
      },
      run: async (input: { name: string; goal?: string; framework?: 'react' | 'vue' }) => {
        const dsId = ctx.getActiveDesignSystemId();
        if (!dsId) {
          return JSON.stringify({
            ok: false,
            error: 'No design system available to bind the new project to. Open a project first.',
          });
        }
        const active = requireActive();
        const res = await ctx.createProject({
          name: input.name,
          goal: input.goal ?? '',
          designSystemId: dsId,
          framework: input.framework ?? fwOf(active),
        });
        return JSON.stringify(
          res.ok
            ? { ok: true, projectId: res.projectId, message: `Created and opened "${input.name}".` }
            : { ok: false, error: res.error ?? 'Could not create project.' },
        );
      },
    },
    {
      name: 'read_project',
      description:
        'Read the currently-open project: its states/frames (id, name, full code) and transitions. Call this before editing so you know the current ids and markup.',
      input_schema: { type: 'object', properties: {}, additionalProperties: false },
      run: async () => {
        const p = requireActive();
        if (!p) return JSON.stringify({ ok: false, error: 'No project is open. Use select_project first.' });
        return JSON.stringify({
          ok: true,
          projectId: p.id,
          name: p.name,
          framework: fwOf(p),
          states: (p.states ?? []).map((s) => ({
            id: s.id,
            name: s.name,
            code: stripPids(s.code ?? ''),
          })),
          transitions: (p.transitions ?? []).map((t) => ({
            id: t.id,
            fromStateId: t.fromStateId,
            toStateId: t.toStateId,
            label: t.label,
          })),
        });
      },
    },
    {
      name: 'read_state',
      description: 'Read the full code of a single state in the open project by its id.',
      input_schema: {
        type: 'object',
        properties: { stateId: { type: 'string' } },
        required: ['stateId'],
        additionalProperties: false,
      },
      run: async ({ stateId }: { stateId: string }) => {
        const p = requireActive();
        const s = p?.states?.find((x) => x.id === stateId);
        if (!s) return JSON.stringify({ ok: false, error: `No state ${stateId} in the open project.` });
        return JSON.stringify({ ok: true, id: s.id, name: s.name, code: stripPids(s.code ?? '') });
      },
    },
    {
      name: 'commit_state',
      description:
        "Create a new state or replace an existing one's code. Pass `stateId` to update an existing state; omit it to create a new one (provide `name`). The code is validated before it's recorded — on `{ ok: false }`, fix the reported error and call again.",
      input_schema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Display name (required when creating).' },
          stateId: { type: 'string', description: 'Existing state id to update.' },
          code: { type: 'string', description: 'The full JSX / Vue template body for the state.' },
        },
        required: ['code'],
        additionalProperties: false,
      },
      run: async (input: { name?: string; stateId?: string; code: string }) => {
        const p = requireActive();
        if (!p) return JSON.stringify({ ok: false, error: 'No project is open.' });
        const fw = fwOf(p);
        const v = validateProposed(input.code, fw);
        if (!v.ok) return JSON.stringify({ ok: false, error: v.error });
        ctx.recordCheckpoint(p.id);
        const code = withPids(input.code, fw);
        if (input.stateId) {
          const existing = p.states?.find((s) => s.id === input.stateId);
          if (!existing) return JSON.stringify({ ok: false, error: `No state ${input.stateId} to update.` });
          ctx.updateStateCode(input.stateId, code);
          if (input.name && input.name !== existing.name) {
            ctx.updateState(input.stateId, { name: input.name });
          }
          return JSON.stringify({ ok: true, stateId: input.stateId, message: `Updated state "${existing.name}".` });
        }
        if (!input.name) {
          return JSON.stringify({ ok: false, error: 'name is required when creating a new state.' });
        }
        const id = uid('state');
        ctx.addState({ id, name: input.name, nodes: [], code });
        return JSON.stringify({ ok: true, stateId: id, message: `Created state "${input.name}".` });
      },
    },
    {
      name: 'delete_state',
      description: 'Move a state to Trash by id. Transitions touching it are hidden. A person can restore it.',
      input_schema: {
        type: 'object',
        properties: { stateId: { type: 'string' } },
        required: ['stateId'],
        additionalProperties: false,
      },
      run: async ({ stateId }: { stateId: string }) => {
        const p = requireActive();
        if (!p) return JSON.stringify({ ok: false, error: 'No project is open.' });
        if (!p.states?.some((s) => s.id === stateId)) {
          return JSON.stringify({ ok: false, error: `No state ${stateId}.` });
        }
        ctx.recordCheckpoint(p.id);
        ctx.removeState(stateId);
        return JSON.stringify({ ok: true, message: `Deleted state ${stateId}.` });
      },
    },
    {
      name: 'commit_canvas_draft',
      description:
        "Create a free-floating canvas draft (a sketch/variant). It's an ordinary frame, just one positioned off to the side and not wired into any transition. Use for 'try a variant' / 'sketch' requests. Provide `code` and an optional descriptive `slug` (used as the frame name).",
      input_schema: {
        type: 'object',
        properties: {
          code: { type: 'string' },
          slug: { type: 'string', description: 'Descriptive name, e.g. "empty-state-v2".' },
        },
        required: ['code'],
        additionalProperties: false,
      },
      run: async (input: { code: string; slug?: string }) => {
        const p = requireActive();
        if (!p) return JSON.stringify({ ok: false, error: 'No project is open.' });
        const fw = fwOf(p);
        const v = validateProposed(input.code, fw);
        if (!v.ok) return JSON.stringify({ ok: false, error: v.error });
        ctx.recordCheckpoint(p.id);
        const id = uid('canvas');
        // Every canvas object is a frame now; positioned drafts are just states
        // with explicit x/y. Place clear of the laid-out state frames (drafts go
        // to their right) and of every other positioned frame, including ones
        // created earlier this same turn. Space the grid by the project frame
        // box, the size the new draft is born at, so frame-sized drafts don't
        // overlap on wrap.
        const states = p.states ?? [];
        const order = states.reduce((m, s) => Math.max(m, s.order ?? 0), 0) + 1;
        const box = projectFrameBox(states);
        const anchor = draftRegionAnchor(states, p.transitions ?? []);
        const positioned = states.filter(
          (s): s is State & { x: number; y: number } =>
            typeof s.x === 'number' && typeof s.y === 'number',
        );
        const occupied = [
          ...positioned.map((s) =>
            // `State.width` may be 'auto'; draftRect wants a numeric width (it
            // falls back to the project box when unmeasured), so drop non-numbers.
            draftRect(
              { x: s.x, y: s.y, width: typeof s.width === 'number' ? s.width : undefined, height: s.height },
              box,
            ),
          ),
          ...reservedDraftRects,
        ];
        const { x, y } = findFreeDraftSlot(anchor, occupied, box);
        reservedDraftRects.push({ x, y, width: box.width, height: box.height });
        ctx.addFrame({
          id,
          name: slugFromName(input.slug, id),
          x,
          y,
          code: withPids(input.code, fw),
          order,
        });
        return JSON.stringify({ ok: true, draftId: id, message: 'Created canvas draft.' });
      },
    },
    {
      name: 'update_canvas_draft',
      description: 'Replace the code of an existing canvas draft (frame) by id.',
      input_schema: {
        type: 'object',
        properties: { id: { type: 'string' }, code: { type: 'string' } },
        required: ['id', 'code'],
        additionalProperties: false,
      },
      run: async (input: { id: string; code: string }) => {
        const p = requireActive();
        if (!p) return JSON.stringify({ ok: false, error: 'No project is open.' });
        if (!p.states?.some((s) => s.id === input.id)) {
          return JSON.stringify({ ok: false, error: `No canvas draft ${input.id}.` });
        }
        const fw = fwOf(p);
        const v = validateProposed(input.code, fw);
        if (!v.ok) return JSON.stringify({ ok: false, error: v.error });
        ctx.recordCheckpoint(p.id);
        ctx.updateStateCode(input.id, withPids(input.code, fw));
        return JSON.stringify({ ok: true, message: `Updated canvas draft ${input.id}.` });
      },
    },
    {
      name: 'delete_canvas_draft',
      description: 'Delete a canvas draft (frame) by id.',
      input_schema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
      run: async ({ id }: { id: string }) => {
        const p = requireActive();
        if (!p) return JSON.stringify({ ok: false, error: 'No project is open.' });
        if (!p.states?.some((s) => s.id === id)) {
          return JSON.stringify({ ok: false, error: `No canvas draft ${id}.` });
        }
        ctx.recordCheckpoint(p.id);
        ctx.removeState(id);
        return JSON.stringify({ ok: true, message: `Deleted canvas draft ${id}.` });
      },
    },
    {
      name: 'commit_transition',
      description:
        'Create a transition between two states in the open project. `label` is display text (e.g. "submit") and is not unique. Returns `transitionId`; put THAT value on the triggering element in the fromState as data-transition="<transitionId>" — the click is resolved by id, so a label there silently does nothing.',
      input_schema: {
        type: 'object',
        properties: {
          fromStateId: { type: 'string' },
          toStateId: { type: 'string' },
          label: { type: 'string' },
        },
        required: ['fromStateId', 'toStateId', 'label'],
        additionalProperties: false,
      },
      run: async (input: { fromStateId: string; toStateId: string; label: string }) => {
        const p = requireActive();
        if (!p) return JSON.stringify({ ok: false, error: 'No project is open.' });
        const ids = new Set((p.states ?? []).map((s) => s.id));
        if (!ids.has(input.fromStateId) || !ids.has(input.toStateId)) {
          return JSON.stringify({ ok: false, error: 'fromStateId or toStateId is not a state in this project.' });
        }
        ctx.recordCheckpoint(p.id);
        const id = uid('t');
        ctx.addTransition({ id, fromStateId: input.fromStateId, toStateId: input.toStateId, label: input.label });
        return JSON.stringify({ ok: true, transitionId: id, message: `Added transition "${input.label}".` });
      },
    },
    {
      name: 'update_transition',
      description: 'Patch a transition by id — any subset of label / fromStateId / toStateId.',
      input_schema: {
        type: 'object',
        properties: {
          transitionId: { type: 'string' },
          label: { type: 'string' },
          fromStateId: { type: 'string' },
          toStateId: { type: 'string' },
        },
        required: ['transitionId'],
        additionalProperties: false,
      },
      run: async (input: { transitionId: string; label?: string; fromStateId?: string; toStateId?: string }) => {
        const p = requireActive();
        if (!p) return JSON.stringify({ ok: false, error: 'No project is open.' });
        if (!p.transitions?.some((t) => t.id === input.transitionId)) {
          return JSON.stringify({ ok: false, error: `No transition ${input.transitionId}.` });
        }
        const patch: Partial<Transition> = {};
        if (input.label !== undefined) patch.label = input.label;
        if (input.fromStateId !== undefined) patch.fromStateId = input.fromStateId;
        if (input.toStateId !== undefined) patch.toStateId = input.toStateId;
        if (Object.keys(patch).length === 0) {
          return JSON.stringify({ ok: false, error: 'Provide at least one field to update.' });
        }
        ctx.recordCheckpoint(p.id);
        ctx.updateTransition(input.transitionId, patch);
        return JSON.stringify({ ok: true, message: `Updated transition ${input.transitionId}.` });
      },
    },
    {
      name: 'delete_transition',
      description: 'Delete a transition by id (leaves its states intact).',
      input_schema: {
        type: 'object',
        properties: { transitionId: { type: 'string' } },
        required: ['transitionId'],
        additionalProperties: false,
      },
      run: async ({ transitionId }: { transitionId: string }) => {
        const p = requireActive();
        if (!p) return JSON.stringify({ ok: false, error: 'No project is open.' });
        if (!p.transitions?.some((t) => t.id === transitionId)) {
          return JSON.stringify({ ok: false, error: `No transition ${transitionId}.` });
        }
        ctx.recordCheckpoint(p.id);
        ctx.removeTransition(transitionId);
        return JSON.stringify({ ok: true, message: `Deleted transition ${transitionId}.` });
      },
    },
    {
      name: 'get_render_errors',
      description:
        "Read the canvas parse + runtime errors for a state (the in-app equivalent of a build check). Call after editing to confirm a state renders cleanly. Runtime errors only populate while the canvas has rendered the state, so an empty result on a fresh edit means 'no error observed yet'.",
      input_schema: {
        type: 'object',
        properties: { stateId: { type: 'string' } },
        required: ['stateId'],
        additionalProperties: false,
      },
      run: async ({ stateId }: { stateId: string }) => {
        const parse = getParseError(stateId);
        const runtime = getRuntimeError(stateId);
        if (!parse && !runtime) {
          return JSON.stringify({ ok: true, clean: true, message: 'No parse or runtime errors observed.' });
        }
        return JSON.stringify({
          ok: true,
          clean: false,
          parseError: parse ? { kind: parse.kind, message: parse.message } : null,
          runtimeError: runtime ? { message: runtime.message } : null,
        });
      },
    },
  ];

  const apiTools: AnthropicTool[] = tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.input_schema,
  }));
  const toolsByName = new Map(tools.map((t) => [t.name, t.run]));
  return { apiTools, toolsByName };
}
