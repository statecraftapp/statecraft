import { useMemo, useState } from "react";
import { useMutation, useQuery } from "../../server/runtime/react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { ErrorBanner } from "./ErrorBanner";
import { useErrorState } from "../hooks/useErrorState";
import { useWorkspaceRole } from "../hooks/useWorkspaceRole";
import { DsListRow, LoadKindBadge } from "./DesignSystemListRow";
import { Button, Card, Eyebrow, Input, Stack, Text } from "../ui";

// The Template Gallery's list, shared by the gallery route and first use.
//
// First use had its own: a flat grid of name + framework + description, no
// search, no groups, no palette chips, no load-kind badges. Not a deliberate
// simplification — it existed because the gallery lived inside a route with
// `AppShell chrome="detail"` and first use renders inside `FirstUseShell`, so
// the screen redrew a simpler list rather than share this one. The same shape
// of mistake `runs/*` was extracted to fix, and the same fix: the caller owns
// its chrome, this owns the list.
//
// It deliberately owns the install mutation, the error banner and the
// writability check as well as the rendering. Those are the parts a second
// caller silently gets wrong — first use's copy had no writability check at
// all, so an expired workspace offered an Install button that could only fail.
//
// `DesignSystemDetailBody` is the same pattern one level down: the installed-DS
// detail page and the gallery-template preview share a body.

export type GalleryEntry = {
  key: string;
  name: string;
  description: string;
  group: string;
  installed: boolean;
  framework: "react" | "vue";
  loadKind: "none" | "css" | "npm" | "host" | "live";
  npmPackage?: string;
  componentCount: number;
  tokenCount: number;
  paletteColors: string[];
};

// Group render order; unknown groups fall to the end in insertion order.
const PREFERRED_GROUPS = [
  "Core",
  "Popular",
  "Headless",
  "Tailwind",
  "Classic",
  "Enterprise",
  "Dashboards",
  "Mobile",
  "Minimal",
  "Utility",
  "Other",
];

export function DesignSystemGalleryList({
  workspaceId,
  onPreview,
  onInstalled,
}: {
  workspaceId: Id<"workspaces">;
  /** Omit and the rows aren't clickable — install is then the only action. */
  onPreview?: (key: string) => void;
  onInstalled: (designSystemId: Id<"designSystems">) => void;
}) {
  const gallery = useQuery(api.designSystemGallery.listGallery, {
    workspaceId,
  }) as GalleryEntry[] | undefined;
  // Viewers see the page without the actions that change it.
  const readOnly = useWorkspaceRole(workspaceId) === 'viewer';

  const install = useMutation(api.designSystemGallery.installFromGallery);
  const [installing, setInstalling] = useState<string | null>(null);
  const { error, handleError, clearError } = useErrorState();

  const [query, setQuery] = useState("");

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    const by: Record<string, GalleryEntry[]> = {};
    for (const entry of gallery ?? []) {
      if (q && !`${entry.name} ${entry.description}`.toLowerCase().includes(q))
        continue;
      const g = entry.group || "Other";
      (by[g] ??= []).push(entry);
    }
    return PREFERRED_GROUPS.filter((g) => by[g])
      .map((g) => [g, by[g]] as const)
      .concat(
        Object.entries(by).filter(
          ([g]) => !PREFERRED_GROUPS.includes(g),
        ) as [string, GalleryEntry[]][],
      );
  }, [gallery, query]);

  const handleInstall = async (key: string) => {
    setInstalling(key);
    clearError();
    try {
      const result = await install({ workspaceId, key });
      onInstalled(result._id);
    } catch (err) {
      handleError(err, "Install failed");
    } finally {
      setInstalling(null);
    }
  };

  return (
    <Stack gap={6}>
      <Stack gap={4}>
        {error && <ErrorBanner error={error} onDismiss={clearError} />}

        <Stack maxWidth={360}>
          <Input
            size="sm"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search design systems…"
          />
        </Stack>
      </Stack>

      {!gallery && (
        <Stack paddingY={4}>
          <Text size="base" tone="secondary">
            Loading gallery…
          </Text>
        </Stack>
      )}

      {gallery && grouped.length === 0 && (
        <Card tone="dashed" padding={8}>
          <Text as="div" size="base" tone="secondary" align="center">
            No design systems match your search.
          </Text>
        </Card>
      )}

      {gallery && grouped.length > 0 && (
        <Stack gap={8}>
          {grouped.map(([groupName, entries]) => (
            <Stack as="section" key={groupName} gap={2}>
              <Eyebrow as="h2">{groupName}</Eyebrow>
              <Stack>
                {entries.map((entry) => (
                  <DsListRow
                    key={entry.key}
                    onClick={onPreview ? () => onPreview(entry.key) : undefined}
                    paletteColors={entry.paletteColors}
                    name={entry.name}
                    subline={
                      <>
                        {entry.framework === "vue" ? "Vue" : "React"}
                        {entry.componentCount > 0 &&
                          ` · ${entry.componentCount} component${entry.componentCount === 1 ? "" : "s"}`}
                        {entry.tokenCount > 0 &&
                          ` · ${entry.tokenCount} token${entry.tokenCount === 1 ? "" : "s"}`}
                        {entry.description ? ` — ${entry.description}` : ""}
                      </>
                    }
                    badge={
                      <LoadKindBadge
                        kind={entry.loadKind}
                        npmPackage={entry.npmPackage}
                      />
                    }
                    right={
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleInstall(entry.key);
                        }}
                        disabled={readOnly || installing === entry.key}
                      >
                        {installing === entry.key ? "Installing…" : "Install"}
                      </Button>
                    }
                  />
                ))}
              </Stack>
            </Stack>
          ))}
        </Stack>
      )}
    </Stack>
  );
}
