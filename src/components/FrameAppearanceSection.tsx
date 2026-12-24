import React from 'react';
import { useParams } from '@tanstack/react-router';
import { useQuery, useMutation } from '../../server/runtime/react';
import { api } from '../../backend/_generated/api';
import type { Id } from '../../backend/_generated/dataModel';
import { useProject } from '../store/ProjectContext';
import { useDesignSystem } from '../store/DesignSystemContext';
import { FrameAppearancePanel } from './PropertiesPanel';
import { FieldLabel, Stack } from '../ui';

// Project-level frame appearance (frame background/border colour + the
// components used when grouping elements). This used to live in the right
// panel's no-selection state; with the contextual inspector (issue #154) the
// deselected canvas is intentionally empty, so this project-scoped surface
// moved into the Details card. Wiring mirrors PropertiesPanel's old
// no-selection branch exactly.
export const FrameAppearanceSection: React.FC = () => {
  const { projects, activeProjectId, updateProject, isReadOnly } = useProject();
  const { activeAdapter } = useDesignSystem();
  const project = projects.find((b) => b.id === activeProjectId);

  const { workspaceId } = useParams({ strict: false }) as { workspaceId?: string };
  const workspaceGroupDefaults = useQuery(
    api.workspaces.getGroupDefaults,
    workspaceId ? { workspaceId: workspaceId as Id<'workspaces'> } : 'skip',
  );
  const setWorkspaceGroupDefaults = useMutation(api.workspaces.setGroupDefaults);

  // Frame appearance is an editing surface — hidden in read-only / snapshot view.
  if (isReadOnly || !project) return null;

  // Components a designer might wrap a selection in. Prefer layout/container
  // categories; fall back to the full catalog so the picker is never empty.
  const containerRe = /container|layout|stack|flex|grid|box|row|column|group|wrapper/i;
  const layoutComponents = activeAdapter.components.filter((c) => containerRe.test(c.category));
  const componentOptions = (
    layoutComponents.length > 0 ? layoutComponents : activeAdapter.components
  ).map((c) => ({ label: c.label, tagName: c.tagName }));

  // Text/typography components for the Text tool — prefer text-ish categories,
  // fall back to the full catalog so the picker is never empty.
  const textRe = /text|type|typography|heading|title|label|paragraph|prose/i;
  const textComponents = activeAdapter.components.filter(
    (c) => textRe.test(c.category) || textRe.test(c.label),
  );
  const textComponentOptions = (
    textComponents.length > 0 ? textComponents : activeAdapter.components
  ).map((c) => ({ label: c.label, tagName: c.tagName }));

  return (
    <Stack gap={2}>
      <FieldLabel>Frame defaults</FieldLabel>
      <FrameAppearancePanel
        compact
        frameBorderColor={project.frameBorderColor ?? ''}
      onChangeBorderColor={(v) => updateProject({ frameBorderColor: v })}
      frameBackground={project.frameBackground ?? ''}
      onChangeBackground={(v) => updateProject({ frameBackground: v })}
      colorTokens={activeAdapter.tokens?.colors ?? []}
      disabled={false}
      componentOptions={componentOptions}
      textComponentOptions={textComponentOptions}
      groupComponent={project.groupComponent ?? ''}
      flexGroupComponent={project.flexGroupComponent ?? ''}
      textComponent={project.textComponent ?? ''}
      onChangeGroupComponent={(v) => updateProject({ groupComponent: v })}
      onChangeFlexGroupComponent={(v) => updateProject({ flexGroupComponent: v })}
      onChangeTextComponent={(v) => updateProject({ textComponent: v })}
      workspaceGroupDefault={workspaceGroupDefaults?.groupComponent ?? null}
      workspaceFlexGroupDefault={workspaceGroupDefaults?.flexGroupComponent ?? null}
      workspaceTextDefault={workspaceGroupDefaults?.textComponent ?? null}
      onSetWorkspaceGroupDefault={
        workspaceId
          ? (v) =>
              setWorkspaceGroupDefaults({
                workspaceId: workspaceId as Id<'workspaces'>,
                groupComponent: v,
              })
          : undefined
      }
      onSetWorkspaceFlexGroupDefault={
        workspaceId
          ? (v) =>
              setWorkspaceGroupDefaults({
                workspaceId: workspaceId as Id<'workspaces'>,
                flexGroupComponent: v,
              })
          : undefined
      }
      onSetWorkspaceTextDefault={
        workspaceId
          ? (v) =>
              setWorkspaceGroupDefaults({
                workspaceId: workspaceId as Id<'workspaces'>,
                textComponent: v,
              })
          : undefined
      }
      />
    </Stack>
  );
};
