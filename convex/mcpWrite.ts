// Server-side reads and writes of a project's Y.Doc for the MCP endpoint
// (`convex/mcp.ts`). Nothing else in Convex writes project content: the editor,
// the sync daemon and the journey worker all build their own doc and append a
// delta. This does the same, in an action:
//
//   1. List every row of the project's yjs log and apply all of them, in
//      creation order. Refuse to continue unless every listed row arrived.
//   2. Record the state vector, edit inside one local transaction, and append
//      only the delta encoded against that vector.
//
// Step 1 is not optional. The 2026-09-09 incident (CLAUDE.md, "Not having
// downloaded something is not the same as it not existing") was a daemon that
// wrote from a partial doc: yjs identifies items by (client, clock), not by
// content, so an item re-created from incomplete state merges BESIDE the
// original rather than onto it, and the project held every state twice. A
// delta against a complete doc only ever adds new items or edits existing ones.
//
// State code is checked by the same validator the sync folder and the journey
// worker use (`scripts/stateValidatorCore.ts`), against the design system's
// `scope:` (`lib/dsScope.ts`), before anything is written. Code is replaced
// with `applyTextDiff`, the editor's own minimal-diff write, so an editor open
// on the project keeps its live binding and concurrent edits merge.
//
// Element ids (`data-pid`) are not added here: the editor backfills them when
// it mounts a project, which the journey worker already relies on.
import * as Y from 'yjs';
import { v } from '../server/runtime/values';
import { internalAction, internalMutation, internalQuery } from './_generated/server';
import type { ActionCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { internal } from './_generated/api';
import { requireMembershipForUser } from './workspaces';
import { throwAppError } from './lib/appErrors';
import { readYjsBytesForProject, readYjsIdsForProject } from './lib/yjsRunReads';
import { appendYjsRow } from './lib/yjsLog';
import { readDesignSystemBody } from './lib/designSystemBodies';
import { parseDs } from './lib/dsScope';
import {
  DEFAULT_ASSETS_FOLDER,
  copiedImagesNote,
  findImageRefsInAll,
  normaliseAssetsFolder,
  planImageCopies,
  rewriteImageSrcs,
} from './lib/handoffImages';
import { renderDsReferenceBlock } from './lib/dsReference';
import { applyTextDiff } from './lib/textDiff';
import {
  ORIGIN_LOCAL,
  getComments,
  getMeta,
  getStates,
  getStickyNotes,
  getTransitions,
  stateMapFromPlain,
  transitionMapFromPlain,
} from './yjsSchema';
import { coveredComponentsFrom, pendingEditsFor, resolveComponentSetContext, sourcePathText } from './lib/pendingEdits';
import { validate, fragmentWrapIfMultiRoot } from '../scripts/stateValidatorCore';

const BYTES_CHUNK = 8;

type DsPayload = {
  name: string;
  yaml: string;
  framework: 'react' | 'vue';
  bundleExports: string[];
  hasFrame: boolean;
};

type ProjectContext =
  | { ok: false; error: string }
  | {
      ok: true;
      projectId: Id<'projects'>;
      workspaceId: Id<'workspaces'>;
      name: string;
      framework: 'react' | 'vue';
      ds: DsPayload | null;
    };
const NEW_STATE_WIDTH = 360;

// ------------------------------------------------------------ access + DS

async function resolveDs(ctx: QueryCtx, workspaceId: Id<'workspaces'>, designSystemId: string) {
  const id = ctx.db.normalizeId('designSystems', designSystemId);
  if (id) return ctx.db.get(id);
  return ctx.db
    .query('designSystems')
    .withIndex('by_workspace_builtin', (q) => q.eq('workspaceId', workspaceId).eq('builtinKey', designSystemId))
    .first();
}

async function dsPayload(ctx: QueryCtx, ds: Doc<'designSystems'> | null): Promise<DsPayload | null> {
  if (!ds) return null;
  const body = await readDesignSystemBody(ctx, ds);
  return {
    name: ds.name,
    yaml: body.yaml,
    framework: (ds.framework ?? 'react') as 'react' | 'vue',
    bundleExports: ds.bundleExports ?? [],
    hasFrame: ds.hasFrame ?? false,
  };
}

// Everything an edit or read needs, or the reason it cannot happen. Never
// throws, so the MCP layer can turn a refusal into a message the model reads.
export const _projectContext = internalQuery({
  args: { userId: v.id('users'), projectId: v.string(), write: v.boolean() },
  handler: async (ctx, { userId, projectId, write }): Promise<ProjectContext> => {
    const id = ctx.db.normalizeId('projects', projectId);
    const project = id ? await ctx.db.get(id) : null;
    if (!project) return { ok: false, error: 'No project with that id. Call list_projects to find one.' };
    try {
      await requireMembershipForUser(ctx, project.workspaceId, userId, write ? 'editor' : 'viewer');
    } catch {
      return {
        ok: false,
        error: write
          ? 'The user cannot change this project. They need to be an editor of its workspace.'
          : 'No project with that id. Call list_projects to find one.',
      };
    }
    const ds = await dsPayload(ctx, await resolveDs(ctx, project.workspaceId, project.designSystemId));
    return {
      ok: true,
      projectId: project._id,
      workspaceId: project.workspaceId,
      name: project.name,
      framework: project.framework ?? 'react',
      ds,
    };
  },
});

export const _logIds = internalQuery({
  args: { projectId: v.id('projects') },
  handler: async (ctx, { projectId }) => (await readYjsIdsForProject(ctx, projectId)).map((r) => r._id),
});

export const _logBytes = internalQuery({
  args: { projectId: v.id('projects'), ids: v.array(v.id('yjsUpdates')) },
  handler: async (ctx, { projectId, ids }) =>
    (await readYjsBytesForProject(ctx, projectId, ids)).map((r) => ({ _id: r._id, bytes: r.bytes })),
});

export const _appendDelta = internalMutation({
  args: {
    userId: v.id('users'),
    projectId: v.id('projects'),
    bytes: v.bytes(),
    statesCount: v.number(),
    transitionsCount: v.number(),
  },
  handler: async (
    ctx,
    { userId, projectId, bytes, statesCount, transitionsCount },
  ): Promise<{ ok: true } | { ok: false; error: string }> => {
    const project = await ctx.db.get(projectId);
    if (!project) return { ok: false, error: 'The project no longer exists.' };
    // Re-checked here, inside the mutation that writes: the action's earlier
    // check ran in a separate transaction.
    try {
      await requireMembershipForUser(ctx, project.workspaceId, userId, 'editor');
    } catch {
      return {
        ok: false,
        error: "The user is no longer an editor of this workspace.",
      };
    }
    await appendYjsRow(ctx, { projectId, clientId: 'mcp', bytes, kind: 'update' });
    // Home-list counts, as `yjsUpdates.append` does for the daemon (#288).
    await ctx.db.patch(projectId, { statesCount, transitionsCount });
    return { ok: true };
  },
});

// -------------------------------------------------------------- doc load

// Apply the WHOLE log or fail. `readYjsBytesForProject` silently drops ids
// past its byte budget, so anything not returned is asked for again; a row
// that never arrives aborts the write rather than editing a partial doc.
async function loadDoc(ctx: ActionCtx, projectId: Id<'projects'>): Promise<Y.Doc> {
  const ids: Id<'yjsUpdates'>[] = await ctx.runQuery(internal.mcpWrite._logIds, { projectId });
  const bytesById = new Map<string, ArrayBuffer>();
  let pending = ids;
  for (let attempt = 0; pending.length > 0 && attempt < 3; attempt++) {
    for (let i = 0; i < pending.length; i += BYTES_CHUNK) {
      const rows = await ctx.runQuery(internal.mcpWrite._logBytes, {
        projectId,
        ids: pending.slice(i, i + BYTES_CHUNK),
      });
      for (const r of rows as Array<{ _id: Id<'yjsUpdates'>; bytes: ArrayBuffer }>) bytesById.set(r._id, r.bytes);
    }
    pending = ids.filter((id) => !bytesById.has(id));
  }
  if (pending.length > 0) {
    throwAppError('INTERNAL', {
      message: `Could not read ${pending.length} of ${ids.length} rows of the project history.`,
    });
  }
  const doc = new Y.Doc();
  for (const id of ids) Y.applyUpdate(doc, new Uint8Array(bytesById.get(id)!));
  return doc;
}

function findStateMap(doc: Y.Doc, stateId: string): Y.Map<unknown> | null {
  for (const m of getStates(doc)) if (m.get('id') === stateId) return m;
  return null;
}

function findTransitionMap(doc: Y.Doc, transitionId: string): Y.Map<unknown> | null {
  for (const m of getTransitions(doc)) if (m.get('id') === transitionId) return m;
  return null;
}

function stripPids(code: string): string {
  return code.replace(/\s+data-pid="[^"]*"/g, '');
}

function shortId(prefix: string): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}-${Date.now().toString(36)}-${hex}`;
}

// ------------------------------------------------------------- validation

function checkCode(code: string, framework: 'react' | 'vue', ds: DsPayload | null) {
  const parsed = ds
    ? parseDs({ yaml: ds.yaml, framework, bundleExports: ds.bundleExports, hasFrame: ds.hasFrame })
    : null;
  const result = validate({
    code,
    framework,
    scope: parsed?.scope ?? [],
    scopeNamespaces: parsed?.scopeNamespaces ?? [],
    scopeAliases: parsed?.scope,
    bundleExports: parsed?.bundleExports,
    tokens: parsed ? { colors: parsed.tokens.colors } : undefined,
  });
  const errors = result.errors.filter((e) => (e.severity ?? 'error') === 'error');
  const warnings = result.errors.filter((e) => e.severity === 'warning');
  const describe = (e: (typeof result.errors)[number]) =>
    `Line ${e.line}:${e.column}: ${e.message}${e.hintTitle ? ` (${e.hintTitle}${e.hintSuggestion ? ` ${e.hintSuggestion}` : ''})` : ''}`;
  return { ok: errors.length === 0, errors: errors.map(describe), warnings: warnings.map(describe) };
}

async function readContext(ctx: ActionCtx, userId: Id<'users'>, projectId: string, write: boolean): Promise<ProjectContext> {
  return ctx.runQuery(internal.mcpWrite._projectContext, { userId, projectId, write });
}

// ------------------------------------------------------------------ reads

type ReadProjectResult =
  | { ok: false; error: string }
  | {
      ok: true;
      projectId: Id<'projects'>;
      name: string;
      framework: 'react' | 'vue';
      designSystem: string | null;
      states: Array<{ id: string; name: string; code: string }>;
      transitions: Array<{ id: string; fromStateId: string; toStateId: string; label: string }>;
    };

export const readProject = internalAction({
  args: { userId: v.id('users'), projectId: v.string(), stateId: v.optional(v.string()) },
  handler: async (ctx, { userId, projectId, stateId }): Promise<ReadProjectResult> => {
    const pc = await readContext(ctx, userId, projectId, false);
    if (!pc.ok) return { ok: false, error: pc.error };
    const doc = await loadDoc(ctx, pc.projectId);
    const states = getStates(doc)
      .toArray()
      .map((m) => ({
        id: String(m.get('id')),
        name: String(m.get('name') ?? ''),
        code: stripPids((m.get('code') as Y.Text | undefined)?.toString() ?? ''),
      }))
      .filter((s) => !stateId || s.id === stateId);
    if (stateId && states.length === 0) return { ok: false, error: `No state ${stateId} in this project.` };
    const transitions = getTransitions(doc)
      .toArray()
      .map((m) => ({
        id: String(m.get('id')),
        fromStateId: String(m.get('fromStateId')),
        toStateId: String(m.get('toStateId')),
        label: String(m.get('label') ?? ''),
      }));
    return {
      ok: true,
      projectId: pc.projectId,
      name: pc.name,
      framework: pc.framework,
      designSystem: pc.ds?.name ?? null,
      states,
      transitions,
    };
  },
});

type ReadDsResult =
  | { ok: false; error: string }
  | { ok: true; name: string | null; framework: 'react' | 'vue'; scope: string[]; reference: string };

export const readDesignSystem = internalAction({
  args: { userId: v.id('users'), projectId: v.string() },
  handler: async (ctx, { userId, projectId }): Promise<ReadDsResult> => {
    const pc = await readContext(ctx, userId, projectId, false);
    if (!pc.ok) return { ok: false, error: pc.error };
    if (!pc.ds) {
      return {
        ok: true,
        name: null,
        framework: pc.framework,
        scope: [],
        reference: 'This project has no design system. Use plain HTML elements only.',
      };
    }
    const parsed = parseDs({
      yaml: pc.ds.yaml,
      framework: pc.framework,
      bundleExports: pc.ds.bundleExports,
      hasFrame: pc.ds.hasFrame,
    });
    return {
      ok: true,
      name: pc.ds.name,
      framework: pc.framework,
      scope: parsed.scope,
      reference: renderDsReferenceBlock({ parsedDs: parsed, framework: pc.framework }),
    };
  },
});

export const readRenderStatus = internalQuery({
  args: { projectId: v.id('projects') },
  handler: async (ctx, { projectId }) => {
    const rows = await ctx.db
      .query('stateRenderStatus')
      .withIndex('by_project', (q) => q.eq('projectId', projectId))
      .collect();
    return rows.map((r) => ({
      stateId: r.stateId,
      parseError: r.parseError?.message ?? null,
      runtimeError: r.runtimeError
        ? `${r.runtimeError.message}${r.runtimeError.hintTitle ? ` (${r.runtimeError.hintTitle})` : ''}`
        : null,
    }));
  },
});

// ----------------------------------------------------------------- writes

const editOp = v.union(
  v.object({ kind: v.literal('commitState'), stateId: v.optional(v.string()), name: v.optional(v.string()), code: v.string() }),
  v.object({ kind: v.literal('deleteState'), stateId: v.string() }),
  v.object({
    kind: v.literal('commitTransition'),
    transitionId: v.optional(v.string()),
    fromStateId: v.optional(v.string()),
    toStateId: v.optional(v.string()),
    label: v.optional(v.string()),
  }),
  v.object({ kind: v.literal('deleteTransition'), transitionId: v.string() }),
);

type EditResult =
  | { ok: true; message: string; stateId?: string; transitionId?: string; warnings?: string[] }
  | { ok: false; error: string };

export const applyEdit = internalAction({
  args: { userId: v.id('users'), projectId: v.string(), op: editOp },
  handler: async (ctx, { userId, projectId, op }): Promise<EditResult> => {
    const pc = await readContext(ctx, userId, projectId, true);
    if (!pc.ok) return { ok: false, error: pc.error };

    // Validate before touching the log.
    let code: string | null = null;
    let warnings: string[] = [];
    if (op.kind === 'commitState') {
      code = pc.framework === 'react' ? fragmentWrapIfMultiRoot(op.code).code : op.code;
      const check = checkCode(code, pc.framework, pc.ds);
      if (!check.ok) {
        return {
          ok: false,
          error: `The state was not saved. Fix these and try again:\n${check.errors.join('\n')}`,
        };
      }
      warnings = check.warnings;
    }

    const doc = await loadDoc(ctx, pc.projectId);
    const before = Y.encodeStateVector(doc);
    let result = { ok: false, error: 'Nothing changed.' } as EditResult;

    doc.transact(() => {
      if (op.kind === 'commitState') {
        if (op.stateId) {
          const m = findStateMap(doc, op.stateId);
          if (!m) {
            result = { ok: false, error: `No state ${op.stateId} in this project. Omit stateId to create a new state.` };
            return;
          }
          const text = m.get('code');
          if (text instanceof Y.Text) applyTextDiff(text, code!);
          else m.set('code', new Y.Text(code!));
          if (op.name && op.name !== m.get('name')) m.set('name', op.name);
          result = { ok: true, message: `Updated ${String(m.get('name'))}.`, stateId: op.stateId };
        } else {
          const id = shortId('state');
          const name = op.name?.trim() || `Screen ${getStates(doc).length + 1}`;
          getStates(doc).push([stateMapFromPlain({ id, name, nodes: [], code: code!, width: NEW_STATE_WIDTH })]);
          result = { ok: true, message: `Created ${name}.`, stateId: id };
        }
      } else if (op.kind === 'deleteState') {
        const states = getStates(doc);
        const idx = states.toArray().findIndex((m) => m.get('id') === op.stateId);
        if (idx < 0) {
          result = { ok: false, error: `No state ${op.stateId} in this project.` };
          return;
        }
        const name = String(states.get(idx).get('name'));
        states.delete(idx, 1);
        // Transitions touching it go too, back to front so indices hold.
        const transitions = getTransitions(doc);
        for (let i = transitions.length - 1; i >= 0; i--) {
          const t = transitions.get(i);
          if (t.get('fromStateId') === op.stateId || t.get('toStateId') === op.stateId) transitions.delete(i, 1);
        }
        result = { ok: true, message: `Deleted ${name} and its transitions.` };
      } else if (op.kind === 'commitTransition') {
        for (const sid of [op.fromStateId, op.toStateId]) {
          if (sid && !findStateMap(doc, sid)) {
            result = { ok: false, error: `No state ${sid} in this project.` };
            return;
          }
        }
        if (op.transitionId) {
          const m = findTransitionMap(doc, op.transitionId);
          if (!m) {
            result = { ok: false, error: `No transition ${op.transitionId}. Omit transitionId to create one.` };
            return;
          }
          if (op.fromStateId) m.set('fromStateId', op.fromStateId);
          if (op.toStateId) m.set('toStateId', op.toStateId);
          if (op.label !== undefined) m.set('label', op.label);
          result = { ok: true, message: 'Updated the transition.', transitionId: op.transitionId };
        } else {
          if (!op.fromStateId || !op.toStateId) {
            result = { ok: false, error: 'fromStateId and toStateId are both needed to create a transition.' };
            return;
          }
          const id = shortId('t');
          getTransitions(doc).push([
            transitionMapFromPlain({ id, fromStateId: op.fromStateId, toStateId: op.toStateId, label: op.label ?? '' }),
          ]);
          result = {
            ok: true,
            message: `Created the transition. Put data-transition="${id}" on the element that triggers it in the "from" state.`,
            transitionId: id,
          };
        }
      } else {
        const transitions = getTransitions(doc);
        const idx = transitions.toArray().findIndex((m) => m.get('id') === op.transitionId);
        if (idx < 0) {
          result = { ok: false, error: `No transition ${op.transitionId}.` };
          return;
        }
        transitions.delete(idx, 1);
        result = { ok: true, message: 'Deleted the transition.' };
      }
    }, ORIGIN_LOCAL);

    if (!result.ok) return result;
    const delta = Y.encodeStateAsUpdate(doc, before);
    const appended = await ctx.runMutation(internal.mcpWrite._appendDelta, {
      userId,
      projectId: pc.projectId,
      bytes: delta.buffer.slice(delta.byteOffset, delta.byteOffset + delta.byteLength) as ArrayBuffer,
      statesCount: getStates(doc).length,
      transitionsCount: getTransitions(doc).length,
    });
    if (!appended.ok) return { ok: false, error: appended.error };
    return warnings.length ? { ...result, warnings } : result;
  },
});

// ------------------------------------------------ handoff + component edits

export type PendingComponentEditItem = {
  componentName: string;
  componentSourcePath: string;
  projectId: Id<'projects'>;
  baseSource: string | null;
  specimens: Array<{ id: string; name: string; code: string }>;
  openComments: Array<{ author: string; text: string; stateId?: string }>;
};

type DsPendingQueryResult =
  | { ok: false; error: string }
  | {
      ok: true;
      designSystemId: Id<'designSystems'>;
      workspaceId: Id<'workspaces'>;
      name: string;
      slug: string;
      framework: 'react' | 'vue';
      components: Array<{
        projectId: Id<'projects'>;
        componentName: string;
        componentSourcePath: string;
        baseSource: string | null;
      }>;
    };

export const _designSystemPendingContext = internalQuery({
  args: { userId: v.id('users'), designSystemId: v.string() },
  handler: async (ctx, { userId, designSystemId }): Promise<DsPendingQueryResult> => {
    const id = ctx.db.normalizeId('designSystems', designSystemId);
    const ds = id ? await ctx.db.get(id) : null;
    if (!ds) {
      return { ok: false, error: 'No design system with that id. Call list_workspaces to find one.' };
    }
    try {
      await requireMembershipForUser(ctx, ds.workspaceId, userId, 'viewer');
    } catch {
      return { ok: false, error: 'No design system with that id. Call list_workspaces to find one.' };
    }
    const pending = await pendingEditsFor(ctx, ds);
    const components = await resolveComponentSetContext(ctx, coveredComponentsFrom(pending));
    return {
      ok: true,
      designSystemId: ds._id,
      workspaceId: ds.workspaceId,
      name: ds.name,
      slug: ds.slug,
      framework: (ds.framework ?? 'react') as 'react' | 'vue',
      components,
    };
  },
});

export const _projectDesignSystemId = internalQuery({
  args: { userId: v.id('users'), projectId: v.string() },
  handler: async (ctx, { userId, projectId }) => {
    const id = ctx.db.normalizeId('projects', projectId);
    const project = id ? await ctx.db.get(id) : null;
    if (!project) return null;
    try {
      await requireMembershipForUser(ctx, project.workspaceId, userId, 'viewer');
    } catch {
      return null;
    }
    const ds = await resolveDs(ctx, project.workspaceId, project.designSystemId);
    return {
      goal: project.goal ?? '',
      description: project.description ?? '',
      designSystemId: ds?._id ?? null,
      designSystemSlug: ds?.slug ?? null,
    };
  },
});

function readOpenCommentsFromDoc(doc: Y.Doc): Array<{ author: string; text: string; stateId?: string }> {
  return getComments(doc)
    .toArray()
    .filter((m) => !m.get('resolved') && !m.get('snapshotId'))
    .map((m) => ({
      author: String(m.get('author') ?? 'Reviewer'),
      text: String(m.get('text') ?? '').trim(),
      stateId: typeof m.get('stateId') === 'string' ? (m.get('stateId') as string) : undefined,
    }))
    .filter((c) => c.text.length > 0);
}

function readStickyNotesFromDoc(doc: Y.Doc): Array<{ author?: string; text: string }> {
  return getStickyNotes(doc)
    .toArray()
    .map((m) => ({
      author: typeof m.get('author') === 'string' ? (m.get('author') as string) : undefined,
      text: String(m.get('text') ?? '').trim(),
    }))
    .filter((n) => n.text.length > 0);
}

async function hydratePendingEdits(
  ctx: ActionCtx,
  items: Array<{
    projectId: Id<'projects'>;
    componentName: string;
    componentSourcePath: string;
    baseSource: string | null;
  }>,
): Promise<PendingComponentEditItem[]> {
  const hydrated: PendingComponentEditItem[] = [];
  for (const item of items) {
    const doc = await loadDoc(ctx, item.projectId);
    const specimens = getStates(doc)
      .toArray()
      .map((m) => ({
        id: String(m.get('id')),
        name: String(m.get('name') ?? ''),
        code: stripPids((m.get('code') as Y.Text | undefined)?.toString() ?? ''),
      }));
    hydrated.push({
      componentName: item.componentName,
      componentSourcePath: item.componentSourcePath,
      projectId: item.projectId,
      baseSource: item.baseSource,
      specimens,
      openComments: readOpenCommentsFromDoc(doc),
    });
  }
  return hydrated;
}

export type ListPendingComponentEditsResult =
  | { ok: false; error: string }
  | {
      ok: true;
      designSystemId: Id<'designSystems'>;
      designSystemName: string;
      designSystemSlug: string;
      framework: 'react' | 'vue';
      edits: PendingComponentEditItem[];
    };

export const listPendingComponentEdits = internalAction({
  args: { userId: v.id('users'), designSystemId: v.string() },
  handler: async (ctx, { userId, designSystemId }): Promise<ListPendingComponentEditsResult> => {
    const dsCtx = await ctx.runQuery(internal.mcpWrite._designSystemPendingContext, {
      userId,
      designSystemId,
    });
    if (!dsCtx.ok) return { ok: false, error: dsCtx.error };
    const edits = await hydratePendingEdits(ctx, dsCtx.components);
    return {
      ok: true,
      designSystemId: dsCtx.designSystemId,
      designSystemName: dsCtx.name,
      designSystemSlug: dsCtx.slug,
      framework: dsCtx.framework,
      edits,
    };
  },
});

export type ReadHandoffContextResult =
  | { ok: false; error: string }
  | {
      ok: true;
      mode: 'project' | 'components';
      markdown: string;
      structured: Record<string, unknown>;
    };

export const readHandoffContext = internalAction({
  args: {
    userId: v.id('users'),
    projectId: v.optional(v.string()),
    designSystemId: v.optional(v.string()),
    selectedStateIds: v.optional(v.array(v.string())),
    brief: v.optional(v.string()),
    assetsFolder: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<ReadHandoffContextResult> => {
    const projectId = args.projectId?.trim() || '';
    const designSystemId = args.designSystemId?.trim() || '';
    const brief = args.brief?.trim() || '';

    if (!projectId && !designSystemId) {
      return { ok: false, error: 'Pass either projectId (for a project handoff) or designSystemId (for pending component edits).' };
    }

    if (!projectId && designSystemId) {
      const pending = await ctx.runAction(internal.mcpWrite.listPendingComponentEdits, {
        userId: args.userId,
        designSystemId,
      });
      if (!pending.ok) return { ok: false, error: pending.error };
      const sections: string[] = [
        `# Component Edits Handoff: ${pending.designSystemName} (\`${pending.designSystemSlug}\`, ${pending.framework})`,
      ];
      if (brief) {
        sections.push(`\n## Brief\n${brief}`);
      }
      if (pending.edits.length === 0) {
        sections.push('\nNo pending component edits exist on this design system.');
      } else {
        for (const edit of pending.edits) {
          sections.push(`\n## Component \`${edit.componentName}\` (${sourcePathText(edit.componentSourcePath)})`);
          if (edit.baseSource) {
            sections.push(`\n### Baseline Source Snapshot\n\`\`\`\n${edit.baseSource}\n\`\`\``);
          }
          for (const sp of edit.specimens) {
            sections.push(`\n### Edited Specimen: ${sp.name} (${sp.id})\n\`\`\`${pending.framework === 'vue' ? 'vue' : 'tsx'}\n${sp.code}\n\`\`\``);
          }
          if (edit.openComments.length > 0) {
            sections.push(
              `\n### Open Review Comments\n${edit.openComments.map((c) => `- **${c.author}**: ${c.text}`).join('\n')}`,
            );
          }
        }
      }
      return {
        ok: true,
        mode: 'components',
        markdown: sections.join('\n'),
        structured: pending,
      };
    }

    const pc = await readContext(ctx, args.userId, projectId, false);
    if (!pc.ok) return { ok: false, error: pc.error };
    const extra = await ctx.runQuery(internal.mcpWrite._projectDesignSystemId, {
      userId: args.userId,
      projectId,
    });
    const doc = await loadDoc(ctx, pc.projectId);
    const meta = getMeta(doc);
    const goal = String(meta.get('goal') ?? extra?.goal ?? '').trim();
    const description = String(meta.get('description') ?? extra?.description ?? '').trim();

    const allStates = getStates(doc)
      .toArray()
      .map((m) => ({
        id: String(m.get('id')),
        name: String(m.get('name') ?? ''),
        code: stripPids((m.get('code') as Y.Text | undefined)?.toString() ?? ''),
      }));
    const selectedSet =
      args.selectedStateIds && args.selectedStateIds.length > 0 ? new Set(args.selectedStateIds) : null;
    const targetStates = selectedSet ? allStates.filter((s) => selectedSet.has(s.id)) : allStates;
    if (selectedSet && targetStates.length === 0) {
      return { ok: false, error: 'None of selectedStateIds matched states in this project.' };
    }

    const transitions = getTransitions(doc)
      .toArray()
      .map((m) => ({
        id: String(m.get('id')),
        fromStateId: String(m.get('fromStateId')),
        toStateId: String(m.get('toStateId')),
        label: String(m.get('label') ?? ''),
      }));
    const openComments = readOpenCommentsFromDoc(doc);
    const stickyNotes = readStickyNotesFromDoc(doc);

    let pendingEdits: PendingComponentEditItem[] = [];
    if (extra?.designSystemId) {
      const dsPending = await ctx.runQuery(internal.mcpWrite._designSystemPendingContext, {
        userId: args.userId,
        designSystemId: extra.designSystemId,
      });
      if (dsPending.ok && dsPending.components.length > 0) {
        pendingEdits = await hydratePendingEdits(ctx, dsPending.components);
      }
    }

    const parsedDs = pc.ds
      ? parseDs({
          yaml: pc.ds.yaml,
          framework: pc.framework,
          bundleExports: pc.ds.bundleExports,
          hasFrame: pc.ds.hasFrame,
        })
      : null;

    // Images on the canvas point at Statecraft's storage. The agent copies each
    // into the repository with `save_handoff_images`, and the code it reads
    // already points at the copies. See `lib/handoffImages.ts`.
    const imageRefs = findImageRefsInAll(targetStates.map((s) => s.code));
    let imagesSection: string | null = null;
    let images: Array<{ storageId: string; path: string }> = [];
    if (imageRefs.length > 0) {
      const chosen = args.assetsFolder?.trim() ? normaliseAssetsFolder(args.assetsFolder) : undefined;
      if (chosen === null) {
        return {
          ok: false,
          error: `\`${args.assetsFolder}\` is not a folder inside the repository. Pass assetsFolder as a repository-relative folder, for example \`${DEFAULT_ASSETS_FOLDER}\`.`,
        };
      }
      const folder = chosen ?? parsedDs?.handoffAssetsFolder ?? null;
      if (!folder) {
        imagesSection =
          `\n## Images\nThis design has ${imageRefs.length} image(s) stored in Statecraft. Their current addresses stop working when Statecraft stops, so do not write them into the repository. ` +
          `When you write code into a repository, first ask the user which repository folder to copy the images into (suggest \`${DEFAULT_ASSETS_FOLDER}\`), then call read_handoff_context again with that folder as assetsFolder.`;
      } else {
        const stored = await ctx.runQuery(internal.projectImages._storedImages, {
          workspaceId: pc.workspaceId,
          storageIds: imageRefs.map((r) => r.storageId),
        });
        const plan = planImageCopies(imageRefs, stored, folder);
        for (const st of targetStates) st.code = rewriteImageSrcs(st.code, plan.srcById);
        images = plan.copies.map((c) => ({ storageId: c.storageId, path: c.path }));
        const parts = [`\n## Images`];
        if (images.length > 0) {
          parts.push(
            `When you write code into a repository, first call \`save_handoff_images\` with \`repoRoot\` set to the repository's absolute path and \`images\` set to this list. It copies each image into the repository.`,
            '```json',
            JSON.stringify(images),
            '```',
            copiedImagesNote(folder),
          );
        }
        if (plan.missing.length > 0) {
          parts.push(
            `${plan.missing.length} image(s) are no longer stored in Statecraft (data-sc-image-id ${plan.missing.map((m) => `\`${m}\``).join(', ')}). Leave them out and say so in your summary.`,
          );
        }
        imagesSection = parts.join('\n');
      }
    }

    const codeFence = pc.framework === 'vue' ? 'vue' : 'tsx';
    const lines: string[] = [
      `# Handoff Specification: ${pc.name}`,
      `- Framework: ${pc.framework}`,
      `- Design system: ${pc.ds?.name ?? 'none'}${extra?.designSystemSlug ? ` (\`${extra.designSystemSlug}\`)` : ''}`,
      `- Scope: ${selectedSet ? `${targetStates.length} selected state(s) of ${allStates.length}` : `all ${allStates.length} state(s)`}`,
    ];
    if (goal) lines.push(`- Goal: ${goal}`);
    if (description) lines.push(`- Description: ${description}`);
    if (brief) lines.push(`\n## Additional Brief\n${brief}`);
    if (parsedDs && parsedDs.scope.length > 0) {
      lines.push(`\n## Design-System Scope Exports\n${parsedDs.scope.join(', ')}`);
    }
    for (const st of targetStates) {
      lines.push(`\n## State: ${st.name} (id \`${st.id}\`)\n\`\`\`${codeFence}\n${st.code}\n\`\`\``);
    }
    if (transitions.length > 0) {
      const stateNameById = new Map(allStates.map((s) => [s.id, s.name]));
      lines.push(
        `\n## Transitions\nBuild these transitions and no others. Do not add navigation the design does not have, such as a Back link.\n${transitions
          .map(
            (t) =>
              `- \`${t.id}\`: ${stateNameById.get(t.fromStateId) ?? t.fromStateId} (\`${t.fromStateId}\`) -> ${stateNameById.get(t.toStateId) ?? t.toStateId} (\`${t.toStateId}\`)${t.label ? ` — "${t.label}"` : ''}`,
          )
          .join('\n')}`,
      );
    }
    if (openComments.length > 0) {
      lines.push(
        `\n## Open Review Comments\n${openComments
          .map((c) => `- **${c.author}**${c.stateId ? ` (state \`${c.stateId}\`)` : ''}: ${c.text}`)
          .join('\n')}`,
      );
    }
    if (imagesSection) lines.push(imagesSection);
    if (stickyNotes.length > 0) {
      lines.push(
        `\n## Canvas Notes\n${stickyNotes.map((n) => `- ${n.author ? `**${n.author}**: ` : ''}${n.text}`).join('\n')}`,
      );
    }
    if (pendingEdits.length > 0) {
      lines.push(`\n## Pending Design-System Component Edits (${pendingEdits.length})`);
      for (const edit of pendingEdits) {
        lines.push(`- \`${edit.componentName}\` (${sourcePathText(edit.componentSourcePath)}, ${edit.specimens.length} edited specimen(s))`);
      }
    }

    return {
      ok: true,
      mode: 'project',
      markdown: lines.join('\n'),
      structured: {
        projectId: pc.projectId,
        name: pc.name,
        framework: pc.framework,
        designSystem: pc.ds?.name ?? null,
        designSystemId: extra?.designSystemId ?? null,
        designSystemSlug: extra?.designSystemSlug ?? null,
        goal,
        description,
        brief,
        states: targetStates,
        transitions,
        openComments,
        stickyNotes,
        pendingComponentEditsCount: pendingEdits.length,
        images,
      },
    };
  },
});
