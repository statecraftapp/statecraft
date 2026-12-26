// Compiled-in peer modules for the standalone CLI `.mjs` render harness, which
// has no `node_modules` on disk. Covers the closed identity-external set that
// `kind: live` builds leave as bare imports; mirrors `REACT_IDENTITY_EXTERNALS`
// and `VUE_IDENTITY_EXTERNALS` in `daemon/core/src/importer/bundler.rs`
// (verified by `scripts/check-embedded-peers.ts`).
//
// Deliberate gaps (reported rather than guessed): `peers:` esm.sh overrides and
// `kind: npm` extra externals. `next/*` is omitted because `resolveNextShim` in
// `peerShims.ts` handles those ahead of this table.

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
