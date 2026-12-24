// Vue's compile-time feature flags.
//
// Vue's bundler build reads `__VUE_OPTIONS_API__` and two other flags that the
// bundler is meant to define. A library config, as for Rollup, tsup or tsdown,
// leaves `vue` to the app, so nothing defines them. Statecraft bundles Vue as
// a peer, so it defines them with the values Vue documents as its defaults.
// The repo's own defines, and the manifest's `defines`, take precedence.

import type { DriverInput } from './types';

const VUE_FLAGS: Record<string, string> = {
  __VUE_OPTIONS_API__: 'true',
  __VUE_PROD_DEVTOOLS__: 'false',
  __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
};

/** The flags to define for a Vue design system, minus any the manifest sets. */
export function vueFlagDefaults(input: Pick<DriverInput, 'framework' | 'defines'>): Record<string, string> {
  if (input.framework !== 'vue') return {};
  const own = new Set(input.defines.map(([k]) => k));
  return Object.fromEntries(Object.entries(VUE_FLAGS).filter(([k]) => !own.has(k)));
}

/**
 * A Rollup plugin that replaces the flags. Put it after the repo's plugins, so
 * a value the repo's own replace plugin writes is already in place.
 */
export function vueFlagsRollupPlugin(flags: Record<string, string>) {
  const names = Object.keys(flags);
  const pattern = names.length ? new RegExp(`(?<![\\w$.])(${names.join('|')})(?![\\w$])`, 'g') : null;
  return {
    name: 'statecraft:vue-flags',
    transform(code: string, id: string) {
      if (!pattern || !/\.(m|c)?[jt]sx?$/.test(id) || !code.includes('__VUE_')) return null;
      return { code: code.replace(pattern, (k) => flags[k] ?? k), map: null };
    },
  };
}
