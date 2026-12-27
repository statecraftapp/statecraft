import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    getNativeHtmlProps,
    getPropNameSuggestions,
    isNativeHtmlTag,
} from '../../utils/nativeHtmlProps';

describe('nativeHtmlProps', () => {
    it('identifies lowercase native HTML tags vs components', () => {
        assert.equal(isNativeHtmlTag('div'), true);
        assert.equal(isNativeHtmlTag('a'), true);
        assert.equal(isNativeHtmlTag('h1'), true);
        assert.equal(isNativeHtmlTag('Button'), false);
        assert.equal(isNativeHtmlTag('RadixUI.Flex'), false);
        assert.equal(isNativeHtmlTag('my-card'), false);
    });

    it('returns curated tag-specific schemas for links, images, and inputs', () => {
        const aProps = getNativeHtmlProps('a', 'react').map((p) => p.name);
        assert.ok(aProps.includes('href'));
        assert.ok(aProps.includes('target'));
        assert.ok(aProps.includes('rel'));

        const imgProps = getNativeHtmlProps('img', 'react').map((p) => p.name);
        assert.ok(imgProps.includes('src'));
        assert.ok(imgProps.includes('alt'));
        assert.ok(imgProps.includes('loading'));

        const inputReact = getNativeHtmlProps('input', 'react').map((p) => p.name);
        assert.ok(inputReact.includes('type'));
        assert.ok(inputReact.includes('placeholder'));
        assert.ok(inputReact.includes('readOnly'));
        assert.equal(inputReact.includes('readonly'), false);
    });

    it('adapts attribute casing between React and Vue', () => {
        const labelReact = getNativeHtmlProps('label', 'react').map((p) => p.name);
        const labelVue = getNativeHtmlProps('label', 'vue').map((p) => p.name);
        assert.ok(labelReact.includes('htmlFor'));
        assert.ok(labelVue.includes('for'));

        const inputVue = getNativeHtmlProps('input', 'vue').map((p) => p.name);
        assert.ok(inputVue.includes('readonly'));
        assert.equal(inputVue.includes('readOnly'), false);

        const videoReact = getNativeHtmlProps('video', 'react').map((p) => p.name);
        const videoVue = getNativeHtmlProps('video', 'vue').map((p) => p.name);
        assert.ok(videoReact.includes('autoPlay'));
        assert.ok(videoVue.includes('autoplay'));
    });

    it('includes global accessibility attributes and returns empty for PascalCase components', () => {
        const divProps = getNativeHtmlProps('div', 'react').map((p) => p.name);
        assert.ok(divProps.includes('id'));
        assert.ok(divProps.includes('aria-label'));
        assert.ok(divProps.includes('role'));

        assert.deepEqual(getNativeHtmlProps('Button', 'react'), []);
    });

    it('provides framework-aware ARIA and testing prop suggestions', () => {
        const reactSugg = getPropNameSuggestions('react');
        const vueSugg = getPropNameSuggestions('vue');
        assert.ok(reactSugg.includes('data-testid'));
        assert.ok(reactSugg.includes('aria-label'));
        assert.ok(reactSugg.includes('tabIndex'));
        assert.ok(vueSugg.includes('tabindex'));
    });
});
