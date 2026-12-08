import type { Id } from '../../../convex/_generated/dataModel';
import { DesignSystemGalleryPreview } from '../DesignSystemGalleryPreview';
import { FirstUseShell } from './FirstUseShell';

/**
 * A library, rendered, before you commit to it.
 *
 * This is the gallery detail page's body inside first use's frame rather than a
 * link to the page itself: previewing used to navigate to
 * `/design-systems/gallery/$key`, which dropped someone mid-onboarding into the
 * full app — section tabs, and a breadcrumb to a Design systems page listing
 * nothing they had installed yet.
 *
 * No heading of its own. `DesignSystemGalleryPreview` prints the template's
 * name, its resolve status and Install, and a first-use heading above that
 * would be a second title for the same thing.
 */
export function PreviewALibrary({
  workspaceId,
  templateKey,
  onBack,
  onInstalled,
}: {
  workspaceId: Id<'workspaces'>;
  templateKey: string;
  onBack: () => void;
  onInstalled: () => void;
}) {
  return (
    <FirstUseShell onBack={onBack} width={1100}>
      <DesignSystemGalleryPreview
        workspaceId={workspaceId}
        templateKey={templateKey}
        onInstalled={() => onInstalled()}
      />
    </FirstUseShell>
  );
}
