import { v } from '../server/runtime/values';
import { query } from './_generated/server';
import { hasMembership } from './workspaces';
import { resolveImageUrl } from './users';
import { isDsImportAwaitingReview } from './lib/dsImportPublish';
import { listWorkspaceRuns, type RunDoc, type RunOf } from './lib/runs';
import { runWasCancelled } from './lib/runCancel';
import type { Doc, Id } from './_generated/dataModel';
import type { QueryCtx } from './_generated/server';

// -----------------------------------------------------------------------------
// Workspace Activity feed — one aggregation query that unifies every agent run
// (journey imports + design-system imports + traces inbound, proposals +
// exports outbound) into a single time-ordered list. Each run table carries
// `workspaceId` + a `by_workspace` index, `userId`, `status`, and `createdAt`,
// so this reads the newest N from each and merges them; no schema change.
//
// v1 takes ~50 from each index and slices the merged list. A `createdAt` cursor
// covers "load more" later with no new index. See issue #230.
// -----------------------------------------------------------------------------

export type ActivityKind =
  | 'journey-import'
  | 'ds-import'
  | 'figma-import'
  | 'trace'
  | 'proposal'
  | 'export'
  | 'component-import'
  | 'preview-build';

// Normalized status bucket — drives the row's dot colour + CTA styling.
//   running   — the agent is mid-flight (any non-terminal working status)
//   awaiting  — finished a phase and is blocked on the user (pick / publish)
//   done      — produced its result (terminal success or refinement-ready idle)
//   failed    — terminal failure
//   cancelled — user cancelled (request pending or applied)
export type ActivityBucket =
  | 'running'
  | 'awaiting'
  | 'done'
  | 'failed'
  | 'cancelled';

export interface ActivityItem {
  id: string;
  kind: ActivityKind;
  // Inbound (import into Statecraft), outbound (out to a repo / tracker), or
  // internal — a run that neither enters nor leaves the workspace, so it belongs
  // under "All" but under neither directional tab.
  direction: 'in' | 'out' | 'internal';
  title: string;
  // The source/target line, arrow included: "← acme/web · 8 states".
  subtitle: string;
  // The kind + provider eyebrow, arrow included: "↘ Journey import · GitHub".
  eyebrow: string;
  bucket: ActivityBucket;
  statusLabel: string;
  // Contextual call-to-action label. The whole row links to the run's detail
  // route (below); this label just previews what the user will find there.
  // Empty means "no next action". A terminally-cancelled run has nothing to
  // offer, and inventing a CTA for one made the feed promise "Review & publish"
  // on runs that could not be published.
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

// A cancel is only acknowledged at the worker's next turn boundary, usually
// within seconds, though a mid-install build can hold it for minutes. Past this
// the worker is gone (killed machine, crashed poll) and the row will never move
// again, so the run is reported as cancelled rather than "Cancelling…" forever.
const CANCEL_STALE_MS = 10 * 60_000;

// One cancel vocabulary, shared by all seven normalizers. A cancel still in
// flight keeps a CTA (there's a live run to watch); a terminally-cancelled row
// offers nothing, because there is no next action to preview.
function cancelRequestedFields(updatedAt: number): {
  statusLabel: string;
  cta: string;
} {
  return Date.now() - updatedAt > CANCEL_STALE_MS
    ? { statusLabel: 'Cancelled', cta: '' }
    : { statusLabel: 'Cancelling', cta: 'View run →' };
}

// A trace's source, as one short line. The `client` (extension) and `url` kinds
// carry a real address, so show its host; the full URL is unbounded and blows
// out the row. Pasted HTML has no address at all.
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

/**
 * The eyebrow's provider word. Issue #207: three call sites tested
 * `kind === 'folder' ? 'Folder' : 'GitHub'`, or `kind === 'github' ? 'GitHub' :
 * 'Local'`, which labelled every GitLab import "Local". The feed exists to say
 * where a run's code came from, so that mislabelling defeated its purpose.
 *
 * Named after the host rather than the arm, because the host is what a reader
 * is trying to identify.
 */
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
  // The `git` arm carries `repoPath` instead of `repo`. Without this a GitLab
  // run's title fell through to the literal string "repo".
  if (repoPath) return repoPath;
  if (path) {
    const parts = path.replace(/\/+$/, '').split('/');
    return parts[parts.length - 1] || path;
  }
  return 'repo';
}

// -----------------------------------------------------------------------------
// Per-kind normalizers. Each returns the ActivityItem fields specific to its
// run shape; `createdAt`/`authorName`/`id` are stitched on by the caller.
// -----------------------------------------------------------------------------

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
  // The eyebrow hardcoded "· GitHub", so a local-folder import was filed in the
  // feed as a GitHub one, and after issue #207 so was a GitLab one.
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
    // `idle` is three outcomes wearing one status — see
    // convex/lib/dsImportPublish.ts. Reading `status` alone put a primary
    // "Review & publish" button on cancelled and non-rendering runs, promising
    // an action the run route (correctly) doesn't offer.
    case 'idle':
      if (run.currentPhase === 'cancelled') {
        bucket = 'cancelled';
        statusLabel = 'Cancelled';
        cta = '';
      } else if (run.currentPhase === 'render_check_failed') {
        // Built, but nothing renders. The backstop staged nothing on purpose,
        // so the run route marks the review phase failed too.
        bucket = 'failed';
        statusLabel = "Doesn't render";
        cta = 'See what happened →';
      } else if (isDsImportAwaitingReview(run)) {
        // Build succeeded and a manifest is staged: the next move is the user's.
        bucket = 'awaiting';
        statusLabel = 'Waiting on you';
        cta = 'Review & publish';
      } else {
        // Idle with nothing staged. The give-up branch now ends such runs as
        // `failed` instead, so this covers legacy rows only. They ended the
        // same way, so they read as failed, matching the run route
        // (`phasesForDsRun`), and are never offered a publish.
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

/**
 * Import from Figma.
 *
 * The eyebrow carries the run's scope where the other inbound kinds carry a
 * provider. The provider is Figma in every case, so "· Figma" would be
 * redundant. (`normalizeExport` already ships provider-less eyebrows.)
 *
 * The frame count and file name both live on the run row, so this needs no
 * project lookup, and the title never falls back to the project's name.
 */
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
      // A user-initiated stop lands in `failed` too (see `cancelRunRow`),
      // so reading `status` alone would file a deliberate cancel under Failed.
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
    // Explicit rather than a fall-through to RUNNING_LABEL: that maps
    // `surveying` to "Surveying repo", and a Figma import has no repo.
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
  // Trace is push-only from the extension now; the url/html kinds only appear
  // on rows predating that (see .claude/docs/trace.md).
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
    // Like journey-import (and unlike a DS import), `idle` means the frame
    // landed and the agent is standing by for refinement. It counts as done
    // rather than blocked.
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

/**
 * Component editing's inline half (issue #164). Inbound: it reads a component's
 * real source and produces frames, exactly like the other `direction: 'in'`
 * families.
 */
function normalizeComponentImport(
  run: RunOf<'componentImport'>,
): Omit<ActivityItem, 'id' | 'createdAt' | 'authorName' | 'authorEmail' | 'authorImageUrl'> {
  // Folder-served systems (issue #244) carry no repo, only a display label,
  // deliberately, since the path never leaves the user's machine.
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

/**
 * The preview build (issue #164, decision 6).
 *
 * The direction is 'internal'. It writes into a real copy of the repo, but that
 * copy is scratch, and nothing reaches the user's repo, their GitHub, or any
 * third party. Filing it as outbound put a run that produces a Statecraft-only
 * artifact under the Activity feed's "Exports" tab, alongside pull requests and
 * published issues. Internal rows show under "All" and neither directional tab.
 */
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
        // The kind's wire name is historical. Since issue #207 it means "the
        // repo's own issue tracker", which may be GitLab's.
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
  // Same collective-handoff gap as normalizeExport: a queued run has no
  // planTitle yet and a component handoff has no source project, so this fell
  // through to the repo name.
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

  // A collective component handoff (#164) has no source project, so falling
  // back to the repo name told you nothing about what was in the run. Title it
  // by what it covered instead, the way normalizePreviewBuild does.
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
    // Export shares the feed's cancel vocabulary: the cancel is still in flight
    // until the worker acknowledges it. It used to call `cancel_requested`
    // "Cancelled" outright.
    case 'cancel_requested':
      bucket = 'cancelled';
      ({ statusLabel, cta } = cancelRequestedFields(run.updatedAt));
      break;
    default:
      bucket = 'running';
      statusLabel = RUNNING_LABEL[run.status] ?? 'Working…';
      cta = 'Watch run →';
  }

  // A folder run has no PR number and no meaningful base branch, so reporting
  // "· main" for a run that never touched git would be noise.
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

// Batch-resolve the projects and users referenced by the merged run set, so we
// never re-fetch the same row (a survey + its children share a project; one
// author owns many runs).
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
    // Non-throwing membership — this is a reactively-subscribed list query, so
    // a mid-session membership loss should degrade to empty, not throw (see
    // `hasMembership` in convex/workspaces.ts).
    if (!(await hasMembership(ctx, workspaceId))) return { items: [] };

    const total = Math.min(limit ?? 60, 200);
    const perTable = Math.min(total, 100);

    // One query per kind, so each list keeps its own arm's fields.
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
    // No `projectIds.add` — the row carries its own title and frame count, so
    // resolving the project would cost a `db.get` per run for nothing.
    for (const r of figmaImports) userIds.add(r.userId);
    for (const r of traces) {
      if (r.projectId) projectIds.add(r.projectId);
      userIds.add(r.userId);
    }
    // A collective component handoff has no single source project, so both
    // guard like journey/trace rows above rather than assuming one.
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
