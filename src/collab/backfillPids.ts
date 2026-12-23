// One-time `data-pid` backfill for every state in a project's Y.Doc.
//
// Both the editor and the canvas run it when a project opens. The framework
// is read from the doc itself at the time it runs. Reading it from React
// state let the first run see no project yet, take the React path for a Vue
// project, and stamp `data-pid` on the root `<template>`.

import * as Y from 'yjs';

import { dedupTransitionAttributes, ensurePersistentIds } from '../utils/astUtils';
import { ensurePersistentIds as vueEnsurePersistentIds } from '../utils/vueAstUtils';
import { applyTextDiff } from './diffApply';
import { getMeta, getStates } from './yjsSchema';

/** The framework the doc's metadata names. A doc with none is React. */
export function docFramework(ydoc: Y.Doc): 'react' | 'vue' {
  return getMeta(ydoc).get('framework') === 'vue' ? 'vue' : 'react';
}

/**
 * Give every element in every state a `data-pid`, unique across the project.
 * A pid seen in more than one state is minted again after its first use.
 * React code also has duplicate `data-transition` attributes removed. Returns
 * false when the doc has no states yet, so the caller can try again later.
 */
export function backfillStatePids(ydoc: Y.Doc, origin: unknown): boolean {
  // includes-trash: IDs must not clash after a restore.
  const states = getStates(ydoc);
  if (states.length === 0) return false;
  const isVue = docFramework(ydoc) === 'vue';
  ydoc.transact(() => {
    const seen = new Set<string>();
    const seenTransitions = new Set<string>();
    for (let i = 0; i < states.length; i++) {
      const text = states.get(i).get('code') as Y.Text | undefined;
      if (!text) continue;
      const current = text.toString();
      if (!current) continue;
      const next = isVue
        ? vueEnsurePersistentIds(current, seen)
        : dedupTransitionAttributes(ensurePersistentIds(current, seen), seenTransitions);
      if (next !== current) applyTextDiff(text, next);
    }
  }, origin);
  return true;
}
