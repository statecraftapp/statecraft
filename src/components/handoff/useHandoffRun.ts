import { useState } from 'react';
import { useMutation } from '../../../server/runtime/react';
import { useNavigate } from '@tanstack/react-router';
import { api } from '../../../convex/_generated/api';
import type { Id } from '../../../convex/_generated/dataModel';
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
 * Turn a filled-in handoff modal into a running agent.
 *
 * This is the one seam where the unified Handoff UI meets the two run tables.
 * `exportRuns` and `proposalRuns` keep their separate schemas deliberately:
 * they have divergent status unions and output fields, and Convex's typed DB
 * ops don't survive being made generic over the run-table literal (see
 * .claude/docs/proposal.md). Unifying the UI therefore costs this one switch
 * rather than a migration.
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
   * Set when this project's design system is folder-served (issue #244), which
   * is when the `local-folder` destination is available at all. Whether this
   * run actually writes locally is the destination's answer rather than this
   * one's: a folder-served system can equally open a pull request.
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
    // A project that's never been flushed to Convex has no row for the worker to
    // read the Y.Doc from. Same guard the old modals carried. (A collective
    // handoff has no project to check: its component projects were all created
    // server-side by the import, so they're on Convex by construction.)
    if (projectId?.startsWith('p-pending-')) {
      handleError(
        new Error('Save the project before handing it off.'),
        'Save the project before handing it off.',
      );
      return;
    }
    setSubmitting(true);
    clearError();
    // Where a code run ends, stated rather than inferred. The mutations still
    // derive it from the design system when this is absent, but the UI always
    // knows, and the CLI always sends `repo`. A folder-served design system can open
    // a pull request, so the design system alone no longer determines this.
    const writesLocally = kind === 'local-folder';
    const target = writesLocally ? ('folder' as const) : ('repo' as const);
    try {
      // Issue #164: every pending edit against one design system, in one run.
      // The scope is the design system, so the set is resolved server-side: the
      // client names the design system rather than the components.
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
          // Same serve-then-go ordering as the single-component path: a handoff
          // to this Mac ends by writing into the user's own working tree, so the
          // daemon must be at the relay before the worker dials in. Gated on the
          // destination, since a pull request from the same folder-served design
          // system has no reason to put the daemon into apply mode.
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
              /* Non-fatal: the run page reports and offers a retry. */
            }
          }
          // A second, destination-agnostic name, deliberately. "A component
          // edit was handed off" is one user action that lands in two different
          // run tables depending on the destination, so counting it needs a
          // name that spans both. Otherwise every question about the loop's
          // conversion is a union of two goals.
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

      // Past the `components` branch, every path needs a source project. The
      // casts below would otherwise let `undefined` through as an id.
      if (!projectId) {
        handleError(
          new Error('No project to hand off.'),
          'No project to hand off.',
        );
        return;
      }

      if (isCodeKind(kind)) {
        // `single` is validated server-side as exactly one state id; a
        // multi-frame scope rides `feature` + selectedStateIds, which the worker
        // filters the design down to (export/processRun.ts `applyDesignFilter`).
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
        // Issue #244: a handoff to this Mac ends by writing into the user's own
        // working tree, so the daemon has to be at the relay before the worker
        // dials in, the same serve-then-go ordering the inline half uses.
        //
        // Started here, at creation, rather than when the run reaches its apply
        // phase: the run connects twice (materialize, then apply), one
        // apply-mode session serves both, and reacting to the phase later would
        // be a race against the worker's pairing window.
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
            // Non-fatal: the run page reports a connection failure and offers a
            // retry, which is a better place to recover than here.
          }
        }
        if (agentRoute.codingAgentName) await agentRoute.startAgent(runId, 'export');
        navigate({ to: '/w/$workspaceId/export/$runId', params: { workspaceId, runId } });
        return;
      }

      // Plans. `scopeConflict` bars a multi-frame scope in the modal, so a
      // `states` scope here is exactly one frame.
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

// -- Coordinate shaping (issue #207) -----------------------------------------
// Two create-mutation shapes to feed from one set of modal coords: `exportRuns`
// takes a flat `targetRepo` plus an optional `gitSource`, while `proposalRuns`
// takes a `repoSource` union. Kept here, together, so the mapping is one thing
// to read rather than four inline ternaries that could disagree.

/** What goes in `targetRepo`: a real spec on GitHub, a display string otherwise. */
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
