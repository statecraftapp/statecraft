import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect } from 'react';
import { useQuery } from '../../server/runtime/react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { canImportFolder } from '../lib/folderImport';
import { isSelectableDesignSystem } from '../adapters/designSystemVisibility';
import type { ImportSource } from '../components/git/importSources';
import { AddDesignSystem } from '../components/firstUse/AddDesignSystem';
import { BuildingOrReady } from '../components/firstUse/BuildingOrReady';
import { ChooseALibrary } from '../components/firstUse/ChooseALibrary';
import { PreviewALibrary } from '../components/firstUse/PreviewALibrary';
import { ConnectAFolder } from '../components/firstUse/ConnectAFolder';
import { ConnectYourCode } from '../components/firstUse/ConnectYourCode';
import { NeedsApproval } from '../components/firstUse/NeedsApproval';
import { FolderFromTheTerminal } from '../components/firstUse/FolderFromTheTerminal';
import { runtimeConfig } from '../lib/runtimeConfig';
import { firstUseFolderStep } from '../components/imports/modeCopy';
import { PendingInvitesBanner } from './HomeRoute';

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
 * `.claude/docs/onboarding.md`.
 */
export function StartRoute() {
  const { workspaceId } = useParams({ from: '/w/$workspaceId/start' });
  const wsId = workspaceId as Id<'workspaces'>;
  const search = useSearch({ from: '/w/$workspaceId/start' });
  const navigate = useNavigate();

  const go = (next: {
    source?: ImportSource;
    view?: 'library' | 'approval';
    preview?: string;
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
    : search.view === 'library'
      ? search.preview
        ? 'libraryPreview'
        : 'library'
      : search.view === 'approval'
        ? 'approval'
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
  const resumable = useQuery(
    api.designSystemImports.resumableForFirstUse,
    step === 'ask' ? { workspaceId: wsId } : 'skip',
  );

  // Live exit when a connected coding agent publishes a design system via
  // `statecraft mcp` (`publish_local_design_system`) or `statecraft live register`:
  // as soon as a selectable design system lands in the workspace, transition
  // straight into Projects with no manual reload.
  const dsRows = useQuery(
    api.designSystems.listSlimForWorkspace,
    step === 'ask' ? { workspaceId: wsId } : 'skip',
  );
  const hasDesignSystem = dsRows?.some(isSelectableDesignSystem) ?? false;

  useEffect(() => {
    if (step !== 'ask' || !hasDesignSystem) return;
    void navigate({
      to: '/w/$workspaceId',
      params: { workspaceId },
      replace: true,
    });
  }, [step, hasDesignSystem, navigate, workspaceId]);

  useEffect(() => {
    if (step !== 'ask' || hasDesignSystem || !resumable) return;
    void navigate({
      to: '/w/$workspaceId/start',
      params: { workspaceId },
      search: { run: resumable.runId },
      replace: true,
    });
  }, [step, hasDesignSystem, resumable, navigate, workspaceId]);

  // Undecided, or about to redirect. A beat of blank beats flashing "Import
  // your components" at someone whose import is already running or finished.
  if (step === 'ask' && (resumable !== null || hasDesignSystem)) return null;

  if (step === 'run') {
    return (
      <BuildingOrReady
        workspaceId={wsId}
        runId={search.run as Id<'runs'>}
      />
    );
  }

  if (step === 'libraryPreview') {
    return (
      <PreviewALibrary
        workspaceId={wsId}
        templateKey={search.preview as string}
        onBack={() => go({ view: 'library' })}
        onInstalled={() =>
          navigate({ to: '/w/$workspaceId', params: { workspaceId }, replace: true })
        }
      />
    );
  }

  if (step === 'library') {
    return (
      <ChooseALibrary
        workspaceId={wsId}
        onPreview={(key) => go({ view: 'library', preview: key })}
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
        onPickLibrary={() => go({ view: 'library' })}
        onUsePublicRepo={() => go({ source: 'github' })}
      />
    );
  }

  if (step === 'folder') {
    return (
      <ConnectAFolder
        workspaceId={wsId}
        onBack={() => go({})}
        onPickLibrary={() => go({ view: 'library' })}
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
        onPickLibrary={() => go({ view: 'library' })}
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
        onPickLibrary={() => go({ view: 'library' })}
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
        workspaceId={wsId}
        onPickSource={(source) => go({ source })}
        onPickLibrary={() => go({ view: 'library' })}
      />
    </>
  );
}
