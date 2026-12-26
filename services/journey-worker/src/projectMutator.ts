// Server-side Y.Doc mutator using yjs and worker-local schema encoders.
//
// Lifecycle:
//   1. constructor: empty local Y.Doc subscribed to local update events
//   2. init(): mints a project on the server and seeds an empty yjsUpdates snapshot
//   3. appendState() / appendTransition(): mutate the local Doc; update events forward deltas to Backend
//
// ProjectContext on the frontend subscribes to yjsUpdates:listIdsForProject and applies each delta.

import * as Y from 'yjs';
// Must use worker-local encoders; backend/yjsSchema.ts resolves to the main app's
// yjs instance, and mixing two yjs instances breaks update events.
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
  // Optional canvas geometry set by the Figma importer (journey-import leaves layout to dagre).
  height?: number;
  x?: number;
  y?: number;
  order?: number;
  // Set only by PR-review render children to flag a changed frame.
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
  // Backend function surface for writes. Defaults to journeyImports; trace runs pass api.traceRuns.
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
      // Only forward local writes so remote updates applied later aren't re-sent.
      if (origin === ORIGIN_LOCAL) {
        this.pendingUpdate = update;
      }
    });
  }

  /** Mint a project for this run and seed an empty Y.Doc snapshot on the server. */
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
   * Hydrate the local Y.Doc with all prior yjsUpdates for an existing project so
   * subsequent appends get valid CRDT left-origins and land at the end. Idempotent.
   */
  async attachExistingProject(projectId: Id<'projects'>): Promise<void> {
    this.projectId = projectId;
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
    // metas are sorted server-side in creation order; Y.applyUpdate expects Uint8Array.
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
   * Delete all states and transitions in a single Y.Doc transaction so subscribers
   * see the clear atomically (used when re-running a PR-review render).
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
      // includes-trash: this run owns the project and resets it.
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
   * Soft-delete a state by setting deletedAt. Incident transitions stay hidden
   * while deleted; returns their ids for reporting.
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
   * Serialize the current Y.Doc to the JSON shape expected by summarizeBody
   * (backend/projects.ts) and seedYjsForRun.
   */
  bodyJson(): string {
    return JSON.stringify({
      states: orderedFrames(this.doc).map(mapToState),
      transitions: visibleTransitions(this.doc).map(mapToTransition),
    });
  }

  /**
   * Persist the current Y.Doc projection to projects.body. appendYjsUpdate only
   * writes binary deltas, so this updates the Home list counts before the editor's
   * 60s checkpoint runs. Best-effort: errors are logged and ignored.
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

// JSON serialization helpers for flushBody(), mirroring yDocToProject for states and transitions.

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
    // Preserved in the seed body so prChange survives a cold-start fallback hydrate.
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
