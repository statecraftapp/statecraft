import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    IFRAME_PASTE_EVENT,
    prepareExternalPaste,
    validateJsxExpression,
} from '../../utils/externalPaste';

describe('externalPaste', () => {
    it('exports the IFRAME_PASTE_EVENT name', () => {
        assert.equal(IFRAME_PASTE_EVENT, 'statecraft:iframe-paste');
    });

    it('accepts valid React JSX, strips internal markers, and backfills fresh data-pids', () => {
        const res = prepareExternalPaste(
            '<div data-element-id="s1-el-0" data-transition="t1" data-pid="old-pid"><button>Click</button></div>',
            { framework: 'react', existingCode: '<div data-pid="old-pid" />' },
        );
        assert.equal(res.ok, true);
        if (!res.ok) return;
        assert.equal(res.code.includes('data-element-id'), false);
        assert.equal(res.code.includes('data-transition'), false);
        assert.equal(res.code.includes('data-pid="old-pid"'), false);
        assert.match(res.code, /data-pid="[^"]+"/);
    });

    it('accepts multi-root React JSX snippets', () => {
        const res = prepareExternalPaste('<h1>Title</h1><p>Body</p>', {
            framework: 'react',
        });
        assert.equal(res.ok, true);
        if (!res.ok) return;
        const pids = res.code.match(/data-pid="[^"]+"/g) ?? [];
        assert.ok(pids.length >= 2);
    });

    it('accepts Vue templates and unwraps top-level <template> wrappers', () => {
        const res = prepareExternalPaste(
            '<template>\n  <div data-element-id="s1-el-0"><button>Save</button></div>\n</template>',
            { framework: 'vue' },
        );
        assert.equal(res.ok, true);
        if (!res.ok) return;
        assert.equal(res.code.startsWith('<template'), false);
        assert.equal(res.code.includes('data-element-id'), false);
        assert.match(res.code, /data-pid="[^"]+"/);
    });

    it('rejects empty and plain non-markup text for both React and Vue', () => {
        const empty = prepareExternalPaste('   ', { framework: 'react' });
        assert.equal(empty.ok, false);
        if (!empty.ok) assert.equal(empty.reason, 'empty');

        const plainReact = prepareExternalPaste('hello world', { framework: 'react' });
        assert.equal(plainReact.ok, false);
        if (!plainReact.ok) assert.equal(plainReact.reason, 'not-markup');

        const plainVue = prepareExternalPaste('hello world', { framework: 'vue' });
        assert.equal(plainVue.ok, false);
        if (!plainVue.ok) assert.equal(plainVue.reason, 'not-markup');
    });

    it('rejects invalid JSX syntax', () => {
        const res = prepareExternalPaste('<div title={>broken</div>', {
            framework: 'react',
        });
        assert.equal(res.ok, false);
        if (!res.ok) assert.equal(res.reason, 'syntax');
    });

    it('synchronously rejects BANNED_GLOBALS in React JSX', () => {
        const res = prepareExternalPaste(
            '<div onClick={() => fetch("https://evil.example")}>{window.location.href}</div>',
            { framework: 'react' },
        );
        assert.equal(res.ok, false);
        if (!res.ok) {
            assert.equal(res.reason, 'banned-identifier');
            assert.match(res.message, /Blocked unsafe code/i);
        }
    });

    it('synchronously rejects BANNED_GLOBALS in Vue templates', () => {
        const res = prepareExternalPaste(
            '<div @click="window.alert(1)">{{ document.cookie }}</div>',
            { framework: 'vue' },
        );
        assert.equal(res.ok, false);
        if (!res.ok) {
            assert.equal(res.reason, 'banned-identifier');
        }
    });

    it('validates inspector Expr props against syntax errors and BANNED_GLOBALS', () => {
        assert.equal(validateJsxExpression('42', 'react').ok, true);
        assert.equal(validateJsxExpression('["a", "b"]', 'react').ok, true);
        assert.equal(validateJsxExpression('42', 'vue').ok, true);

        const bannedReact = validateJsxExpression('window.alert(1)', 'react');
        assert.equal(bannedReact.ok, false);

        const bannedFetch = validateJsxExpression('fetch("/api")', 'react');
        assert.equal(bannedFetch.ok, false);

        const bannedVue = validateJsxExpression('globalThis.eval("1")', 'vue');
        assert.equal(bannedVue.ok, false);

        const invalidVue = validateJsxExpression('foo((', 'vue');
        assert.equal(invalidVue.ok, false);

        const invalidVueOp = validateJsxExpression('1 + +', 'vue');
        assert.equal(invalidVueOp.ok, false);

        const emptyExpr = validateJsxExpression('   ', 'react');
        assert.equal(emptyExpr.ok, false);
    });
});
