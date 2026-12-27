import { useEffect, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useQuery } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import { ErrorBanner } from '../ErrorBanner';
import { useErrorState } from '../../hooks/useErrorState';
import { translateLocalError } from '../../utils/errorMessages';
import {
  buildMcpImportOneLiner,
  canManageLocalMachine,
  getLocalAgentImport,
  pickImportFolder,
  startLocalAgentImport,
  type LocalAgentRunSnapshot,
  type McpClientStatus,
} from '../../lib/localMachine';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { McpCodingAgentsCard } from '../account/McpCodingAgentsCard';
import {
  IMPORT_SOURCE_LABEL,
  importSourceTile,
  importSourceTrailing,
  useImportSources,
  type ImportSource,
} from '../git/importSources';
import { FirstUseShell } from './FirstUseShell';
import { LocalAgentImportRun } from './LocalAgentImportRun';
import { RepoUrlFields } from '../git/RepoUrlFields';
import { CodingAgentImportPanel } from '../imports/CodingAgentImportPanel';
import { EMPTY_REPO_URL, isRepoUrl } from '../git/repoUrl';
import {
  Button,
  CopyField,
  Disclosure,
  Divider,
  GroupedList,
  Stack,
  Text,
  TextLink,
} from '../../ui';
import { ChoiceRow } from '../../ui/FirstUse/FirstUse';

/**
 * First-use entry screen (`/w/$workspaceId/start`).
 *
 * In Local mode it asks for a folder on this computer first, and a repository
 * address is the alternative. Elsewhere it asks for the repository's address
 * first, and a folder is the fallback. On a local machine (`Statecraft.app` or
 * `statecraft local`), "Import" clones the repository to `~/.statecraft/repos/`
 * and runs the user's installed coding agent (`Claude Code` or `Codex`) on it
 * in-app, with its own sign-in. The agent writes the address into
 * `statecraft.yaml`, so a team server can fetch the repository and run its dev
 * server.
 *
 * The run lives in the desktop app or launcher, not in Backend, so its ID is
 * kept in localStorage. After a reload this screen finds the run again rather
 * than offering to start a second import.
 */
export function localRunKey(workspaceId: string): string {
  return `statecraft:firstUseLocalRun:${workspaceId}`;
}

function localRepoKey(workspaceId: string): string {
  return `statecraft:firstUseLocalRepo:${workspaceId}`;
}

function readStoredRepo(workspaceId: string): { url: string; branch: string | undefined } | undefined {
  try {
    const raw = localStorage.getItem(localRepoKey(workspaceId));
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as { url?: unknown; branch?: unknown };
    if (typeof parsed.url !== 'string' || !parsed.url) return undefined;
    return {
      url: parsed.url,
      branch: typeof parsed.branch === 'string' && parsed.branch ? parsed.branch : undefined,
    };
  } catch {
    return undefined;
  }
}

export function AddDesignSystem({
  workspaceId,
  onPickSource,
  onPickFolderKey,
  onRegisterManifest,
  onUsePlainHtml,
  onOpenProjects,
  onLocalRunActiveChange,
}: {
  workspaceId: Id<'workspaces'>;
  onPickSource: (source: ImportSource) => void;
  onPickFolderKey?: () => void;
  onRegisterManifest?: () => void;
  onUsePlainHtml: () => void;
  onOpenProjects?: () => void;
  onLocalRunActiveChange?: (active: boolean) => void;
}) {
  const localMachine = canManageLocalMachine();
  const localMode = runtimeConfig().localMode;
  const { rows } = useImportSources();
  const workspaces = useQuery(api.workspaces.list);

  const [busyClientId, setBusyClientId] = useState<string | null>(null);
  const [activeRun, setActiveRunState] = useState<LocalAgentRunSnapshot | null>(null);
  const [restoring, setRestoring] = useState(
    () => localMachine && localStorage.getItem(localRunKey(workspaceId)) !== null,
  );
  const { error, clearError, setError } = useErrorState();
  const [repo, setRepo] = useState(EMPTY_REPO_URL);
  const repoReady = isRepoUrl(repo.url);
  const repoArg = repoReady ? { url: repo.url.trim(), branch: repo.branch.trim() || undefined } : undefined;
  // Retrying a repository import fetches it again rather than reusing the folder.
  const [lastRepo, setLastRepoState] = useState<typeof repoArg>(() =>
    localMachine ? readStoredRepo(workspaceId) : undefined,
  );

  const setLastRepo = (target: typeof repoArg) => {
    try {
      if (target) localStorage.setItem(localRepoKey(workspaceId), JSON.stringify(target));
      else localStorage.removeItem(localRepoKey(workspaceId));
    } catch {
      // Ignore storage errors (private browsing / restricted storage).
    }
    setLastRepoState(target);
  };

  const setActiveRun = (snap: LocalAgentRunSnapshot | null) => {
    if (snap) {
      try {
        localStorage.setItem(localRunKey(workspaceId), snap.runId);
      } catch {
        // Ignore storage errors.
      }
      onLocalRunActiveChange?.(true);
    } else {
      try {
        localStorage.removeItem(localRunKey(workspaceId));
        localStorage.removeItem(localRepoKey(workspaceId));
      } catch {
        // Ignore storage errors.
      }
      setLastRepoState(undefined);
      onLocalRunActiveChange?.(false);
    }
    setActiveRunState(snap);
  };

  useEffect(() => {
    let runId: string | null = null;
    if (localMachine) {
      try {
        runId = localStorage.getItem(localRunKey(workspaceId));
      } catch {
        runId = null;
      }
    }
    if (!runId) {
      onLocalRunActiveChange?.(false);
      return;
    }
    let cancelled = false;
    getLocalAgentImport(runId)
      .then((snap) => {
        if (cancelled) return;
        // Gone (the app restarted), cancelled or finished: start again from
        // this screen. A finished import has published, so StartRoute will
        // already have moved on if its design system still exists.
        if (snap && (snap.state === 'running' || snap.state === 'launched_external')) {
          setActiveRunState(snap);
          onLocalRunActiveChange?.(true);
        } else if (snap && snap.state === 'failed') {
          setActiveRunState(snap);
          // Do not let a failed run block StartRoute from advancing if the user
          // completed the import via terminal MCP.
          onLocalRunActiveChange?.(false);
        } else {
          try {
            localStorage.removeItem(localRunKey(workspaceId));
            localStorage.removeItem(localRepoKey(workspaceId));
          } catch {
            // Ignore storage errors.
          }
          onLocalRunActiveChange?.(false);
        }
      })
      .catch(() => {
        try {
          localStorage.removeItem(localRunKey(workspaceId));
          localStorage.removeItem(localRepoKey(workspaceId));
        } catch {
          // Ignore storage errors.
        }
        if (!cancelled) onLocalRunActiveChange?.(false);
      })
      .finally(() => {
        if (!cancelled) setRestoring(false);
      });
    return () => {
      cancelled = true;
    };
  }, [localMachine, onLocalRunActiveChange, workspaceId]);

  const workspaceRef =
    workspaces?.find((w) => w._id === workspaceId)?.slug ?? workspaceId;
  const repoOneLiner = buildMcpImportOneLiner(workspaceRef, workspaces?.length ?? 1, repoArg);
  const folderOneLiner = buildMcpImportOneLiner(workspaceRef, workspaces?.length ?? 1);

  const runWithRepo = async (clientId: string, target: NonNullable<typeof repoArg>) => {
    clearError();
    setBusyClientId(clientId);
    try {
      const snap = await startLocalAgentImport({
        client: clientId,
        workspaceRef,
        task: { kind: 'design_system_import', repoUrl: target.url, repoBranch: target.branch },
      });
      setLastRepo(target);
      setActiveRun(snap);
    } catch (e) {
      setError(translateLocalError(e, 'Could not start coding agent'));
    } finally {
      setBusyClientId(null);
    }
  };

  const runWithFolder = async (clientId: string, folder: string) => {
    clearError();
    setBusyClientId(clientId);
    try {
      const snap = await startLocalAgentImport({
        client: clientId,
        folder,
        workspaceRef,
      });
      setActiveRun(snap);
    } catch (e) {
      setError(translateLocalError(e, 'Could not start coding agent'));
    } finally {
      setBusyClientId(null);
    }
  };

  const handlePickAndRun = async (client: McpClientStatus) => {
    clearError();
    setBusyClientId(client.id);
    try {
      const folder = await pickImportFolder();
      if (!folder) {
        setBusyClientId(null);
        return;
      }
      const snap = await startLocalAgentImport({
        client: client.id,
        folder,
        workspaceRef,
      });
      setActiveRun(snap);
    } catch (e) {
      setError(translateLocalError(e, 'Could not start coding agent'));
    } finally {
      setBusyClientId(null);
    }
  };

  // A beat of blank while looking for a run started before a reload.
  if (restoring) return null;

  if (activeRun) {
    return (
      <LocalAgentImportRun
        initialSnapshot={activeRun}
        onBack={() => setActiveRun(null)}
        onRetry={(clientId, folder) =>
          void (lastRepo ? runWithRepo(clientId, lastRepo) : runWithFolder(clientId, folder))
        }
        onSnapshotChange={(next) => {
          if (next.state === 'failed' || next.state === 'cancelled') {
            onLocalRunActiveChange?.(false);
          }
        }}
        onOpenProjects={
          onOpenProjects
            ? () => {
                setActiveRun(null);
                onOpenProjects();
              }
            : undefined
        }
      />
    );
  }

  const folderNoAgentsFallback = onPickFolderKey ? (
    <Button size="sm" variant="ghost" onClick={onPickFolderKey}>
      {localMode
        ? 'Use an LLM API key or Ollama instead →'
        : 'Use an LLM API key instead →'}
    </Button>
  ) : undefined;

  const repoNoAgentsFallback = (
    <Button size="sm" variant="ghost" onClick={() => onPickSource('github')}>
      {localMode
        ? 'Use an LLM API key or Ollama instead →'
        : 'Use an LLM API key instead →'}
    </Button>
  );

  const remoteRows = rows.filter((row) => row.source !== 'folder');

  return (
    <FirstUseShell
      heading="Import your components"
      lede={
        localMode
          ? 'Statecraft reads a React or Vue codebase on this computer and brings in its real components, so you can design with them.'
          : 'Statecraft reads a React or Vue repository and brings in its real components. Your team can then design with them, see new styles straight away, and send changes back as pull requests.'
      }
    >
      <Stack gap={7}>
        {localMachine && localMode ? (
          // Local mode: the code is usually a folder on this computer, so the
          // folder comes first. A repository address is the alternative.
          <>
            <Stack gap={4}>
              <Text as="p" size="sm" tone="secondary" lineHeight="relaxed">
                Choose the folder with your components. A coding agent on this computer reads it:
                Claude Code, Codex or Cursor, with its own sign-in. It takes about 10 minutes.
              </Text>

              {error ? <ErrorBanner error={error} onDismiss={clearError} /> : null}

              <McpCodingAgentsCard
                onPickAndRun={(client) => void handlePickAndRun(client)}
                busyClientId={busyClientId}
                noAgentsFallback={folderNoAgentsFallback}
              />
              <Disclosure summary="Already working in an open terminal or another MCP client?">
                <Stack gap={2} paddingTop={2}>
                  <Text size="xs" tone="secondary">
                    Run <code>statecraft mcp install</code> once. Then ask your agent:
                  </Text>
                  <CopyField size="sm" label="Ask your coding agent" value={folderOneLiner} />
                </Stack>
              </Disclosure>
            </Stack>

            <Disclosure summary="Import from a repository address instead">
              <Stack gap={3} paddingTop={2}>
                <RepoUrlFields value={repo} onChange={setRepo} />
                <Text as="p" size="sm" tone="secondary" lineHeight="relaxed">
                  Statecraft copies the repository to this computer, then the coding agent reads it.
                </Text>
                <McpCodingAgentsCard
                  runActionLabel="Import"
                  onPickAndRun={(client) => {
                    if (!repoArg) {
                      setError(translateLocalError(new Error('Enter the repository’s address first.'), 'Could not start coding agent'));
                      return;
                    }
                    void runWithRepo(client.id, repoArg);
                  }}
                  busyClientId={busyClientId}
                  noAgentsFallback={repoNoAgentsFallback}
                />
              </Stack>
            </Disclosure>
          </>
        ) : localMachine ? (
          <>
            <Stack gap={4}>
              <RepoUrlFields value={repo} onChange={setRepo} />

              <Text as="p" size="sm" tone="secondary" lineHeight="relaxed">
                A coding agent on this computer reads the repository: Claude Code, Codex or Cursor,
                with its own sign-in. It takes about 10 minutes.
              </Text>

              {error ? <ErrorBanner error={error} onDismiss={clearError} /> : null}

              <McpCodingAgentsCard
                runActionLabel="Import"
                onPickAndRun={(client) => {
                  if (!repoArg) {
                    setError(translateLocalError(new Error('Enter the repository’s address first.'), 'Could not start coding agent'));
                    return;
                  }
                  void runWithRepo(client.id, repoArg);
                }}
                busyClientId={busyClientId}
                noAgentsFallback={repoNoAgentsFallback}
              />
              <Disclosure summary="Already working in an open terminal or another MCP client?">
                <Stack gap={2} paddingTop={2}>
                  <Text size="xs" tone="secondary">
                    Run <code>statecraft mcp install</code> once. Then ask your agent:
                  </Text>
                  <CopyField size="sm" label="Ask your coding agent" value={repoOneLiner} />
                </Stack>
              </Disclosure>
            </Stack>

            <Disclosure summary="Import from a folder on this computer instead">
              <Stack gap={3} paddingTop={2}>
                <Text as="p" size="sm" tone="secondary" lineHeight="relaxed">
                  Use this if your code is not in a repository Statecraft can reach. Only you will see
                  new styles straight away. Everyone else sees them after you publish. Pull requests
                  need a repository.
                </Text>
                <McpCodingAgentsCard
                  onPickAndRun={(client) => void handlePickAndRun(client)}
                  busyClientId={busyClientId}
                  noAgentsFallback={folderNoAgentsFallback}
                />
              </Stack>
            </Disclosure>
          </>
        ) : (
          // A browser on a team server. The coding agent starts the import's
          // run itself, and StartRoute resumes onto it (`resumableForFirstUse`),
          // so the panel does not watch for it.
          <CodingAgentImportPanel workspaceId={workspaceId} kind="designSystem" watch={false} />
        )}

        {localMode ? (
          <Disclosure summary="Import with an LLM API key or Ollama instead">
            <Stack gap={2.5} paddingTop={2}>
              <GroupedList>
                {onPickFolderKey ? (
                  <ChoiceRow
                    mark={importSourceTile('folder')}
                    title={IMPORT_SOURCE_LABEL.folder}
                    status="Read a local folder with your own API key or Ollama"
                    onClick={onPickFolderKey}
                  />
                ) : null}
                {remoteRows.map((row) => (
                  <ChoiceRow
                    key={row.source}
                    mark={importSourceTile(row.source)}
                    title={IMPORT_SOURCE_LABEL[row.source]}
                    status={row.detail}
                    trailing={importSourceTrailing(row)}
                    onClick={() => onPickSource(row.source)}
                  />
                ))}
              </GroupedList>
            </Stack>
          </Disclosure>
        ) : (
          <Disclosure summary="Import on this server instead">
            <Stack gap={2.5} paddingTop={2}>
              <GroupedList>
                {remoteRows.map((row) => (
                  <ChoiceRow
                    key={row.source}
                    mark={importSourceTile(row.source)}
                    title={IMPORT_SOURCE_LABEL[row.source]}
                    status={row.detail}
                    trailing={importSourceTrailing(row)}
                    onClick={() => onPickSource(row.source)}
                  />
                ))}
              </GroupedList>
            </Stack>
          </Disclosure>
        )}

        <Stack gap={3}>
          <Divider />
          <Stack gap={1.5}>
            {localMachine ? (
              <Text as="p" size="xs" tone="secondary">
                Already have a <code>statecraft.yaml</code> in a local repo?{' '}
                {onRegisterManifest ? (
                  <TextLink
                    href="#manifest"
                    onClick={(e) => {
                      e.preventDefault();
                      onRegisterManifest();
                    }}
                  >
                    Connect it directly →
                  </TextLink>
                ) : (
                  <TextLink asChild>
                    <Link
                      to="/w/$workspaceId/start"
                      params={{ workspaceId }}
                      search={{ view: 'manifest' }}
                    >
                      Connect it directly →
                    </Link>
                  </TextLink>
                )}
              </Text>
            ) : null}
            <Text as="p" size="xs" tone="tertiary">
              No repository handy?{' '}
              <TextLink
                href="#plain-html"
                onClick={(e) => {
                  e.preventDefault();
                  onUsePlainHtml();
                }}
              >
                Start with plain HTML →
              </TextLink>
            </Text>
          </Stack>
        </Stack>
      </Stack>
    </FirstUseShell>
  );
}
