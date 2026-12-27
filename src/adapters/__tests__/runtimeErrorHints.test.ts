import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    extractOffendingComponent,
    formatRuntimeErrorHint,
} from '../runtimeErrorHints';

test('matches minified React error codes #31, #130, #185, #301, #310, #321', () => {
    for (const code of ['31', '130', '185', '301', '310', '321']) {
        const hint = formatRuntimeErrorHint(`Minified React error #${code}; visit https://reactjs.org/docs/error-decoder.html?invariant=${code}`);
        assert.ok(hint, `expected hint for React #${code}`);
        assert.ok(hint.title.includes(`#${code}`), hint.title);
    }
});

test('matches missing React Context / Provider errors', () => {
    const ctx = formatRuntimeErrorHint('Error: useTheme must be used within a <ThemeProvider>');
    assert.ok(ctx);
    assert.match(ctx.title, /ThemeProvider/);
    assert.match(ctx.suggestion, /providers:/);

    const rq = formatRuntimeErrorHint('Error: No QueryClient set, use QueryClientProvider to set one');
    assert.ok(rq);
    assert.match(rq.title, /QueryClientProvider/);

    const router = formatRuntimeErrorHint('useHref() may be used only in the context of a <Router> component.');
    assert.ok(router);
    assert.match(router.title, /<Router>/);

    const destruct = formatRuntimeErrorHint("TypeError: Cannot destructure property 'theme' of 'useContext(...)' as it is undefined.");
    assert.ok(destruct);
    assert.match(destruct.title, /theme/);
});

test('matches invalid JSX element type errors', () => {
    const undef = formatRuntimeErrorHint(
        'Error: Element type is invalid: expected a string (for built-in components) or a class/function (for composite components) but got: undefined.',
    );
    assert.ok(undef);
    assert.match(undef.title, /undefined/);

    const obj = formatRuntimeErrorHint(
        'Error: Element type is invalid: expected a string (for built-in components) or a class/function (for composite components) but got: object.',
    );
    assert.ok(obj);
    assert.match(obj.title, /object/);
});

test('matches null deref, not a function, not iterable, re-render loops, and hook order mismatch', () => {
    const nullRead = formatRuntimeErrorHint("TypeError: Cannot read properties of null (reading 'items')");
    assert.ok(nullRead);
    assert.match(nullRead.title, /\.items/);
    assert.match(nullRead.title, /null/);

    const notFn = formatRuntimeErrorHint('TypeError: items.map is not a function');
    assert.ok(notFn);
    assert.match(notFn.title, /items\.map/);

    const notIter = formatRuntimeErrorHint('TypeError: props.rows is not iterable');
    assert.ok(notIter);
    assert.match(notIter.title, /props\.rows/);

    const rerenders = formatRuntimeErrorHint('Too many re-renders. React limits the number of renders to prevent an infinite loop.');
    assert.ok(rerenders);
    assert.match(rerenders.title, /re-render loop/i);

    const hooks = formatRuntimeErrorHint('Rendered more hooks than during the previous render.');
    assert.ok(hooks);
    assert.match(hooks.title, /Hook call order/i);
});

test('matches Vue unresolved component and undefined template property', () => {
    const unresolved = formatRuntimeErrorHint('Failed to resolve component: NButon', { NButton: {} });
    assert.ok(unresolved);
    assert.match(unresolved.title, /NButon/);
    assert.match(unresolved.suggestion, /NButton/);

    const undefProp = formatRuntimeErrorHint('Property "isOpen" was accessed during render but is not defined on instance.');
    assert.ok(undefProp);
    assert.match(undefProp.title, /isOpen/);
    assert.match(undefProp.suggestion, /<template>/);
});

test('extractOffendingComponent uses message first, then falls back to componentStack', () => {
    assert.equal(extractOffendingComponent('ReferenceError: Card is not defined'), 'Card');
    assert.equal(extractOffendingComponent('Failed to resolve component: MyBadge'), 'MyBadge');
    assert.equal(
        extractOffendingComponent(
            "TypeError: Cannot read properties of undefined (reading 'title')",
            '    at FrameErrorBoundary\n    at PricingCard (http://canvas/bundle.js:10:2)\n    at div',
        ),
        'PricingCard',
    );
    assert.equal(
        extractOffendingComponent("TypeError: Cannot read properties of undefined (reading 'title')"),
        null,
    );
});
