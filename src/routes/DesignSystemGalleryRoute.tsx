import { useNavigate, useParams } from "@tanstack/react-router";
import type { Id } from "../../convex/_generated/dataModel";
import { AppShell } from "../components/AppShell";
import { DesignSystemGalleryList } from "../components/DesignSystemGalleryList";
import { Page, PageHeader } from "../ui";

// The gallery page is now its chrome: header, breadcrumb, and where a row or an
// install goes. The list itself is shared with first use; see
// `DesignSystemGalleryList`.
export function DesignSystemGalleryRoute() {
  const { workspaceId } = useParams({
    from: "/w/$workspaceId/design-systems/gallery",
  });
  const wsId = workspaceId as Id<"workspaces">;
  const navigate = useNavigate();

  return (
    <AppShell
      chrome="detail"
      breadcrumb={[
        { label: "Design systems", to: `/w/${wsId}/design-systems` },
        { label: "Template gallery" },
      ]}
    >
      <Page>
        <PageHeader
          title="Template gallery"
          description={
            <>
              Install any of these design systems into the workspace. They stay in
              sync with the source YAML on every workspace load. Uninstall later
              from the row menu on the Design systems page.
            </>
          }
        />

        <DesignSystemGalleryList
          workspaceId={wsId}
          onPreview={(key) =>
            navigate({
              to: "/w/$workspaceId/design-systems/gallery/$key",
              params: { workspaceId: wsId, key },
            })
          }
          onInstalled={(dsId) =>
            navigate({
              to: "/w/$workspaceId/design-systems/$dsId",
              params: { workspaceId: wsId, dsId },
            })
          }
        />
      </Page>
    </AppShell>
  );
}
