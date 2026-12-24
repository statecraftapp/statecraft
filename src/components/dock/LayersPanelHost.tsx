import React from 'react';
import { useProject } from '../../store/ProjectContext';
import { findFrameSource } from '../../utils/frameSource';
import { stripPids } from '../../utils/strippedCode';
import { LayersPanel } from '../LayersPanel';
import { Stack } from '../../ui/Stack/Stack';
import { Text } from '../../ui/Text/Text';

// Feeds the prop-driven LayersPanel from the editor-side ProjectContext so the
// layers tree can live in a floating dock window (issue #154). Mirrors the
// wiring the old in-iframe drawer did for its Layers tab.
export const LayersPanelHost: React.FC = () => {
    const {
        projects,
        activeProjectId,
        activeStateId,
        selectedElementIds,
        setSelectedElementIds,
        activeElementId,
        setActiveElementId,
        toggleElementSelection,
        updateStateCode,
    } = useProject();
    const project = projects.find((p) => p.id === activeProjectId);
    const activeState = findFrameSource(project, activeStateId);
    const editorFramework = project?.framework ?? 'react';

    if (!activeState) {
        return (
            <Stack grow align="center" justify="center" padding={4}>
                <Text size="sm" tone="secondary">Select a state to see its layers.</Text>
            </Stack>
        );
    }

    return (
        <LayersPanel
            code={stripPids(activeState.code ?? '')}
            fullCode={activeState.code ?? ''}
            stateId={activeState.id}
            selectedElementIds={selectedElementIds}
            setSelectedElementIds={setSelectedElementIds}
            activeElementId={activeElementId}
            setActiveElementId={setActiveElementId}
            toggleElementSelection={toggleElementSelection}
            onFullCodeChange={(newFull) => updateStateCode(activeStateId, newFull)}
            framework={editorFramework}
        />
    );
};
