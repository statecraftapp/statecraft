import React from "react";
import { InspectorSectionHeader } from "../../ui/Inspector/Inspector";

/* The Properties inspector's section divider ("Props", "Transitions", "Styles").
 * Thin alias over `InspectorSectionHeader` from `src/ui/Inspector/Inspector`. */
export const SectionHeader: React.FC<{
  title: string;
  description: string;
  /** First section in the panel; skips the top border that would otherwise
   *  double up with the element-name header's existing bottom border. */
  first?: boolean;
}> = (props) => <InspectorSectionHeader {...props} />;
