import React from 'react';
import { useDock, type PanelId, type WindowRect } from './DockContext';
import { FloatingWindow } from './FloatingWindow';
import { ComponentsPanel } from '../ComponentsPanel';
import { CommentsPanel } from '../comments/CommentsPanel';
import { CodePanel } from '../CodePanel';
import { LayersPanelHost } from './LayersPanelHost';
import { AgentsPanel } from '../AgentsPanel';
import { StatesPanel } from '../StatesPanel';
import { TransitionsManager } from '../TransitionsManager';

// Default first-open geometry per panel. Subsequent positions/sizes are
// remembered by DockContext (and, later, persisted per-project).
function defaultRect(which: PanelId): WindowRect {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  switch (which) {
    case 'states':
      return { x: 24, y: 88, w: 260, h: 420 };
    case 'transitions':
      return { x: 300, y: 88, w: 300, h: 420 };
    case 'components':
      return { x: vw - 320 - 24, y: 88, w: 320, h: 460 };
    case 'comments':
      return { x: vw - 320 - 56, y: 120, w: 320, h: 460 };
    case 'layers':
      return { x: 24, y: 88, w: 260, h: 440 };
    case 'code':
      return { x: 24, y: vh - 360 - 64, w: 560, h: 360 };
    case 'agents':
      return { x: vw - 380 - 24, y: 88, w: 380, h: Math.min(560, vh - 160) };
    default:
      return { x: 120, y: 120, w: 320, h: 420 };
  }
}

// Renders a FloatingWindow for each open dock panel. Mounted once near the app
// root; reads open-state from DockContext.
export const DockWindows: React.FC<{
  centerOnFrame?: (frameId: string, targetScale?: number) => void;
  showTransitions: boolean;
  onToggleTransitions: () => void;
}> = ({ centerOnFrame, showTransitions, onToggleTransitions }) => {
  const { isOpen } = useDock();

  return (
    <>
      {isOpen('states') && (
        <FloatingWindow panelId="states" title="States" defaultRect={defaultRect('states')}>
          <StatesPanel centerOnFrame={centerOnFrame} />
        </FloatingWindow>
      )}
      {isOpen('transitions') && (
        <FloatingWindow panelId="transitions" title="Transitions" defaultRect={defaultRect('transitions')}>
          <TransitionsManager showTransitions={showTransitions} onToggleTransitions={onToggleTransitions} />
        </FloatingWindow>
      )}
      {isOpen('layers') && (
        <FloatingWindow panelId="layers" title="Layers" defaultRect={defaultRect('layers')}>
          <LayersPanelHost />
        </FloatingWindow>
      )}
      {isOpen('components') && (
        <FloatingWindow panelId="components" title="Components" defaultRect={defaultRect('components')}>
          <ComponentsPanel />
        </FloatingWindow>
      )}
      {isOpen('code') && (
        <FloatingWindow panelId="code" title="Code" defaultRect={defaultRect('code')} minSize={{ w: 360, h: 200 }}>
          <CodePanel />
        </FloatingWindow>
      )}
      {isOpen('agents') && (
        <FloatingWindow panelId="agents" title="AI" defaultRect={defaultRect('agents')} minSize={{ w: 300, h: 320 }}>
          <AgentsPanel />
        </FloatingWindow>
      )}
      {isOpen('comments') && (
        <FloatingWindow panelId="comments" title="Comments" defaultRect={defaultRect('comments')}>
          <CommentsPanel centerOnFrame={centerOnFrame} />
        </FloatingWindow>
      )}
    </>
  );
};
