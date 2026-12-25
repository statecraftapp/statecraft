import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import type { ProjectContextType } from './projectContextValue';

export interface ProjectSelectorStore {
  getSnapshot: () => ProjectContextType;
  subscribe: (listener: () => void) => () => void;
}

/**
 * Maintains a stable external-store handle for a provider's latest
 * `ProjectContextType` value and notifies subscribers in `useLayoutEffect`
 * whenever that value changes.
 */
export function useProjectSelectorStore(value: ProjectContextType): ProjectSelectorStore {
  const stateRef = useRef<{
    value: ProjectContextType;
    listeners: Set<() => void>;
    store: ProjectSelectorStore;
  } | null>(null);

  if (!stateRef.current) {
    const listeners = new Set<() => void>();
    stateRef.current = {
      value,
      listeners,
      store: {
        getSnapshot: () => stateRef.current!.value,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      },
    };
  }

  // Keep the snapshot current during render for newly-mounted children that
  // read before layout effects run, then notify existing subscribers after
  // commit so only selectors whose slice changed re-render.
  stateRef.current.value = value;

  useLayoutEffect(() => {
    const current = stateRef.current!;
    current.value = value;
    for (const listener of current.listeners) {
      listener();
    }
  }, [value]);

  return stateRef.current.store;
}

/**
 * Subscribe to a derived slice of `ProjectContextType` without re-rendering
 * when unrelated fields of the context update.
 */
export function useStoreProjectSelector<T>(
  store: ProjectSelectorStore,
  selector: (ctx: ProjectContextType) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const selectorRef = useRef(selector);
  const isEqualRef = useRef(isEqual);
  selectorRef.current = selector;
  isEqualRef.current = isEqual;

  const cacheRef = useRef<{
    hasValue: boolean;
    ctx: ProjectContextType | undefined;
    selector: ((ctx: ProjectContextType) => T) | undefined;
    selected: T;
  }>({
    hasValue: false,
    ctx: undefined,
    selector: undefined,
    selected: undefined as T,
  });

  const getSelectedSnapshot = useCallback((): T => {
    const nextCtx = store.getSnapshot();
    const currentSelector = selectorRef.current;
    const cache = cacheRef.current;
    if (cache.hasValue && cache.ctx === nextCtx && cache.selector === currentSelector) {
      return cache.selected;
    }
    const nextSelected = currentSelector(nextCtx);
    if (cache.hasValue && isEqualRef.current(cache.selected, nextSelected)) {
      cache.ctx = nextCtx;
      cache.selector = currentSelector;
      return cache.selected;
    }
    cache.hasValue = true;
    cache.ctx = nextCtx;
    cache.selector = currentSelector;
    cache.selected = nextSelected;
    return nextSelected;
  }, [store]);

  return useSyncExternalStore(store.subscribe, getSelectedSnapshot, getSelectedSnapshot);
}
