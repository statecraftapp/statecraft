// Pure React & Vue state validator shared by `scripts/validate-state.ts` and
// `services/journey-worker/src/tools.ts:commit_state` (no I/O or process exit).
//
// - `validateReact`: Babel-parses JSX, checks banned globals and unresolved
//   identifiers (both JSX tags and expressions).
// - `validateVue`: parses via `@vue/compiler-dom`, checks SFC blocks, banned
//   globals, and unresolved identifiers.
// - `bundleExports` is NOT an allow-list: runtime only binds YAML `scope:`
//   names, so bundle-only exports only sharpen error hints.

import { parse as babelParse, parseExpression as babelParseExpression } from '@babel/parser';
import { parse as vueCompilerParse } from '@vue/compiler-dom';

export type Framework = 'react' | 'vue';

export interface ValidateInput {
  code: string;
  scope: string[];
  scopeNamespaces: string[];
  framework: Framework;
  // Optional alias entries like "default as Button"; the alias name is allowed in JSX.
  scopeAliases?: string[];
  // Optional named exports from the published bundle, used only to improve error hints.
  bundleExports?: string[];
  // Optional DS color tokens; inline color literals matching a token emit a warning.
  tokens?: {
    colors?: Record<string, unknown>;
  };
  // Optional class names extracted from the DS's CSS; omit to disable static class checking.
  cssClassNames?: string[];
}

export type ErrorClass =
  | 'parse'
  | 'unresolvedIdentifier'
  | 'bannedIdentifier'
  | 'scopeUnknown'
  | 'colorLiteralMatchesToken'
  | 'unknownClassName';

export interface ValidateError {
  class: ErrorClass;
  line: number;
  column: number;
  message: string;
  identifier?: string;
  hintTitle?: string;
  hintSuggestion?: string;
  // Defaults to 'error' when absent; 'warning' does not fail ok.
  severity?: 'error' | 'warning';
}

export interface ValidateResult {
  ok: boolean;
  errors: ValidateError[];
}

// Back-compat aliases for validate-state.ts.
export type InputEnvelope = ValidateInput;
export type ErrorJson = ValidateError;
export type Result = ValidateResult;

/**
 * Identifiers banned from state JSX / Vue templates to keep states pure views
 * and provide defense-in-depth alongside cross-origin canvas isolation
 * (`canvas.<domain>` holds no editor auth session).
 */
const BANNED_GLOBALS: ReadonlySet<string> = new Set([
  'window',
  'globalThis',
  'self',
  'parent',
  'top',
  'frames',
  'opener',
  'localStorage',
  'sessionStorage',
  'indexedDB',
  'caches',
  'cookieStore',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  'Worker',
  'SharedWorker',
  'eval',
  'Function',
]);

const BANNED_MEMBER_PATTERNS: ReadonlyArray<{ object: string; property: string }> = [
  { object: 'document', property: 'cookie' },
  { object: 'navigator', property: 'sendBeacon' },
  { object: 'navigator', property: 'clipboard' },
  { object: 'navigator', property: 'serviceWorker' },
];

const ALWAYS_IN_SCOPE = new Set(['React', 'Fragment']);

// PascalCase JS globals allowed in JSX expressions (excludes BANNED_GLOBALS).
const GLOBAL_BUILTINS = new Set([
  'Math', 'JSON', 'Object', 'Array', 'String', 'Number', 'Boolean', 'Date',
  'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Symbol', 'RegExp', 'Error',
  'TypeError', 'RangeError', 'Intl', 'BigInt', 'Infinity', 'NaN',
]);

// Matches `Source as Alias` in a scope entry. Mirrors
// `src/adapters/resolverShared.ts:SCOPE_ALIAS_RE`; keep them in sync.
const SCOPE_ALIAS_RE = /^([\w$]+)\s+as\s+([A-Za-z_$][\w$]*)$/;

function isPascalCase(name: string): boolean {
  return name.length > 0 && name[0] >= 'A' && name[0] <= 'Z';
}

function findNearMatch(name: string, scope: readonly string[]): string | null {
  for (const candidate of scope) {
    if (editDistance(name, candidate) <= 1 && candidate !== name) {
      return candidate;
    }
  }
  return null;
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const lenDiff = Math.abs(a.length - b.length);
  if (lenDiff > 1) return lenDiff;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    edits++;
    if (edits > 1) return edits;
    if (a.length === b.length) {
      i++;
      j++;
    } else if (a.length > b.length) {
      i++;
    } else {
      j++;
    }
  }
  return edits + (a.length - i) + (b.length - j);
}

interface JsxRef {
  topName: string;
  isMember: boolean;
  line: number;
  column: number;
}

type AnyNode = {
  type: string;
  [key: string]: unknown;
};

function walk(node: unknown, visit: (n: AnyNode) => void): void {
  if (!node || typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;
  if (typeof obj.type !== 'string') return;
  visit(obj as AnyNode);
  for (const key of Object.keys(obj)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue;
    const child = obj[key];
    if (Array.isArray(child)) {
      for (const c of child) walk(c, visit);
    } else if (child && typeof child === 'object' && typeof (child as Record<string, unknown>).type === 'string') {
      walk(child, visit);
    }
  }
}

function extractJsxIdentifier(name: AnyNode): JsxRef | null {
  if (name.type === 'JSXIdentifier') {
    const loc = (name.loc as { start: { line: number; column: number } } | undefined)?.start;
    return {
      topName: name.name as string,
      isMember: false,
      line: loc?.line ?? 1,
      column: (loc?.column ?? 0) + 1,
    };
  }
  if (name.type === 'JSXMemberExpression') {
    let head: AnyNode = name;
    while (head.type === 'JSXMemberExpression') {
      head = head.object as AnyNode;
    }
    if (head.type === 'JSXIdentifier') {
      const loc = (head.loc as { start: { line: number; column: number } } | undefined)?.start;
      return {
        topName: head.name as string,
        isMember: true,
        line: loc?.line ?? 1,
        column: (loc?.column ?? 0) + 1,
      };
    }
  }
  return null;
}

function collectLocalDeclarations(ast: AnyNode): Set<string> {
  const locals = new Set<string>();
  walk(ast, (node) => {
    switch (node.type) {
      case 'VariableDeclarator':
        collectFromBindingTarget(node.id as AnyNode, locals);
        break;
      case 'FunctionDeclaration':
      case 'ClassDeclaration':
      case 'FunctionExpression':
      case 'ClassExpression': {
        const id = node.id as AnyNode | null | undefined;
        if (id?.type === 'Identifier') locals.add(id.name as string);
        break;
      }
      case 'ArrowFunctionExpression':
      case 'FunctionExpression_params':
        break;
      case 'ImportDeclaration': {
        const specifiers = (node.specifiers as AnyNode[] | undefined) ?? [];
        for (const spec of specifiers) {
          const local = spec.local as AnyNode | undefined;
          if (local?.type === 'Identifier') locals.add(local.name as string);
        }
        break;
      }
    }
    const params = node.params as AnyNode[] | undefined;
    if (Array.isArray(params)) {
      for (const p of params) collectFromBindingTarget(p, locals);
    }
  });
  return locals;
}

function collectFromBindingTarget(target: AnyNode | null | undefined, into: Set<string>): void {
  if (!target) return;
  if (target.type === 'Identifier') {
    into.add(target.name as string);
    return;
  }
  if (target.type === 'ObjectPattern') {
    const props = (target.properties as AnyNode[] | undefined) ?? [];
    for (const p of props) {
      if (p.type === 'ObjectProperty' || p.type === 'Property') {
        collectFromBindingTarget(p.value as AnyNode, into);
      } else if (p.type === 'RestElement') {
        collectFromBindingTarget(p.argument as AnyNode, into);
      }
    }
    return;
  }
  if (target.type === 'ArrayPattern') {
    const elements = (target.elements as Array<AnyNode | null> | undefined) ?? [];
    for (const el of elements) collectFromBindingTarget(el, into);
    return;
  }
  if (target.type === 'AssignmentPattern') {
    collectFromBindingTarget(target.left as AnyNode, into);
    return;
  }
  if (target.type === 'RestElement') {
    collectFromBindingTarget(target.argument as AnyNode, into);
  }
}

function collectJsxRefs(ast: AnyNode): JsxRef[] {
  const refs: JsxRef[] = [];
  walk(ast, (node) => {
    if (node.type === 'JSXOpeningElement') {
      const ref = extractJsxIdentifier(node.name as AnyNode);
      if (ref) refs.push(ref);
    }
  });
  return refs;
}

/**
 * Identifiers referenced in value positions inside `{...}` JSX expressions
 * (e.g. `Icon={IconFoo}`), skipping object keys, non-computed member properties,
 * shorthand values, and binding targets.
 */
function collectJsxExpressionRefs(ast: AnyNode): JsxRef[] {
  const refs: JsxRef[] = [];
  const seen = new Set<string>();
  const parents: AnyNode[] = [];

  const visit = (node: unknown, inExpression: boolean): void => {
    if (!node || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    if (typeof obj.type !== 'string') return;
    const anyNode = obj as AnyNode;
    const parent = parents[parents.length - 1];
    const inside = inExpression || anyNode.type === 'JSXExpressionContainer';

    if (inside && anyNode.type === 'Identifier') {
      const name = anyNode.name as string;
      const isMemberProperty =
        parent?.type === 'MemberExpression' && parent.property === anyNode && !parent.computed;
      const isObjectKey =
        (parent?.type === 'ObjectProperty' || parent?.type === 'Property') &&
        parent.key === anyNode &&
        !parent.computed;
      const isShorthandValue =
        (parent?.type === 'ObjectProperty' || parent?.type === 'Property') &&
        parent.shorthand === true;
      const isBindingTarget =
        (parent?.type === 'VariableDeclarator' && parent.id === anyNode) ||
        (parent?.type === 'AssignmentPattern' && parent.left === anyNode) ||
        (Array.isArray(parent?.params) && (parent.params as unknown[]).includes(anyNode));
      if (!isMemberProperty && !isObjectKey && !isShorthandValue && !isBindingTarget) {
        const loc = (anyNode.loc as { start: { line: number; column: number } } | undefined)?.start;
        const line = loc?.line ?? 1;
        const column = (loc?.column ?? 0) + 1;
        const key = `${name}:${line}:${column}`;
        if (!seen.has(key)) {
          seen.add(key);
          refs.push({
            topName: name,
            // For Foo.Bar in an expression, only the root identifier needs to be bound.
            isMember: parent?.type === 'MemberExpression' && parent.object === anyNode,
            line,
            column,
          });
        }
      }
    }

    parents.push(anyNode);
    for (const key of Object.keys(obj)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue;
      const child = obj[key];
      if (Array.isArray(child)) {
        for (const c of child) visit(c, inside);
      } else if (child && typeof child === 'object') {
        visit(child, inside);
      }
    }
    parents.pop();
  };

  visit(ast, false);
  return refs;
}

interface BannedHit {
  name: string;
  line: number;
  column: number;
}

function collectBannedReferences(ast: AnyNode, locals: ReadonlySet<string>): BannedHit[] {
  const hits: BannedHit[] = [];
  const parents: AnyNode[] = [];
  const pushHit = (name: string, loc: { line: number; column: number } | undefined) => {
    hits.push({
      name,
      line: loc?.line ?? 1,
      column: (loc?.column ?? 0) + 1,
    });
  };
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    if (typeof obj.type !== 'string') return;
    const anyNode = obj as AnyNode;
    const parent = parents[parents.length - 1];

    if (anyNode.type === 'CallExpression') {
      const callee = anyNode.callee as AnyNode | undefined;
      if (callee?.type === 'Import') {
        const loc = (anyNode.loc as { start: { line: number; column: number } } | undefined)?.start;
        pushHit('import', loc);
      }
    }

    if (anyNode.type === 'MemberExpression') {
      const objNode = anyNode.object as AnyNode | undefined;
      const propNode = anyNode.property as AnyNode | undefined;
      if (
        objNode?.type === 'Identifier' &&
        propNode?.type === 'Identifier' &&
        !(anyNode.computed as boolean)
      ) {
        const objName = objNode.name as string;
        const propName = propNode.name as string;
        for (const pattern of BANNED_MEMBER_PATTERNS) {
          if (pattern.object === objName && pattern.property === propName) {
            const loc = (anyNode.loc as { start: { line: number; column: number } } | undefined)?.start;
            pushHit(`${objName}.${propName}`, loc);
            break;
          }
        }
      }
    }

    if (anyNode.type === 'Identifier') {
      const name = anyNode.name as string;
      if (BANNED_GLOBALS.has(name) && !locals.has(name)) {
        const isPropertyName =
          parent?.type === 'MemberExpression' &&
          parent.property === anyNode &&
          !(parent.computed as boolean);
        const isObjectKey =
          (parent?.type === 'ObjectProperty' || parent?.type === 'Property') &&
          parent.key === anyNode &&
          !(parent.computed as boolean);
        const isShorthandValue =
          (parent?.type === 'ObjectProperty' || parent?.type === 'Property') &&
          (parent.shorthand as boolean) === true &&
          parent.value === anyNode;
        const isBindingDecl =
          (parent?.type === 'VariableDeclarator' && parent.id === anyNode) ||
          (parent?.type === 'FunctionDeclaration' && parent.id === anyNode) ||
          (parent?.type === 'ClassDeclaration' && parent.id === anyNode) ||
          (parent?.type === 'FunctionExpression' && parent.id === anyNode) ||
          (parent?.type === 'ClassExpression' && parent.id === anyNode) ||
          (parent?.type === 'ArrowFunctionExpression' && (parent.params as AnyNode[])?.includes?.(anyNode)) ||
          parent?.type === 'AssignmentPattern' && parent.left === anyNode;
        if (!isPropertyName && !isObjectKey && !isShorthandValue && !isBindingDecl) {
          const loc = (anyNode.loc as { start: { line: number; column: number } } | undefined)?.start;
          pushHit(name, loc);
        }
      }
    }

    parents.push(anyNode);
    for (const key of Object.keys(obj)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue;
      const child = obj[key];
      if (Array.isArray(child)) {
        for (const c of child) visit(c);
      } else if (child && typeof child === 'object' && typeof (child as Record<string, unknown>).type === 'string') {
        visit(child);
      }
    }
    parents.pop();
  };
  visit(ast);
  return hits;
}

// Color-literal vs design-token warning check (warning-only to avoid extra round-trips).
// Keep cssVarSuffix in sync with backend/lib/dsReference.ts and src/adapters/resolver.ts.
function cssVarSuffix(name: string): string {
  return name
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

interface ColorHit {
  literal: string;
  tokenName: string;
  line: number;
  column: number;
}

// Canonical color string for value matching, or null if not a supported CSS color.
function normalizeColor(raw: string): string | null {
  const s = raw.trim().toLowerCase();
  if (s === '') return null;
  if (s === 'transparent') return 'transparent';
  if (s === 'white') return '#ffffff';
  if (s === 'black') return '#000000';
  const hex = /^#([0-9a-f]+)$/.exec(s);
  if (hex) {
    const h = hex[1];
    if (h.length === 3) return '#' + h.split('').map((c) => c + c).join('');
    if (h.length === 4) {
      const [r, g, b, a] = h.split('');
      return '#' + r + r + g + g + b + b + a + a;
    }
    if (h.length === 6 || h.length === 8) return '#' + h;
    return null;
  }
  const rgb = /^rgba?\(([^)]+)\)$/.exec(s);
  if (rgb) {
    const parts = rgb[1]
      .split(/[,\s/]+/)
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    if (parts.length === 3) return `rgb(${parts.join(',')})`;
    if (parts.length === 4) return `rgba(${parts.join(',')})`;
    return null;
  }
  return null;
}

interface TokenCandidate {
  key: string;
  varName: string;
}

// Map normalized color values to candidate tokens (multiple tokens can share a value).
function buildColorTokenLookup(
  colors: Record<string, unknown> | undefined,
): Map<string, TokenCandidate[]> {
  const out = new Map<string, TokenCandidate[]>();
  if (!colors) return out;
  for (const [key, value] of Object.entries(colors)) {
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const norm = normalizeColor(String(value));
    if (!norm) continue;
    const varName = `var(--color-${cssVarSuffix(key)})`;
    const arr = out.get(norm);
    if (arr) arr.push({ key, varName });
    else out.set(norm, [{ key, varName }]);
  }
  return out;
}

// Bias ambiguous color-token matches by CSS property (background -> bg/surface/page/card,
// border -> border, color/fill/stroke -> text/fg); falls back to first candidate.
function pickColorToken(
  candidates: TokenCandidate[],
  propertyName: string | null,
): string {
  if (candidates.length === 1) return candidates[0].varName;
  if (!propertyName) return candidates[0].varName;
  const prop = propertyName.toLowerCase().replace(/-/g, '');
  let bias: string[] = [];
  if (prop.includes('background')) bias = ['bg', 'surface', 'page', 'card'];
  else if (prop.includes('border')) bias = ['border'];
  else if (prop === 'color' || prop.includes('fill') || prop.includes('stroke')) bias = ['text', 'fg'];
  for (const sub of bias) {
    const match = candidates.find((c) => c.key.toLowerCase().includes(sub));
    if (match) return match.varName;
  }
  return candidates[0].varName;
}

const COLOR_LITERAL_RE =
  /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]+\)|\b(?:white|black|transparent)\b/g;

function findColorLiteralsInString(s: string): string[] {
  const out: string[] = [];
  let m: RegExpExecArray | null;
  COLOR_LITERAL_RE.lastIndex = 0;
  while ((m = COLOR_LITERAL_RE.exec(s)) !== null) out.push(m[0]);
  return out;
}

function literalToString(n: AnyNode | null | undefined): string | null {
  if (!n) return null;
  if (n.type === 'StringLiteral') return n.value as string;
  if (n.type === 'NumericLiteral') return String(n.value);
  if (n.type === 'TemplateLiteral') {
    const quasis = (n.quasis as AnyNode[] | undefined) ?? [];
    return quasis
      .map(
        (q) =>
          ((q.value as Record<string, string> | undefined)?.cooked ?? '') as string,
      )
      .join('');
  }
  return null;
}

function objectPropertyKeyName(prop: AnyNode): string | null {
  const key = prop.key as AnyNode | undefined;
  if (!key) return null;
  if (key.type === 'Identifier') return key.name as string;
  if (key.type === 'StringLiteral') return key.value as string;
  return null;
}

function collectColorHitsFromObjectExpression(
  expr: AnyNode,
  lookup: ReadonlyMap<string, TokenCandidate[]>,
  hits: ColorHit[],
  lineOffset = 0,
  columnOffset = 0,
): void {
  const props = (expr.properties as AnyNode[] | undefined) ?? [];
  for (const prop of props) {
    if (prop.type !== 'ObjectProperty' && prop.type !== 'Property') continue;
    const value = prop.value as AnyNode | undefined;
    const valStr = literalToString(value);
    if (valStr === null) continue;
    const propertyName = objectPropertyKeyName(prop);
    const literals = findColorLiteralsInString(valStr);
    for (const lit of literals) {
      const norm = normalizeColor(lit);
      if (!norm) continue;
      const candidates = lookup.get(norm);
      if (!candidates || candidates.length === 0) continue;
      const tokenName = pickColorToken(candidates, propertyName);
      const loc = (value!.loc as { start: { line: number; column: number } } | undefined)?.start;
      hits.push({
        literal: lit,
        tokenName,
        line: lineOffset + (loc?.line ?? 1),
        column: (loc?.line === 1 ? columnOffset : 0) + (loc?.column ?? 0) + 1,
      });
    }
  }
}

function findReactStyleColorHits(
  ast: AnyNode,
  lookup: ReadonlyMap<string, TokenCandidate[]>,
): ColorHit[] {
  const hits: ColorHit[] = [];
  if (lookup.size === 0) return hits;
  walk(ast, (node) => {
    if (node.type !== 'JSXAttribute') return;
    const name = node.name as AnyNode | undefined;
    if (!name || name.type !== 'JSXIdentifier' || name.name !== 'style') return;
    const value = node.value as AnyNode | undefined;
    if (!value || value.type !== 'JSXExpressionContainer') return;
    const expr = value.expression as AnyNode | undefined;
    if (!expr || expr.type !== 'ObjectExpression') return;
    collectColorHitsFromObjectExpression(expr, lookup, hits);
  });
  return hits;
}

function colorHitErrors(hits: ColorHit[]): ValidateError[] {
  return hits.map((hit) => ({
    class: 'colorLiteralMatchesToken' as const,
    severity: 'warning' as const,
    line: hit.line,
    column: hit.column,
    message: `Inline style uses the literal \`${hit.literal}\`, which matches the design-system token \`${hit.tokenName}\`.`,
    hintTitle: `Use \`${hit.tokenName}\` instead of \`${hit.literal}\``,
    hintSuggestion: `Replace the literal with \`${hit.tokenName}\` so this color follows design-system rebrands. Literals freeze at extraction time; tokens follow the DS.`,
  }));
}

// Static class-name check against the DS's emitted CSS.
// Dynamic bindings (:class / className={expr}) are skipped.

interface ClassSlot {
  token: string;
  line: number;
  column: number;
}

// Skip tokens that aren't plain CSS class identifiers.
function isUncheckableClassToken(token: string): boolean {
  if (token.length === 0) return true;
  if (/[{}$()[\]'"\\]/.test(token)) return true;
  if (/^\d/.test(token)) return true;
  return false;
}

function splitClassAttr(value: string, line: number, column: number): ClassSlot[] {
  const out: ClassSlot[] = [];
  for (const raw of value.split(/\s+/)) {
    const token = raw.trim();
    if (isUncheckableClassToken(token)) continue;
    out.push({ token, line, column });
  }
  return out;
}

/**
 * Find the nearest CSS class name: prefers prefix matches (e.g. `layout-main` ->
 * `layout-main-container`) before falling back to edit distance 1.
 */
function findNearClassName(token: string, candidates: readonly string[]): string | null {
  let bestPrefix: string | null = null;
  for (const c of candidates) {
    if (c === token) continue;
    if (c.startsWith(`${token}-`) || token.startsWith(`${c}-`)) {
      if (bestPrefix === null || c.length < bestPrefix.length) bestPrefix = c;
    }
  }
  if (bestPrefix) return bestPrefix;
  return findNearMatch(token, candidates);
}

function classNameErrors(
  slots: readonly ClassSlot[],
  cssClassNames: readonly string[] | undefined,
): ValidateError[] {
  if (!cssClassNames || cssClassNames.length === 0) return [];
  const known = new Set(cssClassNames);
  const errors: ValidateError[] = [];
  const reported = new Set<string>();
  for (const slot of slots) {
    if (known.has(slot.token)) continue;
    if (reported.has(slot.token)) continue;
    reported.add(slot.token);
    const near = findNearClassName(slot.token, cssClassNames);
    errors.push({
      class: 'unknownClassName',
      severity: 'warning',
      line: slot.line,
      column: slot.column,
      identifier: slot.token,
      message: near
        ? `Class \`${slot.token}\` is not defined anywhere in this design system's CSS. Did you mean \`${near}\`?`
        : `Class \`${slot.token}\` is not defined anywhere in this design system's CSS, so it applies no styling.`,
      hintTitle: near ? `Did you mean \`${near}\`?` : `\`${slot.token}\` styles nothing`,
      hintSuggestion: near
        ? `\`${near}\` exists in the design system's stylesheet; \`${slot.token}\` does not. Read the source that defines the class before using it — a name that's one segment off matches no rule and the element renders unstyled with no error.`
        : `No rule in the built stylesheet targets \`${slot.token}\`, so this element gets none of the layout or colour you intended. Copy the class from the file that defines it, or style the element inline instead.`,
    });
  }
  return errors;
}

function collectReactClassSlots(ast: AnyNode): ClassSlot[] {
  const slots: ClassSlot[] = [];
  walk(ast, (node) => {
    if (node.type !== 'JSXAttribute') return;
    const name = node.name as AnyNode | undefined;
    if (!name || name.type !== 'JSXIdentifier') return;
    if (name.name !== 'className' && name.name !== 'class') return;
    const value = node.value as AnyNode | undefined;
    if (!value) return;
    // Check static string literals and single-string expression containers only.
    let text: string | null = null;
    let loc: { line: number; column: number } | undefined;
    if (value.type === 'StringLiteral') {
      text = value.value as string;
      loc = (value.loc as { start?: { line: number; column: number } } | undefined)?.start;
    } else if (value.type === 'JSXExpressionContainer') {
      const expr = value.expression as AnyNode | undefined;
      if (expr && expr.type === 'StringLiteral') {
        text = expr.value as string;
        loc = (expr.loc as { start?: { line: number; column: number } } | undefined)?.start;
      }
    }
    if (text === null) return;
    slots.push(...splitClassAttr(text, loc?.line ?? 1, (loc?.column ?? 0) + 1));
  });
  return slots;
}

function banErrorMessage(name: string): string {
  return `\`${name}\` is not allowed in state code (states must be pure views without browser globals or network access).`;
}

function banErrorHint(name: string): { hintTitle: string; hintSuggestion: string } {
  return {
    hintTitle: 'Disallowed identifier',
    hintSuggestion:
      `\`${name}\` is blocked in state code so states stay pure views without browser storage or network access. Use component props or local state instead.`,
  };
}

// Resolve scope + aliases into bound names ("X as Y" contributes Y).
// Mirrors `buildScope` in src/adapters/resolverShared.ts.
function resolveScopeNames(scope: readonly string[], scopeAliases: readonly string[] | undefined): Set<string> {
  const out = new Set<string>();
  const consider = (entries: readonly string[]) => {
    for (const entry of entries) {
      const alias = SCOPE_ALIAS_RE.exec(entry);
      if (alias) {
        out.add(alias[2]);
      } else {
        out.add(entry);
      }
    }
  };
  consider(scope);
  if (scopeAliases) consider(scopeAliases);
  return out;
}

/**
 * Mirror of `wrapMultiRootJsx` (`src/utils/astUtils.ts`).
 * Wraps multi-root JSX in a single-line Fragment so line numbers are preserved
 * and the validator matches canvas behavior. Leaves genuinely invalid syntax
 * unwrapped so parse errors report their original location.
 */
export function fragmentWrapIfMultiRoot(code: string): { code: string; wrapped: boolean } {
  let topLevelJsxCount = -1;
  try {
    const program = babelParse(code, {
      sourceType: 'module',
      plugins: ['jsx'],
      errorRecovery: false,
    }) as unknown as { program: { body: Array<{ type: string; expression?: { type?: string } }> } };
    topLevelJsxCount = 0;
    for (const stmt of program.program.body) {
      if (
        stmt.type === 'ExpressionStatement' &&
        (stmt.expression?.type === 'JSXElement' || stmt.expression?.type === 'JSXFragment')
      ) {
        topLevelJsxCount++;
      }
    }
  } catch {
    // Retry wrapped in a fragment for same-line multi-root JSX (<div/><div/>); otherwise leave unwrapped.
    try {
      babelParse(`<>${code}</>`, { sourceType: 'module', plugins: ['jsx'], errorRecovery: false });
      return { code: `<>${code}</>`, wrapped: true };
    } catch {
      return { code, wrapped: false };
    }
  }
  return topLevelJsxCount > 1 ? { code: `<>${code}</>`, wrapped: true } : { code, wrapped: false };
}

function validateReact(input: ValidateInput): ValidateResult {
  const errors: ValidateError[] = [];

  const { code: normalizedCode } = fragmentWrapIfMultiRoot(input.code);
  const wrapped = `(() => (${normalizedCode}))`;

  let ast: AnyNode;
  try {
    ast = babelParse(wrapped, {
      sourceType: 'module',
      plugins: ['jsx'],
      errorRecovery: false,
    }) as unknown as AnyNode;
  } catch (err) {
    const e = err as { message?: string; loc?: { line: number; column: number } };
    const message = e.message ?? String(err);
    const line = e.loc?.line ?? 1;
    const column = (e.loc?.column ?? 0) + 1;
    const cleanMessage = message.replace(/\s*\(\d+:\d+\)\s*$/, '');
    errors.push({
      class: 'parse',
      line,
      column,
      message: cleanMessage,
    });
    return { ok: false, errors };
  }

  const locals = collectLocalDeclarations(ast);

  for (const hit of collectBannedReferences(ast, locals)) {
    errors.push({
      class: 'bannedIdentifier',
      line: hit.line,
      column: hit.column,
      message: banErrorMessage(hit.name),
      identifier: hit.name,
      ...banErrorHint(hit.name),
    });
  }

  const scope = resolveScopeNames(input.scope, input.scopeAliases);
  const namespaces = new Set(input.scopeNamespaces);
  const bundleExports = new Set(input.bundleExports ?? []);
  const haveAnyKnownSet = scope.size > 0 || namespaces.size > 0 || bundleExports.size > 0;

  const refs = [...collectJsxRefs(ast), ...collectJsxExpressionRefs(ast)];

  for (const ref of refs) {
    if (locals.has(ref.topName)) continue;
    if (ALWAYS_IN_SCOPE.has(ref.topName)) continue;
    if (GLOBAL_BUILTINS.has(ref.topName)) continue;
    if (!isPascalCase(ref.topName)) continue;
    if (!haveAnyKnownSet) {
      // Warn (without failing ok) when neither scope nor bundleExports is configured.
      errors.push({
        class: 'scopeUnknown',
        severity: 'warning',
        line: ref.line,
        column: ref.column,
        identifier: ref.topName,
        message: `<${ref.topName}> can't be verified — this project has no design-system scope or bundle exports to check against.`,
        hintTitle: 'No scope to check against',
        hintSuggestion:
          'This won\'t block rendering. If <' + ref.topName + '> doesn\'t render, configure a design system on the project so identifiers can be checked.',
      });
      continue;
    }
    // Only names bound at runtime (YAML `scope:` + `scopeNamespaces`, matching
    // `resolveByNames` in `buildReactFrameSrcdoc.ts` and `buildScope` in
    // `src/adapters/resolverShared.ts`) count as resolved. `bundleExports` is
    // only used for error hints below.
    if (ref.isMember) {
      // For <Foo.Bar />, only Foo is checked; sub-properties may be attached at runtime.
      if (scope.has(ref.topName) || namespaces.has(ref.topName)) continue;
    } else {
      if (scope.has(ref.topName)) continue;
    }

    const candidates = [
      ...scope,
      ...namespaces,
      ...bundleExports,
    ];
    const nearMatch = findNearMatch(ref.topName, candidates);
    const error: ValidateError = {
      class: 'unresolvedIdentifier',
      line: ref.line,
      column: ref.column,
      message: `<${ref.topName}> is not in scope`,
      identifier: ref.topName,
    };
    if (bundleExports.has(ref.topName)) {
      error.message = `<${ref.topName}> is exported by the design system's bundle but not declared in its \`scope:\``;
      error.hintTitle = `\`${ref.topName}\` isn't bound at render`;
      error.hintSuggestion = `Only names listed in the design-system YAML's \`scope:\` array are available to a state — a bundle export alone isn't enough. Add \`${ref.topName}\` to \`scope:\`, or use a component that's already declared.`;
    } else if (nearMatch) {
      error.hintTitle = `Did you mean \`${nearMatch}\`?`;
      error.hintSuggestion = `\`${nearMatch}\` is exported from this project's design system. Check spelling.`;
    } else {
      error.hintTitle = `\`${ref.topName}\` isn't in this project's design system`;
      error.hintSuggestion = `Add it to the design-system YAML's \`scope:\` array if it should be available, or use a component that is.`;
    }
    errors.push(error);
  }

  const colorLookup = buildColorTokenLookup(input.tokens?.colors);
  if (colorLookup.size > 0) {
    const hits = findReactStyleColorHits(ast, colorLookup);
    for (const e of colorHitErrors(hits)) errors.push(e);
  }

  for (const e of classNameErrors(collectReactClassSlots(ast), input.cssClassNames)) {
    errors.push(e);
  }

  const fatal = errors.some((e) => (e.severity ?? 'error') === 'error');
  return { ok: !fatal, errors };
}

// State files are single `<template>` blocks (the canvas has no SFC compiler,
// and `extractTemplate` in `buildVueFrameSrcdoc.ts` / `vueRender.ts` anchors on
// `^<template>`). Flag top-level `<script>`/`<style>` blocks via `parsed.children`
// so nested `<template v-if>` / `<template #slot>` directives are never flagged.
function collectVueSfcBlockErrors(root: unknown): ValidateError[] {
  const out: ValidateError[] = [];
  const children = (root as { children?: unknown[] } | null)?.children;
  if (!Array.isArray(children)) return out;

  // Leading whitespace/comments are legal before <template> (matches extractTemplate).
  let sfcTemplateSeen = false;
  // Tracks whether top-level markup appeared before a <script>/<style> block.
  let markupSeen = false;
  for (const child of children) {
    const n = child as
      | (Record<string, unknown> & {
          type?: number;
          tag?: string;
          props?: unknown[];
          loc?: { start?: { line: number; column: number } };
        })
      | null;
    if (!n || typeof n !== 'object') continue;
    // Skip whitespace TEXT (2) and COMMENT (3) nodes.
    if (n.type === 2) {
      if (typeof n.content === 'string' && n.content.trim() === '') continue;
      // Non-whitespace top-level text means a bare fragment, not an SFC.
      return out;
    }
    if (n.type === 3) continue;
    if (n.type !== 1 || typeof n.tag !== 'string') continue;

    const tag = n.tag.toLowerCase();
    if (tag === 'template' && !sfcTemplateSeen && !isSlotTemplate(n.props)) {
      sfcTemplateSeen = true;
      continue;
    }
    if (tag !== 'script' && tag !== 'style') {
      markupSeen = true;
      continue;
    }

    const line = n.loc?.start?.line ?? 1;
    const column = n.loc?.start?.column ?? 1;
    if (sfcTemplateSeen) {
      out.push({
        class: 'parse',
        line,
        column,
        message:
          `This <${tag}> block is dropped before the frame is compiled. A state file is a ` +
          `single <template> block: everything after </template> is discarded, silently, so ` +
          `nothing in here runs or applies. The template itself still renders — so the frame ` +
          `you get is the markup without whatever this block was for.`,
        hintTitle: `<${tag}> never runs in a state`,
        hintSuggestion:
          tag === 'script'
            ? 'Delete it and write the values it computed straight into the markup. A state is one ' +
              'frame, not an app — there is nowhere to declare a ref, because the canvas compiles the ' +
              'template alone and has no SFC compiler.'
            : 'Delete it and style the markup with the design system\'s components, its tokens ' +
              '(var(--color-primary), var(--space-4), …) or its utility classes instead.',
      });
    } else if (markupSeen) {
      out.push({
        class: 'parse',
        line,
        column,
        message:
          `This <${tag}> block sits in markup that is being compiled as a template. A state ` +
          `file is a single <template> block, and this file does not open with one — so the ` +
          `whole file is the template, and Vue refuses a <${tag}> inside a template. The frame ` +
          `throws and renders nothing.`,
        hintTitle: `<${tag}> cannot appear in a state`,
        hintSuggestion:
          'Delete it, and wrap the markup in one <template> block at the top of the file. This ' +
          'is not an SFC: the canvas compiles the template alone, so a <script setup> can never ' +
          'run here wherever you put it. Write literal values into the markup instead.',
      });
    } else {
      out.push({
        class: 'parse',
        line,
        column,
        message:
          `A state file has to START with <template>, and this one starts with <${tag}>. The ` +
          `whole file is compiled as a template when it does not, and Vue refuses a <${tag}> ` +
          `inside a template — so the frame throws and renders nothing.`,
        hintTitle: 'Put the <template> block first',
        hintSuggestion:
          'Move <template> to the top of the file and delete the other blocks. This is not the ' +
          'conventional SFC order, and it is not an SFC: the canvas compiles the template alone, ' +
          'so a <script setup> can never run here whichever side of it you put it on. Write ' +
          'literal values into the markup instead.',
      });
    }
  }
  return out;
}

// Exclude slot templates (<template #icon> / <template v-slot:icon>), matching extractTemplate.
function isSlotTemplate(props: unknown): boolean {
  if (!Array.isArray(props)) return false;
  return props.some((p) => {
    const prop = p as { name?: unknown } | null;
    const name = prop && typeof prop.name === 'string' ? prop.name : '';
    return name === 'slot' || name === 'v-slot' || name === '#';
  });
}

function validateVue(input: ValidateInput): ValidateResult {
  const errors: ValidateError[] = [];
  let parsed: ReturnType<typeof vueCompilerParse>;
  try {
    parsed = vueCompilerParse(input.code, { comments: false });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    errors.push({
      class: 'parse',
      line: 1,
      column: 1,
      message,
    });
    return { ok: false, errors };
  }

  errors.push(...collectVueSfcBlockErrors(parsed));

  interface Expr {
    source: string;
    offsetLine: number;
    offsetColumn: number;
  }
  const exprs: Expr[] = [];
  // Component tags in Vue templates (resolved separately from JS expressions).
  interface VueTagRef {
    name: string;
    line: number;
    column: number;
  }
  const tagRefs: VueTagRef[] = [];

  // Style attributes/bindings collected for the color-token check.
  interface StyleSlot {
    kind: 'static' | 'bound';
    source: string;
    offsetLine: number;
    offsetColumn: number;
  }
  const styleSlots: StyleSlot[] = [];
  // Static class="..." values only (:class / v-bind:class are skipped).
  const classSlots: ClassSlot[] = [];

  const walkVueNode = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const n = node as Record<string, unknown> & {
      type?: number;
      tag?: string;
      content?: unknown;
      props?: unknown[];
      children?: unknown[];
      exp?: unknown;
      name?: unknown;
      arg?: unknown;
      value?: unknown;
      loc?: { start?: { line: number; column: number } };
    };
    // Treat any PascalCase element tag as a component reference.
    if (n.type === 1 /* ELEMENT */ && typeof n.tag === 'string') {
      const start = n.loc?.start;
      if (n.tag.length > 0 && isPascalCase(n.tag)) {
        tagRefs.push({
          name: n.tag,
          line: start?.line ?? 1,
          column: start?.column ?? 1,
        });
      }
    }
    // Static class attribute.
    if (n.type === 6 && (n.name === 'class' || n.name === 'className')) {
      const v = n.value as { content?: string; loc?: { start?: { line: number; column: number } } } | undefined;
      if (v && typeof v.content === 'string') {
        classSlots.push(
          ...splitClassAttr(v.content, v.loc?.start?.line ?? 1, v.loc?.start?.column ?? 1),
        );
      }
    }
    // Static style attribute.
    if (n.type === 6 && n.name === 'style') {
      const v = n.value as { content?: string; loc?: { start?: { line: number; column: number } } } | undefined;
      if (v && typeof v.content === 'string') {
        styleSlots.push({
          kind: 'static',
          source: v.content,
          offsetLine: v.loc?.start?.line ?? 1,
          offsetColumn: v.loc?.start?.column ?? 0,
        });
      }
    }
    // Bound :style / v-bind:style directive.
    if (n.type === 7 && n.name === 'bind') {
      const arg = n.arg as { content?: unknown } | undefined;
      if (arg && arg.content === 'style') {
        const exp = n.exp as { content?: string; loc?: { start?: { line: number; column: number } } } | undefined;
        if (exp && typeof exp.content === 'string') {
          styleSlots.push({
            kind: 'bound',
            source: exp.content,
            offsetLine: exp.loc?.start?.line ?? 1,
            offsetColumn: exp.loc?.start?.column ?? 0,
          });
        }
      }
    }
    if (n.type === 5 /* INTERPOLATION */) {
      walkVueNode(n.content);
    } else if (n.type === 4 /* SIMPLE_EXPRESSION */) {
      const src = typeof n.content === 'string' ? n.content : '';
      if (src.trim() !== '') {
        const start = n.loc?.start;
        exprs.push({
          source: src,
          offsetLine: start?.line ?? 1,
          offsetColumn: start?.column ?? 0,
        });
      }
    } else if (n.type === 7 /* DIRECTIVE */) {
      walkVueNode(n.exp);
    }
    if (Array.isArray(n.props)) for (const p of n.props) walkVueNode(p);
    if (Array.isArray(n.children)) for (const c of n.children) walkVueNode(c);
  };
  walkVueNode(parsed);

  const colorLookup = buildColorTokenLookup(input.tokens?.colors);
  if (colorLookup.size > 0) {
    const hits: ColorHit[] = [];
    for (const slot of styleSlots) {
      if (slot.kind === 'static') {
        // Parse CSS declarations so pickColorToken can use the property name.
        const decls = slot.source.split(';');
        for (const decl of decls) {
          const colon = decl.indexOf(':');
          if (colon < 0) continue;
          const propertyName = decl.slice(0, colon).trim();
          const valueText = decl.slice(colon + 1);
          const literals = findColorLiteralsInString(valueText);
          for (const lit of literals) {
            const norm = normalizeColor(lit);
            if (!norm) continue;
            const candidates = colorLookup.get(norm);
            if (!candidates || candidates.length === 0) continue;
            const tokenName = pickColorToken(candidates, propertyName);
            hits.push({
              literal: lit,
              tokenName,
              line: slot.offsetLine,
              column: slot.offsetColumn + 1,
            });
          }
        }
      } else {
        let exprAst: AnyNode;
        try {
          exprAst = babelParseExpression(slot.source, { plugins: [] }) as unknown as AnyNode;
        } catch {
          continue;
        }
        if (exprAst.type !== 'ObjectExpression') continue;
        collectColorHitsFromObjectExpression(
          exprAst,
          colorLookup,
          hits,
          slot.offsetLine - 1,
          slot.offsetColumn,
        );
      }
    }
    for (const e of colorHitErrors(hits)) errors.push(e);
  }

  for (const e of classNameErrors(classSlots, input.cssClassNames)) errors.push(e);

  for (const expr of exprs) {
    let exprAst: AnyNode;
    try {
      exprAst = babelParseExpression(expr.source, {
        plugins: [],
      }) as unknown as AnyNode;
    } catch {
      continue;
    }
    const hits = collectBannedReferences(exprAst, new Set());
    for (const hit of hits) {
      errors.push({
        class: 'bannedIdentifier',
        line: expr.offsetLine + (hit.line - 1),
        column: hit.line === 1 ? expr.offsetColumn + hit.column : hit.column,
        message: banErrorMessage(hit.name),
        identifier: hit.name,
        ...banErrorHint(hit.name),
      });
    }
  }

  // Check PascalCase Vue component tags against scope and namespaces (matching React).
  const scope = resolveScopeNames(input.scope, input.scopeAliases);
  const namespaces = new Set(input.scopeNamespaces);
  const bundleExports = new Set(input.bundleExports ?? []);
  const haveAnyKnownSet = scope.size > 0 || namespaces.size > 0 || bundleExports.size > 0;

  for (const ref of tagRefs) {
    if (ALWAYS_IN_SCOPE.has(ref.name)) continue;
    if (!haveAnyKnownSet) {
      errors.push({
        class: 'scopeUnknown',
        severity: 'warning',
        line: ref.line,
        column: ref.column,
        identifier: ref.name,
        message: `<${ref.name}> can't be verified — this project has no design-system scope or bundle exports to check against.`,
        hintTitle: 'No scope to check against',
        hintSuggestion:
          'This won\'t block rendering. Configure a design system on the project so identifiers can be checked.',
      });
      continue;
    }
    if (scope.has(ref.name) || namespaces.has(ref.name)) continue;

    const candidates = [...scope, ...namespaces, ...bundleExports];
    const nearMatch = findNearMatch(ref.name, candidates);
    const error: ValidateError = {
      class: 'unresolvedIdentifier',
      line: ref.line,
      column: ref.column,
      message: `<${ref.name}> is not in scope`,
      identifier: ref.name,
    };
    if (bundleExports.has(ref.name)) {
      error.message = `<${ref.name}> is exported by the design system's bundle but not declared in its \`scope:\``;
      error.hintTitle = `\`${ref.name}\` isn't bound at render`;
      error.hintSuggestion = `Only names listed in the design-system YAML's \`scope:\` array are available to a state — a bundle export alone isn't enough. Add \`${ref.name}\` to \`scope:\`, or use a component that's already declared.`;
    } else if (nearMatch) {
      error.hintTitle = `Did you mean \`${nearMatch}\`?`;
      error.hintSuggestion = `\`${nearMatch}\` is exported from this project's design system. Check spelling.`;
    } else {
      error.hintTitle = `\`${ref.name}\` isn't in this project's design system`;
      error.hintSuggestion = `Add it to the design-system YAML's \`scope:\` array if it should be available, or use a component that is.`;
    }
    errors.push(error);
  }

  const fatal = errors.some((e) => (e.severity ?? 'error') === 'error');
  return { ok: !fatal, errors };
}

export function validate(input: ValidateInput): ValidateResult {
  return input.framework === 'vue' ? validateVue(input) : validateReact(input);
}

export { validateReact, validateVue };
