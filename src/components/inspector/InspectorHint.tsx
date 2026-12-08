import React, { useEffect, useState } from 'react';
import { useProject } from '../../store/ProjectContext';
import { FloatingHint } from '../../ui/Inspector/Inspector';

const SEEN_KEY = 'statecraft-inspector-hint-seen';

// One-time affordance teaching the contextual inspector: with Properties now
// ephemeral (issue #154), a first-time user sees an empty canvas and no panel.
// This shows a single fading hint near where the inspector appears, then never
// again (gated by localStorage). Dismisses the moment anything is selected.
export const InspectorHint: React.FC = () => {
  const {
    selectedElementIds,
    selectedTransitionId,
    selectedStickyNoteId,
    activeSnapshotId,
  } = useProject();
  const [visible, setVisible] = useState(false);

  const hasSelection =
    selectedElementIds.length > 0 ||
    !!selectedTransitionId ||
    !!selectedStickyNoteId;

  const markSeen = () => {
    try {
      window.localStorage.setItem(SEEN_KEY, '1');
    } catch {
      /* storage unavailable */
    }
  };

  useEffect(() => {
    if (activeSnapshotId) return;
    try {
      if (window.localStorage.getItem(SEEN_KEY)) return;
    } catch {
      return;
    }
    setVisible(true);
    const t = window.setTimeout(() => {
      setVisible(false);
      markSeen();
    }, 6000);
    return () => window.clearTimeout(t);
  }, [activeSnapshotId]);

  useEffect(() => {
    if (hasSelection && visible) {
      setVisible(false);
      markSeen();
    }
  }, [hasSelection, visible]);

  if (!visible || hasSelection || activeSnapshotId) return null;

  return (
    <FloatingHint>Select an element to edit its properties</FloatingHint>
  );
};
