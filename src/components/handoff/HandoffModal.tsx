import React from 'react';
import { useAction, useQuery } from '../../../server/runtime/react';
import { Link } from '@tanstack/react-router';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import { useProject } from '../../store/ProjectContext';
import { handoffTransitionLines } from './handoffTransitions';
import { useErrorState } from '../../hooks/useErrorState';
import { translateLocalError } from '../../utils/errorMessages';
import { folderImportPlace, resolveDesignSystemFolder } from '../../lib/folderImport';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { DEFAULT_ASSETS_FOLDER, normaliseAssetsFolder } from '../../../backend/lib/handoffImages';
import {
  canManageLocalMachine,
  cancelLocalAgentImport,
  getChangeRequestCliStatus,
  getLocalAgentImport,
  pickImportFolder,
  startLocalAgentImport,
  type ChangeRequestCliStatus,
  type ChangeRequestHost,
  type LocalAgentRunSnapshot,
  type McpClientStatus,
} from '../../lib/localMachine';
import { McpCodingAgentsCard } from '../account/McpCodingAgentsCard';
import { ServerAgentKeyNotice } from '../account/ServerAgentKeyNotice';
import { useAnthropicKeyReady } from '../account/useAnthropicKeyReady';
import { ErrorBanner } from '../ErrorBanner';
import { LocalAgentImportRunBody } from '../firstUse/LocalAgentImportRunBody';
import { RepoField, type GitSourceValue, type RepoFieldProvider } from '../outbound/RepoField';
import { OutboundModalShell } from '../outbound/OutboundModalShell';
import { NotionPagePicker } from '../proposal/NotionPagePicker';
import {
  artifactOf,
  KIND_CTA,
  KIND_FOOTER_NOTE,
  KIND_SUBTITLE,
  KIND_TITLE,
  scopeConflict,
  type HandoffKind,
  type HandoffScope,
} from './destinations';
import { HandoffWriteBackReview } from './HandoffWriteBackReview';
import {
  clearRememberedFolder,
  compactFolderPath,
  folderBasename,
  readRememberedFolder,
  saveRememberedFolder,
} from './rememberedFolder';
import { useHandoffRun } from './useHandoffRun';
import { useFolderTarget } from './useFolderTarget';
import {
  Button,
  Callout,
  Checkbox,
  CopyField,
  Disclosure,
  Field,
  FieldLabel,
  Icon,
  Input,
  Row,
  SegmentedControl,
  Select,
  Stack,
  Text,
  Textarea,
  TextLink,
} from '../../ui';

// One destination's handoff form. The destination itself was already chosen in
// the popover, so nothing in this modal's header can change while you're in it,
// which is why the picker moved out. (ProposeModal's subtitle was a four-way
// ternary on its own destination radio; clicking a radio reflowed the header.
// Same bug the import flows fixed in a387ce5.)
//
// What's left is the two questions a run needs: what to hand off, and which repo
// to ground it in.

export const HandoffModal: React.FC<{
  workspaceId: Id<'workspaces'>;
  /** Absent for a collective component handoff, which has no source project. */
  projectId?: string;
  kind: HandoffKind;
  /** Initial scope chosen in the popover; project/frame scopes can be switched in-modal. */
  scope: HandoffScope;
  onClose: () => void;
}> = ({ workspaceId, projectId, kind, scope: initialScope, onClose }) => {
  const { projects, selectedStateIds: canvasSelectedStateIds, activeStateId } = useProject();
  const project = projects.find((p) => p.id === projectId);
  const [activeScope, setActiveScope] = React.useState<HandoffScope>(initialScope);

  const selectableFrameIds = React.useMemo(() => {
    if (initialScope.kind === 'states' && initialScope.ids.length > 0) {
      return initialScope.ids;
    }
    if (canvasSelectedStateIds.length > 0) {
      return canvasSelectedStateIds;
    }
    if (activeStateId && project?.states.some((s) => s.id === activeStateId)) {
      return [activeStateId];
    }
    return [];
  }, [initialScope, canvasSelectedStateIds, activeStateId, project]);

  const statesScopeCandidate: HandoffScope | null = React.useMemo(
    () => (selectableFrameIds.length > 0 ? { kind: 'states', ids: selectableFrameIds } : null),
    [selectableFrameIds],
  );
  const statesScopeConflict = statesScopeCandidate ? scopeConflict(kind, statesScopeCandidate) : null;
  const canSwitchScope = initialScope.kind !== 'components' && !!project;

  // Folder-served design systems write into the user's working tree via the
  // daemon relay. Collective handoffs name their design system directly since
  // they have no single source project.
  const scopedDesignSystemId =
    activeScope.kind === 'components' ? activeScope.designSystemId : project?.designSystemId;
  const folderTarget = useFolderTarget(workspaceId, scopedDesignSystemId);
  const folderDesignSystemId = folderTarget?.id;
  const { run, submitting, error, clearError, agentRoute } = useHandoffRun({
    workspaceId,
    projectId,
    folderDesignSystemId,
  });

  const writesCode = artifactOf(kind) === 'code';

  // `local-folder` writes into the user's working tree (no repo, PR, or base
  // branch; `create` ignores `targetRepo`). Derived from the chosen destination
  // rather than the design system, since folder-served systems can also open PRs.
  const isLocalWrite = kind === 'local-folder';
  const localLabel = folderTarget?.label ?? 'your local folder';

  // The popover already ruled out an impossible scope by greying the row. This
  // is the second check, and it explains itself if it ever fires.
  const conflict = scopeConflict(kind, activeScope);

  // What will be handed off, in words.
  const frameName = (id: string) => project?.states.find((s) => s.id === id)?.name || id;
  const scopeSummary =
    activeScope.kind === 'components'
      ? `Every pending edit — ${activeScope.componentCount} component${
          activeScope.componentCount === 1 ? '' : 's'
        }${writesCode ? ', as one change to their real source files' : ', as one plan'}`
      : activeScope.kind === 'project'
      ? `${project?.name || 'This project'} — ${project?.states.length ?? 0} frame${
          (project?.states.length ?? 0) === 1 ? '' : 's'
        }${writesCode ? ' + transitions, assembled into a route' : ' + transitions'}`
      : activeScope.ids.length === 1
        ? `${frameName(activeScope.ids[0])} — one frame${writesCode ? ', as a single component file' : ''}`
        : `${activeScope.ids.length} selected frames + the transitions between them`;

  const [repo, setRepo] = React.useState('');
  const [gitSource, setGitSource] = React.useState<GitSourceValue | null>(null);
  const [ref, setRef] = React.useState('');
  const [brief, setBrief] = React.useState('');
  const [ghReady, setGhReady] = React.useState(false);
  const [verifyCommand, setVerifyCommand] = React.useState('');
  const [allowDeps, setAllowDeps] = React.useState(false);
  const [showOptions, setShowOptions] = React.useState(false);

  // Images on the canvas are copied into the repository when the handoff writes
  // code. The folder comes from statecraft.yaml (`handoff.assetsFolder`) and,
  // when that does not set one, from this field.
  const handoffAssets = useQuery(
    api.projectImages.handoffAssets,
    writesCode && projectId && activeScope.kind !== 'components' && !projectId.startsWith('p-pending-')
      ? { projectId }
      : 'skip',
  );
  const asksAssetsFolder = !!handoffAssets?.hasImages && !handoffAssets.configuredFolder;
  const [assetsFolder, setAssetsFolder] = React.useState(DEFAULT_ASSETS_FOLDER);
  const chosenAssetsFolder = asksAssetsFolder ? normaliseAssetsFolder(assetsFolder) : null;
  const assetsFolderInvalid = asksAssetsFolder && chosenAssetsFolder === null;

  const workspaces = useQuery(api.workspaces.list);
  const workspaceRef =
    workspaces?.find((w) => w._id === workspaceId)?.slug ?? workspaceId;
  const localMachine = canManageLocalMachine();
  const { ready: keyReady } = useAnthropicKeyReady();
  // In Local mode, a pull request or merge request can come from the user's own
  // checkout: the coding agent commits to a new branch, pushes with the user's
  // git credentials, and opens the request with `gh` or `glab`. A team server
  // keeps the worker, which pushes with a token stored in Statecraft.
  const changeRequestHost: ChangeRequestHost | null =
    !runtimeConfig().localMode
      ? null
      : kind === 'pull-request'
        ? 'github'
        : kind === 'merge-request'
          ? 'gitlab'
          : null;
  const requestName = kind === 'merge-request' ? 'merge request' : 'pull request';
  const supportsCodingAgent =
    localMachine &&
    (kind === 'local-folder' || kind === 'markdown' || changeRequestHost !== null);
  // A pull request or merge request could always go to the worker, which uses
  // the coding agent for its model work when there is no key. It stays on offer.
  const canUseWorker =
    (keyReady || changeRequestHost !== null) &&
    (kind !== 'local-folder' || !!folderDesignSystemId);
  const [runnerMode, setRunnerMode] = React.useState<'agent' | 'worker'>('agent');
  const useCodingAgent =
    supportsCodingAgent && (runnerMode === 'agent' || !canUseWorker);

  const [groundInFolder, setGroundInFolder] = React.useState(true);
  const [busyClientId, setBusyClientId] = React.useState<string | null>(null);
  const [agentRun, setAgentRun] = React.useState<LocalAgentRunSnapshot | null>(null);
  const [copiedPlan, setCopiedPlan] = React.useState(false);
  const agentErr = useErrorState();

  const folderKeys = React.useMemo(
    () => ({
      designSystemId: scopedDesignSystemId,
      projectId,
      workspaceId,
    }),
    [scopedDesignSystemId, projectId, workspaceId],
  );
  const [rememberedFolder, setRememberedFolder] = React.useState<string | null>(() =>
    readRememberedFolder(folderKeys),
  );
  const [folderCleared, setFolderCleared] = React.useState(false);

  React.useEffect(() => {
    if (!localMachine || !scopedDesignSystemId || rememberedFolder || folderCleared) return;
    let cancelled = false;
    void resolveDesignSystemFolder(scopedDesignSystemId)
      .then((binding) => {
        if (!cancelled && binding?.root) {
          setRememberedFolder(binding.root);
        }
      })
      .catch(() => {
        // Ignore resolution failures; user can still pick a folder manually.
      });
    return () => {
      cancelled = true;
    };
  }, [localMachine, scopedDesignSystemId, rememberedFolder, folderCleared]);

  const handleChangeRememberedFolder = async () => {
    agentErr.clearError();
    try {
      const picked = await pickImportFolder();
      if (!picked) return;
      saveRememberedFolder(picked, folderKeys);
      setRememberedFolder(picked);
      setFolderCleared(false);
    } catch (e) {
      agentErr.setError(translateLocalError(e, 'Could not choose folder'));
    }
  };

  const handleClearRememberedFolder = () => {
    clearRememberedFolder(folderKeys);
    setRememberedFolder(null);
    setFolderCleared(true);
  };

  // Whether `gh` or `glab` can open the request. Without it, the agent pushes
  // the branch and the user opens the request.
  const [cliCheck, setCliCheck] = React.useState<
    | { state: 'checking' }
    | { state: 'done'; status: ChangeRequestCliStatus }
    | { state: 'failed' }
  >({ state: 'checking' });
  const checksCli = useCodingAgent && changeRequestHost !== null;
  const checkCli = React.useCallback(() => {
    if (!changeRequestHost) return () => undefined;
    let cancelled = false;
    setCliCheck({ state: 'checking' });
    getChangeRequestCliStatus(changeRequestHost)
      .then((status) => {
        if (!cancelled) setCliCheck({ state: 'done', status });
      })
      .catch(() => {
        if (!cancelled) setCliCheck({ state: 'failed' });
      });
    return () => {
      cancelled = true;
    };
  }, [changeRequestHost]);
  React.useEffect(() => (checksCli ? checkCli() : undefined), [checksCli, checkCli]);
  const cliReady =
    cliCheck.state === 'done' && cliCheck.status.installed && cliCheck.status.signedIn;

  const selectedStateIds = React.useMemo(
    () => (activeScope.kind === 'states' ? activeScope.ids : undefined),
    [activeScope],
  );

  const buildAgentTask = React.useCallback(
    () => ({
      kind: (kind === 'local-folder' || changeRequestHost ? 'handoff_code' : 'handoff_plan') as
        | 'handoff_code'
        | 'handoff_plan',
      projectId: activeScope.kind === 'components' ? undefined : projectId,
      designSystemId:
        activeScope.kind === 'components' ? activeScope.designSystemId : scopedDesignSystemId,
      selectedStateIds,
      prompt: brief.trim() || undefined,
      changeRequest: changeRequestHost
        ? {
            host: changeRequestHost,
            baseBranch: ref.trim() || undefined,
            openRequest: cliReady,
          }
        : undefined,
      assetsFolder:
        kind === 'local-folder' || changeRequestHost ? chosenAssetsFolder ?? undefined : undefined,
      // Blank means install.verifyCommand from statecraft.yaml.
      verifyCommand:
        kind === 'local-folder' || changeRequestHost ? verifyCommand.trim() || undefined : undefined,
      // The agent builds only these, so it does not add navigation the
      // journey does not have.
      transitions:
        activeScope.kind !== 'components' && project
          ? handoffTransitionLines(project, selectedStateIds)
          : undefined,
    }),
    [
      activeScope,
      brief,
      project,
      chosenAssetsFolder,
      changeRequestHost,
      cliReady,
      kind,
      projectId,
      ref,
      scopedDesignSystemId,
      selectedStateIds,
      verifyCommand,
    ],
  );

  const startAgentHandoff = async (clientId: string, folder: string | null) => {
    agentErr.clearError();
    setBusyClientId(clientId);
    setCopiedPlan(false);
    try {
      const snap = await startLocalAgentImport({
        client: clientId,
        folder,
        workspaceRef,
        task: buildAgentTask(),
      });
      if (folder) {
        saveRememberedFolder(folder, folderKeys);
        setRememberedFolder(folder);
        setFolderCleared(false);
      }
      setAgentRun(snap);
    } catch (e) {
      agentErr.setError(translateLocalError(e, 'Could not start coding agent'));
    } finally {
      setBusyClientId(null);
    }
  };

  const handleLaunchCodingAgent = async (client: McpClientStatus) => {
    const needsFolder = kind === 'local-folder' || changeRequestHost !== null || groundInFolder;
    if (!needsFolder) {
      await startAgentHandoff(client.id, null);
      return;
    }
    agentErr.clearError();
    setBusyClientId(client.id);
    setCopiedPlan(false);
    try {
      if (rememberedFolder) {
        try {
          const snap = await startLocalAgentImport({
            client: client.id,
            folder: rememberedFolder,
            workspaceRef,
            task: buildAgentTask(),
          });
          saveRememberedFolder(rememberedFolder, folderKeys);
          setAgentRun(snap);
          setBusyClientId(null);
          return;
        } catch (err) {
          if (!String(err).includes('NEEDS_REPICK')) {
            throw err;
          }
          // Ad-hoc remembered folder needs re-authorization after desktop restart.
        }
      }
      const folder = await pickImportFolder();
      if (!folder) {
        setBusyClientId(null);
        return;
      }
      saveRememberedFolder(folder, folderKeys);
      setRememberedFolder(folder);
      setFolderCleared(false);
      await startAgentHandoff(client.id, folder);
    } catch (e) {
      agentErr.setError(translateLocalError(e, 'Could not start coding agent'));
      setBusyClientId(null);
    }
  };

  const handleCopyMarkdownPlan = async (markdown: string) => {
    try {
      await navigator.clipboard.writeText(markdown);
      setCopiedPlan(true);
    } catch {
      // Clipboard API unavailable; textarea remains selectable.
    }
  };

  const handleDownloadMarkdownPlan = (markdown: string) => {
    const base =
      activeScope.kind === 'components'
        ? 'component-edits-plan'
        : (project?.slug || project?.name || 'handoff-plan')
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-')
            .replace(/^-|-$/g, '') || 'handoff-plan';
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${base}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  // Linear needs a connected account (the popover already blocked the row if
  // not) plus a team to file into.
  const listLinearTeams = useAction(api.integrations.listLinearTeams);
  const [teams, setTeams] = React.useState<Array<{ id: string; name: string }> | null>(null);
  const [teamsLoading, setTeamsLoading] = React.useState(false);
  const [teamId, setTeamId] = React.useState('');
  React.useEffect(() => {
    if (kind !== 'linear' || teams !== null || teamsLoading) return;
    setTeamsLoading(true);
    listLinearTeams()
      .then((res) => {
        setTeams(res.teams);
        setTeamId((prev) => prev || res.teams[0]?.id || '');
      })
      .catch(() => setTeams([]))
      .finally(() => setTeamsLoading(false));
  }, [kind, teams, teamsLoading, listLinearTeams]);

  // Notion: the parent page to create under.
  const [parentId, setParentId] = React.useState('');

  // Write destinations (PR, MR, repo issue) require GitHub or GitLab's REST
  // API; read-only plans (Linear/Notion/Markdown) only clone to ground, so any
  // readable host works. `local-folder` renders no `RepoField` and falls through.
  const allowedHosts = React.useMemo<RepoFieldProvider[]>(() => {
    if (kind === 'merge-request') return ['gitlab'];
    if (kind === 'pull-request') return ['github'];
    // `github-issue` is a historical wire name. The kind means "the repo's own
    // issue tracker", and GitLab has one. It writes an issue, so it stays on the
    // two hosts with a REST API; `GitWriteApi` handles both dialects.
    if (kind === 'github-issue') return ['github', 'gitlab'];
    // Pure plans (linear / notion / markdown): read-only grounding, any host.
    return ['github', 'gitlab', 'generic'];
  }, [kind]);

  // A GitLab path may nest, so the two-segment shape only applies to GitHub.
  const repoValid = gitSource ? true : /^[^/\s]+\/[^/\s]+$/.test(repo.trim());
  const coordsReady = kind === 'linear' ? !!teamId : kind === 'notion' ? !!parentId : true;
  const workerNeedsKey = !agentRoute.loading && agentRoute.route === 'needsKey';
  const workerMcpPrompt =
    activeScope.kind === 'components'
      ? `${writesCode ? 'Implement' : 'Write an implementation plan for'} pending component edits on Statecraft designSystemId ${activeScope.designSystemId}`
      : projectId
        ? `${writesCode ? 'Implement' : 'Write an implementation plan for'} Statecraft project ${projectId}`
        : undefined;
  const canSubmit =
    // A local write needs the folder resolved, not merely chosen: the relay is
    // started from `folderDesignSystemId`, so submitting before the lookup lands
    // would queue a run with nothing at the other end. The same value used to
    // decide this path, so the two could not disagree. Now that the destination
    // decides, the button waits for the id.
    ((isLocalWrite && !!folderDesignSystemId) || (repoValid && ghReady)) &&
    coordsReady &&
    !conflict &&
    !assetsFolderInvalid &&
    !agentRoute.loading &&
    !workerNeedsKey &&
    !submitting;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    void run(
      kind,
      {
        repo,
        gitSource,
        ref,
        brief: brief.trim() || undefined,
        teamId: kind === 'linear' ? teamId : undefined,
        parentId: kind === 'notion' ? parentId : undefined,
        verifyCommand: writesCode ? verifyCommand : undefined,
        allowDependencyChanges: writesCode ? allowDeps : undefined,
        assetsFolder: writesCode ? chosenAssetsFolder ?? undefined : undefined,
      },
      activeScope,
    );
  };

  const needsFolderForAgent =
    kind === 'local-folder' || changeRequestHost !== null || groundInFolder;
  const rememberedBasename = rememberedFolder ? folderBasename(rememberedFolder) : null;

  return (
    <OutboundModalShell
      // Straight map reads. This copy was once four `isLocalWrite ? … :`
      // ternaries, because "write to this Mac" wasn't a destination and had
      // nowhere else to live, so the maps promised a pull request and every
      // consumer had to remember to override them. It is a destination now, and
      // the strings moved to `destinations.ts` with the rest.
      title={kind === 'local-folder' ? `Hand off to ${folderImportPlace()}` : KIND_TITLE[kind]}
      subtitle={KIND_SUBTITLE[kind]}
      onClose={onClose}
      footerNote={
        useCodingAgent
          ? kind === 'local-folder'
            ? `Your coding agent works on a copy of the folder on ${folderImportPlace()}. Statecraft shows you its changes and writes them to your folder only if you approve.`
            : changeRequestHost
              ? `Runs your coding agent on ${folderImportPlace()}. It commits to a new branch and pushes it with your own git credentials.`
              : 'Runs locally with your coding agent via Statecraft MCP — no extra LLM API key required.'
          : kind === 'local-folder'
            ? `Writes into your working tree on ${folderImportPlace()}. Nothing is committed, and your existing files are backed up first.`
            : KIND_FOOTER_NOTE[kind]
      }
      footer={
        useCodingAgent ? (
          <Button onClick={onClose}>
            {agentRun?.state === 'succeeded' ? 'Done' : 'Close'}
          </Button>
        ) : (
          <>
            <Button onClick={onClose} disabled={submitting}>
              Cancel
            </Button>
            <Button type="submit" form="handoff-form" variant="primary" disabled={!canSubmit}>
              {submitting ? 'Starting…' : KIND_CTA[kind]}
            </Button>
          </>
        )
      }
    >
      {useCodingAgent && agentRun ? (
        <Stack gap={4}>
          <LocalAgentImportRunBody
            initialSnapshot={agentRun}
            pollRun={getLocalAgentImport}
            cancelRun={cancelLocalAgentImport}
            onSnapshotChange={setAgentRun}
            onBack={() => setAgentRun(null)}
            backLabel={
              kind === 'markdown' && !groundInFolder
                ? 'Edit settings'
                : 'Choose another folder'
            }
            onRetry={(clientId, folder) =>
              void startAgentHandoff(
                clientId,
                kind === 'markdown' && !groundInFolder ? null : folder,
              )
            }
            succeededStatusText={
              kind === 'markdown'
                ? 'Markdown implementation plan ready below.'
                : changeRequestHost
                  ? cliReady
                    ? `The agent's summary below has the branch and the ${requestName} link.`
                    : `The agent's summary below has the branch. Open the ${requestName} from it.`
                  : 'Check the changes in your editor or with git diff.'
            }
            succeededActions={
              kind === 'markdown' && agentRun.resultText ? (
                <Row gap={2}>
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => void handleCopyMarkdownPlan(agentRun.resultText!)}
                  >
                    {copiedPlan ? 'Copied Markdown' : 'Copy Markdown'}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => handleDownloadMarkdownPlan(agentRun.resultText!)}
                  >
                    Download .md
                  </Button>
                </Row>
              ) : undefined
            }
          />
          {agentRun.state === 'running' && agentRun.writeBack ? (
            <HandoffWriteBackReview
              key={agentRun.runId}
              run={agentRun}
              writeBack={agentRun.writeBack}
            />
          ) : null}
          {kind === 'markdown' &&
          agentRun.state === 'succeeded' &&
          agentRun.resultText ? (
            <Field label="Implementation plan (Markdown)">
              <Textarea
                onPanel
                readOnly
                rows={10}
                value={agentRun.resultText}
              />
            </Field>
          ) : null}
          {changeRequestHost &&
          agentRun.state === 'succeeded' &&
          agentRun.resultText ? (
            <Field label="Agent summary">
              <Textarea onPanel readOnly rows={8} value={agentRun.resultText} />
            </Field>
          ) : null}
        </Stack>
      ) : useCodingAgent ? (
        <Stack gap={4}>
          {supportsCodingAgent && canUseWorker ? (
            <SegmentedControl
              label="Runner"
              value={runnerMode}
              onChange={setRunnerMode}
              options={[
                { value: 'agent', label: 'Coding agent (local)' },
                { value: 'worker', label: 'Built-in worker' },
              ]}
            />
          ) : null}

          <HandoffScopeField
            canSwitch={canSwitchScope}
            activeScope={activeScope}
            projectFrameCount={project?.states.length ?? 0}
            selectableFrameIds={selectableFrameIds}
            statesScopeConflict={statesScopeConflict}
            scopeSummary={scopeSummary}
            conflict={conflict}
            onChange={setActiveScope}
          />

          <Field
            label={
              <>
                Context for the agent <Text weight="regular">(optional)</Text>
              </>
            }
            hint={
              <>
                What these frames represent — {writesCode ? 'the change to implement' : 'the change to plan'},
                what already exists in the repo, or files not to touch.
              </>
            }
          >
            <Textarea
              onPanel
              value={brief}
              onChange={(e) => setBrief(e.target.value)}
              maxLength={4000}
              rows={3}
              placeholder="e.g. Update the existing OrderCard component and checkout route."
            />
          </Field>

          {asksAssetsFolder ? (
            <AssetsFolderField
              value={assetsFolder}
              onChange={setAssetsFolder}
              invalid={assetsFolderInvalid}
            />
          ) : null}

          {kind === 'markdown' ? (
            <Checkbox
              checked={groundInFolder}
              onChange={(e) => setGroundInFolder(e.target.checked)}
              label="Ground plan in a local repository folder (read-only)"
            />
          ) : null}

          {changeRequestHost ? (
            <>
              <Field
                label={
                  <>
                    Base branch <Text weight="regular">(optional)</Text>
                  </>
                }
                hint={`The ${requestName} targets this branch. Leave it blank to use the default branch. The new branch starts from the commit checked out in the folder you choose.`}
              >
                <Input
                  type="text"
                  onPanel
                  value={ref}
                  onChange={(e) => setRef(e.target.value)}
                  placeholder="main"
                />
              </Field>
              <ChangeRequestCliNotice
                check={cliCheck}
                host={changeRequestHost}
                requestName={requestName}
                onCheckAgain={checkCli}
              />
            </>
          ) : null}

          {agentErr.error ? (
            <ErrorBanner
              error={agentErr.error}
              onDismiss={agentErr.clearError}
              compact
            />
          ) : null}

          {needsFolderForAgent && rememberedFolder ? (
            <Stack gap={1.5}>
              <FieldLabel>Target folder</FieldLabel>
              <Row gap={2} align="center" justify="between">
                <Row gap={1.5} align="center">
                  <Icon name="folder" size={14} tone="secondary" />
                  <Text as="code" mono size="xs" truncate>
                    {compactFolderPath(rememberedFolder)}
                  </Text>
                </Row>
                <Row gap={1}>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void handleChangeRememberedFolder()}
                    disabled={busyClientId !== null}
                  >
                    Change…
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={handleClearRememberedFolder}
                    disabled={busyClientId !== null}
                  >
                    Clear
                  </Button>
                </Row>
              </Row>
            </Stack>
          ) : null}

          <McpCodingAgentsCard
            onPickAndRun={(client) => void handleLaunchCodingAgent(client)}
            busyClientId={busyClientId}
            disabled={
              !!conflict ||
              (writesCode && assetsFolderInvalid) ||
              (changeRequestHost !== null && cliCheck.state === 'checking')
            }
            runActionLabel={
              kind === 'local-folder'
                ? rememberedBasename
                  ? `Apply to ${rememberedBasename}`
                  : 'Choose folder & apply…'
                : changeRequestHost
                  ? rememberedBasename
                    ? `Run in ${rememberedBasename}`
                    : 'Choose folder…'
                  : groundInFolder
                    ? rememberedBasename
                      ? `Plan in ${rememberedBasename}`
                      : 'Choose folder & plan…'
                    : 'Generate plan'
            }
            busyActionLabel={
              !needsFolderForAgent || rememberedFolder
                ? 'Starting…'
                : 'Choosing folder…'
            }
          />

          <Disclosure summary="Already working in an open terminal or another MCP client?">
            <Stack gap={2} paddingTop={2}>
              <CopyField
                size="sm"
                label="Ask your coding agent"
                value={
                  (activeScope.kind === 'components'
                    ? `${kind === 'local-folder' || changeRequestHost ? 'Implement' : 'Write an implementation plan for'} pending component edits on Statecraft designSystemId ${activeScope.designSystemId}`
                    : `${kind === 'local-folder' || changeRequestHost ? 'Implement' : 'Write an implementation plan for'} Statecraft project ${projectId}`) +
                  (changeRequestHost
                    ? `, then commit it to a new branch, push it and open a ${requestName}`
                    : '')
                }
              />
            </Stack>
          </Disclosure>
        </Stack>
      ) : (
      <Stack as="form" id="handoff-form" onSubmit={handleSubmit} gap={4}>
        {workerNeedsKey ? (
          <ServerAgentKeyNotice
            featureLabel={writesCode ? 'opening a change request' : 'generating and publishing a plan'}
            desktopPath={window.location.pathname}
            mcpPrompt={workerMcpPrompt}
          />
        ) : null}
        {supportsCodingAgent && canUseWorker ? (
          <SegmentedControl
            label="Runner"
            value={runnerMode}
            onChange={setRunnerMode}
            options={[
              { value: 'agent', label: 'Coding agent (local)' },
              { value: 'worker', label: 'Built-in worker' },
            ]}
          />
        ) : null}
        <HandoffScopeField
          canSwitch={canSwitchScope}
          activeScope={activeScope}
          projectFrameCount={project?.states.length ?? 0}
          selectableFrameIds={selectableFrameIds}
          statesScopeConflict={statesScopeConflict}
          scopeSummary={scopeSummary}
          conflict={conflict}
          onChange={setActiveScope}
        />

        {/* Optional shaping — what the frames *are*, so the agent doesn't guess
            (an update to an existing component reads a lot like a new page). */}
        <Field
          label={
            <>
              Context for the agent <Text weight="regular">(optional)</Text>
            </>
          }
          hint={
            <>
              What these frames are — {writesCode ? 'the change to make' : 'the change to plan'},
              what already exists in the repo, anything the agent shouldn't touch.
            </>
          }
        >
          <Textarea
            onPanel
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
            maxLength={4000}
            rows={3}
            placeholder="e.g. These frames update the existing OrderCard component — a restyle, not a new page."
          />
        </Field>

        {kind === 'linear' && (
          <Field
            label="Linear team"
            hint={
              teams?.length === 0 ? (
                <>
                  No teams came back from Linear. Check the connection under{' '}
                  <TextLink asChild>
                    <Link to="/account/integrations">Account → Integrations</Link>
                  </TextLink>
                  .
                </>
              ) : undefined
            }
          >
            <Select
              onPanel
              value={teamId}
              onChange={(e) => setTeamId(e.target.value)}
              disabled={teamsLoading || teams === null}
            >
              {teamsLoading || teams === null ? (
                <option value="">Loading teams…</option>
              ) : teams.length === 0 ? (
                <option value="">No teams found</option>
              ) : (
                teams.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))
              )}
            </Select>
          </Field>
        )}

        {kind === 'notion' && <NotionPagePicker value={parentId} onChange={(id) => setParentId(id)} />}

        {isLocalWrite ? (
          <Stack gap={1.5}>
            <FieldLabel>Where this lands</FieldLabel>
            <Text as="p" size="sm" tone="secondary" lineHeight="normal">
              Straight into <strong>{localLabel}</strong> on {folderImportPlace()}. This design
              system is served from a folder, so there&rsquo;s no repository to open a pull
              request against. You&rsquo;ll be asked to confirm the exact files before anything is
              written, nothing is committed, and your existing files are backed up first —
              review it with <code>git diff</code>.
            </Text>
          </Stack>
        ) : (
          <>
            <Stack gap={1.5}>
              <RepoField
                allowed={allowedHosts}
                value={repo}
                onChange={setRepo}
                gitSource={gitSource}
                onGitSourceChange={setGitSource}
                onReadyChange={setGhReady}
              />
              {!writesCode && (
                <Text size="xs" tone="secondary" lineHeight="normal">
                  The repo is read only to ground the plan in your real code — nothing is written
                  to it.
                </Text>
              )}
            </Stack>

            <Field label={writesCode ? 'Base branch (the PR targets this)' : 'Branch or ref'}>
              <Input
                type="text"
                onPanel
                value={ref}
                onChange={(e) => setRef(e.target.value)}
                placeholder={writesCode ? 'main' : '(default branch)'}
              />
            </Field>
          </>
        )}

        {writesCode && asksAssetsFolder ? (
          <AssetsFolderField
            value={assetsFolder}
            onChange={setAssetsFolder}
            invalid={assetsFolderInvalid}
          />
        ) : null}

        {writesCode && (
          <Disclosure summary="Options" open={showOptions} onOpenChange={setShowOptions}>
            <Stack gap={3}>
              <Field
                label="Verify command"
                hint="Leave blank to use install.verifyCommand from statecraft.yaml. If neither is set, the change is not checked."
              >
                <Input
                  type="text"
                  onPanel
                  value={verifyCommand}
                  onChange={(e) => setVerifyCommand(e.target.value)}
                  placeholder="pnpm run typecheck"
                />
              </Field>
              <Checkbox
                checked={allowDeps}
                onChange={(e) => setAllowDeps(e.target.checked)}
                label="Allow the agent to edit package.json / lockfiles (off by default)"
              />
            </Stack>
          </Disclosure>
        )}

        {error ? <ErrorBanner error={error} onDismiss={clearError} compact /> : null}
      </Stack>
      )}
    </OutboundModalShell>
  );
};

/** The repository folder the design's images are copied into. */
function AssetsFolderField({
  value,
  onChange,
  invalid,
}: {
  value: string;
  onChange: (value: string) => void;
  invalid: boolean;
}) {
  return (
    <Field
      label="Folder for images"
      hint={
        <>
          Statecraft copies this design&rsquo;s images into this folder in your repository. To
          set the folder for every handoff, add <code>handoff.assetsFolder</code> to{' '}
          <code>statecraft.yaml</code>.
        </>
      }
      error={
        invalid
          ? `Enter a folder inside the repository, for example ${DEFAULT_ASSETS_FOLDER}`
          : undefined
      }
    >
      <Input
        type="text"
        onPanel
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={DEFAULT_ASSETS_FOLDER}
      />
    </Field>
  );
}

/**
 * Whether `gh` or `glab` can open the request, and the command that fixes it
 * when it cannot. Without the tool, the agent pushes the branch only.
 */
function ChangeRequestCliNotice({
  check,
  host,
  requestName,
  onCheckAgain,
}: {
  check:
    | { state: 'checking' }
    | { state: 'done'; status: ChangeRequestCliStatus }
    | { state: 'failed' };
  host: ChangeRequestHost;
  requestName: string;
  onCheckAgain: () => void;
}) {
  const tool = host === 'github' ? 'gh' : 'glab';
  const toolName = host === 'github' ? 'The GitHub CLI (gh)' : 'The GitLab CLI (glab)';
  const pushOnly = `Without it, the agent pushes the branch and you open the ${requestName} yourself.`;

  if (check.state === 'checking') {
    return <Text size="xs" tone="secondary">Checking {tool}…</Text>;
  }
  const status = check.state === 'done' ? check.status : null;
  if (status?.installed && status.signedIn) {
    return (
      <Text size="xs" tone="secondary" lineHeight="normal">
        The agent opens the {requestName} with {tool}.
      </Text>
    );
  }

  const checkAgain = (
    <Button size="sm" variant="secondary" onClick={onCheckAgain}>
      Check again
    </Button>
  );
  if (!status) {
    return (
      <Callout
        tone="warning"
        size="sm"
        title={`Statecraft could not check ${tool}`}
        note={pushOnly}
        actions={checkAgain}
      />
    );
  }
  return (
    <Callout
      tone="warning"
      size="sm"
      title={status.installed ? `${toolName} is not signed in` : `${toolName} is not installed`}
      note={
        <Stack gap={2}>
          {status.fixCommand ? (
            <>
              <Text size="xs" lineHeight="normal">
                Run this command, then select Check again.
              </Text>
              <CopyField size="sm" label="Command" value={status.fixCommand} />
            </>
          ) : (
            <Text size="xs" lineHeight="normal">
              <TextLink href={status.installUrl} target="_blank" rel="noreferrer">
                Install {tool}
              </TextLink>
              , then select Check again.
            </Text>
          )}
          <Text size="xs" lineHeight="normal">{pushOnly}</Text>
        </Stack>
      }
      actions={checkAgain}
    />
  );
}

/** Scope selector allowing switching between whole project and selected frames in-modal. */
function HandoffScopeField({
  canSwitch,
  activeScope,
  projectFrameCount,
  selectableFrameIds,
  statesScopeConflict,
  scopeSummary,
  conflict,
  onChange,
}: {
  canSwitch: boolean;
  activeScope: HandoffScope;
  projectFrameCount: number;
  selectableFrameIds: string[];
  statesScopeConflict: string | null;
  scopeSummary: string;
  conflict: string | null;
  onChange: (next: HandoffScope) => void;
}) {
  const hasSelectableFrames = selectableFrameIds.length > 0;
  const statesDisabled = !hasSelectableFrames || !!statesScopeConflict;
  const currentKind = activeScope.kind === 'states' ? 'states' : 'project';

  const handleSegmentChange = (next: 'project' | 'states') => {
    if (next === 'project') {
      onChange({ kind: 'project' });
      return;
    }
    if (statesDisabled) return;
    onChange({ kind: 'states', ids: selectableFrameIds });
  };

  return (
    <Stack gap={1.5}>
      <FieldLabel>What to hand off</FieldLabel>
      {canSwitch ? (
        <SegmentedControl<'project' | 'states'>
          label="What to hand off"
          value={currentKind}
          onChange={handleSegmentChange}
          options={[
            {
              value: 'project',
              label: `Whole project (${projectFrameCount})`,
            },
            {
              value: 'states',
              label: hasSelectableFrames
                ? statesScopeConflict
                  ? `Selected frames (${selectableFrameIds.length} — unavailable)`
                  : `Selected frames (${selectableFrameIds.length})`
                : 'Selected frames (none selected)',
            },
          ]}
        />
      ) : null}
      <Text size="sm" tone="primary">
        {scopeSummary}
      </Text>
      {conflict ? (
        <Text size="xs" tone="warning">
          {conflict}
        </Text>
      ) : canSwitch && statesScopeConflict && currentKind === 'project' ? (
        <Text size="xs" tone="secondary">
          Selected frames unavailable: {statesScopeConflict}
        </Text>
      ) : null}
    </Stack>
  );
}
