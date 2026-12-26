// Stdin/stdout CLI adapter around `./stateValidatorCore.ts`, bundled by
// `vite.state-validator.config.ts` and embedded in the Rust daemon
// (`daemon/core/src/state_validator.rs`).
//
// Modes: `--stdin-json` (single-shot; exit 0=ok, 1=errors, 2=infra) or
// `--ndjson` (line-delimited server; exit 0 on stdin EOF, 2=infra).
// Request: `{ code, scope, scopeNamespaces, framework: 'react'|'vue',
//   scopeAliases?, bundleExports? }` (empty scope downgrades unresolved
//   identifiers to `scopeUnknown` warning).
// Response on stdout: `{ ok: boolean, errors: ErrorJson[] }`; stderr is free-form.

import { argv, exit, stderr, stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline';

import { validate, type ValidateInput } from './stateValidatorCore';

interface Args {
  stdinJson: boolean;
  ndjson: boolean;
}

// Must match the `ErrorClass` enum in `daemon/core/src/state_validator.rs`:
// an unrecognized class fails `serde_json::from_str` for the whole result as
// `InfraError`. New classes from `stateValidatorCore` must be added on both sides.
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
