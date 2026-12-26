import { v } from '../server/runtime/values';
import { query } from './_generated/server';
import { hasMembership } from './workspaces';
import { resolveImageUrl } from './users';
import { isDsImportAwaitingReview } from './lib/dsImportPublish';
import { listWorkspaceRuns, type RunDoc, type RunOf } from './lib/runs';
import { runWasCancelled } from './lib/runCancel';
import type { Doc, Id } from './_generated/dataModel';
import type { QueryCtx } from './_generated/server';

// Workspace Activity feed: queries the newest N rows per run kind and merges
// them into a single time-ordered list.

export type ActivityKind =
  | 'journey-import'
  | 'ds-import'
  | 'figma-import'
  | 'trace'
  | 'proposal'
  | 'export'
  | 'component-import'
  | 'preview-build';

// Normalized status bucket for row dot color and CTA styling:
// running (in progress), awaiting (blocked on user), done, failed, cancelled.
export type ActivityBucket =
  | 'running'
  | 'awaiting'
  | 'done'
  | 'failed'
  | 'cancelled';

export interface ActivityItem {
  id: string;
  kind: ActivityKind;
  // 'in' (import), 'out' (export/proposal), or 'internal' (shown only under "All").
  direction: 'in' | 'out' | 'internal';
  title: string;
  // The source/target line, arrow included: "← acme/web · 8 states".
  subtitle: string;
  // The kind + provider eyebrow, arrow included: "↘ Journey import · GitHub".
  eyebrow: string;
  bucket: ActivityBucket;
  statusLabel: string;
  // Next-action preview label; empty string when there is no next action (e.g. cancelled).
  cta: string;
  createdAt: number;
  authorName: string | null;
  authorEmail: string | null;
  // Resolved avatar URL (OAuth picture or uploaded blob), null when unavailable.
  authorImageUrl: string | null;
}

const RUNNING_LABEL: Record<string, string> = {
  queued: 'Queued',
  surveying: 'Surveying repo',
  analyzing: 'Analyzing',
  capturing: 'Capturing page',
  cloning_repo: 'Cloning repo',
  reading_project: 'Reading project',
  generating: 'Generating',
  building: 'Building',
  verifying: 'Verifying…',
  opening_pr: 'Opening PR…',
  publishing: 'Publishing…',
  publishing_issue: 'Publishing…',
};

// Report cancel_requested as Cancelled once the worker has likely died without acknowledging.
const CANCEL_STALE_MS = 10 * 60_000;

function cancelRequestedFields(updatedAt: number): {
  statusLabel: string;
  cta: string;
} {
  return Date.now() - updatedAt > CANCEL_STALE_MS
    ? { statusLabel: 'Cancelled', cta: '' }
    : { statusLabel: 'Cancelling', cta: 'View run →' };
}

// Short source label for a trace (host only, to avoid unbounded URLs).
function captureLabel(capture: RunOf<'trace'>['capture']): string {
  if (capture.kind === 'html') return 'Pasted HTML';
  const raw = capture.sourceUrl ?? capture.url;
  if (!raw) return 'a page';
  try {
    return new URL(raw).host || raw;
  } catch {
    return raw;
  }
}

// Display provider label for the eyebrow, using the host name for generic git sources.
function providerLabel(source: {
  kind: 'github' | 'git' | 'folder' | 'local';
  host?: string;
}): string {
  switch (source.kind) {
    case 'folder':
      return 'Folder';
    case 'local':
      return 'Local';
    case 'git':
      return source.host === 'gitlab.com' ? 'GitLab' : (source.host ?? 'Git host');
    default:
      return 'GitHub';
  }
}

function repoLabel(repo?: string | null, path?: string | null, repoPath?: string | null): string {
  if (repo) return repo;
  // Generic `git` sources carry `repoPath` instead of `repo`.
  if (repoPath) return repoPath;
  if (path) {
    const parts = path.replace(/\/+$/, '').split('/');
    return parts[parts.length - 1] || path;
  }
  return 'repo';
}

// Per-kind normalizers; id, createdAt, and author fields are attached by the caller.

function normalizeJourney(
  run: RunOf<'journeyImport'>,
  project: Doc<'projects'> | null,
): Omit<ActivityItem, 'id' | 'createdAt' | 'authorName' | 'authorEmail' | 'authorImageUrl'> {
  const isSurvey = run.journeys.length > 0 && !run.targetedJourney;
  const repo = repoLabel(run.repoSource.repo, null, run.repoSource.repoPath);
  const provider = isSurvey ? 'Survey' : providerLabel(run.repoSource);
  const title = run.targetedJourney?.name ?? project?.name ?? repo;
  const detail = isSurvey
    ? ` · ${run.journeys.length} ${run.journeys.length === 1 ? 'journey' : 'journeys'}`
    : project?.statesCount
      ? ` · ${project.statesCount} states`
      : '';

  let bucket: ActivityBucket;
  let statusLabel: string;
  let cta: string;
  switch (run.status) {
    case 'awaiting_pick':
      bucket = 'awaiting';
      statusLabel = 'Awaiting picks';
      cta = 'Choose journeys →';
      break;
    case 'idle':
      bucket = 'done';
      statusLabel = 'Ready';
      cta = run.projectId ? 'Open project →' : 'View run →';
      break;
    case 'done':
      bucket = 'done';
      statusLabel = 'Done';
      cta = run.projectId ? 'Open project →' : 'View run →';
      break;
    case 'failed':
      // `cancel` fails a run no worker was holding, with phase `cancelled`.
      if (run.currentPhase === 'cancelled') {
        bucket = 'cancelled';
        statusLabel = 'Cancelled';
        cta = '';
      } else {
        bucket = 'failed';
        statusLabel = 'Failed';
        cta = 'Retry ↻';
      }
      break;
    case 'cancel_requested':
      bucket = 'cancelled';
      ({ statusLabel, cta } = cancelRequestedFields(run.updatedAt));
      break;
    default:
      bucket = 'running';
      statusLabel = RUNNING_LABEL[run.status] ?? 'Working…';
      cta = 'Watch run →';
  }

  return {
    kind: 'journey-import',
    direction: 'in',
    title,
    subtitle: `← ${repo}${detail}`,
    eyebrow: `↘ Journey import · ${provider}`,
    bucket,
    statusLabel,
    cta,
  };
}

function normalizeDsImport(
  run: RunOf<'dsImport'>,
): Omit<ActivityItem, 'id' | 'createdAt' | 'authorName' | 'authorEmail' | 'authorImageUrl'> {
  const isFolder = run.repoSource.kind === 'folder';
  const repo = isFolder
    ? (run.repoSource.label ?? 'a local folder')
    : repoLabel(run.repoSource.repo, null, run.repoSource.repoPath);
  const title = run.proposedConfig?.name ?? run.proposedConfig?.slug ?? repo;
  const included = (run.proposedComponents ?? []).filter(
    (c) => c.included,
  ).length;
  const detail = included
    ? ` · ${included} ${included === 1 ? 'component' : 'components'}`
    : '';

  let bucket: ActivityBucket;
  let statusLabel: string;
  let cta: string;
  switch (run.status) {
    // `idle` covers cancelled, render-check-failed, and awaiting-review states;
    // see `backend/lib/dsImportPublish.ts`.
    case 'idle':
      if (run.currentPhase === 'cancelled') {
        bucket = 'cancelled';
        statusLabel = 'Cancelled';
        cta = '';
      } else if (run.currentPhase === 'render_check_failed') {
        bucket = 'failed';
        statusLabel = "Doesn't render";
        cta = 'See what happened →';
      } else if (isDsImportAwaitingReview(run)) {
        bucket = 'awaiting';
        statusLabel = 'Waiting on you';
        cta = 'Review & publish';
      } else {
        // Legacy idle rows with nothing staged; treat as failed so publish isn't offered.
        bucket = 'failed';
        statusLabel = 'Failed';
        cta = 'See what happened →';
      }
      break;
    case 'done':
      bucket = 'done';
      statusLabel = 'Published';
      cta = 'Open design system →';
      break;
    case 'failed':
      // `cancel` fails a run no worker was holding, with phase `cancelled`.
      if (run.currentPhase === 'cancelled') {
        bucket = 'cancelled';
        statusLabel = 'Cancelled';
        cta = '';
      } else {
        bucket = 'failed';
        statusLabel = 'Failed';
        cta = 'Retry ↻';
      }
      break;
    case 'cancel_requested':
      bucket = 'cancelled';
      ({ statusLabel, cta } = cancelRequestedFields(run.updatedAt));
      break;
    default:
      bucket = 'running';
      statusLabel = RUNNING_LABEL[run.status] ?? 'Working…';
      cta = 'Watch run →';
  }

  return {
    kind: 'ds-import',
    direction: 'in',
    title,
    subtitle: `← ${repo}${detail}`,
    eyebrow: `↘ Design-system import · ${providerLabel(run.repoSource)}`,
    bucket,
    statusLabel,
    cta,
  };
}

// Eyebrow shows scope rather than a redundant Figma provider; file name and
// frame count live on the run row, so no project lookup is needed.
function normalizeFigmaImport(
  run: RunOf<'figmaImport'>,
): Omit<ActivityItem, 'id' | 'createdAt' | 'authorName' | 'authorEmail' | 'authorImageUrl'> {
  const picked = run.frames.filter((f) => f.picked).length;
  const detail = picked
    ? ` · ${picked} ${picked === 1 ? 'frame' : 'frames'}`
    : run.frames.length
      ? ` · ${run.frames.length} found`
      : '';

  let bucket: ActivityBucket;
  let statusLabel: string;
  let cta: string;
  switch (run.status) {
    case 'awaiting_pick':
      bucket = 'awaiting';
      statusLabel = 'Awaiting picks';
      cta = 'Pick frames';
      break;
    case 'idle':
    case 'done':
      bucket = 'done';
      statusLabel = run.status === 'idle' ? 'Ready' : 'Done';
      cta = run.projectId ? 'Open project →' : 'View run →';
      break;
    case 'failed':
      // `cancel` fails a run no worker was holding, with phase `cancelled`.
      if (run.currentPhase === 'cancelled') {
        bucket = 'cancelled';
        statusLabel = 'Cancelled';
        cta = '';
      } else {
        bucket = 'failed';
        statusLabel = 'Failed';
        cta = 'See what happened →';
      }
      break;
    case 'cancel_requested':
      bucket = 'cancelled';
      ({ statusLabel, cta } = cancelRequestedFields(run.updatedAt));
      break;
    // Override RUNNING_LABEL, which maps 'surveying' to "Surveying repo".
    case 'surveying':
      bucket = 'running';
      statusLabel = 'Reading the file';
      cta = 'Watch run →';
      break;
    case 'building':
      bucket = 'running';
      statusLabel = 'Building frames';
      cta = 'Watch run →';
      break;
    default:
      bucket = 'running';
      statusLabel = 'Queued';
      cta = 'Watch run →';
  }

  return {
    kind: 'figma-import',
    direction: 'in',
    title: run.figmaFileName ?? 'Figma import',
    subtitle: `← Figma${detail}`,
    eyebrow: `↘ Figma import · ${run.figmaNodeId ? 'Selection' : 'Whole file'}`,
    bucket,
    statusLabel,
    cta,
  };
}

function normalizeTrace(
  run: RunOf<'trace'>,
  project: Doc<'projects'> | null,
): Omit<ActivityItem, 'id' | 'createdAt' | 'authorName' | 'authorEmail' | 'authorImageUrl'> {
  const source = captureLabel(run.capture);
  // url/html kinds only appear on legacy rows.
  const provider =
    run.capture.kind === 'client'
      ? 'Extension'
      : run.capture.kind === 'url'
        ? 'URL'
        : 'Pasted HTML';
  const title = run.captureTitle || project?.name || source;

  let bucket: ActivityBucket;
  let statusLabel: string;
  let cta: string;
  switch (run.status) {
    // Idle means the frame is ready for optional refinement.
    case 'idle':
      bucket = 'done';
      statusLabel = 'Ready';
      cta = run.projectId ? 'Open project →' : 'View run →';
      break;
    case 'done':
      bucket = 'done';
      statusLabel = 'Done';
      cta = run.projectId ? 'Open project →' : 'View run →';
      break;
    case 'failed':
      // `cancel` fails a run no worker was holding, with phase `cancelled`.
      if (run.currentPhase === 'cancelled') {
        bucket = 'cancelled';
        statusLabel = 'Cancelled';
        cta = '';
      } else {
        bucket = 'failed';
        statusLabel = 'Failed';
        cta = 'Retry ↻';
      }
      break;
    case 'cancel_requested':
      bucket = 'cancelled';
      ({ statusLabel, cta } = cancelRequestedFields(run.updatedAt));
      break;
    default:
      bucket = 'running';
      statusLabel = RUNNING_LABEL[run.status] ?? 'Working…';
      cta = 'Watch run →';
  }

  return {
    kind: 'trace',
    direction: 'in',
    title,
    subtitle: `← ${source}`,
    eyebrow: `↘ Trace · ${provider}`,
    bucket,
    statusLabel,
    cta,
  };
}

function normalizeComponentImport(
  run: RunOf<'componentImport'>,
): Omit<ActivityItem, 'id' | 'createdAt' | 'authorName' | 'authorEmail' | 'authorImageUrl'> {
  // Folder-served systems store only a display label, never the local path.
  const source =
    run.repoSource.kind === 'folder'
      ? (run.repoSource.label ?? 'a local folder')
      : (run.repoSource.repo ?? 'a repository');
  const provider = providerLabel(run.repoSource);

  let bucket: ActivityBucket;
  let statusLabel: string;
  let cta: string;
  switch (run.status) {
    case 'idle':
    case 'done':
      bucket = 'done';
      statusLabel = run.status === 'idle' ? 'Ready' : 'Done';
      cta = run.projectId ? 'Open component →' : 'View run →';
      break;
    case 'failed':
      // `cancel` fails a run no worker was holding, with phase `cancelled`.
      if (run.currentPhase === 'cancelled') {
        bucket = 'cancelled';
        statusLabel = 'Cancelled';
        cta = '';
      } else {
        bucket = 'failed';
        statusLabel = 'Failed';
        cta = 'View run →';
      }
      break;
    case 'cancel_requested':
      bucket = 'cancelled';
      ({ statusLabel, cta } = cancelRequestedFields(run.updatedAt));
      break;
    default:
      bucket = 'running';
      statusLabel = RUNNING_LABEL[run.status] ?? 'Working…';
      cta = 'Watch run →';
  }

  return {
    kind: 'component-import',
    direction: 'in',
    title: `Component: ${run.componentName}`,
    subtitle: `← ${source}`,
    eyebrow: `↘ Component edit · ${provider}`,
    bucket,
    statusLabel,
    cta,
  };
}

// Preview builds only produce an internal bundle, so direction is 'internal'.
function normalizePreviewBuild(
  run: RunOf<'previewBuild'>,
): Omit<ActivityItem, 'id' | 'createdAt' | 'authorName' | 'authorEmail' | 'authorImageUrl'> {
  const count = run.coveredComponents.length;
  const provider = providerLabel(run.repoSource);

  let bucket: ActivityBucket;
  let statusLabel: string;
  let cta: string;
  switch (run.status) {
    case 'idle':
    case 'done':
      bucket = 'done';
      statusLabel = 'Built';
      cta = 'View run →';
      break;
    case 'failed':
      // `cancel` fails a run no worker was holding, with phase `cancelled`.
      if (run.currentPhase === 'cancelled') {
        bucket = 'cancelled';
        statusLabel = 'Cancelled';
        cta = '';
      } else {
        bucket = 'failed';
        statusLabel = 'Failed';
        cta = 'See what happened →';
      }
      break;
    case 'cancel_requested':
      bucket = 'cancelled';
      ({ statusLabel, cta } = cancelRequestedFields(run.updatedAt));
      break;
    default:
      bucket = 'running';
      statusLabel = 'Building…';
      cta = 'Watch build →';
  }

  return {
    kind: 'preview-build',
    direction: 'internal',
    title: `Preview · ${count} component${count === 1 ? '' : 's'}`,
    subtitle: `→ ${run.coveredComponents.map((c) => c.componentName).join(', ') || 'no components'}`,
    eyebrow: `↗ Preview build · ${provider}`,
    bucket,
    statusLabel,
    cta,
  };
}

function proposalDestination(run: RunOf<'proposal'>): {
  label: string;
  targetLine: string;
  openCta: string;
} {
  const kind = run.destination?.kind ?? 'github-issue';
  switch (kind) {
    case 'markdown':
      return {
        label: 'Markdown',
        targetLine: '→ Copyable plan',
        openCta: 'Copy · Download .md',
      };
    case 'linear':
      return {
        label: 'Linear',
        targetLine: '→ Linear',
        openCta: 'View in Linear →',
      };
    case 'notion':
      return {
        label: 'Notion',
        targetLine: '→ Notion',
        openCta: 'Open in Notion →',
      };
    case 'github-issue':
    default:
      return {
        // Wire name is historical; targets the repo's own issue tracker (GitHub or GitLab).
        label: `${providerLabel(run.repoSource)} issue`,
        targetLine: `→ ${repoLabel(run.repoSource.repo, null, run.repoSource.repoPath)}${
          run.issueNumber ? ` · #${run.issueNumber}` : ''
        }`,
        openCta: run.issueNumber
          ? `View issue #${run.issueNumber} →`
          : 'View issue →',
      };
  }
}

function normalizeProposal(
  run: RunOf<'proposal'>,
  project: Doc<'projects'> | null,
): Omit<ActivityItem, 'id' | 'createdAt' | 'authorName' | 'authorEmail' | 'authorImageUrl'> {
  const dest = proposalDestination(run);
  // Collective component handoffs have no sourceProjectId and queued runs have no planTitle yet.
  const cc = run.coveredComponents;
  const title =
    run.planTitle ??
    project?.name ??
    (cc?.length ? `${cc.length} component${cc.length === 1 ? '' : 's'}` : undefined) ??
    repoLabel(run.repoSource.repo, null, run.repoSource.repoPath);

  let bucket: ActivityBucket;
  let statusLabel: string;
  let cta: string;
  switch (run.status) {
    case 'idle':
    case 'done':
      bucket = 'done';
      statusLabel =
        run.destination?.kind === 'markdown' ? 'Ready' : 'Published';
      cta = dest.openCta;
      break;
    case 'failed':
      // `cancel` fails a run no worker was holding, with phase `cancelled`.
      if (run.currentPhase === 'cancelled') {
        bucket = 'cancelled';
        statusLabel = 'Cancelled';
        cta = '';
      } else {
        bucket = 'failed';
        statusLabel = 'Failed';
        cta = 'Retry ↻';
      }
      break;
    case 'cancel_requested':
      bucket = 'cancelled';
      ({ statusLabel, cta } = cancelRequestedFields(run.updatedAt));
      break;
    default:
      bucket = 'running';
      statusLabel = RUNNING_LABEL[run.status] ?? 'Working…';
      cta = 'Watch run →';
  }

  return {
    kind: 'proposal',
    direction: 'out',
    title,
    subtitle: dest.targetLine,
    eyebrow: `↗ Proposal · ${dest.label}`,
    bucket,
    statusLabel,
    cta,
  };
}

function normalizeExport(
  run: RunOf<'export'>,
  project: Doc<'projects'> | null,
): Omit<ActivityItem, 'id' | 'createdAt' | 'authorName' | 'authorEmail' | 'authorImageUrl'> {
  const isFolder = run.repoSource?.kind === 'folder';
  const target = isFolder ? (run.repoSource?.label ?? run.targetRepo) : run.targetRepo;
  const written = run.writtenFiles?.length ?? 0;
  const cc = run.coveredComponents;

  // Collective component handoffs have no source project; title by component count.
  const title =
    project?.name ??
    (cc?.length ? `${cc.length} component${cc.length === 1 ? '' : 's'}` : target);

  let bucket: ActivityBucket;
  let statusLabel: string;
  let cta: string;
  switch (run.status) {
    case 'idle':
    case 'done':
      bucket = 'done';
      statusLabel = isFolder
        ? written
          ? 'Written to disk'
          : 'Done'
        : run.prNumber
          ? 'PR opened'
          : 'Done';
      cta = isFolder
        ? written
          ? `View ${written} file${written === 1 ? '' : 's'} →`
          : 'View run →'
        : run.prNumber
          ? `View PR #${run.prNumber} →`
          : 'View run →';
      break;
    case 'failed':
      // `cancel` fails a run no worker was holding, with phase `cancelled`.
      if (run.currentPhase === 'cancelled') {
        bucket = 'cancelled';
        statusLabel = 'Cancelled';
        cta = '';
      } else {
        bucket = 'failed';
        statusLabel = 'Failed';
        cta = 'Retry ↻';
      }
      break;
    case 'cancel_requested':
      bucket = 'cancelled';
      ({ statusLabel, cta } = cancelRequestedFields(run.updatedAt));
      break;
    default:
      bucket = 'running';
      statusLabel = RUNNING_LABEL[run.status] ?? 'Working…';
      cta = 'Watch run →';
  }

  // Folder runs have no PR or git branch.
  const componentDetail = cc?.length ? ` · ${cc.map((c) => c.componentName).join(', ')}` : '';
  const targetDetail = isFolder
    ? componentDetail +
      (written
        ? ` · ${written} file${written === 1 ? '' : 's'}`
        : bucket === 'done'
          ? ' · nothing written'
          : '')
    : run.prNumber
      ? ` · #${run.prNumber}`
      : bucket === 'cancelled' || bucket === 'failed'
        ? ' · no PR opened'
        : ` · ${run.baseBranch}`;

  return {
    kind: 'export',
    direction: 'out',
    title,
    subtitle: `→ ${target}${targetDetail}`,
    eyebrow: isFolder ? '↗ Write to disk' : '↗ Pull request',
    bucket,
    statusLabel,
    cta,
  };
}

// Batch-resolve referenced projects and authors without duplicate fetches.
async function resolveRefs(
  ctx: QueryCtx,
  projectIds: Set<Id<'projects'>>,
  userIds: Set<Id<'users'>>,
) {
  const projects = new Map<string, Doc<'projects'>>();
  await Promise.all(
    [...projectIds].map(async (id) => {
      // includes-trash: the link opens a page that offers Restore.
      const p = await ctx.db.get(id);
      if (p) projects.set(id, p);
    }),
  );
  const authors = new Map<
    string,
    { name: string; email: string | null; imageUrl: string | null }
  >();
  await Promise.all(
    [...userIds].map(async (id) => {
      const u = await ctx.db.get(id);
      if (u) {
        authors.set(id, {
          name: u.name ?? u.email ?? 'Someone',
          email: u.email ?? null,
          imageUrl: await resolveImageUrl(ctx, u.image),
        });
      }
    }),
  );
  return { projects, authors };
}

export const listWorkspaceActivity = query({
  args: {
    workspaceId: v.id('workspaces'),
    // Total rows returned after merge. Each run table is scanned for up to
    // `limit` rows first (capped), then the merged list is sliced to `limit`.
    limit: v.optional(v.number()),
  },
  handler: async (ctx, { workspaceId, limit }) => {
    // Reactive list query: degrade to empty on membership loss instead of throwing.
    if (!(await hasMembership(ctx, workspaceId))) return { items: [] };

    const total = Math.min(limit ?? 60, 200);
    const perTable = Math.min(total, 100);

    const [journeys, dsImports, figmaImports, traces, proposals, exports, componentImports, previewBuilds] =
      await Promise.all([
      listWorkspaceRuns(ctx, workspaceId, 'journeyImport', perTable),
      listWorkspaceRuns(ctx, workspaceId, 'dsImport', perTable),
      listWorkspaceRuns(ctx, workspaceId, 'figmaImport', perTable),
      listWorkspaceRuns(ctx, workspaceId, 'trace', perTable),
      listWorkspaceRuns(ctx, workspaceId, 'proposal', perTable),
      listWorkspaceRuns(ctx, workspaceId, 'export', perTable),
      listWorkspaceRuns(ctx, workspaceId, 'componentImport', perTable),
      listWorkspaceRuns(ctx, workspaceId, 'previewBuild', perTable),
    ]);

    const projectIds = new Set<Id<'projects'>>();
    const userIds = new Set<Id<'users'>>();
    for (const r of journeys) {
      if (r.projectId) projectIds.add(r.projectId);
      userIds.add(r.userId);
    }
    for (const r of dsImports) userIds.add(r.userId);
    // Figma runs carry their own title and frame count, so no project lookup is needed.
    for (const r of figmaImports) userIds.add(r.userId);
    for (const r of traces) {
      if (r.projectId) projectIds.add(r.projectId);
      userIds.add(r.userId);
    }
    // Collective component handoffs have no single source project.
    for (const r of proposals) {
      if (r.sourceProjectId) projectIds.add(r.sourceProjectId);
      userIds.add(r.userId);
    }
    for (const r of exports) {
      if (r.projectId) projectIds.add(r.projectId);
      userIds.add(r.userId);
    }
    for (const r of componentImports) userIds.add(r.userId);
    for (const r of previewBuilds) userIds.add(r.userId);

    const { projects, authors } = await resolveRefs(ctx, projectIds, userIds);

    const items: ActivityItem[] = [];
    const push = (
      run: Pick<RunDoc, '_id' | 'createdAt' | 'userId' | 'status' | 'currentPhase'>,
      fields: Omit<ActivityItem, 'id' | 'createdAt' | 'authorName' | 'authorEmail' | 'authorImageUrl'>,
    ) => {
      const author = authors.get(run.userId) ?? null;
      items.push({
        id: run._id,
        createdAt: run.createdAt,
        authorName: author?.name ?? null,
        authorEmail: author?.email ?? null,
        authorImageUrl: author?.imageUrl ?? null,
        ...fields,
        // Every kind reads a cancel the same way, including one a worker
        // ended as `idle`.
        ...(runWasCancelled(run) ? { bucket: 'cancelled' as const, statusLabel: 'Cancelled', cta: '' } : {}),
      });
    };

    for (const r of journeys) {
      push(r, normalizeJourney(r, r.projectId ? projects.get(r.projectId) ?? null : null));
    }
    for (const r of dsImports) {
      push(r, normalizeDsImport(r));
    }
    for (const r of figmaImports) {
      push(r, normalizeFigmaImport(r));
    }
    for (const r of traces) {
      push(r, normalizeTrace(r, r.projectId ? projects.get(r.projectId) ?? null : null));
    }
    for (const r of proposals) {
      push(r, normalizeProposal(r, (r.sourceProjectId && projects.get(r.sourceProjectId)) || null));
    }
    for (const r of exports) {
      push(r, normalizeExport(r, (r.projectId && projects.get(r.projectId)) || null));
    }
    for (const r of componentImports) {
      push(r, normalizeComponentImport(r));
    }
    for (const r of previewBuilds) {
      push(r, normalizePreviewBuild(r));
    }

    items.sort((a, b) => b.createdAt - a.createdAt);
    return { items: items.slice(0, total) };
  },
});
