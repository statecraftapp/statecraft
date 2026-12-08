import type { Id } from '../../../convex/_generated/dataModel';
import { DesignSystemGalleryList } from '../DesignSystemGalleryList';
import { FirstUseShell } from './FirstUseShell';

/**
 * The fast door, and the reason this flow needs no sample project: picking here
 * is instant, so the alternative to a ten-minute agent run is a working canvas
 * in seconds rather than a spinner with something to read beside it.
 *
 * It is the product's Template Gallery, put in front of a new user instead of
 * left behind the Design systems page and a dropdown optgroup — the same list
 * component the gallery route renders, not a simplified copy of it. The copy it
 * replaced had no search, no groups, no palette chips, no load-kind badges and
 * no writability check, so an expired workspace offered an Install button that
 * could only fail.
 *
 * Preview stays in the flow: it goes to `?preview=<key>`, which renders the
 * gallery detail page's own body inside `FirstUseShell`. Linking to that route
 * instead dropped someone mid-onboarding into the full app.
 */
export function ChooseALibrary({
  workspaceId,
  onPreview,
  onBack,
  onInstalled,
}: {
  workspaceId: Id<'workspaces'>;
  onPreview: (templateKey: string) => void;
  onBack: () => void;
  onInstalled: () => void;
}) {
  return (
    <FirstUseShell
      heading="Choose a library to start with"
      lede="Everything renders against it immediately. You can import your own later — a project is not locked to the library it started on."
      onBack={onBack}
      width={780}
    >
      <DesignSystemGalleryList
        workspaceId={workspaceId}
        onPreview={onPreview}
        onInstalled={() => onInstalled()}
      />
    </FirstUseShell>
  );
}
