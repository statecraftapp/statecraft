#!/usr/bin/env node
// The Node version and package manager to set up on the runner. They come
// only from what the repo declares, the same as in the Statecraft desktop app
// and CLI:
//
// - Node: the `node:` block in statecraft.yaml. With no block the build uses
//   the runner's Node.
// - Package manager: `install.packageManager` in statecraft.yaml, or the
//   `packageManager` field in the install folder's package.json.
//
// `.nvmrc`, `.node-version`, `engines.node` and lockfiles are never read.
//
// Usage: node read-toolchain.cjs <repo-root> <manifest path, relative to the root>
//
// Prints `node-version=…`, `pkg-manager=…` and `pnpm-version=…` lines, and
// appends them to $GITHUB_OUTPUT when it is set. Exits 1 with an `::error::`
// line when the repo declares something that cannot be used.
//
// This file has a copy in each action's scripts folder, because each action
// is mirrored to a repository of its own and must not reach outside its
// folder. Keep the copies the same: a test checks that they are.

'use strict';

const fs = require('node:fs');
const path = require('node:path');

class ToolchainError extends Error {
  constructor(title, message) {
    super(message);
    this.title = title;
  }
}

// ---------- Reading statecraft.yaml ----------
//
// Only the `node:` and `install:` blocks are read, and only their plain
// key-value pairs, written as a block or on one line as `{ … }`. Anything
// else in those two blocks that this reader cannot read with certainty, such
// as an anchor or a multi-line value, is an error rather than a guess.

function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function scalar(raw, where) {
  const text = raw.trim();
  if (text === '' || text === '~' || text === 'null') return { value: null, quoted: false };
  if (text.startsWith('"')) {
    if (!text.endsWith('"') || text.length < 2) throw cannotRead(where);
    try {
      return { value: JSON.parse(text), quoted: true };
    } catch {
      throw cannotRead(where);
    }
  }
  if (text.startsWith("'")) {
    if (!text.endsWith("'") || text.length < 2) throw cannotRead(where);
    return { value: text.slice(1, -1).replace(/''/g, "'"), quoted: true };
  }
  if (/^[&*!|>{[]/.test(text)) throw cannotRead(where);
  return { value: text, quoted: false };
}

function cannotRead(where) {
  return new ToolchainError(
    'Cannot read statecraft.yaml',
    `The action cannot read \`${where}\` in statecraft.yaml. Write it as a plain value, such as \`version: "22.12.0"\`.`,
  );
}

function splitFlow(body) {
  const parts = [];
  let quote = null;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === ',') {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts.map((p) => p.trim()).filter(Boolean);
}

/**
 * The top-level block `name` as `{ key: { value, quoted } }`, with only the
 * keys in `wanted`. `null` when the block is missing or empty.
 */
function readBlock(text, name, wanted) {
  const lines = text.split(/\r?\n/).map(stripComment);
  const head = lines.findIndex((l) => l.startsWith(`${name}:`));
  if (head === -1) return null;
  const rest = lines[head].slice(name.length + 1).trim();
  const out = {};
  if (rest.startsWith('{')) {
    if (!rest.endsWith('}')) throw cannotRead(name);
    for (const part of splitFlow(rest.slice(1, -1))) {
      const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(part);
      if (!m) throw cannotRead(name);
      if (wanted.includes(m[1])) out[m[1]] = scalar(m[2], `${name}.${m[1]}`);
    }
    return out;
  }
  if (rest !== '') {
    if (scalar(rest, name).value === null) return null;
    throw cannotRead(name);
  }
  let indent = null;
  for (let i = head + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') continue;
    if (!/^\s/.test(line)) break;
    const lead = line.length - line.trimStart().length;
    if (indent === null) indent = lead;
    if (lead > indent) continue;
    if (lead < indent) throw cannotRead(name);
    const m = /^([A-Za-z_][\w-]*)\s*:(?:\s+(.*))?$/.exec(line.trim());
    if (!m) {
      if (line.trim().startsWith('-')) throw cannotRead(name);
      continue;
    }
    if (!wanted.includes(m[1])) continue;
    const value = m[2] ?? '';
    const next = lines.slice(i + 1).find((l) => l.trim() !== '');
    const nested = value.trim() === '' && next !== undefined && next.length - next.trimStart().length > indent;
    if (nested) throw cannotRead(`${name}.${m[1]}`);
    out[m[1]] = scalar(value, `${name}.${m[1]}`);
  }
  return Object.keys(out).length > 0 || indent !== null ? out : null;
}

// ---------- The rules ----------
//
// The checks and messages match `parse_node` and `parse_install` in
// `daemon/core/src/live_source/manifest.rs`, and the "Package manager not
// set" error in `daemon/core/src/importer/bundler.rs`.

const isExactVersion = (s) => /^v?\d+(\.\d+){0,2}$/.test(s.trim());
const isFullVersion = (s) => /^\d+\.\d+\.\d+$/.test(s.trim());
const looksLikeNumber = (s) => /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s.trim());

function nodeVersion(manifestPath, text) {
  const block = readBlock(text, 'node', ['version', 'manager']);
  if (block === null) return '';
  const at = `manifest at ${manifestPath}`;
  const version = block.version;
  if (version && !version.quoted && version.value !== null && looksLikeNumber(version.value)) {
    throw new ToolchainError(
      'Node version not in quotes',
      `${at}: \`node.version\` must be in quotes, such as \`version: "22.12.0"\`. YAML reads an unquoted version as a number and can drop digits, so \`22.10\` becomes 22.1. This one was read as ${Number(version.value)}.`,
    );
  }
  const v = version?.value?.trim();
  if (!v) {
    throw new ToolchainError(
      'Node version not set',
      `${at}: \`node:\` needs \`version\`, for example \`node: { version: "22.12.0" }\` or \`node: { manager: fnm, version: "22.12.0" }\`.`,
    );
  }
  const manager = block.manager?.value?.trim();
  if (manager && !['nvm', 'fnm', 'volta'].includes(manager.toLowerCase())) {
    throw new ToolchainError('Unknown Node version manager', `${at}: \`node.manager\` must be nvm, fnm or volta. Got \`${manager}\`.`);
  }
  const valid = manager ? isFullVersion(v) : isExactVersion(v) && !v.startsWith('v');
  if (!valid) {
    throw new ToolchainError(
      'Node version not valid',
      `${at}: \`node.version\` must be a version such as \`22.12.0\`. With \`node.manager\` set it must have all 3 parts. Got \`${v}\`.`,
    );
  }
  return v;
}

const PACKAGE_MANAGER_MISSING_FIX =
  'Add `install.packageManager: pnpm` (or npm, yarn, bun) to statecraft.yaml, or set `packageManager` in package.json.';

function packageManager(manifestPath, text) {
  const install = readBlock(text, 'install', ['packageManager', 'installCwd', 'installCommand']) ?? {};
  const manifestDir = path.dirname(manifestPath);
  const cwdRaw = install.installCwd?.value?.trim();
  const installCwd = cwdRaw && cwdRaw !== '.' && cwdRaw !== './' ? path.resolve(manifestDir, cwdRaw) : manifestDir;

  // `installCommand` runs as written and replaces `packageManager`.
  const declared = install.installCommand?.value?.trim() ? null : install.packageManager?.value?.trim();
  let name = null;
  let version = null;
  let fromPackageJson = false;
  if (declared) {
    const at = declared.indexOf('@');
    name = (at === -1 ? declared : declared.slice(0, at)).toLowerCase();
    version = at === -1 ? null : declared.slice(at + 1);
    const versionOk = version === null || /^[A-Za-z0-9.+-]+$/.test(version);
    if (!['npm', 'pnpm', 'yarn', 'bun'].includes(name) || !versionOk) {
      throw new ToolchainError(
        'Package manager not valid',
        `manifest at ${manifestPath}: \`install.packageManager\` must be npm, pnpm, yarn or bun, with an optional version such as \`pnpm@12.3.4\`. Got \`${declared}\`.`,
      );
    }
  } else {
    const field = packageManagerField(installCwd);
    if (field) {
      name = field.name;
      version = field.version;
      fromPackageJson = true;
    }
  }

  if (!name) {
    // With `installCommand`, the command installs the packages, and no
    // package manager needs setting up.
    if (install.installCommand?.value?.trim()) return { name: '', pnpmVersion: '' };
    throw new ToolchainError(
      'Package manager not set',
      `Statecraft does not know which package manager ${installCwd} uses. It does not guess from lockfiles. ${PACKAGE_MANAGER_MISSING_FIX}`,
    );
  }
  if (name === 'bun') {
    throw new ToolchainError(
      'Bun is not supported here',
      'This action sets up npm, pnpm or Yarn, and the repo declares bun. Build this design system with the Statecraft desktop app or CLI.',
    );
  }
  let pnpmVersion = '';
  if (name === 'pnpm') {
    pnpmVersion = version ?? '';
    if (!pnpmVersion && !fromPackageJson) {
      const field = packageManagerField(installCwd);
      if (field?.name === 'pnpm') pnpmVersion = field.version ?? '';
    }
    if (!pnpmVersion) {
      throw new ToolchainError(
        'pnpm version not set',
        'The repo declares pnpm with no version, and the runner needs one to set up pnpm. Add one, such as `install.packageManager: pnpm@9.15.0` in statecraft.yaml, or set `packageManager` in package.json.',
      );
    }
  }
  return { name, pnpmVersion };
}

/** The `packageManager` field of `<dir>/package.json`, without a `+sha…` suffix. */
function packageManagerField(dir) {
  let json;
  try {
    json = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
  const raw = json?.packageManager;
  if (typeof raw !== 'string') return null;
  const spec = raw.split('+')[0].trim();
  const at = spec.indexOf('@');
  if (at <= 0) return null;
  const name = spec.slice(0, at).trim();
  if (!['npm', 'pnpm', 'yarn', 'bun'].includes(name)) return null;
  return { name, version: spec.slice(at + 1) || null };
}

// ---------- Main ----------

function main() {
  const [repoRoot = process.cwd(), manifestRel = 'statecraft.yaml'] = process.argv.slice(2);
  for (const [input, env] of [
    ['node-version', 'INPUT_NODE_VERSION'],
    ['package-manager', 'INPUT_PACKAGE_MANAGER'],
  ]) {
    if ((process.env[env] ?? '').trim()) {
      throw new ToolchainError(
        `The ${input} input is not used`,
        `Remove the \`${input}\` input. The action reads the Node version from the \`node:\` block in statecraft.yaml, and the package manager from \`install.packageManager\` in statecraft.yaml or \`packageManager\` in package.json. The desktop app and CLI read the same places, so every build uses the same tools.`,
      );
    }
  }
  const manifestPath = path.resolve(repoRoot, manifestRel);
  let text;
  try {
    text = fs.readFileSync(manifestPath, 'utf8');
  } catch {
    throw new ToolchainError(
      'statecraft.yaml not found',
      `There is no statecraft.yaml at ${manifestPath}. The action reads the Node version and package manager from it. Check the \`manifest\` input, and that the repository is checked out before this step.`,
    );
  }
  const node = nodeVersion(manifestPath, text);
  const pm = packageManager(manifestPath, text);
  if (!node) console.log("statecraft.yaml has no `node:` block, so the build uses the runner's Node.");
  const lines = [`node-version=${node}`, `pkg-manager=${pm.name}`, `pnpm-version=${pm.pnpmVersion}`];
  for (const line of lines) console.log(line);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
}

try {
  main();
} catch (err) {
  if (!(err instanceof ToolchainError)) throw err;
  console.log(`::error title=${err.title}::${err.message}`);
  process.exit(1);
}
