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

// The panels the bottom dock can open. Properties is deliberately absent: it is
// the contextual SelectionInspector rather than a dock-toggled panel.
export type PanelId =
  | 'states'
  | 'transitions'
  | 'components'
  | 'comments'
  | 'code'
  | 'layers'
  | 'agents';

// Surfaces that participate in the floating z-order. Beyond the dock windows
// (PanelId), the always-present chrome panels (the top-left Details card and
// the contextual properties inspector) share the same stack, so clicking any of
// them brings it to the front and a window can come above them. The
// StatusToolbar and PanelDock deliberately sit above this whole stack.
export type FocusKey = PanelId | 'details' | 'inspector';

export interface WindowRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

// Open panels + per-panel geometry, tagged with the project they belong to.
// Keeping these in one object rather than two pieces of state lets the save
// effect persist only when `projectId` matches the active project. A project
// switch then cannot write the previous project's layout under the new key
// during the one render where activeProjectId has changed but state hasn't yet.
interface DockLayout {
  projectId: string | null;
  open: PanelId[];
  rects: Partial<Record<PanelId, WindowRect>>;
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
   * Bumped when off-window chrome changes the layout (e.g. the details card
   * expanding), signalling open windows to re-flow clear of it. Distinct from a
   * viewport resize so windows can animate this move to show what shifted where.
   */
  reflowToken: number;
  requestReflow: () => void;
  /**
   * One-shot cross-window signal: the Properties inspector's "Ask for changes"
   * button asks the AI window to open a fresh chat with the current selection
   * pre-shared. A monotonic token rather than a boolean, so a window close and
   * reopen cannot stale-re-trigger it. AgentsPanel consumes it once and clears
   * it to null.
   */
  pendingAgentSelectionIntent: number | null;
  requestAgentChat: () => void;
  consumeAgentChatIntent: () => void;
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
  // Stacking order is ephemeral rather than persisted. It is derived from open
  // order on load, and includes the 'details'/'inspector' chrome panels once
  // focused.
  const [focusOrder, setFocusOrder] = useState<FocusKey[]>([]);
  // A monotonic tick the details card (and any future resizable chrome) bumps
  // to ask open windows to re-flow clear of it.
  const [reflowToken, setReflowToken] = useState(0);
  const requestReflow = useCallback(() => setReflowToken((t) => t + 1), []);

  // One-shot "open the AI window on a new chat with the selection shared" intent
  // (see the field doc above). A counter the inspector bumps and AgentsPanel
  // consumes; `consumedRef` guards against consuming the same token twice.
  const [pendingAgentSelectionIntent, setPendingAgentSelectionIntent] = useState<
    number | null
  >(null);
  const agentIntentCounterRef = useRef(0);
  const requestAgentChat = useCallback(() => {
    agentIntentCounterRef.current += 1;
    setPendingAgentSelectionIntent(agentIntentCounterRef.current);
  }, []);
  // Clear the intent once a consumer has acted on it. The consumer reads the
  // token's value straight off `pendingAgentSelectionIntent` (its effect
  // dependency); this just resets the channel so it can't fire twice.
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

  // Persist (debounced), but only once the in-memory layout actually belongs
  // to the active project, so the switch-frame transient never overwrites.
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
    ],
  );

  return <DockCtx.Provider value={value}>{children}</DockCtx.Provider>;
};

export function useDock(): DockState {
  const ctx = useContext(DockCtx);
  if (!ctx) throw new Error('useDock must be used within a DockProvider');
  return ctx;
}
