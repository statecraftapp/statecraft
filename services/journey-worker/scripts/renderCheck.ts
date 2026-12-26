// Node CLI entry behind `statecraft project check`.
// Bundled by `vite.render-check.config.ts` into a `.mjs` embedded via
// `include_str!` in Rust and dropped into `$TMPDIR` at runtime.
//
// Catches synchronous render throws (missing context provider, undefined
// access, unresolved component); does not catch effects, layout, or
// non-throwing mismatches (see `renderHarness.ts`).
//
// Contract with `daemon/core/src/render_check.rs`:
// - Input (`--stdin-json`): `{ framework: 'react'|'vue', bundleJsPath: string,
//   states: [{ stateId: string, name: string, code: string }] }`
// - Output (stdout): one JSON `Result` object.
// - Exit codes: 0 = all rendered, 1 = at least one failed (JSON still on
//   stdout), 2 = infra failure (bad input, unreadable bundle).
// - Stderr: free-form diagnostic context.

import { argv, exit, stderr, stdin, stdout } from 'node:process';

import { renderDsComponents } from '../src/renderHarness.js';
import { embeddedPeerResolve } from '../src/embeddedPeers.js';
import { fragmentWrapIfMultiRoot } from '../../../scripts/stateValidatorCore.js';

interface StateResult {
  stateId: string;
  name: string;
  ok: boolean;
  error?: { message: string; category: string; module?: string };
}

interface Result {
  ok: boolean;
  results: StateResult[];
  /** Set when nothing could be rendered at all — a bundle that will not load. */
  fatal?: { message: string; module?: string };
  durationMs: number;
}

interface Args {
  stdinJson: boolean;
}

function parseArgs(list: string[]): Args {
  const args: Args = { stdinJson: false };
  for (const arg of list) {
    if (arg === '--stdin-json') {
      args.stdinJson = true;
    } else if (arg === '--help' || arg === '-h') {
      stderr.write('Usage: render-check --stdin-json\n');
      exit(0);
    } else {
      stderr.write(`unknown arg ${JSON.stringify(arg)}\n`);
      exit(2);
    }
  }
  return args;
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

interface StateInput {
  stateId: string;
  name: string;
  code: string;
}

async function main(): Promise<void> {
  const args = parseArgs(argv.slice(2));
  if (!args.stdinJson) {
    stderr.write('render-check requires --stdin-json\n');
    exit(2);
  }

  let input: { framework?: unknown; bundleJsPath?: unknown; states?: unknown };
  try {
    input = JSON.parse(await readAllStdin()) as typeof input;
  } catch (err) {
    stderr.write(`could not parse stdin as JSON: ${(err as Error).message}\n`);
    exit(2);
    return;
  }

  const framework = input.framework;
  if (framework !== 'react' && framework !== 'vue') {
    stderr.write("input.framework must be 'react' or 'vue'\n");
    exit(2);
    return;
  }
  if (typeof input.bundleJsPath !== 'string' || input.bundleJsPath.length === 0) {
    stderr.write('input.bundleJsPath must be a non-empty string\n');
    exit(2);
    return;
  }
  if (!Array.isArray(input.states)) {
    stderr.write('input.states must be an array\n');
    exit(2);
    return;
  }
  const states = input.states as StateInput[];

  const startedAt = Date.now();

  // `renderDsComponents` resolves relative chunks against `bundleJsPath`'s
  // directory (required for code-split bundles). Wrap multi-root React JSX in a
  // Fragment to match the canvas and Layer-1 validator (`renderReactSnippet`
  // wraps source as `(() => (<code>))`); Vue templates are natively multi-root.
  const snippetFor = (code: string) =>
    framework === 'react' ? fragmentWrapIfMultiRoot(code).code : code;

  const run = await renderDsComponents({
    framework,
    bundleJsPath: input.bundleJsPath,
    components: states.map((s) => ({ name: s.stateId, snippet: snippetFor(s.code) })),
    peerResolve: embeddedPeerResolve,
  });

  const byId = new Map(states.map((s) => [s.stateId, s]));
  const result: Result = {
    ok: run.ok,
    results: run.results.map((r) => ({
      stateId: r.name,
      name: byId.get(r.name)?.name ?? r.name,
      ok: r.ok,
      error: r.error
        ? { message: r.error.message, category: r.error.category, module: r.error.module }
        : undefined,
    })),
    fatal: run.fatal,
    durationMs: Date.now() - startedAt,
  };

  stdout.write(`${JSON.stringify(result)}\n`);
  exit(result.ok ? 0 : 1);
}

main().catch((err: unknown) => {
  stderr.write(`render-check crashed: ${(err as Error)?.stack ?? String(err)}\n`);
  exit(2);
});
