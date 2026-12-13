import assert from 'node:assert/strict';
import test from 'node:test';
import {
  changedComponents,
  componentTagNames,
  componentsUsedIn,
  limitAddedRenders,
  MAX_ADDED_RENDERS,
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

test('style, story and module files count for their component', () => {
  const changed = changedComponents(
    ['Button', 'Card.Header', 'Badge', 'Tag'],
    ['src/Button.module.css', 'src/CardHeader.tsx', 'src/Badge.styled.ts', 'src/Tag.css.ts'],
  );
  assert.deepEqual(changed.get('Button'), ['src/Button.module.css']);
  // A dotted tag matches its squashed full name as well as its first part.
  assert.deepEqual(changed.get('Card.Header'), ['src/CardHeader.tsx']);
  assert.deepEqual(changed.get('Badge'), ['src/Badge.styled.ts']);
  assert.deepEqual(changed.get('Tag'), ['src/Tag.css.ts']);
  // A different component whose name starts the same is not matched.
  assert.equal(changedComponents(['Button'], ['src/ButtonGroup.module.css']).size, 0);
});

test('a Vue tag with a run of capitals matches the way Vue hyphenates it', () => {
  assert.deepEqual(componentsUsedIn('<template><d-s-button /></template>', ['DSButton']), ['DSButton']);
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

test('journeys that use the most changed components come first', () => {
  const changed = changedComponents(['Button', 'IconButton'], ['src/Button.tsx', 'src/IconButton.tsx']);
  const forced = journeysUsingChangedComponents(
    [
      { name: 'One', slug: 'one', states: [{ code: '<Button />' }] },
      { name: 'Both', slug: 'both', states: [{ code: '<Button />' }, { code: '<IconButton />' }] },
      { name: 'Other one', slug: 'other-one', states: [{ code: '<IconButton />' }] },
    ],
    changed,
    new Set(),
  );
  assert.deepEqual(
    forced.map((j) => j.slug),
    ['both', 'one', 'other-one'],
  );
  assert.ok(!('usedCount' in forced[0]), 'the stored journey keeps its schema shape');
});

test('60 journeys that use a changed component render 10, and every one stays affected', () => {
  const changed = changedComponents(['Button'], ['src/Button.tsx']);
  const journeys = Array.from({ length: 60 }, (_, i) => ({
    name: `Journey ${i}`,
    slug: `journey-${i}`,
    states: [{ code: '<Button />' }],
  }));
  const forced = journeysUsingChangedComponents(journeys, changed, new Set());
  assert.equal(forced.length, 60);
  const { render, notRendered } = limitAddedRenders(forced);
  assert.equal(MAX_ADDED_RENDERS, 10);
  assert.equal(render.length, 10);
  assert.equal(notRendered.length, 50);
  assert.deepEqual([...render, ...notRendered], forced, 'none are dropped');
  assert.deepEqual(limitAddedRenders(forced.slice(0, 3)), { render: forced.slice(0, 3), notRendered: [] });
});
