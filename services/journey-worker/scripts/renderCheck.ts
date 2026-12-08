// Node CLI entry behind `statecraft project check`.
//
// Bundled by `vite.render-check.config.ts` into a single `.mjs` that the Rust
// crate includes via `include_str!` and drops into `$TMPDIR` at runtime — the
// same shape as `bundleLoadCheck.ts` and `stateValidatorCore.ts`.
//
// Issue #285. A state that throws when it mounts is invisible to every signal
// an agent can reach. The static check is a parse and a scope lookup, so it
// sees nothing; the runtime check needs a human with the canvas open in a
// browser, which for an agent or a CI job is never. `_status.md` reported
// `Status: **OK**` for five states of which three rendered "This state can't
// render", and the only evidence anywhere was a browser console:
//
//   Error: `FormField` must be used within `Form`
//
// The renderer this drives has existed since 2026-05 and is well tested: it is
// the same `renderHarness.ts` the journey-import and DS-import agents use, so
// the answers it gives here are the answers those agents already act on. All
// that was missing was a way to ask it about a project nobody just built.
//
// It runs on demand rather than on a loop, because the audience is agents. A
// person editing a state has the canvas open and can see the frame; an agent
// has no eyes and needs a command. That is also why it is a local spawn rather
// than a queued job: a command an agent runs has to answer in seconds.
//
// What it catches: anything that throws synchronously while rendering — a
// missing context provider, an undefined access, an unresolved component.
// What it does not: effects, layout, and anything that only happens once the
// component is on a real laid-out page, because there is no browser here.
// A component that renders the wrong thing without throwing (React 19's
// `react-is` refusing React 18 elements, say) comes back green. See
// `renderHarness.ts` for the full statement of that boundary.
//
// Contract with the Rust caller (`daemon/core/src/render_check.rs`):
// - Input: JSON on stdin via `--stdin-json`:
//     { framework: 'react'|'vue', bundleJsPath: string,
//       states: [{ stateId: string, name: string, code: string }] }
// - Output: one JSON object on stdout (`Result` below).
// - Exit codes: 0 = every state rendered, 1 = at least one did not (the JSON
//   is still on stdout), 2 = infra failure (bad input, unreadable bundle).
// - Stderr: human-readable context. Free-form.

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

  // `renderDsComponents` is the file-path loader, and the path matters beyond
  // convenience: it resolves the bundle's relative chunks against the
  // directory it was read from. A design system that code-splits — Element
  // Plus, Vuetify, anything Nuxt-shaped — is only checkable this way, because
  // over HTTP the chunks are separate URLs with no local tree to walk.
  // A state may have N top-level JSX elements — the canvas normalises with
  // `wrapMultiRootJsx` and the Layer-1 validator mirrors it — but
  // `renderReactSnippet` wraps the source as `(() => (<code>))` with no
  // Fragment. Without this the check reports `parse_error` on source that
  // renders fine on the canvas, which is a false failure in the one command
  // whose premise is that it is more trustworthy than the other signals.
  // Vue needs no equivalent: templates are natively multi-root.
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
