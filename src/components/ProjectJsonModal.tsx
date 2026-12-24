import React, { useMemo, useState } from "react";
import { Button, Modal, Stack, Text, Textarea } from "../ui";
import type { Project, State, Transition } from "../types";

export interface ProjectJsonReplacePayload {
  states: State[];
  transitions: Transition[];
  name?: string;
  goal?: string;
  description?: string;
  designSystemId?: string;
}

interface Props {
  project: Project;
  onClose: () => void;
  onReplace: (data: ProjectJsonReplacePayload) => void;
}

export const ProjectJsonModal: React.FC<Props> = ({
  project,
  onClose,
  onReplace,
}) => {
  const initial = useMemo(
    () =>
      JSON.stringify(
        {
          name: project.name,
          goal: project.goal,
          description: project.description,
          designSystemId: project.designSystemId,
          states: project.states,
          transitions: project.transitions,
        },
        null,
        2,
      ),
    [project],
  );
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const dirty = value !== initial;

  const handleApply = () => {
    setError(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch (e) {
      setError(`Invalid JSON: ${(e as Error).message}`);
      return;
    }
    if (!parsed || typeof parsed !== "object") {
      setError("Expected a JSON object.");
      return;
    }
    const p = parsed as Record<string, unknown>;
    if (!Array.isArray(p.states) || !Array.isArray(p.transitions)) {
      setError("Missing `states` or `transitions` array.");
      return;
    }
    const confirmMsg =
      `Replace "${project.name}" with ${(p.states as unknown[]).length} states` +
      ` and ${(p.transitions as unknown[]).length} transitions? This cannot be undone (except via Undo).`;
    if (!window.confirm(confirmMsg)) return;
    // Accept the legacy `constraints` key on import so JSON exported before
    // the rename can still round-trip into the editor.
    const legacyConstraints =
      typeof p.constraints === "string" ? p.constraints : undefined;
    onReplace({
      states: p.states as State[],
      transitions: p.transitions as Transition[],
      name: typeof p.name === "string" ? p.name : undefined,
      goal: typeof p.goal === "string" ? p.goal : undefined,
      description:
        typeof p.description === "string" ? p.description : legacyConstraints,
      designSystemId:
        typeof p.designSystemId === "string" ? p.designSystemId : undefined,
    });
    onClose();
  };

  return (
    <Modal
      title="Project JSON"
      onClose={onClose}
      width="min(900px, 90vw)"
      padding={0}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button onClick={handleApply} disabled={!dirty}>
            Apply changes
          </Button>
        </>
      }
    >
      <Stack paddingY={4} paddingX={5} gap={2}>
        <Text as="p" size="xs" tone="secondary">
          Select and copy to export. Paste over to replace — changes apply when
          you click "Apply changes".
        </Text>
        <Textarea
          mono
          rows={28}
          wrap="off"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          spellCheck={false}
        />
        {error && (
          <Text as="p" size="sm" tone="error">
            {error}
          </Text>
        )}
      </Stack>
    </Modal>
  );
};
