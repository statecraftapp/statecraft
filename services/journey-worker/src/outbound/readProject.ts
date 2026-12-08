// Read-only reverse of `ProjectMutator.attachExistingProject` — hydrate a
// project's Y.Doc from its `yjsUpdates` and read `states` / `transitions` /
// `meta` OUT as plain JSON. The outbound agents (proposal / export) call this
// to hand the design to the model without ever mutating anything.
//
// Uses the worker-local yjsLocalSchema accessors, NEVER convex/yjsSchema.ts —
// that resolves to the main app's yjs instance and mixing two yjs instances
// silently breaks doc reads (the two-instance trap). `code` is a Y.Text.

import * as Y from 'yjs';
import { getStates, getTransitions, getMeta } from '../yjsLocalSchema.js';

export interface ProjectState {
  id: string;
  name: string;
  /** The state's JSX (React) or `<template>` (Vue) source. */
  code: string;
}

export interface ProjectTransition {
  id: string;
  fromStateId: string;
  toStateId: string;
  label: string;
  fromElementPid?: string;
}

export interface ProjectReadout {
  states: ProjectState[];
  transitions: ProjectTransition[];
  meta: Record<string, unknown>;
}

// The two chunked reads are family-specific Convex queries (proposalRuns /
// exportRuns), so the caller passes them as bound callbacks.
export interface YjsHydrationSource {
  listIds: () => Promise<Array<{ _id: string }>>;
  getBytes: (ids: string[]) => Promise<Array<{ _id: string; bytes: ArrayBuffer }>>;
}

// Thrown when a single yjs update can't be fetched at all — its own bytes
// exceed Convex's per-query read limit. Distinct from a legitimately-deleted
// row: we surface it loudly rather than hydrate a partial (CRDT-broken) doc.
export class ProjectTooLargeError extends Error {
  constructor(updateId: string, cause?: unknown) {
    super(
      `A single yjs update (${updateId}) is too large to read within Convex's per-query limit, ` +
        `so the project can't be hydrated completely. Split or trim the affected state and retry.`,
    );
    this.name = 'ProjectTooLargeError';
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

const CHUNK = 8; // stay under Convex's per-execution read limit

export async function readProjectFromYjs(source: YjsHydrationSource): Promise<ProjectReadout> {
  const doc = new Y.Doc();
  try {
    const metas = await source.listIds();
    const byId = new Map<string, ArrayBuffer>();

    // Fetch `ids` completely-or-loudly. The server caps each response at 15MB
    // and `break`s mid-request once exceeded, returning a strict subset with
    // no error — so a short response is NOT "these rows are gone", it's "the
    // cap truncated this chunk". Re-request the missing ids in halved slices,
    // down to single-id. The server guard is `results.length > 0 && …`, so a
    // single-id request always returns that row (any size) OR throws Convex's
    // read-limit error — never silently drops it. An empty single-id response
    // therefore means the row was genuinely deleted between listIds/getBytes.
    const fetchInto = async (ids: string[]): Promise<void> => {
      if (ids.length === 0) return;
      let part: Array<{ _id: string; bytes: ArrayBuffer }>;
      try {
        part = await source.getBytes(ids);
      } catch (err) {
        if (ids.length === 1) throw new ProjectTooLargeError(ids[0], err);
        // A read in this slice blew the per-query budget mid-iteration.
        // Bisect so we isolate (and classify) the offending row.
        const mid = Math.ceil(ids.length / 2);
        await fetchInto(ids.slice(0, mid));
        await fetchInto(ids.slice(mid));
        return;
      }
      const returned = new Set<string>();
      for (const row of part) {
        byId.set(row._id, row.bytes);
        returned.add(row._id);
      }
      const missing = ids.filter((id) => !returned.has(id));
      if (missing.length === 0) return;
      if (ids.length === 1) return; // genuinely deleted — hydrate the rest
      const mid = Math.ceil(missing.length / 2);
      await fetchInto(missing.slice(0, mid));
      await fetchInto(missing.slice(mid));
    };

    for (let i = 0; i < metas.length; i += CHUNK) {
      await fetchInto(metas.slice(i, i + CHUNK).map((m) => m._id));
    }
    for (const meta of metas) {
      const bytes = byId.get(meta._id);
      if (!bytes) continue;
      Y.applyUpdate(doc, new Uint8Array(bytes));
    }
    const states = getStates(doc)
      .toArray()
      .map((m) => mapState(m as Y.Map<unknown>));
    const transitions = getTransitions(doc)
      .toArray()
      .map((m) => mapTransition(m as Y.Map<unknown>));
    let meta: Record<string, unknown> = {};
    try {
      meta = getMeta(doc).toJSON() as Record<string, unknown>;
    } catch {
      meta = {};
    }
    return { states, transitions, meta };
  } finally {
    doc.destroy();
  }
}

function mapState(m: Y.Map<unknown>): ProjectState {
  const code = m.get('code');
  const codeStr = code instanceof Y.Text ? code.toString() : String(code ?? '');
  return {
    id: String(m.get('id') ?? ''),
    name: String(m.get('name') ?? ''),
    code: codeStr,
  };
}

function mapTransition(m: Y.Map<unknown>): ProjectTransition {
  return {
    id: String(m.get('id') ?? ''),
    fromStateId: String(m.get('fromStateId') ?? ''),
    toStateId: String(m.get('toStateId') ?? ''),
    label: String(m.get('label') ?? ''),
    fromElementPid: m.get('fromElementPid') as string | undefined,
  };
}

// Filter a readout to a single state (+ its incident transitions) for the
// 'state'/'single' export units.
export function filterToState(readout: ProjectReadout, stateId: string): ProjectReadout {
  const state = readout.states.find((s) => s.id === stateId);
  return {
    states: state ? [state] : [],
    transitions: readout.transitions.filter(
      (t) => t.fromStateId === stateId || t.toStateId === stateId,
    ),
    meta: readout.meta,
  };
}
