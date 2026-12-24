import React from 'react';
import { useQuery } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import { useProject } from '../../store/ProjectContext';
import { isDesktop } from '../../lib/desktop';
import { canImportFolder } from '../../lib/folderImport';
import { canManageLocalMachine } from '../../lib/localMachine';
import { Eyebrow, MenuItem, Popover, SegmentedControl, Stack, Text } from '../../ui';
import { ClickAwayLayer } from '../../ui/Canvas/Canvas';
import {
  KIND_LABEL,
  KIND_MENU_BLURB,
  KIND_ORDER,
  kindIcon,
  kindUnavailableReason,
  scopeConflict,
  type HandoffKind,
  type HandoffScope,
} from './destinations';

// The Handoff menu: a popover anchored to the dock's Handoff button.
//
// It answers two questions, what goes and where. Picking a destination row
// opens that destination's modal, which collects the repo and the destination's
// own coordinates.
//
// Splitting the destination out of the modal fixes ProposeModal's worst tic. Its
// destination radio lived inside the modal, so the title and subtitle were a
// four-way ternary that reflowed the header as you clicked, the same bug the
// import flows fixed in a387ce5. Here the destination is settled before the
// modal exists, so its header cannot change under the cursor.
//
// The scope pills live here rather than in the modal for discoverability. Shown
// only when a selection already exists, "hand off one frame" could only be found
// by someone who had already found it; the disabled pill teaches it.

const MENU_WIDTH = 320;

export const HandoffMenu: React.FC<{
  /** Absent when `fixedScope` is set, since that scope has no source project. */
  projectId?: string;
  /**
   * Issue #164: a caller that already knows its scope (the design system page's
   * collective handoff). Suppresses the frame-selection pills, which only make
   * sense when the scope is a canvas selection.
   */
  fixedScope?: HandoffScope;
  /**
   * Set when this handoff's design system is folder-served (#244), in which case
   * the `local-folder` destination (writing the verified change straight into
   * that working tree) is available and named after it.
   *
   * It decides whether that row exists at all. Re-labelling the change-request
   * rows instead produced two identical "This Mac" rows once `merge-request`
   * joined `pull-request` (#207 Phase 2), and hid a path that works: a folder is
   * usually a checkout of a repo, so a pull request against it is a perfectly
   * good ending.
   */
  localTarget?: { label: string } | null;
  /**
   * Which way the popover opens. The dock sits at the bottom of the screen so
   * it drops upwards; anywhere else in the page that would fly the menu off
   * over unrelated content.
   */
  placement?: 'up' | 'down';
  /** The button that opens the menu. The menu is a `Popover` anchored to it, with Escape and outside-click from Radix. */
  trigger: React.ReactElement;
  /** `glass` over the canvas (the dock); `solid` on a page (the design-system page). */
  material?: 'glass' | 'solid';
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onClose: () => void;
  onPick: (kind: HandoffKind, scope: HandoffScope) => void;
}> = ({ trigger, material = 'glass', open = false, onOpenChange, placement = 'up', onClose, ...rest }) => {
  const side = placement === 'up' ? 'top' : 'bottom';
  return (
    <>
      <Popover
        trigger={trigger}
        open={open}
        onOpenChange={(next) => (onOpenChange ? onOpenChange(next) : !next && onClose())}
        material={material}
        side={side}
        align="end"
        sideOffset={6}
        width={MENU_WIDTH}
        label="Handoff destinations"
      >
        <HandoffMenuBody {...rest} />
      </Popover>
      {/* Over the canvas, the iframe swallows pointer events, so Radix's
          outside-click cannot hear a click on it. */}
      {open && material === 'glass' && <ClickAwayLayer onDismiss={onClose} />}
    </>
  );
};

const HandoffMenuBody: React.FC<{
  projectId?: string;
  fixedScope?: HandoffScope;
  localTarget?: { label: string } | null;
  onPick: (kind: HandoffKind, scope: HandoffScope) => void;
}> = ({ projectId, fixedScope, localTarget, onPick }) => {
  const connections = useQuery(api.integrations.listConnections, {});
  const gitConnections = useQuery(api.gitConnections.listConnections, {});
  // One set covering both credential stores, because the menu's question is
  // "can this destination be picked?" and it doesn't care which table the
  // answer lives in. `gitlab` here means a usable GitLab connection: a row
  // flagged `requiresReconnect` is treated as absent, since picking it would
  // only fail at run start.
  const connectedProviders = React.useMemo(
    () =>
      new Set([
        ...(connections ?? []).map((c) => c.provider as string),
        ...(gitConnections ?? [])
          .filter((c) => !c.requiresReconnect)
          .map((c) => c.provider as string),
      ]),
    [connections, gitConnections],
  );

  const { projects, activeStateId, selectedStateIds } = useProject();
  const project = projects.find((p) => p.id === projectId);
  const frameCount = project?.states.length ?? 0;

  // ProjectContext's invariant: `selectedStateIds` only ever holds a group of
  // 2 or more frames; a lone frame lives in `activeStateId`. Collapse both into
  // one list. See ProjectContext.tsx ~line 229.
  const selectedFrames = React.useMemo(
    () => (selectedStateIds.length >= 2 ? selectedStateIds : activeStateId ? [activeStateId] : []),
    [selectedStateIds, activeStateId],
  );
  const hasSelection = selectedFrames.length > 0;

  // Default to the whole project. `activeStateId` persists in sessionStorage and
  // gets set by the sidebar and add-state, so it is no proof the user meant
  // "just this frame". Offer it rather than assuming it.
  //
  // Only the intent is state; the frame ids are derived on every render, so a
  // selection that changes while the popover is open can't leave a dangling id.
  const [useSelection, setUseSelection] = React.useState(false);
  const scopedToSelection = !fixedScope && useSelection && hasSelection;
  const scope: HandoffScope =
    fixedScope ?? (scopedToSelection ? { kind: 'states', ids: selectedFrames } : { kind: 'project' });

  const selectionLabel = !hasSelection
    ? 'Selected frames'
    : selectedFrames.length === 1
      ? project?.states.find((s) => s.id === selectedFrames[0])?.name || '1 frame'
      : `${selectedFrames.length} frames`;

  return (
    <Stack role="menu" aria-label="Handoff destinations">
      <Stack gap={2} paddingX={2.5} paddingY={1.5}>
        <Eyebrow>Handoff</Eyebrow>
        {/* Both scope options, always: the disabled one is how anyone learns a
            single frame can be handed off on its own. Suppressed for a fixed
            scope, where there is no canvas selection to narrow to. */}
        {fixedScope ? (
          <Text size="xs" tone="secondary">
            {fixedScope.kind === 'components'
              ? `Every pending edit — ${fixedScope.componentCount} component${
                  fixedScope.componentCount === 1 ? '' : 's'
                }`
              : null}
          </Text>
        ) : (
          <SegmentedControl
            label="What to hand off"
            value={scopedToSelection ? 'selection' : 'project'}
            onChange={(v) => {
              // The selection option stays listed with nothing selected, but inert.
              if (v === 'selection' && !hasSelection) return;
              setUseSelection(v === 'selection');
            }}
            options={[
              { value: 'project', label: frameCount ? `Whole project (${frameCount})` : 'Whole project' },
              {
                value: 'selection',
                label: hasSelection ? (
                  <Text truncate maxWidth={160}>{selectionLabel}</Text>
                ) : (
                  <Text
                    tone="tertiary"
                    title="Select one or more frames on the canvas to hand off part of this project."
                  >
                    {selectionLabel}
                  </Text>
                ),
              },
            ]}
          />
        )}
      </Stack>

        {/* Writing to this Mac / computer is offered whenever a folder target is
            bound or local coding-agent execution is available. */}
        {KIND_ORDER.filter(
          (kind) => kind !== 'local-folder' || !!localTarget || canManageLocalMachine(),
        ).map((kind) => (
          <DestinationRow
            key={kind}
            kind={kind}
            label={
              kind === 'local-folder' && !isDesktop() ? 'This computer' : KIND_LABEL[kind]
            }
            blurb={
              kind === 'local-folder'
                ? localTarget
                  ? `Writes production code straight into ${localTarget.label}`
                  : 'Writes production code straight into a local repository folder'
                : KIND_MENU_BLURB[kind]
            }
            // Three reasons a row can be dead: the native-connector check, a
            // scope conflict, or being on a team server with no local stack or
            // desktop app to serve the folder over the #223 relay.
            blockedReason={
              (kind === 'local-folder' && !canImportFolder()
                ? 'Open the desktop app or ask your coding agent over statecraft mcp to write to a folder'
                : null) ??
              (connections === undefined || gitConnections === undefined
                ? null
                : kindUnavailableReason(kind, connectedProviders)) ??
              scopeConflict(kind, scope)
            }
            onPick={() => onPick(kind, scope)}
          />
        ))}
    </Stack>
  );
};

// Label and blurb are passed in rather than looked up here. One row varies with
// where the source lives, and a row that looked that up itself produced the
// two-identical-rows bug.
const DestinationRow: React.FC<{
  kind: HandoffKind;
  label: string;
  blurb: string;
  blockedReason: string | null;
  onPick: () => void;
}> = ({ kind, label, blurb, blockedReason, onPick }) => {
  return (
    <MenuItem icon={kindIcon(kind)} description={blockedReason ?? blurb} disabled={!!blockedReason} onClick={onPick}>
      {label}
    </MenuItem>
  );
};
