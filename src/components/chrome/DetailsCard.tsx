import React, { useEffect, useRef, useState } from 'react';
import { useProject } from '../../store/ProjectContext';
import { useDock } from '../dock/DockContext';
import { Sidebar } from '../Sidebar';
import { persistProjectName } from '../../services/projectPersistence';
import { DetailsCardFrame } from '../../ui/Editor/Editor';

// Expandable top-left Details card (issue #154). Re-houses the project-metadata
// surface (the old left Sidebar — goal/description/dimensions/states/transitions
// /design-system + theme) as a floating, collapsible card over the full-bleed
// canvas. The header (Statecraft mark → all projects, project name, and a
// minimise/expand toggle) is shared between states: minimised, only the header
// shows; expanded, the full Sidebar hangs below it. Agents moved out to its own
// dock window.
export const DetailsCard: React.FC<{
  centerOnFrame?: (frameId: string, targetScale?: number) => void;
  viewerWidthOverride?: number | 'auto' | null;
  onViewerWidthChange?: (width: number | 'auto' | null) => void;
}> = (props) => {
  const {
    projects,
    activeProjectId,
    setActiveProjectId,
    setActiveStateId,
    setActiveElementId,
    updateProject,
  } = useProject();
  const { bringToFront, zIndexOf, requestReflow } = useDock();
  const project = projects.find((p) => p.id === activeProjectId);
  const [collapsed, setCollapsed] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState('');

  // Start above any persisted-open windows so the sidebar is visible on load.
  useEffect(() => {
    bringToFront('details');
  }, [bringToFront]);

  // Expanding the card grows it down the left edge; ask open windows to re-flow
  // clear of its new footprint (collapsing shrinks it, so nothing is newly
  // covered — windows stay put). Skip the initial mount so load doesn't animate.
  const didMountRef = useRef(false);
  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    requestReflow();
  }, [collapsed, requestReflow]);

  if (!project) return null;

  const z = zIndexOf('details');

  const goToAllProjects = () => {
    setActiveElementId(null);
    setActiveStateId('');
    setActiveProjectId(null);
  };

  const startRename = () => {
    setDraftName(project.name);
    setEditingName(true);
  };

  // Commit on Enter / "Done"; an empty or unchanged name is treated as a cancel.
  const commitRename = () => {
    const trimmed = draftName.trim();
    if (trimmed && trimmed !== project.name) {
      // Y.Doc meta — instant for live collaborators on this project.
      updateProject({ name: trimmed });
      // Durable row (name + first-rename slug) — read by the projects list, CLI,
      // play viewer, and sync daemon. Fire directly so the rename doesn't wait on
      // the shape-gated 60s checkpoint, which a name-only change never trips.
      if (activeProjectId) {
        persistProjectName(activeProjectId, trimmed).catch(console.error);
      }
    }
    setEditingName(false);
  };

  // Esc reverts — drop the draft and leave the canonical name untouched.
  const cancelRename = () => setEditingName(false);

  // The header reads as two buttons: a small Statecraft mark (→ all projects)
  // and, when minimised, a large name+expand button that reopens the card.
  // Expanded, the name is plain text and a trailing minus button minimises.
  return (
    <DetailsCardFrame
      title={project.name}
      zIndex={z}
      collapsed={collapsed}
      onPointerDown={() => bringToFront('details')}
      onHome={goToAllProjects}
      onExpand={() => setCollapsed(false)}
      onMinimise={() => setCollapsed(true)}
      onRename={startRename}
      rename={
        editingName
          ? {
              value: draftName,
              onChange: setDraftName,
              onKeyDown: (e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitRename();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  cancelRename();
                }
                e.stopPropagation();
              },
              onDone: commitRename,
            }
          : null
      }
    >
      <Sidebar {...props} />
    </DetailsCardFrame>
  );
};
