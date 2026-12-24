import React from 'react';
import { ExitIcon } from '@radix-ui/react-icons';
import type { Id } from '../../../backend/_generated/dataModel';
import { HandoffMenu } from '../handoff/HandoffMenu';
import { HandoffModal } from '../handoff/HandoffModal';
import type { HandoffKind, HandoffScope } from '../handoff/destinations';
import { useFolderTarget } from '../handoff/useFolderTarget';
import { Button } from '../../ui';

// Hand off EVERY pending edit against one design system, from the design system
// page (issue #164).
//
// Deliberately the same button, popover and modal as the dock's per-project
// Handoff — one Handoff concept, one destination list, one set of words. The
// only difference is that the scope is already known, so the popover shows it
// rather than offering the canvas-selection pills.
//
// Selective handoff is not duplicated here: if you want one component, hand it
// off from that component's own project. The scope of THIS control is always
// everything, which is why it needs no scope picker.

export const CollectiveHandoffButton: React.FC<{
  workspaceId: Id<'workspaces'>;
  designSystemId: string;
  componentCount: number;
}> = ({ workspaceId, designSystemId, componentCount }) => {
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [picked, setPicked] = React.useState<{ kind: HandoffKind; scope: HandoffScope } | null>(
    null,
  );

  const scope: HandoffScope = React.useMemo(
    () => ({ kind: 'components', designSystemId, componentCount }),
    [designSystemId, componentCount],
  );
  const localTarget = useFolderTarget(workspaceId, designSystemId);

  // Escape and outside-click come from the Popover inside HandoffMenu.
  return (
    <>
      <HandoffMenu
        fixedScope={scope}
        localTarget={localTarget}
        // Down, not up: this button sits mid-page, unlike the dock's, which is
        // pinned to the bottom of the screen and has nowhere to go but up.
        placement="down"
        material="solid"
        open={menuOpen}
        onOpenChange={setMenuOpen}
        onClose={() => setMenuOpen(false)}
        onPick={(kind, picked) => {
          setMenuOpen(false);
          setPicked({ kind, scope: picked });
        }}
        trigger={
          <Button
            variant="secondary"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title="Handoff — send these changes to a pull request, an issue, or a doc"
          >
            <ExitIcon />
            Handoff
          </Button>
        }
      />

      {picked && (
        <HandoffModal
          workspaceId={workspaceId}
          kind={picked.kind}
          scope={picked.scope}
          onClose={() => setPicked(null)}
        />
      )}
    </>
  );
};
