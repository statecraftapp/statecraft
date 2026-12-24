import React from 'react';
import {
  ComponentInstanceIcon,
  ContainerIcon,
  ChatBubbleIcon,
  CodeIcon,
  StackIcon,
  MagicWandIcon,
  LayersIcon,
  ArrowRightIcon,
  SquareIcon,
  ResetIcon,
  TextIcon,
  ChevronDownIcon,
  CheckIcon,
} from '@radix-ui/react-icons';
import { useParams } from '@tanstack/react-router';
import { useQuery } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import { useProject } from '../../store/ProjectContext';
import { useDesignSystem } from '../../store/DesignSystemContext';
import { buildDivSnippet, buildTextSnippet, resolveTextStyles } from '../../utils/textRoles';
import { useDock, type PanelId } from './DockContext';
import { useUnresolvedCommentCount } from '../comments/CommentsPanel';
import { HandoffButton } from '../handoff/HandoffButton';
import { Popover } from '../../ui/Popover/Popover';
import { MenuItem } from '../../ui/Menu/Menu';
import { DockAddButton, DockBar, DockButton, DockDivider, DockItem, Mirror } from '../../ui/Editor/Editor';
import { isMacPlatform } from '../../lib/platformKeys';

interface DockButtonDef {
  id: PanelId;
  label: string;
  icon: React.ReactNode;
  /** Hidden in read-only / snapshot-view modes (editing-only surfaces). */
  editOnly?: boolean;
  badge?: number;
  /** Optional attached "+" sub-button: the main area toggles the panel, the "+"
      runs this create action (Add state on States, Add comment on Comments). */
  onAdd?: () => void;
  addTitle?: string;
  addAriaLabel?: string;
  /** Highlight the "+" as active (e.g. comment-placement mode is armed). */
  addActive?: boolean;
}

// The bottom-center panel dock: the single source of truth for which floating
// panels are open, and the home for the canvas action buttons. Panel toggles
// carry labels; two of them (States, Comments) carry an attached "+" sub-button
// for their create action, so adding a state / comment lives on the same chip
// as the panel it relates to; Trace + Sticky ride alongside them as labelled
// chips. The leftover icon actions (Text, Div, Undo, Redo) sit after a divider. All are driven directly off the editor's
// ProjectContext (undo/redo are authoritative editor-side; placement modes sync
// to the canvas over the selection port; addState is a Y.Doc write).
export const PanelDock: React.FC<{
  /** Pan + zoom the canvas to a frame (posts scroll-to-state). Used so a freshly
      added state is brought into view, matching the old canvas Add-state. */
  centerOnFrame?: (frameId: string, targetScale?: number) => void;
}> = ({ centerOnFrame }) => {
  const { isOpen, toggle } = useDock();
  const {
    isReadOnly,
    activeSnapshotId,
    projects,
    activeProjectId,
    addState,
    setActiveStateId,
    setActiveElementId,
    commentPlacementMode,
    setCommentPlacementMode,
    stickyPlacementMode,
    setStickyPlacementMode,
    placementSnippet,
    setPlacementSnippet,
    undo,
    redo,
    canUndo,
    canRedo,
  } = useProject();
  const { activeAdapter } = useDesignSystem();
  const { workspaceId } = useParams({ strict: false }) as { workspaceId?: string };
  const workspaceGroupDefaults = useQuery(
    api.workspaces.getGroupDefaults,
    workspaceId ? { workspaceId: workspaceId as Id<'workspaces'> } : 'skip',
  );
  const commentCount = useUnresolvedCommentCount();
  const viewing = isReadOnly || !!activeSnapshotId;

  // Mint a new state (canonical "State N" naming, id-collision safe), select it
  // and pan the canvas to it. The editor-side equivalent of the canvas
  // Add-state button.
  const activeProject = projects.find((p) => p.id === activeProjectId);
  const handleAddState = () => {
    if (!activeProject) return;
    const existing = new Set(activeProject.states.map((s) => s.id));
    let n = activeProject.states.length + 1;
    let id = `state-${n}`;
    while (existing.has(id)) {
      n += 1;
      id = `state-${n}`;
    }
    addState({ id, name: `State ${n}`, nodes: [] });
    setActiveStateId(id);
    setActiveElementId(null);
    centerOnFrame?.(id);
  };

  // Text tool: arms placement with a text snippet, and the next click on a
  // frame drops it (mirrors the canvas `T` shortcut). The default snippet
  // resolves first declared `typography:` style → configured component (project
  // override → workspace default) → built-in `<p>`.
  const textSnippet = buildTextSnippet({
    configuredTagName:
      (activeProject?.textComponent || workspaceGroupDefaults?.textComponent || undefined) ??
      undefined,
    adapter: activeAdapter,
  });
  // When the design system declares more than one text style, the Text button
  // gets a caret that opens a style picker. With one style, or none (plain
  // `<p>`), it stays a plain toggle. Either way the main button arms the
  // default style.
  const textStyles = resolveTextStyles(activeAdapter);
  const [textMenuOpen, setTextMenuOpen] = React.useState(false);
  // The style picker opens above the Text tool and its caret together.
  const textToolRef = React.useRef<HTMLDivElement>(null);
  const armableSnippets = new Set([textSnippet, ...textStyles.map((s) => s.snippet)]);
  const textArmed = placementSnippet != null && armableSnippets.has(placementSnippet);
  const handleTextTool = () => {
    setTextMenuOpen(false);
    setPlacementSnippet(textArmed ? null : textSnippet);
  };
  const armTextStyle = (snippet: string) => {
    setTextMenuOpen(false);
    setPlacementSnippet(snippet);
  };

  // Div tool: arms placement with an empty generic container (mirrors the
  // canvas `D` shortcut). A div is a plain, framework-agnostic primitive, so
  // there is no DS-component override or style picker, just a toggle.
  const divSnippet = buildDivSnippet({ isVue: activeProject?.framework === 'vue' });
  const divArmed = placementSnippet === divSnippet;
  const handleDivTool = () => setPlacementSnippet(divArmed ? null : divSnippet);

  const buttons: DockButtonDef[] = [
    {
      id: 'states',
      label: 'States',
      icon: <LayersIcon />,
      editOnly: true,
      onAdd: handleAddState,
      addTitle: 'Add a new state',
      addAriaLabel: 'Add a new state',
    },
    {
      id: 'transitions',
      label: 'Transitions',
      icon: <ArrowRightIcon />,
      editOnly: true,
    },
    {
      id: 'layers',
      label: 'Layers',
      icon: <StackIcon />,
      editOnly: true,
    },
    {
      id: 'components',
      label: 'Components',
      icon: <ComponentInstanceIcon />,
      editOnly: true,
    },
    {
      id: 'code',
      label: 'Code',
      icon: <CodeIcon />,
      editOnly: true,
    },
    {
      id: 'agents',
      label: 'AI',
      icon: <MagicWandIcon />,
      editOnly: true,
    },
    {
      id: 'comments',
      label: 'Comments',
      icon: <ChatBubbleIcon />,
      badge: commentCount || undefined,
      onAdd: () => setCommentPlacementMode(!commentPlacementMode),
      addTitle: 'Add a comment — then click an element',
      addAriaLabel: 'Add a comment',
      addActive: commentPlacementMode,
    },
  ];

  const visible = buttons.filter((b) => !(b.editOnly && viewing));
  if (visible.length === 0) return null;

  return (
    <DockBar label="Panels">
      {/* Panel toggles — States + Comments carry an attached "+" create action. */}
      {visible.map((b) => {
        const open = isOpen(b.id);
        // The "+" is an editing action: hidden when viewing a snapshot / in
        // read-only, even where the toggle itself stays (Comments).
        const showAdd = !viewing && !!b.onAdd;
        const chip = (
          <DockItem key={b.id}>
            <DockButton
              icon={b.icon}
              label={b.label}
              badge={b.badge}
              active={open}
              aria-pressed={open}
              title={b.label}
              onClick={() => toggle(b.id)}
            />
            {showAdd && (
              <DockAddButton
                active={b.addActive}
                aria-pressed={b.addActive ?? undefined}
                title={b.addTitle}
                aria-label={b.addAriaLabel}
                onClick={b.onAdd}
              />
            )}
          </DockItem>
        );
        // Sticky isn't a panel, but it is a frame-creating action that belongs
        // with AI rather than with the Undo/Redo utilities, so it rides just
        // after it as a full labelled chip.
        if (b.id !== 'agents' || viewing) return chip;
        return (
          <React.Fragment key={b.id}>
            {chip}
            <DockButton
              icon={<SquareIcon />}
              label="Sticky"
              active={stickyPlacementMode}
              aria-pressed={stickyPlacementMode}
              title="Add a sticky note (N)"
              onClick={() => setStickyPlacementMode(!stickyPlacementMode)}
            />
          </React.Fragment>
        );
      })}

      {/* Leftover icon actions — the placement tools + history.
          Edit-only (hidden when viewing a snapshot / in read-only). */}
      {!viewing && (
        <>
          <DockDivider />
          <DockItem ref={textToolRef}>
            <DockButton
              icon={<TextIcon />}
              active={textArmed}
              aria-pressed={textArmed}
              title={
                textStyles.length > 1
                  ? 'Text tool (T) — then click a frame. Use the caret to pick a style.'
                  : 'Text tool (T) — then click a frame'
              }
              aria-label="Add text"
              onClick={handleTextTool}
            />
            {textStyles.length > 1 && (
              <Popover
                open={textMenuOpen}
                onOpenChange={setTextMenuOpen}
                anchorRef={textToolRef}
                side="top"
                align="start"
                sideOffset={6}
                material="glass"
                maxHeight={280}
                label="Text styles"
                trigger={
                  // Slim caret: subordinate to the Text button beside it.
                  <DockButton
                    icon={<ChevronDownIcon />}
                    slim
                    active={textMenuOpen}
                    aria-haspopup="menu"
                    aria-expanded={textMenuOpen}
                    title="Pick a text style"
                    aria-label="Pick a text style"
                  />
                }
              >
                <div role="menu">
                  {textStyles.map((s) => (
                    <MenuItem
                      key={s.id}
                      onClick={() => armTextStyle(s.snippet)}
                      trailing={placementSnippet === s.snippet ? <CheckIcon /> : undefined}
                    >
                      {s.label}
                    </MenuItem>
                  ))}
                </div>
              </Popover>
            )}
          </DockItem>
          <DockButton
            icon={<ContainerIcon />}
            active={divArmed}
            aria-pressed={divArmed}
            title="Div tool (D) — then click a frame"
            aria-label="Add div"
            onClick={handleDivTool}
          />
          <DockButton
            icon={<ResetIcon />}
            title={isMacPlatform() ? 'Undo (⌘Z)' : 'Undo (Ctrl+Z)'}
            aria-label="Undo"
            onClick={undo}
            disabled={!canUndo}
          />
          <DockButton
            icon={<Mirror><ResetIcon /></Mirror>}
            title={isMacPlatform() ? 'Redo (⌘⇧Z)' : 'Redo (Ctrl+Shift+Z)'}
            aria-label="Redo"
            onClick={redo}
            disabled={!canRedo}
          />
          {activeProject && workspaceId ? (
            <>
              <DockDivider />
              <HandoffButton
                workspaceId={workspaceId as Id<'workspaces'>}
                projectId={activeProject.id}
              />
            </>
          ) : null}
        </>
      )}
    </DockBar>
  );
};
