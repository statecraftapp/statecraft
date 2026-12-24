import assert from 'node:assert/strict';
import { test } from 'node:test';
import { devServerCalloutContent } from '../devServerStatusText';

test('startup failure formats heading, plugin reason, fallback note, and manifest fix', () => {
  const content = devServerCalloutContent({
    status: 'failed',
    source: 'personal',
    startedAtMs: 100,
    error: {
      title: 'The `vite:dts` plugin failed',
      detail: 'Cannot find tsconfig.build.json.',
      suggestion: 'If this plugin is only needed for the whole app, add `vite:dts` to `build.pluginFilter.exclude` in statecraft.yaml.',
    },
    warnings: [],
  });
  assert.equal(content.title, 'Live editing is off: the dev server did not start');
  assert.equal(content.paragraphs[0], 'The `vite:dts` plugin failed. Cannot find tsconfig.build.json.');
  assert.match(content.paragraphs[1], /published bundle/);
  assert.match(content.paragraphs[2], /build\.pluginFilter\.exclude/);
});

test('multi-line failure details render in a separate preWrap block', () => {
  const content = devServerCalloutContent({
    status: 'failed',
    source: 'personal',
    startedAtMs: 120,
    error: {
      title: 'The `custom-plugin` plugin failed',
      detail: 'vite.config.ts:12:4\n  12 | badCall()\n     | ^',
      suggestion: null,
    },
    warnings: [],
  });
  assert.equal(content.blocks[0].text, 'The `custom-plugin` plugin failed.');
  assert.equal(content.blocks[0].preWrap, undefined);
  assert.equal(content.blocks[1].text, 'vite.config.ts:12:4\n  12 | badCall()\n     | ^');
  assert.equal(content.blocks[1].preWrap, true);
});

test('personal failure while team server is running explains frames use the team server', () => {
  const content = devServerCalloutContent(
    {
      status: 'failed',
      source: 'personal',
      startedAtMs: 150,
      error: {
        title: 'The dev server did not start',
        detail: 'Port bind failed.',
        suggestion: null,
      },
      warnings: [],
    },
    { teamRunning: true },
  );
  assert.equal(content.title, 'Local live editing is off: the dev server did not start');
  assert.match(content.paragraphs[1], /team server's dev server/);
});

test('stopped team server notes when a personal dev server is registered', () => {
  const content = devServerCalloutContent(
    {
      status: 'failed',
      source: 'team',
      startedAtMs: 200,
      error: {
        title: 'The dev server stopped',
        detail: 'The dev server exited with code 137.',
        suggestion: null,
      },
      warnings: [],
    },
    { personalRunning: true },
  );
  assert.equal(content.title, 'Team server live editing is off: the dev server stopped');
  assert.equal(content.paragraphs[0], 'The dev server exited with code 137.');
  assert.match(content.paragraphs[1], /personal dev server registered to your account is running/);
});

test('running dev server with warnings shows warning title and each warning', () => {
  const content = devServerCalloutContent({
    status: 'running',
    source: 'personal',
    startedAtMs: 300,
    warnings: [
      {
        code: 'excluded_plugin_settings_unreadable',
        message: 'Could not read the config settings that excluded plugins add, so the dev server goes without them: exit code 1',
      },
      {
        code: 'repo_modified_by_dev_server',
        message: 'The dev server wrote 1 path(s) into your repo: src/components.d.ts. Add the one that wrote the files to `build.pluginFilter.exclude` in statecraft.yaml.',
      },
    ],
  });
  assert.equal(content.title, 'Live server warnings (2)');
  assert.equal(content.paragraphs.length, 2);
  assert.match(content.paragraphs[0], /excluded plugins add/);
  assert.match(content.paragraphs[1], /src\/components\.d\.ts/);
});
