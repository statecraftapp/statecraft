import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildExportSystemPrompt } from '../export/prompts.js';

test('the agent is told about 1 component as 1, with its source path', () => {
  const prompt = buildExportSystemPrompt({
    framework: 'react',
    exportUnit: 'component',
    repo: 'acme/ui',
    baseBranch: 'main',
    allowDependencyChanges: false,
    ending: 'pull-request',
    componentSet: { dsName: 'Acme UI', components: [{ name: 'Button', sourcePath: 'src/ui/button.tsx' }] },
  });
  assert.match(prompt, /COVERS ONE COMPONENT from Acme UI: Button \(src\/ui\/button\.tsx\)/);
  assert.doesNotMatch(prompt, /SEVERAL COMPONENTS/);
  assert.doesNotMatch(prompt, /assemble the states/);
});
