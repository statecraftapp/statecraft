/**
 * Server-side mirror of `src/canvas/routerIsolation.tsx`.
 *
 * Lives in the worker rather than importing the canvas's TSX file because
 * the worker's runtime is tsx-on-node (no Vite externalisation), so the
 * routing packages need to be regular node_modules deps the worker can
 * `require` synchronously. Logical equivalence with the canvas wrapper
 * is what matters — same set of providers wrapping each rendered state,
 * so a `useContext` lookup that succeeds here also succeeds in the
 * browser (and a failure here surfaces inside the agent loop instead of
 * shipping to the user).
 *
 * Mirrors the canvas wrapper's scope: react-router-dom + wouter only.
 * Tanstack-router-using DSes get nothing useful from a wrapper for the
 * reasons spelled out in the canvas file's docstring; same logic applies
 * to the worker.
 */
import * as React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { Router as WouterRouter } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';

const wouterMemoryHook = memoryLocation({ path: '/' }).hook;

interface Props {
  children: React.ReactNode;
}

// `wouter`'s `<Router>` types its `children` as a required prop rather
// than as React's variadic third createElement arg, so we pass children
// through the props object. Cast to any/unknown to bridge the type — the
// runtime shape is identical, and the cast is local to this one call.
const createRouterEl = (
  type: React.ElementType,
  props: Record<string, unknown>,
  children: React.ReactNode,
): React.ReactElement =>
  React.createElement(
    type as React.JSXElementConstructor<unknown>,
    { ...props, children } as unknown as React.Attributes,
  );

export function CanvasRouterIsolation({ children }: Props): React.ReactElement {
  return React.createElement(
    MemoryRouter,
    null,
    createRouterEl(WouterRouter, { hook: wouterMemoryHook }, children),
  );
}
