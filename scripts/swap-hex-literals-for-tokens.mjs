#!/usr/bin/env node
// One-shot backfill: rewrite hex/rgb/rgba color literals inside JSX inline
// `style={{...}}` objects to `var(--color-…)` when the value matches a
// design-system token's value.
//
// Why this exists: journey-import historically emitted hex literals even
// against fully-tokenized design systems, because the agent prompt listed
// token names but not values (see services/journey-worker/src/dsReference.ts).
// This script remediates already-imported projects so design-system rebrands
// flow through to existing state JSX.
//
// Usage:
//   node scripts/swap-hex-literals-for-tokens.mjs \
//     --project /path/to/project \
//     --ds-yaml /path/to/source-repo/statecraft.yaml \
//     [--write]
//
// Default is dry-run: prints each file's planned swaps. Pass --write to
// apply in place. Walks <project>/states/*.{jsx,vue} and
// <project>/canvas/*.{jsx,vue}. Vue support covers static `style="..."`
// and `:style="{...}"` literal forms; everything else is left untouched.

import { readFile, writeFile, readdir, stat } from 'node:fs/promises';
import { resolve, join, extname, basename } from 'node:path';
import { parse as yamlParse } from 'yaml';
import { parse as babelParse } from '@babel/parser';
import _traverse from '@babel/traverse';
const traverse = _traverse.default ?? _traverse;

// ---------- args ----------
const args = parseArgs(process.argv.slice(2));
if (!args.project || !args.dsYaml) {
  console.error('Usage: swap-hex-literals-for-tokens.mjs --project <path> --ds-yaml <path> [--write]');
  process.exit(1);
}
const projectDir = resolve(args.project);
const dsYamlPath = resolve(args.dsYaml);
const apply = !!args.write;

// ---------- load tokens ----------
const yamlText = await readFile(dsYamlPath, 'utf8');
const ds = yamlParse(yamlText);
const colors = ds?.tokens?.colors;
const lookup = buildColorTokenLookup(colors);
if (lookup.size === 0) {
  console.error(`No color tokens found at ${dsYamlPath} (expected tokens.colors:). Nothing to do.`);
  process.exit(1);
}
console.log(`Loaded ${lookup.size} color tokens from ${dsYamlPath}`);
console.log(`Mode: ${apply ? 'WRITE' : 'dry run'} (pass --write to apply)`);

// ---------- walk project ----------
const targets = [];
for (const sub of ['states', 'canvas']) {
  const dir = join(projectDir, sub);
  try {
    const entries = await readdir(dir);
    for (const name of entries) {
      const ext = extname(name).toLowerCase();
      if (ext !== '.jsx' && ext !== '.vue') continue;
      const full = join(dir, name);
      const s = await stat(full);
      if (s.isFile()) targets.push(full);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}
if (targets.length === 0) {
  console.error(`No .jsx/.vue files found under ${projectDir}/states or ${projectDir}/canvas`);
  process.exit(1);
}

// ---------- process ----------
let totalSwaps = 0;
let filesChanged = 0;
for (const file of targets) {
  const result = await processFile(file, lookup, apply);
  if (result.swaps > 0) {
    filesChanged += 1;
    totalSwaps += result.swaps;
    console.log(`\n${file}: ${result.swaps} swap${result.swaps === 1 ? '' : 's'}`);
    for (const s of result.summaries) console.log(`  ${s}`);
  }
}
console.log(`\nSummary: ${totalSwaps} swap${totalSwaps === 1 ? '' : 's'} across ${filesChanged} file${filesChanged === 1 ? '' : 's'}.`);
if (!apply && totalSwaps > 0) {
  console.log('Re-run with --write to apply.');
}

// ============================================================================

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--project') out.project = argv[++i];
    else if (a === '--ds-yaml') out.dsYaml = argv[++i];
    else if (a === '--write') out.write = true;
    else if (a === '--help' || a === '-h') {
      console.log('Usage: swap-hex-literals-for-tokens.mjs --project <path> --ds-yaml <path> [--write]');
      process.exit(0);
    }
  }
  return out;
}

// Mirror of cssVarSuffix in src/adapters/resolver.ts +
// services/journey-worker/src/dsReference.ts. Keep all three in sync.
function cssVarSuffix(name) {
  return String(name)
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// Mirror of normalizeColor in scripts/stateValidatorCore.ts.
function normalizeColor(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (s === '') return null;
  if (s === 'transparent') return 'transparent';
  if (s === 'white') return '#ffffff';
  if (s === 'black') return '#000000';
  const hex = /^#([0-9a-f]+)$/.exec(s);
  if (hex) {
    const h = hex[1];
    if (h.length === 3) return '#' + h.split('').map((c) => c + c).join('');
    if (h.length === 4) {
      const [r, g, b, a] = h.split('');
      return '#' + r + r + g + g + b + b + a + a;
    }
    if (h.length === 6 || h.length === 8) return '#' + h;
    return null;
  }
  const rgb = /^rgba?\(([^)]+)\)$/.exec(s);
  if (rgb) {
    const parts = rgb[1].split(/[,\s/]+/).map((p) => p.trim()).filter((p) => p.length > 0);
    if (parts.length === 3) return `rgb(${parts.join(',')})`;
    if (parts.length === 4) return `rgba(${parts.join(',')})`;
    return null;
  }
  return null;
}

// Multi-candidate lookup: `#ffffff` may be `textOnPrimary` AND `bgPage`
// AND `bgCard`. Caller picks the best one via pickColorToken().
function buildColorTokenLookup(colorsObj) {
  const out = new Map();
  if (!colorsObj || typeof colorsObj !== 'object') return out;
  for (const [key, value] of Object.entries(colorsObj)) {
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const norm = normalizeColor(String(value));
    if (!norm) continue;
    const varName = `var(--color-${cssVarSuffix(key)})`;
    const arr = out.get(norm);
    if (arr) arr.push({ key, varName });
    else out.set(norm, [{ key, varName }]);
  }
  return out;
}

// Mirror of pickColorToken in scripts/stateValidatorCore.ts.
function pickColorToken(candidates, propertyName) {
  if (candidates.length === 1) return candidates[0].varName;
  if (!propertyName) return candidates[0].varName;
  const prop = propertyName.toLowerCase().replace(/-/g, '');
  let bias = [];
  if (prop.includes('background')) bias = ['bg', 'surface', 'page', 'card'];
  else if (prop.includes('border')) bias = ['border'];
  else if (prop === 'color' || prop.includes('fill') || prop.includes('stroke')) bias = ['text', 'fg'];
  for (const sub of bias) {
    const match = candidates.find((c) => c.key.toLowerCase().includes(sub));
    if (match) return match.varName;
  }
  return candidates[0].varName;
}

// Finds all color-literal matches inside a CSS-value-ish string and returns
// the new string plus an array of `{ from, to }` describing each swap.
// `propertyName` (optional) biases token selection — e.g. `background` makes
// `#ffffff` prefer `var(--color-bgPage)` over `var(--color-textOnPrimary)`.
function swapColorsInString(s, lookup, propertyName = null) {
  const re = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]+\)|\b(?:white|black|transparent)\b/g;
  const summaries = [];
  let out = '';
  let lastIndex = 0;
  let m;
  while ((m = re.exec(s)) !== null) {
    const lit = m[0];
    const norm = normalizeColor(lit);
    const candidates = norm ? lookup.get(norm) : null;
    if (candidates && candidates.length > 0) {
      const tokenName = pickColorToken(candidates, propertyName);
      out += s.slice(lastIndex, m.index) + tokenName;
      summaries.push({ from: lit, to: tokenName });
      lastIndex = m.index + lit.length;
    }
  }
  if (summaries.length === 0) return null;
  out += s.slice(lastIndex);
  return { newValue: out, summaries };
}

async function processFile(filePath, lookup, apply) {
  const src = await readFile(filePath, 'utf8');
  const ext = extname(filePath).toLowerCase();
  if (ext === '.jsx') {
    return processJsxFile(filePath, src, lookup, apply);
  }
  if (ext === '.vue') {
    return processVueFile(filePath, src, lookup, apply);
  }
  return { swaps: 0, summaries: [] };
}

async function processJsxFile(filePath, src, lookup, apply) {
  // State JSX is a bare expression in Statecraft (not a module). Wrap so
  // Babel can parse, mirroring stateValidatorCore's approach.
  const wrapped = `(() => (${src}))`;
  const offset = '(() => ('.length; // chars before the original code starts
  let ast;
  try {
    ast = babelParse(wrapped, { sourceType: 'module', plugins: ['jsx'], errorRecovery: false });
  } catch (err) {
    console.error(`Skipping ${filePath} — parse error: ${err.message}`);
    return { swaps: 0, summaries: [] };
  }

  const edits = []; // { start, end, replacement, summary }
  traverse(ast, {
    JSXAttribute(path) {
      const nameNode = path.node.name;
      if (!nameNode || nameNode.type !== 'JSXIdentifier' || nameNode.name !== 'style') return;
      const value = path.node.value;
      if (!value || value.type !== 'JSXExpressionContainer') return;
      const expr = value.expression;
      if (!expr || expr.type !== 'ObjectExpression') return;
      for (const prop of expr.properties) {
        if (prop.type !== 'ObjectProperty') continue;
        const propertyName = jsxPropertyKeyName(prop);
        collectStringEdit(prop.value, edits, src, offset, lookup, propertyName);
      }
    },
  });

  return await applyEdits(filePath, src, edits, apply);
}

function jsxPropertyKeyName(prop) {
  const key = prop.key;
  if (!key) return null;
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'StringLiteral') return key.value;
  return null;
}

async function processVueFile(filePath, src, lookup, apply) {
  // Vue files: scan inline `style="..."` and `:style="..."` attributes
  // directly in the source — keeps formatting unchanged. The two patterns
  // are handled separately because static style is a CSS string while
  // bound style is a JS expression.
  const edits = [];
  // Static style="..." — split by `;` so each declaration can be biased
  // by its own property name.
  const staticStyle = /\bstyle=(["'])([^"']*)\1/g;
  let m;
  while ((m = staticStyle.exec(src)) !== null) {
    const inner = m[2];
    const innerStart = m.index + m[0].indexOf(m[1]) + 1;
    const rewritten = rewriteCssDeclarations(inner, lookup);
    if (rewritten && rewritten.newValue !== inner) {
      edits.push({
        start: innerStart,
        end: innerStart + inner.length,
        replacement: rewritten.newValue,
        summary: rewritten.summaries,
      });
    }
  }
  // :style / v-bind:style — process literal-by-literal without property
  // context (the expression shape inside makes a safe split hard).
  const boundStyle = /(?::style|v-bind:style)=(["'])([^"']*)\1/g;
  while ((m = boundStyle.exec(src)) !== null) {
    const inner = m[2];
    const innerStart = m.index + m[0].indexOf(m[1]) + 1;
    const result = swapColorsInString(inner, lookup, null);
    if (result) {
      edits.push({
        start: innerStart,
        end: innerStart + inner.length,
        replacement: result.newValue,
        summary: result.summaries,
      });
    }
  }
  return await applyEdits(filePath, src, edits, apply);
}

// Rewrites a CSS declaration block (`prop: value; prop: value`) literal by
// literal, biasing token selection by each declaration's property name.
function rewriteCssDeclarations(input, lookup) {
  const summaries = [];
  const parts = input.split(';');
  let changed = false;
  const rewritten = parts.map((decl) => {
    const colon = decl.indexOf(':');
    if (colon < 0) return decl;
    const propertyName = decl.slice(0, colon).trim();
    const valueText = decl.slice(colon + 1);
    const result = swapColorsInString(valueText, lookup, propertyName);
    if (!result) return decl;
    changed = true;
    for (const s of result.summaries) summaries.push(s);
    return decl.slice(0, colon + 1) + result.newValue;
  });
  if (!changed) return null;
  return { newValue: rewritten.join(';'), summaries };
}

function collectStringEdit(node, edits, src, offset, lookup, propertyName) {
  if (!node) return;
  if (node.type === 'StringLiteral') {
    const result = swapColorsInString(node.value, lookup, propertyName);
    if (!result) return;
    // node.start / node.end include the surrounding quotes in the wrapped
    // source. Map back to the original file's offsets.
    const origStart = node.start - offset;
    const origEnd = node.end - offset;
    const quote = src[origStart] === "'" ? "'" : '"';
    edits.push({
      start: origStart,
      end: origEnd,
      replacement: `${quote}${result.newValue}${quote}`,
      summary: result.summaries,
    });
    return;
  }
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    const raw = (node.quasis[0] && node.quasis[0].value.cooked) || '';
    const result = swapColorsInString(raw, lookup, propertyName);
    if (!result) return;
    const origStart = node.start - offset;
    const origEnd = node.end - offset;
    edits.push({
      start: origStart,
      end: origEnd,
      replacement: `\`${result.newValue}\``,
      summary: result.summaries,
    });
  }
}

async function applyEdits(filePath, src, edits, apply) {
  if (edits.length === 0) return { swaps: 0, summaries: [] };
  // Apply right-to-left so earlier offsets stay valid.
  edits.sort((a, b) => b.start - a.start);
  let out = src;
  const summaries = [];
  let swapCount = 0;
  for (const edit of edits) {
    out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
    for (const s of edit.summary) {
      summaries.push(`${s.from} -> ${s.to}`);
      swapCount += 1;
    }
  }
  if (apply && out !== src) {
    await writeFile(filePath, out, 'utf8');
  }
  return { swaps: swapCount, summaries };
}
