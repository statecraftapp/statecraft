// The child process for `buildTasks/index.ts`. It reads one task from stdin
// and writes one marked result line to stdout.

import { access } from 'node:fs/promises';
import { scanFreeIdentifiers } from '../dsImport/freeIdentifiers.js';
import { renderDsComponents, renderStates } from '../renderHarness.js';
import type { ParsedDs } from '../yamlScope.js';
import { collectBuildLogs } from './buildLogs.js';
import type { CheckBundleRequest, CheckBundleResult, Task } from './index.js';

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function checkBundle(args: CheckBundleRequest): Promise<CheckBundleResult> {
  const out: CheckBundleResult = {};
  try {
    out.scan = await scanFreeIdentifiers(args.bundleJsPath, { defineKeys: args.defineKeys });
  } catch (err) {
    out.scanError = messageOf(err);
  }
  // A CLI without `--emit-bundle` writes no file.
  const emitted = await access(args.bundleJsPath).then(() => true, () => false);
  if (args.components.length === 0 || !emitted) return out;
  try {
    out.render = await renderDsComponents({
      framework: args.framework,
      bundleJsPath: args.bundleJsPath,
      components: args.components,
      // The scan finds names nothing writes down. The render check reports
      // which of those the bundle defines itself as it loads.
      probeGlobals: out.scan?.free.map((f) => f.name) ?? [],
    });
  } catch (err) {
    out.renderError = messageOf(err);
  }
  return out;
}

async function run(task: Task): Promise<unknown> {
  switch (task.kind) {
    case 'checkBundle':
      return checkBundle(task.args);
    case 'renderStates':
      // `renderStates` reads only the fields the request carries.
      return renderStates({ ...task.args, parsedDs: task.args.parsedDs as ParsedDs });
    case 'readBuildLogs':
      return collectBuildLogs(task.args.dirs);
  }
}

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
const { marker, task } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { marker: string; task: Task };

// A component can throw from a timer after its render ended.
process.on('uncaughtException', () => undefined);
process.on('unhandledRejection', () => undefined);

// Kept, because a bundle can replace them.
const write = process.stdout.write.bind(process.stdout);
const exit = process.exit.bind(process);

const result = await run(task).then(
  (value) => ({ ok: true, value }),
  (err: unknown) => ({ ok: false, error: messageOf(err) }),
);
// Exit here, because a bundle can leave timers and sockets open.
write(`\n${marker}${JSON.stringify(result)}\n`, () => exit(0));
