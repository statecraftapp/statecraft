// How a component project is named and described (issue #164).
//
// One copy, because there are two ways to mint one (the cloud inline agent and
// `statecraft component edit`) and risk 6 is that they diverge. A component
// minted locally behaving differently from one minted in-app is a difference
// nobody looks for until something is already wrong.
//
// The name matters beyond display. `Component: Button` slugifies to
// `component-button`, which clusters these folders together in the sync root
// and in any alphabetical list. Decision 5's grouping comes from the naming
// convention rather than a nested directory layout.
//
// Pure string-building, no Backend imports, so the worker can import it too.

export type ComponentProjectMeta = {
  name: string;
  goal: string;
  description: string;
};

export function componentProjectMeta(args: {
  componentName: string;
  designSystemName: string;
  /** Repo-relative path the component was read from. */
  sourcePath: string;
  /** How this edit was started. Only the description differs. */
  origin: 'agent' | 'cli';
}): ComponentProjectMeta {
  const { componentName, designSystemName, sourcePath, origin } = args;
  const provenance =
    origin === 'agent'
      ? `Inlined from ${sourcePath}.`
      : `Scaffolded from ${sourcePath} by \`statecraft component edit\`.`;
  return {
    name: `Component: ${componentName}`,
    goal: `Edit the ${componentName} component of ${designSystemName}`,
    description: `${provenance} Edits here are pending changes against the design system until they're handed off.`,
  };
}
