// External clipboard paste preparation and synchronous security validation
// for JSX / Vue markup and inspector expressions.
//
// Red-Team Amendments #1 & #2:
// - Uses native ClipboardEvent / forwarded IFRAME_PASTE_EVENT (no Permissions Policy).
// - Runs synchronous parse + BANNED_GLOBALS validation BEFORE calling
//   updateStateCode / addFrame so malicious markup or Expr props never hit the
//   600ms debounce window.

import { parseExpression } from '@babel/parser';
import { parse as vueParse } from '@vue/compiler-dom';
import { parseJsxCached } from './jsxParser';
import {
    wrapMultiRootJsx,
    validateStateJsx,
    prepareFreshFrameCode,
} from './astUtils';
import {
    validateVueTemplate,
    prepareFreshFrameCode as vuePrepareFreshFrameCode,
} from './vueAstUtils';
import { getParseError, clearParseError } from './parseErrorStore';

/**
 * Custom window event dispatched by `IframeStateFrame` when a native `paste`
 * event fires inside a nested state iframe. `Canvas.tsx` handles text markup
 * pastes and `useImageDrop.ts` handles image file pastes from this event.
 */
export const IFRAME_PASTE_EVENT = 'statecraft:iframe-paste';

export interface IframePasteDetail {
    text: string;
    files: File[];
}

export type IframePasteEvent = CustomEvent<IframePasteDetail>;

/**
 * Custom window event dispatched synchronously by `IframeStateFrame` when a
 * native `copy` event fires inside a nested state iframe, allowing `Canvas.tsx`
 * to write the selected element markup into the iframe's `ClipboardEvent`.
 */
export const IFRAME_COPY_EVENT = 'statecraft:iframe-copy';

export interface IframeCopyDetail {
    setText: (text: string) => void;
}

export type IframeCopyEvent = CustomEvent<IframeCopyDetail>;

export type PrepareExternalPasteResult =
    | { ok: true; code: string }
    | {
        ok: false;
        reason: 'empty' | 'not-markup' | 'syntax' | 'banned-identifier';
        message: string;
    };

const SCRATCH_VALIDATE_ID = '__external_paste_validate__';
const ELEMENT_NODE_TYPE = 1; // @vue/compiler-dom NodeTypes.ELEMENT

/** Strip internal canvas/editor attributes that should never be imported from clipboard. */
function stripInternalMarkers(code: string): string {
    return code
        .replace(/\s+data-element-id=(?:"[^"]*"|'[^']*')/g, '')
        .replace(/\s+data-transition=(?:"[^"]*"|'[^']*')/g, '');
}

/** Auto-unwrap a top-level `<template>...</template>` SFC wrapper for Vue pastes. */
function unwrapVueTemplate(code: string): string {
    const trimmed = code.trim();
    const match = /^<template\s*>([\s\S]*)<\/template>$/i.exec(trimmed);
    if (!match) return trimmed;
    const inner = match[1].trim();
    return inner || trimmed;
}

/** Check whether a Babel AST from `(() => (<wrapped>))` actually contains JSX markup. */
function astHasJsxElement(ast: ReturnType<typeof parseJsxCached>): boolean {
    const stmt = ast.program.body[0];
    if (!stmt || stmt.type !== 'ExpressionStatement') return false;
    const fn = stmt.expression;
    if (fn.type !== 'ArrowFunctionExpression') return false;
    const body = fn.body;
    if (body.type === 'JSXElement') return true;
    if (body.type === 'JSXFragment') {
        return body.children.some((c) => c.type === 'JSXElement' || c.type === 'JSXFragment');
    }
    return false;
}

/**
 * Synchronous parse + BANNED_GLOBALS validation (mirroring `editorTools.ts`).
 * Fails closed on syntax errors, non-markup plain text, and banned identifiers.
 */
export function validateMarkupSecurity(
    code: string,
    framework: 'react' | 'vue',
): { ok: true } | { ok: false; kind: 'empty' | 'not-markup' | 'syntax' | 'banned-identifier'; error: string } {
    const trimmed = code.trim();
    if (!trimmed) {
        return { ok: false, kind: 'empty', error: 'Empty code.' };
    }
    if (!trimmed.includes('<')) {
        return { ok: false, kind: 'not-markup', error: 'Text does not contain markup.' };
    }

    if (framework === 'vue') {
        let hasElement = false;
        try {
            const ast = vueParse(trimmed, { comments: false });
            hasElement = ast.children.some((node) => node.type === ELEMENT_NODE_TYPE);
        } catch (err) {
            return {
                ok: false,
                kind: 'syntax',
                error: err instanceof Error ? err.message : String(err),
            };
        }
        if (!hasElement) {
            return { ok: false, kind: 'not-markup', error: 'Text does not contain Vue template elements.' };
        }
        validateVueTemplate(SCRATCH_VALIDATE_ID, trimmed);
    } else {
        let ast: ReturnType<typeof parseJsxCached>;
        try {
            ast = parseJsxCached(`(() => (${wrapMultiRootJsx(trimmed)}))`);
        } catch (err) {
            return {
                ok: false,
                kind: 'syntax',
                error: err instanceof Error ? err.message : String(err),
            };
        }
        if (!astHasJsxElement(ast)) {
            return { ok: false, kind: 'not-markup', error: 'Text does not contain JSX elements.' };
        }
        validateStateJsx(SCRATCH_VALIDATE_ID, trimmed);
    }

    const err = getParseError(SCRATCH_VALIDATE_ID);
    clearParseError(SCRATCH_VALIDATE_ID);
    if (err && err.kind === 'banned-identifier') {
        return { ok: false, kind: 'banned-identifier', error: err.message };
    }
    return { ok: true };
}

/**
 * Synchronous parse + BANNED_GLOBALS validation for a single expression prop
 * (used by `+ Add prop` when the user chooses the `Expr` type).
 */
export function validateJsxExpression(
    expr: string,
    framework: 'react' | 'vue',
): { ok: true } | { ok: false; error: string } {
    const trimmed = expr.trim();
    if (!trimmed) {
        return { ok: false, error: 'Expression cannot be empty.' };
    }
    if (framework === 'vue') {
        try {
            parseExpression(trimmed, { plugins: ['typescript'] });
        } catch (err) {
            return {
                ok: false,
                error: `Invalid expression: ${err instanceof Error ? err.message : String(err)}`,
            };
        }
    }
    const synthetic =
        framework === 'vue'
            ? `<div :data-expr="${trimmed.replace(/"/g, '&quot;')}" />`
            : `<div data-expr={${trimmed}} />`;
    const result = validateMarkupSecurity(synthetic, framework);
    if (!result.ok) {
        return {
            ok: false,
            error:
                result.kind === 'banned-identifier'
                    ? `Disallowed identifier: ${result.error}`
                    : `Invalid expression: ${result.error}`,
        };
    }
    return { ok: true };
}

function collectPids(code: string): Set<string> {
    const pids = new Set<string>();
    const re = /\bdata-pid="([^"]+)"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(code)) !== null) {
        pids.add(m[1]);
    }
    return pids;
}

/**
 * Clean, validate, and prepare external clipboard text for insertion into a
 * frame or spawning as a new canvas frame.
 */
export function prepareExternalPaste(
    rawText: string,
    options: { framework: 'react' | 'vue'; existingCode?: string },
): PrepareExternalPasteResult {
    const trimmed = rawText.trim();
    if (!trimmed) {
        return { ok: false, reason: 'empty', message: 'Clipboard is empty.' };
    }

    const unwrapped = options.framework === 'vue' ? unwrapVueTemplate(trimmed) : trimmed;
    const cleaned = stripInternalMarkers(unwrapped).trim();

    const validation = validateMarkupSecurity(cleaned, options.framework);
    if (!validation.ok) {
        if (validation.kind === 'banned-identifier') {
            return {
                ok: false,
                reason: 'banned-identifier',
                message: `Blocked unsafe code: ${validation.error}`,
            };
        }
        if (validation.kind === 'syntax') {
            return {
                ok: false,
                reason: 'syntax',
                message: `Pasted text is not valid ${options.framework === 'vue' ? 'Vue template' : 'JSX'}.`,
            };
        }
        return {
            ok: false,
            reason: 'not-markup',
            message: `Clipboard text is not valid ${options.framework === 'vue' ? 'Vue' : 'JSX'} markup.`,
        };
    }

    const normalized =
        options.framework === 'react' ? wrapMultiRootJsx(cleaned) : cleaned;
    const prepFn =
        options.framework === 'vue' ? vuePrepareFreshFrameCode : prepareFreshFrameCode;
    let prepared = prepFn(normalized, { preservePids: false });

    // Ensure no generated PID collides with existing PIDs in the target frame.
    if (options.existingCode) {
        const existingPids = collectPids(options.existingCode);
        if (existingPids.size > 0) {
            let attempts = 0;
            while (attempts < 3) {
                const newPids = collectPids(prepared);
                let collides = false;
                for (const pid of newPids) {
                    if (existingPids.has(pid)) {
                        collides = true;
                        break;
                    }
                }
                if (!collides) break;
                prepared = prepFn(prepared, { preservePids: false });
                attempts += 1;
            }
        }
    }

    return { ok: true, code: prepared };
}
