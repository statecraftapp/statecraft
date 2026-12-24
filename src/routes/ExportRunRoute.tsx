import { useEffect, useState, type ReactNode } from 'react';
import { useMutation, useQuery } from '../../server/runtime/react';
import { Link, useParams } from '@tanstack/react-router';
import { api } from '../../backend/_generated/api';
import type { Doc, Id } from '../../backend/_generated/dataModel';
import type { RunOf } from '../../backend/lib/runs';
import { AppShell } from '../components/AppShell';
import { useFollowUpWithAgent } from '../components/runs/useCodingAgentRoute';
import { OutboundRunView } from '../components/outbound/OutboundRunView';
import { Button, Card, CodeBlock, List, ListItem, Page, Row, Stack, Text, TextLink, type RunFact } from '../ui';
import { verifySetupCommandText } from '../components/desktop/setupCommandButton';
import { buildRunPhases, runStatusFromPhases } from '../components/outbound/runStepper';
import { errorBeyondStatus, firstLine } from '../components/imports/runStatus';
import { RepoMark } from '../components/runs/RepoMark';
import { isDesktop } from '../lib/desktop';
import { canManageLocalMachine, revealInFinder } from '../lib/localMachine';
import {
  bindDesignSystemFolder,
  canImportFolder,
  folderImportPlace,
  pickImportFolder,
  resolveDesignSystemFolder,
  startComponentApply,
  watchBrowserApplyConfirm,
} from '../lib/folderImport';
import { repoSourceHostLabel } from '../utils/repoSourceLabel';
import { runWasCancelled } from '../../backend/lib/runCancel';

/**
 * The repo root a folder-served handoff (#244) wrote into, so the result can
 * offer Reveal in Finder.
 *
 * Reveals the repo root rather than a file: the list can be a dozen paths and
 * picking one arbitrarily would imply it mattered most. `writtenFiles` are
 * repo-relative, so the absolute root has to come from the daemon's registry;
 * both native commands here already existed, so this needs no tray release.
 */
function useWrittenRoot(dsId: Id<'designSystems'> | undefined, enabled: boolean): string | null {
  const [root, setRoot] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled || !canManageLocalMachine() || !dsId) return;
    let cancelled = false;
    void resolveDesignSystemFolder(dsId)
      .then((b) => {
        if (!cancelled) setRoot(b?.root ?? null);
      })
      .catch(() => {
        if (!cancelled) setRoot(null);
      });
    return () => {
      cancelled = true;
    };
  }, [dsId, enabled]);
  return root;
}

/** What a folder-served handoff (#244) wrote into the user's own working tree. */
function WrittenFilesCard({ files }: { files: string[] }) {
  const SHOWN = 12;
  return (
    <Card as="section" tone="raised" title="Files written" meta={files.length} padding={4} paddingX={5}>
      <List mono size="xs" gap={0}>
        {files.slice(0, SHOWN).map((f) => (
          <ListItem key={f}>{f}</ListItem>
        ))}
        {files.length > SHOWN ? (
          <ListItem>
            <Text tone="secondary">+{files.length - SHOWN} more</Text>
          </ListItem>
        ) : null}
      </List>
    </Card>
  );
}

/**
 * A command the last verify needs run first, such as `npm install -g corepack`.
 * Shown as text: verify runs in a temporary copy that no allow-list on this
 * computer covers, so there is no Run button.
 */
function VerifySetupCommandCard({ command }: { command: { command: string; reason: string; folder?: string } }) {
  return (
    <Card as="section" tone="raised" title="Command needed before verify" padding={4} paddingX={5}>
      <Stack gap={1.5}>
        <Text as="p" size="xs" tone="secondary">
          {verifySetupCommandText(command)}
        </Text>
        <CodeBlock size="sm">{command.command}</CodeBlock>
      </Stack>
    </Card>
  );
}

const ORDER = ['prepare', 'read', 'write', 'verify', 'pr', 'ready'];
const LABELS: Record<string, string> = {
  prepare: 'Prepare',
  read: 'Read project',
  write: 'Write code',
  verify: 'Verify',
  pr: 'Open PR',
  ready: 'Done',
};

function phaseKeyFor(status: string, currentPhase?: string): string {
  // The local-write phases (#244) occupy the same slot as opening a PR, since
  // they are the run's publish step. `applying_locally` rides
  // `status: 'generating'`, so without this the ribbon sat on "Write code"
  // through the apply and then jumped past "Apply to disk" straight to Done.
  if (currentPhase === 'applying_locally' || currentPhase === 'applied_locally') return 'pr';
  switch (status) {
    case 'queued':
    case 'cloning_repo':
      return 'prepare';
    case 'reading_project':
      return 'read';
    case 'generating':
      return 'write';
    case 'verifying':
      return 'verify';
    case 'opening_pr':
      return 'pr';
    case 'idle':
    case 'done':
      return currentPhase === 'cancelled' ? 'write' : 'ready';
    case 'cancel_requested':
    case 'failed':
      if (currentPhase === 'cloning_repo') return 'prepare';
      if (currentPhase === 'reading_project') return 'read';
      if (currentPhase === 'verifying') return 'verify';
      if (currentPhase === 'opening_pr' || currentPhase === 'pr_opened') return 'pr';
      return 'write';
    default:
      return 'prepare';
  }
}

export function ExportRunRoute() {
  const { workspaceId, runId } = useParams({ from: '/w/$workspaceId/export/$runId' });
  const wsId = workspaceId as Id<'workspaces'>;
  const rId = runId as Id<'runs'>;

  const run = useQuery(api.exportRuns.getById, { runId: rId });
  const turns = useQuery(api.exportRuns.listTurns, { runId: rId });
  const cancel = useMutation(api.exportRuns.cancel);
  const refine = useMutation(api.exportRuns.submitRefinement);
  const followUp = useFollowUpWithAgent(rId, 'export');

  // What this run opens, shown where the user looks to know where they are.
  // "PR · …" was hardcoded, so it was wrong in two cases: a folder-served run,
  // which opens nothing (#244, and `targetRepo` carries the folder's label
  // there rather than an owner/repo), and a GitLab run, which opens a merge
  // request (#207). The row already knows: `repoSource.gitProvider` is stamped
  // at create time.
  const crumbLabel = run
    ? run.repoSource?.kind === 'folder'
      ? `${capitalize(folderImportPlace())} · ${run.repoSource.label ?? run.targetRepo}`
      : run.repoSource?.kind === 'git'
        ? `${run.repoSource.gitProvider === 'gitlab' ? 'MR' : 'Change'} · ${
            run.repoSource.repoPath ?? run.targetRepo
          }`
        : `PR · ${run.targetRepo}`
    : 'Export';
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
      <Text as="p" tone="secondary">This export run does not exist or you do not have access.</Text>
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
  run: RunOf<'export'>;
  turns: Doc<'runTurns'>[];
  onCancel: () => Promise<unknown>;
  onRefine: (text: string) => Promise<unknown>;
}) {
  // The design this run came from. `'skip'` because a collective component
  // handoff (#164) has no single source project, so it titles by what it covered.
  const project = useQuery(
    api.projects.get,
    run.projectId ? { projectId: run.projectId } : 'skip',
  );
  const covered = run.coveredComponents;
  const headerTitle =
    project?.name ??
    (covered?.length ? covered.map((c) => c.componentName).join(', ') : undefined) ??
    run.targetRepo;

  const cancelled = runWasCancelled(run);
  const failed = run.status === 'failed' && !cancelled;
  const isLive = !(run.status === 'idle' || run.status === 'done' || run.status === 'failed');
  // A run cancelled before its PR opened lands idle with no prNumber — it did
  // NOT open a PR, so the "PR opened" copy + refine affordance must not show.
  const hasPr = run.prNumber !== undefined;
  // Issue #244: a folder-served design system has no repo to open a PR against.
  // The run ends by writing its verified change into the user's own working
  // tree, landing `idle` with `writtenFiles` and no `prNumber` — which the old
  // `terminal && !hasPr` test read as "cancelled", so a SUCCESSFUL local write
  // announced itself as "Export cancelled." with no result card at all.
  const isLocalWrite = run.repoSource?.kind === 'folder';
  const writtenFiles = run.writtenFiles ?? [];

  // If the browser reloaded on this page while a local-folder export is still
  // running, re-arm the confirmation poller so the file-write prompt still
  // appears when the worker reaches `apply_plan`.
  useEffect(() => {
    if (isLive && isLocalWrite && !isDesktop() && canImportFolder()) {
      watchBrowserApplyConfirm();
    }
  }, [isLive, isLocalWrite]);
  // Gated on isLocalWrite, NOT on writtenFiles alone: the GitHub arm records
  // `writtenFiles` too, alongside the PR it opened (see the recordPr path in the
  // worker's export/processRun.ts). Testing the array by itself would make a
  // perfectly ordinary pull request report itself as "Written to your working
  // tree."
  const wrote = isLocalWrite && writtenFiles.length > 0;
  const succeeded = hasPr || wrote;
  const terminal = run.status === 'idle' || run.status === 'done';
  const currentKey = phaseKeyFor(run.status, run.currentPhase);
  const phases = buildRunPhases({
    order: ORDER,
    // "Apply to disk", not "Write to disk" — the preceding step is already
    // called "Write code", and two adjacent "write" steps read as a stutter.
    labels: isLocalWrite ? { ...LABELS, pr: 'Apply to disk' } : LABELS,
    currentKey,
    failed: failed || cancelled,
    sublabel: run.status === 'cancel_requested' ? 'cancelling' : undefined,
  });

  const root = useWrittenRoot(run.designSystemId, wrote);
  const prUrl = run.prUrl;

  // The result folds into the card: its status line and the buttons that act
  // on it.
  let cardStatus = runStatusFromPhases({
    phases,
    isLive,
    failed,
    succeeded: terminal && succeeded,
    text:
      run.status === 'cancel_requested'
        ? 'Cancel requested.'
        : failed
          ? (firstLine(run.lastError) ?? 'The export run failed.')
          : 'It is writing code and running your repo’s checks. This updates live.',
  });
  // The PR link and the written files stay on the card while a refinement
  // re-runs, as the old result callout did; the status line is the result only
  // once the run is at rest.
  let actions: ReactNode = undefined;
  if (prUrl) {
    if (terminal) {
      cardStatus = {
        tone: 'success',
        lead: `Pull request #${run.prNumber} opened.`,
        text: `Your base branch is untouched. Review the diff and merge on ${repoSourceHostLabel(run.repoSource)} when you're ready.`,
      };
    }
    actions = (
      <Row gap={2}>
        <Button variant="secondary" onClick={() => navigator.clipboard.writeText(prUrl).catch(() => {})}>
          Copy link
        </Button>
        <Button asChild variant="primary">
          <a href={prUrl} target="_blank" rel="noreferrer">
            View PR #{run.prNumber} →
          </a>
        </Button>
      </Row>
    );
  } else if (wrote) {
    if (terminal) {
      cardStatus = {
        tone: 'success',
        lead: `Written to ${folderImportPlace()} — ${writtenFiles.length} file${writtenFiles.length === 1 ? '' : 's'}.`,
        text: 'Nothing was committed and your previous versions were backed up. Review it with git diff before you commit.',
      };
    }
    actions = (
      <Row gap={2}>
        <Button
          variant="secondary"
          onClick={() => navigator.clipboard.writeText(writtenFiles.join('\n')).catch(() => {})}
        >
          Copy paths
        </Button>
        {root ? (
          <Button variant="primary" onClick={() => void revealInFinder(root).catch(() => {})}>
            {isDesktop() ? 'Reveal in Finder' : 'Show in folder'}
          </Button>
        ) : null}
      </Row>
    );
  } else if (terminal || cancelled) {
    cardStatus = { tone: 'neutral', lead: 'Export cancelled.' };
  }

  const facts: RunFact[] = isLocalWrite
    ? [{ label: run.repoSource?.label ?? run.targetRepo }]
    : [{ label: run.targetRepo, mono: true }];
  if (!isLocalWrite && run.baseBranch) facts.push({ label: run.baseBranch, mono: true, icon: 'gitBranch' });
  if (covered?.length) facts.push({ label: `Covering: ${covered.map((c) => c.componentName).join(', ')}` });

  return (
    <OutboundRunView
      mark={<RepoMark kind={run.repoSource?.kind} />}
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
      afterStepper={
        wrote || run.verifySetupCommand ? (
          <>
            {run.verifySetupCommand && !succeeded ? <VerifySetupCommandCard command={run.verifySetupCommand} /> : null}
            {wrote ? <WrittenFilesCard files={writtenFiles} /> : null}
          </>
        ) : undefined
      }
      onCancel={async () => {
        await onCancel();
      }}
      refine={{
        enabled: run.status === 'idle' && succeeded,
        label: wrote ? 'Refine the change' : 'Refine the PR',
        placeholder:
          'e.g. "Use the useAuth() hook instead of prop-drilling the user, and add a loading skeleton."',
        onSubmit: async (text) => {
          // A refined folder run does a SECOND applyToLocalFolder in finalize,
          // which needs a live apply-mode relay. The daemon is only put there at
          // create time (useHandoffRun), so without re-arming it here the run
          // reaches `connecting_folder` and dies on the pairing timeout — a
          // worse outcome than the hard block this replaced. Same serve-then-go
          // ordering as PendingEditsSection.startBuild.
          if (isLocalWrite && canImportFolder() && run.designSystemId) {
            try {
              const outcome = await startComponentApply({
                designSystemId: run.designSystemId,
                runId: run._id,
              });
              if (outcome === 'needs-repick') {
                const picked = await pickImportFolder();
                if (picked) {
                  await bindDesignSystemFolder({
                    workspaceId: run.workspaceId,
                    designSystemId: run.designSystemId,
                    path: picked,
                  });
                  await startComponentApply({
                    designSystemId: run.designSystemId,
                    runId: run._id,
                  });
                }
              }
            } catch {
              /* Non-fatal — the run page reports whatever the worker hits. */
            }
          }
          await onRefine(text);
        },
      }}
    />
  );
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
