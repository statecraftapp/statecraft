// Server-side Y.Doc mutator. Mirrors the daemon's Rust `ProjectMutator`
// (planned in Phase 5) but in Node, using the same `yjs` library and the
// shared `backend/yjsSchema.ts` encoders so writes round-trip through the
// canvas reader without translation.
//
// Lifecycle:
//   1. constructor — empty local Y.Doc, subscribed to its update events
//   2. init(runId, name, goal, description) — mints a project on the server
//      and seeds the server's yjsUpdates with an empty snapshot; the local
//      Doc is already in the same (empty) state, so subsequent updates apply
//      cleanly on both sides.
//   3. appendState({ name, jsx }), appendTransition({ ... }) — mutate the
//      local Doc; the on-update handler forwards the delta bytes to Backend.
//
// The frontend's ProjectContext subscribes to yjsUpdates:listIdsForProject
// and applies each delta as it arrives. The canvas re-renders without any
// additional work on our end (see plan §Yjs materialization contract).

import * as Y from 'yjs';
// Use worker-local encoders, not the ones from backend/yjsSchema.ts: the
// latter resolves to the main app's yjs install, a different instance than
// ours. Two-instance yjs silently breaks update events.
import {
  ORIGIN_LOCAL,
  getStates,
  getTransitions,
  stampAgentCode,
  stateMapFromPlain,
  transitionMapFromPlain,
  orderedFrames,
  visibleTransitions,
} from './yjsLocalSchema.js';
import type { BackendClientWrapper, RunMutatorApi } from './backendClient.js';
import type { Id } from '../../../backend/_generated/dataModel.js';
import { log } from './log.js';

export interface MutatorState {
  id: string;
  name: string;
  jsx: string;
  width?: number | 'auto';
  // Optional canvas geometry, set by the Figma importer to pin each frame at
  // its native coordinates/size. Journey-import omits these (dagre lays out).
  height?: number;
  x?: number;
  y?: number;
  order?: number;
  // Set only by PR-review render children; flags a frame the PR changed.
  prChange?: { summary: string };
}

export interface MutatorTransition {
  id: string;
  fromStateId: string;
  toStateId: string;
  label: string;
  fromElementPid?: string;
}

export class ProjectMutator {
  private doc: Y.Doc;
  private pendingUpdate: Uint8Array | null = null;
  private projectId: Id<'projects'> | null = null;
  // The Backend function set this mutator writes through. Defaults to the
  // journey-import surface; the Trace worker (issue #225) passes the
  // structurally-identical `api.traceRuns` surface so the exact same yjs
  // materialization path serves a captured-page rebuild.
  private readonly runApi: RunMutatorApi;

  constructor(
    private readonly client: BackendClientWrapper,
    private readonly serviceToken: string,
    private readonly runId: Id<'runs'>,
    runApi?: RunMutatorApi,
  ) {
    this.runApi = runApi ?? (client.api.journeyImports as unknown as RunMutatorApi);
    this.doc = new Y.Doc();
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      // Only capture writes we initiated. Anything else (a future
      // subscribe-and-apply path for incoming remote updates) would have
      // a different origin and shouldn't be re-sent to the server.
      if (origin === ORIGIN_LOCAL) {
        this.pendingUpdate = update;
      }
    });
  }

  /**
   * Mint a project for this run and seed an empty Y.Doc snapshot on the
   * server. Returns the new projectId so the worker can patch the run row
   * to expose it to the frontend.
   */
  async init(opts: {
    name: string;
    goal: string;
    description: string;
  }): Promise<Id<'projects'>> {
    const { projectId } = await this.client.raw.mutation(
      this.runApi.mintProjectForRun,
      {
        serviceToken: this.serviceToken,
        runId: this.runId,
        name: opts.name,
        goal: opts.goal,
        description: opts.description,
      },
    );
    this.projectId = projectId;
    await this.client.raw.mutation(
      this.runApi.seedYjsForRun,
      { serviceToken: this.serviceToken, runId: this.runId },
    );
    log.info('project minted + seeded', { runId: this.runId, projectId });
    return projectId;
  }

  /**
   * Attach to an existing project for Phase 3 refinement. Hydrates the local
   * Y.Doc with all prior yjsUpdates so subsequent `appendState` /
   * `appendTransition` calls record correct left-origins in the CRDT, so new
   * states/transitions land at the end of the project's ordering instead of
   * interleaving unpredictably with existing items.
   *
   * Idempotent: safe to call multiple times, applies are no-ops once the
   * Doc is in the same state.
   */
  async attachExistingProject(projectId: Id<'projects'>): Promise<void> {
    this.projectId = projectId;
    // List update ids (metadata only) in creation order, then fetch bytes in
    // chunks. Each `yjsUpdates` row's bytes is <= ~1 MB, so ~8 ids/call keeps
    // every Backend query well under the 16 MB per-execution read limit. A
    // single all-at-once fetch would throw "Too many bytes read" on a
    // heavily-edited project.
    const metas = await this.client.raw.query(
      this.runApi.listYjsIdsForRun,
      { serviceToken: this.serviceToken, runId: this.runId },
    );
    const CHUNK = 8;
    const byId = new Map<string, ArrayBuffer>();
    for (let i = 0; i < metas.length; i += CHUNK) {
      const slice = metas.slice(i, i + CHUNK).map((m) => m._id);
      const part = await this.client.raw.query(
        this.runApi.getYjsBytesForRun,
        { serviceToken: this.serviceToken, runId: this.runId, ids: slice },
      );
      for (const row of part) byId.set(row._id, row.bytes as ArrayBuffer);
    }
    // Apply each update in creation order (metas are already sorted server-side).
    // The bytes column comes back as an ArrayBuffer from Backend; Y.applyUpdate
    // wants Uint8Array.
    let applied = 0;
    for (const meta of metas) {
      const bytes = byId.get(meta._id);
      if (!bytes) continue;
      Y.applyUpdate(this.doc, new Uint8Array(bytes));
      applied++;
    }
    log.info('mutator hydrated', {
      runId: this.runId,
      projectId,
      updates: applied,
      states: orderedFrames(this.doc).length,
      transitions: visibleTransitions(this.doc).length,
    });
  }

  /**
   * Remove every state and every transition from the hydrated Y.Doc in a
   * single transaction. Used by the PR-review re-run path: the worker has
   * just attached to a project rendered by a prior PR push, and wants to
   * re-extract this push's content from scratch on top of it. Doing all the
   * deletes in one transact() produces one yjsUpdate, which the editor
   * applies atomically. Subscribers go from "old content" to "empty" in a
   * single tick rather than seeing items disappear one by one.
   */
  async clearAllContent(): Promise<{
    removedStates: number;
    removedTransitions: number;
  }> {
    this.guardInitialized();
    this.pendingUpdate = null;
    let removedStates = 0;
    let removedTransitions = 0;
    this.doc.transact(() => {
      // includes-trash: this run owns the project and starts it again.
      const states = getStates(this.doc);
      removedStates = states.length;
      if (removedStates > 0) states.delete(0, removedStates);
      const transitions = getTransitions(this.doc);
      removedTransitions = transitions.length;
      if (removedTransitions > 0) transitions.delete(0, removedTransitions);
    }, ORIGIN_LOCAL);
    if (removedStates > 0 || removedTransitions > 0) {
      await this.flushPending('clearAllContent');
    }
    log.info('mutator cleared', {
      runId: this.runId,
      projectId: this.projectId,
      removedStates,
      removedTransitions,
    });
    return { removedStates, removedTransitions };
  }

  /**
   * Append a state to the project's states array. Captures the y.js update
   * bytes from the transaction and forwards them to Backend.
   */
  async appendState(state: MutatorState): Promise<void> {
    this.guardInitialized();
    this.pendingUpdate = null;
    this.doc.transact(() => {
      getStates(this.doc).push([
        stampAgentCode(stateMapFromPlain({
          id: state.id,
          name: state.name,
          code: state.jsx,
          width: state.width ?? 360,
          height: state.height,
          x: state.x,
          y: state.y,
          order: state.order,
          prChange: state.prChange,
        })),
      ]);
    }, ORIGIN_LOCAL);
    await this.flushPending('appendState');
  }

  async appendTransition(t: MutatorTransition): Promise<void> {
    this.guardInitialized();
    this.pendingUpdate = null;
    this.doc.transact(() => {
      const transitions = getTransitions(this.doc);
      transitions.push([transitionMapFromPlain(t)]);
    }, ORIGIN_LOCAL);
    await this.flushPending('appendTransition');
  }

  /**
   * Move a state to Trash by id. Transitions that join it are hidden, and
   * return if a person restores it. Returns their ids so that the tool can
   * report them to the agent.
   */
  async removeState(stateId: string): Promise<{
    removed: boolean;
    cascadedTransitions: string[];
  }> {
    this.guardInitialized();
    this.pendingUpdate = null;
    let removed = false;
    const cascadedTransitions: string[] = [];
    this.doc.transact(() => {
      const frame = orderedFrames(this.doc).find((m) => m.get('id') === stateId);
      if (!frame) return;
      for (const t of visibleTransitions(this.doc)) {
        if (t.get('fromStateId') === stateId || t.get('toStateId') === stateId) {
          cascadedTransitions.push(String(t.get('id') ?? ''));
        }
      }
      frame.set('deletedAt', Date.now());
      removed = true;
    }, ORIGIN_LOCAL);
    await this.flushPending('removeState');
    return { removed, cascadedTransitions };
  }

  /**
   * Remove a transition by id. Returns whether it was found + removed.
   */
  async removeTransition(transitionId: string): Promise<boolean> {
    this.guardInitialized();
    this.pendingUpdate = null;
    let removed = false;
    this.doc.transact(() => {
      const transitions = getTransitions(this.doc);
      const arr = transitions.toArray() as Array<Y.Map<unknown>>;
      const idx = arr.findIndex(
        (m) => String((m as Y.Map<unknown>).get('id') ?? '') === transitionId,
      );
      if (idx >= 0) {
        transitions.delete(idx, 1);
        removed = true;
      }
    }, ORIGIN_LOCAL);
    await this.flushPending('removeTransition');
    return removed;
  }

  /**
   * Patch a transition by id. Only fields present in `patch` are updated.
   * Returns whether the transition was found.
   */
  async updateTransition(
    transitionId: string,
    patch: { label?: string; fromStateId?: string; toStateId?: string },
  ): Promise<boolean> {
    this.guardInitialized();
    this.pendingUpdate = null;
    let found = false;
    this.doc.transact(() => {
      const transitions = getTransitions(this.doc);
      const arr = transitions.toArray() as Array<Y.Map<unknown>>;
      for (const m of arr) {
        if (String(m.get('id') ?? '') !== transitionId) continue;
        if (patch.label !== undefined) m.set('label', patch.label);
        if (patch.fromStateId !== undefined) m.set('fromStateId', patch.fromStateId);
        if (patch.toStateId !== undefined) m.set('toStateId', patch.toStateId);
        found = true;
        break;
      }
    }, ORIGIN_LOCAL);
    await this.flushPending('updateTransition');
    return found;
  }

  /**
   * Get the current project's body as JSON. The shape matches what
   * `summarizeBody` in `backend/projects.ts` parses to derive the Home
   * list's `statesCount` / `transitionsCount`, and what `seedYjsForRun`
   * reads for the cold-start fallback snapshot. Used by `flushBody()`.
   */
  bodyJson(): string {
    return JSON.stringify({
      states: orderedFrames(this.doc).map(mapToState),
      transitions: visibleTransitions(this.doc).map(mapToTransition),
    });
  }

  /**
   * Write the current Y.Doc projection back to `projects.body`. Called once
   * from the worker's terminal `finally` block (see `index.ts` processRun).
   * `appendYjsUpdate` only persists binary deltas, so without this flush the
   * Home list query reads the row's empty seed body and shows the freshly-
   * imported project as "0 states · 0 transitions" until the editor's own
   * 60s checkpoint runs. Best-effort: a failure here is logged but not
   * propagated, since the canvas reads from yjs and is unaffected.
   */
  async flushBody(): Promise<void> {
    if (!this.projectId) return;
    try {
      await this.client.raw.mutation(
        this.runApi.flushProjectBody,
        {
          serviceToken: this.serviceToken,
          runId: this.runId,
          body: this.bodyJson(),
        },
      );
    } catch (err) {
      log.error('flushProjectBody failed', {
        runId: this.runId,
        projectId: this.projectId,
        error: String(err),
      });
    }
  }

  destroy(): void {
    this.doc.destroy();
  }

  private guardInitialized(): void {
    if (!this.projectId) {
      throw new Error('ProjectMutator.init() must be called before appendState/appendTransition');
    }
  }

  private async flushPending(_caller: string): Promise<void> {
    if (!this.pendingUpdate) return;
    const u = this.pendingUpdate;
    this.pendingUpdate = null;
    const arrayBuffer = u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
    await this.client.raw.mutation(
      this.runApi.appendYjsUpdate,
      {
        serviceToken: this.serviceToken,
        runId: this.runId,
        bytes: arrayBuffer,
      },
    );
  }
}

// Helpers for body-flush JSON serialization. They mirror `yDocToProject` on
// the frontend side, but only for the two collections the worker mutates.

function mapToState(m: Y.Map<unknown>): {
  id: string;
  name: string;
  code: string;
  width?: number | 'auto';
  prChange?: { summary: string };
} {
  const code = m.get('code');
  const codeStr = code instanceof Y.Text ? code.toString() : String(code ?? '');
  return {
    id: String(m.get('id') ?? ''),
    name: String(m.get('name') ?? ''),
    code: codeStr,
    width: m.get('width') as number | 'auto' | undefined,
    // Carried into the cold-start seed body so the flag survives a fallback
    // hydrate (the canvas normally reads it straight from the yjs deltas).
    prChange: m.get('prChange') as { summary: string } | undefined,
  };
}

function mapToTransition(m: Y.Map<unknown>): {
  id: string;
  fromStateId: string;
  toStateId: string;
  label: string;
  fromElementPid?: string;
} {
  return {
    id: String(m.get('id') ?? ''),
    fromStateId: String(m.get('fromStateId') ?? ''),
    toStateId: String(m.get('toStateId') ?? ''),
    label: String(m.get('label') ?? ''),
    fromElementPid: m.get('fromElementPid') as string | undefined,
  };
}
