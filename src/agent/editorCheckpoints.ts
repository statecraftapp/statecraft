// Per-turn rollback checkpoints for the in-editor chat agent. Before the agent
// makes its first edit to a project during a message turn, we snapshot that
// project's content; the assistant message stores the snapshot map so the user
// can "restore to before this change" (Cline / Claude.ai style). This is
// independent of the yjs UndoManager. Cmd-Z continues to work as a normal,
// separate undo, as the user requested.
//
// Snapshots are captured only for the project that is active at the moment of
// the edit. Because the agent reaches other projects by selecting them (which
// makes them active), the project being edited is always the active one when a
// tool fires, so "snapshot the active project on first touch" covers
// cross-project turns too.

import type { State, Transition } from '../types';

export interface ProjectSnapshot {
  states: State[];
  transitions: Transition[];
  name: string;
  goal: string;
  description: string;
  designSystemId: string;
}

export type CheckpointData = Record<string, ProjectSnapshot>;

export class CheckpointRecorder {
  private captured: CheckpointData = {};
  // Returns the current content of a project, but only if it is the one
  // currently loaded/active. Returns null otherwise, since we cannot read a
  // project whose yjs doc is not loaded.
  constructor(private readSnapshot: (projectId: string) => ProjectSnapshot | null) {}

  record(projectId: string): void {
    if (this.captured[projectId]) return;
    const snap = this.readSnapshot(projectId);
    if (snap) this.captured[projectId] = snap;
  }

  hasAny(): boolean {
    return Object.keys(this.captured).length > 0;
  }

  toJSON(): string | null {
    return this.hasAny() ? JSON.stringify(this.captured) : null;
  }
}

export function parseCheckpoint(json: string | null | undefined): CheckpointData | null {
  if (!json) return null;
  try {
    const data = JSON.parse(json) as CheckpointData;
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

export interface RestoreHelpers {
  selectProject: (projectId: string) => Promise<{ ok: boolean; error?: string }>;
  getActiveProjectId: () => string | null;
  replaceProjectContent: (data: {
    states: State[];
    transitions: Transition[];
    name?: string;
    goal?: string;
    description?: string;
    designSystemId?: string;
  }) => void;
}

// Restore every project captured in a checkpoint to its pre-edit content.
// Switches the active project as needed so `replaceProjectContent` (which
// targets the active yjs doc) hits the right project.
export async function restoreCheckpoint(
  data: CheckpointData,
  helpers: RestoreHelpers,
): Promise<{ ok: boolean; error?: string }> {
  const projectIds = Object.keys(data);
  for (const projectId of projectIds) {
    if (helpers.getActiveProjectId() !== projectId) {
      const res = await helpers.selectProject(projectId);
      if (!res.ok) return { ok: false, error: res.error ?? `Could not open project ${projectId} to restore it.` };
    }
    const snap = data[projectId];
    helpers.replaceProjectContent({
      states: snap.states,
      transitions: snap.transitions,
      name: snap.name,
      goal: snap.goal,
      description: snap.description,
      designSystemId: snap.designSystemId,
    });
  }
  return { ok: true };
}

// -----------------------------------------------------------------------------
// Version-backed checkpoints (the current path). Instead of stashing a private
// full-content blob on the chat message, a turn now creates real entries in the
// project's shared Versions history: a "before" version (the canvas as it was
// when the user sent the message, which is the turn's restore point) and an
// "after" version (the result). The message stores only the version ids, so
// "Restore" reuses the same `restoreSnapshot` the Versions menu uses. See
// `ProjectContext.createAgentSnapshot`.
// -----------------------------------------------------------------------------

// Per edited project: the version ids bracketing the turn. Multi-project turns
// (the agent navigated + edited elsewhere) carry one entry per project.
export interface TurnVersions {
  kind: 'versions';
  perProject: Record<string, { before: string | null; after: string | null }>;
}

export class VersionRecorder {
  private perProject: Record<string, { before: string | null; after: string | null }> = {};
  // Creates (or reuses, via dedupe) the pre-turn "before" version for a project
  // and returns its id, or null if it couldn't (e.g. the project isn't active).
  constructor(private createBefore: (projectId: string) => string | null) {}

  // Called on the first edit to a project during a turn (before the mutation
  // lands), so the "before" version captures the pre-edit canvas.
  recordBefore(projectId: string): void {
    if (this.perProject[projectId]) return;
    this.perProject[projectId] = { before: this.createBefore(projectId), after: null };
  }

  touchedProjectIds(): string[] {
    return Object.keys(this.perProject);
  }

  setAfter(projectId: string, versionId: string | null): void {
    const entry = this.perProject[projectId];
    if (entry) entry.after = versionId;
  }

  hasAny(): boolean {
    return Object.keys(this.perProject).length > 0;
  }

  toJSON(): string | null {
    if (!this.hasAny()) return null;
    const payload: TurnVersions = { kind: 'versions', perProject: this.perProject };
    return JSON.stringify(payload);
  }
}

// Parse a stored checkpoint string into the version shape, or null if it is the
// legacy full-content blob (or absent), which lets the restore handler branch.
export function parseTurnVersions(json: string | null | undefined): TurnVersions | null {
  if (!json) return null;
  try {
    const data = JSON.parse(json) as { kind?: string; perProject?: unknown };
    if (data && data.kind === 'versions' && data.perProject && typeof data.perProject === 'object') {
      return data as TurnVersions;
    }
  } catch {
    /* legacy blob or malformed */
  }
  return null;
}

// True when at least one edited project has a restorable "before" version.
export function hasRestorePoint(v: TurnVersions): boolean {
  return Object.values(v.perProject).some((p) => p.before);
}

export interface VersionRestoreHelpers {
  selectProject: (projectId: string) => Promise<{ ok: boolean; error?: string }>;
  getActiveProjectId: () => string | null;
  restoreSnapshot: (snapshotId: string) => void | Promise<void>;
}

// Restore each edited project to its pre-turn "before" version, switching the
// active project as needed (restoreSnapshot targets the active doc).
export async function restoreTurnVersions(
  v: TurnVersions,
  helpers: VersionRestoreHelpers,
): Promise<{ ok: boolean; error?: string }> {
  for (const [projectId, ids] of Object.entries(v.perProject)) {
    if (!ids.before) continue;
    if (helpers.getActiveProjectId() !== projectId) {
      const res = await helpers.selectProject(projectId);
      if (!res.ok) return { ok: false, error: res.error ?? `Could not open project ${projectId} to restore it.` };
    }
    try {
      // Body may be fetched from Backend (snapshot bodies are externalized).
      await helpers.restoreSnapshot(ids.before);
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'This restore point could not be loaded.',
      };
    }
  }
  return { ok: true };
}
