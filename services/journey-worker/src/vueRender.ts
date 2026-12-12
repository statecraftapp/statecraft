// The Vue half of the post-flight render harness (issue #245).
//
// Same shape as the React path in `renderHarness.ts`, with two substitutions:
//
//   React:  JSX → @babel/standalone → React.createElement → renderToStaticMarkup
//   Vue:    <template> → @vue/compiler-dom → render fn → renderToString
//
// Both are in-process SSR under jsdom. Neither needs a browser and neither
// needs an iframe. The comments this module replaced claimed a Vue harness
// would need an "in-iframe Vue 3 runtime", a leftover assumption from the
// canvas, where Vue does need one because it has no cross-realm portal
// equivalent.
//
// Mount semantics deliberately mirror the canvas's Vue runtime
// (`src/components/frameHost/buildVueFrameSrcdoc.ts`): extract the <template>
// block, string-wrap it in the bundle's frame component, compile, register every
// component-ish scope entry globally, and additionally return the scope from
// `setup()` so non-component values (data, refs) resolve too. Anything the
// harness renders differently from the canvas misleads the agent.
//
// What this catches that static validation can't:
//   - Anything that throws in `setup()` or during render: an `inject()` with no
//     matching `provide` in the frame, an import that resolved to `undefined`, a
//     prop read in a shape the component didn't expect.
//   - Components named in the YAML `scope:` but absent from the built bundle.
//     Vue does not throw for these the way React's "element type is invalid"
//     does; it warns and emits the tag as an unknown HTML element, so this
//     module checks the compiled AST explicitly rather than waiting for a throw.
//
// What it does not catch (same blind spot as the React path):
//   - `onMounted`, template refs and self-measurement, meaning anything that
//     only runs once the component is on a real, laid-out page. Verified: a
//     component throwing in `onMounted` renders clean here.

import { compile, ElementTypes, NodeTypes } from '@vue/compiler-dom';
import * as Vue from 'vue';
import { renderToString } from '@vue/server-renderer';
import { classifyError, clampStack, type RenderError } from './renderErrors.js';

/**
 * The single Vue module instance the harness renders with. `renderHarness.ts`'s
 * `requireShim` hands this same object to the DS bundle for `vue`,
 * `@vue/runtime-dom` and `@vue/runtime-core`.
 *
 * That sharing is required, for a stronger reason than on the React path.
 * Vue's internal vnode markers (`Fragment`, `Text`, …) are plain `Symbol()`
 * rather than `Symbol.for()`, so two copies of the runtime produce vnodes the
 * other copy silently refuses to render. `vue`'s dist build inlines runtime-dom
 * and runtime-core, so a bare `require('@vue/runtime-core')` would be a second
 * copy.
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
 * Extract the first `<template>…</template>` block, matching the canvas runtime's
 * `extractTemplate` (`buildVueFrameSrcdoc.ts`), including its SFC-block-must-be-
 * first rule. Re-authored rather than imported, because that runtime ships as a
 * TS template literal (see `VUE_SUPPORT.md`) and there is nothing importable
 * there. Keep the two in sync by hand.
 *
 * Sources arrive both ways. Journey/trace/component-edit state code is a full
 * `<template>` block; a DS component's palette snippet is bare markup
 * (`<Button>Click me</Button>`), which passes through untouched.
 */
function extractTemplate(source: string): string {
  // The block must be the first thing in the source and must not be a named
  // slot. See the long note on the canvas copy: matching "the first <template>
  // anywhere" cut every state that used `<template #slot>` off at its first
  // slot, discarding the whole layout above it.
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
 * Vue's own component-name resolution, reproduced.
 *
 * `resolveComponent('v-btn')` does not require a registration literally named
 * `v-btn`. Vue tries the raw name, then `camelize` it, then `capitalize` that,
 * so a bundle exporting `VBtn` satisfies `<v-btn>`. Kebab-case tags are
 * idiomatic Vue and are what Vuetify's, PrimeVue's and Element Plus's own docs
 * use throughout, so a check that compares the raw tag against the registry
 * fails every one of them. That false failure blocks a legitimate run and sends
 * the agent refining code that was never broken.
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
    // Most warnings are noise. "Property X was accessed during render but is
    // not defined" is normal for a palette snippet with an unbound prop, and
    // the canvas tolerates it. Exactly one warning is not noise.
    //
    // "Failed to resolve component" is how Vue reports a tag it could not find
    // a registration for, and it is the only signal for a component whose own
    // template references something unregistered. The AST check above sees the
    // source we were handed; it cannot see inside a compiled SFC in the bundle.
    // Vue then emits the tag as an inert unknown element and renders on, so SSR
    // "succeeds", the render check goes green, and the canvas shows a hollow
    // shell.
    //
    // That is not hypothetical. A Quasar design system published with
    // `app.use(Quasar, { plugins, config })`, with no `components` key, which
    // Quasar's manual install requires, and every `<q-btn>`, `<q-item>` and
    // `<q-list>` inside its own layout components reached the canvas as a bare
    // unknown tag. Eleven of eleven components passed this check on the way in.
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
