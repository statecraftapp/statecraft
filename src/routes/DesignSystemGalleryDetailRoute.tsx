import { useQuery } from "../../server/runtime/react";
import { useNavigate, useParams } from "@tanstack/react-router";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { AppShell } from "../components/AppShell";
import { DesignSystemGalleryPreview } from "../components/DesignSystemGalleryPreview";
import { Page } from "../ui";

// Chrome only: breadcrumb, page frame, and where an install goes. The preview
// itself is shared with first use; see `DesignSystemGalleryPreview`.
export function DesignSystemGalleryDetailRoute() {
  const { workspaceId, key } = useParams({
    from: "/w/$workspaceId/design-systems/gallery/$key",
  });
  const wsId = workspaceId as Id<"workspaces">;
  const navigate = useNavigate();

  // Only for the breadcrumb label. The preview subscribes to the same query, so
  // Convex serves one subscription for both.
  const template = useQuery(api.designSystemGallery.getGalleryTemplate, {
    workspaceId: wsId,
    key,
  });

  return (
    <AppShell
      chrome="detail"
      breadcrumb={[
        { label: "Design systems", to: `/w/${wsId}/design-systems` },
        { label: "Template gallery", to: `/w/${wsId}/design-systems/gallery` },
        { label: template?.name ?? "Design system" },
      ]}
    >
      <Page>
        <DesignSystemGalleryPreview
          workspaceId={wsId}
          templateKey={key}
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
