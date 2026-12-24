import React from 'react';
import { ExitIcon } from '@radix-ui/react-icons';
import type { Id } from '../../../backend/_generated/dataModel';
import { HandoffMenu } from './HandoffMenu';
import { HandoffModal } from './HandoffModal';
import type { HandoffKind, HandoffScope } from './destinations';
import { useDesignSystem } from '../../store/DesignSystemContext';
import { useProject } from '../../store/ProjectContext';
import { useFolderTarget } from './useFolderTarget';
import { Row } from '../../ui';
import { DockButton } from '../../ui/Editor/Editor';

// The dock's Handoff control: one button → a destination popover → that
// destination's modal.
//
// It replaces two adjacent icon buttons ("Propose an implementation plan" and
// "Export to a Pull Request") whose only visible difference was a tooltip. Their
// icons were also wrong: the propose button wore a GitHub mark for a feature
// that also publishes to Linear, Notion and the clipboard.

export const HandoffButton: React.FC<{
  workspaceId: Id<'workspaces'>;
  projectId: string;
}> = ({ workspaceId, projectId }) => {
  // Handoff is blocked while previewing (issue #164, decision 6). This is the
  // hazard view-only exists to prevent: a Handoff started from Preview would
  // open a pull request against a design-system state that isn't in the repo.
  const { isPreviewing } = useDesignSystem();
  // Same lookup the modal does, one step earlier: the popover row must not
  // promise a pull request when this project's design system is folder-served.
  const { projects } = useProject();
  const localTarget = useFolderTarget(
    workspaceId,
    projects.find((p) => p.id === projectId)?.designSystemId,
  );
  const [menuOpen, setMenuOpen] = React.useState(false);
  // The popover answers both "what" and "where"; the modal collects the rest.
  const [picked, setPicked] = React.useState<{ kind: HandoffKind; scope: HandoffScope } | null>(null);

  // Escape and outside-click come from the Popover inside HandoffMenu.
  return (
    <Row>
      <HandoffMenu
        projectId={projectId}
        localTarget={localTarget}
        open={menuOpen}
        onOpenChange={setMenuOpen}
        onClose={() => setMenuOpen(false)}
        onPick={(kind, scope) => {
          setMenuOpen(false);
          setPicked({ kind, scope });
        }}
        trigger={
          <DockButton
            icon={<ExitIcon />}
            label="Handoff"
            active={menuOpen || !!picked}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            disabled={isPreviewing}
            title={
              isPreviewing
                ? 'Not available while viewing a preview — switch back to Live to hand off'
                : 'Handoff — send this design to a pull request, an issue, or a doc'
            }
          />
        }
      />

      {picked && (
        <HandoffModal
          workspaceId={workspaceId}
          projectId={projectId}
          kind={picked.kind}
          scope={picked.scope}
          onClose={() => setPicked(null)}
        />
      )}
    </Row>
  );
};
