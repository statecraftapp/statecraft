// Style frames with the repo's own Panda CSS.
//
// Panda reads its `include` globs only from `panda.config`, and finds `css()`
// calls only in files that import `css` from its generated folder. Frames have
// no imports, and live outside the repo. So Statecraft copies each frame into
// a scan folder of its own, with that import added at the top, and runs a
// second `panda cssgen --watch` that scans only that folder. Its stylesheet,
// which holds only `@layer utilities` and `@layer recipes` blocks, is imported
// after `build.styles`, so it joins the repo's own layer order.
//
// Nothing is written into the repo: `cssgen` writes only its output file.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { findPackageDir, majorOf } from './resolvePackage';
import { DriverError, type ClassScanner } from './types';
import { filesIn, readSmall } from './unocssFrames';

/** Frame files are JSX for React and single-file components for Vue. */
const FRAME_FILE = /\.(?:jsx|tsx|vue)$/;

export interface PandaFrames {
  /** The stylesheet `cssgen` writes. The entry imports it after `build.styles`. */
  cssFile: string;
  /** Stop `cssgen` and the folder watchers. */
  close(): void;
}

/** Where `cssgen` writes, so the entry can import it before Panda starts. */
export function pandaFramesCss(scratch: string): string {
  // A folder of its own, so a bundler's watcher can be told to watch it alone.
  return path.join(scratch, 'panda-out', 'statecraft-panda-frames.css');
}

/** The Panda CLI in the repo, as `node <bin>` arguments. */
function pandaBin(configRoot: string): { bin: string; version: string } {
  const dir = findPackageDir('@pandacss/dev', configRoot);
  if (!dir) {
    throw new DriverError(
      'Panda is not installed',
      '`build.classScanner` is `panda`, but `@pandacss/dev` is not installed in the repo.',
      'Install `@pandacss/dev` in the repo, or set `build.classScanner` to `none` in statecraft.yaml.',
    );
  }
  const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const version = String(pkg.version ?? '0');
  if (majorOf(version) < 2) {
    throw new DriverError(
      'Panda is too old',
      `\`@pandacss/dev\` ${version} is installed. Statecraft scans frames with Panda 2 or later.`,
      'Upgrade Panda in the repo, or set `build.classScanner` to `none` in statecraft.yaml.',
    );
  }
  const binField = typeof pkg.bin === 'string' ? pkg.bin : (pkg.bin?.panda ?? 'bin.js');
  return { bin: path.join(dir, binField), version };
}

/**
 * The import specifier Panda reads `css` from: `importMap` from the config
 * when it names one, otherwise the generated folder. Read from Panda's own
 * resolved config.
 */
export function cssImportSpecifier(config: { outdir?: string; importMap?: unknown }, configRoot: string): string {
  const map = config.importMap;
  if (typeof map === 'string') return `${map}/css`;
  if (map && typeof map === 'object' && typeof (map as { css?: unknown }).css === 'string') return (map as { css: string }).css;
  return path.join(configRoot, config.outdir ?? 'styled-system', 'css');
}

/** The `config.json` section of `panda debug --dry`. */
export function resolvedConfigFrom(debugOutput: string): Record<string, unknown> | null {
  const start = debugOutput.indexOf('--- config.json ---');
  if (start < 0) return null;
  const body = debugOutput.slice(start + '--- config.json ---'.length);
  const end = body.search(/\n--- [^\n]+ ---/);
  try {
    return JSON.parse(end < 0 ? body : body.slice(0, end));
  } catch {
    return null;
  }
}

export async function startPandaFrames(
  scanner: ClassScanner,
  configRoot: string,
  scratch: string,
  folders: string[],
): Promise<PandaFrames> {
  if (!scanner.config) {
    throw new DriverError(
      'No Panda config given',
      '`build.classScanner` is `panda`, which needs the path to your Panda config.',
      'Set `build.classScanner.config` in statecraft.yaml, for example `{ tool: panda, config: panda.config.ts }`.',
    );
  }
  const { bin } = pandaBin(configRoot);
  const debug = spawnSync(process.execPath, [bin, 'debug', '--dry', '--config', scanner.config, '--no-color'], {
    cwd: configRoot,
    encoding: 'utf8',
    maxBuffer: 1 << 26,
  });
  const config = resolvedConfigFrom(debug.stdout ?? '');
  if (!config) {
    throw new DriverError(
      'Panda config did not load',
      `\`panda debug\` could not read \`${scanner.config}\`.\n${(debug.stderr ?? '').trim().slice(-1500)}`,
      'Check `build.classScanner.config` in statecraft.yaml.',
    );
  }
  const importLine = `import { css } from ${JSON.stringify(cssImportSpecifier(config, configRoot))};\n`;

  const scanDir = path.join(scratch, 'panda-scan');
  rmSync(scanDir, { recursive: true, force: true });
  mkdirSync(scanDir, { recursive: true });
  const cssFile = pandaFramesCss(scratch);
  mkdirSync(path.dirname(cssFile), { recursive: true });
  if (!existsSync(cssFile)) writeFileSync(cssFile, '');

  // One copy per frame, named by a hash of its path so frames with the same
  // name in different projects do not collide.
  const copyAll = () => {
    const wanted = new Map<string, string>();
    for (const file of folders.flatMap(filesIn)) {
      if (!FRAME_FILE.test(file)) continue;
      const code = readSmall(file);
      if (code === null) continue;
      const name = `${createHash('sha1').update(file).digest('hex').slice(0, 16)}${path.extname(file)}`;
      wanted.set(name, importLine + code);
    }
    for (const name of readdirSync(scanDir)) {
      if (!wanted.has(name)) rmSync(path.join(scanDir, name), { force: true });
    }
    for (const [name, text] of wanted) {
      const target = path.join(scanDir, name);
      if (existsSync(target) && readFileSync(target, 'utf8') === text) continue;
      writeFileSync(target, text);
    }
  };
  copyAll();

  let timer: ReturnType<typeof setTimeout> | null = null;
  const watchers: FSWatcher[] = [];
  for (const folder of folders) {
    try {
      watchers.push(
        watch(folder, { recursive: true }, () => {
          if (timer) clearTimeout(timer);
          timer = setTimeout(copyAll, 10);
        }),
      );
    } catch (err) {
      console.error(`[statecraft] Cannot watch ${folder}: ${(err as Error)?.message ?? err}`);
    }
  }

  const before = statSync(cssFile).mtimeMs;
  const child: ChildProcess = spawn(
    process.execPath,
    [bin, 'cssgen', '--config', scanner.config, '--include', `${scanDir}/**/*`, '--minimal', '--watch', '--watch-debounce', '5', '--outfile', cssFile, '--no-color'],
    { cwd: configRoot, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const relay = (d: Buffer) => process.stderr.write(`[panda] ${d}`);
  child.stdout?.on('data', relay);
  child.stderr?.on('data', relay);
  const stop = () => child.kill();
  process.on('exit', stop);

  // Wait for the first write, so the first frame is styled.
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && child.exitCode === null && statSync(cssFile).mtimeMs === before) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (child.exitCode !== null) {
    throw new DriverError(
      'Panda could not scan frames',
      `\`panda cssgen\` stopped with exit code ${child.exitCode}.`,
      'Check `build.classScanner.config` in statecraft.yaml. The log above has Panda\'s own message.',
    );
  }

  return {
    cssFile,
    close() {
      for (const w of watchers) w.close();
      stop();
    },
  };
}
