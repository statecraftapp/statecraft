import type { ResolveErrorHint } from './resolver';
import { extractComponentNamesFromStack } from '../utils/stackTrace';

// Plain Levenshtein; small scopes (a few hundred keys at most) so no need for
// an optimized variant. Returns the distance between two strings.
function editDistance(a: string, b: string): number {
    if (a === b) return 0;
    const m = a.length;
    const n = b.length;
    if (m === 0) return n;
    if (n === 0) return m;
    const prev = new Array<number>(n + 1);
    const curr = new Array<number>(n + 1);
    for (let j = 0; j <= n; j++) prev[j] = j;
    for (let i = 1; i <= m; i++) {
        curr[0] = i;
        for (let j = 1; j <= n; j++) {
            const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
            curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
        }
        for (let j = 0; j <= n; j++) prev[j] = curr[j];
    }
    return prev[n];
}

const isComponentName = (key: string): boolean => /^[A-Z]/.test(key);

function nearestComponents(name: string, scope: Record<string, unknown>, max = 3): string[] {
    const candidates = Object.keys(scope).filter(isComponentName);
    const scored = candidates
        .map((k) => ({ k, d: editDistance(name.toLowerCase(), k.toLowerCase()) }))
        .filter(({ d, k }) => d > 0 && d <= Math.max(2, Math.floor(k.length / 3)))
        .sort((a, b) => a.d - b.d);
    return scored.slice(0, max).map((s) => s.k);
}

function availableSample(scope: Record<string, unknown>, limit = 6): string[] {
    return Object.keys(scope).filter(isComponentName).slice(0, limit);
}

// Known runtime error shapes encountered inside the iframe's live eval.
// Title is the diagnosis; suggestion is the concrete thing to try next.
// Keep the most specific patterns first.
// Live eval stores `error.toString()`, so an undefined-identifier message
// arrives as "ReferenceError: Card is not defined" rather than bare. Both
// patterns that match on it tolerate the optional prefix.
const NOT_DEFINED_RE = /^\s*(?:[A-Za-z]*Error:\s*)?(\w+) is not defined\s*$/;
const VUE_UNRESOLVED_RE = /Failed to resolve component:\s*([\w-]+)/i;

const MINIFIED_REACT_HINTS: Record<string, ResolveErrorHint> = {
    '31': {
        title: 'An object is being rendered where JSX expects a primitive or element (React #31).',
        suggestion:
            'Pick the property you actually want to show (e.g. `{user.name}` instead of `{user}`), or map an array into elements.',
    },
    '130': {
        title: 'A JSX element type is invalid — got `undefined` or an object (React #130).',
        suggestion:
            'Check whether a component or compound sub-component (like `<Card.Header>`) is actually exported by the design system bundle and spelled correctly.',
    },
    '185': {
        title: 'Maximum update depth exceeded (React #185).',
        suggestion:
            'A component is triggering state updates repeatedly inside render or an effect without a stable dependency array.',
    },
    '301': {
        title: 'Too many re-renders (React #301).',
        suggestion:
            'Pass an event handler function (e.g. `onClick={() => setOpen(true)}`) instead of invoking a state setter directly during render.',
    },
    '310': {
        title: 'Rendered more hooks than during the previous render (React #310).',
        suggestion:
            'Hooks must be called unconditionally at the top level of a component, never inside `if` branches, loops, or after an early return.',
    },
    '321': {
        title: 'Invalid hook call (React #321).',
        suggestion:
            'Either a hook was called outside a React function component, or the design system bundle ships a second copy of React. Externalize `react` and `react-dom` in the bundle build.',
    },
};

const RUNTIME_HINTS: Array<{
    pattern: RegExp;
    build: (
        match: RegExpExecArray,
        scope?: Record<string, unknown>,
        componentStack?: string | null,
    ) => ResolveErrorHint | undefined;
}> = [
    {
        // The frame's bundle failed to load. The frame puts this first, ahead
        // of any render error it caused, so "Label is not defined" never reads
        // as a scope problem when the real problem is the bundle.
        pattern: /^Failed to load design-system bundle: (.*)/,
        build: (m) => ({
            title: "The design system's bundle did not load.",
            suggestion: `The browser said: ${m[1].trim()} No component from the bundle can render until the bundle loads.`,
        }),
    },
    {
        pattern: /Minified React error #(\d+)/i,
        build: (m) => MINIFIED_REACT_HINTS[m[1]],
    },
    {
        // Missing React Context / Provider (e.g. "useTheme must be used within a <ThemeProvider>").
        pattern: /([\w$]+)\s+must be used within\s+(?:a\s+|an\s+)?`?<?([A-Z][\w.]*)>?`?/i,
        build: (m) => ({
            title: `Missing required provider \`<${m[2]}>\` for \`${m[1]}\`.`,
            suggestion:
                `Wrap the state in \`<${m[2]}>\` or declare \`${m[2]}\` under \`providers:\` in the design system YAML so every state frame is wrapped automatically.`,
        }),
    },
    {
        pattern: /No QueryClient set/i,
        build: () => ({
            title: 'Missing TanStack Query `QueryClientProvider`.',
            suggestion:
                'This component calls a React Query hook. Add `QueryClientProvider` (with a `QueryClient` instance) to `providers:` in the design system YAML, or render a presentational variant without data-fetching hooks.',
        }),
    },
    {
        pattern: /(?:may be used only in the context of a <Router>|outside (?:of )?(?:a )?<Router>)/i,
        build: () => ({
            title: 'A router hook was called outside a `<Router>` provider.',
            suggestion:
                'Statecraft injects router isolation for bundles that share `react-router-dom` or `wouter`. If the design system bundles its own router, expose a `Router` / `MemoryRouter` in `providers:` in the design system YAML.',
        }),
    },
    {
        pattern: /Cannot destructure property '([\w$]+)' of '.*?' as it is (null|undefined)/i,
        build: (m) => ({
            title: `Cannot destructure \`${m[1]}\` from \`${m[2]}\`.`,
            suggestion:
                `A component expected an object (often from a React Context provider or a required prop) containing \`${m[1]}\`, but received \`${m[2]}\`. Check required props or add the missing provider to the design system YAML.`,
        }),
    },
    {
        pattern: /Element type is invalid: expected a string.*but got:\s*(undefined|object|null)/i,
        build: (m) => ({
            title: `Invalid JSX element type — got \`${m[1]}\`.`,
            suggestion:
                m[1] === 'undefined'
                    ? 'A component or sub-component (e.g. `<Card.Header>`) resolved to `undefined`. Verify its export name and check whether it is listed in the design system YAML `scope:`.'
                    : 'A module namespace or plain object was rendered as a JSX tag instead of a component function. Use the named component export (e.g. `<Icons.Home />` instead of `<Icons />`).',
        }),
    },
    {
        pattern: NOT_DEFINED_RE,
        build: (m, scope) => {
            const name = m[1];
            const suggestions = scope ? nearestComponents(name, scope) : [];
            const sample = scope ? availableSample(scope) : [];
            const didYouMean = suggestions.length
                ? ` Did you mean \`<${suggestions.join('>`, `<')}>\`?`
                : '';
            const available = sample.length
                ? ` Available components include: ${sample.join(', ')}${sample.length >= 6 ? ', …' : ''}.`
                : '';
            return {
                title: `\`${name}\` is not available in this design system.`,
                suggestion: `Check the spelling, or pick a different component.${didYouMean}${available}`,
            };
        },
    },
    {
        pattern: /Invalid hook call|Cannot read propert(?:y|ies) of null \(reading 'use(?:State|Reducer|Effect|Context|Ref|Memo|Callback)'\)/i,
        build: () => ({
            title: "The design system's React conflicts with the host's.",
            suggestion:
                'The loaded bundle includes its own copy of React. Externalize `react` and `react-dom` in the bundle build so both sides share one singleton.',
        }),
    },
    {
        // A frame is `about:srcdoc`, whose origin is the *string* "null", so
        // `new URL(href, location.origin)` throws (issue #299). The guard in
        // `frameHost/opaqueOriginGuard.ts` repairs the two bases we own, but a
        // design system can reach an opaque base another way — most often by
        // building the string itself, which nothing can repair because
        // `location.origin` is unforgeable. This is what the reader sees then.
        //
        // `Invalid base URL` only. Chromium prefixes every URL constructor
        // failure with `Failed to construct 'URL'`, including
        // `new URL('not-a-url')` with no base at all, so matching the prefix
        // sends a design system parsing user text at `about:srcdoc` and
        // `location.origin`, neither of which is involved.
        pattern: /Invalid base URL/i,
        build: () => ({
            title: 'A URL was built against the frame\'s origin, which does not exist.',
            suggestion:
                'A state frame is an `about:srcdoc` document, so `window.location.origin` is the string "null" and cannot be used as a base URL. Statecraft repairs `new URL(href, location.origin)` automatically; this error means the base was assembled some other way — usually string concatenation like `location.origin + path`. Use a relative href, or `document.baseURI` as the base.',
        }),
    },
    {
        pattern: /Maximum call stack size exceeded/i,
        build: () => ({
            title: 'A component is rendering itself recursively.',
            suggestion:
                "Check whether a component references its own tag inside its definition without a base case. The render loop will keep going until the stack is full.",
        }),
    },
    {
        pattern: /Too many re-renders|Maximum update depth exceeded/i,
        build: () => ({
            title: 'A component is stuck in a re-render loop.',
            suggestion:
                'Check for state setters called directly during render (use `onClick={() => ...}` instead of `onClick={setFoo(...)}`) or effects that update their own dependencies.',
        }),
    },
    {
        pattern: /Rendered (?:more|fewer) hooks than (?:during the previous render|expected)/i,
        build: () => ({
            title: 'Hook call order changed between renders.',
            suggestion:
                'Ensure every React hook runs unconditionally at the top level of the component, never inside conditionals, loops, or after an early return.',
        }),
    },
    {
        pattern: /Cannot read propert(?:y|ies) of undefined \(reading '([\w$]+)'\)/,
        build: (m) => ({
            title: `A required value is missing — \`.${m[1]}\` was read on \`undefined\`.`,
            suggestion:
                `Probably a missing prop or an array item that was not provided. Check the component where \`${m[1]}\` is used and make sure the parent passes it in.`,
        }),
    },
    {
        pattern: /Cannot read propert(?:y|ies) of null \(reading '([\w$]+)'\)/,
        build: (m) => ({
            title: `A required value is \`null\` — \`.${m[1]}\` was read on \`null\`.`,
            suggestion:
                `Check the component where \`${m[1]}\` is accessed. Pass a non-null prop value, or guard the read when data is empty.`,
        }),
    },
    {
        pattern: /([\w$.]+)\s+is not a function/i,
        build: (m) => ({
            title: `\`${m[1]}\` is not a function.`,
            suggestion:
                `Check the prop or value passed as \`${m[1]}\` — a callback, array method (like \`.map\`), or component export may have received the wrong type.`,
        }),
    },
    {
        pattern: /([\w$.]+)\s+is not iterable/i,
        build: (m) => ({
            title: `\`${m[1]}\` is not iterable.`,
            suggestion:
                'An array or iterable was expected (for example in a spread `...items` or `for...of`), but a non-iterable value (`undefined`, `null`, or a plain object) was provided.',
        }),
    },
    {
        pattern: /Objects are not valid as a React child/i,
        build: () => ({
            title: 'An object is being rendered where JSX expects a primitive or element.',
            suggestion:
                'Pick the property you actually want to show (e.g. `{user.name}` instead of `{user}`), or map an array into elements.',
        }),
    },
    {
        pattern: /Each child in a list should have a unique "key" prop/i,
        build: () => ({
            title: 'List items are missing a `key` prop.',
            suggestion:
                'Add `key={…}` with a stable identifier to each mapped element. React uses keys to keep lists in sync across renders.',
        }),
    },
    {
        pattern: VUE_UNRESOLVED_RE,
        build: (m, scope) => {
            const name = m[1];
            const suggestions = scope ? nearestComponents(name, scope) : [];
            const didYouMean = suggestions.length
                ? ` Did you mean \`<${suggestions.join('>`, `<')}>\`?`
                : '';
            return {
                title: `Vue component \`<${name}>\` could not be resolved.`,
                suggestion:
                    `Check the spelling or add \`${name}\` to the design system YAML \`scope:\` list so it is registered globally in the Vue frame.${didYouMean}`,
            };
        },
    },
    {
        pattern: /Property "([\w$]+)" was accessed during render but is not defined/i,
        build: (m) => ({
            title: `Template property \`${m[1]}\` is not defined in this Vue state.`,
            suggestion:
                `Statecraft Vue states are pure \`<template>\` views without \`<script>\` state. Replace \`${m[1]}\` with a literal value or a prop/slot supported by the component.`,
        }),
    },
    {
        pattern: /Error compiling template|Template compilation error/i,
        build: () => ({
            title: 'The Vue template could not be compiled.',
            suggestion:
                'Check for unclosed tags, malformed directives (`v-if`, `v-for`, `:prop`), or invalid JavaScript inside `{{ ... }}` interpolations.',
        }),
    },
];

export interface RuntimeErrorDiagnosis {
    hint?: ResolveErrorHint;
    offendingComponent?: string | null;
}

// Pulls a likely component name out of the error message or component stack.
// Covers "X is not defined", Vue unresolved components, and falls back to the
// leaf user component in `componentStack` so cards can lead with "<Card> cannot render".
export function extractOffendingComponent(
    message: string,
    componentStack?: string | null,
): string | null {
    const undef = NOT_DEFINED_RE.exec(message);
    if (undef && /^[A-Z]/.test(undef[1])) return undef[1];

    const vueUnresolved = VUE_UNRESOLVED_RE.exec(message);
    if (vueUnresolved) return vueUnresolved[1];

    if (componentStack) {
        const names = extractComponentNamesFromStack(componentStack);
        if (names.length > 0) return names[0];
    }
    return null;
}

export function formatRuntimeErrorHint(
    message: string,
    scope?: Record<string, unknown>,
    componentStack?: string | null,
): ResolveErrorHint | undefined {
    for (const { pattern, build } of RUNTIME_HINTS) {
        const match = pattern.exec(message);
        if (match) {
            const built = build(match, scope, componentStack);
            if (built) return built;
        }
    }
    return undefined;
}

