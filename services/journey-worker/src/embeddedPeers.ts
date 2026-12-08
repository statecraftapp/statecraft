// The peers a `kind: live` bundle can ask for, compiled in rather than
// resolved from disk.
//
// The render harness normally resolves an unrecognised bare specifier through
// `createRequire` into `services/journey-worker/node_modules`. The CLI ships
// the same harness as one self-contained `.mjs` inside its binary, where there
// is no `node_modules` to reach — so every specifier a bundle might emit has to
// be in the graph already, and this module is what puts it there.
//
// The set is closed and short, which is the only reason this is possible at
// all. Since issue #280 a `kind: live` build externalises only the identity
// set: the packages where two copies in one frame is a broken frame rather than
// a version disagreement. Everything else — the emotion stack,
// styled-components, clsx, tailwind-merge, the Radix slot — is inlined at the
// version the repo itself resolved, so it never appears as a bare import.
//
// Mirrors `REACT_IDENTITY_EXTERNALS` and `VUE_IDENTITY_EXTERNALS` in
// `daemon/core/src/importer/bundler.rs`; `scripts/check-embedded-peers.ts`
// set-compares the two, because a specifier added there and missed here fails
// at check time with a message about `node_modules` that cannot be true of a
// binary that has none.
//
// Two deliberate gaps, both reported rather than guessed:
//
//   - A `peers:` entry repoints a specifier at an esm.sh URL of the design
//     system's choosing. We hold whatever version this binary was built with,
//     which is a different module, so the honest answer is that the check does
//     not cover it.
//   - A `kind: npm` design system keeps the full externals set, so it can emit
//     any of the dropped names above. Same answer.
//
// `next/*` is absent on purpose: `resolveNextShim` in `peerShims.ts` already
// answers those, ahead of this table.

import * as React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import * as jsxDevRuntime from 'react/jsx-dev-runtime';
import * as reactDom from 'react-dom';
import * as reactRouterDom from 'react-router-dom';
import * as wouter from 'wouter';
import * as wouterMemoryLocation from 'wouter/memory-location';
import * as tanstackReactRouter from '@tanstack/react-router';
import * as vue from 'vue';
import * as vueShared from '@vue/shared';

const TABLE: Record<string, unknown> = {
  react: React,
  'react/jsx-runtime': jsxRuntime,
  'react/jsx-dev-runtime': jsxDevRuntime,
  'react-dom': reactDom,
  'react-router-dom': reactRouterDom,
  wouter,
  'wouter/memory-location': wouterMemoryLocation,
  '@tanstack/react-router': tanstackReactRouter,
  // The Vue trio resolves to one instance ahead of this table (see
  // `requireShim`), for the vnode-marker reason. `vue` is listed anyway so the
  // parity check has something to compare, and `@vue/shared` because it is
  // stateless utilities the harness does not special-case.
  vue,
  '@vue/shared': vueShared,
};

/** Resolve a bare specifier, or `undefined` to let the caller decide. */
export function embeddedPeerResolve(id: string): unknown {
  return TABLE[id];
}

/** Specifier names this build carries. Read by the parity check. */
export const EMBEDDED_PEER_SPECIFIERS: readonly string[] = Object.keys(TABLE);
