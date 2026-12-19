import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { RunActivity } from '../components/runs/RunActivity';
import { RepoMark } from '../components/runs/RepoMark';
import { RunErrorNotice } from '../components/runs/RunErrorNotice';
import { CodingAgentStatus } from '../components/runs/CodingAgentStatus';
import {
  Button,
  Card,
  Composer,
  GroupedList,
  GroupedRow,
  Icon,
  IconTile,
  KeyValueGrid,
  Notice,
  Page,
  Row,
  RunCard,
  Stack,
  StatusCell,
  StatusGrid,
  StatusIcon,
  Text,
  TextLink,
  type KeyValueItem,
  type RunFact,
  type StatusIconStatus,
} from '../ui';
import { useMutation, useQuery } from '../../server/runtime/react';
import { Link, useParams } from '@tanstack/react-router';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import type { RunOf } from '../../convex/lib/runs';
import {
  canPublishDsImportRun,
  isDsImportAwaitingReview,
} from '../../convex/lib/dsImportPublish';
import { AppShell } from '../components/AppShell';
import { ErrorBanner } from '../components/ErrorBanner';
import { useErrorState } from '../hooks/useErrorState';
import { desktopAppLink } from '../lib/desktop';
import { canManageLocalMachine, localMachineShelfTitle } from '../lib/localMachine';
import { runtimeConfig } from '../lib/runtimeConfig';
import { isMacPlatform } from '../lib/platformKeys';
import {
  bindDesignSystemFolder,
  canImportFolder,
  pickImportFolder,
  resumeFolderImportServe,
  startFolderImportServe,
} from '../lib/folderImport';
import { phasesForDsRun } from '../components/imports/dsImportPhases';
import { importSetupCommand } from '../components/imports/importSetupCommand';
import { SetupCommandPanel } from '../components/desktop/SetupCommandPanel';
import { setupCommandPanelKey } from '../components/desktop/setupCommandButton';
import { firstLine, type RunStatus } from '../components/imports/runStatus';
import { repoSourceLabel } from '../utils/repoSourceLabel';

export function DesignSystemImportRoute() {
  const { workspaceId, runId } = useParams({
    from: '/w/$workspaceId/design-system-import/$runId',
  });
  const wsId = workspaceId as Id<'workspaces'>;
  const rId = runId as Id<'runs'>;

  const run = useQuery(api.designSystemImports.getById, { runId: rId });
  const turns = useQuery(api.designSystemImports.listTurns, { runId: rId });

  const crumbLabel =
    run?.proposedConfig?.name ??
    run?.repoSource.repo ??
    run?.repoSource.label ??
    'Design-system import';
  const breadcrumb = [
    { label: 'Activity', to: `/w/${workspaceId}/activity` },
    { label: crumbLabel },
  ];

  return (
    <AppShell chrome="detail" breadcrumb={breadcrumb}>
      <Stack scroll grow>
        <Page width="wide">
          {run === undefined ? (
            <Text as="div" tone="secondary">Loading run…</Text>
          ) : run === null ? (
            <NotFound workspaceId={wsId} />
          ) : (
            <RunDetail run={run} turns={turns ?? []} workspaceId={wsId} />
          )}
        </Page>
      </Stack>
    </AppShell>
  );
}

function NotFound({ workspaceId }: { workspaceId: Id<'workspaces'> }) {
  return (
    <Stack gap={4} align="start">
      <Stack gap={2}>
        <Text as="h1" size="2xl" weight="semibold">
          Run not found
        </Text>
        <Text as="p" tone="secondary">
          This design-system import run does not exist or you do not have access to it.
        </Text>
      </Stack>
      <TextLink asChild>
        <Link to="/w/$workspaceId/activity" params={{ workspaceId }}>
          ← Back to activity
        </Link>
      </TextLink>
    </Stack>
  );
}

type Run = RunOf<'dsImport'>;
type Turn = Doc<'runTurns'>;

// A folder run's worker reads the folder from this machine, which the desktop
// app or a browser on one machine can serve. Elsewhere (a team server's
// editor), publishing or refining one can only fail, so the page says where to
// go instead of offering the button.
//
// A run the user's coding agent carries out never needs this: the agent reads
// the folder itself and picks up Publish from the run.
function needsDesktopApp(run: Run): boolean {
  return !run.codingAgent && run.repoSource.kind === 'folder' && !canImportFolder();
}

// Start serving a folder run's folder before asking for a worker. The run is
// idle or failed, so `authorizeFolderServe` mints a fresh grant. If this
// session has forgotten the path (the app or the stack restarted), ask for the
// folder again. Returns false if the user cancels that. A no-op for any other run.
async function ensureFolderServed(run: Run): Promise<boolean> {
  if (run.codingAgent || run.repoSource.kind !== 'folder' || !canImportFolder()) return true;
  const outcome = await resumeFolderImportServe(run._id, 'designSystem');
  if (outcome === 'served') return true;
  const picked = await pickImportFolder();
  if (!picked) return false;
  await startFolderImportServe({ runId: run._id, runKind: 'designSystem', path: picked });
  return true;
}

function RunDetail({
  run,
  turns,
  workspaceId,
}: {
  run: Run;
  turns: Turn[];
  workspaceId: Id<'workspaces'>;
}) {
  const isActive =
    run.status === 'queued' ||
    run.status === 'analyzing' ||
    run.status === 'building' ||
    run.status === 'publishing';
  const isIdle = run.status === 'idle';
  // A failed run is a terminal dead-end: "a failure is a failure" (issue #223
  // follow-up). In-place refinement of a failed run is retired: it looked
  // recoverable but could not re-serve a folder import, and re-running the
  // whole agent from a stuck state rarely helped. The user starts a new import
  // instead (see the card's actions). Refinement now only surfaces from `idle`,
  // where a successful build is staged and the user is tuning it before publish.

  const hasConfig =
    !!run.proposedConfig && Object.keys(run.proposedConfig).length > 0;
  const componentCount = run.proposedComponents?.length ?? 0;
  const hasAttempts = (run.buildAttempts?.length ?? 0) > 0;
  const hasManifest = !!run.generatedManifest;
  const renderCheckFailed = run.currentPhase === 'render_check_failed';
  // The full error, when the status line only had room for its first line.
  const showError = !!run.lastError && !renderCheckFailed;
  const renderErrorDetail =
    renderCheckFailed && run.lastError && firstLine(run.lastError) !== run.lastError.trim()
      ? run.lastError
      : undefined;
  // A command the failed build offers, such as the folder's install command.
  const setupCommand = importSetupCommand(run);

  const renderChecked =(run.componentRenderStatus ?? []).some(
    (s) => s.status === 'ok' || s.status === 'error',
  );
  const components =
    componentCount > 0 ? (
      <ComponentsSection
        components={run.proposedComponents}
        renderStatus={run.componentRenderStatus}
        codingAgentName={run.codingAgent?.name}
      />
    ) : null;

  return (
    <Stack align="center">
      <Stack gap={7} width="100%" maxWidth={1040}>
        <Stack gap={2}>
          <DsRunCard run={run} workspaceId={workspaceId} />
        </Stack>

        <CodingAgentStatus
          runId={run._id}
          status={run.status}
          codingAgent={run.codingAgent}
          waitingForUser={
            isDsImportAwaitingReview(run) ||
            run.currentPhase === 'publish_approved' ||
            run.currentPhase === 'refinement_queued'
          }
          detail={
            run.currentPhase === 'publish_approved' || run.currentPhase === 'agent_publishing'
              ? 'It publishes from the computer where it was started. This page updates when it is done.'
              : run.currentPhase === 'refinement_queued'
                ? 'It picks up your changes on the computer where it was started.'
                : undefined
          }
        />

        {showError && run.lastError ? <RunErrorNotice message={run.lastError} hint={run.classifiedHint} /> : null}
        {renderErrorDetail ? <RunErrorNotice message={renderErrorDetail} /> : null}
        {setupCommand ? (
          <SetupCommandPanel
            key={setupCommandPanelKey(setupCommand.command)}
            command={setupCommand.command}
            target={setupCommand.target}
            canRetry={canPublishDsImportRun(run)}
          />
        ) : null}

        {needsDesktopApp(run) && canPublishDsImportRun(run) ? (
          <Notice
            tone="accent"
            icon="laptop"
            title="Publish this import from the computer that has the folder"
            action={
              // The desktop app is macOS only, so other browsers get no link.
              isMacPlatform() ? (
                <Button asChild size="sm">
                  <a href={desktopAppLink(`/w/${workspaceId}/design-system-import/${run._id}`)}>
                    Open in the desktop app
                  </a>
                </Button>
              ) : undefined
            }
          >
            {`This import reads ${run.repoSource.label ? `the folder “${run.repoSource.label}”` : 'a folder'} on the computer that has it. A browser cannot read that folder. To publish or refine the import, use the Statecraft desktop app on that computer, or run the CLI there.`}
          </Notice>
        ) : null}

        {/* Once the render check has run, the components are what you review
            first; before that, the detected config leads. */}
        {renderChecked ? components : null}
        {hasConfig ? (
          <OverviewSection config={run.proposedConfig} components={run.proposedComponents} />
        ) : null}
        {renderChecked ? null : components}

        <RunActivity
          turns={turns}
          isLive={isActive}
          startedAt={run.createdAt}
          failed={run.status === 'failed'}
          composer={isActive ? <LiveInterventionInput runId={run._id} /> : undefined}
        />

        {isIdle && !needsDesktopApp(run) ? <RefinementInput run={run} /> : null}

        {hasAttempts ? <BuildAttemptsCard attempts={run.buildAttempts} /> : null}
        {hasManifest ? <ExportAdvancedCard run={run} /> : null}
      </Stack>
    </Stack>
  );
}

function runFacts(run: Run): RunFact[] {
  const facts: RunFact[] = [];
  if (run.repoSource.kind === 'folder') {
    facts.push({ label: repoSourceLabel(run.repoSource) });
  } else {
    facts.push({ label: repoSourceLabel(run.repoSource), mono: true });
    if (run.repoSource.ref) facts.push({ label: run.repoSource.ref, mono: true, icon: 'gitBranch' });
  }
  if (run.frameworkHint) facts.push({ label: run.frameworkHint === 'vue' ? 'Vue' : 'React' });
  return facts;
}

function DsRunCard({ run, workspaceId }: { run: Run; workspaceId: Id<'workspaces'> }) {
  const derived = phasesForDsRun(run);
  const publish = useMutation(api.designSystemImports.publishToWorkspace);
  const [publishing, setPublishing] = useState(false);
  const publishErr = useErrorState();

  const published = run.status === 'done' && !!run.finalDesignSystemId;
  const canPublish = canPublishDsImportRun(run);
  const isRetry = run.status === 'failed';
  const isActive =
    run.status === 'queued' ||
    run.status === 'analyzing' ||
    run.status === 'building' ||
    run.status === 'publishing';
  // Publish was accepted and is waiting for the folder serve to start.
  const waitingForFolder = run.pendingFolderDispatch?.kind === 'publish';

  // Issue #244: bind the published design system to the local folder it came
  // from, durably, on this machine. This is the only moment both halves are
  // known here: the run predates the design-system row, and the daemon's
  // session map still holds the folder because we served it minutes ago. Miss
  // it and the user has to re-locate the folder by hand before they can edit a
  // component.
  //
  // Fire-and-forget: a failure costs a later "Locate folder…" prompt rather
  // than the import. `needs-repick` is the expected outcome when the app
  // restarted between picking and publishing, and is not worth interrupting
  // success for.
  const boundRef = useRef(false);
  useEffect(() => {
    if (boundRef.current) return;
    if (!published || !run?.finalDesignSystemId) return;
    // The coding agent's publish records the folder on its own computer.
    if (run.codingAgent || run.repoSource.kind !== 'folder' || !canImportFolder()) return;
    boundRef.current = true;
    void bindDesignSystemFolder({
      workspaceId: run.workspaceId,
      designSystemId: run.finalDesignSystemId,
      runId: run._id,
    }).catch(() => {
      // Non-fatal by design; see above.
    });
  }, [published, run]);

  const onPublish = async () => {
    publishErr.clearError();
    setPublishing(true);
    try {
      // Folder runs (issue #223): the publish worker re-materializes the folder,
      // so the daemon must serve it again. The server holds the worker back
      // until the serve's grant lands, so the order of these two calls does not
      // matter, but serving first means it usually dispatches at once.
      if (!(await ensureFolderServed(run))) return; // user cancelled the re-pick
      await publish({ runId: run._id });
    } catch (err) {
      publishErr.handleError(err, 'Publish failed');
    } finally {
      setPublishing(false);
    }
  };

  // The Publish button shows while the Publish step is in hand or failed, as it
  // did in the old ribbon, and never once shipped or in a browser for a folder
  // run (the desktop-app notice below says where to go instead).
  const publishPhase = derived.phases.find((p) => p.key === 'publish');
  const showPublish =
    !published &&
    !needsDesktopApp(run) &&
    (publishPhase?.state === 'current' || publishPhase?.state === 'failed');
  const publishButton = showPublish ? (
    <Button
      variant="primary"
      disabled={!canPublish || publishing || waitingForFolder}
      onClick={
        canPublish
          ? () => {
              void onPublish();
            }
          : undefined
      }
    >
      {publishing || waitingForFolder || run.status === 'publishing'
        ? 'Publishing…'
        : isRetry && canPublish
          ? 'Retry'
          : 'Publish'}
    </Button>
  ) : null;

  // Results that used to sit in their own callouts fold into the card's status
  // line and actions.
  let status: RunStatus = derived.status;
  let actions: ReactNode = publishButton;
  if (published && run.finalDesignSystemId) {
    status = {
      tone: 'success',
      lead: 'Published to the workspace.',
      text: 'The design system is live for every project in this workspace. Open it to review its tokens, catalog, and live preview.',
    };
    actions = (
      <Button asChild variant="primary">
        <Link
          to="/w/$workspaceId/design-systems/$dsId"
          params={{ workspaceId, dsId: run.finalDesignSystemId }}
        >
          Open design system →
        </Link>
      </Button>
    );
  } else if (isDsImportAwaitingReview(run)) {
    // The publish gate: the build landed and the manifest is staged. Nothing
    // goes live until the user hits Publish.
    status = run.codingAgent
      ? {
          tone: 'turn',
          lead: 'The check passed on your computer.',
          text: `Review the components below, then press Publish. ${run.codingAgent.name} publishes from your computer when you do. To change something, ask for it below.`,
        }
      : {
          tone: 'turn',
          lead: 'Build passed and the manifest is staged.',
          text: 'Review the config below, then publish — nothing goes live in this workspace until you do.',
        };
  } else if (run.currentPhase === 'render_check_failed') {
    // Catastrophic render failure: the worker built the bundle but nothing
    // renders (a bundle-level load failure, or every component erroring), so it
    // deliberately staged nothing. Show the diagnosis instead of a Publish
    // button, since publishing a design system where nothing works is never
    // the right outcome. The user can still refine below.
    status = {
      tone: 'error',
      lead: "This design system does not render.",
      text:
        firstLine(run.lastError, 240) ??
        "The agent built the bundle, but none of the components render — so it was not staged for publish. Refine via the chat input (e.g. point at a different entry/package, or describe the missing context) to try again.",
    };
    actions = (
      <Button asChild>
        <Link to="/w/$workspaceId/activity" params={{ workspaceId }}>
          ← Back to activity
        </Link>
      </Button>
    );
  } else if (
    !run.generatedManifest &&
    (run.status === 'failed' || (run.status === 'idle' && run.currentPhase !== 'cancelled'))
  ) {
    // `idle` with nothing staged is a run an older worker parked instead of
    // failing (see phasesForDsRun). It ended the same way, so it reads the same.
    status = {
      tone: 'error',
      lead: 'This import could not finish.',
      text: run.lastError
        ? 'This import did not reach a publishable design system. The reason is shown below. Start a new import to try again, and give the agent a hint about what to change.'
        : "This import did not reach a publishable design system. Start a new import to try again, and give the agent a hint about what to change.",
    };
    actions = (
      <Row gap={2}>
        <Button asChild>
          <Link to="/w/$workspaceId/activity" params={{ workspaceId }}>
            Back to activity
          </Link>
        </Button>
        <Button asChild variant="primary">
          <Link to="/w/$workspaceId/design-system-import/new" params={{ workspaceId }}>
            Start a new import
          </Link>
        </Button>
      </Row>
    );
  } else if (run.status === 'cancel_requested') {
    status = { ...status, text: 'Cancelling the import…' };
  }

  return (
    <>
      <RunCard
        mark={<RepoMark kind={run.repoSource.kind} />}
        title={run.proposedConfig?.name ?? repoSourceLabel(run.repoSource)}
        facts={runFacts(run)}
        cancel={isActive ? <CancelButton run={run} /> : undefined}
        phases={derived.phases}
        isLive={derived.isLive}
        elapsedSinceMs={derived.elapsedSinceMs}
        status={status}
        actions={actions}
      />
      {publishErr.error ? (
        <Text as="div" size="sm" tone="error">
          {publishErr.error.title}: {publishErr.error.message}
        </Text>
      ) : null}
    </>
  );
}

// Curated key/value pairs for the Overview spec sheet, in a stable, readable
// order; only present fields show. `mono` renders the value in the mono face
// (paths, slugs).
function overviewEntries(
  config: NonNullable<Run['proposedConfig']>,
  components: Run['proposedComponents'],
): KeyValueItem[] {
  const out: KeyValueItem[] = [];
  const push = (label: string, v: string | undefined | null, mono?: boolean) => {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      out.push({ label, value: String(v), mono });
    }
  };
  push('Name', config.name);
  push('Slug', config.slug, true);
  push('Framework', config.framework);
  push('Entry', config.entry, true);
  push('Install directory', config.installCwd, true);
  push('Package manager', config.packageManager);
  push(
    'Tailwind',
    config.tailwindMode && config.tailwindMode !== 'none' ? config.tailwindMode : undefined,
  );
  push('CSS engine', config.cssEngine ?? undefined);
  push(
    'Style cache',
    config.styleCache && config.styleCache !== 'none' ? config.styleCache : undefined,
  );
  const total = components?.length ?? 0;
  if (total > 0) {
    const included = (components ?? []).filter((c) => c.included).length;
    push('Components', `${included} of ${total} included`);
  }
  return out;
}

function OverviewSection({
  config,
  components,
}: {
  config: Run['proposedConfig'];
  components: Run['proposedComponents'];
}) {
  const entries = useMemo(
    () => (config ? overviewEntries(config, components) : []),
    [config, components],
  );
  if (entries.length === 0) return null;
  return (
    <Card as="section" tone="raised" title="Overview">
      <KeyValueGrid items={entries} />
    </Card>
  );
}

// The Components review grid, with a render-check warning above it when
// something built but throws on mount. You scan it before publishing.
function ComponentsSection({
  components,
  renderStatus,
  codingAgentName,
}: {
  components: Run['proposedComponents'];
  renderStatus: Run['componentRenderStatus'];
  /** Set for an import the user's coding agent carries out, which cannot publish failing components. */
  codingAgentName?: string;
}) {
  const list = components ?? [];
  const included = list.filter((c) => c.included);
  // Index render status by component name for O(1) lookup per row.
  const statusByName = new Map(
    (renderStatus ?? []).map((s) => [s.name, s] as const),
  );
  const checked = (renderStatus ?? []).filter(
    (s) => s.status === 'ok' || s.status === 'error',
  );
  const okCount = checked.filter((s) => s.status === 'ok').length;
  const errors = (renderStatus ?? []).filter((s) => s.status === 'error');
  const errorNames = errors.map((s) => s.name);
  const hasChecked = checked.length > 0;

  const meta = hasChecked
    ? `${included.length} in scope · ${okCount} render`
    : `${list.length} found · render check pending`;

  return (
    <>
      {errorNames.length > 0 ? (
        <Notice tone="warning" title={`${okCount} of ${checked.length} render.`}>
          {codingAgentName
            ? `${errorNames.join(', ')} ${errorNames.length === 1 ? 'fails' : 'fail'} to render. ${codingAgentName} must fix ${errorNames.length === 1 ? 'it' : 'them'} or leave ${errorNames.length === 1 ? 'it' : 'them'} out before you can publish.`
            : <>
                {errorNames.join(', ')} built but {errorNames.length === 1 ? 'throws' : 'throw'} on
                mount — {errorNames.length === 1 ? 'it' : 'they'} will still publish, but may error on
                the canvas.
              </>}
          {errors.some((e) => e.message) ? (
            <Stack gap={0.5} paddingTop={1.5}>
              {errors.map((e) =>
                e.message ? (
                  <Text key={e.name} as="div" size="xs" tone="secondary" breakAll>
                    {e.name}: {firstLine(e.message, 240)}
                  </Text>
                ) : null,
              )}
            </Stack>
          ) : null}
        </Notice>
      ) : null}

      <Card as="section" tone="raised" title="Components" meta={meta}>
        <StatusGrid>
          {list.map((c) => {
            const s = statusByName.get(c.name);
            const cell: StatusIconStatus = !c.included
              ? 'off'
              : !s || s.status === 'skipped'
                ? 'pending'
                : s.status === 'ok'
                  ? 'ok'
                  : 'warning';
            const label = !c.included
              ? 'Excluded'
              : !s
                ? 'Render check pending'
                : s.status === 'skipped'
                  ? 'Render check did not run for this component'
                  : s.status === 'ok'
                    ? 'Renders'
                    : `Render error: ${s.message ?? 'Threw during render'}`;
            return (
              <StatusCell
                key={c.name}
                name={c.name}
                detail={c.included ? (c.category ?? undefined) : `${c.category ? `${c.category} · ` : ''}excluded`}
                status={cell}
                statusLabel={label}
              />
            );
          })}
        </StatusGrid>
      </Card>
    </>
  );
}

function BuildAttemptsCard({
  attempts,
}: {
  attempts: Run['buildAttempts'];
}) {
  const list = attempts ?? [];
  return (
    <GroupedList title="Build attempts" meta={list.length}>
      {list.map((a, idx) => (
        <GroupedRow
          key={a.attemptId}
          leadSize={17}
          lead={<StatusIcon status={a.ok ? 'ok' : 'error'} size={17} label={a.ok ? 'Passed' : 'Failed'} />}
          title={`#${idx + 1} · ${a.phase}`}
          status={a.classifiedError}
          details={
            a.hint ? (
              <Text as="div" size="xs" tone="secondary">
                {a.hint}
              </Text>
            ) : undefined
          }
          alignTop={!!a.hint}
        />
      ))}
    </GroupedList>
  );
}

function ExportAdvancedCard({ run }: { run: Run }) {
  const cliCommand = useMemo(() => buildCliCommand(run), [run]);
  const [copied, setCopied] = useState<'ok' | null>(null);

  const downloadManifest = () => {
    if (!run.generatedManifest) return;
    const blob = new Blob([run.generatedManifest.statecraftYaml], {
      type: 'text/yaml',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'statecraft.yaml';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <GroupedList title="Export & advanced">
      <GroupedRow
        lead={
          <IconTile size={36} tone="well">
            <Icon name="fileCode" size={17} />
          </IconTile>
        }
        title="statecraft.yaml"
        status="The full manifest — build config plus the editor surface (scope, components, tokens). Commit next to your bundle entry to re-publish from CI later."
        trailing={
          <Button size="sm" onClick={downloadManifest}>
            Download
          </Button>
        }
      />
      {canManageLocalMachine() ? (
        <GroupedRow
          lead={
            <IconTile size={36} tone="well">
              <Icon name="laptop" size={17} />
            </IconTile>
          }
          title="Rebuild on every save"
          status={
            <>
              Commit it to your repository, then connect it in{' '}
              <strong>Design systems → {localMachineShelfTitle()} → Connect a local design system</strong>.
              Statecraft rebuilds the design system every time you save.
            </>
          }
        />
      ) : null}
      {cliCommand ? (
        <GroupedRow
          lead={
            <IconTile size={36} tone="well">
              <Icon name="terminal" size={17} />
            </IconTile>
          }
          title="CLI command"
          status="statecraft live register, with the config the agent worked out."
          trailing={
            <Button
              size="sm"
              onClick={() => {
                navigator.clipboard.writeText(cliCommand).then(
                  () => {
                    setCopied('ok');
                    setTimeout(() => setCopied(null), 1500);
                  },
                  () => undefined,
                );
              }}
            >
              {copied ? 'Copied!' : 'Copy CLI command'}
            </Button>
          }
        />
      ) : null}
    </GroupedList>
  );
}

function buildCliCommand(run: Run): string | null {
  const cfg = run.proposedConfig;
  if (!cfg?.framework) return null;
  // Use `live register` rather than `import` (issue #247). The command hands
  // the config the agent just worked out to the local daemon for
  // rebuild-on-save. `statecraft import` is the pre-rename spelling and still
  // works as a hidden alias, but the copy button should teach the current one.
  const parts = ['statecraft live register', `--framework ${cfg.framework}`];
  if (cfg.entry) parts.push(`--entry ${cfg.entry}`);
  if (cfg.installCwd) parts.push(`--install-cwd ${cfg.installCwd}`);
  if (cfg.packageManager) parts.push(`--package-manager ${cfg.packageManager}`);
  if (cfg.tailwindMode && cfg.tailwindMode !== 'none') {
    parts.push(`--tailwind ${cfg.tailwindMode}`);
    for (const p of cfg.tailwindGlobalsCss ?? []) parts.push(`--tailwind-css ${p}`);
    if (cfg.tailwindConfig) parts.push(`--tailwind-config ${cfg.tailwindConfig}`);
  }
  if (cfg.cssEngine) parts.push(`--css-engine ${cfg.cssEngine}`);
  if (cfg.pandaConfig) parts.push(`--panda-config ${cfg.pandaConfig}`);
  for (const c of cfg.resolveConditions ?? []) parts.push(`--resolve-condition ${c}`);
  if (cfg.frame) parts.push(`--frame ${cfg.frame}`);
  if (cfg.frameInstall) parts.push(`--frame-install ${cfg.frameInstall}`);
  for (const a of cfg.aliases ?? []) {
    if (a.path) parts.push(`--alias ${a.name}=${a.path}`);
  }

  // Several config keys are manifest-only by design. A multi-line module body
  // does not belong on a command line, so `frameSource`, `pluginsSource`,
  // `frameInstallSource`, `entrySource` and inline `aliases[].source` have no
  // flag. Emitting a command that silently drops them would hand the user a
  // different design system than the one the agent verified, so name them
  // instead of pretending the command is complete.
  const manifestOnly: string[] = [];
  if (cfg.entrySource) manifestOnly.push('build.entrySource');
  if (cfg.frameSource) manifestOnly.push('build.frameSource');
  if (cfg.frameInstallSource) manifestOnly.push('build.frameInstallSource');
  if (cfg.plugins || cfg.pluginsSource) manifestOnly.push('build.pluginsSource');
  if ((cfg.aliases ?? []).some((a) => a.source)) manifestOnly.push('aliases[].source');
  if (cfg.workspaceBuildCommand) manifestOnly.push('install.workspaceBuildCommand');

  // On a team server the CLI must sign in to this server first.
  const login = runtimeConfig().localMode
    ? ''
    : `statecraft login --server ${runtimeConfig().editorOrigin ?? window.location.origin}\n`;
  const cmd = login + parts.join(' \\\n  ');
  if (manifestOnly.length === 0) return cmd;
  return (
    `# This command does NOT carry ${manifestOnly.join(', ')} —\n` +
    `# those have no CLI flag and live only in statecraft.yaml. Publish the\n` +
    `# import instead, or commit the generated manifest and use --manifest.\n` +
    cmd
  );
}

function LiveInterventionInput({ runId }: { runId: Id<'runs'> }) {
  const append = useMutation(api.designSystemImports.appendQueuedPrompt);
  const [text, setText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const { error, handleError, clearError } = useErrorState();
  const submit = async () => {
    const trimmed = text.trim();
    if (!trimmed) return;
    setSubmitting(true);
    clearError();
    try {
      await append({ runId, text: trimmed });
      setText('');
    } catch (err) {
      handleError(err, 'Failed to queue instruction');
    } finally {
      setSubmitting(false);
    }
  };
  return (
    <Composer
      label="Nudge the agent"
      sendLabel="Queue"
      value={text}
      onChange={setText}
      onSubmit={() => {
        void submit();
      }}
      submitting={submitting}
      error={error ? `${error.title}: ${error.message}` : null}
      placeholder="Drop a hint while the agent works (e.g. 'install location is packages/ui, not the root')."
    />
  );
}

function RefinementInput({ run }: { run: Run }) {
  const submit = useMutation(api.designSystemImports.submitRefinement);
  const [text, setText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const refineErr = useErrorState();
  const go = async () => {
    const trimmed = text.trim();
    if (!trimmed) return;
    setSubmitting(true);
    refineErr.clearError();
    try {
      // Re-running the agent means re-reading the folder, same as publish.
      if (!(await ensureFolderServed(run))) return; // user cancelled the re-pick
      await submit({ runId: run._id, text: trimmed });
      setText('');
    } catch (err) {
      refineErr.handleError(err, 'Refinement failed');
    } finally {
      setSubmitting(false);
    }
  };
  const pending = submitting || run.pendingFolderDispatch?.kind === 'refine';
  return (
    <Card
      as="section"
      tone="raised"
      title="Ask for a change"
      meta={pending ? 'Submitting…' : "It'll re-run with your instruction"}
    >
      <Composer
        inset
        label="Refine"
        sendLabel="Refine"
        value={text}
        onChange={setText}
        onSubmit={() => {
          void go();
        }}
        submitting={pending}
        disabled={run.pendingFolderDispatch !== undefined}
        error={refineErr.error ? `${refineErr.error.title}: ${refineErr.error.message}` : null}
        placeholder={'Ask the agent to adjust the config or curate components differently, e.g. "Exclude the Skeleton component, I don\'t use it."'}
      />
    </Card>
  );
}

function CancelButton({ run }: { run: Run }) {
  const cancel = useMutation(api.designSystemImports.cancel);
  const [busy, setBusy] = useState(false);
  const cancelErr = useErrorState();
  const click = async () => {
    const question = run.codingAgent
      ? `Cancel this import? ${run.codingAgent.name} stops the next time it checks in.`
      : 'Cancel this import? The agent stops after its current step.';
    if (!confirm(question)) {
      return;
    }
    setBusy(true);
    cancelErr.clearError();
    try {
      await cancel({ runId: run._id });
    } catch (err) {
      cancelErr.handleError(err, 'Cancel failed');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Stack align="end" gap={1.5}>
      <Button size="sm" onClick={click} disabled={busy}>
        {busy ? 'Cancelling…' : 'Cancel'}
      </Button>
      {cancelErr.error && (
        <Stack maxWidth={360}>
          <ErrorBanner error={cancelErr.error} onDismiss={cancelErr.clearError} compact />
        </Stack>
      )}
    </Stack>
  );
}
