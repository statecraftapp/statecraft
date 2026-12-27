import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EditorState } from '@codemirror/state';
import { CompletionContext } from '@codemirror/autocomplete';
import type { DesignSystemAdapter } from '../../types/designSystem';
import {
  buildCompletionData,
  createDesignSystemCompletionSource,
} from '../../utils/codeCompletions';

const mockAdapter: DesignSystemAdapter = {
  id: 'ds-test',
  name: 'Test DS',
  scope: { Button: {}, Stack: {}, Card: {} },
  components: [
    {
      label: 'Button',
      tagName: 'Button',
      category: 'Actions',
      snippet: '<Button>Click</Button>',
      description: 'Primary action button',
      props: [
        {
          name: 'variant',
          label: 'Variant',
          type: 'string',
          options: [
            { label: 'Primary', value: 'primary' },
            { label: 'Ghost', value: 'ghost' },
          ],
        },
        { name: 'disabled', label: 'Disabled', type: 'boolean' },
      ],
    },
    {
      label: 'Dialog Trigger',
      tagName: 'Dialog.Trigger',
      category: 'Overlay',
      snippet: '<Dialog.Trigger />',
      props: [],
    },
  ],
  fallbackProps: [
    { name: 'gap', label: 'Gap', type: 'token', tokenKind: 'spacing' },
  ],
  tokens: {
    spacing: [
      { name: '2', value: '8px' },
      { name: '4', value: '16px' },
    ],
  },
};

function completeAt(doc: string, explicit = false) {
  const data = buildCompletionData(mockAdapter);
  const source = createDesignSystemCompletionSource(() => data);
  const state = EditorState.create({ doc });
  const ctx = new CompletionContext(state, doc.length, explicit);
  return source(ctx);
}

describe('codeCompletions', () => {
  it('completes both declared compound tags and scope-only tags after <', () => {
    const res = completeAt('<');
    assert.ok(res);
    const labels = res.options.map((o) => o.label);
    assert.ok(labels.includes('Button'));
    assert.ok(labels.includes('Dialog.Trigger'));
    assert.ok(labels.includes('Card'));
  });

  it('completes component props and fallback props while omitting already-used props', () => {
    const res = completeAt('<Button disabled v');
    assert.ok(res);
    const labels = res.options.map((o) => o.label);
    assert.ok(labels.includes('variant'));
    assert.ok(labels.includes('gap'));
    assert.ok(!labels.includes('disabled'));
  });

  it('completes enum option values inside quotes', () => {
    const res = completeAt('<Button variant="p');
    assert.ok(res);
    const labels = res.options.map((o) => o.label);
    assert.deepEqual(labels, ['primary', 'ghost']);
  });

  it('completes spacing token names for token props', () => {
    const res = completeAt('<Stack gap="');
    assert.ok(res);
    const labels = res.options.map((o) => o.label);
    assert.deepEqual(labels, ['2', '4']);
  });

  it('does not trigger inside closing tags or plain text', () => {
    assert.equal(completeAt('</Bu'), null);
    assert.equal(completeAt('<Button>Hello'), null);
  });
});
