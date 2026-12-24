import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useMutation } from '../../server/runtime/react';
import { useAuthToken } from '../../server/runtime/react';
import { api } from '../../backend/_generated/api';
import type { Id } from '../../backend/_generated/dataModel';
import { useProject } from './ProjectContext';
import { useDesignSystem } from './DesignSystemContext';
import { buildEditorSystemPrompt } from '../agent/editorSystemPrompt';
import { makeEditorTools, type EditorToolContext } from '../agent/editorTools';
import { runEditorAgentLoop, type AnthropicMessage } from '../agent/editorAgentClient';
import {
  VersionRecorder,
  parseTurnVersions,
  restoreTurnVersions,
  parseCheckpoint,
  restoreCheckpoint,
} from '../agent/editorCheckpoints';
import { createProjectFile } from '../services/projectPersistence';
import type { Project } from '../types';
import type { SelectionContext } from '../hooks/useSelectionContext';
import {
  cancelLocalAgentImport,
  getLocalAgentImport,
  startLocalAgentImport,
  type LocalAgentRunSnapshot,
} from '../lib/localMachine';
import { runtimeConfig } from '../lib/runtimeConfig';

// -----------------------------------------------------------------------------
// The in-editor Claude chat run engine, lifted to a root-level provider so an
// in-flight run survives navigation away from its conversation: switching the
// Agents↔Details tab, browsing the chat list, opening another chat. The agent
// loop runs in the browser (its tools mutate the active project's yjs doc), so
// it still can't survive a page reload or a project switch. The tools are
// bound to the active project, and a manual project switch nulls
// `activeProjectId`, which the agent itself never does, so that is our abort
// signal.
//
// Only one run at a time: a run switches the active project as it works, so two
// concurrent runs would race over the single active canvas.
//
// The hot streaming transcript lives in an external store
// (useSyncExternalStore) rather than React state, so per-token updates
// re-render only the open ChatPanel instead of the whole app under this root
// provider. `runningThreadId` is React state (changes only at run start/end) so
// the list pulse + panel mode flip.
// -----------------------------------------------------------------------------

const SITE_URL = runtimeConfig().backendSiteUrl ?? '';

// One rendered block inside a message bubble. Persisted (as JSON) so the
// transcript survives reloads.
export type DisplayBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool'; id: string; name: string; input: unknown; status: 'running' | 'ok' | 'error'; summary?: string }
  | { type: 'error'; text: string };

export interface UiMessage {
  key: string;
  persistedId?: string;
  role: 'user' | 'assistant';
  blocks: DisplayBlock[];
  checkpoint?: string | null;
  // For a user message: the live restore state of its turn while it runs.
  // 'pending' = no edit yet (placeholder row, disabled Restore); 'ready' = a
  // "before" version exists. Completed turns derive their row from the assistant
  // reply's persisted checkpoint instead, so this is only set during a run.
  restore?: { status: 'pending' | 'ready'; checkpoint?: string | null };
}

function summarizeTool(result: string): { status: 'ok' | 'error'; summary?: string } {
  try {
    const parsed = JSON.parse(result);
    if (parsed && typeof parsed === 'object') {
      if (parsed.ok === false) return { status: 'error', summary: parsed.error ?? 'failed' };
      return { status: 'ok', summary: parsed.message ?? undefined };
    }
  } catch {
    /* non-JSON */
  }
  return { status: 'ok' };
}

// The live transcript of the currently/most-recently running thread. Kept in an
// external store; replaced (never mutated in place) on every change so
// useSyncExternalStore re-renders subscribers.
export type LiveSnapshot = {
  // The thread these `messages` belong to (set at run start, persists after the
  // run ends until the next run). A panel shows these only when its own threadId
  // matches; otherwise it shows its own DB-hydrated history.
  liveThreadId: Id<'editorAgentThreads'> | null;
  messages: UiMessage[];
  // The user message whose turn is running. Drives its live restore row.
  activeUserKey: string | null;
};

const EMPTY_SNAPSHOT: LiveSnapshot = { liveThreadId: null, messages: [], activeUserKey: null };

export type StartArgs = {
  threadId: Id<'editorAgentThreads'>;
  projectId: Id<'projects'>;
  prompt: string;
  /** Prior transcript (DB-hydrated). Seeds history + the live message list. */
  baseMessages: UiMessage[];
  /**
   * The element the user had selected when they sent this turn (from the
   * "Share selection" checkbox). Attached to this turn's model message only,
   * never the persisted bubble, so it is a one-shot targeting hint rather than
   * context replayed on every later turn.
   */
  selectionContext?: SelectionContext | null;
  /**
   * When set (no `ANTHROPIC_API_KEY` configured on a local/desktop install),
   * executes the chat turn via the local coding agent CLI (`claude-code` or
   * `codex`) connected to `statecraft mcp`.
   */
  localAgentClientId?: string;
};

function isMutatingChatToolSummary(summary: string): boolean {
  return (
    summary.startsWith('Committed state ') ||
    summary.startsWith('Deleted state ') ||
    summary.startsWith('Wired transition ') ||
    summary === 'Deleted transition'
  );
}

function buildLocalAgentChatPrompt(
  history: AnthropicMessage[],
  turnContent: string,
): string {
  const recent = history.slice(-6);
  if (recent.length === 0) return turnContent;
  const transcript = recent
    .map((m) => {
      const roleLabel = m.role === 'user' ? 'User' : 'Assistant';
      const body = typeof m.content === 'string' ? m.content : '';
      return `${roleLabel}: ${body}`;
    })
    .join('\n\n');
  return `Prior conversation:\n${transcript}\n\nLatest user request:\n${turnContent}`;
}

function blocksFromLocalAgentSnapshot(snap: LocalAgentRunSnapshot): DisplayBlock[] {
  const toolActs = snap.activities.filter((a) => a.kind === 'tool');
  const isTerminal =
    snap.state === 'succeeded' ||
    snap.state === 'failed' ||
    snap.state === 'cancelled';

  const blocks: DisplayBlock[] = toolActs.map((act, idx) => ({
    type: 'tool',
    id: act.id,
    name: act.text,
    input: {},
    status: isTerminal || idx < toolActs.length - 1 ? 'ok' : 'running',
  }));

  if (snap.state === 'succeeded') {
    const reply = snap.resultText?.trim() || snap.headline;
    if (reply) {
      blocks.push({ type: 'text', text: reply });
    }
  } else if (snap.state === 'failed') {
    blocks.push({
      type: 'error',
      text: snap.error || snap.headline || 'Coding agent chat turn failed.',
    });
  }
  return blocks;
}

// Renders the shared selection into a compact block appended to the user's
// prompt for the model. Kept terse: it rides one turn, and the source snippet
// already carries the element's `data-pid` for the agent to locate it.
function formatSelectionContext(sel: SelectionContext): string {
  const where =
    sel.frameKind === 'state'
      ? `state "${sel.frameName}" (id: \`${sel.stateId}\`)`
      : `canvas draft "${sel.frameName}" (id: \`${sel.stateId}\`)`;
  return [
    '---',
    `The user has selected a specific element on the canvas to target: \`<${sel.elementName}>\` in ${where}. Focus your edits on this element unless the request clearly implies otherwise; locate it in the frame's source by its \`data-pid\`.`,
    '',
    'Selected element source:',
    '```',
    sel.source,
    '```',
  ].join('\n');
}

export type EditorChatRunValue = {
  /** Non-null while a run is in flight (drives the list pulse + panel mode). */
  runningThreadId: Id<'editorAgentThreads'> | null;
  subscribe: (cb: () => void) => () => void;
  getSnapshot: () => LiveSnapshot;
  start: (args: StartArgs) => Promise<void>;
  stop: () => void;
  restore: (checkpointJson: string | null | undefined) => Promise<void>;
};

const EditorChatRunContext = createContext<EditorChatRunValue | null>(null);

export function useEditorChatRun(): EditorChatRunValue {
  const ctx = useContext(EditorChatRunContext);
  if (!ctx) throw new Error('useEditorChatRun must be used within EditorChatRunProvider');
  return ctx;
}

export const EditorChatRunProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const project = useProject();
  const { activeAdapter } = useDesignSystem();
  const authToken = useAuthToken();
  const appendMessage = useMutation(api.editorAgent.appendMessage);

  const activeProjectId = project.activeProjectId;

  // --- live external store (hot path) ---------------------------------------
  const snapshotRef = useRef<LiveSnapshot>(EMPTY_SNAPSHOT);
  const listenersRef = useRef(new Set<() => void>());
  const emit = useCallback(() => {
    for (const l of listenersRef.current) l();
  }, []);
  const subscribe = useCallback((cb: () => void) => {
    listenersRef.current.add(cb);
    return () => {
      listenersRef.current.delete(cb);
    };
  }, []);
  const getSnapshot = useCallback(() => snapshotRef.current, []);
  const seedLive = useCallback(
    (threadId: Id<'editorAgentThreads'>, messages: UiMessage[], activeUserKey: string | null) => {
      snapshotRef.current = { liveThreadId: threadId, messages, activeUserKey };
      emit();
    },
    [emit],
  );
  const patchLive = useCallback(
    (patch: Partial<LiveSnapshot>) => {
      snapshotRef.current = { ...snapshotRef.current, ...patch };
      emit();
    },
    [emit],
  );
  const updateMessage = useCallback(
    (key: string, fn: (m: UiMessage) => UiMessage) => {
      snapshotRef.current = {
        ...snapshotRef.current,
        messages: snapshotRef.current.messages.map((m) => (m.key === key ? fn(m) : m)),
      };
      emit();
    },
    [emit],
  );

  // --- run lifecycle state --------------------------------------------------
  const [runningThreadId, setRunningThreadId] = useState<Id<'editorAgentThreads'> | null>(null);
  const runningRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  // Why the current run is being aborted, so cleanup can branch (a project-left
  // abort must not re-pin the user back into the project they just left).
  const abortReasonRef = useRef<'stop' | 'project-left' | null>(null);

  // Keep async closures pointed at the freshest surfaces without re-creating
  // `start`. `liveRef` mirrors the active project's mutators so tool closures
  // target the current project after a mid-run agent switch.
  const authTokenRef = useRef<string | null | undefined>(authToken);
  authTokenRef.current = authToken;
  const adapterRef = useRef(activeAdapter);
  adapterRef.current = activeAdapter;
  const liveRef = useRef({
    activeProjectId,
    activeProject: null as Project | null,
    workspaceProjects: [] as Array<{ id: string; name: string; framework: 'react' | 'vue' }>,
    project,
  });
  liveRef.current = {
    activeProjectId,
    activeProject: project.projects.find((p) => p.id === activeProjectId) ?? null,
    workspaceProjects: project.projects.map((p) => ({
      id: p.id,
      name: p.name,
      framework: p.framework ?? 'react',
    })),
    project,
  };

  // --- project navigation helpers (shared by tools + restore) ---------------
  const waitForProject = useCallback(
    (id: string, timeoutMs = 10000): Promise<{ ok: boolean; error?: string }> =>
      new Promise((resolve) => {
        const start = Date.now();
        const tick = () => {
          if (liveRef.current.activeProjectId === id) {
            setTimeout(() => resolve({ ok: true }), 450);
            return;
          }
          if (Date.now() - start > timeoutMs) {
            resolve({ ok: false, error: `Timed out opening project ${id}.` });
            return;
          }
          setTimeout(tick, 120);
        };
        tick();
      }),
    [],
  );

  const selectProject = useCallback(
    async (id: string): Promise<{ ok: boolean; error?: string }> => {
      if (liveRef.current.activeProjectId === id) return { ok: true };
      if (!liveRef.current.workspaceProjects.some((p) => p.id === id)) {
        return { ok: false, error: `No project ${id} in this workspace.` };
      }
      liveRef.current.project.setActiveProjectId(id);
      return waitForProject(id);
    },
    [waitForProject],
  );

  const createProject = useCallback(
    async (args: {
      name: string;
      goal: string;
      designSystemId: string;
      framework: 'react' | 'vue';
    }): Promise<{ ok: boolean; projectId?: string; error?: string }> => {
      const workspaceId = liveRef.current.project.activeWorkspaceId;
      if (!workspaceId) return { ok: false, error: 'No active workspace.' };
      const initialCode =
        args.framework === 'vue' ? '<template>\n  <div>New state</div>\n</template>\n' : '';
      const draft: Project = {
        id: '',
        slug: '',
        name: args.name,
        goal: args.goal,
        description: '',
        designSystemId: args.designSystemId,
        version: 1,
        snapshots: [],
        comments: [],
        states: [{ id: `state-${Date.now()}`, name: 'Initial State', nodes: [], code: initialCode }],
        transitions: [],
        framework: args.framework,
      };
      try {
        const { id } = await createProjectFile(draft, workspaceId);
        liveRef.current.project.setActiveProjectId(id);
        const res = await waitForProject(id, 14000);
        return res.ok ? { ok: true, projectId: id } : { ok: false, error: res.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    [waitForProject],
  );

  // --- the run ---------------------------------------------------------------
  const start = useCallback(
    async ({
      threadId,
      projectId,
      prompt,
      baseMessages,
      selectionContext,
      localAgentClientId,
    }: StartArgs) => {
      if (runningRef.current) return; // one run at a time
      const text = prompt.trim();
      if (!text) return;
      // The model sees the prompt + any shared selection; the displayed/persisted
      // bubble (below) stays the plain typed text so history isn't poisoned.
      const turnContent = selectionContext
        ? `${text}\n\n${formatSelectionContext(selectionContext)}`
        : text;
      const workspaceId = liveRef.current.project.activeWorkspaceId;
      if (!workspaceId) return;

      const userMsg: UiMessage = {
        key: `u-${Date.now()}`,
        role: 'user',
        blocks: [{ type: 'text', text }],
        restore: { status: 'pending' },
      };
      const assistantKey = `a-${Date.now()}`;

      // Build the API conversation from prior text turns + this prompt. Tool
      // calls / thinking are display-only; the agent re-reads project state via
      // tools each turn, so a clean text history stays valid.
      const history: AnthropicMessage[] = baseMessages
        .map((m) => {
          const t = m.blocks
            .filter((b): b is Extract<DisplayBlock, { type: 'text' }> => b.type === 'text')
            .map((b) => b.text)
            .join('\n')
            .trim();
          if (!t) return null;
          return { role: m.role, content: t } as AnthropicMessage;
        })
        .filter((m): m is AnthropicMessage => m !== null);

      // Seed the live store with the prior transcript + this turn.
      seedLive(
        threadId,
        [...baseMessages, userMsg, { key: assistantKey, role: 'assistant', blocks: [] }],
        userMsg.key,
      );
      void appendMessage({ threadId, role: 'user', blocks: JSON.stringify(userMsg.blocks) });

      // On the agent's first edit to a project, capture a deduped "before"
      // version (the turn's restore point) in that project's shared Versions.
      // For the local coding-agent MCP path, pre-capture the deduped "before"
      // version id before the subprocess runs so server-pushed Yjs updates
      // cannot race ahead of the poll loop, while still attaching it to the
      // recorder only if a mutating tool actually runs.
      const preCapturedBeforeId =
        localAgentClientId && liveRef.current.activeProjectId === projectId
          ? (liveRef.current.project.createAgentSnapshot({ phase: 'before', dedupe: true }) ??
            null)
          : undefined;
      const recorder = new VersionRecorder((pid) => {
        if (pid === projectId && preCapturedBeforeId !== undefined) {
          return preCapturedBeforeId;
        }
        if (liveRef.current.activeProjectId !== pid) return null;
        return liveRef.current.project.createAgentSnapshot({ phase: 'before', dedupe: true }) ?? null;
      });
      const markTurnEdited = () => {
        const cp = recorder.toJSON();
        if (!cp) return;
        updateMessage(userMsg.key, (m) => ({ ...m, restore: { status: 'ready', checkpoint: cp } }));
      };

      const controller = new AbortController();
      abortRef.current = controller;
      abortReasonRef.current = null;
      runningRef.current = true;
      setRunningThreadId(threadId);

      // `workingBlocks` is the source of truth for the streaming assistant
      // message; `commit` mirrors it into the live store.
      let workingBlocks: DisplayBlock[] = [];
      const commit = (next: DisplayBlock[]) => {
        workingBlocks = next;
        updateMessage(assistantKey, (m) => ({ ...m, blocks: next }));
      };
      const appendTextDelta = (delta: string) => {
        const last = workingBlocks[workingBlocks.length - 1];
        if (last && last.type === 'text') {
          commit([...workingBlocks.slice(0, -1), { ...last, text: last.text + delta }]);
        } else {
          commit([...workingBlocks, { type: 'text', text: delta }]);
        }
      };

      if (localAgentClientId) {
        let localRunId: string | null = null;
        const onAbort = () => {
          if (localRunId) {
            void cancelLocalAgentImport(localRunId).catch(() => undefined);
          }
        };
        controller.signal.addEventListener('abort', onAbort, { once: true });
        try {
          const selectedStateIds = selectionContext?.stateId
            ? [selectionContext.stateId]
            : liveRef.current.project.activeStateId
              ? [liveRef.current.project.activeStateId]
              : undefined;
          let snap: LocalAgentRunSnapshot | null = await startLocalAgentImport({
            client: localAgentClientId,
            folder: null,
            workspaceRef: workspaceId as string,
            task: {
              kind: 'editor_chat',
              projectId: projectId as string,
              selectedStateIds,
              prompt: buildLocalAgentChatPrompt(history, turnContent),
            },
          });
          localRunId = snap.runId;
          commit(blocksFromLocalAgentSnapshot(snap));

          while (!controller.signal.aborted && snap && snap.state === 'running') {
            await new Promise<void>((resolve) => {
              const t = window.setTimeout(resolve, 500);
              controller.signal.addEventListener(
                'abort',
                () => {
                  window.clearTimeout(t);
                  resolve();
                },
                { once: true },
              );
            });
            if (controller.signal.aborted) break;
            const next = await getLocalAgentImport(localRunId);
            if (next) {
              snap = next;
              if (
                next.activities.some(
                  (a) => a.kind === 'tool' && isMutatingChatToolSummary(a.text),
                )
              ) {
                recorder.recordBefore(projectId);
                markTurnEdited();
              }
              commit(blocksFromLocalAgentSnapshot(next));
            }
          }

          if (
            !controller.signal.aborted &&
            snap &&
            snap.activities.some(
              (a) => a.kind === 'tool' && isMutatingChatToolSummary(a.text),
            )
          ) {
            recorder.recordBefore(projectId);
            markTurnEdited();
            // Let any trailing Yjs subscription delta land before snapshotting "after".
            await new Promise((r) => window.setTimeout(r, 350));
          }
        } catch (err) {
          if (!controller.signal.aborted) {
            commit([
              ...workingBlocks,
              {
                type: 'error',
                text: err instanceof Error ? err.message : String(err),
              },
            ]);
          }
        } finally {
          controller.signal.removeEventListener('abort', onAbort);
        }
      } else {
        const framework = liveRef.current.activeProject?.framework ?? 'react';
        const activeProject = liveRef.current.activeProject;
        const system = buildEditorSystemPrompt({
          activeProject: activeProject
            ? { id: activeProject.id, name: activeProject.name, goal: activeProject.goal, framework }
            : null,
          workspaceProjects: liveRef.current.workspaceProjects,
          dsAdapter: adapterRef.current,
          framework,
        });

        const toolCtx: EditorToolContext = {
          getActiveProject: () => liveRef.current.activeProject,
          getActiveProjectId: () => liveRef.current.activeProjectId,
          getWorkspaceProjects: () => liveRef.current.workspaceProjects,
          getActiveDesignSystemId: () => liveRef.current.activeProject?.designSystemId ?? null,
          selectProject,
          createProject,
          addState: (s) => liveRef.current.project.addState(s),
          updateStateCode: (id, code) => liveRef.current.project.updateStateCode(id, code),
          updateState: (id, u) => liveRef.current.project.updateState(id, u),
          removeState: (id) => liveRef.current.project.removeState(id),
          addTransition: (t) => liveRef.current.project.addTransition(t),
          updateTransition: (id, u) => liveRef.current.project.updateTransition(id, u),
          removeTransition: (id) => liveRef.current.project.removeTransition(id),
          addFrame: (frame) => liveRef.current.project.addFrame(frame),
          recordCheckpoint: (pid) => {
            recorder.recordBefore(pid);
            markTurnEdited();
          },
        };
        const { apiTools, toolsByName } = makeEditorTools(toolCtx);

        await runEditorAgentLoop({
          siteUrl: SITE_URL,
          getAuthToken: async () => authTokenRef.current ?? null,
          workspaceId: workspaceId as string,
          runId: assistantKey,
          system,
          apiTools,
          toolsByName,
          messages: [...history, { role: 'user', content: turnContent }],
          signal: controller.signal,
          onTextDelta: appendTextDelta,
          onThinkingDelta: (delta) => {
            const last = workingBlocks[workingBlocks.length - 1];
            if (last && last.type === 'thinking') {
              commit([...workingBlocks.slice(0, -1), { ...last, text: last.text + delta }]);
            } else {
              commit([...workingBlocks, { type: 'thinking', text: delta }]);
            }
          },
          onToolStart: ({ id, name, input: toolInput }) => {
            commit([...workingBlocks, { type: 'tool', id, name, input: toolInput, status: 'running' }]);
          },
          onToolResult: (toolUseId, _name, result) => {
            const { status, summary } = summarizeTool(result);
            commit(
              workingBlocks.map((b) =>
                b.type === 'tool' && b.id === toolUseId ? { ...b, status, summary } : b,
              ),
            );
          },
          onError: (message) => {
            commit([...workingBlocks, { type: 'error', text: message }]);
          },
        });
      }

      runningRef.current = false;
      setRunningThreadId(null);
      abortRef.current = null;

      // Capture an "after" version per edited project (skipped on abort,
      // where there is no meaningful result). Switches to each edited project
      // to snapshot it.
      if (!controller.signal.aborted) {
        for (const pid of recorder.touchedProjectIds()) {
          if (liveRef.current.activeProjectId !== pid) {
            const sel = await selectProject(pid);
            if (!sel.ok) continue;
          }
          recorder.setAfter(
            pid,
            liveRef.current.project.createAgentSnapshot({ phase: 'after' }) ?? null,
          );
        }
      }

      // Persist the finished assistant message + its version pointers.
      const checkpointJson = recorder.toJSON();
      const res = await appendMessage({
        threadId,
        role: 'assistant',
        blocks: JSON.stringify(workingBlocks),
        checkpoint: checkpointJson ?? undefined,
      });
      updateMessage(assistantKey, (m) => ({ ...m, persistedId: res.id, checkpoint: checkpointJson }));
      patchLive({ activeUserKey: null });

      // Re-pin to the conversation's project if the agent navigated away, but
      // never when the user themselves left the project (that abort reason).
      if (
        abortReasonRef.current !== 'project-left' &&
        liveRef.current.activeProjectId !== projectId
      ) {
        void selectProject(projectId);
      }
    },
    [appendMessage, selectProject, createProject, seedLive, patchLive, updateMessage],
  );

  const stop = useCallback(() => {
    if (!abortRef.current) return;
    abortReasonRef.current = 'stop';
    abortRef.current.abort();
    runningRef.current = false;
    setRunningThreadId(null);
  }, []);

  const restore = useCallback(
    async (checkpointJson: string | null | undefined) => {
      // If a turn is mid-flight, stop it first. Restoring reverts to the turn's
      // "before", so letting the agent keep editing would fight the rollback.
      if (abortRef.current) {
        abortReasonRef.current = 'stop';
        abortRef.current.abort();
        runningRef.current = false;
        setRunningThreadId(null);
      }
      const versions = parseTurnVersions(checkpointJson);
      if (versions) {
        await restoreTurnVersions(versions, {
          selectProject,
          getActiveProjectId: () => liveRef.current.activeProjectId,
          restoreSnapshot: (id) => liveRef.current.project.restoreSnapshot(id),
        });
        return;
      }
      // Legacy path: messages persisted before versions used a full-content blob.
      const data = parseCheckpoint(checkpointJson);
      if (!data) return;
      await restoreCheckpoint(data, {
        selectProject,
        getActiveProjectId: () => liveRef.current.activeProjectId,
        replaceProjectContent: (d) => liveRef.current.project.replaceProjectContent(d),
      });
    },
    [selectProject],
  );

  // Abort when the user leaves the project (activeProjectId → null). The agent
  // only ever selects valid project ids, never null, so this is unambiguous.
  const prevProjectIdRef = useRef(activeProjectId);
  useEffect(() => {
    const prev = prevProjectIdRef.current;
    prevProjectIdRef.current = activeProjectId;
    if (runningRef.current && activeProjectId == null && prev != null) {
      abortReasonRef.current = 'project-left';
      abortRef.current?.abort();
      runningRef.current = false;
      setRunningThreadId(null);
    }
  }, [activeProjectId]);

  // Abort on teardown (leaving the editor entirely).
  useEffect(
    () => () => {
      abortReasonRef.current = 'project-left';
      abortRef.current?.abort();
    },
    [],
  );

  const value = useMemo<EditorChatRunValue>(
    () => ({ runningThreadId, subscribe, getSnapshot, start, stop, restore }),
    [runningThreadId, subscribe, getSnapshot, start, stop, restore],
  );

  return <EditorChatRunContext.Provider value={value}>{children}</EditorChatRunContext.Provider>;
};
