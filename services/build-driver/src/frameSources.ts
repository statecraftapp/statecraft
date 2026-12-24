// Point the CSS tool that scans files for class names at the frame folders.
//
// `build.classScanner` in statecraft.yaml names the tool. Statecraft does not
// work it out from the stylesheets. The change goes into the stylesheets
// listed in `build.styles`, in memory, as the bundler loads them and before
// the tool's own plugin or loader runs:
//
// - `tailwind4` adds an `@source` line for each folder, and an `@source not`
//   line for Statecraft's output folder.
// - `tailwind3` points `@config` at a wrapper config that adds the folders to
//   `content`. The repo's config is `classScanner.config`.

import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { findPackageDir, readPackageJson } from './resolvePackage';
import { DriverError, type ClassScanner } from './types';

export const STYLESHEET = /\.(css|pcss|postcss|scss|sass|less|styl)$/;

export const toPosix = (p: string) => p.split(path.sep).join('/');

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

export interface FrameSourcesContext {
  /** Folders that hold frame files. */
  folders: string[];
  scratch: string;
  /** `build.classScanner`. Absent means no tool scans the frames. */
  scanner?: ClassScanner;
  /** Absolute paths of the `build.styles` files. Only these are changed. */
  styles: string[];
}

/** Check `build.classScanner` before the bundler starts, so a mistake fails early. */
export function checkClassScanner(scanner: ClassScanner | undefined, styles: string[]): void {
  if (!scanner || scanner.tool === 'none') return;
  // UnoCSS's stylesheet is a module its plugin serves, such as `uno.css`.
  // The dev server checks it once the plugins are loaded.
  if (scanner.tool === 'unocss') return;
  if (scanner.tool === 'panda') {
    if (!scanner.config) {
      throw new DriverError(
        'No Panda config given',
        '`build.classScanner` is `panda`, which needs the path to your Panda config.',
        'Set `build.classScanner.config` in statecraft.yaml, for example `{ tool: panda, config: panda.config.ts }`.',
      );
    }
    return;
  }
  if (!styles.some((s) => path.isAbsolute(s))) {
    throw new DriverError(
      'No stylesheet for the class scanner',
      `\`build.classScanner\` is \`${scanner.tool}\`, but \`build.styles\` lists no stylesheet file in the repo.`,
      'List the stylesheet that loads your CSS tool in `build.styles` in statecraft.yaml.',
    );
  }
  if (scanner.tool === 'tailwind3' && !scanner.config) {
    throw new DriverError(
      'No Tailwind config given',
      '`build.classScanner` is `tailwind3`, which needs the path to your Tailwind config.',
      'Set `build.classScanner.config` in statecraft.yaml, for example `tailwind.config.js`.',
    );
  }
}

/** Notes for the build log about how frames are scanned. */
export function classScannerNotes(scanner: ClassScanner | undefined): string[] {
  if (!scanner) {
    return [
      'Classes typed in frames are styled only if a build has seen them. To style new classes straight away, set `build.classScanner` in statecraft.yaml.',
    ];
  }
  return [];
}

/**
 * The stylesheet `code` at `file` with the frame folders added, or `null` when
 * the file is not one of `build.styles` or no tool is named.
 */
export function addFrameSources(code: string, file: string, ctx: FrameSourcesContext): string | null {
  const { folders, scanner } = ctx;
  if (!scanner || folders.length === 0 || !STYLESHEET.test(file)) return null;
  // Only Tailwind reads the frame folders from a stylesheet.
  if (scanner.tool !== 'tailwind4' && scanner.tool !== 'tailwind3') return null;
  const target = real(file);
  if (!ctx.styles.some((s) => path.isAbsolute(s) && real(s) === target)) return null;
  if (scanner.tool === 'tailwind4') {
    const lines = folders.map((f) => `@source ${JSON.stringify(toPosix(f))};`);
    // Tailwind finds sources itself, and skips only what `.gitignore` lists in
    // a Git repository. In a folder outside Git it scans Statecraft's output
    // too: every class name in the built JavaScript ends up in the CSS, and
    // webpack stops watching the frame folders after a few rebuilds.
    if (supportsSourceNot(path.dirname(file))) {
      lines.push(`@source not ${JSON.stringify(toPosix(path.join(real(ctx.scratch), 'dist')))};`);
    }
    return `${code}\n${lines.join('\n')}\n`;
  }
  // tailwind3
  const wrapper = writeTailwind3Wrapper(scanner.config!, folders, ctx.scratch);
  // Tailwind 3 takes only a path relative to the stylesheet.
  let rel = toPosix(path.relative(path.dirname(file), wrapper));
  if (!rel.startsWith('.')) rel = `./${rel}`;
  const rest = code.replace(/@config\s+["'][^"']+["']\s*;?/, '');
  return insertAfterLeadingImports(rest, `@config ${JSON.stringify(rel)};\n`, /\.(?:s[ac]ss|less)(?:\?|$)/.test(file));
}

const sourceNot = new Map<string, boolean>();

/** Whether the Tailwind installed for `dir` reads `@source not`, added in 4.1. */
function supportsSourceNot(dir: string): boolean {
  const pkg = findPackageDir('tailwindcss', dir);
  if (!pkg) return false;
  let known = sourceNot.get(pkg);
  if (known === undefined) {
    const [major, minor] = String(readPackageJson(pkg).version ?? '').split('.').map(Number);
    known = major > 4 || (major === 4 && minor >= 1);
    sourceNot.set(pkg, known);
  }
  return known;
}

/**
 * Statements that must stay at the top of a stylesheet. CSS ignores an
 * `@import` that comes after any other statement, and Sass rejects `@use` and
 * `@forward` after other rules, so nothing may be inserted before them.
 */
const LEADING_AT_RULE = /^@(?:charset|import|layer|use|forward)\b/i;

/**
 * `code` with `insert` placed after its leading comments and its `@charset`,
 * `@import`, `@layer a, b;`, `@use` and `@forward` statements. `lineComments`
 * is for Sass and Less, where `//` starts a comment; in CSS it does not.
 */
export function insertAfterLeadingImports(code: string, insert: string, lineComments = false): string {
  const n = code.length;
  const afterString = (j: number) => {
    const quote = code[j];
    for (j += 1; j < n && code[j] !== quote && code[j] !== '\n'; j += 1) if (code[j] === '\\') j += 1;
    return j + 1;
  };
  const afterBlockComment = (j: number) => {
    const k = code.indexOf('*/', j + 2);
    return k < 0 ? n : k + 2;
  };
  const afterLine = (j: number) => {
    const k = code.indexOf('\n', j);
    return k < 0 ? n : k + 1;
  };
  /** The end of the statement starting at `j`, or -1 if it is a block. */
  const afterStatement = (j: number) => {
    let depth = 0;
    while (j < n) {
      const c = code[j];
      if (c === '"' || c === "'") j = afterString(j);
      else if (code.startsWith('/*', j)) j = afterBlockComment(j);
      else if (lineComments && depth === 0 && code.startsWith('//', j)) j = afterLine(j);
      else if (c === '{' && depth === 0) return -1;
      else if (c === ';' && depth === 0) return j + 1;
      else {
        if (c === '(') depth += 1;
        else if (c === ')') depth = Math.max(0, depth - 1);
        j += 1;
      }
    }
    return -1;
  };

  let end = 0;
  while (end < n) {
    if (/\s/.test(code[end])) end += 1;
    else if (code.startsWith('/*', end)) end = afterBlockComment(end);
    else if (lineComments && code.startsWith('//', end)) end = afterLine(end);
    else if (LEADING_AT_RULE.test(code.slice(end, end + 10))) {
      const next = afterStatement(end);
      if (next < 0) break;
      end = next;
    } else break;
  }
  const head = code.slice(0, end);
  if (head.trim() === '') return `${insert}${code}`;
  return `${head}${head.endsWith('\n') ? '' : '\n'}${insert}${code.slice(end)}`;
}

function readIfExists(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Writes the files that frame scanning needs before a live server starts. The
 * Tailwind 3 wrapper is a dependency of the stylesheet, so writing it for the
 * first time while frames are open reloads them.
 */
export function prepareFrameSources(ctx: FrameSourcesContext): void {
  if (ctx.scanner?.tool === 'tailwind3' && ctx.scanner.config && ctx.folders.length > 0) {
    writeTailwind3Wrapper(ctx.scanner.config, ctx.folders, ctx.scratch);
  }
}

/** A config that loads the repo's Tailwind 3 config and adds the frame folders to `content`. */
export function writeTailwind3Wrapper(userConfig: string, folders: string[], scratch: string): string {
  const wrapper = path.join(scratch, 'statecraft-tailwind.config.mjs');
  const globs = folders.map((f) => `${toPosix(f)}/**/*`);
  const source = [
    "// Generated by Statecraft: the repo's Tailwind config, plus the frame folders.",
    `import userConfig from ${JSON.stringify(userConfig)};`,
    'const base = (userConfig && userConfig.default) || userConfig;',
    `const frames = ${JSON.stringify(globs)};`,
    'const content = Array.isArray(base.content)',
    '  ? [...base.content, ...frames]',
    '  : { ...base.content, files: [...((base.content && base.content.files) || []), ...frames] };',
    'export default { ...base, content };',
    '',
  ].join('\n');
  // Tailwind 3 makes its config a dependency of the stylesheet, so a bundler
  // that watches it reloads the page when the file is written. The stylesheet
  // is compiled again on every reload, so writing the same file each time
  // reloads frames in a loop.
  if (readIfExists(wrapper) !== source) writeFileSync(wrapper, source);
  return wrapper;
}
