import { useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useMutation, useQuery } from "../../server/runtime/react";
import Editor from "react-simple-code-editor";
import Prism from "prismjs";
import "prismjs/components/prism-yaml";
import { api } from "../../backend/_generated/api";
import type { Id } from "../../backend/_generated/dataModel";
import { AppShell } from "../components/AppShell";
import { ErrorBanner } from "../components/ErrorBanner";
import { useErrorState } from "../hooks/useErrorState";
import { useWorkspaceRole } from "../hooks/useWorkspaceRole";
import { parseDesignSystemYaml } from "../adapters/yamlSchema";
import { useDesignSystem } from "../store/DesignSystemContext";
import type { CustomRow } from "./DesignSystemsRoute";
import { Button, Callout, Card, Heading, Input, List, ListItem, Page, Row, Stack, Text } from "../ui";
import { LatestBuildFailedCallout } from "../components/LatestBuildFailedCallout";
import { DevServerStatusCallout } from "../components/DevServerStatusCallout";
import { RebuildLoopCallout } from "../components/RebuildLoopCallout";
import { rebuildLoopNotice } from "../lib/rebuildLoopText";
import { formatDateTime } from "../lib/relativeTime";

// The YAML editor for a single design system. It has its own route
// (`/w/<ws>/design-systems/<dsId>/yaml`) rather than a branch inside the list
// page, so the breadcrumb, the browser Back button, and a pasted link all
// agree about where you are. Reached from the detail page's "Edit YAML"
// action, and from "Create & edit" on the list page.

export function DesignSystemYamlRoute() {
  const { workspaceId, dsId } = useParams({
    from: "/w/$workspaceId/design-systems/$dsId/yaml",
  });
  const wsId = workspaceId as Id<"workspaces">;

  // The list is slim (no YAML bodies); this page is the one surface that edits
  // the body text, so it fetches exactly its own row's.
  const customs = useQuery(api.designSystems.listSlimForWorkspace, {
    workspaceId: wsId,
  });
  const slim = customs?.find((c) => c._id === dsId) ?? null;
  const bodies = useQuery(
    api.designSystems.getBodiesByIds,
    slim ? { ids: [slim._id] } : "skip",
  );
  const body = bodies?.[0];
  const row: CustomRow | null = slim && body ? { ...slim, ...body } : null;
  // Viewers see the page without the actions that change it.
  const readOnly = useWorkspaceRole(wsId) === 'viewer';

  const breadcrumb = [
    { label: "Design systems", to: `/w/${workspaceId}/design-systems` },
    {
      // Use `slim` rather than `row`: the name is on the row and should not
      // wait for the body fetch to land before the breadcrumb can say it.
      label: slim?.name ?? "Design system",
      to: `/w/${workspaceId}/design-systems/${dsId}`,
    },
    { label: "Edit YAML" },
  ];

  // `slim && !body` means still loading rather than missing: the row exists
  // and its body has not arrived. Falling through to "does not exist" would
  // flash a not-found on every visit.
  if (customs === undefined || (slim !== null && bodies === undefined)) {
    return (
      <AppShell chrome="detail" breadcrumb={breadcrumb}>
        <Page>
          <Stack paddingY={6}>
            <Text as="p" size="sm" tone="secondary">
              Loading…
            </Text>
          </Stack>
        </Page>
      </AppShell>
    );
  }
  if (!row) {
    return (
      <AppShell chrome="detail" breadcrumb={breadcrumb}>
        <Page>
          <Stack paddingY={6}>
            <Text as="p" size="sm" tone="secondary">
              This design system does not exist in this workspace.
            </Text>
          </Stack>
        </Page>
      </AppShell>
    );
  }

  return (
    <AppShell chrome="detail" breadcrumb={breadcrumb}>
      {/* Keyed so navigating between design systems (e.g. straight into a
          fresh Duplicate) swaps the editor's draft state rather than
          carrying the previous row's unsaved buffer across. */}
      <DesignSystemEditor key={row._id} row={row} readOnly={readOnly} />
    </AppShell>
  );
}

function DesignSystemEditor({
  row,
  readOnly = false,
}: {
  row: CustomRow;
  readOnly?: boolean;
}) {
  const navigate = useNavigate();
  const update = useMutation(api.designSystems.update);
  const duplicate = useMutation(api.designSystems.duplicateDesignSystem);
  const { customErrors, customPending } = useDesignSystem();

  // Manifest-managed rows are read-only: `statecraft.yaml` in the repo is
  // the source of truth and the server rejects YAML writes. `'ci'` is pushed
  // by `statecraft publish`; `'desktop'` is mirrored by the local daemon on
  // every rebuild (issue #49 follow-up). Either way the file wins; Duplicate
  // is the escape hatch.
  const manifestManaged =
    row.manifestSource === "ci" || row.manifestSource === "desktop";
  const effectiveReadOnly = readOnly || manifestManaged;

  // For read-only manifest-managed rows we show the full `statecraft.yaml`
  // (`row.manifestYaml`) so the view matches the source of truth in the
  // repo, and copying it back into a project file works. Editable rows bind
  // to the stripped `row.yaml` (the editor surface the server accepts on
  // save). Legacy rows that have not published since the field shipped have
  // no `manifestYaml` yet and fall back to `row.yaml`.
  const displayYaml =
    effectiveReadOnly && row.manifestYaml ? row.manifestYaml : row.yaml;
  const showingFullManifest = effectiveReadOnly && !!row.manifestYaml;

  const [name, setName] = useState(row.name);
  const [yamlText, setYamlText] = useState(displayYaml);
  const [saving, setSaving] = useState(false);
  const [lastSavedAt, setLastSavedAt] = useState<number>(row.updatedAt);
  const [duplicating, setDuplicating] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied">("idle");
  const editorErr = useErrorState();

  useEffect(() => {
    setName(row.name);
    setYamlText(displayYaml);
    setLastSavedAt(row.updatedAt);
    setCopyState("idle");
  }, [row._id, displayYaml]);

  const validation = useMemo(() => parseDesignSystemYaml(yamlText), [yamlText]);
  const resolveError = customErrors.find((e) => e.id === row._id);
  const isResolving = customPending.some((p) => p.id === row._id);
  // The stored YAML is the last version that built, so it parses even when
  // the repo's current file was refused. Whether the caller's latest change
  // failed comes from the server. See `sharedBuildFailure`.
  const buildFailure = row.buildFailure ?? null;
  const rebuildLoop = rebuildLoopNotice(row.status);
  const devServer =
    row.devServerStartedAtMs !== undefined || row.personalDevServerStartedAtMs !== undefined;
  // The publish time appears once: in the callout when it shows one,
  // otherwise in the banner.
  const calloutShowsPublish = buildFailure !== null && !devServer;

  // Read-only rows cannot go dirty. `yamlText` may be the full manifest
  // (different from `row.yaml`) but there is nothing to save, so that
  // mismatch must not trip the dirty flag.
  const dirty =
    !effectiveReadOnly && (yamlText !== row.yaml || name.trim() !== row.name);
  const canSave =
    dirty &&
    name.trim().length > 0 &&
    validation.ok &&
    !saving &&
    !effectiveReadOnly;

  const handleCopy = async () => {
    editorErr.clearError();
    try {
      await navigator.clipboard.writeText(yamlText);
      setCopyState("copied");
      window.setTimeout(() => setCopyState("idle"), 1500);
    } catch (err) {
      editorErr.handleError(err, "Copy failed");
    }
  };

  const handleDuplicate = async () => {
    if (duplicating) return;
    const proposed = window.prompt(
      `Duplicate "${row.name}". Pick a name for the new design system:`,
      `${row.name} (copy)`,
    );
    if (!proposed) return;
    const trimmed = proposed.trim();
    if (!trimmed) return;
    setDuplicating(true);
    editorErr.clearError();
    try {
      // Duplicate exists so you can edit a manifest-managed system's YAML;
      // land in the copy's editor rather than back on the list, where the
      // user would have to hunt for the row they just made.
      const { _id } = await duplicate({
        designSystemId: row._id,
        newName: trimmed,
      });
      void navigate({
        to: "/w/$workspaceId/design-systems/$dsId/yaml",
        params: { workspaceId: row.workspaceId, dsId: _id },
      });
    } catch (err) {
      editorErr.handleError(err, "Duplicate failed");
    } finally {
      setDuplicating(false);
    }
  };

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    editorErr.clearError();
    try {
      const patch: {
        designSystemId: Id<"designSystems">;
        name?: string;
        yaml?: string;
      } = {
        designSystemId: row._id,
      };
      if (name.trim() !== row.name) patch.name = name.trim();
      if (yamlText !== row.yaml) patch.yaml = yamlText;
      await update(patch);
      setLastSavedAt(Date.now());
    } catch (err) {
      editorErr.handleError(err, "Save failed");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Stack grow align="center">
      <Stack grow gap={4} width="100%" maxWidth={1080} paddingY={6} paddingX={8}>
        {/* The visible name is an input, so the page's heading is hidden. */}
        <Heading level={1} visuallyHidden>
          {row.name}
        </Heading>
        <Row gap={3} wrap>
          <Stack grow>
            <Input
              size="lg"
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={!!row.builtinKey || effectiveReadOnly}
              title={
                row.builtinKey
                  ? "Built-in design systems cannot be renamed"
                  : manifestManaged
                    ? "Manifest-managed design systems are renamed in statecraft.yaml"
                    : undefined
              }
            />
          </Stack>
          <Text size="xs" tone="secondary">
            <code>{row.slug}.yaml</code>
          </Text>
          {effectiveReadOnly ? (
            <Button onClick={handleCopy}>
              {copyState === "copied" ? "Copied" : "Copy YAML"}
            </Button>
          ) : (
            <Button variant="primary" onClick={handleSave} disabled={!canSave}>
              {saving ? "Saving…" : dirty ? "Save" : "Saved"}
            </Button>
          )}
        </Row>

        {/* Above the YAML, so a failed build is seen without scrolling. */}
        {buildFailure && (
          <LatestBuildFailedCallout
            failure={buildFailure}
            publishedAtMs={row.publishedBundle?.publishedAt}
            devServer={devServer}
          />
        )}

        {row.devServerNotice && (
          <DevServerStatusCallout
            notice={row.devServerNotice}
            personalRunning={row.personalDevServerStartedAtMs !== undefined}
            teamRunning={row.devServerStartedAtMs !== undefined}
          />
        )}

        {rebuildLoop && <RebuildLoopCallout notice={rebuildLoop} />}

        {manifestManaged && (
          <ManifestManagedBanner
            source={row.manifestSource === "desktop" ? "desktop" : "ci"}
            publishedAt={calloutShowsPublish ? undefined : row.publishedBundle?.publishedAt}
            latestBuildFailed={!!buildFailure}
            slug={row.slug}
            duplicating={duplicating}
            showingFullManifest={showingFullManifest}
            onDuplicate={handleDuplicate}
          />
        )}

        <Stack grow gap={3}>
          {/* Code editor surface: keeps its own styling (out of scope for the
              component library, like a design-system preview). */}
          <div
            style={{
              flex: 1,
              border: "1px solid var(--border-muted)",
              borderRadius: "var(--r-btn)",
              overflow: "auto",
              background: "var(--ink-0)",
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, monospace",
              fontSize: "var(--fs-sm)",
            }}
          >
            <Editor
              value={yamlText}
              onValueChange={effectiveReadOnly ? () => {} : setYamlText}
              highlight={(code) =>
                Prism.highlight(code, Prism.languages.yaml, "yaml")
              }
              padding={16}
              disabled={effectiveReadOnly}
              style={{
                minHeight: "100%",
                fontFamily: "inherit",
                fontSize: "inherit",
              }}
            />
          </div>

          <ValidationPanel
            validation={validation}
            lastSavedAt={lastSavedAt}
            resolveError={resolveError?.message}
            isResolving={isResolving}
            buildFailed={!!buildFailure}
          />
          {editorErr.error && (
            <ErrorBanner
              error={editorErr.error}
              onDismiss={editorErr.clearError}
            />
          )}
        </Stack>
      </Stack>
    </Stack>
  );
}

function ManifestManagedBanner({
  source,
  publishedAt,
  latestBuildFailed,
  slug,
  duplicating,
  showingFullManifest,
  onDuplicate,
}: {
  source: "ci" | "desktop";
  /** Absent when the callout above already shows it. */
  publishedAt?: number;
  /** The caller's latest change did not build, so the YAML shown is an older version. */
  latestBuildFailed: boolean;
  slug: string;
  duplicating: boolean;
  showingFullManifest: boolean;
  onDuplicate: () => void;
}) {
  const stamp = publishedAt ? formatDateTime(publishedAt) : null;
  // Both sources mean `statecraft.yaml` is authoritative; the wording differs
  // by who pushes it. `'desktop'` = the local daemon mirrors the file on
  // every rebuild; `'ci'` = `statecraft publish`.
  const title = source === "desktop" ? "Managed by statecraft.yaml" : "Managed by CI";
  // When the row carries the full unstripped manifest (new publishes), the
  // editor shows it verbatim, so say so. Legacy rows without `manifestYaml`
  // still see the stripped editor surface; the wording softens accordingly.
  // When the latest change failed, the repo's file is not the one shown: the
  // YAML is the last version that built.
  const viewNote = latestBuildFailed
    ? " The YAML below is the last version that built. You cannot edit it here, but you can copy it."
    : showingFullManifest
      ? " The YAML below is the full statecraft.yaml from your repo. You cannot edit it here, but you can copy it."
      : "";
  const detail =
    source === "desktop" ? (
      <>
        Edit <code>{slug}/statecraft.yaml</code> in your repo and save — the
        daemon rebuilds and republishes, including <code>scope</code> /{" "}
        <code>components</code>.
        {stamp ? ` Last built on ${stamp}.` : ""}
        {viewNote}
      </>
    ) : (
      <>
        Edit <code>{slug}/statecraft.yaml</code> in the repo and push to
        publish.
        {stamp ? ` Last published from CI on ${stamp}.` : ""}
        {viewNote}
      </>
    );
  return (
    <Card tone="quiet" paddingY={3} paddingX={4}>
      <Row gap={4}>
        <Stack grow gap={0.5}>
          <Text size="sm" weight="semibold" tone="primary">
            {title}
          </Text>
          <Text size="sm" tone="secondary">{detail}</Text>
        </Stack>
        <Button onClick={onDuplicate} disabled={duplicating}>
          {duplicating ? "Duplicating…" : "Duplicate this design system"}
        </Button>
      </Row>
    </Card>
  );
}

function ValidationPanel({
  validation,
  lastSavedAt,
  resolveError,
  isResolving,
  buildFailed,
}: {
  validation: ReturnType<typeof parseDesignSystemYaml>;
  lastSavedAt: number;
  resolveError?: string;
  isResolving?: boolean;
  /** The latest build failed. The callout above the YAML says why. */
  buildFailed: boolean;
}) {
  if (!validation.ok) {
    return (
      <Callout
        tone="error"
        size="sm"
        title={
          <Text weight="semibold" tone="error">
            {validation.errors.length === 1
              ? "1 error"
              : `${validation.errors.length} errors`}
          </Text>
        }
        note={
          <List gap={0.5}>
            {validation.errors.slice(0, 8).map((e, i) => (
              <ListItem key={i}>
                <Text tone="primary">
                  {e.path ? (
                    <>
                      <code>{e.path}</code> — {e.message}
                    </>
                  ) : (
                    e.message
                  )}
                </Text>
              </ListItem>
            ))}
            {validation.errors.length > 8 && (
              <ListItem>
                <Text tone="secondary">
                  …{validation.errors.length - 8} more
                </Text>
              </ListItem>
            )}
          </List>
        }
      />
    );
  }

  const source = validation.data.source;
  const tailwindEnabled = validation.data.tailwind.render?.enabled === true;

  return (
    <Stack gap={2}>
      {resolveError && (
        <Callout
          tone="error"
          size="sm"
          title={
            <Text weight="semibold" tone="error">
              Failed to load package
            </Text>
          }
          note={<Text tone="primary">{resolveError}</Text>}
        />
      )}
      {!resolveError && isResolving && (
        <Card tone="quiet" paddingY={2.5} paddingX={3.5}>
          <Text size="sm" tone="secondary">
            Loading package from esm.sh…
          </Text>
        </Card>
      )}
      {tailwindEnabled && (
        <Callout
          tone="warning"
          size="sm"
          title={
            <Text weight="semibold" tone="warning">
              Tailwind Play CDN enabled
            </Text>
          }
          note={
            <Text tone="primary">
              Compiles in-browser, adds ~300KB and 1–2s to first render. For faster
              previews, precompile and list your stylesheet in{" "}
              <code>stylesheets</code> instead.
            </Text>
          }
        />
      )}
      <Card tone="quiet" paddingY={2.5} paddingX={3.5}>
        <Row justify="between">
          <Text size="sm" tone="secondary">
            {buildFailed
              ? `Last saved ${formatRelative(lastSavedAt)}.`
              : `✓ Valid. Last saved ${formatRelative(lastSavedAt)}.`}
          </Text>
          <Text size="xs" tone="tertiary">
            source: {source.kind}
            {source.kind === "npm"
              ? ` (${source.npm}@${source.version})`
              : source.kind === "host"
                ? ` (${source.host})`
                : ""}
          </Text>
        </Row>
      </Card>
    </Stack>
  );
}

function formatRelative(ts: number): string {
  const diffMs = Date.now() - ts;
  if (diffMs < 5000) return "just now";
  if (diffMs < 60_000) return `${Math.floor(diffMs / 1000)}s ago`;
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}m ago`;
  return new Date(ts).toLocaleString();
}
