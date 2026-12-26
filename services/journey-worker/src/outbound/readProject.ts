// Hydrate a project's Y.Doc from yjsUpdates and return states, transitions, and meta as JSON.
// Must use worker-local yjsLocalSchema accessors instead of backend/yjsSchema.ts, which resolves
// to the main app's yjs instance and breaks doc reads. `code` is stored as a Y.Text.

import * as Y from 'yjs';
import {
  getMeta,
  orderedFrames,
  visibleTransitions,
} from '../yjsLocalSchema.js';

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

// Family-specific Backend queries (proposalRuns / exportRuns) passed as bound callbacks.
export interface YjsHydrationSource {
  listIds: () => Promise<Array<{ _id: string }>>;
  getBytes: (ids: string[]) => Promise<Array<{ _id: string; bytes: ArrayBuffer }>>;
}

// Thrown when a single yjs update exceeds Backend's per-query read limit.
// Surfaced instead of hydrating a partial CRDT doc.
export class ProjectTooLargeError extends Error {
  constructor(updateId: string, cause?: unknown) {
    super(
      `A single yjs update (${updateId}) is too large to read within Backend's per-query limit, ` +
        `so the project can't be hydrated completely. Split or trim the affected state and retry.`,
    );
    this.name = 'ProjectTooLargeError';
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

const CHUNK = 8; // stay under Backend's per-execution read limit

export async function readProjectFromYjs(source: YjsHydrationSource): Promise<ProjectReadout> {
  const doc = new Y.Doc();
  try {
    const metas = await source.listIds();
    const byId = new Map<string, ArrayBuffer>();

    // The server caps each response at 15MB and stops mid-request, returning a
    // subset without error. Re-request missing ids in halved slices down to
    // single-id: a single-id query either returns the row, throws Backend's
    // read-limit error, or returns empty if the row was deleted between calls.
    const fetchInto = async (ids: string[]): Promise<void> => {
      if (ids.length === 0) return;
      let part: Array<{ _id: string; bytes: ArrayBuffer }>;
      try {
        part = await source.getBytes(ids);
      } catch (err) {
        if (ids.length === 1) throw new ProjectTooLargeError(ids[0], err);
        // Slice exceeded the per-query read budget; bisect to isolate the oversized row.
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
      if (ids.length === 1) return; // row deleted between listIds and getBytes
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
    const states = orderedFrames(doc).map(mapState);
    const transitions = visibleTransitions(doc).map(mapTransition);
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

// Filter a readout to a single state and its incident transitions.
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
