import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    MAX_COMPONENT_STACK_BYTES,
    MAX_COMPONENT_STACK_LINES,
    MAX_STACK_BYTES,
    MAX_STACK_LINES,
    extractComponentNamesFromStack,
    filterStackFrames,
    formatErrorForCopy,
    isInternalFrame,
    sanitizeComponentStack,
    sanitizeStack,
} from '../../utils/stackTrace';

test('sanitizeStack strips query params from URLs while preserving line:col', () => {
    const raw = [
        'TypeError: Cannot read properties of undefined (reading \'label\')',
        '    at Button (https://canvas.statecraft.app/api/ds-assets/ds1/abc/bundle.js?token=secret123&sig=xyz:42:17)',
        '    at render (/api/ds-assets/ds1/abc/chunk.js?exp=99999:10:5)',
        '    at root (/bundle.js?token=rootsecret:3:9)',
        '    at eval (about:srcdoc:12:4)',
    ].join('\n');

    const cleaned = sanitizeStack(raw);
    assert.ok(cleaned);
    assert.doesNotMatch(cleaned, /token=secret123/);
    assert.doesNotMatch(cleaned, /sig=xyz/);
    assert.doesNotMatch(cleaned, /exp=99999/);
    assert.doesNotMatch(cleaned, /token=rootsecret/);
    assert.match(cleaned, /bundle\.js:42:17\)/);
    assert.match(cleaned, /chunk\.js:10:5\)/);
    assert.match(cleaned, /\(\/bundle\.js:3:9\)/);
    assert.doesNotMatch(cleaned, /about:srcdoc/);
    assert.match(cleaned, /<frame>:12:4/);
});

test('sanitizeStack caps lines at 20 and bytes at 3 KB', () => {
    const manyLines = Array.from({ length: 40 }, (_, i) => `    at fn${i} (http://example.com/a.js:${i}:1)`).join('\n');
    const cappedLines = sanitizeStack(manyLines);
    assert.ok(cappedLines);
    assert.equal(cappedLines.split('\n').length, MAX_STACK_LINES);

    const hugeLines = Array.from({ length: 20 }, (_, i) => `    at fn${i} (${'x'.repeat(400)}:${i}:1)`).join('\n');
    const cappedBytes = sanitizeStack(hugeLines);
    assert.ok(cappedBytes);
    assert.ok(new TextEncoder().encode(cappedBytes).length <= MAX_STACK_BYTES);
});

test('sanitizeComponentStack strips internal wrappers and caps lines and bytes', () => {
    const raw = [
        '    at Badge (https://canvas.statecraft.app/api/ds-assets/ds/bundle.js?sig=secret:5:1)',
        '    at Card (about:srcdoc:3:1)',
        '    at div',
        '    at FrameErrorBoundary',
        '    at PreviewOrError',
        '    at CanvasRouterIsolation',
        '    at MemoryRouter',
        '    at LiveProvider',
        '    at StateLiveProvider',
    ].join('\n');

    const cleaned = sanitizeComponentStack(raw);
    assert.ok(cleaned);
    assert.match(cleaned, /at Badge/);
    assert.match(cleaned, /at Card \(<frame>:3:1\)/);
    assert.doesNotMatch(cleaned, /sig=secret/);
    assert.doesNotMatch(cleaned, /FrameErrorBoundary/);
    assert.doesNotMatch(cleaned, /PreviewOrError/);
    assert.doesNotMatch(cleaned, /CanvasRouterIsolation/);
    assert.doesNotMatch(cleaned, /MemoryRouter/);
    assert.doesNotMatch(cleaned, /LiveProvider/);
    assert.doesNotMatch(cleaned, /StateLiveProvider/);

    const manyComponents = Array.from({ length: 30 }, (_, i) => `    at Comp${i}`).join('\n');
    const capped = sanitizeComponentStack(manyComponents);
    assert.ok(capped);
    assert.equal(capped.split('\n').length, MAX_COMPONENT_STACK_LINES);

    const hugeComponents = Array.from({ length: 15 }, (_, i) => `    at Comp${i} (${'y'.repeat(300)})`).join('\n');
    const cappedBytes = sanitizeComponentStack(hugeComponents);
    assert.ok(cappedBytes);
    assert.ok(new TextEncoder().encode(cappedBytes).length <= MAX_COMPONENT_STACK_BYTES);
});

test('isInternalFrame and filterStackFrames classify framework internals vs user frames', () => {
    assert.equal(isInternalFrame('at renderWithHooks (http://canvas/vendor/react-dom@18.3.1/client.js:1:2)'), true);
    assert.equal(isInternalFrame('at flushWork (http://canvas/node_modules/scheduler/cjs/scheduler.js:5:1)'), true);
    assert.equal(isInternalFrame('at StateLiveProvider (http://canvas/canvas-runtime/react-live.mjs:12:3)'), true);
    assert.equal(isInternalFrame('at UserCard (http://canvas/api/ds-assets/ds/bundle.js:88:12)'), false);

    const stack = [
        'TypeError: boom',
        '    at UserCard (http://canvas/api/ds-assets/ds/bundle.js:88:12)',
        '    at PricingRow (http://canvas/api/ds-assets/ds/bundle.js:120:4)',
        '    at renderWithHooks (http://canvas/vendor/react-dom@18.3.1/client.js:1:2)',
        '    at mountIndeterminateComponent (http://canvas/vendor/react-dom@18.3.1/client.js:3:4)',
        '    at workLoopSync (http://canvas/vendor/react-dom@18.3.1/client.js:5:6)',
    ].join('\n');

    const filtered = filterStackFrames(stack, 8);
    assert.equal(filtered.visible.length, 2);
    assert.equal(filtered.all.length, 5);
    assert.equal(filtered.hiddenCount, 3);
    assert.match(filtered.visible[0].display, /UserCard/);
});

test('filterStackFrames falls back to all frames when every frame is internal', () => {
    const stack = [
        'Error: internal',
        '    at renderWithHooks (http://canvas/vendor/react-dom@18.3.1/client.js:1:2)',
        '    at flushWork (http://canvas/node_modules/scheduler/index.js:3:4)',
    ].join('\n');
    const filtered = filterStackFrames(stack, 8);
    assert.equal(filtered.visible.length, 2);
    assert.equal(filtered.hiddenCount, 0);
});

test('extractComponentNamesFromStack extracts PascalCase and kebab-case components', () => {
    const names = extractComponentNamesFromStack([
        'at div',
        'at PriceTag (http://canvas/bundle.js:1:1)',
        'at <my-card> (render)',
        'at FrameErrorBoundary',
        'at Dashboard',
    ].join('\n'));
    assert.deepEqual(names, ['PriceTag', 'my-card', 'Dashboard']);
});

test('formatErrorForCopy builds clean Markdown with optional sections', () => {
    const md = formatErrorForCopy({
        message: 'ReferenceError: Card is not defined',
        hintTitle: '`Card` is not available.',
        hintSuggestion: 'Did you mean `<Panel>`?',
        componentStack: 'at Dashboard',
        stack: 'at <frame>:1:1',
    });
    assert.match(md, /### Runtime Error/);
    assert.match(md, /ReferenceError: Card is not defined/);
    assert.match(md, /\*\*Hint:\*\* `Card` is not available\./);
    assert.match(md, /#### Component tree/);
    assert.match(md, /at Dashboard/);
    assert.match(md, /#### Call stack/);
    assert.match(md, /at <frame>:1:1/);
});
