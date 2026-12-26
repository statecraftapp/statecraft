import { useState } from 'react';
import { useMutation } from '../../../server/runtime/react';
import { useNavigate } from '@tanstack/react-router';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import { useErrorState } from '../../hooks/useErrorState';
import {
  bindDesignSystemFolder,
  canImportFolder,
  pickImportFolder,
  startComponentApply,
} from '../../lib/folderImport';
import {
  isCodeKind,
  type HandoffCoords,
  type HandoffKind,
  type HandoffScope,
} from './destinations';
import { useCodingAgentRoute } from '../runs/useCodingAgentRoute';

/**
 * Submits a handoff modal to either `exportRuns` or `proposalRuns`. The two
 * tables have separate schemas and typed DB ops (see `ARCHITECTURE.md`), so
 * the unified UI dispatches between them here.
 */
export function useHandoffRun({
  workspaceId,
  projectId,
  folderDesignSystemId,
}: {
  workspaceId: Id<'workspaces'>;
  /** Absent for a collective component handoff, which has no source project. */
  projectId?: string;
  /**
   * Set when this project's design system is folder-served, enabling the
   * `local-folder` destination. A folder-served system can still open a PR.
   */
  folderDesignSystemId?: string;
}) {
  const createProposal = useMutation(api.proposalRuns.create);
  const createExport = useMutation(api.exportRuns.create);
  const createProposalForDs = useMutation(api.proposalRuns.createForDesignSystem);
  const createExportForDs = useMutation(api.exportRuns.createForDesignSystem);
  const agentRoute = useCodingAgentRoute();
  const navigate = useNavigate();
  const [submitting, setSubmitting] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  const run = async (kind: HandoffKind, coords: HandoffCoords, scope: HandoffScope) => {
    if (submitting) return;
    // Unsaved projects have no backend row for the worker to read the Y.Doc
    // from. Collective component handoffs have no projectId (their component
    // projects are created server-side).
    if (projectId?.startsWith('p-pending-')) {
      handleError(
        new Error('Save the project before handing it off.'),
        'Save the project before handing it off.',
      );
      return;
    }
    setSubmitting(true);
    clearError();
    // Pass the target explicitly since a folder-served design system can still
    // open a pull request instead of writing locally.
    const writesLocally = kind === 'local-folder';
    const target = writesLocally ? ('folder' as const) : ('repo' as const);
    try {
      // Collective component handoff: server resolves all pending edits for the
      // design system.
      if (scope.kind === 'components') {
        if (isCodeKind(kind)) {
          const { runId } = await createExportForDs({
            workspaceId,
            designSystemId: scope.designSystemId as Id<'designSystems'>,
            target,
            targetRepo: repoDisplay(coords),
            gitSource: gitSourceArg(coords),
            baseBranch: coords.ref?.trim() || 'main',
            verifyCommands: coords.verifyCommand?.trim()
              ? [coords.verifyCommand.trim()]
              : undefined,
            allowDependencyChanges: coords.allowDependencyChanges || undefined,
            brief: coords.brief?.trim() || undefined,
            codingAgent: agentRoute.codingAgentName,
          });
          // Start local apply mode before the worker dials the relay. Only
          // needed when writing locally, not when opening a PR.
          if (writesLocally && folderDesignSystemId && canImportFolder()) {
            try {
              const outcome = await startComponentApply({
                designSystemId: folderDesignSystemId,
                runId,
              });
              if (outcome === 'needs-repick') {
                const picked = await pickImportFolder();
                if (picked) {
                  await bindDesignSystemFolder({
                    workspaceId,
                    designSystemId: folderDesignSystemId,
                    path: picked,
                  });
                  await startComponentApply({ designSystemId: folderDesignSystemId, runId });
                }
              }
            } catch {
              /* Non-fatal: the run page reports errors and offers a retry. */
            }
          }
          if (agentRoute.codingAgentName) await agentRoute.startAgent(runId, 'export');
          navigate({ to: '/w/$workspaceId/export/$runId', params: { workspaceId, runId } });
          return;
        }
        const { runId } = await createProposalForDs({
          workspaceId,
          designSystemId: scope.designSystemId as Id<'designSystems'>,
          repoSource: proposalRepoSource(coords),
          brief: coords.brief?.trim() || undefined,
          codingAgent: agentRoute.codingAgentName,
          destination:
            kind === 'linear'
              ? { kind: 'linear', teamId: coords.teamId! }
              : kind === 'notion'
                ? { kind: 'notion', parentId: coords.parentId! }
                : { kind },
        });
        if (agentRoute.codingAgentName) await agentRoute.startAgent(runId, 'proposal');
        navigate({ to: '/w/$workspaceId/proposal/$runId', params: { workspaceId, runId } });
        return;
      }

      // Remaining paths require a source project.
      if (!projectId) {
        handleError(
          new Error('No project to hand off.'),
          'No project to hand off.',
        );
        return;
      }

      if (isCodeKind(kind)) {
        // `single` requires one state ID server-side; multi-frame scopes use
        // `feature` + `selectedStateIds` (filtered by `applyDesignFilter` in
        // `export/processRun.ts`).
        const single = scope.kind === 'states' && scope.ids.length === 1;
        const { runId } = await createExport({
          workspaceId,
          projectId: projectId as Id<'projects'>,
          exportUnit: single ? 'single' : 'feature',
          selectedStateIds: scope.kind === 'states' ? scope.ids : undefined,
          target,
          targetRepo: repoDisplay(coords),
          gitSource: gitSourceArg(coords),
          baseBranch: coords.ref?.trim() || 'main',
          verifyCommands: coords.verifyCommand?.trim() ? [coords.verifyCommand.trim()] : undefined,
          allowDependencyChanges: coords.allowDependencyChanges || undefined,
          assetsFolder: coords.assetsFolder,
          brief: coords.brief?.trim() || undefined,
          codingAgent: agentRoute.codingAgentName,
        });
        // Start local apply mode at run creation so the daemon is already
        // connected to the relay before the worker connects (materialize and
        // apply share one session; waiting for apply would race pairing).
        if (writesLocally && folderDesignSystemId && canImportFolder()) {
          try {
            const outcome = await startComponentApply({
              designSystemId: folderDesignSystemId,
              runId,
            });
            if (outcome === 'needs-repick') {
              const picked = await pickImportFolder();
              if (picked) {
                await bindDesignSystemFolder({
                  workspaceId,
                  designSystemId: folderDesignSystemId,
                  path: picked,
                });
                await startComponentApply({ designSystemId: folderDesignSystemId, runId });
              }
            }
          } catch {
            // Non-fatal: the run page reports connection failures and offers a retry.
          }
        }
        if (agentRoute.codingAgentName) await agentRoute.startAgent(runId, 'export');
        navigate({ to: '/w/$workspaceId/export/$runId', params: { workspaceId, runId } });
        return;
      }

      // Multi-frame scopes are blocked in the modal for plans, so `states` here has length 1.
      const { runId } = await createProposal({
        workspaceId,
        sourceProjectId: projectId as Id<'projects'>,
        exportUnit:
          scope.kind === 'states' ? { kind: 'state', stateId: scope.ids[0] } : { kind: 'project' },
        repoSource: proposalRepoSource(coords),
        brief: coords.brief?.trim() || undefined,
        codingAgent: agentRoute.codingAgentName,
        destination:
          kind === 'linear'
            ? { kind: 'linear', teamId: coords.teamId! }
            : kind === 'notion'
              ? { kind: 'notion', parentId: coords.parentId! }
              : { kind },
      });
      if (agentRoute.codingAgentName) await agentRoute.startAgent(runId, 'proposal');
      navigate({ to: '/w/$workspaceId/proposal/$runId', params: { workspaceId, runId } });
    } catch (err) {
      handleError(err, 'Failed to start the handoff');
      setSubmitting(false);
    }
  };

  return { run, submitting, error, clearError, agentRoute };
}

// Map modal coordinates to the two mutation shapes: `exportRuns` takes
// `targetRepo` + optional `gitSource`, while `proposalRuns` takes `repoSource`.

/** GitHub repo spec, or host/path display string for other git hosts. */
function repoDisplay(coords: HandoffCoords): string {
  return coords.gitSource
    ? `${coords.gitSource.host}/${coords.gitSource.repoPath}`
    : coords.repo.trim();
}

function gitSourceArg(coords: HandoffCoords) {
  if (!coords.gitSource) return undefined;
  return {
    host: coords.gitSource.host,
    repoPath: coords.gitSource.repoPath,
    connectionId: coords.gitSource.connectionId as Id<'gitConnections'>,
  };
}

function proposalRepoSource(coords: HandoffCoords) {
  const ref = coords.ref?.trim() || undefined;
  if (coords.gitSource) {
    return {
      kind: 'git' as const,
      host: coords.gitSource.host,
      repoPath: coords.gitSource.repoPath,
      connectionId: coords.gitSource.connectionId as Id<'gitConnections'>,
      ref,
    };
  }
  return { kind: 'github' as const, repo: coords.repo.trim(), ref };
}
