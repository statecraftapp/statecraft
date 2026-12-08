import React from 'react';
import { Toolbar } from '../Toolbar';
import { StatusToolbarFrame } from '../../ui/Editor/Editor';

// Lean top-right status/view bar (issue #154). The full editing chrome moved to
// the dock + contextual inspector; this re-houses the existing Toolbar
// (sync indicator, avatars, version history, comments toggle, zoom, Play, JSON)
// as a floating bar over the full-bleed canvas instead of a fixed 60px header.
export const StatusToolbar: React.FC<{
  zoomPercent?: number;
  onResetZoom?: () => void;
  onZoomIn?: () => void;
  onZoomOut?: () => void;
  onShowShortcuts?: () => void;
}> = (props) => {
  return (
    <StatusToolbarFrame>
      <Toolbar {...props} />
    </StatusToolbarFrame>
  );
};
