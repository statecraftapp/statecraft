// Statecraft's MCP tools, for coding agents.
//
// `statecraft mcp` (daemon/cli) speaks MCP over stdio to the agent and
// forwards each JSON-RPC message to the `rpc` action below, signed in as the
// CLI's user. The tools work on the user's own projects with the same
// membership checks as the editor; the editor shows their changes live.
import { v } from 'convex/values';
import { action, internalMutation, internalQuery } from './_generated/server';
import type { ActionCtx } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { internal } from './_generated/api';
import { appUrl } from './lib/appUrl';
import { requireMembershipForUser } from './workspaces';
import { createProjectForUser, deleteProjectCascade } from './projects';
import { pendingEditsFor, reapPreviewIfNoPendingEdits } from './lib/pendingEdits';
import { stateAuthoringRules } from './lib/stateAuthoring';
import { auth } from './auth';
import { throwAppError } from './lib/appErrors';

const PROTOCOL_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'];
const LIST_LIMIT = 50;

type Access = { userId: Id<'users'> };

// ---------------------------------------------------------------- data

export const _listProjectsForUser = internalQuery({
  args: { userId: v.id('users'), query: v.optional(v.string()) },
  handler: async (ctx, { userId, query }) => {
    const memberships = await ctx.db
      .query('workspaceMembers')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .collect();
    const needle = query?.trim().toLowerCase();
    const out: Array<{
      projectId: Id<'projects'>;
      name: string;
      workspaceId: Id<'workspaces'>;
      workspaceName: string;
      framework: string;
      states: number;
      updatedAt: number;
    }> = [];
    for (const m of memberships) {
      const ws = await ctx.db.get(m.workspaceId);
      if (!ws) continue;
      const rows = await ctx.db
        .query('projects')
        .withIndex('by_workspace', (q) => q.eq('workspaceId', m.workspaceId))
        .collect();
      for (const r of rows) {
        // Component-editing and PR-preview projects are machinery, not the
        // user's work (Home hides them for the same reason).
        if (r.componentContext || r.prContext) continue;
        if (needle && !r.name.toLowerCase().includes(needle) && !ws.name.toLowerCase().includes(needle)) continue;
        out.push({
          projectId: r._id,
          name: r.name,
          workspaceId: ws._id,
          workspaceName: ws.name,
          framework: r.framework ?? 'react',
          states: r.statesCount ?? 0,
          updatedAt: r.updatedAt ?? r._creationTime,
        });
      }
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return out.slice(0, LIST_LIMIT);
  },
});

export const _projectForUser = internalQuery({
  args: { userId: v.id('users'), projectId: v.string() },
  handler: async (ctx, { userId, projectId }) => {
    const id = ctx.db.normalizeId('projects', projectId);
    if (!id) return null;
    const row = await ctx.db.get(id);
    if (!row) return null;
    try {
      await requireMembershipForUser(ctx, row.workspaceId, userId);
    } catch {
      return null;
    }
    return { projectId: row._id, workspaceId: row.workspaceId, name: row.name };
  },
});

export const _listWorkspacesForUser = internalQuery({
  args: { userId: v.id('users') },
  handler: async (ctx, { userId }) => {
    const memberships = await ctx.db
      .query('workspaceMembers')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .collect();
    const out = [];
    for (const m of memberships) {
      const ws = await ctx.db.get(m.workspaceId);
      if (!ws) continue;
      const dsRows = await ctx.db
        .query('designSystems')
        .withIndex('by_workspace', (q) => q.eq('workspaceId', m.workspaceId))
        .collect();
      out.push({
        workspaceId: ws._id,
        name: ws.name,
        role: m.role,
        designSystems: dsRows
          .filter((d) => !d.isEphemeral)
          .map((d) => ({ designSystemId: d._id, name: d.name, framework: d.framework ?? 'react' })),
      });
    }
    return out;
  },
});

export const _createProject = internalMutation({
  args: {
    userId: v.id('users'),
    workspaceId: v.string(),
    designSystemId: v.string(),
    name: v.string(),
    goal: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<{ ok: true; projectId: Id<'projects'> } | { ok: false; error: string }> => {
    const workspaceId = ctx.db.normalizeId('workspaces', args.workspaceId);
    const dsId = ctx.db.normalizeId('designSystems', args.designSystemId);
    const ds = dsId ? await ctx.db.get(dsId) : null;
    if (!workspaceId || !ds || ds.workspaceId !== workspaceId) {
      return { ok: false, error: 'Use a workspaceId and one of its designSystemIds from list_workspaces.' };
    }
    try {
      const { _id } = await createProjectForUser(ctx, args.userId, {
        workspaceId,
        name: args.name.trim().slice(0, 120) || 'Untitled project',
        goal: args.goal?.trim() ?? '',
        description: '',
        designSystemId: ds._id,
        body: JSON.stringify({ states: [], transitions: [] }),
        framework: ds.framework ?? 'react',
      });
      return { ok: true, projectId: _id };
    } catch {
      return {
        ok: false,
        error: "The project was not created. The user must be an editor of the workspace.",
      };
    }
  },
});

export const _clearPendingComponentEdits = internalMutation({
  args: { userId: v.id('users'), designSystemId: v.string() },
  handler: async (
    ctx,
    { userId, designSystemId },
  ): Promise<{ ok: true; cleared: string[]; previewReaped: boolean } | { ok: false; error: string }> => {
    const id = ctx.db.normalizeId('designSystems', designSystemId);
    const ds = id ? await ctx.db.get(id) : null;
    if (!ds) return { ok: false, error: 'No design system with that id. Call list_workspaces to find one.' };
    try {
      await requireMembershipForUser(ctx, ds.workspaceId, userId, 'editor');
    } catch {
      return { ok: false, error: 'The user must be an editor of the workspace to clear pending component edits.' };
    }
    const projects = await pendingEditsFor(ctx, ds);
    const cleared = projects.map((p) => p.componentContext!.componentName).sort();
    for (const p of projects) await deleteProjectCascade(ctx, p._id);
    const previewReaped = await reapPreviewIfNoPendingEdits(ctx, ds);
    return { ok: true, cleared, previewReaped };
  },
});

const JOURNEY_IMPORT_GUIDE = `# Importing a User Journey from a Repository into Statecraft

Follow these steps to turn an existing flow in a checked-out codebase into a live, interactive multi-state Statecraft project:

1. **Inspect the repository flow**:
   - Locate the router / route files, page components, layout / navigation chrome, and fixture or realistic sample data for the requested journey.
   - Note the primary screens in the flow (typically 3–7 distinct states: entry state, active / filled interaction states, key modal / drawer or validation states, and confirmation / result state).

2. **Create the project and load its design-system rules**:
   - Call \`list_workspaces\` if \`workspaceId\` or \`designSystemId\` is unknown. (If the workspace has no design system yet, import the repository's components first via \`design_system_guide\` -> \`check_local_design_system\` -> \`publish_local_design_system\`.)
   - Call \`create_project\` with \`workspaceId\`, \`designSystemId\`, a clear \`name\`, and a concise \`goal\`.
   - Call \`read_design_system\` on the returned \`projectId\`. Every state MUST obey the authoring rules and reference ONLY components listed in \`scope:\` plus plain HTML elements.

3. **Author each screen with \`commit_state\`**:
   - Translate each screen of the repository's route/page into static Statecraft JSX or Vue markup using the design system's real components, realistic domain labels/copy from the repo, and faithful page chrome.
   - Do not import modules, define hooks/reactive handlers, or fetch over the network inside state code — each state represents one concrete UI snapshot.
   - Fix any validation errors returned by \`commit_state\` immediately before moving on.

4. **Wire interactive transitions**:
   - For each clickable progression between states (buttons, tabs, rows, links), call \`commit_transition\` with \`{ projectId, fromStateId, toStateId, label }\`.
   - Update the \`fromStateId\` code via \`commit_state\` to attach \`data-transition="<transitionId>"\` to the triggering element so clicking it in Preview / Present navigates between screens.

5. **Verify and finish**:
   - Call \`get_render_errors\` to check for any reported runtime or parse issues, and call \`editor_link\` to share the project URL.`;

// --------------------------------------------------------------- tools

const READ = { securitySchemes: [{ type: 'oauth2', scopes: ['projects:read'] }] };
const WRITE = { securitySchemes: [{ type: 'oauth2', scopes: ['projects:write'] }] };
const READ_ONLY = { readOnlyHint: true, openWorldHint: false, destructiveHint: false };
const WRITES = { readOnlyHint: false, openWorldHint: false, destructiveHint: false };
const DELETES = { readOnlyHint: false, openWorldHint: false, destructiveHint: true };

const projectIdProp = { projectId: { type: 'string', description: 'The project id, from list_projects.' } };

const TOOLS = [
  {
    name: 'list_workspaces',
    title: 'List workspaces and design systems',
    description:
      "Lists the user's Statecraft workspaces and the design systems installed in each. Use this before create_project. A workspace with no design system needs one: see list_libraries.",
    inputSchema: { type: 'object', properties: {} },
    annotations: READ_ONLY,
    ...READ,
  },
  {
    name: 'list_projects',
    title: 'List Statecraft projects',
    description:
      'Lists the Statecraft projects the user can open, most recently changed first. Use this to find a project id.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional text to match against project and workspace names.' },
      },
    },
    annotations: READ_ONLY,
    ...READ,
  },
  {
    name: 'list_libraries',
    title: 'List component libraries',
    description:
      'Lists the component libraries that can be installed into a workspace as its design system, for a user who has none. Install one with install_library.',
    inputSchema: { type: 'object', properties: {} },
    annotations: READ_ONLY,
    ...READ,
  },
  {
    name: 'install_library',
    title: 'Install a component library',
    description: 'Installs a component library from list_libraries into a workspace as a design system.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', description: 'The workspace id, from list_workspaces.' },
        key: { type: 'string', description: 'The library key, from list_libraries.' },
      },
      required: ['workspaceId', 'key'],
    },
    annotations: WRITES,
    ...WRITE,
  },
  {
    name: 'create_project',
    title: 'Create a project',
    description:
      'Creates an empty project in a workspace, built on one of its design systems. Then call read_design_system before writing any state.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', description: 'The workspace id, from list_workspaces.' },
        designSystemId: { type: 'string', description: 'A design system id in that workspace, from list_workspaces.' },
        name: { type: 'string', description: 'The project name, for example "Checkout".' },
        goal: { type: 'string', description: 'Optional. What the user is trying to do in this journey.' },
      },
      required: ['workspaceId', 'designSystemId', 'name'],
    },
    annotations: WRITES,
    ...WRITE,
  },
  {
    name: 'editor_link',
    title: 'Get the editor link for a project',
    description:
      'Returns the URL that opens a Statecraft project in the editor. Give it to the user when they want to see a project. Changes you commit appear there live.',
    inputSchema: { type: 'object', properties: projectIdProp, required: ['projectId'] },
    annotations: READ_ONLY,
    ...READ,
  },
  {
    name: 'read_design_system',
    title: "Read a project's design system",
    description:
      "Returns the rules for writing a state's code and the catalog of components the project's design system provides. Call this before the first commit_state on a project. Only components in this catalog can be used.",
    inputSchema: { type: 'object', properties: projectIdProp, required: ['projectId'] },
    annotations: READ_ONLY,
    ...READ,
  },
  {
    name: 'read_project',
    title: 'Read a project',
    description:
      "Returns a project's states (id, name, code) and transitions. Call this before changing a project. Pass stateId to read one state.",
    inputSchema: {
      type: 'object',
      properties: { ...projectIdProp, stateId: { type: 'string', description: 'Optional. Read only this state.' } },
      required: ['projectId'],
    },
    annotations: READ_ONLY,
    ...READ,
  },
  {
    name: 'commit_state',
    title: 'Create or update a state',
    description:
      "Writes a state's code. Omit stateId to create a new state; pass stateId to replace an existing state's code. The code is checked against the design system before it is saved, and errors come back with the line and a hint. Changes appear live in any open editor.",
    inputSchema: {
      type: 'object',
      properties: {
        ...projectIdProp,
        code: { type: 'string', description: "The state's code, following the rules from read_design_system." },
        name: { type: 'string', description: 'The state name, for example "Payment failed". Required when creating.' },
        stateId: { type: 'string', description: 'Optional. The state to update.' },
      },
      required: ['projectId', 'code'],
    },
    annotations: WRITES,
    ...WRITE,
  },
  {
    name: 'delete_state',
    title: 'Delete a state',
    description: 'Deletes a state and every transition into or out of it.',
    inputSchema: {
      type: 'object',
      properties: { ...projectIdProp, stateId: { type: 'string', description: 'The state to delete.' } },
      required: ['projectId', 'stateId'],
    },
    annotations: DELETES,
    ...WRITE,
  },
  {
    name: 'commit_transition',
    title: 'Create or update a transition',
    description:
      'Creates a transition between two states, or updates one when transitionId is given. Returns the transitionId: put it in data-transition="<transitionId>" on the element that triggers it, in the from state, with commit_state.',
    inputSchema: {
      type: 'object',
      properties: {
        ...projectIdProp,
        fromStateId: { type: 'string', description: 'The state the user leaves.' },
        toStateId: { type: 'string', description: 'The state the user arrives at.' },
        label: { type: 'string', description: 'Short text for the designer, for example "Pay".' },
        transitionId: { type: 'string', description: 'Optional. The transition to update.' },
      },
      required: ['projectId'],
    },
    annotations: WRITES,
    ...WRITE,
  },
  {
    name: 'delete_transition',
    title: 'Delete a transition',
    description: 'Deletes a transition. Remove its data-transition attribute from the from state too.',
    inputSchema: {
      type: 'object',
      properties: { ...projectIdProp, transitionId: { type: 'string', description: 'The transition to delete.' } },
      required: ['projectId', 'transitionId'],
    },
    annotations: DELETES,
    ...WRITE,
  },
  {
    name: 'get_render_errors',
    title: 'Get render errors',
    description:
      "Returns the parse and runtime errors reported for a project's states the last time they rendered in an editor. A state that has not been rendered since it changed reports nothing, so ask the user to open it in the editor (editor_link) if they have not.",
    inputSchema: { type: 'object', properties: projectIdProp, required: ['projectId'] },
    annotations: READ_ONLY,
    ...READ,
  },
  {
    name: 'journey_import_guide',
    title: 'User journey import guide',
    description:
      'Returns step-by-step instructions for importing an existing user journey from a checked-out codebase into a multi-state interactive Statecraft project.',
    inputSchema: { type: 'object', properties: {} },
    annotations: READ_ONLY,
    ...READ,
  },
  {
    name: 'read_handoff_context',
    title: 'Read handoff specification',
    description:
      'Returns the complete handoff specification for implementing a Statecraft project (states, JSX/Vue code, transitions, open review comments, canvas notes, design-system exports, and pending component edits) or for implementing a design system’s collective pending component edits. Pass projectId for a project handoff, or designSystemId without projectId for a component-edits handoff.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Project id for a project handoff (from list_projects).' },
        designSystemId: {
          type: 'string',
          description: 'Design system id when handing off collective pending component edits without a projectId.',
        },
        selectedStateIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subset of state ids to scope a project handoff to specific screens.',
        },
        brief: { type: 'string', description: 'Optional extra implementation brief or user focus.' },
      },
    },
    annotations: READ_ONLY,
    ...READ,
  },
  {
    name: 'list_pending_component_edits',
    title: 'List pending component edits',
    description:
      'Lists every uncommitted visual component edit on a design system, including each component’s repository source path, baseline source snapshot (when recorded), edited specimen states, and open review comments.',
    inputSchema: {
      type: 'object',
      properties: {
        designSystemId: {
          type: 'string',
          description: 'The design system id, from list_workspaces.',
        },
      },
      required: ['designSystemId'],
    },
    annotations: READ_ONLY,
    ...READ,
  },
  {
    name: 'clear_pending_component_edits',
    title: 'Clear pending component edits',
    description:
      'Clears all pending visual component edits on a design system after porting them into the repository source files and publishing the updated bundle.',
    inputSchema: {
      type: 'object',
      properties: {
        designSystemId: {
          type: 'string',
          description: 'The design system id, from list_workspaces.',
        },
      },
      required: ['designSystemId'],
    },
    annotations: DELETES,
    ...WRITE,
  },
] as const;

function text(t: string) {
  return [{ type: 'text', text: t }];
}

function toolError(message: string) {
  return { content: text(message), isError: true };
}

// A single-use, 2-minute sign-in ticket for the editor the widget frames. The
// verifier travels with it; redeeming needs both.
async function callTool(
  ctx: ActionCtx,
  access: Access,
  name: string,
  args: Record<string, unknown>,
) {

  if (name === 'list_projects') {
    const query = typeof args.query === 'string' ? args.query : undefined;
    const projects = await ctx.runQuery(internal.mcp._listProjectsForUser, { userId: access.userId, query });
    const lines = projects.map(
      (p) => `- ${p.name} (workspace: ${p.workspaceName}, ${p.states} states, ${p.framework}) — id ${p.projectId}`,
    );
    return {
      content: text(projects.length ? lines.join('\n') : 'No projects found.'),
      structuredContent: { projects },
    };
  }

  if (name === 'editor_link') {
    const projectId = typeof args.projectId === 'string' ? args.projectId : '';
    const project = await ctx.runQuery(internal.mcp._projectForUser, { userId: access.userId, projectId });
    if (!project) return toolError('No project with that id, or the user cannot open it. Call list_projects to find one.');
    const editorUrl = `${appUrl()}/w/${project.workspaceId}/p/${project.projectId}`;
    return { content: text(`${project.name}: ${editorUrl}`), structuredContent: { editorUrl } };
  }

  if (name === 'list_workspaces') {
    const workspaces = await ctx.runQuery(internal.mcp._listWorkspacesForUser, { userId: access.userId });
    const lines = workspaces.map((w) => {
      const ds = w.designSystems.length
        ? w.designSystems.map((d) => `${d.name} (${d.framework}, id ${d.designSystemId})`).join('; ')
        : 'none installed';
      return `- ${w.name} (id ${w.workspaceId}, role ${w.role}). Design systems: ${ds}`;
    });
    return { content: text(lines.length ? lines.join('\n') : 'The user has no workspaces.'), structuredContent: { workspaces } };
  }

  if (name === 'list_libraries') {
    const libraries = await ctx.runQuery(internal.designSystemGallery._listGalleryForMcp, {});
    const lines = libraries.map((l) => `- ${l.name} (key ${l.key}, ${l.framework})${l.description ? `: ${l.description}` : ''}`);
    return { content: text(lines.join('\n')), structuredContent: { libraries } };
  }

  if (name === 'read_design_system') {
    const projectId = str(args.projectId);
    const r = await ctx.runAction(internal.mcpWrite.readDesignSystem, { userId: access.userId, projectId });
    if (!r.ok) return toolError(r.error);
    return {
      content: text(`${stateAuthoringRules(r.framework)}\n\n${r.reference}`),
      structuredContent: { designSystem: r.name, framework: r.framework, scope: r.scope },
    };
  }

  if (name === 'read_project') {
    const r = await ctx.runAction(internal.mcpWrite.readProject, {
      userId: access.userId,
      projectId: str(args.projectId),
      stateId: typeof args.stateId === 'string' ? args.stateId : undefined,
    });
    if (!r.ok) return toolError(r.error);
    const body = [
      `Project ${r.name} (${r.framework}, design system: ${r.designSystem ?? 'none'})`,
      ...r.states.map((st) => `\n## State ${st.name} (id ${st.id})\n${st.code}`),
      r.transitions.length
        ? `\n## Transitions\n${r.transitions.map((t) => `- ${t.id}: ${t.fromStateId} -> ${t.toStateId} (${t.label})`).join('\n')}`
        : '\nNo transitions.',
    ].join('\n');
    return { content: text(body), structuredContent: r };
  }

  if (name === 'get_render_errors') {
    const project = await ctx.runQuery(internal.mcp._projectForUser, { userId: access.userId, projectId: str(args.projectId) });
    if (!project) return toolError('No project with that id. Call list_projects to find one.');
    const rows = await ctx.runQuery(internal.mcpWrite.readRenderStatus, { projectId: project.projectId });
    const failing = rows.filter((r) => r.parseError || r.runtimeError);
    if (!failing.length) return { content: text('No render errors reported.'), structuredContent: { errors: [] } };
    return {
      content: text(failing.map((r) => `- ${r.stateId}: ${r.parseError ?? r.runtimeError}`).join('\n')),
      structuredContent: { errors: failing },
    };
  }

  if (name === 'journey_import_guide') {
    return { content: text(JOURNEY_IMPORT_GUIDE) };
  }

  if (name === 'read_handoff_context') {
    const selectedStateIds = Array.isArray(args.selectedStateIds)
      ? args.selectedStateIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : undefined;
    const r = await ctx.runAction(internal.mcpWrite.readHandoffContext, {
      userId: access.userId,
      projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
      designSystemId: typeof args.designSystemId === 'string' ? args.designSystemId : undefined,
      selectedStateIds,
      brief: typeof args.brief === 'string' ? args.brief : undefined,
    });
    if (!r.ok) return toolError(r.error);
    return { content: text(r.markdown), structuredContent: r.structured };
  }

  if (name === 'list_pending_component_edits') {
    const r = await ctx.runAction(internal.mcpWrite.listPendingComponentEdits, {
      userId: access.userId,
      designSystemId: str(args.designSystemId),
    });
    if (!r.ok) return toolError(r.error);
    if (r.edits.length === 0) {
      return {
        content: text(`No pending component edits exist on ${r.designSystemName} (${r.designSystemSlug}).`),
        structuredContent: r,
      };
    }
    const codeFence = r.framework === 'vue' ? 'vue' : 'tsx';
    const blocks = [
      `${r.edits.length} pending component edit(s) on ${r.designSystemName} (${r.designSystemSlug}, ${r.framework}):`,
    ];
    for (const edit of r.edits) {
      blocks.push(`\n## ${edit.componentName} (\`${edit.componentSourcePath}\`)`);
      if (edit.baseSource) {
        blocks.push(`### Baseline Source Snapshot\n\`\`\`\n${edit.baseSource}\n\`\`\``);
      }
      for (const sp of edit.specimens) {
        blocks.push(`### Edited Specimen: ${sp.name} (${sp.id})\n\`\`\`${codeFence}\n${sp.code}\n\`\`\``);
      }
      if (edit.openComments.length > 0) {
        blocks.push(
          `### Open Review Comments\n${edit.openComments.map((c) => `- ${c.author}: ${c.text}`).join('\n')}`,
        );
      }
    }
    return { content: text(blocks.join('\n')), structuredContent: r };
  }

  // Everything below changes something.

  if (name === 'clear_pending_component_edits') {
    const r = await ctx.runMutation(internal.mcp._clearPendingComponentEdits, {
      userId: access.userId,
      designSystemId: str(args.designSystemId),
    });
    if (!r.ok) return toolError(r.error);
    const summary = r.cleared.length
      ? `Cleared ${r.cleared.length} pending component edit(s): ${r.cleared.join(', ')}.`
      : 'No pending component edits remained to clear.';
    return { content: text(summary), structuredContent: r };
  }

  if (name === 'install_library') {
    const workspaceId = str(args.workspaceId);
    const libraries = await ctx.runQuery(internal.designSystemGallery._listGalleryForMcp, {});
    const lib = libraries.find((l) => l.key === str(args.key));
    if (!lib) return toolError('No library with that key. Call list_libraries.');
    const workspaces = await ctx.runQuery(internal.mcp._listWorkspacesForUser, { userId: access.userId });
    const ws = workspaces.find((w) => w.workspaceId === workspaceId);
    if (!ws) return toolError('No workspace with that id. Call list_workspaces.');
    try {
      const r = await ctx.runMutation(internal.designSystemGallery._installForUser, {
        userId: access.userId,
        workspaceId: ws.workspaceId,
        key: lib.key,
      });
      return {
        content: text(`Installed ${lib.name} in ${ws.name}. Its designSystemId is ${r._id}.`),
        structuredContent: { designSystemId: r._id },
      };
    } catch {
      return toolError('The library was not installed. The user must be an editor of the workspace.');
    }
  }

  if (name === 'create_project') {
    const r = await ctx.runMutation(internal.mcp._createProject, {
      userId: access.userId,
      workspaceId: str(args.workspaceId),
      designSystemId: str(args.designSystemId),
      name: str(args.name),
      goal: typeof args.goal === 'string' ? args.goal : undefined,
    });
    if (!r.ok) return toolError(r.error);
    return {
      content: text(`Created the project. Its projectId is ${r.projectId}. Call read_design_system next.`),
      structuredContent: { projectId: r.projectId },
    };
  }

  const editOps: Record<string, () => EditOp | null> = {
    commit_state: () =>
      typeof args.code === 'string'
        ? {
            kind: 'commitState',
            code: args.code,
            name: typeof args.name === 'string' ? args.name : undefined,
            stateId: typeof args.stateId === 'string' ? args.stateId : undefined,
          }
        : null,
    delete_state: () => (typeof args.stateId === 'string' ? { kind: 'deleteState', stateId: args.stateId } : null),
    commit_transition: () => ({
      kind: 'commitTransition',
      transitionId: typeof args.transitionId === 'string' ? args.transitionId : undefined,
      fromStateId: typeof args.fromStateId === 'string' ? args.fromStateId : undefined,
      toStateId: typeof args.toStateId === 'string' ? args.toStateId : undefined,
      label: typeof args.label === 'string' ? args.label : undefined,
    }),
    delete_transition: () =>
      typeof args.transitionId === 'string' ? { kind: 'deleteTransition', transitionId: args.transitionId } : null,
  };
  if (name in editOps) {
    const op = editOps[name]();
    if (!op) return toolError('A required argument is missing. Check the tool schema.');
    const r = await ctx.runAction(internal.mcpWrite.applyEdit, { userId: access.userId, projectId: str(args.projectId), op });
    if (!r.ok) return toolError(r.error);
    const extra = r.warnings?.length ? `\nWarnings:\n${r.warnings.join('\n')}` : '';
    const ids = [r.stateId ? `stateId ${r.stateId}` : '', r.transitionId ? `transitionId ${r.transitionId}` : '']
      .filter(Boolean)
      .join(', ');
    return {
      content: text(
        `${r.message}${ids ? ` (${ids})` : ''}${extra}\nIf the editor is already open in this conversation, this change is showing there now; do not open it again.`,
      ),
      structuredContent: { stateId: r.stateId ?? null, transitionId: r.transitionId ?? null },
    };
  }

  return toolError(`Unknown tool ${name}.`);
}

type EditOp =
  | { kind: 'commitState'; code: string; name?: string; stateId?: string }
  | { kind: 'deleteState'; stateId: string }
  | { kind: 'commitTransition'; transitionId?: string; fromStateId?: string; toStateId?: string; label?: string }
  | { kind: 'deleteTransition'; transitionId: string };

function str(x: unknown): string {
  return typeof x === 'string' ? x : '';
}

// ------------------------------------------------------------ protocol

type Rpc = { jsonrpc: '2.0'; id?: number | string | null; method?: string; params?: Record<string, unknown> };

function ok(id: Rpc['id'], result: unknown) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id: Rpc['id'], code: number, message: string) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

async function handle(ctx: ActionCtx, access: Access, msg: Rpc) {
  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg.id, -32600, 'Invalid request');
  const isNotification = msg.id === undefined;
  switch (msg.method) {
    case 'initialize': {
      const asked = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '';
      return ok(msg.id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'statecraft', title: 'Statecraft', version: '1.0.1' },
        instructions: [
          "Statecraft holds design projects: multi-screen journeys (states joined by transitions) built from the user's real design system.",
          'To change a project: list_projects, then read_design_system (the rules and the component catalog), then read_project, then commit_state and commit_transition. Use only components from the catalog.',
          'When commit_state returns errors, fix them and call it again. The editor shows every change live; give the user the editor_link if they want to watch. Call get_render_errors after changes.',
          'For a new project: list_workspaces, then create_project with a workspace and one of its design systems. To import an existing flow from a repository into Statecraft, call journey_import_guide first. For handoff (implementation plans or production code), call read_handoff_context. To port visual component edits back into repository files, call list_pending_component_edits, update the component files, run check_local_design_system, and publish_local_design_system with clearPendingEdits: true. When a workspace has no design system yet and a component repository is checked out locally, prefer importing those components with design_system_guide, check_local_design_system, and publish_local_design_system; use list_libraries and install_library only when no local repository is available.',
        ].join(' '),
      });
    }
    case 'ping':
      return ok(msg.id, {});
    case 'tools/list':
      return ok(msg.id, { tools: TOOLS });
    case 'tools/call': {
      const name = typeof msg.params?.name === 'string' ? msg.params.name : '';
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      return ok(msg.id, await callTool(ctx, access, name, args));
    }
    default:
      return isNotification ? null : rpcError(msg.id, -32601, `Unknown method ${msg.method}`);
  }
}

// One JSON-RPC message in, its reply (or null for a notification) out.
export const rpc = action({
  args: { message: v.any() },
  // Typed loosely on purpose: the reply's shape is JSON-RPC, and inferring it
  // through every tool's result makes the generated API type unworkably deep.
  handler: async (ctx, { message }): Promise<unknown> => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    return await handle(ctx, { userId }, message as Rpc);
  },
});
