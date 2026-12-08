// Y.Doc materializer for Figma-import runs. A focused sibling of
// `ProjectMutator` (journey-import) — figma builds fresh into a project that
// `figmaImports.markFramesPicked` already minted, so this only needs
// seed + append + body-flush (no hydrate/clear/refinement machinery).
//
// The Y.Doc update-capture pattern (subscribe to `on('update')`, keep only
// ORIGIN_LOCAL deltas, slice to an ArrayBuffer, forward via appendYjsUpdate)
// mirrors ProjectMutator exactly and MUST stay byte-compatible with the canvas
// reader — it reuses the same inlined `yjsLocalSchema` encoders (now carrying
// x/y/order for pinned frames).

import * as Y from 'yjs';
import {
  ORIGIN_LOCAL,
  getStates,
  stateMapFromPlain,
  type StateInput,
} from '../yjsLocalSchema.js';
import type { ConvexClientWrapper } from '../convexClient.js';
import type { Id } from '../../../../convex/_generated/dataModel.js';
import { log } from '../log.js';

export interface FigmaMutatorState {
  id: string;
  name: string;
  jsx: string;
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  order?: number;
}

export class FigmaProjectMutator {
  private doc: Y.Doc;
  private pendingUpdate: Uint8Array | null = null;

  constructor(
    private readonly client: ConvexClientWrapper,
    private readonly serviceToken: string,
    private readonly runId: Id<'runs'>,
    private readonly projectId: Id<'projects'>,
  ) {
    this.doc = new Y.Doc();
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === ORIGIN_LOCAL) this.pendingUpdate = update;
    });
  }

  // The project is already minted (by markFramesPicked); this just ensures the
  // collaborative log has its seed snapshot (idempotent no-op if it does).
  async seed(): Promise<void> {
    await this.client.raw.mutation(this.client.api.figmaImports.seedYjsForRun, {
      serviceToken: this.serviceToken,
      runId: this.runId,
    });
    log.info('figma project seeded', { runId: this.runId, projectId: this.projectId });
  }

  async appendState(state: FigmaMutatorState): Promise<void> {
    this.pendingUpdate = null;
    const input: StateInput = {
      id: state.id,
      name: state.name,
      code: state.jsx,
      width: state.width ?? 360,
      height: state.height,
      x: state.x,
      y: state.y,
      order: state.order,
    };
    this.doc.transact(() => {
      getStates(this.doc).push([stateMapFromPlain(input)]);
    }, ORIGIN_LOCAL);
    await this.flushPending();
  }

  // Refresh the Home-list counts from the current projection. Best-effort.
  async flushBody(): Promise<void> {
    const body = JSON.stringify({
      states: getStates(this.doc)
        .toArray()
        .map((m) => {
          const map = m as Y.Map<unknown>;
          const code = map.get('code');
          return {
            id: String(map.get('id') ?? ''),
            name: String(map.get('name') ?? ''),
            code: code instanceof Y.Text ? code.toString() : String(code ?? ''),
            width: map.get('width') as number | 'auto' | undefined,
          };
        }),
      transitions: [],
    });
    try {
      await this.client.raw.mutation(this.client.api.figmaImports.flushProjectBody, {
        serviceToken: this.serviceToken,
        runId: this.runId,
        body,
      });
    } catch (err) {
      log.error('figma flushProjectBody failed', { runId: this.runId, error: String(err) });
    }
  }

  destroy(): void {
    this.doc.destroy();
  }

  private async flushPending(): Promise<void> {
    if (!this.pendingUpdate) return;
    const u = this.pendingUpdate;
    this.pendingUpdate = null;
    const arrayBuffer = u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
    await this.client.raw.mutation(this.client.api.figmaImports.appendYjsUpdate, {
      serviceToken: this.serviceToken,
      runId: this.runId,
      bytes: arrayBuffer,
    });
  }
}
