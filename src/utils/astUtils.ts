import {
    astTypes,
    parseJsxCached,
    parseJsxStrict,
    walkJsx,
    type AstVisitor,
} from './jsxParser';

const runJsxPlugins = (
    code: string,
    opts?: {
        presets?: string[];
        plugins?: Array<(api: { types: typeof astTypes }) => { visitor: AstVisitor }>;
    }
): void => {
    const plugins = opts?.plugins;
    if (!plugins || plugins.length === 0) {
        parseJsxStrict(code);
        return;
    }
    for (const plugin of plugins) {
        const { visitor } = plugin({ types: astTypes });
        walkJsx(code, visitor);
    }
};
import {
    clearParseError,
    setBannedIdentifierError,
    getParseError,
} from './parseErrorStore';
import {
    adoptsStyleTag,
    isClassAttr,
    isStyleAttr,
    mergeStyleClassList,
    mergeStyleProps,
    snippetClassTokens,
    snippetStyleProps,
    type SnippetAttr,
    type SnippetOpening,
    type StylePropMap,
    type TextStyleGovernance,
} from './textRoles';

/**
 * Identifier names banned from state code as a security defense. See the
 * matching list in `scripts/validate-state.ts` for the full rationale and
 * for the daemon-side enforcement that mirrors this. Layered with the CSP
 * in `vite.config.ts`: this stops the reference at parse time; CSP stops
 * the network egress if anything slips through.
 *
 * Keep in sync with `scripts/validate-state.ts`; the two lists are
 * hand-aligned (sharing a JSON file across `scripts/` and `src/` is messy in
 * this build setup, so we mirror by hand and check via a smoke test).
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

const generatePid = (): string => {
    // Compact random ID; good enough to avoid collisions within a project.
    if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
        return crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    }
    return Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);
};

/**
 * Ensures every JSX element has a `data-pid` attribute (persistent ID).
 * Preserves the original JSX source: parses to locate element positions, then
 * splices `data-pid="..."` into the raw string (no compilation round-trip).
 *
 * When `taken` is provided, it acts as a collision filter: any element whose
 * existing pid is already in the set gets re-minted to a fresh value. The set
 * is mutated to include every pid observed/minted during the pass, so callers
 * can thread a single `taken` across multiple states to enforce project-wide
 * uniqueness. When `taken` is omitted, the pass still detects within-`code`
 * duplicates and rewrites the second occurrence.
 */
export const ensurePersistentIds = (code: string, taken?: Set<string>): string => {
    type Edit = { start: number; end: number; text: string };
    const edits: Edit[] = [];
    const seen = taken ?? new Set<string>();
    try {
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function ensurePidsPlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                if (t.isJSXFragment(path.parent)) return;
                                const pidAttr = path.node.attributes.find(
                                    (attr: any) => t.isJSXAttribute(attr) && attr.name.name === 'data-pid'
                                );
                                if (pidAttr) {
                                    const val = pidAttr.value;
                                    if (
                                        val &&
                                        t.isStringLiteral(val) &&
                                        typeof val.start === 'number' &&
                                        typeof val.end === 'number'
                                    ) {
                                        const pid = val.value;
                                        if (seen.has(pid)) {
                                            const fresh = generatePid();
                                            seen.add(fresh);
                                            // Replace the string contents between the quotes only.
                                            edits.push({ start: val.start + 1, end: val.end - 1, text: fresh });
                                        } else {
                                            seen.add(pid);
                                        }
                                    }
                                    return;
                                }
                                // No pid — insert one right after the tag name.
                                const nameEnd = path.node.name.end;
                                if (typeof nameEnd !== 'number') return;
                                const fresh = generatePid();
                                seen.add(fresh);
                                edits.push({
                                    start: nameEnd,
                                    end: nameEnd,
                                    text: ` data-pid="${fresh}"`,
                                });
                            }
                        }
                    };
                }
            ]
        });
    } catch {
        return code;
    }
    if (edits.length === 0) return code;
    // Apply back-to-front so earlier positions remain valid.
    edits.sort((a, b) => b.start - a.start);
    let out = code;
    for (const e of edits) {
        out = out.substring(0, e.start) + e.text + out.substring(e.end);
    }
    return out;
};

/**
 * Strips `data-transition` attributes whose value appears more than once,
 * keeping the first occurrence. `taken` is an optional project-wide set of
 * transition ids already claimed by other states; the set is mutated as the
 * pass runs, so callers can thread a single set across every state to
 * enforce the single-carrier invariant (see `setTransitionAttribute` in
 * `src/store/ProjectContext.tsx`).
 *
 * Defense-in-depth for legacy projects with corruption already persisted in
 * yjs. New corruption via clipboard paste is prevented upstream by
 * `insertSnippetAtPosition` / `insertChildElement`; tray-file paste is
 * prevented by the daemon's sanitization pass.
 */
export const dedupTransitionAttributes = (code: string, taken?: Set<string>): string => {
    const spans: Array<{ start: number; end: number }> = [];
    const seen = taken ?? new Set<string>();
    try {
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function dedupTransitionPlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXAttribute(path: any) {
                                if (!t.isJSXIdentifier(path.node.name)) return;
                                if (path.node.name.name !== 'data-transition') return;
                                const val = path.node.value;
                                if (!val || !t.isStringLiteral(val)) return;
                                const id = val.value;
                                if (seen.has(id)) {
                                    let start = path.node.start;
                                    const end = path.node.end;
                                    if (start > 0 && /\s/.test(code[start - 1])) start--;
                                    spans.push({ start, end });
                                } else {
                                    seen.add(id);
                                }
                            }
                        }
                    };
                }
            ]
        });
    } catch {
        return code;
    }
    if (spans.length === 0) return code;
    spans.sort((a, b) => b.start - a.start);
    let out = code;
    for (const s of spans) {
        out = out.substring(0, s.start) + out.substring(s.end);
    }
    return out;
};

/**
 * Regenerates every `data-pid` value in `code` to a fresh one. Elements that
 * lack a pid are left untouched; a downstream `ensurePersistentIds` fills
 * those in. Use at content-ingress boundaries (paste, placement-drop) so
 * identity minted in one context doesn't leak into another.
 */
export const regeneratePidsInCode = (code: string): string => {
    const edits: Array<{ start: number; end: number; text: string }> = [];
    try {
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function rewritePidsPlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXAttribute(path: any) {
                                if (!t.isJSXIdentifier(path.node.name)) return;
                                if (path.node.name.name !== 'data-pid') return;
                                const val = path.node.value;
                                if (!val || !t.isStringLiteral(val)) return;
                                if (typeof val.start !== 'number' || typeof val.end !== 'number') return;
                                edits.push({ start: val.start + 1, end: val.end - 1, text: generatePid() });
                            }
                        }
                    };
                }
            ]
        });
    } catch {
        return code;
    }
    if (edits.length === 0) return code;
    edits.sort((a, b) => b.start - a.start);
    let out = code;
    for (const e of edits) {
        out = out.substring(0, e.start) + e.text + out.substring(e.end);
    }
    return out;
};

/**
 * Returns the set of `data-pid` values present in the given JSX code.
 */
export const getPidsInCode = (code: string): Set<string> => {
    const pids = new Set<string>();
    try {
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function collectPidsPlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                if (t.isJSXFragment(path.parent)) return;
                                for (const attr of path.node.attributes) {
                                    if (
                                        t.isJSXAttribute(attr) &&
                                        attr.name.name === 'data-pid' &&
                                        attr.value &&
                                        t.isStringLiteral(attr.value)
                                    ) {
                                        pids.add(attr.value.value);
                                        break;
                                    }
                                }
                            }
                        }
                    };
                }
            ]
        });
    } catch {
        // Invalid code in-flight, so return whatever we found.
    }
    return pids;
};

/**
 * Returns the `data-pid` for a given transient element ID (`{stateId}-el-{N}`).
 */
export const getPidForElementId = (code: string, targetId: string, stateId: string): string | null => {
    let found: string | null = null;
    try {
        let elementIndex = 0;
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function findPidPlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                if (t.isJSXFragment(path.parent)) return;
                                const currentId = `${stateId}-el-${elementIndex++}`;
                                if (currentId !== targetId) return;
                                for (const attr of path.node.attributes) {
                                    if (
                                        t.isJSXAttribute(attr) &&
                                        attr.name.name === 'data-pid' &&
                                        attr.value &&
                                        t.isStringLiteral(attr.value)
                                    ) {
                                        found = attr.value.value;
                                        break;
                                    }
                                }
                            }
                        }
                    };
                }
            ]
        });
    } catch {
        // ignore
    }
    return found;
};

/**
 * Inverse of getPidForElementId: given a `data-pid`, return the transient element ID.
 */
export const getElementIdForPid = (code: string, pid: string, stateId: string): string | null => {
    let found: string | null = null;
    try {
        let elementIndex = 0;
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function findElPlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                if (t.isJSXFragment(path.parent)) return;
                                const currentId = `${stateId}-el-${elementIndex++}`;
                                for (const attr of path.node.attributes) {
                                    if (
                                        t.isJSXAttribute(attr) &&
                                        attr.name.name === 'data-pid' &&
                                        attr.value &&
                                        t.isStringLiteral(attr.value) &&
                                        attr.value.value === pid
                                    ) {
                                        found = currentId;
                                        break;
                                    }
                                }
                            }
                        }
                    };
                }
            ]
        });
    } catch {
        // ignore
    }
    return found;
};

/**
 * The canvas renders each state's source as a single JSX expression (react-live
 * wraps it in `(() => ( … ))`), but React only allows one root. Wrap the whole
 * body in a fragment whenever the source isn't already a single renderable JSX
 * root, so designers don't need to know about React's "one root" rule to sketch
 * a UI.
 *
 * The decision asks whether the source is exactly one top-level JSX
 * element/fragment expression statement. If so it renders as-is; otherwise it
 * is Fragment-wrapped. Wrapping a lone root in `<>…</>` is a render no-op, so
 * the common case stays safe. This covers three failure modes at once:
 *   1. Separate-line multi-root (`<div/>\n<div/>`): two top-level JSX statements.
 *   2. Leading/trailing JSX comments (a `{...}` block holding only a comment,
 *      then `\n<div/>`), where the comment parses as an empty BlockStatement, so
 *      the body isn't a single JSX statement even though it's a valid Program.
 *      Unwrapped, that `{...}` is an object literal adjacent to JSX → SyntaxError
 *      as an expression, so the frame renders blank (issue #229). Wrapping makes
 *      it valid fragment children.
 *   3. Same-line multi-root (`<div/><div/>`) fails to parse as a Program because
 *      Babel sees the second `<` as a less-than operator; the catch handles it.
 */
export const wrapMultiRootJsx = (code: string): string => {
    const wrapped = `<>\n${code}\n</>`;
    let isSingleJsxRoot = false;
    let parsedAsProgram = false;
    try {
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function inspectTopLevelJsxPlugin({ types: t }: any) {
                    return {
                        visitor: {
                            Program(path: any) {
                                const body = path.node.body;
                                isSingleJsxRoot =
                                    body.length === 1 &&
                                    t.isExpressionStatement(body[0]) &&
                                    (t.isJSXElement(body[0].expression) ||
                                        t.isJSXFragment(body[0].expression));
                                path.stop();
                            }
                        }
                    };
                }
            ]
        });
        parsedAsProgram = true;
    } catch {
        // Program parse failed (e.g. same-line multi-root `<div/><div/>`).
        // Fall through to the wrap attempt below.
    }

    // A single JSX root already renders as an expression, so leave it untouched.
    if (parsedAsProgram && isSingleJsxRoot) return code;

    // Everything else (leading/trailing comments, 0 or 2+ roots, or source that
    // only parses as fragment children) renders correctly only when wrapped.
    // Verify the wrapped form parses before committing to it.
    try {
        runJsxPlugins(wrapped, { presets: ['react'] });
        return wrapped;
    } catch {
        return code;
    }
};

/**
 * Pure parse check that mirrors the canvas render path. `FrameBody` feeds
 * `injectElementIds(wrapMultiRootJsx(code))`, so we wrap identically here to
 * keep success/failure in agreement with what actually renders. Returns the
 * caught error on failure, `null` on success. Writes nothing to the
 * parse-error store; the root-level `useStateSourceValidation` hook owns that
 * lifecycle so a `parse` error is a pure function of the committed source.
 */
export const checkJsxParse = (code: string): unknown | null => {
    try {
        runJsxPlugins(wrapMultiRootJsx(code), { presets: ['react'] });
        return null;
    } catch (e) {
        return e;
    }
};

/**
 * Transforms code by injecting a data-element-id into every JSX element.
 * The ID is the start and end position of the node in the format "start:end".
 */
export const injectElementIds = (code: string, stateId: string): string => {
    type Edit = { pos: number; text: string };
    const edits: Edit[] = [];
    try {
        let elementIndex = 0;
        walkJsx(code, {
            JSXOpeningElement(path) {
                // Skip fragments
                if (astTypes.isJSXFragment(path.parent)) return;

                const id = `${stateId}-el-${elementIndex++}`;

                // Check if data-element-id already exists
                const hasId = path.node.attributes.some(
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    (attr: any) => astTypes.isJSXAttribute(attr) && attr.name?.name === 'data-element-id'
                );

                if (!hasId) {
                    const openingEnd = path.node.end;
                    if (typeof openingEnd !== 'number') return;
                    // Insert right before `>` or `/>` so trailing `{...props}` spreads
                    // cannot overwrite `data-element-id` (matching the prior `.attributes.push`).
                    const insertPos = path.node.selfClosing ? openingEnd - 2 : openingEnd - 1;
                    if (insertPos < 0) return;
                    edits.push({ pos: insertPos, text: ` data-element-id="${id}"` });
                }
            },
        });
    } catch {
        // Parse errors are owned by `useStateSourceValidation` (root-level),
        // not produced as a render-time side-effect here.
        return code;
    }
    if (edits.length === 0) return code;
    edits.sort((a, b) => b.pos - a.pos);
    let out = code;
    for (const e of edits) {
        out = out.substring(0, e.pos) + e.text + out.substring(e.pos);
    }
    return out;
};

export interface ExtractedProps {
    [key: string]: {
        value: any;
        type: 'string' | 'number' | 'boolean' | 'expression';
        start: number;
        end: number;
    }
}

export interface ElementInfo {
    name: string;
    props: ExtractedProps;
    start: number;
    end: number;
}

/**
 * Parses the code and extracts information about a specific element by its ID.
 */
export const getElementInfo = (code: string, targetId: string, stateId: string): ElementInfo | null => {
    if (!targetId) return null;

    let result: ElementInfo | null = null;

    try {
        let elementIndex = 0;
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function extractInfoPlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                // Skip fragments
                                if (t.isJSXFragment(path.parent)) return;

                                const start = path.node.start;
                                const end = path.node.end;
                                const currentId = `${stateId}-el-${elementIndex++}`;

                                if (currentId === targetId) {
                                    let name = 'Unknown';
                                    if (t.isJSXIdentifier(path.node.name)) {
                                        name = path.node.name.name;
                                    } else if (t.isJSXMemberExpression(path.node.name)) {
                                        name = `${path.node.name.object.name}.${path.node.name.property.name}`;
                                    }

                                    const props: ExtractedProps = {};

                                    path.node.attributes.forEach((attr: any) => {
                                        if (t.isJSXAttribute(attr)) {
                                            const propName = attr.name.name;

                                            if (t.isStringLiteral(attr.value)) {
                                                props[propName] = {
                                                    value: attr.value.value,
                                                    type: 'string',
                                                    start: attr.value.start,
                                                    end: attr.value.end
                                                };
                                            } else if (t.isJSXExpressionContainer(attr.value)) {
                                                const expr = attr.value.expression;
                                                if (t.isNumericLiteral(expr)) {
                                                    props[propName] = {
                                                        value: expr.value,
                                                        type: 'number',
                                                        start: expr.start,
                                                        end: expr.end
                                                    };
                                                } else if (t.isBooleanLiteral(expr)) {
                                                    props[propName] = {
                                                        value: expr.value,
                                                        type: 'boolean',
                                                        start: expr.start,
                                                        end: expr.end
                                                    };
                                                } else {
                                                    // Raw expression code
                                                    props[propName] = {
                                                        value: code.substring(expr.start, expr.end),
                                                        type: 'expression',
                                                        start: expr.start,
                                                        end: expr.end
                                                    };
                                                }
                                            } else if (attr.value === null) {
                                                // JSX boolean shorthand, e.g. <input disabled />
                                                props[propName] = {
                                                    value: true,
                                                    type: 'boolean',
                                                    start: attr.name.start,
                                                    end: attr.name.end
                                                };
                                            }
                                        }
                                    });

                                    result = { name, props, start, end };
                                }
                            }
                        }
                    };
                }
            ]
        });
    } catch {
        // Parse errors are surfaced by `useStateSourceValidation`, not here.
    }

    return result;
};

/**
 * Returns a new code string with a specific prop updated on a target element.
 * Pass `newValue = null` to remove the attribute (consumes one leading
 * whitespace char so the opening tag stays tidy). Returns null if nothing
 * changed, including the null-remove case when the attribute wasn't present.
 */
export const updateElementProp = (
    code: string,
    targetId: string,
    stateId: string,
    propName: string,
    newValue: any,
    valueType: 'string' | 'number' | 'boolean' | 'expression'
): string | null => {
    let newCode = code;
    let modified = false;

    try {
        let elementIndex = 0;
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function updatePropPlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                // Skip fragments
                                if (t.isJSXFragment(path.parent)) return;

                                const start = path.node.start;
                                const end = path.node.end;
                                const currentId = `${stateId}-el-${elementIndex++}`;

                                if (currentId === targetId) {
                                    // `children` is a JSX-syntactic prop: in source it lives
                                    // between the opening and closing tags, not as an
                                    // attribute. Writing it as an attribute (the default
                                    // branch below) produces `<Foo children={...}>existing</Foo>`,
                                    // where both forms coexist and the output is either
                                    // wrong or confusingly duplicated. Rewrite the children
                                    // span directly instead.
                                    if (propName === 'children') {
                                        const jsxElement = path.parent;
                                        if (t.isJSXElement(jsxElement)) {
                                            const openingEnd = path.node.end;
                                            const closingElement = jsxElement.closingElement;
                                            if (closingElement) {
                                                // `<Foo>…</Foo>`: replace everything between
                                                // the opening `>` and the `</Foo>`.
                                                newCode = code.substring(0, openingEnd)
                                                    + String(newValue)
                                                    + code.substring(closingElement.start);
                                            } else {
                                                // `<Foo />`: expand into opening + closing
                                                // form around the new children. Tag name is
                                                // copied verbatim from the opening element.
                                                const openingTagText = code.substring(path.node.start, openingEnd);
                                                const rebuiltOpening = openingTagText.replace(/\s*\/\s*>$/, '>');
                                                const tagName = String((path.node.name as any).name ?? '');
                                                newCode = code.substring(0, path.node.start)
                                                    + rebuiltOpening
                                                    + String(newValue)
                                                    + `</${tagName}>`
                                                    + code.substring(openingEnd);
                                            }
                                            modified = true;
                                            return;
                                        }
                                    }

                                    let foundAttr = false;

                                    for (let i = 0; i < path.node.attributes.length; i++) {
                                        const attr = path.node.attributes[i];
                                        if (t.isJSXAttribute(attr) && attr.name.name === propName) {
                                            foundAttr = true;

                                            if (newValue === null) {
                                                // Remove attribute outright. Consume one leading
                                                // whitespace char if present so the tag doesn't
                                                // end up with a double space.
                                                let attrStart = attr.start;
                                                const attrEnd = attr.end;
                                                if (attrStart > 0 && /\s/.test(code[attrStart - 1])) attrStart--;
                                                newCode = code.substring(0, attrStart) + code.substring(attrEnd);
                                                modified = true;
                                                break;
                                            }

                                            // Handle generating the new value string based on type
                                            let newValueStr = '';
                                            if (valueType === 'string') {
                                                newValueStr = `"${escapeJsxAttrValue(newValue)}"`;
                                            } else if (valueType === 'expression') {
                                                newValueStr = `{${newValue}}`;
                                            } else {
                                                // number or boolean
                                                newValueStr = `{${newValue}}`;
                                            }

                                            // Replace just the attribute part in the raw code
                                            if (attr.value === null) {
                                                // It was a shorthand boolean
                                                if (newValue === false || newValue === "false") {
                                                    // Remove attribute completely
                                                    newCode = code.substring(0, attr.start) + code.substring(attr.end);
                                                } else {
                                                    // Turn shorthand into explicit
                                                    newCode = code.substring(0, attr.end) + `={true}` + code.substring(attr.end);
                                                }
                                            } else {
                                                newCode = code.substring(0, attr.value.start) + newValueStr + code.substring(attr.value.end);
                                            }
                                            modified = true;
                                            break;
                                        }
                                    }

                                    // If attribute not found, we need to add it.
                                    // Null-clear on a missing attribute is a no-op.
                                    if (!foundAttr && newValue !== null) {
                                        // Insert right before the closing > or /> of the opening element
                                        const openingTagStr = code.substring(start, end);
                                        const insertPos = start + openingTagStr.lastIndexOf(openingTagStr.endsWith('/>') ? '/' : '>');

                                        let newValueStr = '';
                                        if (valueType === 'string') {
                                            newValueStr = `"${escapeJsxAttrValue(newValue)}"`;
                                        } else {
                                            newValueStr = `{${newValue}}`;
                                        }

                                        newCode = code.substring(0, insertPos) + ` ${propName}=${newValueStr}` + code.substring(insertPos);
                                        modified = true;
                                    }
                                }
                            }
                        }
                    };
                }
            ]
        });

        return modified ? newCode : null;
    } catch (e) {
        console.error('Failed to update element prop', e);
        return null;
    }
};

/**
 * Parses the code and finds the element ID of the deepest JSX element that encompasses the given character index.
 */
export const findElementAtPosition = (code: string, position: number, stateId: string): string | null => {
    let foundId: string | null = null;
    let fallbackId: string | null = null;

    // We want the deepest node that contains the position.
    // Since Babel visits top-down, the last node we visit that contains the position will be the deepest.
    try {
        let elementIndex = 0;
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function findNodePlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                // Skip fragments
                                if (t.isJSXFragment(path.parent)) return;

                                const start = path.node.start;
                                const end = path.node.end;

                                // The JSXOpeningElement represents just `<Button prop="x">`
                                // We often want to select the element if we click anywhere inside its tag OR its children 
                                // So we check the parent JSXElement bounds which encompasses `<Button>...children...</Button>`
                                const fullStart = path.parent.start;
                                const fullEnd = path.parent.end;

                                const currentId = `${stateId}-el-${elementIndex++}`;

                                // We keep track of the opening tag strictly
                                if (position >= start && position <= end) {
                                    foundId = currentId;
                                }
                                // But also track the general encompassment as a weak fallback
                                else if (position >= fullStart && position <= fullEnd) {
                                    fallbackId = currentId;
                                }
                            }
                        }
                    };
                }
            ]
        });
    } catch {
        // If code is currently invalid/typing, just ignore.
    }

    return foundId || fallbackId;
};

/**
 * Inserts a snippet of code as a child of the specified element ID.
 * If the target element is self-closing, it is converted to an open/close tag pair.
 */
export const insertChildElement = (
    code: string,
    targetId: string,
    stateId: string,
    snippet: string
): string | null => {
    // Foreign-content boundary. Two cleanups before splicing:
    //   1. Re-mint pids so clipboard/tray-app identity doesn't collide with
    //      existing elements in this project.
    //   2. Strip `data-transition`, because a transition record has a single
    //      carrier element (enforced by setTransitionAttribute), so a pasted
    //      copy must not claim to source the same transition as the original.
    //      The user can re-wire a transition to the copy explicitly.
    snippet = regeneratePidsInCode(snippet);
    snippet = removeMarker(snippet, 'data-transition');

    let newCode = code;
    let modified = false;

    try {
        let elementIndex = 0;
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function insertChildPlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                // Skip fragments
                                if (t.isJSXFragment(path.parent)) return;

                                const currentId = `${stateId}-el-${elementIndex++}`;

                                if (currentId === targetId) {
                                    const parentNode = path.parent;

                                    if (t.isJSXElement(parentNode)) {
                                        if (path.node.selfClosing) {
                                            // Convert self-closing to standard tag pair with snippet inside
                                            const start = path.node.start;
                                            const end = path.node.end;

                                            let nameStr = '';
                                            const namePath = path.node.name;
                                            if (t.isJSXIdentifier(namePath)) {
                                                nameStr = namePath.name;
                                            } else if (t.isJSXMemberExpression(namePath)) {
                                                nameStr = `${namePath.object.name}.${namePath.property.name}`;
                                            }

                                            const originalTag = code.substring(start, end);
                                            const tagWithoutSelfClose = originalTag.replace(/\/\s*>$/, '>');

                                            const replacement = `${tagWithoutSelfClose}\n  ${snippet}\n</${nameStr}>`;
                                            newCode = code.substring(0, start) + replacement + code.substring(end);
                                            modified = true;
                                        } else if (parentNode.closingElement) {
                                            // Has opening and closing tags, insert before the closing tag starts
                                            const insertPos = parentNode.closingElement.start;
                                            newCode = code.substring(0, insertPos) + `  ${snippet}\n` + code.substring(insertPos);
                                            modified = true;
                                        }
                                    }
                                }
                            }
                        }
                    };
                }
            ]
        });

        return modified ? ensurePersistentIds(newCode) : null;
    } catch (e) {
        console.error('Failed to insert child element', e);
        return null;
    }
};

export interface ElementTreeItem {
    id: string;
    name: string;
    children: ElementTreeItem[];
}

export const getTreeNode = (tree: ElementTreeItem[], elementId: string): ElementTreeItem | null => {
    for (const node of tree) {
        if (node.id === elementId) return node;
        const found = getTreeNode(node.children, elementId);
        if (found) return found;
    }
    return null;
};

// Returns the chain of element IDs from the outermost root down to elementId (inclusive).
// Returns [] if the element isn't in the tree.
export const getAncestorChain = (tree: ElementTreeItem[], elementId: string): string[] => {
    const walk = (nodes: ElementTreeItem[], path: string[]): string[] | null => {
        for (const node of nodes) {
            const next = [...path, node.id];
            if (node.id === elementId) return next;
            const found = walk(node.children, next);
            if (found) return found;
        }
        return null;
    };
    return walk(tree, []) ?? [];
};

export const getElementTree = (code: string, stateId: string): ElementTreeItem[] => {
    const tree: ElementTreeItem[] = [];
    const nodeToTreeItem = new WeakMap<object, ElementTreeItem>();
    try {
        let elementIndex = 0;
        // Wrap multi-root source so it parses and its N roots become top-level
        // tree items, matching the Fragment-wrapped render path. The wrapper
        // fragment is never visited (no JSXOpeningElement), so element indices
        // line up exactly with `injectElementIds(wrapMultiRootJsx(...))`.
        walkJsx(wrapMultiRootJsx(code), {
            JSXOpeningElement(path) {
                if (astTypes.isJSXFragment(path.parent)) return;

                const currentId = `${stateId}-el-${elementIndex++}`;
                let name = 'Unknown';
                if (astTypes.isJSXIdentifier(path.node.name)) {
                    name = path.node.name.name;
                } else if (astTypes.isJSXMemberExpression(path.node.name)) {
                    name = `${path.node.name.object.name}.${path.node.name.property.name}`;
                }

                const item: ElementTreeItem = { id: currentId, name, children: [] };
                if (path.parentPath?.node) {
                    nodeToTreeItem.set(path.parentPath.node, item);
                }

                let parentPath = path.parentPath?.parentPath ?? null;
                let appended = false;
                while (parentPath) {
                    const parentItem = astTypes.isJSXElement(parentPath.node)
                        ? nodeToTreeItem.get(parentPath.node)
                        : undefined;
                    if (parentItem) {
                        parentItem.children.push(item);
                        appended = true;
                        break;
                    }
                    parentPath = parentPath.parentPath;
                }

                if (!appended) {
                    tree.push(item);
                }
            },
        });
    } catch {
        // Parse errors are surfaced by `useStateSourceValidation`, not here.
    }
    return tree;
};

interface NodeBounds {
    start: number;
    end: number;
    selfClosing?: boolean;
    name?: string;
    closingStart?: number;
}

export const moveElement = (
    code: string,
    sourceId: string,
    targetId: string,
    position: 'before' | 'after' | 'inside',
    stateId: string
): string | null => {
    if (sourceId === targetId) return null;

    let sourceBounds: NodeBounds | null = null;
    let targetBounds: NodeBounds | null = null;

    try {
        let elementIndex = 0;
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function findBoundsPlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                if (t.isJSXFragment(path.parent)) return;
                                const currentId = `${stateId}-el-${elementIndex++}`;
                                if (currentId === sourceId || currentId === targetId) {
                                    const parentNode = path.parent;
                                    let nameStr = '';
                                    if (t.isJSXIdentifier(path.node.name)) {
                                        nameStr = path.node.name.name;
                                    } else if (t.isJSXMemberExpression(path.node.name)) {
                                        nameStr = `${path.node.name.object.name}.${path.node.name.property.name}`;
                                    }

                                    const bounds: NodeBounds = {
                                        start: parentNode.start,
                                        end: parentNode.end,
                                        selfClosing: path.node.selfClosing,
                                        name: nameStr,
                                        closingStart: parentNode.closingElement ? parentNode.closingElement.start : undefined
                                    };
                                    if (currentId === sourceId) sourceBounds = bounds;
                                    if (currentId === targetId) targetBounds = bounds;
                                }
                            }
                        }
                    };
                }
            ]
        });
    } catch (e) {
        console.error('Failed to parse for move', e);
        return null;
    }

    if (!sourceBounds || !targetBounds) return null;

    const strictSource = sourceBounds as NodeBounds;
    const strictTarget = targetBounds as NodeBounds;

    // Identify if target bounds enclose source bounds (parent dropped into child? Error out)
    if (strictSource.start <= strictTarget.start && strictSource.end >= strictTarget.end && position === 'inside') {
        return null;
    }

    const oldIndent = getLineIndent(code, strictSource.start);
    const sourceStr = code.substring(strictSource.start, strictSource.end);

    // Swallow leading same-line whitespace and one trailing newline so the source
    // line doesn't turn into a blank gap after the move (mirrors removeElement).
    let removeStart = strictSource.start;
    while (removeStart > 0 && (code[removeStart - 1] === ' ' || code[removeStart - 1] === '\t')) removeStart--;
    let removeEnd = strictSource.end;
    if (code[removeEnd] === '\n') removeEnd++;

    interface PlannedEdit { start: number; end: number; replacement: string; }
    const edits: PlannedEdit[] = [
        { start: removeStart, end: removeEnd, replacement: '' }
    ];

    if (position === 'before') {
        const targetIndent = getLineIndent(code, strictTarget.start);
        const reindented = reindentJsxBlock(sourceStr, oldIndent, targetIndent);
        edits.push({ start: strictTarget.start, end: strictTarget.start, replacement: `${reindented}\n${targetIndent}` });
    } else if (position === 'after') {
        const targetIndent = getLineIndent(code, strictTarget.start);
        const reindented = reindentJsxBlock(sourceStr, oldIndent, targetIndent);
        edits.push({ start: strictTarget.end, end: strictTarget.end, replacement: `\n${targetIndent}${reindented}` });
    } else if (position === 'inside') {
        const targetIndent = getLineIndent(code, strictTarget.start);
        const childIndent = targetIndent + '  ';
        const reindented = reindentJsxBlock(sourceStr, oldIndent, childIndent);
        if (strictTarget.selfClosing) {
            const originalTarget = code.substring(strictTarget.start, strictTarget.end);
            const tagWithoutSelfClose = originalTarget.replace(/\/\s*>$/, '>');
            const replacement = `${tagWithoutSelfClose}\n${childIndent}${reindented}\n${targetIndent}</${strictTarget.name}>`;
            edits.push({ start: strictTarget.start, end: strictTarget.end, replacement });
        } else if (strictTarget.closingStart !== undefined) {
            // Insert a fresh line right before the `</Tag>` line so the existing
            // closing-tag indent is preserved.
            const closingLineIndent = getLineIndent(code, strictTarget.closingStart);
            const lineStart = strictTarget.closingStart - closingLineIndent.length;
            edits.push({ start: lineStart, end: lineStart, replacement: `${childIndent}${reindented}\n` });
        }
    }

    edits.sort((a, b) => b.start === a.start ? (b.end - b.start) - (a.end - a.start) : b.start - a.start);

    let resultCode = code;
    for (const edit of edits) {
        resultCode = resultCode.substring(0, edit.start) + edit.replacement + resultCode.substring(edit.end);
    }

    return resultCode;
};

/**
 * Batch-moves a set of source elements to a drop target. Handles ID shifts
 * via markers (same pattern as the arrow-key multi-move in Canvas.tsx):
 * tag each source with `data-mvelsrc-{i}` and the target with `data-mveltarget`,
 * apply `moveElement` per source re-resolving IDs from markers each iteration,
 * then remap selection via the markers and strip them.
 *
 * Iteration order preserves relative document order of the sources around the
 * target:
 *  - 'before' : top-down (earliest source lands leftmost of the group)
 *  - 'after'  : bottom-up (sources stack after target in original order)
 *  - 'inside' : bottom-up (earliest source ends up as first child)
 *
 * Filters: dedupes; drops any source that is a descendant of another source
 * (redundant, since the ancestor carries the subtree); drops the target if present in
 * sources; returns null if the target is a descendant of any surviving source
 * (would orphan the target).
 */
export const moveElements = (
    code: string,
    sourceIds: string[],
    targetId: string,
    position: 'before' | 'after' | 'inside',
    stateId: string
): { code: string; selectedIds: string[] } | null => {
    if (sourceIds.length === 0) return null;

    const uniqueSources = Array.from(new Set(sourceIds)).filter(id => id !== targetId);
    if (uniqueSources.length === 0) return null;

    const tree = getElementTree(code, stateId);
    const sourceSet = new Set(uniqueSources);

    const filtered: string[] = [];
    for (const id of uniqueSources) {
        const chain = getAncestorChain(tree, id);
        const strictAncestors = chain.slice(0, -1);
        if (strictAncestors.some(anc => sourceSet.has(anc))) continue;
        filtered.push(id);
    }
    if (filtered.length === 0) return null;

    const targetChain = getAncestorChain(tree, targetId);
    const targetAncestors = targetChain.slice(0, -1);
    if (filtered.some(src => targetAncestors.includes(src))) return null;

    const idxOf = (id: string): number => {
        const m = /-el-(\d+)$/.exec(id);
        return m ? Number(m[1]) : -1;
    };
    const ordered = [...filtered].sort((a, b) => idxOf(a) - idxOf(b));

    const SRC_PREFIX = 'data-mvelsrc-';
    const TARGET_MARKER = 'data-mveltarget';

    let working: string = code;
    for (let i = 0; i < ordered.length; i++) {
        const next = addMarkerToElement(working, ordered[i], stateId, `${SRC_PREFIX}${i}`);
        if (next) working = next;
    }
    const targeted = addMarkerToElement(working, targetId, stateId, TARGET_MARKER);
    if (!targeted) {
        for (let i = 0; i < ordered.length; i++) working = removeMarker(working, `${SRC_PREFIX}${i}`);
        return null;
    }
    working = targeted;

    const indices = ordered.map((_, i) => i);
    const iteration = position === 'before' ? indices : indices.slice().reverse();

    for (const i of iteration) {
        const sourceCurrent = findMarkedElementId(working, stateId, `${SRC_PREFIX}${i}`);
        const targetCurrent = findMarkedElementId(working, stateId, TARGET_MARKER);
        if (!sourceCurrent || !targetCurrent) continue;
        if (sourceCurrent === targetCurrent) continue;
        const moved = moveElement(working, sourceCurrent, targetCurrent, position, stateId);
        if (moved) working = moved;
    }

    const selectedIds: string[] = [];
    for (let i = 0; i < ordered.length; i++) {
        const id = findMarkedElementId(working, stateId, `${SRC_PREFIX}${i}`);
        if (id) selectedIds.push(id);
        working = removeMarker(working, `${SRC_PREFIX}${i}`);
    }
    working = removeMarker(working, TARGET_MARKER);

    return { code: working, selectedIds };
};

const docOrderIdx = (id: string): number => {
    const m = /-el-(\d+)$/.exec(id);
    return m ? Number(m[1]) : -1;
};

/**
 * Returns the topmost selection: ids in `sourceIds` that don't have an
 * ancestor also in `sourceIds`. Mirrors the dedup pass in `moveElements` so
 * every multi-element drag flow (move, copy, canvas drop, cross-frame) sees
 * the same effective set.
 */
export const filterToTopmost = (
    code: string,
    sourceIds: string[],
    stateId: string,
): string[] => {
    if (sourceIds.length === 0) return [];
    const tree = getElementTree(code, stateId);
    const set = new Set(sourceIds);
    return sourceIds.filter(id => {
        const chain = getAncestorChain(tree, id);
        const strict = chain.slice(0, -1);
        return !strict.some(anc => set.has(anc));
    });
};

/**
 * Removes multiple elements in one pass. Iterating in descending document-
 * order index keeps each remaining id valid: removing index N only shifts
 * indices > N, which we've already processed.
 */
export const removeElements = (
    code: string,
    sourceIds: string[],
    stateId: string,
): string | null => {
    const ordered = [...sourceIds].sort((a, b) => docOrderIdx(b) - docOrderIdx(a));
    let working = code;
    for (const id of ordered) {
        const next = removeElement(working, id, stateId);
        if (next == null) return null;
        working = next;
    }
    return working;
};

/**
 * Splices a boolean marker attribute (`markerName="true"`) into a raw opening
 * tag string, immediately after the tag name. Mirrors where
 * `addMarkerToElement` inserts its marker, so `findMarkedElementId` resolves it
 * identically once the tag is part of the tree. Used to tag a freshly-built
 * wrapper before it's inserted (it isn't in `code` yet, so the Babel-based
 * `addMarkerToElement` can't reach it). Works for both JSX and Vue opening tags
 * since it's plain string surgery. Returns null if `openTag` doesn't start with
 * a recognizable `<Tag`.
 */
export const injectMarkerIntoOpenTag = (openTag: string, markerName: string): string | null => {
    const m = /^<\s*([A-Za-z][\w.-]*)/.exec(openTag);
    if (!m) return null;
    const insertAt = m[0].length;
    return openTag.slice(0, insertAt) + ` ${markerName}="true"` + openTag.slice(insertAt);
};

/**
 * Group: wraps the selected sibling elements in a new container. Composes the
 * same marker pattern as `moveElements`: element ids are traversal-ordered and
 * shift after every structural edit, so each step re-resolves live ids from
 * markers rather than caching them.
 *
 * `wrapperOpen` / `wrapperClose` are opaque tag strings (`<div>` / `</div>`,
 * `<div style={{ display: 'flex', gap: '8px' }}>` / `</div>`, `<Stack>` /
 * `</Stack>`). The op never parses them, which keeps "which component backs
 * Group" logic in the caller.
 *
 * The selected sources are captured, embedded into the wrapper, and inserted
 * just before the originals; then the originals are removed. Because the
 * wrapper's copies come first in document order, `ensurePersistentIds` remints
 * the duplicate pids on the originals (which are then deleted), so the
 * surviving children keep their original pids and the wrapper gets a fresh one.
 *
 * Returns the new code plus the wrapper's element id (for reselection), or null
 * when the selection is empty, not siblings (no shared parent), or a step
 * fails. Callers treat null as a no-op.
 */
export const wrapSiblingsInContainer = (
    code: string,
    selectedElementIds: string[],
    stateId: string,
    wrapperOpen: string,
    wrapperClose: string,
): { code: string; wrapperElementId: string } | null => {
    if (selectedElementIds.length === 0) return null;

    const unique = Array.from(new Set(selectedElementIds));
    const topmost = filterToTopmost(code, unique, stateId);
    if (topmost.length === 0) return null;

    // Siblings only: every survivor must share one parent. Top-level nodes map
    // to a ROOT sentinel; wrapping multiple roots into one container is valid
    // (the multi-root → single-root collapse).
    const tree = getElementTree(code, stateId);
    const ROOT = '__root__';
    const parentOf = (id: string): string => {
        const chain = getAncestorChain(tree, id);
        return chain.length >= 2 ? chain[chain.length - 2] : ROOT;
    };
    if (new Set(topmost.map(parentOf)).size !== 1) return null;

    const ordered = [...topmost].sort((a, b) => docOrderIdx(a) - docOrderIdx(b));

    // Capture each source's full text from the clean code (markers added below
    // never reach these copies), preserving each source's existing pid.
    const innerSources: string[] = [];
    for (const id of ordered) {
        const src = getElementSource(code, id, stateId);
        if (src == null) return null;
        innerSources.push(src);
    }

    const WRAP_MARKER = 'data-wrapgroup';
    const SRC_PREFIX = 'data-wrapsrc-';
    const markedOpen = injectMarkerIntoOpenTag(wrapperOpen, WRAP_MARKER);
    if (!markedOpen) return null;
    const wrapperSnippet = `${markedOpen}\n${innerSources.join('\n')}\n${wrapperClose}`;

    // 1. Mark each original so we can re-find it after the insert shifts ids.
    let working: string = code;
    for (let i = 0; i < ordered.length; i++) {
        const next = addMarkerToElement(working, ordered[i], stateId, `${SRC_PREFIX}${i}`);
        if (next) working = next;
    }

    // 2. Insert the populated wrapper just before the first original.
    const firstCurrent = findMarkedElementId(working, stateId, `${SRC_PREFIX}0`);
    if (!firstCurrent) return null;
    const inserted = insertSnippetAtPosition(working, firstCurrent, 'before', wrapperSnippet, stateId, { preservePids: true });
    if (!inserted) return null;
    working = inserted;

    // 3. Remove the originals (re-resolve their live ids from markers first).
    const liveIds: string[] = [];
    for (let i = 0; i < ordered.length; i++) {
        const id = findMarkedElementId(working, stateId, `${SRC_PREFIX}${i}`);
        if (id) liveIds.push(id);
    }
    const removed = removeElements(working, liveIds, stateId);
    if (!removed) return null;
    working = removed;

    // 4. Resolve the wrapper's live id before stripping its marker.
    const wrapperElementId = findMarkedElementId(working, stateId, WRAP_MARKER);
    working = removeMarker(working, WRAP_MARKER);
    if (!wrapperElementId) return null;

    return { code: working, wrapperElementId };
};

/**
 * Ungroup: lifts a container's direct children out into its parent at the
 * container's position, then removes the now-empty container. Inverse of
 * `wrapSiblingsInContainer`. Children are moved (pids preserved). Returns the
 * lifted children's element ids for reselection, or null when the target has no
 * children or a step fails.
 */
export const unwrapContainer = (
    code: string,
    containerElementId: string,
    stateId: string,
): { code: string; childElementIds: string[] } | null => {
    const tree = getElementTree(code, stateId);
    const findNode = (nodes: ElementTreeItem[], id: string): ElementTreeItem | null => {
        for (const n of nodes) {
            if (n.id === id) return n;
            const found = findNode(n.children, id);
            if (found) return found;
        }
        return null;
    };
    const container = findNode(tree, containerElementId);
    if (!container || container.children.length === 0) return null;
    const childIds = container.children.map(c => c.id);

    const CHILD_PREFIX = 'data-unwrap-';
    const CON_MARKER = 'data-unwrapcon';

    const cleanup = (c: string): string => {
        let out = removeMarker(c, CON_MARKER);
        for (let i = 0; i < childIds.length; i++) out = removeMarker(out, `${CHILD_PREFIX}${i}`);
        return out;
    };

    let working = code;
    for (let i = 0; i < childIds.length; i++) {
        const next = addMarkerToElement(working, childIds[i], stateId, `${CHILD_PREFIX}${i}`);
        if (next) working = next;
    }
    const conMarked = addMarkerToElement(working, containerElementId, stateId, CON_MARKER);
    if (!conMarked) return null;
    working = conMarked;

    // Move each child to just before the container, in order, so they keep their
    // sequence and land where the container was.
    for (let i = 0; i < childIds.length; i++) {
        const conCurrent = findMarkedElementId(working, stateId, CON_MARKER);
        const childCurrent = findMarkedElementId(working, stateId, `${CHILD_PREFIX}${i}`);
        if (!conCurrent || !childCurrent) continue;
        const moved = moveElement(working, childCurrent, conCurrent, 'before', stateId);
        if (moved) working = moved;
    }

    // Remove the now-empty container.
    const conFinal = findMarkedElementId(working, stateId, CON_MARKER);
    if (conFinal) {
        const removed = removeElement(working, conFinal, stateId);
        if (removed) working = removed;
    }

    const childElementIds: string[] = [];
    for (let i = 0; i < childIds.length; i++) {
        const id = findMarkedElementId(working, stateId, `${CHILD_PREFIX}${i}`);
        if (id) childElementIds.push(id);
    }
    working = cleanup(working);
    if (childElementIds.length === 0) return null;

    return { code: working, childElementIds };
};

/**
 * Inserts multiple snippets at a single drop slot, preserving their input
 * order in the result. 'before' / 'inside' iterate forward; 'after' iterates
 * in reverse so each snippet lands directly adjacent to the target while the
 * resulting sequence stays in original order. The target is tracked by pid
 * across iterations because 'before' inserts shift element-index counts.
 */
export const insertSnippetsAtPosition = (
    code: string,
    targetId: string,
    position: 'before' | 'after' | 'inside',
    snippets: string[],
    stateId: string,
    options?: { preservePids?: boolean },
): string | null => {
    if (snippets.length === 0) return code;
    const targetPid = getPidForElementId(code, targetId, stateId);
    if (!targetPid) return null;
    const ordered = position === 'after' ? [...snippets].reverse() : snippets;
    let working = code;
    for (const snippet of ordered) {
        const currentTargetId = getElementIdForPid(working, targetPid, stateId);
        if (!currentTargetId) return null;
        const next = insertSnippetAtPosition(working, currentTargetId, position, snippet, stateId, options);
        if (next == null) return null;
        working = next;
    }
    return working;
};

/** Returns the leading tabs/spaces on the line containing `pos`. */
export const getLineIndent = (code: string, pos: number): string => {
    let i = pos - 1;
    while (i >= 0 && code[i] !== '\n') i--;
    let j = i + 1;
    let indent = '';
    while (j < pos && (code[j] === ' ' || code[j] === '\t')) {
        indent += code[j];
        j++;
    }
    return indent;
};

/**
 * Re-indents a JSX source block extracted from position P1 to a new insertion
 * position P2. The first line of `text` is already stripped of its leading
 * whitespace (callers extract starting at the element's `<`), so it's emitted
 * as-is and the caller prepends the new indent. Continuation lines that share
 * the `oldIndent` prefix have it swapped for `newIndent`; lines shallower than
 * `oldIndent` are left untouched (best-effort for hand-weird code).
 */
export const reindentJsxBlock = (text: string, oldIndent: string, newIndent: string): string => {
    if (oldIndent === newIndent) return text;
    const lines = text.split('\n');
    return lines.map((line, i) => {
        if (i === 0) return line;
        if (oldIndent.length > 0 && line.startsWith(oldIndent)) return newIndent + line.slice(oldIndent.length);
        if (oldIndent.length === 0) return newIndent + line;
        return line;
    }).join('\n');
};

/**
 * Removes the element identified by `targetId` from the JSX source, preserving the rest verbatim.
 */
export const removeElement = (
    code: string,
    targetId: string,
    stateId: string
): string | null => {
    let bounds: { start: number; end: number } | null = null;
    try {
        let elementIndex = 0;
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function removeElementPlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                if (t.isJSXFragment(path.parent)) return;
                                const currentId = `${stateId}-el-${elementIndex++}`;
                                if (currentId !== targetId) return;
                                const parent = path.parent;
                                bounds = { start: parent.start, end: parent.end };
                            }
                        }
                    };
                }
            ]
        });
    } catch (e) {
        console.error('Failed to parse for remove', e);
        return null;
    }
    if (!bounds) return null;
    const b = bounds as { start: number; end: number };
    // Also swallow leading whitespace on the same line so we don't leave a stray indent.
    let start = b.start;
    while (start > 0 && (code[start - 1] === ' ' || code[start - 1] === '\t')) start--;
    // And a single trailing newline if present.
    let end = b.end;
    if (code[end] === '\n') end++;
    return code.substring(0, start) + code.substring(end);
};

/**
 * Returns the full JSX source (including children and closing tag) of the element identified by `targetId`.
 */
export const getElementSource = (
    code: string,
    targetId: string,
    stateId: string
): string | null => {
    let result: string | null = null;
    try {
        let elementIndex = 0;
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function extractSourcePlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                if (t.isJSXFragment(path.parent)) return;
                                const currentId = `${stateId}-el-${elementIndex++}`;
                                if (currentId !== targetId) return;
                                const parent = path.parent;
                                result = code.substring(parent.start, parent.end);
                            }
                        }
                    };
                }
            ]
        });
    } catch (e) {
        console.error('Failed to extract element source', e);
    }
    return result;
};

/**
 * Changes a plain-HTML element's tag name in place (e.g. `<p>` → `<h1>`), the
 * primitive behind the Text role switcher. Parses with Babel only to locate the
 * opening (and closing) tag-name tokens, then string-splices, so attributes,
 * children, `data-pid`, and formatting all survive untouched.
 *
 * Only operates on lowercase JSX identifiers (plain HTML). Returns null for
 * components (capitalized names or member expressions such as `Foo.Root`) and
 * for an invalid `newTagName`. The Vue mirror is `vueAstUtils.changeElementTag`.
 */
export const changeElementTag = (
    code: string,
    targetId: string,
    stateId: string,
    newTagName: string
): string | null => {
    // Guard the replacement so we never splice arbitrary text into source.
    if (!/^[a-z][a-z0-9-]*$/.test(newTagName)) return null;

    type TagBounds = {
        openStart: number;
        openEnd: number;
        closeStart?: number;
        closeEnd?: number;
    };
    let bounds: TagBounds | null = null;
    try {
        let elementIndex = 0;
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function findTagPlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                if (t.isJSXFragment(path.parent)) return;
                                const currentId = `${stateId}-el-${elementIndex++}`;
                                if (currentId !== targetId) return;
                                // Tag-swap applies to plain HTML only.
                                // Components (PascalCase) and member expressions
                                // (Foo.Root) express role via props rather than
                                // the JSX tag.
                                if (!t.isJSXIdentifier(path.node.name)) return;
                                if (/^[A-Z]/.test(path.node.name.name)) return;
                                const closing = path.parent.closingElement;
                                bounds = {
                                    openStart: path.node.name.start,
                                    openEnd: path.node.name.end,
                                    closeStart: closing ? closing.name.start : undefined,
                                    closeEnd: closing ? closing.name.end : undefined,
                                };
                            }
                        }
                    };
                }
            ]
        });
    } catch (e) {
        console.error('Failed to parse for tag change', e);
        return null;
    }

    if (!bounds) return null;
    const b = bounds as TagBounds;
    // Splice right-to-left (closing first) so the opening offsets stay valid.
    let out = code;
    if (b.closeStart !== undefined && b.closeEnd !== undefined) {
        out = out.slice(0, b.closeStart) + newTagName + out.slice(b.closeEnd);
    }
    out = out.slice(0, b.openStart) + newTagName + out.slice(b.openEnd);
    return out;
};

/**
 * Escapes a value for a JSX attribute *string literal*.
 *
 * A JSX attribute string decodes HTML entities and does NOT honour backslash
 * escapes — `\"` inside one is a literal backslash followed by a quote, which
 * ends the attribute early. This is not hypothetical for a class list: a
 * Tailwind arbitrary value carries quotes (`before:content-['"']`), and Babel
 * hands us the *decoded* value, so writing it back raw breaks the tag.
 *
 * `&` is escaped only when it actually starts an entity. Escaping every `&`
 * would rewrite `[&>*]:mt-2` — a Tailwind arbitrary variant, and by far the
 * commonest `&` in a class list — as `[&amp;>*]:mt-2` on every switch, churning
 * source that was correct. Vue's `escapeAttrValue` makes the same choice by
 * escaping only the quote.
 */
const escapeJsxAttrValue = (value: string): string =>
    value.replace(/&(?=[a-zA-Z#][a-zA-Z0-9]{0,31};)/g, '&amp;').replace(/"/g, '&quot;');

/** Reads a JSX object literal as `key -> value source`, or null when it is not
 *  one we can edit (a spread, a computed key, a non-literal). Mirrors
 *  `getStyleObjectEntries`, which asks the same question of a real element. */
const objectExpressionEntries = (t: any, expr: any, src: string): StylePropMap | null => {
    if (!t.isObjectExpression(expr)) return null;
    const entries: StylePropMap = {};
    for (const prop of expr.properties) {
        if (!t.isObjectProperty(prop) || prop.computed) return null;
        let key: string | null = null;
        if (t.isIdentifier(prop.key)) key = prop.key.name;
        else if (t.isStringLiteral(prop.key)) key = prop.key.value;
        if (!key) return null;
        entries[key] = src.slice(prop.value.start, prop.value.end);
    }
    return entries;
};

/**
 * Classifies one JSX attribute into the framework-neutral `SnippetAttr` shape.
 *
 * The classification mirrors `getElementInfo` above, attribute for attribute,
 * because `matchTextStyle` compares a parsed snippet against a parsed element
 * and the two have to agree about what a value is. In particular a string
 * literal inside an expression container (`size={'lg'}`) is an *expression*
 * here, exactly as `getElementInfo` reports it — Vue's parser unwraps the
 * equivalent `:size="'lg'"` because Vue's own `getElementInfo` does, and each
 * side mirroring itself is what keeps them comparable.
 */
const classifyJsxAttr = (t: any, a: any, src: string): SnippetAttr => {
    if (!t.isJSXAttribute(a)) {
        return {
            name: null,
            kind: 'spread',
            source: src.slice(a.start, a.end),
            value: { kind: 'none' },
            literalText: null,
            styleProps: null,
        };
    }
    const name = src.slice(a.name.start, a.name.end);
    const base = {
        name,
        kind: 'prop' as const,
        source: src.slice(a.start, a.end),
        styleProps: null as StylePropMap | null,
    };
    if (a.value === null) {
        return { ...base, value: { kind: 'none' }, literalText: null };
    }
    if (t.isStringLiteral(a.value)) {
        return {
            ...base,
            value: { kind: 'literal', value: a.value.value },
            literalText: a.value.value,
        };
    }
    if (t.isJSXExpressionContainer(a.value)) {
        const expr = a.value.expression;
        if (t.isNumericLiteral(expr) || t.isBooleanLiteral(expr)) {
            return { ...base, value: { kind: 'literal', value: expr.value }, literalText: String(expr.value) };
        }
        const code = src.slice(expr.start, expr.end);
        // `literalText` is the decoded string where there is one, so a class list
        // written as `className={"a b"}` still tokenises — and never tokenises
        // into the quote characters, which would splice invalid JSX back out.
        const literalText = t.isStringLiteral(expr) ? expr.value : null;
        const styleProps = isStyleAttr(name) ? objectExpressionEntries(t, expr, src) : null;
        return { ...base, value: { kind: 'expression', code }, literalText, styleProps };
    }
    return { ...base, value: { kind: 'expression', code: src.slice(a.value.start, a.value.end) }, literalText: null };
};

/** Snippets are stable strings and the panel re-reads them on every render, so
 *  the parse is memoised by content. */
const snippetOpeningCache = new Map<string, SnippetOpening | null>();

/**
 * Parses a text-style snippet's root opening element. The React half of
 * `textRoles.SnippetParser`; `vueAstUtils.parseVueSnippetOpening` is the other.
 *
 * Per-attribute rather than one raw string, so the class list can be merged
 * token-wise and the inline style property-wise while everything else is written
 * back verbatim. Returns null when the snippet does not open with a JSX element
 * — which is also what a snippet authored for Vue does here, since `:size` is
 * not a valid JSX attribute name.
 */
export const parseSnippetOpening = (snippet: string): SnippetOpening | null => {
    const cached = snippetOpeningCache.get(snippet);
    if (cached !== undefined) return cached;
    const src = snippet.trim();
    let found: SnippetOpening | null = null;
    try {
        runJsxPlugins(src, {
            presets: ['react'],
            plugins: [
                function findOpening({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                if (found) return; // root element only
                                if (t.isJSXFragment(path.parent)) return;
                                found = {
                                    tagName: src.slice(path.node.name.start, path.node.name.end),
                                    attrs: path.node.attributes.map((a: any) => classifyJsxAttr(t, a, src)),
                                };
                            },
                        },
                    };
                },
            ],
        });
    } catch (e) {
        console.error('Failed to parse text-style snippet', e);
        found = null;
    }
    snippetOpeningCache.set(snippet, found);
    return found;
};

/**
 * Re-styles a text element to a declared text style: writes the style's tag and
 * attributes onto the element, keeping its text. The Vue mirror is
 * `vueAstUtils.applyTextStyle`.
 *
 * It merges rather than replaces. The element's own work — `onClick`, `id`,
 * `data-pid`, `data-transition`, spreads, and any class the style does not claim
 * — survives in place, and `governance` (`textRoles.textStyleGovernance`) is
 * what says which attributes and class tokens belong to the type scale and may
 * therefore be cleared. Replacing the whole attribute list instead loses the
 * colour class on a Tailwind design system, where type and colour share one
 * attribute, and loses `data-transition` silently, which unwires a prototype
 * link with no error anywhere (issue #306).
 *
 * The tag is taken from the style only when the element already wears the scale
 * — a plain text tag, or a declared style's root tag. A `<div>` carrying a type
 * class keeps being a `<div>`, so re-styling a table cell does not turn it
 * inline.
 *
 * `class` and `style` are bags and merge per token and per property; every other
 * governed prop is replaced whole. Governing `style` whole would delete the
 * padding and border-radius the panel's own CSS editors wrote into that same
 * attribute, which is the `data-transition` loss above one attribute over.
 *
 * Declines (returns null) when the style carries class tokens and the element's
 * class list is an expression, matching `updateElementClassName` — and likewise
 * when it sets inline styles and the element's `style` is not a literal object.
 * A style with no class tokens applies over `className={cn(…)}` fine, because
 * nothing needs splicing. `textRoles.textStyleProblem` answers the same question
 * ahead of the click so the panel can disable the row and say why; this is the
 * backstop, not the message.
 *
 * Parses with Babel only to locate spans, then string-splices, so the formatting
 * of every untouched attribute is preserved byte-for-byte.
 */
export const applyTextStyle = (
    code: string,
    targetId: string,
    stateId: string,
    opening: SnippetOpening,
    governance: TextStyleGovernance,
): string | null => {
    const { tagName } = opening;
    // Guard the replacement so we never splice arbitrary text into source.
    if (!/^[A-Za-z][\w.-]*$/.test(tagName)) return null;

    const snippetTokens = snippetClassTokens(opening);
    const snippetStyle = snippetStyleProps(opening);
    const snippetHasStyle = Object.keys(snippetStyle).length > 0;
    // A spread is never written onto the user's element: it names no fixed
    // attribute, and inserting one would import a binding from the snippet's
    // scope that does not exist in theirs.
    const snippetAttrs = opening.attrs.filter(
        a => a.kind !== 'spread' && !(a.name && (isClassAttr(a.name) || isStyleAttr(a.name))),
    );

    type Edit = { start: number; end: number; text: string };
    let edits: Edit[] | null = null;
    let declined = false;
    try {
        let elementIndex = 0;
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function findElement({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                if (t.isJSXFragment(path.parent)) return;
                                const currentId = `${stateId}-el-${elementIndex++}`;
                                if (currentId !== targetId) return;

                                const currentTag = code.slice(path.node.name.start, path.node.name.end);
                                const nextTag = adoptsStyleTag(currentTag, governance)
                                    ? tagName
                                    : currentTag;
                                const out: Edit[] = [];
                                let classSeen = false;
                                let styleSeen = false;

                                for (const attr of path.node.attributes) {
                                    const name = t.isJSXAttribute(attr)
                                        ? code.slice(attr.name.start, attr.name.end)
                                        : null;
                                    if (name && isClassAttr(name)) {
                                        classSeen = true;
                                        if (snippetTokens.length === 0) continue;
                                        if (attr.value && !t.isStringLiteral(attr.value)) {
                                            declined = true;
                                            return;
                                        }
                                        const merged = mergeStyleClassList(
                                            attr.value ? attr.value.value : '',
                                            snippetTokens,
                                            governance.classTokens,
                                        );
                                        out.push({
                                            start: attr.start,
                                            end: attr.end,
                                            text: `${name}="${escapeJsxAttrValue(merged)}"`,
                                        });
                                        continue;
                                    }
                                    // Inline style is a bag, so it merges per
                                    // property rather than being replaced whole:
                                    // the padding and border-radius the panel's
                                    // own CSS editors wrote live in here too.
                                    if (name && isStyleAttr(name)) {
                                        styleSeen = true;
                                        if (!snippetHasStyle) continue;
                                        const existing = t.isJSXExpressionContainer(attr.value)
                                            ? objectExpressionEntries(t, attr.value.expression, code)
                                            : null;
                                        if (!existing) {
                                            declined = true;
                                            return;
                                        }
                                        const merged = mergeStyleProps(
                                            existing,
                                            snippetStyle,
                                            governance.styleProps,
                                        );
                                        out.push({
                                            start: attr.start,
                                            end: attr.end,
                                            text: `style={{ ${merged
                                                .map(([k, v]) => `${formatStyleKey(k)}: ${v}`)
                                                .join(', ')} }}`,
                                        });
                                        continue;
                                    }
                                    // The outgoing style's own props, and only
                                    // those. Take the whitespace in front of the
                                    // attribute with it so no gap is left.
                                    if (name && governance.propNames.has(name)) {
                                        let ws = attr.start;
                                        while (ws > 0 && /\s/.test(code[ws - 1])) ws--;
                                        out.push({ start: ws, end: attr.end, text: '' });
                                    }
                                }

                                // The incoming style's attributes go in last,
                                // just before the closing `>`, because JSX is
                                // last-wins: inserted after the tag name they
                                // would sit before an existing `{...props}`,
                                // which would then override the style the user
                                // just picked. `updateElementProp` anchors here
                                // for the same reason. Nothing they collide with
                                // can survive to that position — every prop the
                                // snippet sets is governed, so the element's copy
                                // was already removed above.
                                const inserted = [
                                    ...(classSeen || snippetTokens.length === 0
                                        ? []
                                        : [`className="${escapeJsxAttrValue(snippetTokens.join(' '))}"`]),
                                    ...(styleSeen || !snippetHasStyle
                                        ? []
                                        : [`style={{ ${Object.entries(snippetStyle)
                                              .map(([k, v]) => `${formatStyleKey(k)}: ${v}`)
                                              .join(', ')} }}`]),
                                    ...snippetAttrs.map(a => a.source),
                                ];
                                // The rename is its own edit now that the insert
                                // has moved away from the tag name.
                                if (nextTag !== currentTag) {
                                    out.push({
                                        start: path.node.name.start,
                                        end: path.node.name.end,
                                        text: nextTag,
                                    });
                                }
                                if (inserted.length > 0) {
                                    const openSrc = code.slice(path.node.start, path.node.end);
                                    const insertPos =
                                        path.node.start +
                                        openSrc.lastIndexOf(openSrc.endsWith('/>') ? '/' : '>');
                                    const lead = /\s/.test(code[insertPos - 1]) ? '' : ' ';
                                    out.push({
                                        start: insertPos,
                                        end: insertPos,
                                        text: lead + inserted.join(' ') + (openSrc.endsWith('/>') ? ' ' : ''),
                                    });
                                }

                                const closing = path.parent.closingElement;
                                if (closing && nextTag !== currentTag) {
                                    out.push({
                                        start: closing.name.start,
                                        end: closing.name.end,
                                        text: nextTag,
                                    });
                                }
                                edits = out;
                            },
                        },
                    };
                },
            ],
        });
    } catch (e) {
        console.error('Failed to parse for text-style apply', e);
        return null;
    }

    if (declined || !edits) return null;
    // Apply right-to-left so earlier offsets stay valid.
    let out = code;
    for (const e of (edits as Edit[]).slice().sort((a, b) => b.start - a.start)) {
        out = out.slice(0, e.start) + e.text + out.slice(e.end);
    }
    return out;
};

/**
 * Injects a boolean-style attribute (e.g. `data-dragging="true"`) onto a specific element.
 * Used during drag to give the source element a stable identity across subsequent moves.
 * Uses Babel only to locate the tag-name position, then edits the source string directly
 * so JSX is preserved (the `react` preset would otherwise compile it to React.createElement).
 */
export const addMarkerToElement = (
    code: string,
    targetId: string,
    stateId: string,
    markerName: string
): string | null => {
    let insertPos: number | null = null;
    let alreadyPresent = false;
    try {
        let elementIndex = 0;
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function addMarkerPlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                if (t.isJSXFragment(path.parent)) return;
                                const currentId = `${stateId}-el-${elementIndex++}`;
                                if (currentId !== targetId) return;

                                const hasMarker = path.node.attributes.some(
                                    (attr: any) => t.isJSXAttribute(attr) && attr.name.name === markerName
                                );
                                if (hasMarker) {
                                    alreadyPresent = true;
                                    return;
                                }
                                // Insert the marker attribute immediately after the tag name.
                                insertPos = path.node.name.end;
                            }
                        }
                    };
                }
            ]
        });
    } catch (e) {
        console.error('Failed to add marker', e);
        return null;
    }
    if (alreadyPresent) return code;
    if (insertPos == null) return null;
    return code.substring(0, insertPos) + ` ${markerName}="true"` + code.substring(insertPos);
};

/**
 * Traverses `code` and returns the current `${stateId}-el-N` ID of the element carrying `markerName`.
 * The marker travels with the element across moves, so callers can re-resolve the live source ID.
 */
export const findMarkedElementId = (
    code: string,
    stateId: string,
    markerName: string
): string | null => {
    let found: string | null = null;
    try {
        let elementIndex = 0;
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function findMarkerPlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                if (t.isJSXFragment(path.parent)) return;
                                const currentId = `${stateId}-el-${elementIndex++}`;
                                if (found) return;
                                const hasMarker = path.node.attributes.some(
                                    (attr: any) => t.isJSXAttribute(attr) && attr.name.name === markerName
                                );
                                if (hasMarker) found = currentId;
                            }
                        }
                    };
                }
            ]
        });
    } catch {
        // invalid intermediate code; the caller will skip this frame
    }
    return found;
};

/**
 * Strips every occurrence of the given marker attribute from `code`, preserving JSX.
 * Consumes one character of leading whitespace so we don't leave a stray double-space
 * between adjacent attributes.
 */
export const removeMarker = (code: string, markerName: string): string => {
    const spans: Array<{ start: number; end: number }> = [];
    try {
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function removeMarkerPlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXAttribute(path: any) {
                                if (!t.isJSXIdentifier(path.node.name)) return;
                                if (path.node.name.name !== markerName) return;
                                let start = path.node.start;
                                const end = path.node.end;
                                if (start > 0 && /\s/.test(code[start - 1])) start--;
                                spans.push({ start, end });
                            }
                        }
                    };
                }
            ]
        });
    } catch (e) {
        console.error('Failed to remove marker', e);
        return code;
    }
    spans.sort((a, b) => b.start - a.start);
    let result = code;
    for (const s of spans) {
        result = result.substring(0, s.start) + result.substring(s.end);
    }
    return result;
};

/**
 * Produces fully-prepared frame code from a snippet that is about to replace
 * a frame's entire content (empty-target drops, paste-into-empty, etc.). Runs
 * the same prep chain `insertSnippetAtPosition` applies internally (pid regen
 * unless preserving, `data-transition` strip, persistent-id backfill), so
 * the four empty-target commit sites stay in lockstep.
 */
export const prepareFreshFrameCode = (
    snippet: string,
    options?: { preservePids?: boolean }
): string => {
    let out = snippet;
    if (!options?.preservePids) {
        out = regeneratePidsInCode(out);
    }
    out = removeMarker(out, 'data-transition');
    return ensurePersistentIds(out);
};

/**
 * Inserts a JSX snippet relative to the target element.
 * - `before` / `after`: inserts as a sibling immediately before or after the target.
 * - `inside`: inserts as the last child; self-closing targets are expanded to an open/close pair.
 *
 * `preservePids` (default false) keeps the snippet's existing `data-pid`s instead
 * of regenerating them. Set true when the snippet was extracted from another
 * state in a cross-frame move; preserving the pid keeps comments and selection
 * remap pointing at the same logical element. The `data-transition` strip
 * always runs; cross-frame moves intentionally sever transitions (the
 * transition row references the original `fromStateId`, which is now stale).
 */
export const insertSnippetAtPosition = (
    code: string,
    targetId: string,
    position: 'before' | 'after' | 'inside',
    snippet: string,
    stateId: string,
    options?: { preservePids?: boolean }
): string | null => {
    // Foreign-content boundary; see note in insertChildElement.
    if (!options?.preservePids) {
        snippet = regeneratePidsInCode(snippet);
    }
    snippet = removeMarker(snippet, 'data-transition');

    let targetBounds: NodeBounds | null = null;

    try {
        let elementIndex = 0;
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function findTargetPlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                if (t.isJSXFragment(path.parent)) return;
                                const currentId = `${stateId}-el-${elementIndex++}`;
                                if (currentId !== targetId) return;

                                const parentNode = path.parent;
                                let nameStr = '';
                                if (t.isJSXIdentifier(path.node.name)) {
                                    nameStr = path.node.name.name;
                                } else if (t.isJSXMemberExpression(path.node.name)) {
                                    nameStr = `${path.node.name.object.name}.${path.node.name.property.name}`;
                                }

                                targetBounds = {
                                    start: parentNode.start,
                                    end: parentNode.end,
                                    selfClosing: path.node.selfClosing,
                                    name: nameStr,
                                    closingStart: parentNode.closingElement ? parentNode.closingElement.start : undefined,
                                };
                            }
                        }
                    };
                }
            ]
        });
    } catch (e) {
        console.error('Failed to parse for insert', e);
        return null;
    }

    if (!targetBounds) return null;
    const t = targetBounds as NodeBounds;

    let result: string | null = null;
    if (position === 'before') {
        result = code.substring(0, t.start) + snippet + '\n  ' + code.substring(t.start);
    } else if (position === 'after') {
        result = code.substring(0, t.end) + '\n  ' + snippet + code.substring(t.end);
    } else if (t.selfClosing) {
        const originalTag = code.substring(t.start, t.end);
        const tagWithoutSelfClose = originalTag.replace(/\/\s*>$/, '>');
        const replacement = `${tagWithoutSelfClose}\n  ${snippet}\n</${t.name}>`;
        result = code.substring(0, t.start) + replacement + code.substring(t.end);
    } else if (t.closingStart !== undefined) {
        result = code.substring(0, t.closingStart) + `  ${snippet}\n` + code.substring(t.closingStart);
    }
    return result ? ensurePersistentIds(result) : null;
};

export interface TextChildInfo {
    text: string;
    start: number;
    end: number;
}

/**
 * Returns the editable text of an element whose JSX children are purely JSXText.
 * Returns null if the target is self-closing, has no children, or contains
 * anything other than text (nested elements, expression containers, etc.).
 */
export const getElementText = (
    code: string,
    targetId: string,
    stateId: string
): TextChildInfo | null => {
    let result: TextChildInfo | null = null;
    try {
        let elementIndex = 0;
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function getTextPlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                if (t.isJSXFragment(path.parent)) return;
                                const currentId = `${stateId}-el-${elementIndex++}`;
                                if (currentId !== targetId) return;

                                const parent = path.parent;
                                if (!t.isJSXElement(parent)) return;
                                if (path.node.selfClosing) return;

                                const children = parent.children || [];
                                if (children.length === 0) return;
                                const allText = children.every((c: any) => t.isJSXText(c));
                                if (!allText) return;

                                const first = children[0];
                                const last = children[children.length - 1];
                                const text = children.map((c: any) => c.value).join('');
                                result = { text, start: first.start, end: last.end };
                            }
                        }
                    };
                }
            ]
        });
    } catch (e) {
        console.error('Failed to read element text', e);
    }
    return result;
};

/**
 * Replaces the JSXText children of the target element with `newText`.
 * Rejects text containing characters that would break the surrounding JSX
 * (`<`, `{`, `}`); callers should validate or escape upstream.
 */
export const updateElementText = (
    code: string,
    targetId: string,
    stateId: string,
    newText: string
): string | null => {
    if (/[<{}]/.test(newText)) {
        console.warn('updateElementText: refusing text with JSX-unsafe characters');
        return null;
    }
    const info = getElementText(code, targetId, stateId);
    if (!info) return null;
    return code.substring(0, info.start) + newText + code.substring(info.end);
};

export type TextOccurrenceKind = 'jsxText' | 'attrString' | 'objectPropString';

export interface TextOccurrence {
    text: string;
    start: number;
    end: number;
    kind: TextOccurrenceKind;
    sourceOrder: number;
}

/**
 * Returns every user-editable string literal found within the JSX subtree
 * rooted at the element identified by `rootElementId`. Covers:
 *   - JSXText children (whitespace-only runs are skipped to match React rendering)
 *   - String-valued JSX attributes (label, title, placeholder, ...)
 *   - StringLiteral values of ObjectProperty nodes inside JSXExpressionContainer
 *     (e.g. items={[{ title: "Placed" }]}).
 *
 * Occurrences are returned in source order, which is assumed to match the DOM
 * render order produced by the design system for the same subtree.
 *
 * `text` is the decoded string (what React renders, and what callers match
 * against the DOM); `start`/`end` index the raw source and are safe to splice.
 */
export const findTextOccurrencesInSubtree = (
    code: string,
    rootElementId: string,
    stateId: string,
): TextOccurrence[] => {
    let rootStart: number | null = null;
    let rootEnd: number | null = null;
    try {
        let elementIndex = 0;
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function findRootPlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                if (t.isJSXFragment(path.parent)) return;
                                const currentId = `${stateId}-el-${elementIndex++}`;
                                if (currentId !== rootElementId) return;
                                const parent = path.parent;
                                if (!t.isJSXElement(parent)) return;
                                rootStart = parent.start;
                                rootEnd = parent.end;
                            },
                        },
                    };
                },
            ],
        });
    } catch (e) {
        console.error('findTextOccurrencesInSubtree: failed to locate root', e);
        return [];
    }
    if (rootStart == null || rootEnd == null) return [];

    const occurrences: Array<Omit<TextOccurrence, 'sourceOrder'>> = [];
    const inRoot = (node: any) =>
        node && typeof node.start === 'number' && typeof node.end === 'number'
        && node.start >= rootStart! && node.end <= rootEnd!;

    try {
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function collectPlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXText(path: any) {
                                const node = path.node;
                                if (!inRoot(node)) return;
                                // `node.value` is decoded (`&amp;` → `&`), while `node.start/end`
                                // index the raw source. Mixing the two truncates the replacement
                                // span mid-entity: editing `Verify &amp; send` used to write
                                // `Send nowsend`. Derive `text` from the decoded value (it's what
                                // React renders, and callers match it against DOM text) but derive
                                // `start`/`end` from the raw source.
                                const decoded: string = node.value ?? '';
                                // Mirror React's whitespace handling: if the text contains a newline,
                                // React trims whitespace-and-newline runs at both edges. A text that
                                // is only whitespace-with-newlines renders to nothing at all.
                                const trimmed = decoded.replace(/^[ \t]*\n\s*/, '').replace(/\s*\n[ \t]*$/, '');
                                if (trimmed.length === 0) return;
                                if (!/\S/.test(trimmed)) return;
                                const rawSource: string = node.extra?.raw ?? code.slice(node.start, node.end);
                                const rawTrimmed = rawSource.replace(/^[ \t]*\n\s*/, '').replace(/\s*\n[ \t]*$/, '');
                                const offset = rawSource.indexOf(rawTrimmed);
                                if (offset < 0) return;
                                const start = node.start + offset;
                                const end = start + rawTrimmed.length;
                                occurrences.push({ text: trimmed, start, end, kind: 'jsxText' });
                            },
                            JSXAttribute(path: any) {
                                const node = path.node;
                                if (!inRoot(node)) return;
                                if (node.name?.name === 'data-element-id') return;
                                const value = node.value;
                                if (!value || !t.isStringLiteral(value)) return;
                                const rawQuote = value.extra?.raw?.[0];
                                if (rawQuote !== '"') return;
                                const start = value.start + 1;
                                const end = value.end - 1;
                                occurrences.push({ text: value.value, start, end, kind: 'attrString' });
                            },
                            ObjectProperty(path: any) {
                                const node = path.node;
                                if (!inRoot(node)) return;
                                // Only interested when we're somewhere inside a JSXExpressionContainer
                                // in the subtree (i.e. an object literal passed as a prop).
                                let ancestor = path.parentPath;
                                let insideExpr = false;
                                while (ancestor) {
                                    if (t.isJSXExpressionContainer(ancestor.node)) { insideExpr = true; break; }
                                    if (t.isJSXElement(ancestor.node) && ancestor.node.start === rootStart) break;
                                    ancestor = ancestor.parentPath;
                                }
                                if (!insideExpr) return;
                                const value = node.value;
                                if (!value || !t.isStringLiteral(value)) return;
                                const rawQuote = value.extra?.raw?.[0];
                                if (rawQuote !== '"') return;
                                const start = value.start + 1;
                                const end = value.end - 1;
                                occurrences.push({ text: value.value, start, end, kind: 'objectPropString' });
                            },
                        },
                    };
                },
            ],
        });
    } catch (e) {
        console.error('findTextOccurrencesInSubtree: failed to collect', e);
        return [];
    }

    occurrences.sort((a, b) => a.start - b.start);
    return occurrences.map((o, i) => ({ ...o, sourceOrder: i }));
};

/**
 * Replace a single text occurrence (identified by its source range) with `newText`.
 * Validates and escapes per `kind`. Returns null if the new text is unsafe for that kind.
 */
export const updateTextOccurrence = (
    code: string,
    start: number,
    end: number,
    newText: string,
    kind: TextOccurrenceKind,
): string | null => {
    let replacement: string;
    if (kind === 'jsxText') {
        if (/[<>{}]/.test(newText)) {
            console.warn('updateTextOccurrence: refusing JSXText with unsafe characters');
            return null;
        }
        replacement = newText;
    } else {
        if (/[\n\r]/.test(newText)) {
            console.warn('updateTextOccurrence: refusing attr/object string with newline');
            return null;
        }
        replacement = newText.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    }
    return code.slice(0, start) + replacement + code.slice(end);
};

/**
 * Returns the `data-pid` of the first (outermost) JSX element in `code`.
 * Assumes `ensurePersistentIds` has already run.
 */
export const getOutermostPid = (code: string): string | null => {
    let found: string | null = null;
    try {
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function findOutermost({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                if (found) return;
                                if (t.isJSXFragment(path.parent)) return;
                                for (const attr of path.node.attributes) {
                                    if (
                                        t.isJSXAttribute(attr) &&
                                        attr.name.name === 'data-pid' &&
                                        attr.value && t.isStringLiteral(attr.value)
                                    ) {
                                        found = attr.value.value;
                                        return;
                                    }
                                }
                            }
                        }
                    };
                }
            ]
        });
    } catch {
        // ignore
    }
    return found;
};

// Plain HTML elements that are interactive triggers by nature.
const INTERACTIVE_HTML_TAGS = new Set([
    'button', 'a', 'input', 'select', 'textarea', 'summary', 'label',
]);
// Component names that are conventionally clickable triggers. Matched
// case-insensitively against the JSX tag name.
const INTERACTIVE_COMPONENT_RE = /(?:^|[A-Z])(?:button|link|menuitem|anchor|pressable|chip|tab)$/i;
// Filler words stripped from a transition label before matching it against
// element text: command verbs and articles/prepositions that carry no signal.
const TRIGGER_LABEL_STOPWORDS = new Set([
    'click', 'tap', 'press', 'select', 'choose', 'open', 'close', 'submit',
    'go', 'goes', 'then', 'the', 'and', 'for', 'your', 'our', 'this', 'that',
    'with', 'from', 'into', 'view', 'see', 'here', 'button', 'link',
]);

// Tokenize a transition label into meaningful lowercase terms (len >= 3, minus
// stopwords) used to score which interactive element it most likely triggers.
const labelTokens = (label: string | undefined): string[] => {
    if (!label) return [];
    return label
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .split(' ')
        .filter((w) => w.length >= 3 && !TRIGGER_LABEL_STOPWORDS.has(w));
};

interface TriggerCandidate { pid: string; text: string }

/**
 * Returns the `data-pid` of the element a transition should most plausibly be
 * wired to. Resolution order:
 *   1. If `label` is given, the interactive element whose visible text best
 *      matches the label's terms. Label "Click \"New issue\"" picks the
 *      `<Button>New issue</Button>` rather than the first nav link.
 *   2. Otherwise the first interactive element: a `<button>`, `<a>` or form
 *      control, a component named like a button or link, or anything carrying
 *      `onClick`, `onSubmit`, `href` or `role="button"`.
 *   3. Otherwise the outermost element.
 * This keeps `data-transition` off the root wrapper, where a click anywhere in
 * the frame would fire the transition, and onto the control the user activates.
 * Assumes `ensurePersistentIds` has already run.
 */
export const getTriggerPid = (code: string, label?: string): string | null => {
    let outermost: string | null = null;
    const candidates: TriggerCandidate[] = [];
    const pidOf = (node: any, t: any): string | null => {
        for (const attr of node.attributes) {
            if (
                t.isJSXAttribute(attr) &&
                attr.name.name === 'data-pid' &&
                attr.value && t.isStringLiteral(attr.value)
            ) {
                return attr.value.value;
            }
        }
        return null;
    };
    try {
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function findTrigger({ types: t }: any) {
                    return {
                        visitor: {
                            JSXElement(path: any) {
                                const opening = path.node.openingElement;
                                const pid = pidOf(opening, t);
                                if (!pid) return;
                                if (!outermost) outermost = pid;
                                // Tag-name signal.
                                const nameNode = opening.name;
                                const tagName = t.isJSXIdentifier(nameNode) ? nameNode.name : '';
                                const tagInteractive =
                                    INTERACTIVE_HTML_TAGS.has(tagName) ||
                                    INTERACTIVE_COMPONENT_RE.test(tagName);
                                const attrInteractive = opening.attributes.some((attr: any) => {
                                    if (!t.isJSXAttribute(attr)) return false;
                                    const an = attr.name.name;
                                    if (an === 'onClick' || an === 'onSubmit' || an === 'href') return true;
                                    if (
                                        an === 'role' &&
                                        attr.value && t.isStringLiteral(attr.value) &&
                                        attr.value.value === 'button'
                                    ) return true;
                                    return false;
                                });
                                if (!tagInteractive && !attrInteractive) return;
                                // Collect visible text of this element's subtree.
                                const text = path.node.children
                                    .filter((c: any) => t.isJSXText(c))
                                    .map((c: any) => c.value)
                                    .join(' ')
                                    .toLowerCase();
                                candidates.push({ pid, text });
                            }
                        }
                    };
                }
            ]
        });
    } catch {
        // ignore
    }
    if (candidates.length === 0) return outermost;
    const tokens = labelTokens(label);
    if (tokens.length > 0) {
        let best: TriggerCandidate | null = null;
        let bestScore = 0;
        for (const cand of candidates) {
            const score = tokens.reduce((n, tok) => (cand.text.includes(tok) ? n + 1 : n), 0);
            // `>=` so that on a tie the last matching control wins: action CTAs
            // ("New issue", "Delete") sit after nav chrome that often shares the
            // domain noun (a "Issues" nav link also matches the token "issue").
            if (score > 0 && score >= bestScore) {
                bestScore = score;
                best = cand;
            }
        }
        if (best) return best.pid;
    }
    return candidates[0].pid;
};

/**
 * Parse every `data-transition="<id>"` attribute in `code`, returning the
 * data-pid of the element carrying it and the transition id. Skips elements
 * without a data-pid.
 */
export const parseTransitionProps = (code: string): Array<{ pid: string; transitionId: string }> => {
    const out: Array<{ pid: string; transitionId: string }> = [];
    try {
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function collect({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                if (t.isJSXFragment(path.parent)) return;
                                let pid: string | null = null;
                                let transitionId: string | null = null;
                                for (const attr of path.node.attributes) {
                                    if (!t.isJSXAttribute(attr)) continue;
                                    if (attr.name.name === 'data-pid' && attr.value && t.isStringLiteral(attr.value)) {
                                        pid = attr.value.value;
                                    } else if (attr.name.name === 'data-transition' && attr.value && t.isStringLiteral(attr.value)) {
                                        transitionId = attr.value.value;
                                    }
                                }
                                if (pid && transitionId) out.push({ pid, transitionId });
                            }
                        }
                    };
                }
            ]
        });
    } catch {
        // ignore
    }
    return out;
};

/**
 * Add, update, or remove a string-valued attribute on the element identified by
 * `pid` (data-pid). Pass `newValue = null` to remove the attribute. Returns the
 * new code string, or null if nothing changed.
 */
export const updateElementPropByPid = (
    code: string,
    pid: string,
    propName: string,
    newValue: string | null,
): string | null => {
    let newCode: string | null = null;
    try {
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function updatePlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                if (t.isJSXFragment(path.parent)) return;
                                let thisPid: string | null = null;
                                let existingAttr: any = null;
                                for (const attr of path.node.attributes) {
                                    if (!t.isJSXAttribute(attr)) continue;
                                    if (attr.name.name === 'data-pid' && attr.value && t.isStringLiteral(attr.value)) {
                                        thisPid = attr.value.value;
                                    }
                                    if (attr.name.name === propName) existingAttr = attr;
                                }
                                if (thisPid !== pid) return;

                                if (existingAttr) {
                                    if (newValue === null) {
                                        // Remove attribute (consume one leading whitespace char if present).
                                        let start = existingAttr.start;
                                        const end = existingAttr.end;
                                        if (start > 0 && /\s/.test(code[start - 1])) start--;
                                        newCode = code.substring(0, start) + code.substring(end);
                                    } else {
                                        const quoted = `"${escapeJsxAttrValue(String(newValue))}"`;
                                        if (existingAttr.value && t.isStringLiteral(existingAttr.value)) {
                                            newCode = code.substring(0, existingAttr.value.start) + quoted + code.substring(existingAttr.value.end);
                                        } else {
                                            newCode = code.substring(0, existingAttr.start) + `${propName}=${quoted}` + code.substring(existingAttr.end);
                                        }
                                    }
                                } else {
                                    if (newValue === null) return;
                                    const nameEnd = path.node.name.end;
                                    if (typeof nameEnd !== 'number') return;
                                    const quoted = `"${escapeJsxAttrValue(String(newValue))}"`;
                                    newCode = code.substring(0, nameEnd) + ` ${propName}=${quoted}` + code.substring(nameEnd);
                                }
                            }
                        }
                    };
                }
            ]
        });
    } catch (e) {
        console.error('updateElementPropByPid failed', e);
        return null;
    }
    return newCode;
};

const STYLE_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const formatStyleKey = (key: string): string =>
    STYLE_IDENT_RE.test(key) ? key : `'${key.replace(/'/g, "\\'")}'`;
const formatStyleValue = (value: string): string =>
    `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/**
 * Reads the `style={{ ... }}` object on a target JSX element and returns its
 * entries as a map of styleKey -> value source text. Returns an empty object
 * when the element has no `style` attribute, and null when `style` is present
 * but not a plain object literal (e.g. `style={someExpr}`, spread properties,
 * computed keys).
 */
export const getStyleObjectEntries = (
    code: string,
    targetId: string,
    stateId: string,
): Record<string, string> | null => {
    let result: Record<string, string> | null | 'unparseable' = null;

    try {
        let elementIndex = 0;
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function readStylePlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                if (t.isJSXFragment(path.parent)) return;
                                const currentId = `${stateId}-el-${elementIndex++}`;
                                if (currentId !== targetId) return;

                                const styleAttr = path.node.attributes.find(
                                    (a: any) => t.isJSXAttribute(a) && a.name.name === 'style',
                                );
                                if (!styleAttr) { result = {}; return; }
                                if (!t.isJSXExpressionContainer(styleAttr.value)) {
                                    result = 'unparseable';
                                    return;
                                }
                                const expr = styleAttr.value.expression;
                                if (!t.isObjectExpression(expr)) {
                                    result = 'unparseable';
                                    return;
                                }
                                const entries: Record<string, string> = {};
                                for (const prop of expr.properties) {
                                    if (!t.isObjectProperty(prop) || prop.computed) {
                                        result = 'unparseable';
                                        return;
                                    }
                                    let keyName: string | null = null;
                                    if (t.isIdentifier(prop.key)) keyName = prop.key.name;
                                    else if (t.isStringLiteral(prop.key)) keyName = prop.key.value;
                                    if (!keyName) { result = 'unparseable'; return; }
                                    entries[keyName] = code.substring(prop.value.start, prop.value.end);
                                }
                                result = entries;
                            },
                        },
                    };
                },
            ],
        });
    } catch (e) {
        console.error('Failed to read style entries', e);
        return null;
    }

    if (result === 'unparseable') return null;
    return result;
};

/**
 * Merge or remove a single key inside the `style={{...}}` object of a target
 * JSX element. Pass `newValue = null` to remove the key. Adds a new `style`
 * attribute if the element doesn't have one. Returns null if `style` exists
 * but isn't a plain object literal, or if no modification was made.
 */
export const updateStyleObjectProperty = (
    code: string,
    targetId: string,
    stateId: string,
    styleKey: string,
    newValue: string | null,
): string | null => {
    let newCode: string | null = null;

    try {
        let elementIndex = 0;
        runJsxPlugins(code, {
            presets: ['react'],
            plugins: [
                function updateStylePlugin({ types: t }: any) {
                    return {
                        visitor: {
                            JSXOpeningElement(path: any) {
                                if (t.isJSXFragment(path.parent)) return;
                                const currentId = `${stateId}-el-${elementIndex++}`;
                                if (currentId !== targetId) return;

                                const openStart = path.node.start;
                                const openEnd = path.node.end;

                                const styleAttr = path.node.attributes.find(
                                    (a: any) => t.isJSXAttribute(a) && a.name.name === 'style',
                                );

                                if (!styleAttr) {
                                    if (newValue === null) return;
                                    const openingTagStr = code.substring(openStart, openEnd);
                                    const insertPos =
                                        openStart +
                                        openingTagStr.lastIndexOf(
                                            openingTagStr.endsWith('/>') ? '/' : '>',
                                        );
                                    const ins = ` style={{ ${formatStyleKey(styleKey)}: ${formatStyleValue(newValue)} }}`;
                                    newCode = code.substring(0, insertPos) + ins + code.substring(insertPos);
                                    return;
                                }

                                if (!t.isJSXExpressionContainer(styleAttr.value)) return;
                                const expr = styleAttr.value.expression;
                                if (!t.isObjectExpression(expr)) return;

                                const propsOut: string[] = [];
                                let found = false;
                                for (const prop of expr.properties) {
                                    if (!t.isObjectProperty(prop) || prop.computed) return;
                                    let keyName: string | null = null;
                                    let keySrc = '';
                                    if (t.isIdentifier(prop.key)) {
                                        keyName = prop.key.name;
                                        keySrc = code.substring(prop.key.start, prop.key.end);
                                    } else if (t.isStringLiteral(prop.key)) {
                                        keyName = prop.key.value;
                                        keySrc = code.substring(prop.key.start, prop.key.end);
                                    } else {
                                        return;
                                    }
                                    if (keyName === styleKey) {
                                        found = true;
                                        if (newValue === null) continue;
                                        propsOut.push(`${keySrc}: ${formatStyleValue(newValue)}`);
                                    } else {
                                        const valSrc = code.substring(prop.value.start, prop.value.end);
                                        propsOut.push(`${keySrc}: ${valSrc}`);
                                    }
                                }
                                if (!found && newValue !== null) {
                                    propsOut.push(`${formatStyleKey(styleKey)}: ${formatStyleValue(newValue)}`);
                                }

                                const objSrc = propsOut.length === 0 ? '{}' : `{ ${propsOut.join(', ')} }`;
                                newCode = code.substring(0, expr.start) + objSrc + code.substring(expr.end);
                            },
                        },
                    };
                },
            ],
        });
    } catch (e) {
        console.error('Failed to update style property', e);
        return null;
    }

    return newCode;
};

/**
 * Walk the AST collecting names introduced by `var/let/const`, function /
 * class declarations, imports, and function parameters (including
 * destructured ones). Same conservative permissiveness as the daemon's
 * `collectLocalDeclarations` in `scripts/validate-state.ts`: we would rather
 * skip a real ban hit on a user-shadowed identifier than reject valid
 * code.
 */
const collectBanLocals = (ast: any): Set<string> => {
    const locals = new Set<string>();
    const addFromTarget = (t: any) => {
        if (!t) return;
        if (t.type === 'Identifier') { locals.add(t.name); return; }
        if (t.type === 'ObjectPattern') {
            for (const p of t.properties ?? []) {
                if (p.type === 'ObjectProperty' || p.type === 'Property') addFromTarget(p.value);
                else if (p.type === 'RestElement') addFromTarget(p.argument);
            }
            return;
        }
        if (t.type === 'ArrayPattern') {
            for (const el of t.elements ?? []) addFromTarget(el);
            return;
        }
        if (t.type === 'AssignmentPattern') addFromTarget(t.left);
        else if (t.type === 'RestElement') addFromTarget(t.argument);
    };
    const visit = (node: any) => {
        if (!node || typeof node !== 'object' || typeof node.type !== 'string') return;
        switch (node.type) {
            case 'VariableDeclarator':
                addFromTarget(node.id);
                break;
            case 'FunctionDeclaration':
            case 'ClassDeclaration':
            case 'FunctionExpression':
            case 'ClassExpression':
                if (node.id?.type === 'Identifier') locals.add(node.id.name);
                break;
            case 'ImportDeclaration':
                for (const s of node.specifiers ?? []) {
                    if (s.local?.type === 'Identifier') locals.add(s.local.name);
                }
                break;
        }
        if (Array.isArray(node.params)) for (const p of node.params) addFromTarget(p);
        for (const key of Object.keys(node)) {
            if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue;
            const child = (node as any)[key];
            if (Array.isArray(child)) for (const c of child) visit(c);
            else if (child && typeof child === 'object' && typeof child.type === 'string') visit(child);
        }
    };
    visit(ast);
    return locals;
};

interface BannedHit {
    name: string;
    line: number | null;
    column: number | null;
}

const collectBannedReferences = (ast: any, locals: ReadonlySet<string>): BannedHit[] => {
    const hits: BannedHit[] = [];
    const visit = (node: any, parent: any) => {
        if (!node || typeof node !== 'object' || typeof node.type !== 'string') return;
        if (node.type === 'CallExpression' && node.callee?.type === 'Import') {
            hits.push({
                name: 'import',
                line: node.loc?.start?.line ?? null,
                column: node.loc?.start?.column != null ? node.loc.start.column + 1 : null,
            });
        }
        if (node.type === 'MemberExpression') {
            const o = node.object;
            const p = node.property;
            if (o?.type === 'Identifier' && p?.type === 'Identifier' && !node.computed) {
                for (const pattern of BANNED_MEMBER_PATTERNS) {
                    if (pattern.object === o.name && pattern.property === p.name) {
                        hits.push({
                            name: `${o.name}.${p.name}`,
                            line: node.loc?.start?.line ?? null,
                            column: node.loc?.start?.column != null ? node.loc.start.column + 1 : null,
                        });
                        break;
                    }
                }
            }
        }
        if (node.type === 'Identifier') {
            const name = node.name as string;
            if (BANNED_GLOBALS.has(name) && !locals.has(name)) {
                const isPropName =
                    parent?.type === 'MemberExpression' &&
                    parent.property === node && !parent.computed;
                const isObjKey =
                    (parent?.type === 'ObjectProperty' || parent?.type === 'Property') &&
                    parent.key === node && !parent.computed;
                const isBindingDecl =
                    (parent?.type === 'VariableDeclarator' && parent.id === node) ||
                    (parent?.type === 'FunctionDeclaration' && parent.id === node) ||
                    (parent?.type === 'ClassDeclaration' && parent.id === node) ||
                    (parent?.type === 'FunctionExpression' && parent.id === node) ||
                    (parent?.type === 'ClassExpression' && parent.id === node) ||
                    (parent?.type === 'AssignmentPattern' && parent.left === node);
                if (!isPropName && !isObjKey && !isBindingDecl) {
                    hits.push({
                        name,
                        line: node.loc?.start?.line ?? null,
                        column: node.loc?.start?.column != null ? node.loc.start.column + 1 : null,
                    });
                }
            }
        }
        for (const key of Object.keys(node)) {
            if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue;
            const child = (node as any)[key];
            if (Array.isArray(child)) for (const c of child) visit(c, node);
            else if (child && typeof child === 'object' && typeof child.type === 'string') visit(child, node);
        }
    };
    visit(ast, null);
    return hits;
};

/**
 * Editor-side ban check. Returns `true` when the code is clean, or when it
 * fails to parse, in which case the Babel transform path will surface a parse
 * error elsewhere. Writes a banned-identifier error to the
 * `parseErrorStore` when it finds a violation, so the editor banner and
 * iframe gate both pick it up. Cheap parse-only; safe to call on every
 * keystroke after the user pauses.
 */
export const validateStateJsx = (stateId: string, code: string): boolean => {
    let ast: any;
    try {
        // Wrap in an arrow so a bare `<div />` parses without a top-level
        // expression-statement error, the same trick the daemon validator uses.
        // `wrapMultiRootJsx` first normalizes 2+ top-level elements into a
        // Fragment so the ban walker runs on multi-root source instead of
        // failing open.
        const wrapped = `(() => (${wrapMultiRootJsx(code)}))`;
        ast = parseJsxCached(wrapped);
    } catch {
        // Parse failed. `ensurePersistentIds` will have already set a
        // parse-class error, and the ban check is moot when the code
        // can't be eval'd at all. Don't overwrite.
        return true;
    }
    const locals = collectBanLocals(ast);
    const hits = collectBannedReferences(ast, locals);
    if (hits.length === 0) {
        // Only clear if the existing error is a previous ban, so that
        // genuine parse errors set by other code paths stay intact.
        const existing = getParseError(stateId);
        if (existing?.kind === 'banned-identifier') clearParseError(stateId);
        return true;
    }
    const first = hits[0];
    setBannedIdentifierError(stateId, first.name, first.line, first.column);
    return false;
};

/**
 * Replace an element's `className` string.
 *
 * Returns null when `className` is an expression: `className={cn("a", b &&
 * "c")}`, a template literal, or anything other than a plain string.
 * `updateElementProp` would overwrite that with a string literal and destroy the
 * conditional logic, and there is no safe way to merge a utility edit into an
 * expression, so the panel shows its edit-in-code notice instead.
 *
 * Passing `null` removes the attribute entirely, which is what an empty class
 * list should leave behind rather than `className=""`.
 */
export const updateElementClassName = (
    code: string,
    targetId: string,
    stateId: string,
    next: string | null
): string | null => {
    const info = getElementInfo(code, targetId, stateId);
    if (!info) return null;
    const existing = info.props?.className;
    if (existing !== undefined && existing.type !== 'string') return null;
    const trimmed = next?.trim() ?? '';
    return updateElementProp(code, targetId, stateId, 'className', trimmed === '' ? null : trimmed, 'string');
};
