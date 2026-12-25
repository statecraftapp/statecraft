import { parse, type ParseResult } from '@babel/parser';
import type { File } from '@babel/types';

export interface AstPath {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  node: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  parent: any;
  parentPath: AstPath | null;
  stop: () => void;
}

export type AstVisitor = Record<string, (path: AstPath) => void>;

const AST_CACHE_LIMIT = 64;
const astCache = new Map<string, ParseResult<File>>();

/**
 * Parse JSX source with `@babel/parser` using a bounded LRU cache.
 *
 * Callers MUST treat the returned AST as immutable — never attach expando
 * properties or mutate child arrays on cached nodes.
 */
export function parseJsxCached(code: string): ParseResult<File> {
  const hit = astCache.get(code);
  if (hit !== undefined) {
    // Refresh recency for LRU eviction.
    astCache.delete(code);
    astCache.set(code, hit);
    return hit;
  }
  const ast = parse(code, {
    sourceType: 'module',
    plugins: ['jsx'],
    errorRecovery: false,
  });
  if (astCache.size >= AST_CACHE_LIMIT) {
    const oldest = astCache.keys().next().value;
    if (oldest !== undefined) astCache.delete(oldest);
  }
  astCache.set(code, ast);
  return ast;
}

/**
 * Lightweight subset of `@babel/types` predicates used by `astUtils.ts`.
 * Avoids pulling `@babel/standalone` (~2.5 MB) or `@babel/types` into the browser bundle.
 */
const isType =
  (type: string) =>
  (node: unknown): boolean =>
    Boolean(node && typeof node === 'object' && (node as { type?: unknown }).type === type);

export const astTypes = {
  isBooleanLiteral: isType('BooleanLiteral'),
  isExpressionStatement: isType('ExpressionStatement'),
  isIdentifier: isType('Identifier'),
  isJSXAttribute: isType('JSXAttribute'),
  isJSXElement: isType('JSXElement'),
  isJSXExpressionContainer: isType('JSXExpressionContainer'),
  isJSXFragment: isType('JSXFragment'),
  isJSXIdentifier: isType('JSXIdentifier'),
  isJSXMemberExpression: isType('JSXMemberExpression'),
  isJSXNamespacedName: isType('JSXNamespacedName'),
  isJSXText: isType('JSXText'),
  isNumericLiteral: isType('NumericLiteral'),
  isObjectExpression: isType('ObjectExpression'),
  isObjectProperty: isType('ObjectProperty'),
  isStringLiteral: isType('StringLiteral'),
} as const;

const SKIP_KEYS = new Set(['loc', 'start', 'end', 'extra', 'comments', 'tokens', 'leadingComments', 'trailingComments', 'innerComments']);

/**
 * Depth-first pre-order AST traversal compatible with the visitor subset used
 * across `src/utils/astUtils.ts` (`path.node`, `path.parent`, `path.parentPath`, `path.stop()`).
 */
export function walkAst(root: unknown, visitor: AstVisitor): void {
  let stopped = false;
  const stop = () => {
    stopped = true;
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const visit = (node: any, parentPath: AstPath | null): void => {
    if (stopped || !node || typeof node !== 'object' || typeof node.type !== 'string') {
      return;
    }
    const currentPath: AstPath = {
      node,
      parent: parentPath ? parentPath.node : null,
      parentPath,
      stop,
    };
    const handler = visitor[node.type];
    if (handler) {
      handler(currentPath);
      if (stopped) return;
    }
    for (const key of Object.keys(node)) {
      if (SKIP_KEYS.has(key)) continue;
      const val = node[key];
      if (!val || typeof val !== 'object') continue;
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
          visit(val[i], currentPath);
          if (stopped) return;
        }
      } else if (typeof val.type === 'string') {
        visit(val, currentPath);
        if (stopped) return;
      }
    }
  };

  visit(root, null);
}

/**
 * Parse `code` (via the LRU cache) and traverse its AST with `visitor`.
 */
export function walkJsx(code: string, visitor: AstVisitor): void {
  const ast = parseJsxCached(code);
  walkAst(ast.program, visitor);
}

/**
 * Parse `code` and reject JSX namespaces (`<svg:path />`), matching React's
 * `@babel/plugin-transform-react-jsx` default (`throwIfNamespace: true`).
 */
export function parseJsxStrict(code: string): ParseResult<File> {
  const ast = parseJsxCached(code);
  let namespacedName: string | null = null;
  walkAst(ast.program, {
    JSXNamespacedName(path) {
      const ns = path.node.namespace?.name ?? '';
      const name = path.node.name?.name ?? '';
      namespacedName = `${ns}:${name}`;
      path.stop();
    },
  });
  if (namespacedName !== null) {
    throw new SyntaxError(
      `Namespace tags are not supported by default (${namespacedName}).`,
    );
  }
  return ast;
}
