import assert from 'node:assert/strict';
import test from 'node:test';
import {
  changedComponents,
  componentTagNames,
  componentsUsedIn,
  journeysUsingChangedComponents,
} from '../prReview/componentUse';

const DS_YAML = `
components:
  - label: Button
    tagName: Button
    category: Inputs
    snippet: <Button>Go</Button>
  - label: Card header
    tagName: Card.Header
    category: Layout
    snippet: <Card.Header />
  - label: Icon button
    tagName: IconButton
    category: Inputs
    snippet: <IconButton />
`;

test('component tag names come from the design system YAML', () => {
  assert.deepEqual(componentTagNames(DS_YAML), ['Button', 'Card.Header', 'IconButton']);
  assert.deepEqual(componentTagNames('not: [valid'), []);
  assert.deepEqual(componentTagNames('name: x'), []);
});

test('a component is changed when a changed file is named after it', () => {
  const changed = changedComponents(componentTagNames(DS_YAML), [
    'packages/twenty-ui/src/input/button/components/Button.tsx',
    'packages/ui/src/card/index.ts',
    'README.md',
  ]);
  assert.deepEqual([...changed.keys()], ['Button', 'Card.Header']);
  assert.deepEqual(changed.get('Button'), ['packages/twenty-ui/src/input/button/components/Button.tsx']);
  assert.equal(changed.has('IconButton'), false);
});

test('a frame uses a component when it has its tag, in JSX or Vue kebab case', () => {
  assert.deepEqual(componentsUsedIn('<div><Button variant="primary">Save</Button></div>', ['Button', 'IconButton']), [
    'Button',
  ]);
  assert.deepEqual(componentsUsedIn('<template><icon-button /></template>', ['IconButton']), ['IconButton']);
  assert.deepEqual(componentsUsedIn('<ButtonGroup />', ['Button']), []);
});

test('every journey that uses a changed component is affected, even when the survey proposed none', () => {
  const changed = changedComponents(['Button'], ['src/Button.tsx']);
  const forced = journeysUsingChangedComponents(
    [
      { name: 'Twenty test', slug: 'twenty-test', states: [{ code: '<Card />' }, { code: '<Button>Go</Button>' }] },
      { name: 'Empty state', slug: 'empty-state', states: [{ code: '<p>Nothing here</p>' }] },
    ],
    changed,
    new Set(),
  );
  assert.equal(forced.length, 1);
  assert.equal(forced[0].slug, 'twenty-test');
  assert.equal(forced[0].estStateCount, 2);
  assert.deepEqual(forced[0].keyFiles, ['src/Button.tsx']);
  assert.match(forced[0].summary, /uses Button, which this change modifies/);
});

test('a journey the survey already proposed is not added twice', () => {
  const changed = changedComponents(['Button'], ['src/Button.tsx']);
  const journeys = [{ name: 'Checkout', slug: 'checkout', states: [{ code: '<Button />' }] }];
  assert.deepEqual(journeysUsingChangedComponents(journeys, changed, new Set(['checkout'])), []);
  assert.deepEqual(journeysUsingChangedComponents(journeys, new Map(), new Set()), []);
});
