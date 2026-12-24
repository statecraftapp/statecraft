// Node CLI entry that the daemon shells out to for design-system validation.
// Bundled by `vite.validator.config.ts` into a single `.mjs` that the Rust
// crate includes via `include_str!` and drops into `$TMPDIR` at runtime.
// This file does no imports of its own beyond the validator — the
// bundler handles `yaml` / `zod`.
//
// Contract with the Rust caller:
// - Input: YAML via `--file <path>` OR JSON envelope on stdin via
//   `--stdin-json`. The JSON envelope is `{ "yaml": "<text>" }` with
//   optional `skipBundleFetch: true`.
// - Output: a single JSON object on stdout matching the
//   `ValidationResult` shape from `src/adapters/validateForCli.ts`.
// - Exit codes: 0 = ok, 1 = validation failed (result.ok === false),
//   2 = infra failure (couldn't read input, threw outside validator).
// - Stderr: human-readable progress / error context. Free-form.

import { readFileSync } from 'node:fs';
import { argv, exit, stderr, stdin, stdout } from 'node:process';
import { validateDesignSystem } from '../src/adapters/validateForCli';

interface Args {
  file?: string;
  stdinJson: boolean;
  skipBundleFetch: boolean;
}

function parseArgs(list: string[]): Args {
  const args: Args = { stdinJson: false, skipBundleFetch: false };
  for (let i = 0; i < list.length; i++) {
    const arg = list[i];
    if (arg === '--file') {
      args.file = list[++i];
    } else if (arg === '--stdin-json') {
      args.stdinJson = true;
    } else if (arg === '--skip-bundle-fetch') {
      args.skipBundleFetch = true;
    } else if (arg === '--help' || arg === '-h') {
      stderr.write(
        'Usage: validator --file <path.yaml> [--skip-bundle-fetch]\n' +
          '       validator --stdin-json [--skip-bundle-fetch]\n',
      );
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

async function main(): Promise<void> {
  const args = parseArgs(argv.slice(2));
  let yaml: string;
  // stdin envelope can override the CLI flag, so callers like the Rust
  // validator can set it per-invocation without respawning with a
  // different argv.
  let skipBundleFetch = args.skipBundleFetch;
  try {
    if (args.stdinJson) {
      const raw = await readAllStdin();
      const envelope = JSON.parse(raw) as {
        yaml?: unknown;
        skipBundleFetch?: unknown;
      };
      if (typeof envelope.yaml !== 'string') {
        throw new Error('stdin JSON envelope must be { "yaml": "<text>" }');
      }
      yaml = envelope.yaml;
      if (typeof envelope.skipBundleFetch === 'boolean') {
        skipBundleFetch = envelope.skipBundleFetch;
      }
    } else if (args.file) {
      yaml = readFileSync(args.file, 'utf8');
    } else {
      stderr.write('must pass --file <path> or --stdin-json\n');
      exit(2);
      return;
    }
  } catch (err) {
    stderr.write(
      `failed to read input: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    exit(2);
    return;
  }

  try {
    const result = await validateDesignSystem(yaml, {
      skipBundleFetch,
    });
    stdout.write(JSON.stringify(result) + '\n');
    exit(result.ok ? 0 : 1);
  } catch (err) {
    // Anything thrown outside the validator itself — e.g. a bug in our
    // bundle, not a user YAML problem. Surface as infra failure so
    // callers can distinguish from "your YAML is broken".
    stderr.write(
      `validator crashed: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
    );
    exit(2);
  }
}

void main();
