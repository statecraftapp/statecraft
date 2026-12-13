// The journey's transitions as the coding agent's handoff task lists them.
// The task tells the agent to build only these, so it does not add navigation
// the design does not have, such as a Back link.

interface TransitionSource {
  states: Array<{ id: string; name: string }>;
  transitions: Array<{ fromStateId: string; toStateId: string; label: string }>;
}

/**
 * One line per transition, such as `Cart -> Checkout, "Pay"`. With selected
 * states, only the transitions that start from one of them.
 */
export function handoffTransitionLines(
  project: TransitionSource,
  selectedStateIds?: string[],
): string[] {
  const nameById = new Map(project.states.map((s) => [s.id, s.name.trim() || s.id]));
  const selected = selectedStateIds && selectedStateIds.length > 0 ? new Set(selectedStateIds) : null;
  return project.transitions
    .filter((t) => !selected || selected.has(t.fromStateId))
    .map((t) => {
      const from = nameById.get(t.fromStateId) ?? t.fromStateId;
      const to = nameById.get(t.toStateId) ?? t.toStateId;
      const label = t.label.trim();
      return label ? `${from} -> ${to}, "${label}"` : `${from} -> ${to}`;
    });
}
