import * as Y from 'yjs'
import { Project } from '../types'
import { api } from '../../convex/_generated/api'
import type { Id } from '../../convex/_generated/dataModel'
import { requireConvex } from '../lib/convex'
import { yDocToProject } from '../collab/yjsSchema'
import { chunk, YJS_BYTES_CHUNK_SIZE } from '../collab/chunk'

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
}

function serializeBody(project: Project): string {
  return JSON.stringify({
    states: project.states,
    transitions: project.transitions,
    snapshots: project.snapshots ?? [],
    comments: project.comments ?? [],
    stickyNotes: project.stickyNotes ?? [],
  })
}

export async function createProjectFile(
  project: Project,
  workspaceId: Id<'workspaces'>,
): Promise<{ id: string; slug: string }> {
  const client = requireConvex()
  const result = await client.mutation(api.projects.create, {
    workspaceId,
    name: project.name,
    goal: project.goal,
    description: project.description,
    designSystemId: project.designSystemId,
    body: serializeBody(project),
    framework: project.framework ?? 'react',
  })
  return { id: result._id, slug: result.slug }
}

export async function duplicateProjectFile(
  sourceProjectId: string,
  workspaceId: Id<'workspaces'>,
  newName: string,
  newGoal: string,
): Promise<{ id: string; slug: string }> {
  const client = requireConvex()
  const source = await client.query(api.projects.get, {
    projectId: sourceProjectId as Id<'projects'>,
  })
  if (!source) throw new Error('Source project not found')

  // Self-heal a legacy source whose yjs log is still empty (created before its
  // log was seeded, and not yet backfilled by `migrateSeedYjsLog`) so the
  // duplicate captures its content instead of coming out empty. Idempotent and
  // server-side; the client never reads the body. Duplication runs inside the
  // active workspace where the actor is already an editor, so the mutation's
  // editor+writable gate is satisfied; a permission/billing edge just degrades
  // to today's (empty-duplicate) behavior rather than blocking the duplicate.
  try {
    await client.mutation(api.projects.seedYjsFromBodyIfEmpty, {
      projectId: sourceProjectId as Id<'projects'>,
    })
  } catch (err) {
    console.error('[duplicate] source log self-heal skipped', err)
  }

  // Read the source projection from the yjs log, the single source of truth
  // since issue #196. (The old `source.body` checkpoint lagged up to 60s behind
  // live edits and never included canvas drafts, so a duplicate could silently
  // miss recent work.) Replay the persisted update log into a throwaway Y.Doc
  // and project it; the log is the same one the editor and play viewer read.
  const metas = await client.query(api.yjsUpdates.listIdsForProject, {
    projectId: sourceProjectId as Id<'projects'>,
  })
  const doc = new Y.Doc()
  if (metas.length > 0) {
    const byId = new Map<string, ArrayBuffer>()
    for (const slice of chunk(metas.map((m) => m._id), YJS_BYTES_CHUNK_SIZE)) {
      const rows = await client.query(api.yjsUpdates.getBytes, { ids: slice })
      for (const r of rows) byId.set(r._id, r.bytes)
    }
    for (const meta of metas) {
      const bytes = byId.get(meta._id)
      if (!bytes) continue
      try {
        Y.applyUpdate(doc, new Uint8Array(bytes))
      } catch (err) {
        console.error('[duplicate] failed to apply yjs update', meta._id, err)
      }
    }
  }
  const projection = yDocToProject(doc)
  doc.destroy()

  // Keep states/transitions/stickyNotes; drop snapshots/comments (the duplicate
  // starts its own version + feedback history). `projects.create` seeds the new
  // project's log from this body.
  const body = JSON.stringify({
    states: projection.states ?? [],
    transitions: projection.transitions ?? [],
    snapshots: [],
    comments: [],
    stickyNotes: projection.stickyNotes ?? [],
  })
  const result = await client.mutation(api.projects.create, {
    workspaceId,
    name: newName,
    goal: newGoal,
    description: source.description ?? '',
    designSystemId: source.designSystemId,
    body,
    framework: source.framework ?? 'react',
  })
  return { id: result._id, slug: result.slug }
}

// The debounced editor checkpoint (see ProjectContext). Since issue #196 the
// yjs log is the single source of truth for a project's content, so this no
// longer ships the full body. It syncs the row metadata plus the denormalized
// Home-list counts (derived from the live projection). Name/designSystem have
// their own dedicated persist paths; goal/description/version only reach the row
// through here.
export async function saveProject(project: Project): Promise<void> {
  if (!project.id) return
  const client = requireConvex()
  await client.mutation(api.projects.update, {
    projectId: project.id as Id<'projects'>,
    name: project.name,
    goal: project.goal,
    description: project.description,
    designSystemId: project.designSystemId,
    version: project.version,
    statesCount: project.states.length,
    transitionsCount: project.transitions.length,
  })
}

/**
 * Persist a same-framework design-system swap to the Convex row's
 * `designSystemId` column. The live editor reads the DS from the Y.Doc meta
 * (updated separately via `updateProject`); this keeps the row column (read by
 * the projects list, CLI, and play viewer) in sync.
 */
export async function persistProjectDesignSystem(
  projectId: string,
  designSystemId: string,
): Promise<void> {
  if (!projectId) return
  const client = requireConvex()
  await client.mutation(api.projects.update, {
    projectId: projectId as Id<'projects'>,
    designSystemId,
  })
}

/**
 * Persist a project rename to the Convex row's `name` (and, on the first rename
 * away from the onboarding default, `slug`) column. The live editor writes the
 * name into the Y.Doc meta separately via `updateProject`. The durable row
 * (read by the projects list, CLI, play viewer, and the sync daemon) is
 * otherwise only refreshed by the shape-gated 60s checkpoint, which a name-only
 * change never trips. Calling this on commit propagates renames in ~1s without
 * pushing the full body. No `body` is sent, so it stays off the hot sync path.
 */
export async function persistProjectName(
  projectId: string,
  name: string,
): Promise<void> {
  if (!projectId) return
  const client = requireConvex()
  await client.mutation(api.projects.update, {
    projectId: projectId as Id<'projects'>,
    name,
  })
}

// Starter body for a freshly re-based Vue project. Mirrors the Vue starter
// `createProjectAction` seeds so a re-base lands the same "Hello, Vue!" frame a
// from-create Vue project would have.
const VUE_STARTER_CODE = '<template>\n  <div>Hello, Vue!</div>\n</template>\n'

/**
 * Re-base a project onto a different-framework design system. Only safe on a
 * brand-new empty project (the onboarding flow's sole caller). Patches the row's
 * designSystemId + framework + a fresh starter body and clears the doc log
 * server-side; the caller must reload so the framework is re-read.
 */
export async function rebaseProjectFramework(
  projectId: string,
  designSystemId: string,
  framework: 'react' | 'vue',
): Promise<void> {
  if (!projectId) return
  const client = requireConvex()
  const code = framework === 'vue' ? VUE_STARTER_CODE : ''
  const body = JSON.stringify({
    states: [{ id: `state-${Date.now()}`, name: 'Initial State', nodes: [], code }],
    transitions: [],
    snapshots: [],
    comments: [],
    stickyNotes: [],
  })
  await client.mutation(api.projects.rebaseFramework, {
    projectId: projectId as Id<'projects'>,
    designSystemId,
    framework,
    body,
  })
}

export async function deleteProjectFile(projectId: string): Promise<void> {
  if (!projectId) return
  const client = requireConvex()
  await client.mutation(api.projects.remove, {
    projectId: projectId as Id<'projects'>,
  })
}

interface ConvexProjectMetaRow {
  _id: string
  slug: string
  name: string
  goal: string
  description: string
  designSystemId: string
  version: number
  statesCount: number
  transitionsCount: number
  framework?: 'react' | 'vue'
  shareSlug?: string
  source?: 'manual' | 'journey-import' | 'pr-review' | 'figma-import' | 'trace' | 'component-import'
  prContext?: { repo: string; prNumber: number }
  componentContext?: {
    designSystemId: string
    componentName: string
    componentSourcePath: string
  }
}

/**
 * Build a Project shell from a metadata-only list row. States and
 * transitions are represented as empty placeholders sized to match the
 * server-reported counts, which is enough for list/badge displays. The full
 * body is only fetched when a project is actually opened.
 */
// Sentinel prefixes for placeholder states/transitions produced from the
// metadata row alone, before the yjs doc hydrates. Consumers that need to
// distinguish "project listing" from "project content available" can check
// for these prefixes.
export const META_STATE_ID_PREFIX = '__meta-state-'
export const META_TRANSITION_ID_PREFIX = '__meta-transition-'

export function isProjectHydrated(project: Pick<Project, 'states'>): boolean {
  return !project.states.some((s) => s.id.startsWith(META_STATE_ID_PREFIX))
}

export function projectMetaFromRow(row: ConvexProjectMetaRow): Project {
  const states = Array.from({ length: row.statesCount }, (_, i) => ({
    id: `${META_STATE_ID_PREFIX}${i}`,
    name: '',
    nodes: [],
    code: '',
  }))
  const transitions = Array.from({ length: row.transitionsCount }, (_, i) => ({
    id: `${META_TRANSITION_ID_PREFIX}${i}`,
    fromStateId: '',
    toStateId: '',
    label: '',
  }))
  return {
    id: row._id,
    slug: row.slug,
    name: row.name,
    goal: row.goal,
    description: row.description,
    designSystemId: row.designSystemId,
    shareSlug: row.shareSlug,
    version: row.version,
    states,
    transitions,
    snapshots: [],
    comments: [],
    stickyNotes: [],
    framework: row.framework ?? 'react',
    source: row.source,
    prContext: row.prContext,
    componentContext: row.componentContext,
  }
}
