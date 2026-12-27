import React, {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useQuery, useMutation } from '../../server/runtime/react';
import { api } from '../../backend/_generated/api';
import type { Id } from '../../backend/_generated/dataModel';
import { useProject } from '../store/ProjectContext';
import {
  useEditorChatRun,
  type DisplayBlock,
  type UiMessage,
} from '../store/EditorChatRunContext';
import { useSelectionContext, type SelectionContext } from '../hooks/useSelectionContext';
import {
  canManageLocalMachine,
  getMcpStatus,
  type McpClientStatus,
} from '../lib/localMachine';
import { ChevronLeftIcon } from '@radix-ui/react-icons';
import { Button, Checkbox, IconButton, Row, Stack, Text, Textarea, TextLink } from '../ui';
import { ChatBar, ChatError, ChatMessage, ChatStatus, ChatThought, ChatToolCall } from '../ui/Chat/Chat';

// Title for a new chat, derived from its first user message (no LLM call).
// Mirrors the backend's `deriveTitleFromBlocks` fallback for adopted threads.
function deriveThreadTitle(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, 40) : 'New chat';
}

// A single open conversation. The run loop itself lives in the root-level
// `EditorChatRunContext` (so a run survives navigating away); this component is
// the view. When this thread is the engine's live thread it renders the
// engine's streaming transcript; otherwise it renders its own DB-hydrated
// history. New chats persist only on first send (create-on-first-send).
export const ChatPanel: React.FC<{
  /** The open thread, or `null` for a brand-new chat not yet persisted. */
  threadId: Id<'editorAgentThreads'> | null;
  /** The project this conversation lives in (stable for the panel's lifetime). */
  projectId: Id<'projects'>;
  /** Current thread title for the header (ignored when `threadId` is null). */
  threadTitle: string | null;
  /** Return to the chat list. */
  onBack: () => void;
  /** Fired once when a new chat's thread row is created on first send. */
  onThreadCreated: (threadId: Id<'editorAgentThreads'>, title: string) => void;
  /** Pre-check "Share selection" — set when opened via the inspector's button. */
  initialShareSelection?: boolean;
  /** Incremented by AgentsPanel when the user clicks "Attach to chat" or "Ask for changes". */
  attachSelectionToken?: number;
}> = ({
  threadId,
  projectId,
  threadTitle,
  onBack,
  onThreadCreated,
  initialShareSelection,
  attachSelectionToken,
}) => {
  const project = useProject();
  const run = useEditorChatRun();
  const selectionContext = useSelectionContext();
  const live = useSyncExternalStore(run.subscribe, run.getSnapshot);
  const createThread = useMutation(api.editorAgent.createThread);
  const workspaceId = project.activeWorkspaceId;

  const chatContext = useQuery(
    api.editorAgent.getEditorChatContext,
    workspaceId ? { workspaceId } : 'skip',
  );
  const messagesQuery = useQuery(
    api.editorAgent.listMessages,
    threadId ? { threadId } : 'skip',
  );

  // Is this panel's thread the one the engine is streaming into? Is a run in
  // flight for it? Is another thread running, so we block a second run?
  const isThisThreadLive = threadId !== null && live.liveThreadId === threadId;
  const isRunning = threadId !== null && run.runningThreadId === threadId;
  const otherThreadRunning = run.runningThreadId !== null && run.runningThreadId !== threadId;

  const [localMessages, setLocalMessages] = useState<UiMessage[]>([]);
  const [input, setInput] = useState('');
  const [sendError, setSendError] = useState<string | null>(null);
  // "Share selection" attaches the snapshotted (or currently-selected) element
  // to the next send. Seeded on from the inspector's "Ask for changes" /
  // "Attach to chat" entry points.
  const [shareSelection, setShareSelection] = useState(initialShareSelection ?? false);
  const [pinnedSelection, setPinnedSelection] = useState<SelectionContext | null>(
    initialShareSelection ? selectionContext : null,
  );
  const scrollRef = useRef<HTMLElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Hydrate DB history for a thread that isn't the engine's live one (the live
  // thread's transcript comes from the engine store). Never re-hydrate the same
  // thread twice. A null threadId is a brand-new unsaved chat: start empty.
  const hydratedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (isThisThreadLive) return;
    if (threadId === null) {
      hydratedForRef.current = null;
      setLocalMessages([]);
      return;
    }
    if (messagesQuery === undefined) return;
    if (hydratedForRef.current === threadId) return;
    hydratedForRef.current = threadId;
    setLocalMessages(
      messagesQuery.map((row) => ({
        key: row.id,
        persistedId: row.id,
        role: row.role === 'assistant' ? 'assistant' : 'user',
        blocks: safeParseBlocks(row.blocks),
        checkpoint: row.checkpoint,
      })),
    );
  }, [threadId, messagesQuery, isThisThreadLive]);

  const displayMessages = isThisThreadLive ? live.messages : localMessages;
  const activeUserKey = isThisThreadLive ? live.activeUserKey : null;

  // Snapshot the latest selectionContext via ref so attachSelectionToken
  // captures what was selected when clicked without re-firing on every selection change.
  const selectionContextRef = useRef(selectionContext);
  const readyRef = useRef(false);
  const busyRef = useRef(false);

  // --- Readiness / empty state ----------------------------------------------
  const keyInfo = chatContext?.keyInfo;
  const platformKeyConfigured = chatContext?.platformKeyConfigured ?? false;
  const hasByoKey = keyInfo?.hasKey ?? false;
  const hasApiKey = hasByoKey || platformKeyConfigured;
  const localMachine = canManageLocalMachine();

  const [localCliAgent, setLocalCliAgent] = useState<McpClientStatus | null>(null);
  const [localMcpChecked, setLocalMcpChecked] = useState(!localMachine);

  useEffect(() => {
    if (!localMachine || hasApiKey) return;
    let cancelled = false;
    void getMcpStatus()
      .then((status) => {
        if (cancelled) return;
        const found = status.clients.find((c) => c.canRunInApp) ?? null;
        setLocalCliAgent(found);
        setLocalMcpChecked(true);
      })
      .catch(() => {
        if (!cancelled) setLocalMcpChecked(true);
      });
    return () => {
      cancelled = true;
    };
  }, [hasApiKey, localMachine]);

  const ready = hasApiKey || localCliAgent !== null;
  const busy = isRunning || otherThreadRunning;

  useEffect(() => {
    selectionContextRef.current = selectionContext;
    readyRef.current = ready;
    busyRef.current = busy;
  }, [selectionContext, ready, busy]);

  // Pre-check the box when opened via the inspector's "Ask for changes". The
  // useState initializer covers a fresh mount (list → new chat); this covers a
  // reused instance (already in a conversation when the button is clicked).
  useEffect(() => {
    if (initialShareSelection) {
      setShareSelection(true);
      setPinnedSelection(selectionContextRef.current);
    }
  }, [initialShareSelection]);

  // Handle explicit "Attach to chat" / "Ask for changes" intents: check the
  // box, snapshot the clicked element so subsequent canvas clicks don't
  // silently mutate what gets sent, and focus the composer when interactive.
  const lastAttachTokenRef = useRef(0);
  useEffect(() => {
    if (!attachSelectionToken || attachSelectionToken === lastAttachTokenRef.current) return;
    lastAttachTokenRef.current = attachSelectionToken;
    setShareSelection(true);
    setPinnedSelection(selectionContextRef.current);
    if (readyRef.current && !busyRef.current) {
      requestAnimationFrame(() => {
        if (!textareaRef.current?.disabled) {
          textareaRef.current?.focus();
        }
      });
    }
  }, [attachSelectionToken]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [displayMessages]);

  // A reloaded thread whose last persisted turn is a user message means the
  // previous run never wrote its assistant reply, because the page was closed
  // or reloaded mid-run. Surface it so the missing reply isn't confusing. (Only
  // meaningful for DB-hydrated threads; a live run aborts with a persisted
  // partial reply.)
  const lastMessage = displayMessages[displayMessages.length - 1];
  const showConnectionLost =
    !isRunning && !!lastMessage && lastMessage.role === 'user';

  const handleSend = useCallback(async () => {
    const text = input.trim();
    if (!text || isRunning || otherThreadRunning || !ready || !projectId || !workspaceId) return;
    // Send the snapshotted selection (if attached) or live selection, then clear.
    const attachedSelection = shareSelection ? (pinnedSelection ?? selectionContext) : null;
    setInput('');
    setSendError(null);
    setShareSelection(false);
    setPinnedSelection(null);

    // Create-on-first-send: a brand-new chat has no thread row until now. Its
    // title is derived from this first message. Once created we tell the parent
    // so it pins the real threadId; the engine then streams into it.
    let tid = threadId;
    if (tid === null) {
      const title = deriveThreadTitle(text);
      try {
        const created = await createThread({ projectId, title });
        tid = created.id;
        onThreadCreated(created.id, title);
      } catch (err) {
        setInput(text); // don't lose the message
        setSendError(err instanceof Error ? err.message : String(err));
        return;
      }
    }
    void run.start({
      threadId: tid,
      projectId,
      prompt: text,
      baseMessages: displayMessages,
      selectionContext: attachedSelection,
      localAgentClientId: !hasApiKey && localCliAgent ? localCliAgent.id : undefined,
    });
  }, [
    input,
    isRunning,
    otherThreadRunning,
    ready,
    hasApiKey,
    localCliAgent,
    projectId,
    workspaceId,
    threadId,
    displayMessages,
    createThread,
    onThreadCreated,
    run,
    shareSelection,
    pinnedSelection,
    selectionContext,
  ]);

  const effectiveSelection = shareSelection
    ? (pinnedSelection ?? selectionContext)
    : selectionContext;

  // --- render ----------------------------------------------------------------
  return (
    <Stack grow minHeight={0}>
      <ConversationHeader
        title={threadId ? threadTitle ?? 'Chat' : 'New chat'}
        onBack={onBack}
      />
      <Stack ref={scrollRef} grow scroll paddingY={3} paddingX={4} gap={3}>
        {displayMessages.length === 0 && (
          <Stack grow justify="center" align="center">
            <Text as="div" size="sm" tone="tertiary" align="center" maxWidth={360}>
              Ask Statecraft to build or edit your canvas — e.g. “Add a loading state with a centered spinner,” or “Create an error path from the form.”
            </Text>
          </Stack>
        )}
        {displayMessages.map((m, i) => (
          <MessageBubble
            key={m.key}
            message={m}
            onRestore={run.restore}
            streaming={isRunning && i === displayMessages.length - 1 && m.role === 'assistant'}
            restoreRow={
              m.role === 'user'
                ? restoreRowFor(m, displayMessages[i + 1], isRunning && activeUserKey === m.key)
                : null
            }
          />
        ))}
        {showConnectionLost && <ConnectionLostNotice />}
      </Stack>

      {chatContext !== undefined && localMcpChecked && (
        <ChatKeyBar
          hasByoKey={hasByoKey}
          platformKeyConfigured={platformKeyConfigured}
          localCliAgent={localCliAgent}
          localMachine={localMachine}
        />
      )}

      {sendError && (
        <ChatBar density="compact">
          <Text size="xs" tone="error">Couldn’t start chat: {sendError}</Text>
        </ChatBar>
      )}

      {(effectiveSelection || shareSelection) && (
        <ShareSelectionRow
          checked={shareSelection}
          label={effectiveSelection?.label ?? null}
          onChange={(next) => {
            setShareSelection(next);
            setPinnedSelection(next ? selectionContext : null);
          }}
        />
      )}

      <ChatBar>
        <Row gap={2} align="end">
          <Textarea
            ref={textareaRef}
            size="sm"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder={
              !ready
                ? 'Chat unavailable'
                : otherThreadRunning
                  ? 'Another chat is working…'
                  : 'Message Statecraft…'
            }
            disabled={!ready || isRunning || otherThreadRunning}
            rows={2}
          />
          {isRunning ? (
            <Button size="sm" onClick={() => run.stop()}>
              Stop
            </Button>
          ) : (
            <Button
              variant="primary"
              size="sm"
              onClick={() => void handleSend()}
              disabled={!ready || !input.trim() || otherThreadRunning}
            >
              Send
            </Button>
          )}
        </Row>
      </ChatBar>
    </Stack>
  );
};

// "Share with chat" checkbox above the composer. Snapshots the selected
// element when attached so subsequent canvas clicks don't silently change
// what gets sent.
const ShareSelectionRow: React.FC<{
  checked: boolean;
  label: string | null;
  onChange: (next: boolean) => void;
}> = ({ checked, label, onChange }) => (
  <ChatBar
    density="compact"
    title={
      label
        ? 'Send the attached element and its frame to Statecraft so you can ask for changes to it directly.'
        : 'Select an element on the canvas to share it.'
    }
  >
    <Checkbox
      checked={checked}
      disabled={!label}
      onChange={(e) => onChange(e.target.checked)}
      label={
        label ? (
          <Text size="xs" tone="secondary" truncate>
            Share with chat (<Text mono>{label}</Text>)
          </Text>
        ) : (
          <Text size="xs" tone="tertiary">Share with chat (no element selected)</Text>
        )
      }
    />
  </ChatBar>
);

// Header for a single conversation: a back arrow to the chat list + the thread
// title. There is no per-conversation "Clear"; deletion lives in the list.
const ConversationHeader: React.FC<{ title: string; onBack: () => void }> = ({
  title,
  onBack,
}) => (
  <ChatBar edge="bottom" density="compact">
    <Row gap={1.5}>
      <IconButton size="sm" label="Back to all chats" onClick={onBack}>
        <ChevronLeftIcon />
      </IconButton>
      <Text size="sm" weight="semibold" tone="primary" truncate>
        {title}
      </Text>
    </Row>
  </ChatBar>
);

// Shown under the input only when chat cannot run: neither the user nor the
// deployment has an Anthropic key.
const ChatKeyBar: React.FC<{
  hasByoKey: boolean;
  platformKeyConfigured: boolean;
  localCliAgent: McpClientStatus | null;
  localMachine: boolean;
}> = ({ hasByoKey, platformKeyConfigured, localCliAgent, localMachine }) => {
  if (hasByoKey || platformKeyConfigured) return null;
  if (localCliAgent) {
    return (
      <ChatBar density="compact">
        <Text as="div" size="xs" tone="tertiary" lineHeight="normal">
          Powered by local {localCliAgent.label} via Statecraft MCP
        </Text>
      </ChatBar>
    );
  }
  return (
    <ChatBar highlight>
      <Text as="div" size="xs" tone="secondary" lineHeight="normal">
        {localMachine ? (
          <>
            Install Claude Code or Codex CLI, or{' '}
            <TextLink href="/account/integrations">add an LLM API key</TextLink>{' '}
            to use chat.
          </>
        ) : (
          <>
            Chat in a browser needs an{' '}
            <TextLink href="/account/integrations">LLM API key</TextLink> — or{' '}
            <TextLink href="/account/desktop">use a coding agent on your computer</TextLink>.
          </>
        )}
      </Text>
    </ChatBar>
  );
};

// Shown when a reloaded thread ends on an orphaned user turn, meaning the run
// was cut off by a page close or reload (the loop runs in the tab, so it can't
// resume). A hollow dot mirrors the working indicator's filled one to read as
// disconnected rather than working. Hover explains that any edits the agent
// already made were saved.
const ConnectionLostNotice: React.FC = () => (
  <ChatStatus
    state="interrupted"
    title="The page was reloaded while the agent was working, so its reply was interrupted. Any canvas changes it had already made are saved."
  >
    Page closed, connection lost
  </ChatStatus>
);

// The "Version saved / Restore" row under a user message. While the turn runs
// (`active`) it reflects live state: a disabled "No changes yet" placeholder
// until the first edit, then an enabled Restore. Completed turns derive their
// row from the assistant reply's persisted checkpoint; a turn that changed
// nothing shows no row.
type RestoreRow = { label: string; checkpoint: string | null; disabled: boolean };

function restoreRowFor(
  userMsg: UiMessage,
  next: UiMessage | undefined,
  active: boolean,
): RestoreRow | null {
  if (active) {
    const ready = userMsg.restore?.status === 'ready';
    return {
      label: ready ? 'Version saved' : 'No changes yet',
      checkpoint: ready ? userMsg.restore?.checkpoint ?? null : null,
      disabled: !ready,
    };
  }
  const cp = next?.role === 'assistant' ? next.checkpoint ?? null : null;
  return cp ? { label: 'Version saved', checkpoint: cp, disabled: false } : null;
}

const MessageBubble: React.FC<{
  message: UiMessage;
  onRestore: (checkpoint: string | null | undefined) => void;
  streaming?: boolean;
  // The turn's restore row — passed only for the user message it belongs to.
  restoreRow?: RestoreRow | null;
}> = ({ message, onRestore, streaming, restoreRow }) => {
  const isUser = message.role === 'user';
  return (
    <ChatMessage
      from={isUser ? 'user' : 'assistant'}
      // A muted "Working" label + a pulsing dot at the foot of the streaming
      // reply: a run is a multi-step tool loop, so there are quiet gaps
      // between visible output.
      status={streaming ? <ChatStatus state="working">Working</ChatStatus> : undefined}
      footer={
        isUser && restoreRow ? (
          <Row justify="between" gap={2}>
            <Text size="2xs" tone="tertiary">
              {restoreRow.label}
            </Text>
            <Button
              size="sm"
              onClick={() => {
                if (!restoreRow.disabled && restoreRow.checkpoint) onRestore(restoreRow.checkpoint);
              }}
              disabled={restoreRow.disabled}
              title={
                restoreRow.disabled
                  ? 'A version is saved the moment the agent makes a change'
                  : 'Restore the canvas to its saved version from when you sent this message (also in the Versions menu)'
              }
            >
              Restore
            </Button>
          </Row>
        ) : undefined
      }
    >
      {message.blocks.map((b, i) => (
        <BlockView key={i} block={b} />
      ))}
      {message.blocks.length === 0 && !isUser && !streaming && (
        <Text tone="tertiary">…</Text>
      )}
    </ChatMessage>
  );
};

const BlockView: React.FC<{ block: DisplayBlock }> = ({ block }) => {
  if (block.type === 'text') return <span>{block.text}</span>;
  if (block.type === 'thinking') return <ChatThought>{block.text}</ChatThought>;
  if (block.type === 'error') return <ChatError>{block.text}</ChatError>;
  return <ChatToolCall name={block.name} status={block.status} summary={block.summary} />;
};

function safeParseBlocks(json: string): DisplayBlock[] {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as DisplayBlock[]) : [];
  } catch {
    return [];
  }
}

export default ChatPanel;
