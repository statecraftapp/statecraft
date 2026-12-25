// Node CLI entry that the daemon shells out to for state-JSX validation.
// Bundled by `vite.state-validator.config.ts` into a single `.mjs` that the
// Rust crate includes via `include_str!` and drops into `$TMPDIR` at runtime.
//
// The validator logic lives in `./stateValidatorCore.ts` so the journey-
// worker can import it directly. This file is the stdin/stdout CLI adapter
// only.
//
// Contract with the Rust caller (see `daemon/core/src/state_validator.rs`):
// - Input: JSON envelope on stdin via `--stdin-json` (single-shot) or
//   `--ndjson` (persistent line-delimited JSON server, one request object per
//   line, one JSON response object per line, clean exit 0 on stdin EOF).
//   Request shape:
//     { code: string, scope: string[], scopeNamespaces: string[],
//       framework: 'react'|'vue',
//       scopeAliases?: string[], bundleExports?: string[] }
//   `scope` is the union of components reachable in this state's design
//   system; `scopeNamespaces` is the list of namespace aliases (e.g. "Icons"
//   from `additionalModules[].scopeNamespace`). Both empty when the project
//   has no DS — in that case the unresolved-identifier check downgrades to
//   a `scopeUnknown` warning (severity:'warning'), exit code still 0.
//   `bundleExports` and `scopeAliases` are optional; older daemons that
//   don't send them get the v1 behavior.
// - Output: a single JSON object on stdout (per request in `--ndjson` mode)
//   with shape:
//     { ok: boolean, errors: ErrorJson[] }
// - Exit codes (single-shot): 0 = ok (no errors of severity 'error'),
//   1 = had errors, 2 = infra failure (couldn't read input, parser bundle bug).
// - Exit codes (`--ndjson`): 0 = clean EOF on stdin, 2 = infra failure.
// - Stderr: human-readable progress / error context. Free-form.

import { argv, exit, stderr, stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline';

import { validate, type ValidateInput } from './stateValidatorCore';

interface Args {
  stdinJson: boolean;
  ndjson: boolean;
}

// The Rust caller deserializes every error into its own `ErrorClass` enum
// (`daemon/core/src/state_validator.rs`), which knows these four names and
// nothing else — an unrecognized one fails `serde_json::from_str` on the
// WHOLE result, so one warning the daemon can't name turns a healthy state
// into an `InfraError`. So this list is that enum's contract, not a
// per-class opinion: a class the core adds is invisible to the CLI until
// it is added on both sides. The core still emits the full set for
// in-process callers (e.g. the journey-worker).
//
// `scopeUnknown` is the original member and also preserves the v1 contract
// ("empty scope = skip the check entirely"); `unknownClassName` and
// `colorLiteralMatchesToken` are inert from here anyway, since this
// envelope never populates `cssClassNames` or `tokens`.
const RUST_KNOWN_CLASSES: ReadonlySet<string> = new Set([
  'bannedIdentifier',
  'parse',
  'unresolvedIdentifier',
  'runtime',
]);

function parseArgs(list: string[]): Args {
  const args: Args = { stdinJson: false, ndjson: false };
  for (let i = 0; i < list.length; i++) {
    const arg = list[i];
    if (arg === '--stdin-json') {
      args.stdinJson = true;
    } else if (arg === '--ndjson') {
      args.ndjson = true;
    } else if (arg === '--help' || arg === '-h') {
      stderr.write('Usage: state-validator (--stdin-json | --ndjson)\n');
      exit(0);
    } else {
      stderr.write(`unknown arg ${JSON.stringify(arg)}\n`);
      exit(2);
    }
  }
  return args;
}

function parseEnvelope(raw: string): ValidateInput {
  const parsed = JSON.parse(raw) as Partial<ValidateInput>;
  if (typeof parsed.code !== 'string') {
    throw new Error('envelope must contain `code: string`');
  }
  return {
    code: parsed.code,
    scope: Array.isArray(parsed.scope) ? parsed.scope.filter((s): s is string => typeof s === 'string') : [],
    scopeNamespaces: Array.isArray(parsed.scopeNamespaces)
      ? parsed.scopeNamespaces.filter((s): s is string => typeof s === 'string')
      : [],
    framework: parsed.framework === 'vue' ? 'vue' : 'react',
    scopeAliases: Array.isArray(parsed.scopeAliases)
      ? parsed.scopeAliases.filter((s): s is string => typeof s === 'string')
      : undefined,
    bundleExports: Array.isArray(parsed.bundleExports)
      ? parsed.bundleExports.filter((s): s is string => typeof s === 'string')
      : undefined,
  };
}

function runValidation(envelope: ValidateInput): { ok: boolean; errors: ReturnType<typeof validate>['errors'] } {
  const result = validate(envelope);
  const cliErrors = result.errors.filter((e) => RUST_KNOWN_CLASSES.has(e.class));
  const cliOk = cliErrors.every((e) => (e.severity ?? 'error') !== 'error');
  return { ok: cliOk, errors: cliErrors };
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function runNdjsonServer(): void {
  // Redirect console stdout helpers to stderr so no dependency or helper can
  // ever corrupt stdout NDJSON framing.
  const redirectToStderr = (...args: unknown[]): void => {
    console.error(...args);
  };
  console.log = redirectToStderr;
  console.info = redirectToStderr;
  console.debug = redirectToStderr;

  stdout.on('error', () => {
    exit(0);
  });

  const rl = createInterface({ input: stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (line.trim().length === 0) {
      return;
    }
    let envelope: ValidateInput;
    try {
      envelope = parseEnvelope(line);
    } catch (err) {
      stderr.write(
        `failed to read input: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      exit(2);
      return;
    }

    try {
      const response = runValidation(envelope);
      stdout.write(JSON.stringify(response) + '\n');
    } catch (err) {
      stderr.write(
        `state-validator crashed: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
      );
      exit(2);
    }
  });

  // Exit cleanly on stdin EOF so a hard crash (SIGKILL) of the Rust daemon
  // never leaves an orphan node process behind.
  rl.on('close', () => {
    exit(0);
  });
}

async function main(): Promise<void> {
  const args = parseArgs(argv.slice(2));
  if (args.ndjson) {
    runNdjsonServer();
    return;
  }
  if (!args.stdinJson) {
    stderr.write('must pass --stdin-json or --ndjson\n');
    exit(2);
    return;
  }

  let envelope: ValidateInput;
  try {
    const raw = await readAllStdin();
    envelope = parseEnvelope(raw);
  } catch (err) {
    stderr.write(
      `failed to read input: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    exit(2);
    return;
  }

  try {
    const response = runValidation(envelope);
    stdout.write(JSON.stringify(response) + '\n');
    exit(response.ok ? 0 : 1);
  } catch (err) {
    stderr.write(
      `state-validator crashed: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
    );
    exit(2);
  }
}

void main();
