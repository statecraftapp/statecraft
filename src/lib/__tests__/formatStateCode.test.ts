import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatStateCode } from '../../utils/formatStateCode';
import { stripPids } from '../../utils/strippedCode';

describe('formatStateCode', () => {
  it('formats single-line React JSX and preserves every data-pid', async () => {
    const input =
      '<Card data-pid="p-card"><Stack data-pid="p-stack" gap={4}><Heading data-pid="p-head">Title</Heading><Button data-pid="p-btn" variant="primary">Save</Button></Stack></Card>';
    const out = await formatStateCode(input, 'react');
    assert.ok(out, 'expected formatted output');
    assert.ok(out.includes('\n'), 'expected multi-line formatted JSX');
    assert.ok(out.includes('data-pid="p-card"'));
    assert.ok(out.includes('data-pid="p-stack"'));
    assert.ok(out.includes('data-pid="p-head"'));
    assert.ok(out.includes('data-pid="p-btn"'));
    assert.ok(!out.endsWith(';'), 'must not leave trailing semicolon');
  });

  it('does not leave blank lines after stripPids on wrapped multi-attribute tags', async () => {
    const input =
      '<div data-pid="p-root" role="region"><button data-pid="p-btn" type="button" aria-label="Start onboarding workflow" title="Get Started With Statecraft Now">Get Started</button></div>';
    const out = await formatStateCode(input, 'react');
    assert.ok(out);
    assert.ok(out.includes('data-pid="p-btn"'));
    const stripped = stripPids(out);
    assert.doesNotMatch(stripped, /\n[ \t]*\n/, 'must not leave blank lines after stripping data-pid');
  });

  it('formats React fragments cleanly without dropping data-pids', async () => {
    const input =
      '<><Heading data-pid="p-1">One</Heading><Text data-pid="p-2">Two</Text></>';
    const out = await formatStateCode(input, 'react');
    assert.ok(out);
    assert.ok(out.includes('data-pid="p-1"'));
    assert.ok(out.includes('data-pid="p-2"'));
  });

  it('formats Vue templates and preserves every data-pid', async () => {
    const input =
      '<template><Card data-pid="v-1"><Button data-pid="v-2" :disabled="false" @click="go">Send</Button></Card></template>';
    const out = await formatStateCode(input, 'vue');
    assert.ok(out);
    assert.ok(out.includes('\n'));
    assert.ok(out.includes('data-pid="v-1"'));
    assert.ok(out.includes('data-pid="v-2"'));
  });

  it('returns null on invalid JSX syntax without throwing', async () => {
    const out = await formatStateCode('<Card data-pid="p-1"><Button></Card>', 'react');
    assert.equal(out, null);
  });

  it('returns empty/whitespace input unchanged', async () => {
    assert.equal(await formatStateCode('   ', 'react'), '   ');
  });
});
