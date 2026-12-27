import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import { EditorSelection } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type {
  DesignSystemAdapter,
  DesignSystemTokens,
  PropSchema,
  PropTokenKind,
} from '../types/designSystem';
import { adapterScopeNames } from '../adapters/resolver';

export interface CompletionComponentInfo {
  tagName: string;
  description?: string;
  props: PropSchema[];
}

export interface DesignSystemCompletionData {
  components: CompletionComponentInfo[];
  byTag: Map<string, CompletionComponentInfo>;
  fallbackProps: PropSchema[];
  tokens?: DesignSystemTokens;
}

const TOKEN_KIND_TO_KEY: Record<PropTokenKind, keyof DesignSystemTokens> = {
  color: 'colors',
  spacing: 'spacing',
  radii: 'radii',
  fontFamily: 'fontFamilies',
  fontSize: 'fontSizes',
  fontWeight: 'fontWeights',
  lineHeight: 'lineHeights',
  letterSpacing: 'letterSpacing',
  shadow: 'shadows',
  borderWidth: 'borderWidths',
  breakpoint: 'breakpoints',
  zIndex: 'zIndex',
  opacity: 'opacity',
  duration: 'durations',
  easing: 'easings',
};

/**
 * Builds a fast lookup structure for CodeMirror autocomplete from a ready
 * `DesignSystemAdapter`, unioning declared `components` (including compound
 * dot-notation tags like `Dialog.Trigger`) with `adapterScopeNames`.
 */
export function buildCompletionData(
  adapter: DesignSystemAdapter,
): DesignSystemCompletionData {
  const byTag = new Map<string, CompletionComponentInfo>();
  for (const comp of adapter.components ?? []) {
    if (!comp.tagName) continue;
    byTag.set(comp.tagName, {
      tagName: comp.tagName,
      description: comp.description,
      props: comp.props ?? [],
    });
  }
  for (const name of adapterScopeNames(adapter)) {
    if (!byTag.has(name)) {
      byTag.set(name, { tagName: name, props: [] });
    }
  }
  const components = Array.from(byTag.values()).sort((a, b) =>
    a.tagName.localeCompare(b.tagName),
  );
  return {
    components,
    byTag,
    fallbackProps: adapter.fallbackProps ?? [],
    tokens: adapter.tokens,
  };
}

/** Finds the enclosing unclosed opening tag before `pos`, if any. */
function findOpenTagBefore(
  docBefore: string,
): { tagName: string; attrsText: string } | null {
  const lastLt = docBefore.lastIndexOf('<');
  if (lastLt === -1) return null;
  const fragment = docBefore.slice(lastLt + 1);
  // Closing tag `</Foo` or comment `<!--` is not an open tag.
  if (fragment.startsWith('/') || fragment.startsWith('!')) return null;
  // If an unquoted `>` appears before the cursor, we're outside the tag.
  let inQuote: '"' | "'" | null = null;
  let braceDepth = 0;
  for (let i = 0; i < fragment.length; i++) {
    const ch = fragment[i];
    if (inQuote) {
      if (ch === inQuote && fragment[i - 1] !== '\\') inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === '{') {
      braceDepth++;
    } else if (ch === '}' && braceDepth > 0) {
      braceDepth--;
    } else if (ch === '>' && braceDepth === 0) {
      return null;
    }
  }
  const tagMatch = /^([A-Za-z][A-Za-z0-9_.-]*)\s+([\s\S]*)$/.exec(fragment);
  if (!tagMatch) return null;
  return { tagName: tagMatch[1], attrsText: tagMatch[2] };
}

function collectUsedProps(attrsText: string): Set<string> {
  const used = new Set<string>();
  const re = /(?:^|\s)([A-Za-z_][A-Za-z0-9_:-]*)(?:\s*=|\s|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrsText)) !== null) {
    used.add(m[1]);
  }
  return used;
}

function valueCompletionsForProp(
  prop: PropSchema,
  tokens: DesignSystemTokens | undefined,
  inExpression: boolean,
): Completion[] {
  const items: Completion[] = [];
  const seen = new Set<string>();

  if (prop.options) {
    for (const opt of prop.options) {
      const val = String(opt.value);
      if (seen.has(val)) continue;
      seen.add(val);
      const insert =
        inExpression && typeof opt.value === 'string' ? JSON.stringify(opt.value) : val;
      items.push({
        label: val,
        apply: insert,
        detail: opt.label !== val ? opt.label : undefined,
        type: 'enum',
      });
    }
  }

  if (prop.iconOptions) {
    for (const opt of prop.iconOptions) {
      if (seen.has(opt.value)) continue;
      seen.add(opt.value);
      items.push({
        label: opt.value,
        detail: opt.title,
        type: 'enum',
      });
    }
  }

  if (tokens) {
    if (prop.type === 'color' && tokens.colors) {
      for (const tok of tokens.colors) {
        const val = tok.value;
        if (seen.has(val)) continue;
        seen.add(val);
        items.push({
          label: val,
          detail: tok.name,
          type: 'constant',
        });
      }
    } else if (prop.type === 'token' && prop.tokenKind) {
      const key = TOKEN_KIND_TO_KEY[prop.tokenKind];
      const list = tokens[key];
      if (list) {
        for (const tok of list) {
          const val = tok.name;
          if (seen.has(val)) continue;
          seen.add(val);
          items.push({
            label: val,
            detail: tok.value !== val ? tok.value : undefined,
            type: 'constant',
          });
        }
      }
    }
  }

  return items;
}

function applyPropCompletion(prop: PropSchema, framework: 'react' | 'vue') {
  return (view: EditorView, _completion: Completion, from: number, to: number) => {
    if (prop.type === 'boolean') {
      view.dispatch({
        changes: { from, to, insert: prop.name },
        selection: EditorSelection.cursor(from + prop.name.length),
      });
      return;
    }
    if (prop.type === 'number' || prop.type === 'expression') {
      if (framework === 'vue') {
        const insert = `:${prop.name}=""`;
        view.dispatch({
          changes: { from, to, insert },
          selection: EditorSelection.cursor(from + prop.name.length + 3),
        });
        return;
      }
      const insert = `${prop.name}={}`;
      view.dispatch({
        changes: { from, to, insert },
        selection: EditorSelection.cursor(from + prop.name.length + 2),
      });
      return;
    }
    const insert = `${prop.name}=""`;
    view.dispatch({
      changes: { from, to, insert },
      selection: EditorSelection.cursor(from + prop.name.length + 2),
    });
  };
}

/**
 * Creates a CodeMirror `CompletionSource` backed by the active design system.
 * Triggers quietly only on `<Component`, prop names inside an open tag, and
 * declared enum/token values inside `prop="..."` or `prop={...}`.
 */
export function createDesignSystemCompletionSource(
  getData: () => DesignSystemCompletionData | null,
  getFramework?: () => 'react' | 'vue',
) {
  return (context: CompletionContext): CompletionResult | null => {
    const data = getData();
    if (!data) return null;
    const framework = getFramework ? getFramework() : 'react';

    const pos = context.pos;
    // Slice at most 2000 chars before cursor to keep regexes fast on large files.
    const windowStart = Math.max(0, pos - 2000);
    const before = context.state.sliceDoc(windowStart, pos);

    // 1. Tag name completion right after `<` (e.g. `<`, `<Bu`, `<Dialog.Tr`).
    const tagMatch = /<([A-Za-z0-9_.]*)$/.exec(before);
    if (tagMatch) {
      const prefix = tagMatch[1];
      if (!prefix && !context.explicit && before.endsWith('<')) {
        // Trigger cleanly right on `<`!
      }
      const from = pos - prefix.length;
      const options: Completion[] = data.components.map((c) => ({
        label: c.tagName,
        detail: c.description,
        type: 'class',
      }));
      if (options.length === 0) return null;
      return { from, options, validFor: /^[A-Za-z0-9_.]*$/ };
    }

    // 2. Inside an open tag `<TagName ...`
    const openTag = findOpenTagBefore(before);
    if (!openTag) return null;

    const comp = data.byTag.get(openTag.tagName);
    const availableProps: PropSchema[] = [];
    const seenPropNames = new Set<string>();
    for (const p of comp?.props ?? []) {
      if (!seenPropNames.has(p.name)) {
        seenPropNames.add(p.name);
        availableProps.push(p);
      }
    }
    for (const p of data.fallbackProps) {
      if (!seenPropNames.has(p.name)) {
        seenPropNames.add(p.name);
        availableProps.push(p);
      }
    }
    if (availableProps.length === 0) return null;

    // 2a. Attribute value inside quotes: `variant="pri|`
    const strValMatch = /([A-Za-z_][A-Za-z0-9_:-]*)=["']([^"']*)$/.exec(openTag.attrsText);
    if (strValMatch) {
      const [, propName, valPrefix] = strValMatch;
      const prop = availableProps.find((p) => p.name === propName);
      if (!prop) return null;
      const options = valueCompletionsForProp(prop, data.tokens, false);
      if (options.length === 0) return null;
      return { from: pos - valPrefix.length, options, validFor: /^[^"']*$/ };
    }

    // 2b. Attribute value inside JSX braces: `gap={4|`
    const exprValMatch = /([A-Za-z_][A-Za-z0-9_:-]*)=\{\s*([^}]*)$/.exec(openTag.attrsText);
    if (exprValMatch) {
      const [, propName, valPrefix] = exprValMatch;
      const prop = availableProps.find((p) => p.name === propName);
      if (!prop) return null;
      const options = valueCompletionsForProp(prop, data.tokens, true);
      if (options.length === 0) return null;
      return { from: pos - valPrefix.length, options, validFor: /^[^}]*$/ };
    }

    // 2c. Prop name after whitespace inside an open tag: `<Button var|` or `<Button |`
    const propNameMatch = /(?:^|\s)([A-Za-z_][A-Za-z0-9_-]*)$/.exec(openTag.attrsText);
    const trailingSpace = openTag.attrsText === '' || /\s$/.test(openTag.attrsText);
    if (!propNameMatch && !(trailingSpace && context.explicit)) return null;

    const prefix = propNameMatch ? propNameMatch[1] : '';
    const used = collectUsedProps(openTag.attrsText.slice(0, openTag.attrsText.length - prefix.length));
    const options: Completion[] = availableProps
      .filter((p) => !used.has(p.name))
      .map((p) => ({
        label: p.name,
        detail: p.type,
        type: 'property',
        apply: applyPropCompletion(p, framework),
      }));
    if (options.length === 0) return null;
    return {
      from: pos - prefix.length,
      options,
      validFor: /^[A-Za-z0-9_-]*$/,
    };
  };
}
