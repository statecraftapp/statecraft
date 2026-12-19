import { useEffect, useState } from "react";
import { useMutation, useQuery } from "../../server/runtime/react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { ErrorBanner } from "./ErrorBanner";
import { useErrorState } from "../hooks/useErrorState";
import { useWorkspaceRole } from "../hooks/useWorkspaceRole";
import { parseDesignSystemYaml } from "../adapters/yamlSchema";
import { resolveCustomAdapter } from "../adapters/resolver";
import type { DesignSystemAdapter } from "../types/designSystem";
import {
  DesignSystemDetailBody,
  StatusPill,
} from "./DesignSystemDetailBody";
import { Button, Heading, Row, Stack, Text } from "../ui";

// Read-only preview of a gallery template — the same body as an installed
// design system's detail page (live preview + token fingerprint + catalog), but
// resolved on the fly from the template YAML (nothing is written to the
// workspace) with an "Install" call-to-action. Every gallery template is
// npm / css / host / none, so `resolveCustomAdapter` needs no bundle fetcher.
//
// Shared by the gallery detail route and first use, which is why it renders no
// chrome of its own: first use previewing a library used to navigate to the
// route, and so dropped someone mid-onboarding into the full app — section
// tabs, breadcrumb and all — for a look at a template they had not chosen yet.
// The caller owns the frame; this owns the preview. Same split as
// `DesignSystemGalleryList` one level up.
//
// It carries its own header because the name, the resolve status and Install
// belong to the template rather than to whatever is framing it. A caller that
// already prints a heading should not print a second one.
export function DesignSystemGalleryPreview({
  workspaceId,
  templateKey,
  onInstalled,
}: {
  workspaceId: Id<"workspaces">;
  templateKey: string;
  onInstalled: (designSystemId: Id<"designSystems">) => void;
}) {
  const wsId = workspaceId;
  const key = templateKey;
  const template = useQuery(api.designSystemGallery.getGalleryTemplate, {
    workspaceId: wsId,
    key,
  });
  // Viewers see the page without the actions that change it.
  const readOnly = useWorkspaceRole(wsId) === 'viewer';

  const install = useMutation(api.designSystemGallery.installFromGallery);
  const [installing, setInstalling] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  const [adapter, setAdapter] = useState<DesignSystemAdapter>();
  const [resolveError, setResolveError] = useState<string | undefined>();
  const [resolving, setResolving] = useState(false);

  const tKey = template?.key;
  const tYaml = template?.yaml;
  const tName = template?.name;
  const tFramework = template?.framework ?? "react";

  // Resolve the template into a live adapter whenever the template loads.
  useEffect(() => {
    if (!tKey || !tYaml) return;
    let cancelled = false;
    setResolving(true);
    setResolveError(undefined);
    setAdapter(undefined);
    const parsed = parseDesignSystemYaml(tYaml);
    if (!parsed.ok) {
      setResolveError(
        parsed.errors
          .map((e) => (e.path ? `${e.path}: ${e.message}` : e.message))
          .join("; "),
      );
      setResolving(false);
      return;
    }
    resolveCustomAdapter(
      parsed.data,
      `gallery:${tKey}`,
      tName ?? tKey,
      tKey,
      undefined,
      tFramework,
    )
      .then((a) => {
        if (!cancelled) {
          setAdapter(a);
          setResolving(false);
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setResolveError(e instanceof Error ? e.message : String(e));
          setResolving(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [tKey, tYaml, tName, tFramework]);

  const name = template?.name ?? "Design system";

  const handleInstall = async () => {
    setInstalling(true);
    clearError();
    try {
      const result = await install({ workspaceId: wsId, key });
      onInstalled(result._id);
    } catch (err) {
      handleError(err, "Install failed");
    } finally {
      setInstalling(false);
    }
  };

  if (template === undefined) {
    return (
      <Stack as="p" paddingY={6}>
        <Text size="sm" tone="secondary">
          Loading…
        </Text>
      </Stack>
    );
  }
  if (template === null) {
    return (
      <Stack as="p" paddingY={6}>
        <Text size="sm" tone="secondary">
          This gallery template does not exist.
        </Text>
      </Stack>
    );
  }

  const frameworkLabel = template.framework === "vue" ? "Vue" : "React";
  const status = resolveError
    ? { ok: false as const, label: "Failed to load" }
    : resolving || !adapter
      ? { ok: undefined, label: "Resolving…" }
      : { ok: true as const, label: "Ready" };

  return (
    <Stack gap={8}>
      <Stack as="header" direction="row" justify="between" align="start" gap={4} collapse>
        <Stack gap={3}>
          <Stack gap={2}>
            <Row gap={2.5}>
              <Heading level={1} weight="semibold">
                {name}
              </Heading>
              <StatusPill ok={status.ok} label={status.label} />
            </Row>
            <Text as="div" size="sm" tone="secondary">
              <Row as="p" gap={2} wrap>
                {frameworkLabel}
                <Text tone="tertiary">·</Text> Gallery
                {template.componentCount > 0 && (
                  <>
                    <Text tone="tertiary">·</Text>{" "}
                    {template.componentCount} components
                  </>
                )}
                {template.tokenCount > 0 && (
                  <>
                    <Text tone="tertiary">·</Text> {template.tokenCount}{" "}
                    tokens
                  </>
                )}
              </Row>
            </Text>
          </Stack>
          {template.description && (
            <Text as="p" size="sm" tone="secondary" lineHeight="normal" maxWidth={620}>
              {template.description}
            </Text>
          )}
        </Stack>
        <Button
          variant="primary"
          onClick={handleInstall}
          disabled={readOnly || installing}
        >
          {installing ? "Installing…" : "Install"}
        </Button>
      </Stack>

      <Stack gap={4}>
        {error && <ErrorBanner error={error} onDismiss={clearError} />}

        <DesignSystemDetailBody
          adapter={adapter}
          resolveError={!!resolveError}
          resolvePending={resolving}
          resolveErrorMessage={resolveError}
        />
      </Stack>
    </Stack>
  );
}
