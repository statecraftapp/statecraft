import { useMemo, useState } from "react";
import type { TranslatedError } from "../utils/errorMessages";
import type { SharedBuildFailure } from "../../convex/lib/buildFailure";
import type { DevServerNotice } from "../../convex/lib/devServerAccess";
import { useMutation, useQuery } from "../../server/runtime/react";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { AppShell } from "../components/AppShell";
import { ErrorBanner } from "../components/ErrorBanner";
import { useErrorState } from "../hooks/useErrorState";
import { useWorkspaceRole } from "../hooks/useWorkspaceRole";
import { useDesignSystem } from "../store/DesignSystemContext";
import { OnThisMacDesignSystems } from "../components/desktop/OnThisMacDesignSystems";
import {
  RowActionsMenu,
  RowMenuDivider,
  RowMenuItem,
} from "../components/DesignSystemRowMenu";
import { DsListRow } from "../components/DesignSystemListRow";
import { canManageLocalMachine } from "../lib/localMachine";
import { isSelectableDesignSystem } from '../adapters/designSystemVisibility';
import { ImportSourceMenuButton } from "../components/git/ImportSourceMenu";
import {
  Button, Card, Field, Input, Modal, Page, PageHeader, Stack, StatusDot, Text,
} from "../ui";

export function downloadStatecraftYaml(row: {
  slug: string;
  manifestYaml?: string;
  generatedStatecraftYaml?: string;
}): void {
  // Prefer the live `manifestYaml` (refreshed on every publish) over the
  // import-time `generatedStatecraftYaml` snapshot, so a user who has
  // re-published since the row was minted gets the current manifest.
  const yaml = row.manifestYaml ?? row.generatedStatecraftYaml;
  if (!yaml) return;
  const blob = new Blob([yaml], { type: "text/yaml" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "statecraft.yaml";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * A design system as `listSlimForWorkspace` returns it: everything except the
 * YAML bodies, which live in `designSystemBodies` and are fetched by id only by
 * the surfaces that render their text.
 */
export type SlimDesignSystemRow = {
  _id: Id<"designSystems">;
  workspaceId: Id<"workspaces">;
  name: string;
  slug: string;
  updatedAt: number;
  builtinKey?: string;
  manifestSource?: "web" | "ci" | "desktop";
  bundleExports?: string[];
  publishedBundle?: {
    publishedAt: number;
    publisherKind?: "desktop" | "ci";
  };
  /** The caller's own failed build, when the pages should show it. See
   * `sharedBuildFailure`. */
  buildFailure?: SharedBuildFailure | null;
  devServerStartedAtMs?: number;
  personalDevServerStartedAtMs?: number;
  devServerNotice?: DevServerNotice | null;
};

/** A slim row with its bodies joined back on: what the YAML editor edits. */
export type CustomRow = SlimDesignSystemRow & {
  yaml: string;
  // Full unstripped statecraft.yaml from the repo for kind:live rows that
  // have published since the field shipped. Rendered (read-only) in the
  // YAML view for CI/desktop-managed rows so the source-of-truth manifest
  // is visible + copyable. Absent for legacy rows / builtins / non-live
  // sources, where the editor falls back to `yaml`.
  manifestYaml?: string;
  // Set only on rows produced by the agent-driven DS-import flow
  // (convex/designSystemImports.ts::publishToWorkspace) at finalize time,
  // holding the CI-publish manifest the worker rendered. Largely superseded by
  // `manifestYaml`, which gets refreshed on every publish; this field
  // remains the only source for rows that have not re-published since the
  // import. Used as the download fallback.
  generatedStatecraftYaml?: string;
};

export function DesignSystemsRoute() {
  const { workspaceId } = useParams({ from: "/w/$workspaceId/design-systems" });
  const wsId = workspaceId as Id<"workspaces">;
  const navigate = useNavigate({ from: "/w/$workspaceId/design-systems" });

  // Slim: nothing on this page needs a YAML body. Validity comes from the
  // design-system context's resolve pass; the per-row "Download
  // statecraft.yaml" action fetches its own row's body when its menu opens.
  const customs = useQuery(api.designSystems.listSlimForWorkspace, {
    workspaceId: wsId,
  });
  // Viewers see the page without the actions that change it.
  const readOnly = useWorkspaceRole(wsId) === 'viewer';
  // Local machine (desktop app or browser local mode): slugs registered on this
  // machine (reported by the local shelf) so the same live DS is not duplicated
  // in the workspace list above.
  const localMachine = canManageLocalMachine();
  const [localSlugs, setLocalSlugs] = useState<string[]>([]);

  // Hide PR-review ephemerals from both the installed-from-gallery list
  // and the user-authored list: they are per-PR snapshots rather than
  // user-managed design systems. They are returned by `listForWorkspace` so
  // the editor can resolve them when a preview project references them; the
  // settings UI should not surface them.
  const galleryInstalledRows = useMemo(
    () =>
      (customs ?? []).filter(
        (c) => !!c.builtinKey && isSelectableDesignSystem(c),
      ),
    [customs],
  );
  const userCustomRows = useMemo(
    () =>
      (customs ?? []).filter(
        (c) =>
          !c.builtinKey &&
          isSelectableDesignSystem(c) &&
          !(localMachine && localSlugs.includes(c.slug)),
      ),
    [customs, localMachine, localSlugs],
  );

  return (
    <AppShell>
      <Page>
        <PageHeader spaceBelow={12}
          title="Design systems"
          description="Bundled colours, typography, spacing, components and more."
          actions={
            <>
              {!readOnly && (
                <Button asChild>
                  <Link
                    to="/w/$workspaceId/design-systems/gallery"
                    params={{ workspaceId: wsId }}
                  >
                    Browse gallery
                  </Link>
                </Button>
              )}
              {!readOnly && (
                <ImportSourceMenuButton
                  label="Import"
                  variant="primary"
                  onPick={(source) =>
                    navigate({
                      to: "/w/$workspaceId/design-system-import/new",
                      params: { workspaceId: wsId },
                      search: { source },
                    })
                  }
                />
              )}
            </>
          }
        />

        <Stack gap={10}>
          {galleryInstalledRows.length > 0 && (
            <Stack as="section" gap={3}>
              <Stack gap={1}>
                <Text as="h2" size="md" weight="medium">
                  Installed from gallery
                </Text>
                <Text as="p" size="sm" tone="secondary">
                  Gallery-installed design systems stay in sync with the source
                  YAML. Uninstall here or browse more via "Browse gallery" above.
                </Text>
              </Stack>
              <Stack>
                {galleryInstalledRows.map((c) => (
                  <CustomRowItem
                    key={c._id}
                    row={c}
                    onEdit={() =>
                      navigate({
                        to: "/w/$workspaceId/design-systems/$dsId",
                        params: { workspaceId: wsId, dsId: c._id },
                      })
                    }
                    readOnly={readOnly}
                    kind="gallery"
                  />
                ))}
              </Stack>
            </Stack>
          )}

          <Stack as="section" gap={3}>
            <Text as="h2" size="md" weight="medium">
              Your design systems
            </Text>
            {!customs && (
              <Text as="div" size="base" tone="secondary">
                Loading…
              </Text>
            )}
            {customs && userCustomRows.length === 0 && (
              <Card tone="dashed" padding={8}>
                <Stack gap={4} align="center">
                  <Text as="div" size="base" tone="secondary" lineHeight="normal" align="center">
                    Nothing here yet. Import a repository or folder to create one.
                  </Text>
                  {!readOnly && (
                    <ImportSourceMenuButton
                      label="Import"
                      variant="primary"
                      size="sm"
                      onPick={(source) =>
                        navigate({
                          to: "/w/$workspaceId/design-system-import/new",
                          params: { workspaceId: wsId },
                          search: { source },
                        })
                      }
                    />
                  )}
                </Stack>
              </Card>
            )}
            {customs && userCustomRows.length > 0 && (
              <Stack>
                {userCustomRows.map((c) => (
                  <CustomRowItem
                    key={c._id}
                    row={c}
                    onEdit={() =>
                    navigate({
                      to: "/w/$workspaceId/design-systems/$dsId",
                      params: { workspaceId: wsId, dsId: c._id },
                    })
                  }
                    readOnly={readOnly}
                  />
                ))}
              </Stack>
            )}
          </Stack>
        </Stack>

        {localMachine && (
          <OnThisMacDesignSystems
            workspaceId={wsId}
            onSlugsChange={setLocalSlugs}
          />
        )}
      </Page>
    </AppShell>
  );
}

// Total token count across every token group on the resolved adapter.
function countTokens(tokens: object | undefined): number {
  if (!tokens) return 0;
  let n = 0;
  for (const v of Object.values(tokens)) if (Array.isArray(v)) n += v.length;
  return n;
}

/**
 * The "Download statecraft.yaml" menu item, which is the only thing on this
 * page that needs a design system's YAML body.
 *
 * It fetches its own row's body rather than the list handing it down, because
 * `RowActionsMenu` renders its children only while open. The query then fires
 * for one row, when you open that row's menu, instead of the list joining every
 * row's manifest on every re-render to decide whether to draw a menu item.
 *
 * Always renders (disabled while loading, disabled with a reason when there is
 * no manifest) rather than disappearing: a menu that silently omits an item is
 * indistinguishable from a menu that failed to load it.
 */
function DownloadYamlItem({
  designSystemId,
  slug,
  close,
}: {
  designSystemId: Id<"designSystems">;
  slug: string;
  close: () => void;
}) {
  const bodies = useQuery(api.designSystems.getBodiesByIds, {
    ids: [designSystemId],
  });
  const body = bodies?.[0];
  const yaml = body?.manifestYaml ?? body?.generatedStatecraftYaml;
  return (
    <RowMenuItem
      label="Download statecraft.yaml"
      disabled={!yaml}
      title={
        bodies === undefined
          ? "Loading…"
          : yaml
            ? undefined
            : "This design system has no statecraft.yaml — it was not imported from a repo."
      }
      onClick={() => {
        close();
        if (body) downloadStatecraftYaml({ slug, ...body });
      }}
    />
  );
}

function CustomRowItem({
  row,
  onEdit,
  readOnly = false,
  kind = "user",
}: {
  row: SlimDesignSystemRow;
  onEdit: () => void;
  readOnly?: boolean;
  kind?: "user" | "gallery";
}) {
  const remove = useMutation(api.designSystems.remove);
  const uninstall = useMutation(api.designSystemGallery.uninstallGalleryEntry);
  const { adapters, customErrors } = useDesignSystem();
  const [deleting, setDeleting] = useState(false);
  const [confirmKind, setConfirmKind] = useState<"delete" | "uninstall" | null>(
    null,
  );
  const confirmErr = useErrorState();

  const adapter = adapters.find((a) => a.id === row._id);
  const framework = adapter?.framework ?? "react";
  const componentCount = adapter?.components.length ?? 0;
  const tokenCount = countTokens(adapter?.tokens);
  const paletteColors = (adapter?.tokens?.colors ?? [])
    .map((c) => c.value)
    .filter(Boolean);
  const canDelete = kind === "user" && !readOnly;
  const canUninstall = kind === "gallery" && !readOnly;
  // Every row has a menu now: Download always renders (it decides for itself
  // whether it is enabled, once opened; see `DownloadYamlItem`), so the list
  // never pays for every row's manifest up front just to know whether to draw
  // a kebab.
  const hasMenu = true;

  // Whether the YAML parses is already known: the design-system context parses
  // every row's YAML to resolve its adapter, and records the failures. Parsing
  // it a second time here tied this list to the YAML bodies.
  const parseStatus = customErrors.find((e) => e.id === row._id) ?? null;

  const trashed = useQuery(
    api.trash.list,
    confirmKind === "delete" ? { workspaceId: row.workspaceId } : "skip",
  );
  const editsInTrash = (trashed ?? [])
    .filter((p) => p.editsDesignSystem === row._id)
    .map((p) => p.name);

  const closeConfirm = () => {
    if (deleting) return;
    setConfirmKind(null);
    confirmErr.clearError();
  };

  const runDelete = async () => {
    setDeleting(true);
    confirmErr.clearError();
    try {
      await remove({ designSystemId: row._id });
      setConfirmKind(null);
    } catch (err) {
      confirmErr.handleError(err, "Delete failed");
    } finally {
      setDeleting(false);
    }
  };

  const runUninstall = async () => {
    setDeleting(true);
    confirmErr.clearError();
    try {
      await uninstall({ designSystemId: row._id });
      setConfirmKind(null);
    } catch (err) {
      confirmErr.handleError(err, "Uninstall failed");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <DsListRow
        onClick={onEdit}
        paletteColors={paletteColors}
        name={row.name}
        subline={
          <>
            <Text as="code" mono>{row.slug}.yaml</Text>
            {adapter && (
              <>
                {" · "}
                {framework === "vue" ? "Vue" : "React"}
                {componentCount > 0 &&
                  ` · ${componentCount} component${componentCount === 1 ? "" : "s"}`}
                {tokenCount > 0 && ` · ${tokenCount} token${tokenCount === 1 ? "" : "s"}`}
              </>
            )}
            {parseStatus && (
              <>
                {" · "}
                <Text tone="error">invalid YAML</Text>
              </>
            )}
          </>
        }
        badge={
          !parseStatus && row.builtinKey ? (
            <Text size="xs" tone="secondary">
              Gallery
            </Text>
          ) : !parseStatus && row.publishedBundle ? (
            <StatusDot tone="success" emphasis>Live</StatusDot>
          ) : undefined
        }
        right={
          hasMenu ? (
            <RowActionsMenu>
              {(close) => (
                <>
                  <DownloadYamlItem
                    designSystemId={row._id}
                    slug={row.slug}
                    close={close}
                  />
                  {(canDelete || canUninstall) && <RowMenuDivider />}
                  {canDelete && (
                    <RowMenuItem
                      label="Delete"
                      danger
                      onClick={() => {
                        close();
                        confirmErr.clearError();
                        setConfirmKind("delete");
                      }}
                    />
                  )}
                  {canUninstall && (
                    <RowMenuItem
                      label="Uninstall"
                      danger
                      onClick={() => {
                        close();
                        confirmErr.clearError();
                        setConfirmKind("uninstall");
                      }}
                    />
                  )}
                </>
              )}
            </RowActionsMenu>
          ) : undefined
        }
      />
      {confirmKind === "delete" && (
        <ConfirmDangerModal
          title="Delete design system"
          description={[
            `Deletes "${row.name}" from this workspace for good.`,
            "Delete the projects that use it first, including those in Trash.",
            ...(editsInTrash.length > 0
              ? [`Its component edits in Trash will also be deleted: ${editsInTrash.join(", ")}.`]
              : []),
            "You cannot undo this.",
          ].join(" ")}
          confirmName={row.name}
          confirmLabel="Delete permanently"
          pendingLabel="Deleting…"
          pending={deleting}
          error={confirmErr.error}
          onConfirm={runDelete}
          onCancel={closeConfirm}
        />
      )}
      {confirmKind === "uninstall" && (
        <ConfirmDangerModal
          title={`Uninstall "${row.name}"?`}
          description="Projects referencing it must be reassigned first. You can reinstall anytime from the gallery."
          confirmLabel="Uninstall"
          pendingLabel="Uninstalling…"
          pending={deleting}
          error={confirmErr.error}
          onConfirm={runUninstall}
          onCancel={closeConfirm}
        />
      )}
    </>
  );
}

function ConfirmDangerModal({
  title,
  description,
  confirmName,
  confirmLabel,
  pendingLabel,
  pending,
  error,
  onConfirm,
  onCancel,
}: {
  title: string;
  description: string;
  confirmName?: string;
  confirmLabel: string;
  pendingLabel: string;
  pending: boolean;
  error: TranslatedError | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const [input, setInput] = useState("");
  const requireType = !!confirmName;
  const matches = !requireType || input === confirmName;

  return (
    <Modal
      title={title}
      description={description}
      onClose={onCancel}
      tone="danger"
      align="top"
      padding={requireType || error ? 5 : 0}
      footer={
        <>
          <Button onClick={onCancel} disabled={pending}>
            Cancel
          </Button>
          <Button
            variant="danger"
            onClick={onConfirm}
            disabled={!matches || pending}
            autoFocus={!requireType}
          >
            {pending ? pendingLabel : confirmLabel}
          </Button>
        </>
      }
    >
      {(requireType || error) && (
        <Stack gap={3}>
          {requireType && (
            <Field
              label={
                <>
                  Type <strong>{confirmName}</strong> to confirm
                </>
              }
            >
              <Input
                type="text"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && matches && !pending) onConfirm();
                }}
                placeholder={confirmName}
                autoFocus
                disabled={pending}
              />
            </Field>
          )}
          {error && <ErrorBanner error={error} />}
        </Stack>
      )}
    </Modal>
  );
}
