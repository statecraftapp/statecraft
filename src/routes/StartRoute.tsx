import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useQuery } from '../../server/runtime/react';
import { api } from '../../backend/_generated/api';
import type { Id } from '../../backend/_generated/dataModel';
import { useWorkspaceRole } from '../hooks/useWorkspaceRole';
import { canImportFolder } from '../lib/folderImport';
import { canManageLocalMachine } from '../lib/localMachine';
import { isSelectableDesignSystem } from '../adapters/designSystemVisibility';
import type { ImportSource } from '../components/git/importSources';
import { AddDesignSystem, localRunKey } from '../components/firstUse/AddDesignSystem';
import { BuildingOrReady } from '../components/firstUse/BuildingOrReady';
import { StartWithPlainHtml } from '../components/firstUse/StartWithPlainHtml';
import { ConnectAFolder } from '../components/firstUse/ConnectAFolder';
import { ConnectYourCode } from '../components/firstUse/ConnectYourCode';
import { NeedsApproval } from '../components/firstUse/NeedsApproval';
import { FolderFromTheTerminal } from '../components/firstUse/FolderFromTheTerminal';
import { RegisterLocalManifest } from '../components/firstUse/RegisterLocalManifest';
import { runtimeConfig } from '../lib/runtimeConfig';
import { firstUseFolderStep } from '../components/imports/modeCopy';
import { PendingInvitesBanner } from './HomeRoute';

function readLocalRunActive(workspaceId: string): boolean {
  if (!canManageLocalMachine()) return false;
  try {
    return localStorage.getItem(localRunKey(workspaceId)) !== null;
  } catch {
    return false;
  }
}

/**
 * First use — a full-screen flow that lives outside the app IA.
 *
 * One route rather than six, with the step in the query string, because every
 * step is the same job: answer the one ask. Keeping it in `?source` / `?view`
 * also means the GitHub App install round-trip returns here on its own — the
 * install link sets `state` to `pathname + search`, and
 * `/account/github-installed` bounces to any in-app relative path.
 *
 * The gate that sends people here lives in `HomeRoute`. See
 * `ARCHITECTURE.md`.
 */
export function StartRoute() {
  const { workspaceId } = useParams({ from: '/w/$workspaceId/start' });
  const wsId = workspaceId as Id<'workspaces'>;
  const search = useSearch({ from: '/w/$workspaceId/start' });
  const navigate = useNavigate();
  const role = useWorkspaceRole(wsId);
  const canEdit = role !== undefined && role !== 'viewer';

  const [localRunActive, setLocalRunActive] = useState(() => readLocalRunActive(wsId));

  useEffect(() => {
    setLocalRunActive(readLocalRunActive(wsId));
  }, [wsId]);

  useEffect(() => {
    if (role !== 'viewer') return;
    void navigate({
      to: '/w/$workspaceId',
      params: { workspaceId },
      replace: true,
    });
  }, [role, navigate, workspaceId]);

  const go = (next: {
    source?: ImportSource;
    view?: 'plain-html' | 'approval' | 'folder-key' | 'manifest';
    run?: string;
  }) =>
    navigate({
      to: '/w/$workspaceId/start',
      params: { workspaceId },
      search: next,
      replace: true,
    });

  const step = search.run
    ? 'run'
    : search.view === 'plain-html'
      ? 'plainHtml'
      : search.view === 'approval'
        ? 'approval'
        : search.view === 'folder-key'
          ? canImportFolder()
            ? 'folder'
            : 'download'
          : search.view === 'manifest'
            ? canManageLocalMachine()
              ? 'manifest'
              : 'ask'
            : search.source === 'folder'
              ? // In Local mode the coding agent on this computer imports the
                // folder, so this shows the first screen, which asks for it.
                ({ agent: 'ask', folder: 'folder', download: 'download' } as const)[
                  firstUseFolderStep(runtimeConfig().localMode, canImportFolder())
                ]
              : search.source
                ? 'connect'
                : 'ask';

  // Resume. The step lives in the query string, which survives a reload but not
  // a fresh launch of the app: reopening lands on `/`, and the gate sends you to
  // a bare `/start` — asking you to import your components while your import is
  // still running. Only the first screen resumes, so every explicit navigation
  // within the flow (including Back) still does what it says.
  // Gated on `!localRunActive` so an in-app coding-agent run is never hijacked
  // mid-stream.
  const resumable = useQuery(
    api.designSystemImports.resumableForFirstUse,
    canEdit && step === 'ask' && !localRunActive ? { workspaceId: wsId } : 'skip',
  );

  // Live exit when a connected coding agent publishes a design system via
  // `statecraft mcp` (`publish_local_design_system`) or `statecraft design-system add`:
  // as soon as a selectable design system lands in the workspace, transition
  // straight into Projects with no manual reload.
  // Also gated on `!localRunActive` so an in-app run finishes with its explicit
  // "Open Projects" CTA instead of abruptly unmounting mid-stream.
  const dsRows = useQuery(
    api.designSystems.listSlimForWorkspace,
    canEdit && step === 'ask' && !localRunActive ? { workspaceId: wsId } : 'skip',
  );
  const hasDesignSystem = dsRows?.some(isSelectableDesignSystem) ?? false;

  useEffect(() => {
    if (!canEdit || step !== 'ask' || localRunActive || !hasDesignSystem) return;
    void navigate({
      to: '/w/$workspaceId',
      params: { workspaceId },
      replace: true,
    });
  }, [canEdit, step, localRunActive, hasDesignSystem, navigate, workspaceId]);

  useEffect(() => {
    if (!canEdit || step !== 'ask' || localRunActive || hasDesignSystem || !resumable) return;
    void navigate({
      to: '/w/$workspaceId/start',
      params: { workspaceId },
      search: { run: resumable.runId },
      replace: true,
    });
  }, [canEdit, step, localRunActive, hasDesignSystem, resumable, navigate, workspaceId]);

  if (role === undefined || role === 'viewer') return null;

  // Undecided, or about to redirect. A beat of blank beats flashing "Import
  // your components" at someone whose import is already running or finished.
  if (step === 'ask' && !localRunActive && (resumable !== null || hasDesignSystem)) return null;

  if (step === 'run') {
    return (
      <BuildingOrReady
        workspaceId={wsId}
        runId={search.run as Id<'runs'>}
      />
    );
  }

  if (step === 'plainHtml') {
    return (
      <StartWithPlainHtml
        workspaceId={wsId}
        onBack={() => go({})}
        // Straight back to Projects: the gate now passes, so this is the exit
        // out of first use rather than another first-use screen.
        onInstalled={() =>
          navigate({ to: '/w/$workspaceId', params: { workspaceId }, replace: true })
        }
      />
    );
  }

  if (step === 'approval') {
    return (
      <NeedsApproval
        onBack={() => go({ source: 'github' })}
        onUsePlainHtml={() => go({ view: 'plain-html' })}
        onUsePublicRepo={() => go({ source: 'github' })}
      />
    );
  }

  if (step === 'manifest') {
    return (
      <RegisterLocalManifest
        workspaceId={wsId}
        onBack={() => go({})}
        onOpenProjects={() =>
          navigate({ to: '/w/$workspaceId', params: { workspaceId }, replace: true })
        }
      />
    );
  }

  if (step === 'folder') {
    return (
      <ConnectAFolder
        workspaceId={wsId}
        onBack={() => go({})}
        onUsePlainHtml={() => go({ view: 'plain-html' })}
        onStarted={(runId) => go({ run: runId })}
      />
    );
  }

  if (step === 'download') {
    return (
      <FolderFromTheTerminal
        workspaceId={wsId}
        onBack={() => go({})}
        onConnectRepo={() => go({ source: 'github' })}
        onUsePlainHtml={() => go({ view: 'plain-html' })}
      />
    );
  }

  if (step === 'connect' && search.source && search.source !== 'folder') {
    return (
      <ConnectYourCode
        workspaceId={wsId}
        source={search.source}
        onBack={() => go({})}
        onNoAdmin={() => go({ view: 'approval' })}
        onUsePlainHtml={() => go({ view: 'plain-html' })}
        onStarted={(runId) => go({ run: runId })}
      />
    );
  }

  // Someone invited to a team after they signed up may land here in their
  // own empty workspace. Show the invite before asking them to import.
  return (
    <>
      {!runtimeConfig().localMode && <PendingInvitesBanner />}
      <AddDesignSystem
        key={wsId}
        workspaceId={wsId}
        onPickSource={(source) => go({ source })}
        onPickFolderKey={() => go({ view: 'folder-key' })}
        onRegisterManifest={() => go({ view: 'manifest' })}
        onUsePlainHtml={() => go({ view: 'plain-html' })}
        onLocalRunActiveChange={setLocalRunActive}
        onOpenProjects={() => {
          setLocalRunActive(false);
          void navigate({ to: '/w/$workspaceId', params: { workspaceId }, replace: true });
        }}
      />
    </>
  );
}
