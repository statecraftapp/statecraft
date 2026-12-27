import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useProject } from '../../store/ProjectContext';

// Panels the bottom dock can open. Properties is omitted because
// SelectionInspector is contextual rather than dock-toggled.
export type PanelId =
  | 'states'
  | 'transitions'
  | 'components'
  | 'comments'
  | 'code'
  | 'layers'
  | 'agents';

// Surfaces participating in floating z-order: dock windows plus the always-on
// Details card and Properties inspector. StatusToolbar and PanelDock sit above this stack.
export type FocusKey = PanelId | 'details' | 'inspector';

export interface WindowRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

// Open panels and geometry tagged with their projectId so the save effect
// skips the render frame where activeProjectId changed before layout hydrated.
interface DockLayout {
  projectId: string | null;
  open: PanelId[];
  rects: Partial<Record<PanelId, WindowRect>>;
}

export type AgentChatIntentMode = 'new' | 'attach';

export interface AgentChatIntent {
  token: number;
  mode: AgentChatIntentMode;
}

export interface ActiveAgentConversation {
  threadId: string | null;
  title: string | null;
}

interface DockState {
  openPanels: PanelId[];
  rects: Partial<Record<PanelId, WindowRect>>;
  isOpen: (id: PanelId) => boolean;
  toggle: (id: PanelId) => void;
  open: (id: PanelId) => void;
  close: (id: PanelId) => void;
  bringToFront: (key: FocusKey) => void;
  setRect: (id: PanelId, rect: WindowRect) => void;
  zIndexOf: (key: FocusKey) => number;
  /**
   * Incremented when external chrome resizes (e.g. Details card expanding) so
   * open windows can animate clear of it.
   */
  reflowToken: number;
  requestReflow: () => void;
  /**
   * Typed intent for the inspector's AI actions, signaling AgentsPanel to
   * either start a fresh chat ('new') or attach the current selection to the
   * open conversation ('attach'). Cleared to null once consumed so
   * close/reopen cannot re-trigger it.
   */
  pendingAgentSelectionIntent: AgentChatIntent | null;
  requestAgentChat: (mode?: AgentChatIntentMode) => void;
  consumeAgentChatIntent: () => void;
  /**
   * Currently open conversation in AgentsPanel, or null when on the list view
   * or unmounted. Used by SelectionInspector (gated on `isOpen('agents')`) to
   * offer "Attach to chat" vs. "Ask for changes".
   */
  activeAgentConversation: ActiveAgentConversation | null;
  setActiveAgentConversation: (conv: ActiveAgentConversation | null) => void;
}

const DOCK_Z_BASE = 40;
const STORAGE_PREFIX = 'statecraft-dock-layout:';
const storageKey = (projectId: string) => `${STORAGE_PREFIX}${projectId}`;

const EMPTY_LAYOUT: DockLayout = { projectId: null, open: [], rects: {} };

function loadLayout(projectId: string): DockLayout {
  try {
    const raw = window.localStorage.getItem(storageKey(projectId));
    if (!raw) return { projectId, open: [], rects: {} };
    const parsed = JSON.parse(raw) as { open?: PanelId[]; rects?: DockLayout['rects'] };
    return {
      projectId,
      open: Array.isArray(parsed.open) ? parsed.open : [],
      rects: parsed.rects && typeof parsed.rects === 'object' ? parsed.rects : {},
    };
  } catch {
    return { projectId, open: [], rects: {} };
  }
}

const DockCtx = createContext<DockState | null>(null);

export const DockProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const { activeProjectId } = useProject();
  const [layout, setLayout] = useState<DockLayout>(EMPTY_LAYOUT);
  // Ephemeral z-order, seeded from open order on load and updated on focus.
  const [focusOrder, setFocusOrder] = useState<FocusKey[]>([]);
  const [reflowToken, setReflowToken] = useState(0);
  const requestReflow = useCallback(() => setReflowToken((t) => t + 1), []);

  const [pendingAgentSelectionIntent, setPendingAgentSelectionIntent] = useState<
    AgentChatIntent | null
  >(null);
  const [activeAgentConversation, setActiveAgentConversation] = useState<
    ActiveAgentConversation | null
  >(null);
  const agentIntentCounterRef = useRef(0);
  const requestAgentChat = useCallback((mode: AgentChatIntentMode = 'new') => {
    agentIntentCounterRef.current += 1;
    setPendingAgentSelectionIntent({ token: agentIntentCounterRef.current, mode });
  }, []);
  const consumeAgentChatIntent = useCallback(() => {
    setPendingAgentSelectionIntent(null);
  }, []);

  // Hydrate per-project layout when the active project changes.
  useEffect(() => {
    if (!activeProjectId) {
      setLayout(EMPTY_LAYOUT);
      setFocusOrder([]);
      return;
    }
    const loaded = loadLayout(activeProjectId);
    setLayout(loaded);
    setFocusOrder(loaded.open);
  }, [activeProjectId]);

  // Debounced persist; gated on projectId match to avoid overwriting across switches.
  useEffect(() => {
    if (!activeProjectId || layout.projectId !== activeProjectId) return;
    const t = window.setTimeout(() => {
      try {
        window.localStorage.setItem(
          storageKey(activeProjectId),
          JSON.stringify({ open: layout.open, rects: layout.rects }),
        );
      } catch {
        /* storage unavailable */
      }
    }, 300);
    return () => window.clearTimeout(t);
  }, [activeProjectId, layout]);

  const bringToFront = useCallback((key: FocusKey) => {
    setFocusOrder((prev) =>
      prev[prev.length - 1] === key ? prev : [...prev.filter((p) => p !== key), key],
    );
  }, []);

  const open = useCallback(
    (id: PanelId) => {
      setLayout((prev) =>
        prev.open.includes(id) ? prev : { ...prev, open: [...prev.open, id] },
      );
      bringToFront(id);
    },
    [bringToFront],
  );

  const close = useCallback((id: PanelId) => {
    setLayout((prev) => ({ ...prev, open: prev.open.filter((p) => p !== id) }));
    setFocusOrder((prev) => prev.filter((p) => p !== id));
  }, []);

  const toggle = useCallback(
    (id: PanelId) => {
      setLayout((prev) => {
        if (prev.open.includes(id)) {
          return { ...prev, open: prev.open.filter((p) => p !== id) };
        }
        return { ...prev, open: [...prev.open, id] };
      });
      setFocusOrder((prev) =>
        prev.includes(id) ? prev.filter((p) => p !== id) : [...prev, id],
      );
    },
    [],
  );

  const setRect = useCallback((id: PanelId, rect: WindowRect) => {
    setLayout((prev) => ({ ...prev, rects: { ...prev.rects, [id]: rect } }));
  }, []);

  const value = useMemo<DockState>(
    () => ({
      openPanels: layout.open,
      rects: layout.rects,
      isOpen: (id) => layout.open.includes(id),
      toggle,
      open,
      close,
      bringToFront,
      setRect,
      zIndexOf: (id) => {
        const idx = focusOrder.indexOf(id);
        return DOCK_Z_BASE + (idx === -1 ? 0 : idx);
      },
      reflowToken,
      requestReflow,
      pendingAgentSelectionIntent,
      requestAgentChat,
      consumeAgentChatIntent,
      activeAgentConversation,
      setActiveAgentConversation,
    }),
    [
      layout,
      focusOrder,
      toggle,
      open,
      close,
      bringToFront,
      setRect,
      reflowToken,
      requestReflow,
      pendingAgentSelectionIntent,
      requestAgentChat,
      consumeAgentChatIntent,
      activeAgentConversation,
    ],
  );

  return <DockCtx.Provider value={value}>{children}</DockCtx.Provider>;
};

export function useDock(): DockState {
  const ctx = useContext(DockCtx);
  if (!ctx) throw new Error('useDock must be used within a DockProvider');
  return ctx;
}
