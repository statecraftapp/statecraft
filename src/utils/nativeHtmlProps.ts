// Curated prop schemas for native HTML elements (React + Vue aware),
// plus common ARIA / testing attribute suggestions for `+ Add prop`.

import type { PropSchema } from '../types/designSystem';

export type Framework = 'react' | 'vue';

/** True for standard lowercase native HTML tags (not PascalCase JSX or hyphenated Vue custom elements). */
export function isNativeHtmlTag(tagName: string): boolean {
    return /^[a-z][a-z0-9]*$/.test(tagName);
}

/** Curated ARIA, accessibility, and testing attribute suggestions for `+ Add prop`. */
export function getPropNameSuggestions(framework: Framework): string[] {
    const reactOnly = framework === 'react';
    return [
        'aria-label',
        'aria-labelledby',
        'aria-describedby',
        'aria-hidden',
        'aria-expanded',
        'aria-controls',
        'aria-selected',
        'aria-pressed',
        'aria-disabled',
        'aria-live',
        'role',
        'data-testid',
        'id',
        'title',
        reactOnly ? 'tabIndex' : 'tabindex',
        'hidden',
        'lang',
        'dir',
    ];
}

function attrName(reactName: string, vueName: string, framework: Framework): string {
    return framework === 'vue' ? vueName : reactName;
}

/**
 * Returns curated attribute schemas for a native HTML tag, adapted to React
 * camelCase (`htmlFor`, `readOnly`, `tabIndex`) or Vue lowercase (`for`,
 * `readonly`, `tabindex`). Returns an empty array for non-HTML tags.
 */
export function getNativeHtmlProps(tagName: string, framework: Framework): PropSchema[] {
    if (!isNativeHtmlTag(tagName)) return [];

    const tag = tagName.toLowerCase();
    const specific: PropSchema[] = [];

    switch (tag) {
        case 'a':
            specific.push(
                { name: 'href', type: 'string', label: 'Href' },
                {
                    name: 'target',
                    type: 'string',
                    label: 'Target',
                    options: [
                        { label: 'Self', value: '_self' },
                        { label: 'New tab', value: '_blank' },
                        { label: 'Parent', value: '_parent' },
                        { label: 'Top', value: '_top' },
                    ],
                },
                { name: 'rel', type: 'string', label: 'Rel' },
                { name: 'download', type: 'string', label: 'Download' },
            );
            break;

        case 'img':
            specific.push(
                { name: 'src', type: 'string', label: 'Src' },
                { name: 'alt', type: 'string', label: 'Alt' },
                { name: 'width', type: 'string', label: 'Width' },
                { name: 'height', type: 'string', label: 'Height' },
                {
                    name: 'loading',
                    type: 'string',
                    label: 'Loading',
                    options: [
                        { label: 'Eager', value: 'eager' },
                        { label: 'Lazy', value: 'lazy' },
                    ],
                },
            );
            break;

        case 'input':
            specific.push(
                {
                    name: 'type',
                    type: 'string',
                    label: 'Type',
                    options: [
                        { label: 'Text', value: 'text' },
                        { label: 'Email', value: 'email' },
                        { label: 'Password', value: 'password' },
                        { label: 'Number', value: 'number' },
                        { label: 'Search', value: 'search' },
                        { label: 'Checkbox', value: 'checkbox' },
                        { label: 'Radio', value: 'radio' },
                        { label: 'Date', value: 'date' },
                        { label: 'File', value: 'file' },
                    ],
                },
                { name: 'name', type: 'string', label: 'Name' },
                { name: 'placeholder', type: 'string', label: 'Placeholder' },
                { name: 'value', type: 'string', label: 'Value' },
                { name: 'disabled', type: 'boolean', label: 'Disabled' },
                { name: 'required', type: 'boolean', label: 'Required' },
                {
                    name: attrName('readOnly', 'readonly', framework),
                    type: 'boolean',
                    label: 'Read only',
                },
                { name: 'checked', type: 'boolean', label: 'Checked' },
            );
            break;

        case 'textarea':
            specific.push(
                { name: 'name', type: 'string', label: 'Name' },
                { name: 'placeholder', type: 'string', label: 'Placeholder' },
                { name: 'value', type: 'string', label: 'Value' },
                { name: 'rows', type: 'number', label: 'Rows' },
                { name: 'disabled', type: 'boolean', label: 'Disabled' },
                { name: 'required', type: 'boolean', label: 'Required' },
                {
                    name: attrName('readOnly', 'readonly', framework),
                    type: 'boolean',
                    label: 'Read only',
                },
            );
            break;

        case 'select':
            specific.push(
                { name: 'name', type: 'string', label: 'Name' },
                { name: 'value', type: 'string', label: 'Value' },
                { name: 'disabled', type: 'boolean', label: 'Disabled' },
                { name: 'required', type: 'boolean', label: 'Required' },
                { name: 'multiple', type: 'boolean', label: 'Multiple' },
            );
            break;

        case 'button':
            specific.push(
                {
                    name: 'type',
                    type: 'string',
                    label: 'Type',
                    options: [
                        { label: 'Button', value: 'button' },
                        { label: 'Submit', value: 'submit' },
                        { label: 'Reset', value: 'reset' },
                    ],
                },
                { name: 'disabled', type: 'boolean', label: 'Disabled' },
                { name: 'name', type: 'string', label: 'Name' },
                { name: 'value', type: 'string', label: 'Value' },
            );
            break;

        case 'label':
            specific.push({
                name: attrName('htmlFor', 'for', framework),
                type: 'string',
                label: 'For',
            });
            break;

        case 'form':
            specific.push(
                { name: 'action', type: 'string', label: 'Action' },
                {
                    name: 'method',
                    type: 'string',
                    label: 'Method',
                    options: [
                        { label: 'GET', value: 'get' },
                        { label: 'POST', value: 'post' },
                    ],
                },
                {
                    name: attrName('noValidate', 'novalidate', framework),
                    type: 'boolean',
                    label: 'No validate',
                },
            );
            break;

        case 'video':
        case 'audio':
            specific.push(
                { name: 'src', type: 'string', label: 'Src' },
                { name: 'controls', type: 'boolean', label: 'Controls' },
                {
                    name: attrName('autoPlay', 'autoplay', framework),
                    type: 'boolean',
                    label: 'Autoplay',
                },
                { name: 'loop', type: 'boolean', label: 'Loop' },
                { name: 'muted', type: 'boolean', label: 'Muted' },
            );
            if (tag === 'video') {
                specific.push({ name: 'poster', type: 'string', label: 'Poster' });
            }
            break;

        case 'iframe':
            specific.push(
                { name: 'src', type: 'string', label: 'Src' },
                { name: 'title', type: 'string', label: 'Title' },
                { name: 'width', type: 'string', label: 'Width' },
                { name: 'height', type: 'string', label: 'Height' },
            );
            break;

        case 'dialog':
        case 'details':
            specific.push({ name: 'open', type: 'boolean', label: 'Open' });
            break;

        case 'progress':
            specific.push(
                { name: 'value', type: 'number', label: 'Value' },
                { name: 'max', type: 'number', label: 'Max' },
            );
            break;

        case 'td':
        case 'th':
            specific.push(
                {
                    name: attrName('colSpan', 'colspan', framework),
                    type: 'number',
                    label: 'Col span',
                },
                {
                    name: attrName('rowSpan', 'rowspan', framework),
                    type: 'number',
                    label: 'Row span',
                },
            );
            break;
    }

    const globalProps: PropSchema[] = [
        { name: 'id', type: 'string', label: 'ID' },
        { name: 'title', type: 'string', label: 'Title' },
        { name: 'aria-label', type: 'string', label: 'ARIA label' },
        { name: 'role', type: 'string', label: 'Role' },
    ];

    const seen = new Set(specific.map((p) => p.name));
    for (const g of globalProps) {
        if (!seen.has(g.name)) specific.push(g);
    }

    return specific;
}
