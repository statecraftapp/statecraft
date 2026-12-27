import React, { useEffect } from 'react';
import { useProject } from '../../store/ProjectContext';
import { useEditorChatRun } from '../../store/EditorChatRunContext';
import { useDock } from '../dock/DockContext';
import { useSelectionContext } from '../../hooks/useSelectionContext';
import { PropertiesPanel } from '../PropertiesPanel';
import { Button, IconButton, Row } from '../../ui';
import { InspectorWindow } from '../../ui/Inspector/Inspector';

// Contextual Properties inspector (the "selection HUD" from issue #154).
//
// Properties is NOT a docked column anymore. The inspector floats over the
// top-right of the canvas and appears ONLY when something is selected — an
// element (single or multi), a transition, or a sticky note. Deselecting
// dismisses it, leaving a clean full-bleed canvas. PropertiesPanel itself is
// unchanged; this is a thin presentational wrapper that decides when to mount
// it and gives it a floating frame.
//
// It joins the dock's shared z-order as 'inspector', so clicking it brings it
// above any overlapping window, and it surfaces above windows when it first
// appears on selection.
export const SelectionInspector: React.FC<{
  /** Pan + zoom the canvas to an element inside a frame (posts scroll-to-element).
   *  Forwarded to PropertiesPanel for the transition inspector's jump-to-source. */
  centerOnElement?: (stateId: string, pid: string, targetScale?: number) => void;
}> = ({ centerOnElement }) => {
  const {
    selectedElementIds,
    selectedTransitionId,
    selectedStickyNoteId,
    activeSnapshotId,
  } = useProject();
  const run = useEditorChatRun();
  const {
    bringToFront,
    zIndexOf,
    isOpen,
    open,
    requestAgentChat,
    requestReflow,
    activeAgentConversation,
  } = useDock();
  const selectionContext = useSelectionContext();

  const hasSelection =
    selectedElementIds.length > 0 ||
    !!selectedTransitionId ||
    !!selectedStickyNoteId;
  // Snapshot view is read-only chrome-light (parity with the old RightPanel,
  // which unmounted on snapshot). No inspector there.
  const visible = !activeSnapshotId && hasSelection;

  // Surface above other floating panels when it appears on a fresh selection,
  // and nudge any window it would cover out from under it (mirrors the details
  // card expanding). Keyed on `visible`, so this fires on the hidden → shown
  // edge only — re-selecting while already open leaves settled windows put.
  useEffect(() => {
    if (visible) {
      bringToFront('inspector');
      requestReflow();
    }
  }, [visible, bringToFront, requestReflow]);

  if (!visible) return null;

  const hasActiveConversation =
    isOpen('agents') && activeAgentConversation !== null;
  const agentBusy = run.runningThreadId !== null;
  const activeTitle = activeAgentConversation?.title || 'current chat';

  return (
    <InspectorWindow
      label="Properties"
      zIndex={zIndexOf('inspector')}
      onPointerDown={() => bringToFront('inspector')}
    >
      <PropertiesPanel
        centerOnElement={centerOnElement}
        headerAction={
          selectionContext ? (
            // Auto-width (not full-bleed): the Row stops the header's column
            // flex from stretching it edge-to-edge.
            <Row gap={1}>
              {hasActiveConversation ? (
                <>
                  <Button
                    variant="secondary"
                    disabled={agentBusy}
                    title={
                      agentBusy
                        ? 'Wait for the active AI run to finish before attaching'
                        : `Attach ${selectionContext.label} to ${activeTitle}`
                    }
                    onClick={() => {
                      requestAgentChat('attach');
                      open('agents');
                    }}
                  >
                    ✦ Attach to chat
                  </Button>
                  <IconButton
                    size="sm"
                    disabled={agentBusy}
                    label={
                      agentBusy
                        ? 'Wait for the active AI run to finish before starting a new chat'
                        : `Start a new AI chat for ${selectionContext.label}`
                    }
                    onClick={() => {
                      requestAgentChat('new');
                      open('agents');
                    }}
                  >
                    ＋
                  </IconButton>
                </>
              ) : (
                <Button
                  variant="secondary"
                  disabled={agentBusy}
                  title={
                    agentBusy
                      ? 'Wait for the active AI run to finish before starting a new chat'
                      : `Open a new AI chat to change ${selectionContext.label}`
                  }
                  onClick={() => {
                    // Set the intent token before opening the AI window so it's
                    // present when AgentsPanel first mounts; `open` also brings it
                    // to front.
                    requestAgentChat('new');
                    open('agents');
                  }}
                >
                  ✦ Ask for changes
                </Button>
              )}
            </Row>
          ) : undefined
        }
      />
    </InspectorWindow>
  );
};
