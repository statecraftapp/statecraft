import { useState, type ReactNode } from 'react';
import { useMutation, useQuery } from '../../server/runtime/react';
import { Link, useParams } from '@tanstack/react-router';
import { api } from '../../backend/_generated/api';
import type { Doc, Id } from '../../backend/_generated/dataModel';
import type { RunOf } from '../../backend/lib/runs';
import { AppShell } from '../components/AppShell';
import { useFollowUpWithAgent } from '../components/runs/useCodingAgentRoute';
import { OutboundRunView } from '../components/outbound/OutboundRunView';
import { Button, Page, Row, Stack, Text, TextLink, type RunFact } from '../ui';
import { buildRunPhases, runStatusFromPhases } from '../components/outbound/runStepper';
import { errorBeyondStatus, firstLine } from '../components/imports/runStatus';
import { RepoMark } from '../components/runs/RepoMark';
import { repoSourceHostLabel, repoSourceLabel } from '../utils/repoSourceLabel';
import { runWasCancelled } from '../../backend/lib/runCancel';

const ORDER = ['prepare', 'read', 'plan', 'publish', 'ready'];
const LABELS: Record<string, string> = {
  prepare: 'Prepare',
  read: 'Read project',
  plan: 'Draft plan',
  publish: 'Publish',
  ready: 'Done',
};

function phaseKeyFor(status: string, currentPhase?: string): string {
  switch (status) {
    case 'queued':
    case 'cloning_repo':
      return 'prepare';
    case 'reading_project':
      return 'read';
    case 'generating':
      return 'plan';
    case 'publishing_issue':
      return 'publish';
    case 'idle':
    case 'done':
      return currentPhase === 'cancelled' ? 'plan' : 'ready';
    case 'cancel_requested':
    case 'failed':
      // Anchor the failed/cancelled marker to wherever it was.
      if (currentPhase === 'cloning_repo') return 'prepare';
      if (currentPhase === 'reading_project') return 'read';
      if (currentPhase === 'publishing_issue' || currentPhase === 'published') return 'publish';
      return 'plan';
    default:
      return 'prepare';
  }
}

export function ProposalRunRoute() {
  const { workspaceId, runId } = useParams({ from: '/w/$workspaceId/proposal/$runId' });
  const wsId = workspaceId as Id<'workspaces'>;
  const rId = runId as Id<'runs'>;

  const run = useQuery(api.proposalRuns.getById, { runId: rId });
  const turns = useQuery(api.proposalRuns.listTurns, { runId: rId });
  const cancel = useMutation(api.proposalRuns.cancel);
  const refine = useMutation(api.proposalRuns.submitRefinement);
  const followUp = useFollowUpWithAgent(rId, 'proposal');

  const crumbLabel = run?.planTitle ?? (run ? repoSourceLabel(run.repoSource) : undefined) ?? 'Proposal';
  const breadcrumb = [
    { label: 'Activity', to: `/w/${workspaceId}/activity` },
    { label: crumbLabel },
  ];

  return (
    <AppShell chrome="detail" breadcrumb={breadcrumb}>
      <Stack scroll grow>
        <Page>
          {run === undefined ? (
            <Text as="div" tone="secondary">Loading run…</Text>
          ) : run === null ? (
            <NotFound workspaceId={wsId} />
          ) : (
            <Detail run={run} turns={turns ?? []} onCancel={() => cancel({ runId: rId })} onRefine={(text) => followUp(() => refine({ runId: rId, text }))} />
          )}
        </Page>
      </Stack>
    </AppShell>
  );
}

function NotFound({ workspaceId }: { workspaceId: Id<'workspaces'> }) {
  return (
    <div>
      <Text as="h1" size="2xl" weight="semibold">Run not found</Text>
      <Text as="p" tone="secondary">This proposal run does not exist or you do not have access.</Text>
      <TextLink asChild>
        <Link to="/w/$workspaceId/activity" params={{ workspaceId }}>
          ← Back to activity
        </Link>
      </TextLink>
    </div>
  );
}

function Detail({
  run,
  turns,
  onCancel,
  onRefine,
}: {
  run: RunOf<'proposal'>;
  turns: Doc<'runTurns'>[];
  onCancel: () => Promise<unknown>;
  onRefine: (text: string) => Promise<unknown>;
}) {
  // The design this plan was written from. `'skip'` for a collective component
  // handoff (#164), which has no single source project.
  const project = useQuery(
    api.projects.get,
    run.sourceProjectId ? { projectId: run.sourceProjectId } : 'skip',
  );
  const covered = run.coveredComponents;
  // planTitle first: once the agent has named the plan, that IS what this run
  // produced, and it beats the design it started from.
  const headerTitle =
    run.planTitle ??
    project?.name ??
    (covered?.length ? covered.map((c) => c.componentName).join(', ') : undefined) ??
    repoSourceLabel(run.repoSource);

  const cancelled = runWasCancelled(run);
  const failed = run.status === 'failed' && !cancelled;
  const isLive = !(run.status === 'idle' || run.status === 'done' || run.status === 'failed');
  const currentKey = phaseKeyFor(run.status, run.currentPhase);
  const phases = buildRunPhases({
    order: ORDER,
    labels: LABELS,
    currentKey,
    failed: failed || cancelled,
    sublabel: run.status === 'cancel_requested' ? 'cancelling' : undefined,
  });

  const destinationKind = run.destination?.kind ?? 'github-issue';
  // 'GitHub' or the GitLab host. The `github-issue` kind is a historical wire
  // name — since issue #207 it means "the repo's own issue tracker", and this
  // page is where that stops being a GitHub-only claim.
  const issueHostLabel = repoSourceHostLabel(run.repoSource);
  const isDone = (run.status === 'idle' || run.status === 'done') && !cancelled;

  // The external record link, per destination (none for markdown).
  const externalLink: { label: string; href: string } | null =
    destinationKind === 'github-issue' && run.issueUrl
      ? { label: `View issue #${run.issueNumber} on ${issueHostLabel} →`, href: run.issueUrl }
      : destinationKind === 'linear' && run.publishResult?.url
        ? { label: 'View in Linear →', href: run.publishResult.url }
        : destinationKind === 'notion' && run.publishResult?.url
          ? { label: 'View in Notion →', href: run.publishResult.url }
          : null;

  const result = destinationResult(run);

  // What the run produced folds into the card. Published to an external
  // tracker (GitHub issue / Linear / Notion): the link is the primary action,
  // with copy/download of the Markdown beside it. A pure-Markdown destination
  // gets copy/download alone.
  let cardStatus = runStatusFromPhases({
    phases,
    isLive,
    failed,
    succeeded: isDone,
    text:
      run.status === 'cancel_requested'
        ? 'Cancel requested.'
        : failed
          ? (firstLine(run.lastError) ?? 'The proposal run failed.')
          : isDone
            ? destinationKind === 'github-issue'
              ? `Plan published as ${issueHostLabel === 'GitHub' ? 'a' : 'an'} ${issueHostLabel} issue.`
              : destinationKind === 'linear'
                ? 'Plan filed as a Linear issue.'
                : destinationKind === 'notion'
                  ? 'Plan added to a Notion page.'
                  : 'Plan ready.'
            : 'It is reading your repo and drafting a plan. This updates live.',
  });
  let actions: ReactNode = undefined;
  if (cancelled) {
    cardStatus = { tone: 'neutral', lead: 'Proposal cancelled.', text: 'You cancelled this run before it finished the plan.' };
  } else if (isDone && externalLink) {
    cardStatus = {
      tone: 'success',
      lead: `${result.title}.`,
      text: 'Grounded in your repo. Open it in the tracker, or copy the Markdown to paste elsewhere.',
    };
    actions = (
      <Row gap={2}>
        {run.planMarkdown ? (
          <PlanArtifactButtons title={run.planTitle} markdown={run.planMarkdown} copyVariant="secondary" />
        ) : null}
        <Button asChild variant="primary">
          <a href={externalLink.href} target="_blank" rel="noreferrer">
            {externalLink.label}
          </a>
        </Button>
      </Row>
    );
  } else if (isDone && run.planMarkdown) {
    cardStatus = { tone: 'success', lead: 'Plan ready.', text: 'Paste into Notion, Jira, Confluence…' };
    actions = (
      <Row gap={2}>
        <PlanArtifactButtons title={run.planTitle} markdown={run.planMarkdown} copyVariant="primary" />
      </Row>
    );
  }

  const destLabel =
    destinationKind === 'github-issue'
      ? `${issueHostLabel} issue`
      : destinationKind === 'linear'
        ? 'Linear issue'
        : destinationKind === 'notion'
          ? 'Notion page'
          : 'Markdown';

  const facts: RunFact[] = [{ label: repoSourceLabel(run.repoSource), mono: true }];
  if (run.repoSource.ref) facts.push({ label: run.repoSource.ref, mono: true, icon: 'gitBranch' });
  facts.push({ label: `Destination: ${destLabel}` });
  if (covered?.length) facts.push({ label: `Covering: ${covered.map((c) => c.componentName).join(', ')}` });

  return (
    <OutboundRunView
      mark={<RepoMark kind={run.repoSource.kind} />}
      title={headerTitle}
      facts={facts}
      phases={phases}
      cardStatus={cardStatus}
      actions={actions}
      isLive={isLive}
      updatedAt={run.updatedAt}
      startedAt={run.createdAt}
      status={run.status}
      errorDetail={failed ? errorBeyondStatus(run.lastError) : undefined}
      brief={run.brief}
      queuedUserPrompts={run.queuedUserPrompts}
      turns={turns}
      onCancel={async () => {
        await onCancel();
      }}
      refine={{
        enabled: run.status === 'idle' && (run.issueNumber !== undefined || run.planMarkdown !== undefined),
        label: 'Refine the plan',
        placeholder: 'e.g. "Break the checkout step into its own section and reference the existing CartContext."',
        onSubmit: async (text) => {
          await onRefine(text);
        },
      }}
    />
  );
}

// Per-destination "run produced this" title + coords for the terminal callout.
function destinationResult(run: RunOf<'proposal'>): { title: string; meta: string } {
  const kind = run.destination?.kind ?? 'github-issue';
  switch (kind) {
    case 'github-issue': {
      const host = repoSourceHostLabel(run.repoSource);
      return {
        title: `Published as ${host === 'GitHub' ? 'a' : 'an'} ${host} issue`,
        meta: `${repoSourceLabel(run.repoSource)}${run.issueNumber ? ` · #${run.issueNumber}` : ''}`,
      };
    }
    case 'linear':
      return { title: 'Filed as a Linear issue', meta: 'Linear' };
    case 'notion':
      return { title: 'Added to a Notion page', meta: 'Notion' };
    case 'markdown':
    default:
      return { title: 'Plan ready', meta: '' };
  }
}

// Copy the plan Markdown / download it as a .md file, for both the
// markdown-only destination and an external-tracker result. The
// Markdown is the same body that goes to the tracker, so it pastes cleanly into
// Notion / Jira / Linear / Confluence.
function PlanArtifactButtons({
  title,
  markdown,
  copyVariant = 'primary',
}: {
  title?: string;
  markdown: string;
  copyVariant?: 'primary' | 'secondary';
}) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(markdown);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard blocked — the Download button is the fallback */
    }
  };

  const download = () => {
    const slug =
      (title ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'implementation-plan';
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${slug}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <>
      <Button variant={copyVariant} onClick={copy}>
        {copied ? 'Copied!' : 'Copy Markdown'}
      </Button>
      <Button variant="secondary" onClick={download}>
        Download .md
      </Button>
    </>
  );
}
