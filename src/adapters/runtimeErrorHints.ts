import type { ResolveErrorHint } from './resolver';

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

// Known runtime error shapes encountered inside the iframe's react-live eval.
// Title is the diagnosis; suggestion is the concrete thing to try next.
// Keep the most specific patterns first.
// react-live stores `error.toString()`, so an undefined-identifier message
// arrives as "ReferenceError: Card is not defined" rather than bare. Both
// patterns that match on it tolerate the optional prefix.
const NOT_DEFINED_RE = /^\s*(?:[A-Za-z]*Error:\s*)?(\w+) is not defined\s*$/;

const RUNTIME_HINTS: Array<{
    pattern: RegExp;
    build: (match: RegExpExecArray, scope?: Record<string, unknown>) => ResolveErrorHint;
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
        pattern: /Cannot read propert(?:y|ies) of undefined \(reading '([\w$]+)'\)/,
        build: (m) => ({
            title: `A required value is missing — \`.${m[1]}\` was read on \`undefined\`.`,
            suggestion:
                `Probably a missing prop or an array item that was not provided. Check the component where \`${m[1]}\` is used and make sure the parent passes it in.`,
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
];

export interface RuntimeErrorDiagnosis {
    hint?: ResolveErrorHint;
    offendingComponent?: string | null;
}

// Pulls a likely component name out of the error message. Covers the common
// "X is not defined" case so the RuntimeErrorCard can lead with "<Card> can't
// render" even when no hint is attached. Returns null if we can't tell.
export function extractOffendingComponent(message: string): string | null {
    const undef = NOT_DEFINED_RE.exec(message);
    if (undef && /^[A-Z]/.test(undef[1])) return undef[1];
    return null;
}

export function formatRuntimeErrorHint(
    message: string,
    scope?: Record<string, unknown>,
): ResolveErrorHint | undefined {
    for (const { pattern, build } of RUNTIME_HINTS) {
        const match = pattern.exec(message);
        if (match) return build(match, scope);
    }
    return undefined;
}
