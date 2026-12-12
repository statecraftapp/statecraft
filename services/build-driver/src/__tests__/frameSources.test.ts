import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, utimesSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { addFrameSources, checkClassScanner, insertAfterLeadingImports } from '../frameSources';
import { DriverError } from '../types';

// Temporary folders made by these tests. They are removed when the file's tests end.
const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const dir = tempDir('sc-frame-sources-');
const style = path.join(dir, 'globals.css');
writeFileSync(style, '');
const other = path.join(dir, 'other.css');
const folders = ['/frames/a', '/frames/b'];

test('tailwind4 adds @source to build.styles files only', () => {
  // A split Tailwind import is not recognised by any pattern; the manifest names the tool.
  const code = "@import 'tailwindcss/theme.css' layer(theme);\n@import 'tailwindcss/utilities.css' layer(utilities);";
  const ctx = { folders, scratch: dir, scanner: { tool: 'tailwind4' as const }, styles: [style] };
  const out = addFrameSources(code, style, ctx);
  assert.match(out ?? '', /@source "\/frames\/a";\n@source "\/frames\/b";/);
  assert.equal(addFrameSources(code, other, ctx), null);
});

test('tailwind4 4.1 or later leaves Statecraft\'s output folder out of its scan', () => {
  const tailwind = (version: string) => {
    const root = tempDir('sc-tw-');
    mkdirSync(path.join(root, 'node_modules', 'tailwindcss'), { recursive: true });
    mkdirSync(path.join(root, 'scratch'));
    writeFileSync(path.join(root, 'node_modules', 'tailwindcss', 'package.json'), JSON.stringify({ version }));
    const css = path.join(root, 'app.css');
    writeFileSync(css, '');
    const ctx = { folders, scratch: path.join(root, 'scratch'), scanner: { tool: 'tailwind4' as const }, styles: [css] };
    return { out: addFrameSources('@import "tailwindcss";', css, ctx) ?? '', dist: `${realpathSync(root)}/scratch/dist` };
  };
  const recent = tailwind('4.3.5');
  assert.ok(recent.out.includes(`@source not "${recent.dist}";`), recent.out);
  assert.ok(!tailwind('4.0.14').out.includes('@source not'));
});

test('no classScanner means no change, even for a Tailwind entry', () => {
  assert.equal(addFrameSources('@import "tailwindcss";', style, { folders, scratch: dir, styles: [style] }), null);
  const none = { folders, scratch: dir, scanner: { tool: 'none' as const }, styles: [style] };
  assert.equal(addFrameSources('@import "tailwindcss";', style, none), null);
});

test('tailwind3 points @config at a wrapper of the named config', () => {
  const config = path.join(dir, 'tailwind.config.js');
  const ctx = { folders, scratch: dir, scanner: { tool: 'tailwind3' as const, config }, styles: [style] };
  const out = addFrameSources('@config "./old.js";\n@tailwind utilities;', style, ctx) ?? '';
  assert.match(out, /^@config "\.\/statecraft-tailwind\.config\.mjs";/);
  assert.doesNotMatch(out, /old\.js/);
  const wrapper = readFileSync(path.join(dir, 'statecraft-tailwind.config.mjs'), 'utf8');
  assert.ok(wrapper.includes(JSON.stringify(config)));
  assert.ok(wrapper.includes('/frames/a/**/*'));
});

test('the Tailwind 3 wrapper is written only when it changes, so a watching bundler does not reload in a loop', () => {
  const config = path.join(dir, 'tailwind.config.js');
  const ctx = { folders, scratch: dir, scanner: { tool: 'tailwind3' as const, config }, styles: [style] };
  addFrameSources('@tailwind utilities;', style, ctx);
  const wrapper = path.join(dir, 'statecraft-tailwind.config.mjs');
  const old = new Date(2020, 0, 1);
  utimesSync(wrapper, old, old);
  addFrameSources('@tailwind utilities;', style, ctx);
  assert.equal(statSync(wrapper).mtimeMs, old.getTime());
  addFrameSources('@tailwind utilities;', style, { ...ctx, folders: [...folders, '/frames/b'] });
  assert.notEqual(statSync(wrapper).mtimeMs, old.getTime());
});

test('checkClassScanner asks for a stylesheet and a Tailwind 3 config', () => {
  assert.throws(() => checkClassScanner({ tool: 'tailwind4' }, ['@fontsource/inter']), DriverError);
  assert.throws(() => checkClassScanner({ tool: 'tailwind3' }, [style]), DriverError);
  checkClassScanner({ tool: 'tailwind4' }, [style]);
  checkClassScanner(undefined, []);
});

test('@config goes after the leading @import lines, which CSS ignores after any other statement', () => {
  const code = '/* theme */\n@charset "utf-8";\n@import "@acme/ui/theme.css";\n@layer base, components;\n\n@layer base { body { margin: 0; } }\n';
  const out = insertAfterLeadingImports(code, '@config "./w.mjs";\n');
  assert.ok(out.indexOf('@config') > out.indexOf('@layer base, components;'));
  assert.ok(out.indexOf('@config') < out.indexOf('@layer base {'));
  assert.equal(insertAfterLeadingImports('@tailwind base;', 'X;\n'), 'X;\n@tailwind base;');
  assert.equal(insertAfterLeadingImports('@import url("a;b.css");', 'X;\n'), '@import url("a;b.css");\nX;\n');
});

test('@config never lands inside a statement, and goes after Sass @use', () => {
  const dataUrl = '@import url(data:text/css;base64,AAAA);\n.a { color: red; }';
  assert.equal(insertAfterLeadingImports(dataUrl, 'X;\n'), '@import url(data:text/css;base64,AAAA);\nX;\n.a { color: red; }');
  const comment = '@import "a.css" /* ; */;\n.a {}';
  assert.equal(insertAfterLeadingImports(comment, 'X;\n'), '@import "a.css" /* ; */;\nX;\n.a {}');
  const scss = '// theme\n@use "sass:math";\n@forward "tokens";\n@import "tailwindcss/base";\n.a {}';
  assert.equal(
    insertAfterLeadingImports(scss, 'X;\n', true),
    '// theme\n@use "sass:math";\n@forward "tokens";\n@import "tailwindcss/base";\nX;\n.a {}',
  );
  // In CSS, `//` is not a comment, so the rule after it is not skipped.
  assert.equal(insertAfterLeadingImports('//x\n@import "a.css";', 'X;\n'), 'X;\n//x\n@import "a.css";');
});
