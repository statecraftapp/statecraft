import { useCallback, useEffect, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { api } from '../../../convex/_generated/api';
import type { Id } from '../../../convex/_generated/dataModel';
import { agentStartProblem, chooseAgentRoute, pickRunAgent } from '../../../convex/lib/localAgentTask';
import { useAnthropicKeyReady } from '../account/useAnthropicKeyReady';
import {
  canManageLocalMachine,
  getLocalAgentImport,
  getMcpStatus,
  startLocalAgentImport,
} from '../../lib/localMachine';
import type { LocalAgentTaskKind, McpClientStatus } from '../../lib/desktopTypes';

/** How often the app checks whether the coding agent it started is still running. */
const WATCH_MS = 2_000;

/** The worker run kinds whose model part the user's coding agent can carry out. */
export type WorkerRunAgentKind = Extract<
  LocalAgentTaskKind,
  'component_import' | 'trace' | 'figma_import' | 'proposal' | 'export' | 'pr_review'
>;

/**
 * Who carries out the model part of a worker run started from this screen:
 * the server when it has an Anthropic key, otherwise the user's coding agent
 * on this computer. The same decision the editor chat makes.
 *
 * With the coding agent route, pass `codingAgentName` to the run's `create`
 * mutation, then call `startAgent` with the new run. Call `startAgent` again
 * after sending a follow-up to a run that has a coding agent
 * (`localAgentTasks.forRun`). A run keeps the route it started with: the
 * follow-up goes to the coding agent even if a key was added since.
 */
export function useCodingAgentRoute() {
  const key = useAnthropicKeyReady();
  const localMachine = canManageLocalMachine();
  const [agent, setAgent] = useState<McpClientStatus | null>(null);
  const [checked, setChecked] = useState(!localMachine);
  const attach = useMutation(api.localAgentTasks.attachAgent);
  const reportStopped = useMutation(api.localAgentTasks.reportAgentStopped);

  useEffect(() => {
    if (!localMachine || key.loading || key.ready) return;
    let cancelled = false;
    void getMcpStatus()
      .then((status) => {
        if (!cancelled) setAgent(status.clients.find((c) => c.canRunInApp) ?? null);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setChecked(true);
      });
    return () => {
      cancelled = true;
    };
  }, [localMachine, key.loading, key.ready]);

  const route = chooseAgentRoute({ hasKey: key.ready, localMachine, codingAgent: agent });
  const codingAgent = route.kind === 'codingAgent' ? route.agent : null;

  const startAgent = useCallback(
    async (runId: Id<'runs'>, kind: WorkerRunAgentKind, workspaceRef?: string, agentName?: string) => {
      // The run is already handed to a coding agent, so start one even when
      // the route for new runs is now the server.
      let runAgent = codingAgent && (!agentName || codingAgent.label === agentName) ? codingAgent : null;
      if (!runAgent && localMachine) {
        const status = await getMcpStatus().catch(() => null);
        runAgent = status ? pickRunAgent(status.clients, agentName) : null;
      }
      const problem = agentStartProblem({ localMachine, agentFound: !!runAgent, agentName });
      if (problem || !runAgent) {
        await reportStopped({ runId, error: problem ?? undefined });
        return;
      }
      await attach({ runId });
      let localRunId: string;
      try {
        const snap = await startLocalAgentImport({
          client: runAgent.id,
          folder: null,
          workspaceRef,
          task: { kind, statecraftRunId: runId },
        });
        localRunId = snap.runId;
      } catch (err) {
        await reportStopped({ runId, error: err instanceof Error ? err.message : String(err) });
        return;
      }
      // Watch the agent so the run fails with its reason, rather than waiting
      // for an agent that has gone. Keeps going after this screen closes.
      void (async () => {
        for (;;) {
          await new Promise((resolve) => window.setTimeout(resolve, WATCH_MS));
          const snap = await getLocalAgentImport(localRunId).catch(() => null);
          if (!snap || snap.state === 'launched_external') return;
          if (snap.state === 'running') continue;
          await reportStopped({
            runId,
            error: snap.state === 'succeeded' ? undefined : (snap.error ?? snap.headline),
          }).catch(() => undefined);
          return;
        }
      })();
    },
    [attach, codingAgent, localMachine, reportStopped],
  );

  return {
    loading: key.loading || (!key.ready && !checked),
    route: route.kind,
    /** Pass to the run's `create` mutation as `codingAgent`. */
    codingAgentName: codingAgent?.label,
    startAgent,
    /**
     * Clears what an earlier agent session reported for this run. Call it
     * before sending a follow-up, so the worker does not fail the new task
     * before `startAgent` runs.
     */
    attach: (runId: Id<'runs'>) => attach({ runId }),
  };
}

/**
 * Send a follow-up to a run, and start the user's coding agent again when the
 * run's model part is handed to it. Runs without a coding agent are unchanged.
 */
export function useFollowUpWithAgent(runId: Id<'runs'>, kind: WorkerRunAgentKind) {
  const handoff = useQuery(api.localAgentTasks.forRun, { runId });
  const { attach, startAgent } = useCodingAgentRoute();
  return useCallback(
    async <T,>(send: () => Promise<T>): Promise<T> => {
      if (handoff) await attach(runId);
      const result = await send();
      if (handoff) await startAgent(runId, kind, undefined, handoff.name);
      return result;
    },
    [attach, handoff, kind, runId, startAgent],
  );
}
