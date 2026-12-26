// Vue SSR render harness under jsdom: <template> -> @vue/compiler-dom -> renderToString.
// Mirrors src/components/frameHost/buildVueFrameSrcdoc.ts. Catches setup()/render
// throws and unregistered component tags, but not onMounted, template refs, or layout.

import { compile, ElementTypes, NodeTypes } from '@vue/compiler-dom';
import * as Vue from 'vue';
import { renderToString } from '@vue/server-renderer';
import { classifyError, clampStack, type RenderError } from './renderErrors.js';

/**
 * Shared Vue instance exposed to the DS bundle via `requireShim` for `vue`,
 * `@vue/runtime-dom`, and `@vue/runtime-core`. Vue's vnode markers use plain
 * `Symbol()`, so a second copy silently fails to render.
 */
export const vueRuntime = Vue;

/**
 * Vue runtime used to render snippets. Repo-bundled DSs ship their own Vue
 * under `peers/` and must render with that copy (see `loadOwnVueRuntime`).
 */
export interface VueRuntime {
  Vue: typeof Vue;
  renderToString: typeof renderToString;
}

const HOST_VUE_RUNTIME: VueRuntime = { Vue, renderToString };

/** Vue template built-ins exempt from the unresolved-component check. */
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
 * Extract the leading `<template>...</template>` block; keep in sync with
 * `extractTemplate` in `buildVueFrameSrcdoc.ts`. Bare markup passes through.
 */
function extractTemplate(source: string): string {
  // Ignore named slots (`<template #slot>` / `v-slot`).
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

/** Matches Vue's `resolveComponent` lookup order: raw tag, camelCase, PascalCase. */
function resolvesAgainst(tag: string, registered: ReadonlySet<string>): boolean {
  if (registered.has(tag)) return true;
  const camelized = tag.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
  if (registered.has(camelized)) return true;
  return registered.has(camelized.charAt(0).toUpperCase() + camelized.slice(1));
}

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
  // v-if/v-else chains store arms under `branches` instead of `children`.
  for (const branch of n.branches ?? []) collectComponentTags(branch, out);
}

/** Compile a Vue template and render it via SSR with the bundle's frame and plugins. */
export async function renderVueSnippet(
  source: string,
  scope: Record<string, unknown>,
  runtime: VueRuntime = HOST_VUE_RUNTIME,
): Promise<{ ok: true } | { ok: false; error: RenderError }> {
  const { Vue: V } = runtime;
  const registrable = new Set(
    Object.keys(scope).filter((k) => {
      // installFrame is a plugin installer, not a component.
      if (k === 'installFrame') return false;
      const v = scope[k];
      return v != null && (typeof v === 'function' || typeof v === 'object');
    }),
  );

  const userTemplate = extractTemplate(source ?? '').trim() || '<div></div>';

  // Wrap in the bundle's frameComponent to match the canvas runtime.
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

  // Vue only warns on unregistered components and emits them as unknown HTML
  // elements. Check full tag names (including dotted tags like Header.LeftItem)
  // against registrable scope entries.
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
      // Non-component values reach the template via setup(); component tags use
      // global registration below because resolveComponent ignores setup state.
      setup: () => scope,
    });
    // Install app-level plugins before registering scope globals, matching
    // buildVueFrameSrcdoc.ts (needed for Vuetify, PrimeVue, vue-i18n, etc.).
    const installFrame = scope.installFrame;
    if (typeof installFrame === 'function') {
      (installFrame as (app: unknown) => void)(app);
    }
    for (const name of registrable) {
      try {
        app.component(name, scope[name] as never);
      } catch {
        // Non-component scope entries (refs, plain data) are exposed via setup() above.
      }
    }
    if (hasFrame) {
      // Template wraps in <FrameComponent>, while bundles export frameComponent.
      try {
        app.component('FrameComponent', frameComponent as never);
      } catch {
        /* already registered */
      }
    }
    // Catch unregistered components inside compiled bundle SFCs, which the
    // top-level template AST check cannot see.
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
