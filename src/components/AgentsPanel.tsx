import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useMutation } from '../../server/runtime/react';
import { api } from '../../backend/_generated/api';
import type { Id } from '../../backend/_generated/dataModel';
import { useProject } from '../store/ProjectContext';
import { useEditorChatRun } from '../store/EditorChatRunContext';
import { useDock } from './dock/DockContext';
import { ChatPanel } from './ChatPanel';
import { Button, IconButton, Input, MenuItem, Pulse, Row, Stack, Text } from '../ui';
import { ChatBar } from '../ui/Chat/Chat';

type ThreadRow = {
  id: Id<'editorAgentThreads'>;
  title: string;
  createdAt: number;
  updatedAt: number;
};

// Relative "2m ago / yesterday / Jun 8" timestamp for the chat list. Falls back
// to an absolute date past a week.
function formatRelative(ts: number): string {
  const diff = Date.now() - ts;
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const days = Math.floor(hr / 24);
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// The "Agents" tab: a per-project list of Claude chats (ChatGPT/Claude-style)
// you drill into. Owns the list ⇄ conversation navigation; the conversation
// itself (streaming, tools, versions) lives in ChatPanel. Each project has its
// own independent list — `listThreads` re-queries on the active project, and a
// project switch resets back to the list.
export const AgentsPanel: React.FC = () => {
  const project = useProject();
  const activeProjectId = project.activeProjectId;
  const projectId = (activeProjectId ?? null) as Id<'projects'> | null;

  const threadsQuery = useQuery(
    api.editorAgent.listThreads,
    projectId ? { projectId } : 'skip',
  );
  const adoptLegacy = useMutation(api.editorAgent.adoptLegacy);
  const renameThread = useMutation(api.editorAgent.renameThread);
  const deleteThread = useMutation(api.editorAgent.deleteThread);

  const run = useEditorChatRun();
  const runningThreadId = run.runningThreadId;
  const {
    pendingAgentSelectionIntent,
    consumeAgentChatIntent,
    setActiveAgentConversation,
  } = useDock();

  const threads: ThreadRow[] = useMemo(
    () => threadsQuery?.threads ?? [],
    [threadsQuery],
  );
  const legacyCount = threadsQuery?.legacyCount ?? 0;

  // 'list' = the chat list; 'conversation' = a single chat open. A null
  // activeThreadId in 'conversation' is a brand-new chat not yet persisted.
  const [view, setView] = useState<'list' | 'conversation'>('list');
  const [activeThreadId, setActiveThreadId] = useState<Id<'editorAgentThreads'> | null>(null);
  const [openTitle, setOpenTitle] = useState<string | null>(null);
  // Pre-check "Share selection" when a new chat is opened via the inspector's
  // "Ask for changes" button. Reset on any other navigation so it never leaks
  // into an existing thread.
  const [newChatShareSelection, setNewChatShareSelection] = useState(false);
  // Monotonic token passed to ChatPanel to check "Share selection", snapshot
  // the current selection, and focus the composer without discarding the thread.
  const [attachSelectionToken, setAttachSelectionToken] = useState(0);

  // Keep the freshest persisted title for the header and dock conversation state.
  const headerTitle =
    threads.find((t) => t.id === activeThreadId)?.title ?? openTitle;

  // Publish active conversation state to DockContext so SelectionInspector can
  // offer "Attach to chat" vs. "Ask for changes". Cleared on unmount so a
  // closed/unmounted AgentsPanel never leaves stale state behind.
  useEffect(() => {
    if (!projectId || view !== 'conversation') {
      setActiveAgentConversation(null);
    } else {
      setActiveAgentConversation({
        threadId: activeThreadId,
        title: headerTitle ?? null,
      });
    }
  }, [projectId, view, activeThreadId, headerTitle, setActiveAgentConversation]);

  useEffect(() => {
    return () => {
      setActiveAgentConversation(null);
    };
  }, [setActiveAgentConversation]);

  // Reset to the project's own list whenever the active project changes — but
  // NOT while a run is in flight. A run can switch the active project as it
  // works (whole-workspace agent), and we don't want that to bump the user out
  // of the conversation they're watching. A genuine *user* project switch nulls
  // `activeProjectId`, which unmounts this panel entirely (App shows the
  // chrome-less skeleton), so it remounts fresh for the next project anyway.
  const runningRef = useRef(runningThreadId);
  runningRef.current = runningThreadId;
  useEffect(() => {
    if (runningRef.current) return;
    setView('list');
    setActiveThreadId(null);
    setOpenTitle(null);
  }, [activeProjectId]);

  // Consume the inspector's "Ask for changes" / "Attach to chat" intent.
  // Placed after the project-reset effect above so it wins if React batches them.
  const viewRef = useRef(view);
  viewRef.current = view;
  useEffect(() => {
    if (pendingAgentSelectionIntent == null) return;
    if (
      pendingAgentSelectionIntent.mode === 'attach' &&
      viewRef.current === 'conversation'
    ) {
      setAttachSelectionToken((t) => t + 1);
    } else {
      setView('conversation');
      setActiveThreadId(null);
      setOpenTitle(null);
      setNewChatShareSelection(true);
      setAttachSelectionToken((t) => t + 1);
    }
    consumeAgentChatIntent();
  }, [pendingAgentSelectionIntent, consumeAgentChatIntent]);

  // Lazily migrate any pre-threads single-chat messages into one thread, once
  // per project (idempotent server-side too). The list re-query surfaces it.
  const adoptedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!projectId) return;
    if (legacyCount <= 0) return;
    if (adoptedForRef.current === projectId) return;
    adoptedForRef.current = projectId;
    void adoptLegacy({ projectId });
  }, [projectId, legacyCount, adoptLegacy]);

  const openThread = useCallback((t: ThreadRow) => {
    setActiveThreadId(t.id);
    setOpenTitle(t.title);
    setNewChatShareSelection(false);
    setView('conversation');
  }, []);

  const newChat = useCallback(() => {
    setActiveThreadId(null);
    setOpenTitle(null);
    setNewChatShareSelection(false);
    setView('conversation');
  }, []);

  const onThreadCreated = useCallback(
    (id: Id<'editorAgentThreads'>, title: string) => {
      setActiveThreadId(id);
      setOpenTitle(title);
    },
    [],
  );

  const backToList = useCallback(() => {
    setView('list');
    setActiveThreadId(null);
    setOpenTitle(null);
    setNewChatShareSelection(false);
  }, []);

  const handleRename = useCallback(
    (id: Id<'editorAgentThreads'>, title: string) => {
      void renameThread({ threadId: id, title });
    },
    [renameThread],
  );

  const handleDelete = useCallback(
    (id: Id<'editorAgentThreads'>) => {
      // Guard: if the open thread is deleted from elsewhere, fall back to list.
      if (activeThreadId === id) backToList();
      void deleteThread({ threadId: id });
    },
    [activeThreadId, backToList, deleteThread],
  );

  if (!projectId) return null;

  if (view === 'conversation') {
    return (
      <ChatPanel
        threadId={activeThreadId}
        projectId={projectId}
        threadTitle={headerTitle}
        onBack={backToList}
        onThreadCreated={onThreadCreated}
        initialShareSelection={activeThreadId === null ? newChatShareSelection : false}
        attachSelectionToken={attachSelectionToken}
      />
    );
  }

  return (
    <ChatListView
      threads={threads}
      loading={threadsQuery === undefined}
      importing={legacyCount > 0}
      runningThreadId={runningThreadId}
      onOpen={openThread}
      onNew={newChat}
      onRename={handleRename}
      onDelete={handleDelete}
    />
  );
};

const ChatListView: React.FC<{
  threads: ThreadRow[];
  loading: boolean;
  importing: boolean;
  runningThreadId: Id<'editorAgentThreads'> | null;
  onOpen: (t: ThreadRow) => void;
  onNew: () => void;
  onRename: (id: Id<'editorAgentThreads'>, title: string) => void;
  onDelete: (id: Id<'editorAgentThreads'>) => void;
}> = ({ threads, loading, importing, runningThreadId, onOpen, onNew, onRename, onDelete }) => {
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [confirmingId, setConfirmingId] = useState<string | null>(null);

  const startRename = (t: ThreadRow) => {
    setEditingId(t.id);
    setDraft(t.title);
    setConfirmingId(null);
  };
  const commitRename = (t: ThreadRow) => {
    const next = draft.trim();
    if (next && next !== t.title) onRename(t.id, next);
    setEditingId(null);
  };

  return (
    <Stack grow minHeight={0}>
      <ChatBar edge="bottom">
        <Button size="sm" fullWidth onClick={onNew}>
          ＋ New chat
        </Button>
      </ChatBar>

      <Stack grow scroll paddingY={1.5} paddingX={2} role="list">
        {importing && <EmptyHint>Importing previous chat…</EmptyHint>}
        {!importing && !loading && threads.length === 0 && (
          <EmptyHint>
            No chats yet. Start one with “＋ New chat” — ask Statecraft to build or
            edit your canvas.
          </EmptyHint>
        )}

        {threads.map((t) => {
          const isEditing = editingId === t.id;
          const isRunningRow = t.id === runningThreadId;
          const showActions = hoveredId === t.id || isEditing || confirmingId === t.id;
          if (isEditing) {
            return (
              <Row key={t.id} gap={2.5} paddingY={2} paddingX={2.5}>
                <Input
                  size="sm"
                  autoFocus
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      commitRename(t);
                    } else if (e.key === 'Escape') {
                      setEditingId(null);
                    }
                  }}
                  onBlur={() => commitRename(t)}
                />
              </Row>
            );
          }
          return (
            <MenuItem key={t.id} asChild role="listitem">
              <div
                onMouseEnter={() => setHoveredId(t.id)}
                onMouseLeave={() => setHoveredId((cur) => (cur === t.id ? null : cur))}
                onClick={() => {
                  if (confirmingId !== t.id) onOpen(t);
                }}
              >
                <Stack grow>
                  <Text as="div" size="sm" tone="primary" truncate>
                    {t.title}
                  </Text>
                  <Row gap={1}>
                    {isRunningRow ? (
                      <>
                        <Pulse size={6} tone="accent" />
                        <Text size="2xs" tone="secondary">Working…</Text>
                      </>
                    ) : (
                      <Text size="2xs" tone="secondary">{formatRelative(t.updatedAt)}</Text>
                    )}
                  </Row>
                </Stack>

                {confirmingId === t.id ? (
                  <Row gap={1} noShrink onClick={(e) => e.stopPropagation()}>
                    <Button
                      variant="danger"
                      size="sm"
                      onClick={() => {
                        onDelete(t.id);
                        setConfirmingId(null);
                      }}
                      title="Confirm delete"
                    >
                      Delete
                    </Button>
                    <Button variant="link" size="sm" onClick={() => setConfirmingId(null)} title="Cancel">
                      Cancel
                    </Button>
                  </Row>
                ) : (
                  showActions && (
                    <Row gap={0.5} noShrink onClick={(e) => e.stopPropagation()}>
                      <IconButton size="sm" label="Rename" onClick={() => startRename(t)}>
                        ✎
                      </IconButton>
                      <IconButton size="sm" label="Delete" onClick={() => setConfirmingId(t.id)}>
                        ✕
                      </IconButton>
                    </Row>
                  )
                )}
              </div>
            </MenuItem>
          );
        })}
      </Stack>
    </Stack>
  );
};

const EmptyHint: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <Stack paddingY={6} paddingX={4}>
    <Text as="div" size="xs" tone="tertiary" align="center" lineHeight="normal">
      {children}
    </Text>
  </Stack>
);

export default AgentsPanel;
