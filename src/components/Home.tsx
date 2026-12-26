import React, { useMemo, useState } from "react";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useQuery } from "../../server/runtime/react";
import { ArchiveIcon, FigmaLogoIcon, CameraIcon } from "@radix-ui/react-icons";
import { api } from "../../backend/_generated/api";
import type { Id } from "../../backend/_generated/dataModel";
import { useProject } from "../store/ProjectContext";
import { useDesignSystem } from "../store/DesignSystemContext";
import { useWorkspaceRole } from "../hooks/useWorkspaceRole";
import { useErrorState } from "../hooks/useErrorState";
import { ErrorBanner } from "./ErrorBanner";
import { OldSyncNotice } from "./OldSyncNotice";
import { DeleteProjectDialog } from "./trash/DeleteProjectDialog";
import { DiskDeletesNotice } from "./trash/DiskDeletesNotice";
import { TrashList } from "./trash/TrashList";
import { FolderImportNotice } from "./folderImport/FolderImportNotice";
import { prContextLink } from "../utils/repoSourceLabel";
import { ImportSourceMenuButton } from "./git/ImportSourceMenu";
import { runtimeConfig } from "../lib/runtimeConfig";
import { useFigmaAccess } from "./figmaImport/useFigmaAccess";
import { TraceModal } from "./trace/TraceModal";
import { projectImportRows } from "./imports/projectImportRows";
import {
  ActionMenu, Avatar, Badge, Button, Field, Input, Modal, Page, PageHeader,
  Row, SegmentedControl, Stack, Table, TableCell, TableRow, Text,
} from "../ui";

// Shared grid template for the projects list header + rows:
// Name / Design system / Created by / Last edited / kebab.
const PROJECT_COLS = "minmax(0, 1.9fr) 0.9fr 1fr 0.8fr 32px";
// Local mode has one user, so every project has the same creator.
const LOCAL_PROJECT_COLS = "minmax(0, 1.9fr) 0.9fr 0.8fr 32px";

export const Home: React.FC = () => {
  const {
    projects,
    setActiveProjectId,
    createBlankScratchProject,
    duplicateProject,
  } = useProject();
  // `adapters` still backs the journey-import gate (which needs a DS to
  // materialize against) and the project-card DS badges — but no longer gates
  // project creation: "New project" creates a blank scratch project and the
  // in-editor onboarding window handles design-system choice.
  const { adapters } = useDesignSystem();
  const { workspaceId } = useParams({ strict: false }) as { workspaceId?: string };
  const wsId = (workspaceId as Id<"workspaces"> | undefined) ?? null;
  const navigate = useNavigate();
  const localMode = runtimeConfig().localMode;
  // Viewers see the page without the actions that change it.
  const readOnly = useWorkspaceRole(wsId) === 'viewer';
  // False when this server has no Figma app (backend/lib/figmaAccess.ts).
  const figmaAllowed = useFigmaAccess();
  // Row metadata (updatedAt / createdBy) isn't threaded through the
  // ProjectContext projection, so read it straight off the list query — Backend
  // dedupes this subscription with the one ProjectProvider already holds.
  const rowMetaRows = useQuery(
    api.projects.listForWorkspace,
    wsId ? { workspaceId: wsId } : "skip",
  );
  const memberRows = useQuery(
    api.workspaces.members,
    wsId ? { workspaceId: wsId } : "skip",
  );
  const rowMeta = useMemo(() => {
    const m = new Map<string, { updatedAt?: number; createdBy?: string }>();
    (rowMetaRows ?? []).forEach((r) =>
      m.set(r._id, { updatedAt: r.updatedAt, createdBy: r.createdBy }),
    );
    return m;
  }, [rowMetaRows]);
  const memberById = useMemo(() => {
    const m = new Map<
      string,
      { name?: string; email?: string; imageUrl?: string | null }
    >();
    (memberRows ?? []).forEach((mm) =>
      m.set(mm.userId, { name: mm.name, email: mm.email, imageUrl: mm.imageUrl }),
    );
    return m;
  }, [memberRows]);

  const [view, setView] = useState<"active" | "trash">("active");
  const [searchQuery, setSearchQuery] = useState("");
  // null = "All design systems"; otherwise a designSystemId to filter by.
  const [dsFilter, setDsFilter] = useState<string | null>(null);
  const trashedProjects = useQuery(
    api.trash.list,
    wsId ? { workspaceId: wsId } : "skip",
  );
  // Component projects (issue #164) belong to a design system, not to the
  // Projects screen — a 25-component system would otherwise bury real work.
  // Excluded once, HERE, rather than inside the search predicate, so the
  // empty-state below counts the same set the list renders: a workspace holding
  // only component projects should read "No projects found", not "No projects
  // match your filters". They stay reachable by direct URL and on disk.
  const visibleProjects = useMemo(
    () => projects.filter((p) => p.source !== "component-import"),
    [projects],
  );
  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return visibleProjects.filter((p) => {
      if (dsFilter && p.designSystemId !== dsFilter) return false;
      if (
        q &&
        !(
          p.name.toLowerCase().includes(q) ||
          (p.goal ?? "").toLowerCase().includes(q)
        )
      )
        return false;
      return true;
    });
  }, [visibleProjects, searchQuery, dsFilter]);
  const filteredTrashedProjects = useMemo(() => {
    const list = trashedProjects ?? [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter((p) => p.name.toLowerCase().includes(q));
  }, [trashedProjects, searchQuery]);
  const trashedCount = trashedProjects?.length ?? 0;

  const [isCreatingProject, setIsCreatingProject] = useState(false);
  const [traceOpen, setTraceOpen] = useState(false);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [duplicatingId, setDuplicatingId] = useState<string | null>(null);
  const [dupName, setDupName] = useState("");
  const [dupGoal, setDupGoal] = useState("");
  const [isDuplicating, setIsDuplicating] = useState(false);
  const dupErr = useErrorState();
  const createErr = useErrorState();

  const handleCreateProject = async () => {
    if (isCreatingProject) return;
    setIsCreatingProject(true);
    createErr.clearError();
    try {
      await createBlankScratchProject();
    } catch (err) {
      createErr.handleError(err, "Could not create project");
      setIsCreatingProject(false);
    }
    // On success we navigate to the editor, so no need to reset the flag.
  };

  const startDuplicate = (id: string, name: string, goal: string) => {
    setPendingDeleteId(null);
    setDuplicatingId(id);
    setDupName(`${name} copy`);
    setDupGoal(goal);
  };

  const cancelDuplicate = () => {
    setDuplicatingId(null);
    setDupName("");
    setDupGoal("");
  };

  const submitDuplicate = async () => {
    if (!duplicatingId || !dupName.trim() || isDuplicating) return;
    setIsDuplicating(true);
    dupErr.clearError();
    try {
      await duplicateProject(duplicatingId, dupName.trim(), dupGoal);
      cancelDuplicate();
    } catch (err) {
      dupErr.handleError(err, "Duplicate failed");
    } finally {
      setIsDuplicating(false);
    }
  };

  return (
    <Page>
      <PageHeader
        spaceBelow={12}
        title="Projects"
        description="Design and share components, pages and user journeys."
        actions={
          !readOnly ? (
            <>
            {/* One Import button, not one per source. The source is chosen
                HERE, in the button, not on the form — which is what stops the
                form reflowing as you pick. Same shape as the canvas dock's
                Handoff button. Figma rides in as a second group rather than a
                second button: it's a different KIND of source (design, not
                code), which the eyebrow says out loud, but it's still an
                import. */}
            <ImportSourceMenuButton
              label="Import"
              disabled={adapters.length === 0}
              title={
                adapters.length === 0
                  ? "Connect a design system first"
                  : "Import from your code, a design, a live page or a project folder"
              }
              onPick={(source) =>
                wsId &&
                navigate({
                  to: "/w/$workspaceId/journey-import/new",
                  params: { workspaceId: wsId },
                  search: { source },
                })
              }
              // Figma shows only on servers with a Figma app
              // (backend/lib/figmaAccess.ts). See `projectImportRows`.
              extraGroup={{
                eyebrow: "Other",
                rows: projectImportRows(figmaAllowed).map((row) => ({
                  ...row,
                  mark:
                    row.key === "figma" ? (
                      <FigmaLogoIcon width={20} height={20} />
                    ) : row.key === "folder" ? (
                      <ArchiveIcon width={20} height={20} />
                    ) : (
                      <CameraIcon width={20} height={20} />
                    ),
                  onPick: () => {
                    if (!wsId) return;
                    if (row.key === "trace") {
                      setTraceOpen(true);
                      return;
                    }
                    void navigate({
                      to:
                        row.key === "folder"
                          ? "/w/$workspaceId/folder-import"
                          : "/w/$workspaceId/figma-import/new",
                      params: { workspaceId: wsId },
                    });
                  },
                })),
              }}
            />

            <Button
              variant="primary"
              onClick={handleCreateProject}
              disabled={isCreatingProject}
            >
              {isCreatingProject ? "Creating…" : "New project"}
            </Button>
            </>
          ) : undefined
        }
      />

      <Stack gap={5}>
      <OldSyncNotice />
      {wsId && (
        <DiskDeletesNotice
          workspaceId={wsId}
          readOnly={readOnly}
          onViewTrash={() => setView("trash")}
        />
      )}
      {wsId && !readOnly && <FolderImportNotice workspaceId={wsId} />}
      {createErr.error && (
        <ErrorBanner error={createErr.error} onDismiss={createErr.clearError} />
      )}

      {/* filter toolbar */}
      <Row gap={3}>
        <Row gap={3} grow>
          <SegmentedControl
            label="Project list view"
            value={view}
            onChange={setView}
            options={[
              { value: "active", label: "Active" },
              {
                value: "trash",
                label: trashedCount > 0 ? `Trash (${trashedCount})` : "Trash",
              },
            ]}
          />
          {view === "active" && adapters.length > 0 && (
            <DsFilterDropdown
              adapters={adapters}
              value={dsFilter}
              onChange={setDsFilter}
            />
          )}
        </Row>
        <Stack width={220}>
          <Input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={view === "trash" ? "Search trash" : "Search projects"}
            aria-label={view === "trash" ? "Search trash" : "Search projects"}
          />
        </Stack>
      </Row>

      {view === "trash" ? (
        <TrashList projects={filteredTrashedProjects} canEdit={!readOnly} />
      ) : (
      /* borderless list */
      <Stack>
        <Table columns={localMode ? LOCAL_PROJECT_COLS : PROJECT_COLS} label="Projects">
          <TableRow header>
            <TableCell header>Name</TableCell>
            <TableCell header>Design system</TableCell>
            {!localMode && <TableCell header>Created by</TableCell>}
            <TableCell header>Last edited</TableCell>
            <TableCell header />
          </TableRow>

        {filteredProjects.map((b) => {
          const meta = rowMeta.get(b.id);
          const creator = meta?.createdBy
            ? memberById.get(meta.createdBy)
            : undefined;
          const creatorLabel = creator?.name || creator?.email || "Unknown";
          const dsName = b.designSystemId
            ? adapters.find((a) => a.id === b.designSystemId)?.name ||
              b.designSystemId
            : "—";
          return (
            <TableRow key={b.id} onClick={() => setActiveProjectId(b.id)}>
              {/* name + goal */}
              <TableCell>
                <Stack gap={0.5}>
                  <Row gap={2}>
                    <Text weight="medium" tight truncate>
                      {b.name}
                    </Text>
                    {b.source === "pr-review" && b.prContext && (() => {
                      const link = prContextLink(b.prContext);
                      return (
                        <Badge asChild>
                          <a
                            href={link.url}
                            target="_blank"
                            rel="noreferrer noopener"
                            onClick={(e) => e.stopPropagation()}
                            title={link.title}
                          >
                            {link.label}
                          </a>
                        </Badge>
                      );
                    })()}
                  </Row>
                  {b.goal && (
                    <Text as="div" size="xs" tone="secondary" truncate>
                      {b.goal}
                    </Text>
                  )}
                </Stack>
              </TableCell>

              {/* design system */}
              <TableCell>
                <Text as="div" size="base" tone="secondary" truncate>
                  {dsName}
                </Text>
              </TableCell>

              {/* created by */}
              {!localMode && (
              <TableCell>
                <Row gap={2}>
                  <Avatar
                    name={creator?.name}
                    email={creator?.email}
                    imageUrl={creator?.imageUrl}
                    size={20}
                  />
                  <Text size="base" truncate>
                    {creatorLabel}
                  </Text>
                </Row>
              </TableCell>
              )}

              {/* last edited */}
              <TableCell>
                <Text as="div" size="base" tone="secondary" truncate>
                  {formatRelativeTime(meta?.updatedAt)}
                </Text>
              </TableCell>

              {/* row actions */}
              <TableCell align="end">
                {!readOnly && (
                  <ProjectRowMenu
                    onOpen={() => setActiveProjectId(b.id)}
                    onDuplicate={() => startDuplicate(b.id, b.name, b.goal)}
                    onDelete={() => setPendingDeleteId(b.id)}
                  />
                )}
              </TableCell>
            </TableRow>
          );
        })}
        </Table>

        {filteredProjects.length === 0 && (
          <Stack paddingY={16}>
            <Text as="p" tone="secondary" align="center">
              {visibleProjects.length === 0
                ? `No projects found.${readOnly ? "" : " Create one to get started."}`
                : "No projects match your filters."}
            </Text>
          </Stack>
        )}
      </Stack>
      )}
      </Stack>

      {duplicatingId && (
        <DuplicateProjectModal
          name={dupName}
          goal={dupGoal}
          busy={isDuplicating}
          error={dupErr.error}
          onNameChange={setDupName}
          onGoalChange={setDupGoal}
          onCancel={cancelDuplicate}
          onSubmit={submitDuplicate}
        />
      )}

      {pendingDeleteId && (
        <DeleteProjectDialog
          project={{
            id: pendingDeleteId as Id<"projects">,
            name: projects.find((p) => p.id === pendingDeleteId)?.name ?? "",
          }}
          onClose={() => setPendingDeleteId(null)}
          onDeleted={() => {
            setPendingDeleteId(null);
          }}
        />
      )}
      {traceOpen && wsId ? (
        <TraceModal workspaceId={wsId} onClose={() => setTraceOpen(false)} />
      ) : null}
    </Page>
  );
};

const DuplicateProjectModal: React.FC<{
  name: string;
  goal: string;
  busy: boolean;
  error: import("../utils/errorMessages").TranslatedError | null;
  onNameChange: (v: string) => void;
  onGoalChange: (v: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}> = ({ name, goal, busy, error, onNameChange, onGoalChange, onCancel, onSubmit }) => {
  return (
    <Modal
      title="Duplicate project"
      onClose={onCancel}
      onSubmit={() => onSubmit()}
      footer={
        <>
          <Button variant="secondary" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!name.trim() || busy}>
            {busy ? "Duplicating…" : "Create copy"}
          </Button>
        </>
      }
    >
      <Stack gap={4}>
        <Field label="Name">
          <Input
            onPanel
            type="text"
            value={name}
            onChange={(e) => onNameChange(e.target.value)}
            autoFocus
          />
        </Field>
        <Field label="Description">
          <Input
            onPanel
            type="text"
            value={goal}
            onChange={(e) => onGoalChange(e.target.value)}
            placeholder="What user task does this enable?"
          />
        </Field>
        {error && <ErrorBanner error={error} />}
      </Stack>
    </Modal>
  );
};

function formatRelativeTime(ts: number | undefined): string {
  if (!ts) return "—";
  const diff = Date.now() - ts;
  const m = Math.floor(diff / 60000);
  if (m < 1) return "Just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d === 1) return "Yesterday";
  if (d < 7) return `${d} days ago`;
  return new Date(ts).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

// Per-row overflow menu (Open / Duplicate / Delete). Stops click propagation so
// interacting with the menu never triggers the row's open-project handler —
// React events bubble through the menu's portal to this wrapper.
const ProjectRowMenu: React.FC<{
  onOpen: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}> = ({ onOpen, onDuplicate, onDelete }) => (
  <Row onClick={(e) => e.stopPropagation()}>
    <ActionMenu
      actions={[
        { label: "Open", onSelect: onOpen },
        { label: "Duplicate", onSelect: onDuplicate },
        { separator: true },
        { label: "Move to Trash", danger: true, onSelect: onDelete },
      ]}
    />
  </Row>
);

// Client-side "filter projects by design system" dropdown for the list toolbar.
const DsFilterDropdown: React.FC<{
  adapters: { id: string; name: string }[];
  value: string | null;
  onChange: (v: string | null) => void;
}> = ({ adapters, value, onChange }) => {
  const current = value
    ? adapters.find((a) => a.id === value)?.name ?? "Design system"
    : "All design systems";
  return (
    <ActionMenu
      triggerLabel={current}
      align="start"
      maxHeight={280}
      actions={[
        {
          label: "All design systems",
          checked: value === null,
          onSelect: () => onChange(null),
        },
        ...adapters.map((a) => ({
          label: a.name,
          checked: value === a.id,
          onSelect: () => onChange(a.id),
        })),
      ]}
    />
  );
};
