// Resolve a `data-transition` attribute value to the transition it names.
//
// The marker carries a transition's `id`. Every writer in the codebase writes
// the id — the canvas via `astUpdateElementPropByPid`, the once-per-load
// migration in `ProjectContext` — and both Play hit-tests read it back that
// way.
//
// Agent-facing prose used to say the marker carried the `label` instead, and
// agents authoring from it produced prototypes where every click was a no-op:
// the frames rendered, the transition graph was correct, `fromElementPid`
// resolved, and nothing anywhere reported a problem. One measurement put it at
// 36 dead transitions out of 37 (issue #284). The prose is fixed, but the
// prototypes already written from it are not, so the lookup accepts a label
// too.
//
// The label arm is deliberately narrow. Labels are display text and carry no
// uniqueness constraint — "submit" on ten states is ordinary — so it applies
// only when exactly one transition out of the current state wears that label.
// Ambiguity resolves to no navigation, which is what happened before.
//
// Note the asymmetry: ids are matched project-wide and then filtered by
// `fromStateId` (a marker copied to another state should not fire), while
// labels are only ever matched within the current state, because that is the
// scope in which a label can be unambiguous at all.
export function resolveTransitionMarker<
  T extends { id: string; fromStateId: string; label: string },
>(transitions: readonly T[], marker: string, fromStateId: string): T | undefined {
  const byId = transitions.find((t) => t.id === marker);
  if (byId) return byId.fromStateId === fromStateId ? byId : undefined;

  const byLabel = transitions.filter(
    (t) => t.fromStateId === fromStateId && t.label === marker,
  );
  return byLabel.length === 1 ? byLabel[0] : undefined;
}
