import { useMemo } from 'react';
import { useProject } from '../store/ProjectContext';
import { findFrameSource } from '../utils/frameSource';
import {
  getElementInfo as reactGetElementInfo,
  getElementSource as reactGetElementSource,
} from '../utils/astUtils';
import {
  getElementInfo as vueGetElementInfo,
  getElementSource as vueGetElementSource,
} from '../utils/vueAstUtils';

// The currently-selected element, distilled into the context the in-editor chat
// agent needs to act on it without the user describing it in words. Powers both
// the "Share selection" checkbox in the AI window and the inspector's "Ask for
// changes" button.
export interface SelectionContext {
  /** The element's tag/component name, e.g. "Button". */
  elementName: string;
  /** The containing frame's human label (the state's name). */
  frameName: string;
  /** Every canvas object is a state/frame now. */
  frameKind: 'state';
  /** The frame (state) id the element lives in. */
  stateId: string;
  /** The element's source span (carries its `data-pid`). */
  source: string;
  /** One-line label for UI, e.g. "<Button /> in Confirmation-Screen". */
  label: string;
}

// Derives the selection context from the live ProjectContext. Returns null
// unless exactly one element is selected, we're not viewing a read-only
// snapshot, and the element is genuinely extractable from source. Multi-select,
// transition/sticky selections, and empty selections all yield null, and the
// callers hide their affordances in that case.
export function useSelectionContext(): SelectionContext | null {
  const {
    projects,
    activeProjectId,
    activeStateId,
    activeElementId,
    selectedElementIds,
    activeSnapshotId,
  } = useProject();

  const project = projects.find((p) => p.id === activeProjectId);
  const framework = project?.framework ?? 'react';
  // Every canvas object is a state/frame now.
  const activeFrame = findFrameSource(project, activeStateId);
  const frameCode = activeFrame?.code;
  const frameId = activeFrame?.id;
  const stateName = activeFrame?.name;

  return useMemo<SelectionContext | null>(() => {
    if (activeSnapshotId) return null;
    if (selectedElementIds.length !== 1) return null;
    if (!activeFrame || !frameCode || !activeElementId || !frameId) return null;

    const getElementInfo = framework === 'vue' ? vueGetElementInfo : reactGetElementInfo;
    const getElementSource =
      framework === 'vue' ? vueGetElementSource : reactGetElementSource;

    const info = getElementInfo(frameCode, activeElementId, frameId);
    const source = getElementSource(frameCode, activeElementId, frameId);
    if (!info || !source) return null;

    const frameName = stateName ?? 'a state';

    return {
      elementName: info.name,
      frameName,
      frameKind: 'state',
      stateId: frameId,
      source,
      label: `<${info.name} /> in ${frameName}`,
    };
    // Key the parse on the code/id/framework, not the freshly-allocated
    // `activeFrame` object (findFrameSource returns a new object each render).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    activeSnapshotId,
    selectedElementIds.length,
    frameCode,
    frameId,
    activeElementId,
    framework,
    stateName,
  ]);
}
