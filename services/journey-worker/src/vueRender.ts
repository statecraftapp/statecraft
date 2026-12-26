// Vue half of the in-process SSR render harness under jsdom:
// `<template>` → `@vue/compiler-dom` → render fn → `renderToString`.
//
// Mirrors the canvas Vue runtime (`src/components/frameHost/buildVueFrameSrcdoc.ts`):
// extracts `<template>`, wraps in `frameComponent`, installs `installFrame`,
// registers component-ish scope entries globally, and returns scope from `setup()`.
// Catches `setup()`/render throws and unregistered component tags (via AST and
// `warnHandler`); does not catch `onMounted`, template refs, or layout.

import { compile, ElementTypes, NodeTypes } from '@vue/compiler-dom';
import * as Vue from 'vue';
import { renderToString } from '@vue/server-renderer';
import { classifyError, clampStack, type RenderError } from './renderErrors.js';

/**
 * Single Vue module instance shared with the DS bundle via `requireShim` for
 * `vue`, `@vue/runtime-dom`, and `@vue/runtime-core`. Required because Vue's
 * vnode markers (`Fragment`, `Text`, …) use plain `Symbol()` (not `Symbol.for()`),
 * so a second copy silently refuses to render, and `vue`'s dist build inlines
 * runtime-dom and runtime-core.
 */
export const vueRuntime = Vue;

/**
 * The Vue a snippet renders with. A bundle built with the repo's own bundler
 * ships its own Vue under `peers/`, and its components only render with that
 * copy, so the harness renders with it too. See `loadOwnVueRuntime` in
 * `renderHarness.ts`.
 */
export interface VueRuntime {
  Vue: typeof Vue;
  renderToString: typeof renderToString;
}

const HOST_VUE_RUNTIME: VueRuntime = { Vue, renderToString };

/**
 * Vue's own template built-ins. The compiler resolves these itself (no
 * `resolveComponent` call is emitted), so they must be exempt from the
 * unresolved-component check below. They arrive tagged as COMPONENT in the AST
 * but are never expected in the design system's scope.
 */
const VUE_BUILTIN_TAGS: ReadonlySet<string> = new Set([
  'Transition',
  'transition',
  'TransitionGroup',
  'transition-group',
  'KeepAlive',
  'keep-alive',
  'Teleport',
  'teleport',
  'Suspense',
  'suspense',
  'component',
  'slot',
]);

/**
 * Extract the leading `<template>…</template>` block, matching `extractTemplate`
 * in `buildVueFrameSrcdoc.ts` (keep in sync by hand; canvas runtime is a TS
 * template literal). Bare markup snippets pass through untouched.
 */
function extractTemplate(source: string): string {
  // Must be the first block and not a named slot (`<template #slot>` / `v-slot`).
  const lead = /^(?:\s|<!--[\s\S]*?-->)*/.exec(source)![0];
  const rest = source.slice(lead.length);
  const open = /^<template(\s[^>]*)?>/i.exec(rest);
  if (!open) return source;
  if (/(^|\s)(#|v-slot)/i.test(open[1] ?? '')) return source;
  const startIdx = lead.length + open[0].length;
  const closeIdx = source.toLowerCase().lastIndexOf('</template>');
  if (closeIdx <= startIdx) return source.slice(startIdx);
  return source.slice(startIdx, closeIdx);
}

/**
 * Reproduces Vue's `resolveComponent` lookup order: raw tag, camelCase, then
 * PascalCase (so kebab-case tags like `<v-btn>` match `VBtn`).
 */
function resolvesAgainst(tag: string, registered: ReadonlySet<string>): boolean {
  if (registered.has(tag)) return true;
  const camelized = tag.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
  if (registered.has(camelized)) return true;
  return registered.has(camelized.charAt(0).toUpperCase() + camelized.slice(1));
}

/** Walk a compiled template AST collecting every tag the compiler classified as a component. */
function collectComponentTags(node: unknown, out: Set<string>): void {
  if (!node || typeof node !== 'object') return;
  const n = node as {
    type?: number;
    tagType?: number;
    tag?: string;
    children?: unknown[];
    branches?: unknown[];
  };
  if (n.type === NodeTypes.ELEMENT && n.tagType === ElementTypes.COMPONENT && n.tag) {
    out.add(n.tag);
  }
  for (const child of n.children ?? []) collectComponentTags(child, out);
  // v-if/v-else chains hang their arms off `branches`, not `children`.
  for (const branch of n.branches ?? []) collectComponentTags(branch, out);
}

/**
 * Compile a Vue template and render it once through the same provider stack the
 * canvas wraps every state in. Returns a tagged result rather than throwing, so
 * the caller's shape matches the React path exactly.
 */
export async function renderVueSnippet(
  source: string,
  scope: Record<string, unknown>,
  runtime: VueRuntime = HOST_VUE_RUNTIME,
): Promise<{ ok: true } | { ok: false; error: RenderError }> {
  const { Vue: V } = runtime;
  // The scope keys that can satisfy a component tag. Registration below uses the
  // same filter, so this set is exactly "what the template can resolve".
  const registrable = new Set(
    Object.keys(scope).filter((k) => {
      // installFrame is a plugin installer rather than a component. Left in, it
      // would register as a functional component named "installFrame" and never
      // be installed, swapping the two halves of the frame contract.
      if (k === 'installFrame') return false;
      const v = scope[k];
      return v != null && (typeof v === 'function' || typeof v === 'object');
    }),
  );

  const userTemplate = extractTemplate(source ?? '').trim() || '<div></div>';

  // Frame wrapping, byte-identical to the canvas runtime: wrap the user's
  // template in the bundle's frame component so a component that reads its
  // theme/provider context from the containing app renders here exactly as it
  // will on the canvas, and throws here if the frame does not supply it.
  const frameComponent = scope.frameComponent;
  const hasFrame =
    frameComponent != null &&
    (typeof frameComponent === 'function' || typeof frameComponent === 'object');
  const template = hasFrame
    ? `<FrameComponent>${userTemplate}</FrameComponent>`
    : userTemplate;

  let code: string;
  let componentTags: Set<string>;
  try {
    const compiled = compile(template, { mode: 'function', prefixIdentifiers: true });
    code = compiled.code;
    componentTags = new Set<string>();
    collectComponentTags(compiled.ast, componentTags);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: { message, category: 'parse_error' } };
  }

  // Unresolved-component check. Vue only warns and emits the tag as an unknown
  // HTML element, so without this a state referencing a component the bundle
  // does not export goes green. The check is on the full tag: a dotted
  // `<Header.LeftItem>` resolves through `resolveComponent("Header.LeftItem")`
  // rather than through `Header`, so if the bundle only exports `Header` the
  // canvas renders nothing and this reports it. Static validation passes dotted
  // tags whose root is in scope, which is the gap this fills.
  const unresolved = [...componentTags].filter(
    (tag) =>
      !VUE_BUILTIN_TAGS.has(tag) &&
      (!hasFrame || tag !== 'FrameComponent') &&
      !resolvesAgainst(tag, registrable),
  );
  if (unresolved.length > 0) {
    return {
      ok: false,
      error: {
        message:
          `Template references ${unresolved.length === 1 ? 'a component' : 'components'} the design ` +
          `system bundle does not export: ${unresolved.join(', ')}. Vue renders these as empty ` +
          `unknown elements rather than failing, so the frame would come out blank.`,
        category: 'unknown_component',
      },
    };
  }

  try {
    const renderFn = new Function('Vue', code)(V) as () => unknown;
    const app = V.createSSRApp({
      render: renderFn,
      // Non-component values (data, refs, plain objects the template
      // interpolates) reach the template through the render proxy. The global
      // registration below satisfies component tags, because `resolveComponent`
      // consults registered components and the app context but never setup
      // state. Both paths are needed, same as the canvas runtime.
      setup: () => scope,
    });
    // Install app-level plugins before registering scope globals, byte-identical
    // to the canvas runtime (buildVueFrameSrcdoc.ts). Libraries that install as
    // a plugin rather than a wrapper component (Vuetify's `createVuetify()`,
    // PrimeVue, vue-i18n) provide their injection keys here. Without this call
    // every one of their components throws on `inject()` during render, and the
    // harness would report a failure the canvas does not have.
    const installFrame = scope.installFrame;
    if (typeof installFrame === 'function') {
      (installFrame as (app: unknown) => void)(app);
    }
    for (const name of registrable) {
      try {
        app.component(name, scope[name] as never);
      } catch {
        // Some scope entries (refs, plain data) are not valid component
        // definitions. Skip them silently; the setup-return path covers them.
      }
    }
    if (hasFrame) {
      // Register under PascalCase too: bundles export the wrapper as
      // `frameComponent`, but the template above says `<FrameComponent>`.
      try {
        app.component('FrameComponent', frameComponent as never);
      } catch {
        /* already registered */
      }
    }
    // Ignore benign render warnings (e.g. unbound props), but catch
    // "Failed to resolve component": the top-level AST check cannot see inside
    // compiled bundle SFCs, and Vue otherwise emits unregistered tags as inert
    // unknown elements and lets SSR succeed.
    const unresolvedInComponents = new Set<string>();
    app.config.warnHandler = (msg) => {
      const m = /Failed to resolve component:\s*([\w.-]+)/.exec(msg);
      if (m) unresolvedInComponents.add(m[1]);
    };
    await runtime.renderToString(app);
    if (unresolvedInComponents.size > 0) {
      const names = [...unresolvedInComponents].sort();
      return {
        ok: false,
        error: {
          message:
            `Rendered, but ${names.length === 1 ? 'a component' : 'components'} referenced inside ` +
            `the design system's own templates could not be resolved: ${names.join(', ')}. Vue ` +
            `emits these as inert unknown elements rather than failing, so the markup comes out ` +
            `hollow — present in the DOM, unstyled and non-functional. The usual cause is a ` +
            `library installed as a plugin whose components were never registered: check that ` +
            `frameInstallSource passes the library's component set to \`app.use\` (Quasar's ` +
            `manual install needs \`components\`, not just \`plugins\`), or add the names to ` +
            `the YAML \`scope\`.`,
          category: 'unknown_component',
        },
      };
    }
    return { ok: true };
  } catch (err) {
    const error = classifyError(err);
    if (error.stack) error.stack = clampStack(error.stack);
    return { ok: false, error };
  }
}
