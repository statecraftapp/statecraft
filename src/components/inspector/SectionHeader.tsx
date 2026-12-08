import React from "react";
import { InspectorSectionHeader } from "../../ui/Inspector/Inspector";

/* The Properties inspector's section divider — "Props", "Transitions", "Styles".
 *
 * The marketing films re-author the inspector (remotion/src/proto/FilmInspector.tsx —
 * the real one is bound to ProjectContext and can't be imported into a Remotion
 * bundle), and import this so the divider cannot drift from the real one. It is
 * now a thin alias over the library's InspectorSectionHeader, kept at this path
 * for that import.
 */
export const SectionHeader: React.FC<{
  title: string;
  description: string;
  /** First section in the panel; skips the top border that would otherwise
   *  double up with the element-name header's existing bottom border. */
  first?: boolean;
}> = (props) => <InspectorSectionHeader {...props} />;
