import fs, { existsSync, mkdirSync, writeFileSync, realpathSync, readFileSync, rmSync, renameSync, readdirSync, statSync, watch } from "node:fs";
import path from "node:path";
import { isBuiltin, createRequire, syncBuiltinESMExports } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import { spawnSync, spawn, execFileSync } from "node:child_process";
import v8 from "node:v8";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import net from "node:net";
import fsPromises from "node:fs/promises";
function unresolvedStyle(message, entries) {
  if (!/resolve|not found|cannot find|can't find/i.test(message)) return null;
  for (const entry of entries) {
    if (path.isAbsolute(entry) && existsSync(entry)) continue;
    const name = path.basename(entry);
    if (message.includes(name)) return name;
  }
  return null;
}
const TOO_OLD_SUGGESTION = "Remove `build.bundler` from statecraft.yaml to build with Statecraft's own bundler, or upgrade the bundler in your repo.";
class DriverError extends Error {
  constructor(title, detail, suggestion) {
    super(`${title}: ${detail}`);
    this.title = title;
    this.detail = detail;
    this.suggestion = suggestion;
  }
}
const collected = [];
function warn(warning) {
  collected.push(warning);
}
function takeWarnings() {
  return collected.splice(0);
}
let userPlugins = null;
function setUserPlugins(names) {
  userPlugins = new Set(names);
}
function userPluginNames() {
  return userPlugins ? [...userPlugins] : void 0;
}
function failingUserPlugin(err) {
  const e = err;
  const names = [e?.plugin, ...(e?.errors ?? []).map((x) => x?.plugin)];
  for (const m of String(e?.message ?? "").matchAll(/\[plugin ([^\]\s]+)\]/g)) names.push(m[1]);
  const known = userPlugins;
  const own = (n) => n.startsWith("statecraft:") || n.startsWith("vite:") || n.startsWith("builtin:") || n.startsWith("rolldown:");
  const users = (n) => known ? known.has(n) : !own(n);
  return names.find((n) => typeof n === "string" && users(n)) ?? null;
}
function firstErrorLine$1(err) {
  const e = err;
  const first = e?.errors?.[0];
  const text = String(first?.text ?? first?.message ?? e?.message ?? err);
  const lines = text.split("\n").map((l) => l.trim());
  const line = lines.find((l) => l !== "" && !/^Build failed with \d+ errors?:?$/i.test(l)) ?? text.trim();
  return line.replace(/^\S+:\d+:\d+: ERROR: /, "").replace(/\[plugin:? [^\]]+\]\s*/g, "").trim();
}
function styleSuggestion(message, styles2) {
  const name = unresolvedStyle(message, styles2);
  if (!name) return void 0;
  return `\`${name}\` in \`build.styles\` is not a file in the repo, so a plugin in the bundler config must supply it. Check that the config loads that plugin and that \`build.pluginFilter.exclude\` in statecraft.yaml does not list it.`;
}
function failureResult(err, ctx) {
  const warnings = takeWarnings();
  if (err instanceof DriverError) {
    return {
      ok: false,
      error: {
        title: err.title,
        detail: err.detail,
        suggestion: ctx.withNote(err.suggestion ?? styleSuggestion(err.detail ?? "", ctx.styles))
      },
      warnings,
      plugins: userPluginNames()
    };
  }
  const message = err?.message ?? String(err);
  const plugin = failingUserPlugin(err);
  return {
    ok: false,
    error: {
      title: plugin ? `The \`${plugin}\` plugin failed` : "Build failed",
      detail: message,
      suggestion: ctx.withNote(
        styleSuggestion(message, ctx.styles) ?? (plugin ? `If this plugin is only needed for the whole app, add \`${plugin}\` to \`build.pluginFilter.exclude\` in statecraft.yaml.` : void 0)
      )
    },
    warnings,
    plugins: userPluginNames()
  };
}
function resolveAliases(input) {
  const out = [];
  (input.aliases ?? []).forEach((a, i) => {
    if (a.path) {
      out.push({ name: a.name, target: a.path });
    } else if (a.source !== void 0) {
      const dir = path.join(input.scratch, "aliases");
      mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${i}.ts`);
      writeFileSync(file, a.source);
      out.push({ name: a.name, target: file });
    }
  });
  return out;
}
function viteAliases(aliases, user) {
  if (aliases.length === 0) return user;
  const ours = aliases.map((a) => ({
    find: new RegExp(`^${a.name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(?=/|$)`),
    replacement: a.target
  }));
  const theirs = Array.isArray(user) ? user : user && typeof user === "object" ? Object.entries(user).map(([find, replacement]) => ({ find, replacement })) : [];
  return [...ours, ...theirs];
}
function webpackAliases(aliases, user) {
  if (aliases.length === 0) return user;
  const ours = Object.fromEntries(aliases.map((a) => [a.name, a.target]));
  if (Array.isArray(user)) return [...aliases.map((a) => ({ name: a.name, alias: a.target })), ...user];
  return { ...user ?? {}, ...ours };
}
function applyAlias(aliases, source) {
  for (const a of aliases) {
    if (source === a.name) return a.target;
    if (source.startsWith(`${a.name}/`)) return `${a.target}${source.slice(a.name.length)}`;
  }
  return null;
}
function esbuildAliasPlugins(aliases) {
  if (aliases.length === 0) return [];
  return [
    {
      name: "statecraft:aliases",
      setup(build2) {
        build2.onResolve({ filter: /.*/ }, (args) => {
          if (args.pluginData?.statecraftAliased) return void 0;
          const aliased = applyAlias(aliases, args.path);
          if (aliased === null) return void 0;
          return build2.resolve(aliased, {
            kind: args.kind,
            resolveDir: args.resolveDir,
            importer: args.importer,
            pluginData: { statecraftAliased: true }
          });
        });
      }
    }
  ];
}
function pickConfig(value, input, describe) {
  if (typeof input.configIndex === "string") return pickConfigKey(value, input.configIndex);
  if (!Array.isArray(value)) {
    if (input.configIndex !== void 0 && input.configIndex !== 0) {
      throw new DriverError(
        "No configuration at that index",
        `\`build.bundlerConfigIndex\` is ${input.configIndex}, but the config has only one configuration.`,
        "Remove `build.bundlerConfigIndex` from statecraft.yaml."
      );
    }
    return value;
  }
  if (value.length === 1 && input.configIndex === void 0) return value[0];
  const list = value.map((c, i) => `${i}: ${describe(c, i)}`).join("\n");
  if (input.configIndex === void 0) {
    throw new DriverError(
      "More than one configuration",
      `The config has ${value.length} configurations. Statecraft builds with one:
${list}`,
      "Set `build.bundlerConfigIndex` in statecraft.yaml to the number of the one that builds your components for the browser."
    );
  }
  if (input.configIndex >= value.length) {
    throw new DriverError(
      "No configuration at that index",
      `\`build.bundlerConfigIndex\` is ${input.configIndex}, but the config has ${value.length} configurations:
${list}`
    );
  }
  return value[input.configIndex];
}
function pickConfigKey(value, key) {
  if (Array.isArray(value)) {
    const found2 = value.find((c) => c && typeof c === "object" && c.name === key);
    if (found2) return found2;
    const names = value.map((c) => c && typeof c === "object" ? c.name : void 0).filter((n) => typeof n === "string");
    throw new DriverError(
      "No configuration with that name",
      names.length ? `\`build.bundlerConfigIndex\` is \`${key}\`, but no configuration in the list has that \`name\`. The names are: ${names.join(", ")}.` : `\`build.bundlerConfigIndex\` is \`${key}\`, but the configurations in the list have no \`name\`.`,
      names.length ? void 0 : "Use a number for `build.bundlerConfigIndex`, counting from 0."
    );
  }
  if (!value || typeof value !== "object") {
    throw new DriverError(
      "No configuration with that name",
      `\`build.bundlerConfigIndex\` is \`${key}\`, but the config exports one configuration.`,
      "Remove `build.bundlerConfigIndex` from statecraft.yaml."
    );
  }
  const found = value[key];
  if (!found || typeof found !== "object") {
    const keys = Object.keys(value).join(", ") || "none";
    throw new DriverError(
      "No configuration with that name",
      `\`build.bundlerConfigIndex\` is \`${key}\`, but the exported object has no key by that name. Its keys are: ${keys}.`,
      "If the config exports a single configuration, remove `build.bundlerConfigIndex` from statecraft.yaml."
    );
  }
  return found;
}
const UNRESOLVED = [
  /Can't resolve '([^']+)'/g,
  /failed to resolve import "([^"]+)"/gi,
  /Could not resolve "([^"]+)"/g,
  /Could not resolve '([^']+)'/g
];
function unresolvedImports$1(text) {
  const out = /* @__PURE__ */ new Set();
  for (const re of UNRESOLVED) for (const m of text.matchAll(re)) out.add(m[1]);
  return [...out];
}
function listsExternal(value, id, viteFunction = false) {
  if (!value) return false;
  if (typeof value === "string") return value === id;
  if (value instanceof RegExp) return value.test(id);
  if (Array.isArray(value)) return value.some((v) => listsExternal(v, id, viteFunction));
  if (typeof value === "function") {
    if (!viteFunction) return false;
    try {
      return Boolean(value(id));
    } catch {
      return false;
    }
  }
  if (typeof value === "object") return Object.prototype.hasOwnProperty.call(value, id);
  return false;
}
function externalsError(text, repoExternals, viteFunction = false) {
  const listed = unresolvedImports$1(text).filter((id) => listsExternal(repoExternals, id, viteFunction));
  if (listed.length === 0) return null;
  const names = listed.map((n) => `\`${n}\``).join(", ");
  return new DriverError(
    listed.length === 1 ? `\`${listed[0]}\` is external in your config` : "Modules are external in your config",
    `${names} could not be resolved. Your bundler config lists ${listed.length === 1 ? "it" : "them"} as external, which means the app's own page supplies ${listed.length === 1 ? "it" : "them"}. Statecraft builds without your config's externals, because frames have no such page.

${text}`,
    `Point ${names} at a stub file with \`aliases\` in statecraft.yaml, for example \`- { name: ${JSON.stringify(listed[0])}, path: statecraft-stubs/empty.js }\`, where the file exports each name the code imports from ${listed[0]}.`
  );
}
function preludePaths(preludeFile) {
  const paths = /* @__PURE__ */ new Set([preludeFile]);
  try {
    paths.add(realpathSync(preludeFile));
  } catch {
  }
  return paths;
}
function preludeSideEffectsPlugin(preludeFile) {
  const paths = preludePaths(preludeFile);
  return {
    name: "statecraft:prelude",
    enforce: "pre",
    load(id) {
      if (!paths.has(id)) return null;
      return { code: readFileSync(preludeFile, "utf8"), moduleSideEffects: true };
    }
  };
}
function writeInline(scratch, base, part, defaultExt, inlineFiles) {
  if (part.path) return part.path;
  const ext = part.language?.trim() || defaultExt;
  const file = path.join(scratch, `${base}.${ext}`);
  writeFileSync(file, `${part.source ?? ""}
`);
  inlineFiles.add(file);
  return file;
}
function realDir$1(dir) {
  const abs = path.resolve(dir);
  const missing = [];
  let cursor = abs;
  for (; ; ) {
    try {
      return path.join(realpathSync(cursor), ...missing.reverse());
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return abs;
      missing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}
function withRealFolders(input) {
  const roots = [input.repoRoot, input.configRoot, input.installRoot, input.scratch].filter((r) => !!r).map((r) => ({ from: path.resolve(r), to: realDir$1(r) })).filter((r) => r.from !== r.to).sort((a, b) => b.from.length - a.from.length);
  const move = (p) => {
    if (!path.isAbsolute(p)) return p;
    for (const r of roots) {
      if (p === r.from) return r.to;
      if (p.startsWith(r.from + path.sep)) return r.to + p.slice(r.from.length);
    }
    return p;
  };
  const part = (v) => v.path ? { ...v, path: move(v.path) } : v;
  return {
    ...input,
    repoRoot: move(input.repoRoot),
    configRoot: move(input.configRoot),
    scratch: move(input.scratch),
    ...input.installRoot ? { installRoot: move(input.installRoot) } : {},
    ...input.configFile ? { configFile: move(input.configFile) } : {},
    entry: part(input.entry),
    ...input.frame ? { frame: part(input.frame) } : {},
    ...input.frameInstall ? { frameInstall: part(input.frameInstall) } : {},
    styles: (input.styles ?? []).map(move),
    ...input.aliases ? { aliases: input.aliases.map((a) => a.path ? { ...a, path: move(a.path) } : a) } : {},
    ...input.classScanner?.config ? { classScanner: { ...input.classScanner, config: move(input.classScanner.config) } } : {}
  };
}
function relativeSpecifier(scratch, file) {
  if (!path.isAbsolute(file)) return JSON.stringify(file);
  const rel = path.relative(scratch, file).split(path.sep).join("/");
  return JSON.stringify(rel.startsWith(".") ? rel : `./${rel}`);
}
const HOT_ACCEPT = [
  "if (import.meta.hot) {",
  "  import.meta.hot.accept((next) => {",
  "    if (next) globalThis.dispatchEvent?.(new CustomEvent('statecraft:entry-update', { detail: next }));",
  "  });",
  "}"
];
function webpackHotAccept(exportsVar) {
  return [
    // Read into a variable first. With hot updates on, webpack folds a bare
    // `if (import.meta.webpackHot)` to `if (true)`, and a cached copy of the
    // module keeps that after Statecraft turns hot updates off, as it does
    // for Next.js.
    "const __statecraftHot = import.meta.webpackHot;",
    "if (__statecraftHot && typeof __statecraftHot.accept === 'function') {",
    "  if (__statecraftHot.data && __statecraftHot.data.statecraftUpdated) globalThis.dispatchEvent?.(new CustomEvent('statecraft:entry-update', { detail: " + exportsVar + " }));",
    "  __statecraftHot.dispose((data) => { data.statecraftUpdated = true; });",
    "  __statecraftHot.accept();",
    "  globalThis.__statecraftHotUpdate = () => __statecraftHot.check(true);",
    "}"
  ];
}
function writeEntry(input, styles2, opts = {}) {
  const { scratch, framework } = input;
  const spec = (file) => relativeSpecifier(scratch, file);
  mkdirSync(scratch, { recursive: true });
  const inlineFiles = /* @__PURE__ */ new Set();
  const componentExt = framework === "vue" ? "vue" : "tsx";
  if (!input.entry.path && !input.entry.source) {
    throw new DriverError("No build entry", "The manifest has neither `build.entry` nor `build.entrySource`.");
  }
  const entry = writeInline(scratch, "statecraft-entry-source", input.entry, "ts", inlineFiles);
  const preludeFile = path.join(scratch, "statecraft-prelude.js");
  writeFileSync(
    preludeFile,
    [
      "// Generated by Statecraft. Runs before every other module in the bundle.",
      "globalThis.process ??= { env: { NODE_ENV: 'production' } };",
      ...input.prelude ? [input.prelude] : [],
      ""
    ].join("\n")
  );
  const lines = [
    "// Generated by Statecraft. Rewritten on every build.",
    "import './statecraft-prelude.js';",
    ...styles2.map((s) => `import ${spec(s)};`)
  ];
  const webpackHot = opts.hot === "webpack";
  const extras = [];
  if (input.frameInstall && (input.frameInstall.path || input.frameInstall.source)) {
    const f = writeInline(scratch, "statecraft-frame-install", input.frameInstall, "ts", inlineFiles);
    lines.push(`export { default as installFrame } from ${spec(f)};`);
    if (webpackHot) {
      lines.push(`import __statecraftInstallFrame from ${spec(f)};`);
      extras.push("installFrame: __statecraftInstallFrame");
    }
  }
  lines.push(`export * from ${spec(entry)};`);
  if (webpackHot) lines.push(`import * as __statecraftEntry from ${spec(entry)};`);
  if (input.frame && (input.frame.path || input.frame.source)) {
    const f = writeInline(scratch, "statecraft-frame", input.frame, componentExt, inlineFiles);
    lines.push(`export { default as frameComponent } from ${spec(f)};`);
    if (webpackHot) {
      lines.push(`import __statecraftFrameComponent from ${spec(f)};`);
      extras.push("frameComponent: __statecraftFrameComponent");
    }
  }
  if (webpackHot) {
    lines.push(
      `const __statecraftExports = Object.assign({}, __statecraftEntry, { ${extras.join(", ")} });`,
      ...webpackHotAccept("__statecraftExports")
    );
  } else if (opts.hot) lines.push(...HOT_ACCEPT);
  const entryFile = path.join(scratch, "statecraft-entry.js");
  writeFileSync(entryFile, `${lines.join("\n")}
`);
  return { entryFile, inlineFiles, styles: styles2, preludeFile };
}
function peerFileStem(specifier) {
  return specifier.replaceAll("/", "__");
}
const NODE_IMPORTS_FILE = "node-imports.json";
function builtinName(id) {
  const bare = id.startsWith("\0") ? id.slice(1) : id;
  if (!isBuiltin(bare)) return void 0;
  return bare.startsWith("node:") ? bare.slice(5) : bare;
}
function repoRelative(repoRoot, id) {
  const file = (id.startsWith("\0") ? id.slice(1) : id).split("?")[0] ?? id;
  if (!path.isAbsolute(file)) return file;
  return path.relative(repoRoot, file).split(path.sep).join("/");
}
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function decodeLine(line) {
  const segments = [];
  for (const text of line.split(",")) {
    if (!text) continue;
    const values = [];
    let value = 0;
    let shift = 0;
    for (const ch of text) {
      const digit = BASE64.indexOf(ch);
      if (digit < 0) return segments;
      value += (digit & 31) << shift;
      if (digit & 32) {
        shift += 5;
        continue;
      }
      values.push(value & 1 ? -(value >>> 1) : value >>> 1);
      value = 0;
      shift = 0;
    }
    segments.push(values);
  }
  return segments;
}
function mapToSource(map, line, column) {
  if (typeof map.mappings !== "string" || !Array.isArray(map.sources)) return void 0;
  const lines = map.mappings.split(";");
  let src = 0;
  let origLine = 0;
  let best;
  for (let i = 0; i <= line && i < lines.length; i++) {
    let genCol = 0;
    for (const seg of decodeLine(lines[i])) {
      genCol += seg[0];
      if (seg.length < 4) continue;
      src += seg[1];
      origLine += seg[2];
      if (i === line && (genCol <= column || !best)) best = { src, line: origLine };
    }
  }
  if (!best) return void 0;
  const source = map.sources[best.src];
  if (typeof source !== "string") return void 0;
  return { source: (map.sourceRoot ?? "") + source, line: best.line + 1 };
}
function findBuiltinImport(code, name) {
  const quoted = `["'\`](?:node:)?${name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}["'\`]`;
  const pattern = new RegExp(`(?:\\bfrom\\s*|\\bimport\\s*\\(?\\s*|\\brequire\\s*\\(\\s*)${quoted}`);
  const lines = code.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = pattern.exec(lines[i]);
    if (m) return { line: i, column: m.index };
  }
  return void 0;
}
function readSourceMap(file, code) {
  const named = /\/\/[#@]\s*sourceMappingURL=(\S+)\s*$/m.exec(code)?.[1];
  const candidates = [];
  if (named?.startsWith("data:")) {
    const comma = named.indexOf(",");
    try {
      const body = named.slice(comma + 1);
      const text = /;base64,/.test(named.slice(0, comma + 1)) ? Buffer.from(body, "base64").toString("utf8") : decodeURIComponent(body);
      return { map: JSON.parse(text), dir: path.dirname(file) };
    } catch {
      return void 0;
    }
  }
  if (named) candidates.push(path.resolve(path.dirname(file), decodeURIComponent(named.split("?")[0])));
  candidates.push(`${file}.map`);
  for (const candidate of candidates) {
    try {
      return { map: JSON.parse(readFileSync(candidate, "utf8")), dir: path.dirname(candidate) };
    } catch {
      continue;
    }
  }
  return void 0;
}
function packageOf(file) {
  let dir = path.dirname(file);
  for (; ; ) {
    const manifest = path.join(dir, "package.json");
    if (existsSync(manifest)) {
      try {
        const name = JSON.parse(readFileSync(manifest, "utf8")).name;
        return typeof name === "string" && name ? { name, dir } : void 0;
      } catch {
        return void 0;
      }
    }
    const up = path.dirname(dir);
    if (up === dir) return void 0;
    dir = up;
  }
}
function describeImporter(repoRoot, importer, name) {
  const file = (importer.startsWith("\0") ? importer.slice(1) : importer).split("?")[0] ?? importer;
  const shown = repoRelative(repoRoot, importer);
  if (!path.isAbsolute(file)) return shown;
  let code;
  try {
    code = readFileSync(file, "utf8");
  } catch {
    return shown;
  }
  const at = findBuiltinImport(code, name);
  const sourceMap = at ? readSourceMap(file, code) : void 0;
  const mapped = at && sourceMap ? mapToSource(sourceMap.map, at.line, at.column) : void 0;
  if (mapped) {
    return { source: `${repoRelative(repoRoot, path.resolve(sourceMap.dir, mapped.source))}:${mapped.line}`, from: shown };
  }
  const pkg = packageOf(file);
  const own = packageOf(path.join(repoRoot, "package.json"));
  if (pkg && pkg.dir !== own?.dir) return { source: shown, package: pkg.name };
  return shown;
}
function pickImporter(importers) {
  return importers.find((i) => !i.split(/[\\/]/).includes("node_modules")) ?? importers[0];
}
function nodeImportsPlugin(scratch, repoRoot) {
  const file = path.join(scratch, NODE_IMPORTS_FILE);
  rmSync(file, { force: true });
  const seen = /* @__PURE__ */ new Map();
  const note = (id, importer) => {
    const name = builtinName(id);
    if (!name || !importer) return;
    const list = seen.get(name) ?? [];
    if (!list.includes(importer)) list.push(importer);
    seen.set(name, list);
  };
  return {
    name: "statecraft:node-imports",
    enforce: "pre",
    resolveId(source, importer) {
      note(source, importer);
      return null;
    },
    buildEnd() {
      const ctx = this;
      try {
        for (const id of ctx.getModuleIds?.() ?? []) {
          if (!builtinName(id)) continue;
          const info = ctx.getModuleInfo?.(id);
          for (const importer of [...info?.importers ?? [], ...info?.dynamicImporters ?? []]) note(id, importer);
        }
      } catch {
      }
      const out = {};
      for (const [name, importers] of seen) {
        const pick = pickImporter(importers);
        if (pick) out[name] = describeImporter(repoRoot, pick, name);
      }
      try {
        writeFileSync(file, `${JSON.stringify(out)}
`);
      } catch {
      }
    }
  };
}
const PACKAGE_EXPORTS_FILE = "package-exports.json";
function idFile(id) {
  return (id.startsWith("\0") ? id.slice(1) : id).split("?")[0] ?? id;
}
function realFile(file) {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}
function isInstalledFile(id) {
  const file = idFile(id);
  if (!path.isAbsolute(file)) return false;
  return realFile(file).split(/[\\/]/).includes("node_modules");
}
function installedPackageName(file, cache = /* @__PURE__ */ new Map()) {
  const real2 = realFile(idFile(file));
  let dir = path.dirname(real2);
  while (path.basename(dir) !== "node_modules" && path.dirname(dir) !== dir) {
    let name = cache.get(dir);
    if (!cache.has(dir)) {
      try {
        const parsed = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
        name = typeof parsed.name === "string" && parsed.name ? parsed.name : void 0;
      } catch {
        name = void 0;
      }
      cache.set(dir, name);
    }
    if (name) return name;
    dir = path.dirname(dir);
  }
  const parts = real2.split(/[\\/]/);
  const at = parts.lastIndexOf("node_modules");
  if (at < 0 || at + 1 >= parts.length) return void 0;
  const first = parts[at + 1];
  return first.startsWith("@") && parts[at + 2] ? `${first}/${parts[at + 2]}` : first;
}
function firstLine(text) {
  return text?.split("\n").map((l) => l.trim()).find((l) => l.length > 0);
}
function parserLanguage(id) {
  const ext = path.extname(idFile(id)).toLowerCase();
  if (ext === ".mjs" || ext === ".cjs") return "js";
  if (ext === ".js" || ext === ".jsx") return "jsx";
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return "ts";
  if (ext === ".tsx") return "tsx";
  return void 0;
}
function nameOf(node) {
  if (!node) return void 0;
  if (typeof node.name === "string") return node.name;
  if (typeof node.value === "string") return node.value;
  return void 0;
}
function reExports(program) {
  const imports = /* @__PURE__ */ new Map();
  const out = [];
  const body = Array.isArray(program?.body) ? program.body : [];
  for (const node of body) {
    if (node.type !== "ImportDeclaration" || node.importKind === "type") continue;
    const source = nameOf(node.source);
    if (source === void 0) continue;
    for (const spec of node.specifiers ?? []) {
      if (spec.importKind === "type") continue;
      const local = nameOf(spec.local);
      if (!local) continue;
      if (spec.type === "ImportDefaultSpecifier") imports.set(local, { source, imported: "default" });
      else if (spec.type === "ImportNamespaceSpecifier") imports.set(local, { source, imported: "*" });
      else imports.set(local, { source, imported: nameOf(spec.imported) ?? local });
    }
  }
  for (const node of body) {
    if (node.exportKind === "type") continue;
    if (node.type === "ExportAllDeclaration") {
      const source2 = nameOf(node.source);
      if (source2 !== void 0) out.push({ source: source2, imported: "*", exported: nameOf(node.exported) });
      continue;
    }
    if (node.type === "ExportDefaultDeclaration") {
      const local = node.declaration?.type === "Identifier" ? nameOf(node.declaration) : void 0;
      const from = local ? imports.get(local) : void 0;
      if (from) out.push({ ...from, exported: "default" });
      continue;
    }
    if (node.type !== "ExportNamedDeclaration") continue;
    const source = nameOf(node.source);
    for (const spec of node.specifiers ?? []) {
      if (spec.exportKind === "type") continue;
      const local = nameOf(spec.local);
      const exported = nameOf(spec.exported) ?? local;
      if (!local || !exported) continue;
      if (source !== void 0) {
        out.push({ source, imported: local, exported });
      } else {
        const from = imports.get(local);
        if (from) out.push({ ...from, exported });
      }
    }
  }
  return out;
}
function explicitValueExports(program) {
  const names = /* @__PURE__ */ new Set();
  const addPattern = (pat) => {
    if (!pat) return;
    if (pat.type === "Identifier") {
      const n = nameOf(pat);
      if (n) names.add(n);
    } else if (pat.type === "AssignmentPattern") {
      addPattern(pat.left);
    } else if (pat.type === "RestElement") {
      addPattern(pat.argument);
    } else if (pat.type === "ObjectPattern") {
      for (const prop of pat.properties ?? []) {
        addPattern(prop.value ?? prop.argument);
      }
    } else if (pat.type === "ArrayPattern") {
      for (const el of pat.elements ?? []) addPattern(el);
    }
  };
  const body = Array.isArray(program?.body) ? program.body : [];
  for (const node of body) {
    if (node.exportKind === "type") continue;
    if (node.type === "ExportAllDeclaration") {
      const ns = nameOf(node.exported);
      if (ns) names.add(ns);
      continue;
    }
    if (node.type === "ExportDefaultDeclaration") {
      names.add("default");
      continue;
    }
    if (node.type !== "ExportNamedDeclaration") continue;
    for (const spec of node.specifiers ?? []) {
      if (spec.exportKind === "type") continue;
      const exported = nameOf(spec.exported) ?? nameOf(spec.local);
      if (exported) names.add(exported);
    }
    const decl = node.declaration;
    if (!decl) continue;
    if (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") {
      const id = nameOf(decl.id);
      if (id) names.add(id);
    } else if (decl.type === "VariableDeclaration") {
      for (const d of decl.declarations ?? []) addPattern(d.id);
    }
  }
  return names;
}
async function findPackageExports(ctx, entryFile) {
  const found = {};
  const unread = [];
  if (!ctx.getModuleIds || !ctx.getModuleInfo || !ctx.resolve) return { found, unread };
  const entryReal = entryFile ? realFile(entryFile) : void 0;
  const entries = [...ctx.getModuleIds()].filter(
    (id) => ctx.getModuleInfo(id)?.isEntry && (!entryReal || realFile(idFile(id)) === entryReal)
  );
  const names = /* @__PURE__ */ new Map();
  const programs = /* @__PURE__ */ new Map();
  const programOf = (id) => {
    if (programs.has(id)) return programs.get(id);
    const info = ctx.getModuleInfo(id);
    let program = null;
    try {
      if (info?.ast && typeof info.ast === "object") program = info.ast;
    } catch {
      program = null;
    }
    if (!program && typeof info?.code === "string") {
      if (!ctx.parse) {
        unread.push({ id, reason: "the bundler has no parser" });
      } else {
        const lang = parserLanguage(id);
        try {
          program = ctx.parse(info.code, lang ? { lang } : void 0);
        } catch (err) {
          unread.push({ id, reason: firstLine(err?.message) ?? "the parser failed" });
        }
      }
    }
    programs.set(id, program);
    return program;
  };
  const seen = /* @__PURE__ */ new Set();
  const walk = async (id, wanted, shadowed, depth) => {
    const wantedKey = wanted ? [...wanted].map(([inner, outer]) => `${inner}>${outer}`).join(",") : `*!${[...shadowed].sort().join(",")}`;
    const key = `${id}
${wantedKey}`;
    if (depth > 8 || seen.has(key)) return;
    seen.add(key);
    const program = programOf(id);
    if (!program) return;
    const explicit = explicitValueExports(program);
    for (const edge of reExports(program)) {
      let outer;
      if (edge.exported !== void 0) {
        if (wanted) {
          if (!wanted.has(edge.exported)) continue;
          outer = wanted.get(edge.exported);
        } else {
          if (shadowed.has(edge.exported)) continue;
          outer = edge.exported;
        }
      }
      const resolved = await ctx.resolve(edge.source, id).catch(() => null);
      if (!resolved || resolved.external) continue;
      const installed = isInstalledFile(resolved.id);
      if (edge.exported === void 0) {
        if (!installed) {
          if (wanted) {
            const nextWanted = new Map([...wanted].filter(([inner]) => !explicit.has(inner)));
            if (nextWanted.size > 0) await walk(resolved.id, nextWanted, shadowed, depth + 1);
          } else {
            const nextShadowed = explicit.size > 0 ? /* @__PURE__ */ new Set([...shadowed, ...explicit]) : shadowed;
            await walk(resolved.id, void 0, nextShadowed, depth + 1);
          }
        }
        continue;
      }
      if (installed) {
        const pkg = installedPackageName(resolved.id, names);
        if (pkg) found[outer] = pkg;
      } else if (edge.imported !== "*") {
        await walk(resolved.id, /* @__PURE__ */ new Map([[edge.imported, outer]]), shadowed, depth + 1);
      }
    }
  };
  for (const entry of entries) await walk(entry, void 0, /* @__PURE__ */ new Set(), 0);
  return { found, unread };
}
function packageExportsPlugin(scratch, repoRoot, entryFile) {
  const file = path.join(scratch, PACKAGE_EXPORTS_FILE);
  rmSync(file, { force: true });
  return {
    name: "statecraft:package-exports",
    async buildEnd(error) {
      if (error) return;
      try {
        const { found, unread } = await findPackageExports(this, entryFile);
        if (Object.keys(found).length > 0) writeFileSync(file, JSON.stringify(found));
        if (unread.length > 0) {
          const shown = unread.slice(0, 3).map(({ id, reason }) => {
            const rel = repoRoot ? path.relative(repoRoot, idFile(id)) : idFile(id);
            return `${rel.split(path.sep).join("/")} (${reason})`;
          });
          const more = unread.length > 3 ? ` and ${unread.length - 3} more` : "";
          warn({
            code: "package_exports_unread",
            message: `Statecraft could not read the exports of ${shown.join(", ")}${more}. The editor may offer Edit for a component from an npm package that these files export. Editing it will fail.`
          });
        }
      } catch {
      }
    }
  };
}
function writeWebpackPackageExports(stats, scratch) {
  const file = path.join(scratch, PACKAGE_EXPORTS_FILE);
  rmSync(file, { force: true });
  const found = {};
  try {
    const comp = stats?.compilation;
    const graph = comp?.moduleGraph;
    const deps = comp?.entries?.get?.("bundle")?.dependencies ?? [];
    const names = /* @__PURE__ */ new Map();
    for (const dep of deps) {
      const entryMod = graph?.getModule?.(dep);
      if (!entryMod || typeof graph?.getExportsInfo !== "function") continue;
      const exportsInfo = graph.getExportsInfo(entryMod);
      for (const exp of exportsInfo?.exports ?? []) {
        const name = exp?.name;
        if (typeof name !== "string" || !name || name.startsWith("__statecraft_")) continue;
        if (typeof exp.getTarget !== "function") continue;
        const target2 = exp.getTarget(graph);
        const res = target2?.module?.resource ?? target2?.module?.rootModule?.resource;
        if (typeof res === "string" && isInstalledFile(res)) {
          const pkg = installedPackageName(res, names);
          if (pkg) found[name] = pkg;
        }
      }
    }
    if (Object.keys(found).length > 0) writeFileSync(file, JSON.stringify(found));
  } catch {
  }
  return found;
}
function vendorUrl(name, version, file = "index") {
  return `/vendor/${name}@${version}/${file}.js`;
}
const REACT_VERSION = "18.3.1";
const REACT_PEERS = [
  // Every /vendor/ file leaves the other vendored packages as bare imports,
  // so react-dom and the bundle's components share the importmap's React.
  // `react/jsx-dev-runtime` is there for development builds, such as a
  // Vite dev server's.
  {
    specifier: "react",
    importmapUrl: vendorUrl("react", REACT_VERSION),
    externalSpec: "react",
    locked: true,
    workerResolver: "pinned-react",
    subpathEntries: {
      "react/jsx-dev-runtime": vendorUrl("react", REACT_VERSION, "jsx-dev-runtime")
    },
    lockedPrefixes: ["react/"]
  },
  {
    specifier: "react-dom",
    importmapUrl: vendorUrl("react-dom", REACT_VERSION),
    externalSpec: "react-dom",
    locked: true,
    workerResolver: "worker-node",
    subpathEntries: {
      "react-dom/client": vendorUrl("react-dom", REACT_VERSION, "client")
    },
    lockedPrefixes: ["react-dom/"]
  },
  // Tracked separately for the locked-peer guard and worker-resolver
  // bookkeeping; the actual importmap URL lives in `react-dom`'s
  // `subpathEntries` above so flattening produces a single entry.
  {
    specifier: "react-dom/client",
    importmapUrl: null,
    externalSpec: null,
    locked: true,
    workerResolver: "worker-node"
  },
  // Vite library mode emits bare imports for the automatic JSX runtime;
  // the daemon externalises it so the bundle stays slim. Unlocked as a row,
  // but a design system still cannot repoint it, because it falls under the
  // locked `react/` prefix.
  {
    specifier: "react/jsx-runtime",
    importmapUrl: vendorUrl("react", REACT_VERSION, "jsx-runtime"),
    externalSpec: "react/jsx-runtime",
    locked: false,
    workerResolver: "worker-node"
  },
  // React's internal task-scheduling package. Two copies would mean two
  // task queues and broken concurrent-mode behaviour, so it's locked. The
  // browser pulls it transitively via react's resolved URL; the daemon
  // doesn't list it as an external because no first-party DS bundle
  // declares it as a direct peer.
  {
    specifier: "scheduler",
    importmapUrl: null,
    externalSpec: null,
    locked: true,
    workerResolver: "worker-node"
  },
  {
    specifier: "@emotion/react",
    importmapUrl: vendorUrl("@emotion/react", "11.14.0"),
    externalSpec: "@emotion/react",
    locked: false,
    workerResolver: "worker-node"
  },
  {
    specifier: "@emotion/styled",
    importmapUrl: vendorUrl("@emotion/styled", "11.14.0"),
    externalSpec: "@emotion/styled",
    locked: false,
    workerResolver: "worker-node"
  },
  {
    specifier: "@emotion/cache",
    importmapUrl: vendorUrl("@emotion/cache", "11.14.0"),
    externalSpec: "@emotion/cache",
    locked: false,
    workerResolver: "worker-node"
  },
  {
    specifier: "@ant-design/cssinjs",
    importmapUrl: vendorUrl("@ant-design/cssinjs", "1.21.1"),
    externalSpec: "@ant-design/cssinjs",
    locked: false,
    workerResolver: "worker-node"
  },
  // Importmap-only conveniences. Useful for url-source bundles that pull these
  // in directly, but not part of the bundler's externals baseline (no DS YAML
  // has yet needed them as a declared peer).
  {
    specifier: "@ant-design/colors",
    importmapUrl: vendorUrl("@ant-design/colors", "6.0.0"),
    externalSpec: null,
    locked: false,
    workerResolver: "worker-node"
  },
  {
    specifier: "@ant-design/fast-color",
    importmapUrl: vendorUrl("@ant-design/fast-color", "2.0.6"),
    externalSpec: null,
    locked: false,
    workerResolver: "worker-node"
  },
  {
    specifier: "@rc-component/qrcode",
    importmapUrl: vendorUrl("@rc-component/qrcode", "1.0.0"),
    externalSpec: null,
    locked: false,
    workerResolver: "worker-node"
  },
  {
    specifier: "@griffel/react",
    importmapUrl: vendorUrl("@griffel/react", "1.5.27"),
    externalSpec: "@griffel/react",
    locked: false,
    workerResolver: "worker-node"
  },
  {
    specifier: "class-variance-authority",
    importmapUrl: vendorUrl("class-variance-authority", "0.7.1"),
    externalSpec: "class-variance-authority",
    locked: false,
    workerResolver: "worker-node"
  },
  {
    specifier: "clsx",
    importmapUrl: vendorUrl("clsx", "2.1.1"),
    externalSpec: "clsx",
    locked: false,
    workerResolver: "worker-node"
  },
  {
    specifier: "tailwind-merge",
    importmapUrl: vendorUrl("tailwind-merge", "3.5.0"),
    externalSpec: "tailwind-merge",
    locked: false,
    workerResolver: "worker-node"
  },
  {
    specifier: "@radix-ui/react-slot",
    importmapUrl: vendorUrl("@radix-ui/react-slot", "1.2.4"),
    externalSpec: "@radix-ui/react-slot",
    locked: false,
    workerResolver: "worker-node"
  },
  {
    specifier: "styled-components",
    importmapUrl: vendorUrl("styled-components", "5.3.11"),
    externalSpec: "styled-components",
    locked: false,
    workerResolver: "worker-node"
  },
  {
    specifier: "styletron-react",
    importmapUrl: vendorUrl("styletron-react", "6.1.1"),
    externalSpec: "styletron-react",
    locked: false,
    workerResolver: "worker-node"
  },
  {
    specifier: "styletron-engine-atomic",
    importmapUrl: vendorUrl("styletron-engine-atomic", "1.5.0"),
    externalSpec: "styletron-engine-atomic",
    locked: false,
    workerResolver: "worker-node"
  },
  // Routing libraries, pinned so the canvas's `<CanvasRouterIsolation>`
  // wrapper and any DS bundle that imports these share one module
  // instance. Without the pin (and the matching daemon-side baseline
  // external), a bundled `<Link>` and the wrapper's `<MemoryRouter>` live
  // in two different NavigationContexts; `useContext` returns null and
  // the canvas crashes with `h.useContext(...) is null`.
  {
    specifier: "react-router-dom",
    importmapUrl: vendorUrl("react-router-dom", "7.18.7"),
    externalSpec: "react-router-dom",
    locked: true,
    workerResolver: "worker-node"
  },
  {
    specifier: "wouter",
    importmapUrl: vendorUrl("wouter", "3.5.0"),
    externalSpec: "wouter",
    locked: true,
    workerResolver: "worker-node"
  },
  {
    specifier: "wouter/memory-location",
    importmapUrl: vendorUrl("wouter", "3.5.0", "memory-location"),
    externalSpec: "wouter/memory-location",
    locked: true,
    workerResolver: "worker-node"
  },
  {
    specifier: "@tanstack/react-router",
    importmapUrl: vendorUrl("@tanstack/react-router", "1.168.21"),
    externalSpec: "@tanstack/react-router",
    locked: true,
    workerResolver: "worker-node"
  },
  // Next.js framework primitives are inert shims. The browser canvas
  // serves them from `public/canvas-shims/`; the worker provides parallel
  // Node-side shims in `services/journey-worker/src/peerShims.ts` because
  // the real next packages are tightly coupled to the `next dev`/
  // `next build` runtime and do not function standalone.
  {
    specifier: "next/link",
    importmapUrl: "/canvas-shims/next-link.js",
    externalSpec: "next/link",
    locked: true,
    workerResolver: "shim"
  },
  {
    specifier: "next/navigation",
    importmapUrl: "/canvas-shims/next-navigation.js",
    externalSpec: "next/navigation",
    locked: true,
    workerResolver: "shim"
  },
  {
    specifier: "next/router",
    importmapUrl: "/canvas-shims/next-router.js",
    externalSpec: "next/router",
    locked: true,
    workerResolver: "shim"
  }
];
const DEFAULT_VUE_VERSION = "3.5.47";
const HOST_PEERS = {
  react: REACT_PEERS
};
function findPackageDir(name, fromDir) {
  let dir = path.resolve(fromDir);
  for (; ; ) {
    const candidate = path.join(dir, "node_modules", name, "package.json");
    if (existsSync(candidate)) return realpathSync(path.dirname(candidate));
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
function readPackageJson(dir) {
  return JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
}
const NODE_CONDITIONS = ["node", "import", "module", "default"];
const BROWSER_CONDITIONS = ["browser", "import", "module", "default"];
function pickTarget(value, conditions) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    for (const v of value) {
      const t = pickTarget(v, conditions);
      if (t) return t;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const [key, v] of Object.entries(value)) {
      if (conditions.includes(key)) {
        const t = pickTarget(v, conditions);
        if (t) return t;
      }
    }
  }
  return null;
}
function resolveNodeEntry(pkgDir, subpath = ".") {
  return resolveEntry(pkgDir, subpath, NODE_CONDITIONS);
}
function resolveBrowserEntry(pkgDir, subpath = ".") {
  return resolveEntry(pkgDir, subpath, BROWSER_CONDITIONS);
}
function resolveEntry(pkgDir, subpath, conditions) {
  const pkg = readPackageJson(pkgDir);
  const exportsField = pkg.exports;
  if (exportsField !== void 0) {
    const isSubpathMap = exportsField !== null && typeof exportsField === "object" && !Array.isArray(exportsField) && Object.keys(exportsField).some((k) => k.startsWith("."));
    const entry = isSubpathMap ? exportsField[subpath] : exportsField;
    const target2 = pickTarget(entry, conditions);
    if (target2) return path.join(pkgDir, target2);
  }
  if (subpath !== ".") return path.join(pkgDir, subpath);
  const main2 = pkg.module || pkg.main || "index.js";
  return path.join(pkgDir, main2);
}
async function importFromRepo(name, fromDir) {
  const dir = findPackageDir(name, fromDir);
  if (!dir) return null;
  const file = resolveNodeEntry(dir);
  const mod = await import(pathToFileURL(file).href);
  const version = String(readPackageJson(dir).version ?? "0.0.0");
  return { mod, dir, version };
}
function majorOf(version) {
  const m = /^(\d+)/.exec(version);
  return m ? Number(m[1]) : 0;
}
const REACT_PEER_CANDIDATES = [
  ...HOST_PEERS.react.filter((p) => p.workerResolver !== "shim").map((p) => p.specifier),
  "react-dom/server"
];
const REACT_SHIM_EXTERNALS = HOST_PEERS.react.filter((p) => p.workerResolver === "shim").map((p) => p.specifier);
function packageName(specifier) {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}
const VUE_PEER_TARGETS = /* @__PURE__ */ new Map([
  ["vue", "vue/dist/vue.esm-bundler.js"],
  ["vue/server-renderer", "vue/server-renderer"]
]);
function planPeers(configRoot, scratch, opts = {}) {
  if (opts.framework === "vue") return planVuePeers(configRoot, scratch, opts);
  const facades = /* @__PURE__ */ new Map();
  const targets = /* @__PURE__ */ new Map();
  const reactDir = findPackageDir("react", configRoot);
  const reactMajor = reactDir ? majorOf(String(readPackageJson(reactDir).version ?? "0")) : 0;
  if (reactMajor < 18) return { framework: "react", facades, targets, reactMajor };
  if (!findPackageDir("react-dom", configRoot)) return { framework: "react", facades, targets, reactMajor };
  const dir = path.join(scratch, "peers");
  mkdirSync(dir, { recursive: true });
  for (const specifier of REACT_PEER_CANDIDATES) {
    if (opts.live && specifier === "react-dom/server") continue;
    if (!findPackageDir(packageName(specifier), configRoot)) continue;
    const file = path.join(dir, `${peerFileStem(specifier)}.js`);
    writeFileSync(file, `export * from ${JSON.stringify(specifier)};
`);
    facades.set(specifier, file);
  }
  return { framework: "react", facades, targets, reactMajor };
}
function planVuePeers(configRoot, scratch, opts) {
  const facades = /* @__PURE__ */ new Map();
  const targets = /* @__PURE__ */ new Map();
  const vueDir = findPackageDir("vue", configRoot);
  const vueMajor = vueDir ? majorOf(String(readPackageJson(vueDir).version ?? "0")) : 0;
  if (vueMajor < 3) return { framework: "vue", facades, targets, reactMajor: vueMajor };
  const dir = path.join(scratch, "peers");
  mkdirSync(dir, { recursive: true });
  for (const [specifier, target2] of VUE_PEER_TARGETS) {
    if (opts.live && specifier === "vue/server-renderer") continue;
    const file = path.join(dir, `${peerFileStem(specifier)}.js`);
    writeFileSync(file, `export * from ${JSON.stringify(target2)};
`);
    facades.set(specifier, file);
    targets.set(specifier, target2);
  }
  return { framework: "vue", facades, targets, reactMajor: vueMajor };
}
function ownRuntimeWarning(plan) {
  if (plan.facades.size > 0) return null;
  if (plan.framework === "vue") {
    return {
      code: "own_vue_unavailable",
      message: plan.reactMajor > 0 ? `This repo uses Vue ${plan.reactMajor}. Frames need Vue 3 to use the repo's own Vue, so they use Statecraft's own copy of Vue ${DEFAULT_VUE_VERSION}.` : `Statecraft could not find Vue in this repo, so frames use Statecraft's own copy of Vue ${DEFAULT_VUE_VERSION}.`
    };
  }
  return {
    code: "own_react_unavailable",
    message: plan.reactMajor > 0 ? `This repo uses React ${plan.reactMajor}. Frames need React 18 or later to use the repo's own React, so they use Statecraft's own copy of React 18.3.1.` : "Statecraft could not find React in this repo, so frames use Statecraft's own copy of React 18.3.1."
  };
}
function realPath$2(file) {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}
const IDENT = /^[A-Za-z_$][\w$]*$/;
function peerFacadePlugin(plan, configRoot) {
  const byFile = /* @__PURE__ */ new Map();
  if (plan.framework === "react") for (const [spec, file] of plan.facades) byFile.set(realPath$2(file), spec);
  const importer = path.join(configRoot, "__statecraft_peer_importer__.js");
  return {
    name: "statecraft:peer-facades",
    enforce: "pre",
    async load(id) {
      const specifier = byFile.get(realPath$2(id.split("?")[0]));
      if (!specifier) return null;
      const resolved = await this.resolve(specifier, importer, { skipSelf: true });
      if (!resolved || resolved.external) {
        return `export * from ${JSON.stringify(specifier)};
`;
      }
      const virtual = resolved.id.startsWith("\0");
      const nodeFile = resolved.id.replace(/^\0/, "").split("?")[0];
      const target2 = virtual ? specifier : resolved.id;
      let names = [];
      let hasDefault = false;
      try {
        const ns = await import(pathToFileURL(nodeFile).href);
        names = Object.keys(ns).filter((k) => k !== "default" && k !== "__esModule" && IDENT.test(k));
        hasDefault = "default" in ns;
      } catch {
        return `export * from ${JSON.stringify(target2)};
`;
      }
      const lines = [];
      if (names.length > 0) lines.push(`export { ${names.join(", ")} } from ${JSON.stringify(target2)};`);
      if (hasDefault) lines.push(`export { default } from ${JSON.stringify(target2)};`);
      return `${lines.join("\n")}
`;
    }
  };
}
async function nodeExportNames(specifier, configRoot) {
  const name = packageName(specifier);
  const pkgDir = findPackageDir(name, configRoot);
  if (!pkgDir) return null;
  try {
    const subpath = specifier === name ? "." : `.${specifier.slice(name.length)}`;
    const ns = await import(pathToFileURL(resolveNodeEntry(pkgDir, subpath)).href);
    return { names: Object.keys(ns).filter((k) => k !== "default" && k !== "__esModule" && IDENT.test(k)), hasDefault: "default" in ns };
  } catch {
    return null;
  }
}
async function writeExplicitFacades(plan, configRoot) {
  if (plan.framework !== "react") return;
  for (const [specifier, file] of plan.facades) {
    const found = await nodeExportNames(specifier, configRoot);
    const spec = JSON.stringify(specifier);
    if (!found) {
      writeFileSync(file, `export * from ${spec};
`);
      continue;
    }
    const lines = [`import * as ns from ${spec};`];
    if (found.names.length > 0) lines.push(`export const { ${found.names.join(", ")} } = ns;`);
    lines.push("const d = Reflect.get(ns, 'default');", "export default d === undefined ? ns : d;");
    writeFileSync(file, `${lines.join("\n")}
`);
  }
}
function devPeerFacadePlugin(plan, configRoot) {
  const byFile = /* @__PURE__ */ new Map();
  if (plan.framework === "react") for (const [spec, file] of plan.facades) byFile.set(realPath$2(file), spec);
  return {
    name: "statecraft:peer-facades-dev",
    enforce: "pre",
    async load(id) {
      const specifier = byFile.get(realPath$2(id.split("?")[0]));
      if (!specifier) return null;
      const name = packageName(specifier);
      const pkgDir = findPackageDir(name, configRoot);
      let names = [];
      let hasDefault = false;
      try {
        if (!pkgDir) throw new Error("not installed");
        const subpath = specifier === name ? "." : `.${specifier.slice(name.length)}`;
        const ns = await import(pathToFileURL(resolveBrowserEntry(pkgDir, subpath)).href);
        names = Object.keys(ns).filter((k) => k !== "default" && k !== "__esModule" && IDENT.test(k));
        hasDefault = "default" in ns;
      } catch {
        return `export * from ${JSON.stringify(specifier)};
`;
      }
      const lines = [];
      if (names.length > 0) lines.push(`export { ${names.join(", ")} } from ${JSON.stringify(specifier)};`);
      if (hasDefault) lines.push(`export { default } from ${JSON.stringify(specifier)};`);
      return `${lines.join("\n")}
`;
    }
  };
}
const EXCLUDED_SETTINGS_MODE = "excluded-settings";
const MARK = "STATECRAFT_EXCLUDED_SETTINGS ";
const CHILD_TIMEOUT_MS = 3e4;
const PARENT_PID_ENV = "STATECRAFT_DRIVER_PID";
const DRIVER_FILE = fileURLToPath(import.meta.url);
const KEPT_SETTINGS = [
  ["esbuild", "jsx"],
  ["esbuild", "jsxFactory"],
  ["esbuild", "jsxFragment"],
  ["esbuild", "jsxImportSource"],
  ["esbuild", "jsxSideEffects"],
  ["oxc", "jsx", "runtime"],
  ["oxc", "jsx", "importSource"],
  ["oxc", "jsx", "pragma"],
  ["oxc", "jsx", "pragmaFrag"],
  ["oxc", "jsx", "throwIfNamespace"],
  ["resolve", "dedupe"],
  ["resolve", "conditions"]
];
function valueAt(value, at) {
  let v = value;
  for (const key of at) {
    if (!v || typeof v !== "object") return void 0;
    v = v[key];
  }
  return v;
}
function setAt(target2, at, value) {
  let t = target2;
  for (const key of at.slice(0, -1)) t = t[key] ??= {};
  t[at[at.length - 1]] = value;
}
function keptSettingsAdded(withAll, withKept) {
  const settings = {};
  for (const at of KEPT_SETTINGS) {
    const added = settingsAdded(valueAt(withAll, at), valueAt(withKept, at));
    if (added !== void 0) setAt(settings, at, added);
  }
  const jsx = valueAt(withAll, ["oxc", "jsx"]);
  if (typeof jsx === "string" && jsx !== valueAt(withKept, ["oxc", "jsx"])) setAt(settings, ["oxc", "jsx"], jsx);
  return settings;
}
function safeConfigFn(fn) {
  return function(...args) {
    try {
      const out = fn.apply(this, args);
      if (out && typeof out.then === "function") {
        return out.catch(() => void 0);
      }
      return out;
    } catch {
      return void 0;
    }
  };
}
function configHookOnly(plugin, guardErrors = false) {
  const copy = { ...plugin };
  for (const [key, value] of Object.entries(copy)) {
    if (key === "config" || key === "apply") continue;
    const hook = typeof value === "function" || !!value && typeof value === "object" && typeof value.handler === "function";
    if (hook) delete copy[key];
  }
  if (guardErrors && copy.config) {
    if (typeof copy.config === "function") {
      copy.config = safeConfigFn(copy.config);
    } else if (typeof copy.config === "object" && typeof copy.config.handler === "function") {
      const obj = copy.config;
      copy.config = { ...obj, handler: safeConfigFn(obj.handler) };
    }
  }
  return copy;
}
function isExcluded(exclude, name) {
  return typeof name === "string" && exclude.some((x) => name === x || name.startsWith(`${x}:`));
}
const isPlain = (v) => !!v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype;
function serialised(v) {
  if (typeof v === "function") return void 0;
  try {
    return v8.serialize(v);
  } catch {
    return void 0;
  }
}
function settingsAdded(withAll, withKept) {
  if (isPlain(withAll)) {
    const kept = isPlain(withKept) ? withKept : {};
    const out = {};
    for (const key of Object.keys(withAll)) {
      const added = settingsAdded(withAll[key], kept[key]);
      if (added !== void 0) out[key] = added;
    }
    return Object.keys(out).length > 0 ? out : void 0;
  }
  if (Array.isArray(withAll)) {
    const have = new Set((Array.isArray(withKept) ? withKept : []).map((v) => serialised(v)?.toString("base64")));
    const added = [];
    for (const item of withAll) {
      const key = serialised(item)?.toString("base64");
      if (key === void 0 || have.has(key)) continue;
      have.add(key);
      added.push(item);
    }
    return added.length > 0 ? added : void 0;
  }
  const value = serialised(withAll);
  if (withAll === void 0 || value === void 0) return void 0;
  const before = serialised(withKept);
  return before && before.equals(value) ? void 0 : withAll;
}
function settingPaths(settings, at = "") {
  if (!isPlain(settings)) return [at];
  return Object.entries(settings).flatMap(([k, v]) => settingPaths(v, at ? `${at}.${k}` : k));
}
async function printExcludedSettings(input) {
  process.env.NODE_ENV = "production";
  const parent = Number(process.env[PARENT_PID_ENV]);
  if (parent > 0) {
    setInterval(() => {
      try {
        process.kill(parent, 0);
      } catch {
        process.exit(1);
      }
    }, 1e3).unref();
  }
  const settings = await readExcludedSettings(input);
  await new Promise((done) => process.stdout.write(`
${MARK}${v8.serialize(settings).toString("base64")}
`, () => done()));
  process.exit(0);
}
async function readExcludedSettings(input) {
  const loadedVite = await importFromRepo("vite", input.configRoot);
  if (!loadedVite) throw new Error(`Could not find the \`vite\` package from \`${input.configRoot}\`.`);
  const vite = loadedVite.mod;
  const env = { command: "build", mode: "production", isSsrBuild: false, isPreview: false };
  const resolve = async (keepExcluded) => {
    const loaded = await vite.loadConfigFromFile(env, input.configFile ?? void 0, input.configRoot);
    if (!loaded) throw new Error("No Vite config file was found.");
    const user = typeof input.configIndex === "string" ? pickConfigKey(loaded.config, input.configIndex) : loaded.config;
    const configDir = path.dirname(loaded.path);
    const root = user.root ? path.resolve(configDir, user.root) : configDir;
    const plugins = (await flattenPlugins$1(user.plugins)).filter((p) => keepExcluded || !isExcluded(input.pluginExclude, p?.name)).map((p) => configHookOnly(p, keepExcluded && isExcluded(input.pluginExclude, p?.name)));
    return vite.resolveConfig({ ...user, configFile: false, root, plugins, logLevel: "silent" }, "build", "production", "production");
  };
  return keptSettingsAdded(await resolve(true), await resolve(false));
}
function excludedPluginSettings(input, anyExcluded, fromOtherTool, target2 = "build") {
  if (fromOtherTool || !anyExcluded) return null;
  mkdirSync(input.scratch, { recursive: true });
  const inputFile = path.join(input.scratch, "statecraft-excluded-settings-input.json");
  writeFileSync(inputFile, JSON.stringify(input));
  const r = spawnSync(process.execPath, [DRIVER_FILE, inputFile, EXCLUDED_SETTINGS_MODE], {
    cwd: input.configRoot,
    encoding: "utf8",
    maxBuffer: 1 << 28,
    timeout: CHILD_TIMEOUT_MS,
    env: { ...process.env, [PARENT_PID_ENV]: String(process.pid) }
  });
  const found = new RegExp(`\\n${MARK}(\\S+)\\n`).exec(r.stdout ?? "");
  if (r.status !== 0 || !found) {
    const timedOut = r.error?.code === "ETIMEDOUT";
    const why = timedOut ? `it took longer than ${CHILD_TIMEOUT_MS / 1e3} seconds` : firstErrorLine(r.stderr ?? "") ?? (r.error ? String(r.error.message) : r.status === 0 ? "a config hook never finished" : `it stopped with exit code ${r.status}`);
    return {
      settings: null,
      note: `Could not read the config settings that excluded plugins add, so the ${target2} goes without them: ${why}`
    };
  }
  const settings = v8.deserialize(Buffer.from(found[1], "base64"));
  const paths = settingPaths(settings);
  return {
    settings,
    note: paths.length > 0 ? `Kept the config settings that excluded plugins add: ${paths.join(", ")}.` : "Excluded plugins add no config settings that frames use."
  };
}
function firstErrorLine(stderr) {
  const lines = stderr.split("\n").map((l) => l.trim()).filter(Boolean);
  return (lines.find((l) => /error/i.test(l)) ?? lines[0])?.slice(0, 300);
}
function excludedSettingsPlugin(kept) {
  const settings = kept?.settings;
  if (!settings || Object.keys(settings).length === 0) return [];
  return [{ name: "statecraft:excluded-plugin-settings", config: () => settings }];
}
function missingBundle(outDir) {
  const written = [];
  const walk = (dir) => {
    for (const entry of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "assets") walk(full);
      } else if (/\.(m?js|css)$/.test(entry.name)) {
        written.push(path.relative(outDir, full));
      }
    }
  };
  walk(outDir);
  const list = written.length > 0 ? `It wrote:
${written.slice(0, 10).join("\n")}` : "It wrote no JavaScript or CSS files.";
  const nested = written.some((f) => f.includes(path.sep));
  return new DriverError(
    "Bundle output missing",
    `Vite finished but did not write ${path.join(outDir, "bundle.js")}. ${list}`,
    nested ? "A plugin in your Vite config sent the build to a folder of its own. This happens with frameworks that build the whole app for several environments, such as TanStack Start. Statecraft cannot build these yet." : void 0
  );
}
async function loadViteConfig(vite, input) {
  try {
    return await vite.loadConfigFromFile(
      { command: "build", mode: "production", isSsrBuild: false, isPreview: false },
      input.configFile ?? void 0,
      input.configRoot
    );
  } catch (err) {
    console.error(err?.stack ?? String(err));
    throw new DriverError(
      "Your Vite config could not load",
      firstErrorLine$1(err),
      "Vite runs the config file before the build starts. Check that the packages it imports are installed and built. The build log has the whole error."
    );
  }
}
function outputKeys(output) {
  const list = Array.isArray(output) ? output : output && typeof output === "object" ? [output] : [];
  return [...new Set(list.flatMap((o) => o && typeof o === "object" ? Object.keys(o) : []))].sort();
}
async function flattenPlugins$1(list) {
  const out = [];
  const visit = async (p) => {
    const v = await p;
    if (!v) return;
    if (Array.isArray(v)) {
      for (const item of v) await visit(item);
      return;
    }
    out.push(tagHookErrors(v));
  };
  await visit(list);
  return out;
}
const UNNAMED_HOOKS = ["config", "configResolved", "configEnvironment", "configureServer", "buildStart"];
function tagHookErrors(plugin) {
  const p = plugin;
  const name = p && typeof p === "object" ? p.name : void 0;
  if (typeof name !== "string") return plugin;
  for (const hook of UNNAMED_HOOKS) {
    const value = p[hook];
    const fn = typeof value === "function" ? value : typeof value?.handler === "function" ? value.handler : null;
    if (!fn || fn[TAGGED]) continue;
    const wrapped = async function(...args) {
      try {
        return await fn.apply(this, args);
      } catch (err) {
        if (err && typeof err === "object" && !err.plugin) {
          err.plugin = name;
        }
        throw err;
      }
    };
    wrapped[TAGGED] = true;
    try {
      p[hook] = typeof value === "function" ? wrapped : { ...value, handler: wrapped };
    } catch {
    }
  }
  return plugin;
}
const TAGGED = Symbol("statecraft:tagged-hook");
async function buildWithVite(input, preloaded) {
  const loadedVite = preloaded ? { mod: preloaded.vite, version: preloaded.vite.version } : await importFromRepo("vite", input.configRoot);
  if (!loadedVite) {
    throw new DriverError(
      "Vite is not installed",
      `Could not find the \`vite\` package from \`${input.configRoot}\`.`,
      "Install your dependencies, or set `build.bundler` in statecraft.yaml."
    );
  }
  const vite = loadedVite.mod;
  const version = vite.version ?? loadedVite.version;
  const reportedVersion = preloaded ? `${preloaded.version} (Vite ${version})` : version;
  const major = majorOf(version);
  if (major < 4) {
    throw new DriverError("Vite is too old", `Vite ${version} is installed. Statecraft needs Vite 4 or later.`, TOO_OLD_SUGGESTION);
  }
  const usesRolldown = major >= 8;
  const bundlerOptionsKey = usesRolldown ? "rolldownOptions" : "rollupOptions";
  process.env.NODE_ENV = "production";
  const loaded = preloaded ? { path: preloaded.file ?? path.join(input.configRoot, "vite.config"), config: preloaded.config } : await loadViteConfig(vite, input);
  const user = typeof input.configIndex === "string" ? pickConfigKey(loaded?.config, input.configIndex) : loaded?.config ?? {};
  const configDir = preloaded ? input.configRoot : loaded ? path.dirname(loaded.path) : input.configRoot;
  const root = user.root ? path.resolve(configDir, user.root) : configDir;
  const warnings = [];
  const dropped = [];
  const excluded = (name) => isExcluded(input.pluginExclude, name);
  const leftOut = [];
  const userPlugins2 = (await flattenPlugins$1(user.plugins)).filter((p) => {
    const own = preloaded?.leaveOut?.find((l) => l.name === p?.name);
    if (own) {
      leftOut.push(`Left out ${preloaded?.label}'s \`${own.name}\` plugin: ${own.reason}`);
      return false;
    }
    if (!excluded(p?.name)) return true;
    dropped.push(String(p.name));
    return false;
  });
  setUserPlugins(userPlugins2.map((p) => String(p?.name ?? "unnamed")));
  const keptSettings = excludedPluginSettings(input, dropped.length > 0, !!preloaded, "build");
  if (keptSettings) {
    leftOut.push(keptSettings.note);
    if (keptSettings.settings === null) {
      warn({ code: "excluded_plugin_settings_unreadable", message: keptSettings.note });
    }
  }
  const styles2 = input.styles;
  const written = writeEntry(input, styles2);
  const peers = planPeers(input.configRoot, input.scratch, { framework: input.framework });
  const ownPeers = peers !== null && peers.facades.size > 0;
  const external = [
    .../* @__PURE__ */ new Set([
      ...input.externals,
      ...input.framework === "react" ? REACT_SHIM_EXTERNALS : [],
      ...ownPeers ? [] : input.fallbackExternals
    ])
  ];
  const runtimeWarning = ownRuntimeWarning(peers);
  if (runtimeWarning) warn(runtimeWarning);
  const outDir = path.join(input.scratch, "dist");
  rmSync(outDir, { recursive: true, force: true });
  const entries = { bundle: written.entryFile, "statecraft-prelude": written.preludeFile };
  for (const [spec, file] of peers?.facades ?? []) entries[`peers/${peerFileStem(spec)}`] = file;
  const defines = {};
  for (const [k, v] of input.defines) defines[k] = v;
  const { rollupOptions: userRollup, rolldownOptions: userRolldown, ...userBuild } = user.build ?? {};
  const userBundler = { ...userRollup ?? {}, ...userRolldown ?? {} };
  const droppedOutput = outputKeys(userBundler.output);
  delete userBundler.input;
  delete userBundler.output;
  const bundlerOptions = {
    ...userBundler,
    // Entries are set here, not through `build.lib`. Library mode inlines every
    // font and image into the CSS and JavaScript as a data URL, whatever its size.
    input: entries,
    external,
    preserveEntrySignatures: "strict",
    output: {
      format: "es",
      entryFileNames: "[name].js",
      chunkFileNames: "assets/[name]-[hash].js",
      assetFileNames: (info) => {
        const name = info.names?.[0] ?? info.name ?? "";
        return name.endsWith(".css") ? "bundle.css" : "assets/[name]-[hash][extname]";
      }
    }
  };
  const buildOptions = {
    lib: false,
    outDir,
    emptyOutDir: true,
    cssCodeSplit: false,
    // The polyfill is for HTML pages. The canvas loads the entries itself.
    modulePreload: { polyfill: false },
    copyPublicDir: false,
    manifest: false,
    ssrManifest: false,
    // Vite 8: chunks import each other through names that only an import map
    // resolves. The canvas loads the bundle without that map.
    chunkImportMap: false,
    ssr: false,
    watch: null,
    write: true,
    reportCompressedSize: false,
    sourcemap: input.sourcemap ?? false,
    [bundlerOptionsKey]: bundlerOptions
  };
  if (input.framework === "vue") {
    buildOptions.commonjsOptions = { ...buildOptions.commonjsOptions ?? {}, esmExternals: true };
  }
  const ownBuildOptions = () => ({
    ...buildOptions,
    [bundlerOptionsKey]: { ...bundlerOptions, input: { ...entries }, output: { ...bundlerOptions.output } }
  });
  const inlineFiles = written.inlineFiles;
  const inlineResolver = {
    name: "statecraft:inline-sources",
    enforce: "pre",
    async resolveId(source, importer) {
      if (!importer || !inlineFiles.has(importer) || !source.startsWith(".")) return null;
      return this.resolve(path.resolve(input.repoRoot, source), importer, { skipSelf: true });
    }
  };
  const lock = lockOutput(ownBuildOptions, usesRolldown);
  const { plugins: _plugins, build: _build, server: _server, preview: _preview, test: _test, ...rest } = user;
  const finalConfig = {
    ...rest,
    configFile: false,
    envFile: user.envFile,
    root,
    mode: "production",
    base: "./",
    // `publicDir` stays on so a stylesheet can import a public file, such as
    // `@import url('/fonts/fonts.css')`. `copyPublicDir: false` in the build
    // options keeps the folder out of the bundle.
    clearScreen: false,
    logLevel: "info",
    plugins: [
      nodeImportsPlugin(input.scratch, input.repoRoot),
      packageExportsPlugin(input.scratch, input.repoRoot, written.entryFile),
      ...excludedSettingsPlugin(keptSettings),
      preludeSideEffectsPlugin(written.preludeFile),
      inlineResolver,
      ...peers ? [peerFacadePlugin(peers, input.configRoot)] : [],
      ...userPlugins2,
      lock
    ],
    define: { ...user.define ?? {}, "process.env.NODE_ENV": '"production"', ...defines },
    resolve: {
      ...user.resolve ?? {},
      alias: viteAliases(resolveAliases(input), user.resolve?.alias),
      dedupe: [.../* @__PURE__ */ new Set([...user.resolve?.dedupe ?? [], ...ownPeers ? input.framework === "vue" ? ["vue"] : ["react", "react-dom"] : []])]
    },
    worker: {
      ...user.worker ?? {},
      format: "es",
      [bundlerOptionsKey]: {
        output: {
          entryFileNames: "assets/[name]-[hash].js",
          chunkFileNames: "assets/[name]-[hash].js"
        }
      }
    },
    build: { ...userBuild, ...ownBuildOptions() }
  };
  try {
    await vite.build(finalConfig);
  } catch (err) {
    const external2 = externalsError(String(err?.message ?? err), userRollup?.external ?? userRolldown?.external, true);
    if (external2) throw external2;
    throw err;
  }
  normaliseCssName(outDir);
  if (!existsSync(path.join(outDir, "bundle.js"))) {
    throw missingBundle(outDir);
  }
  const notes = [...preloaded?.notes ?? [], ...leftOut];
  const kept = userPlugins2.map((p) => String(p?.name ?? "unnamed"));
  notes.push(`Used ${kept.length} plugin${kept.length === 1 ? "" : "s"} from your ${preloaded?.label ?? "Vite"} config: ${kept.join(", ") || "none"}.`);
  if (droppedOutput.length > 0) {
    notes.push(`Left out your config's output settings, because Statecraft decides the output files: ${droppedOutput.join(", ")}.`);
  }
  if (dropped.length > 0) {
    notes.push(`Left out ${dropped.length} plugin${dropped.length === 1 ? "" : "s"} listed in build.pluginFilter.exclude: ${dropped.join(", ")}.`);
  }
  if (!existsSync(path.join(outDir, "bundle.css"))) {
    warnings.push({
      code: "no_stylesheet",
      message: "The bundle has no CSS. If your app imports a global stylesheet in its entry file, list it in `build.styles` in statecraft.yaml."
    });
  }
  const peerFiles2 = {};
  for (const spec of peers?.facades.keys() ?? []) {
    const rel = `peers/${peerFileStem(spec)}.js`;
    if (existsSync(path.join(outDir, rel))) peerFiles2[spec] = rel;
  }
  return {
    ok: true,
    bundler: preloaded?.bundler ?? "vite",
    bundlerVersion: reportedVersion,
    configFile: preloaded ? preloaded.file : loaded?.path ?? null,
    peers: peerFiles2,
    styles: styles2.map((s) => path.isAbsolute(s) ? path.relative(input.repoRoot, s) : s),
    droppedPlugins: dropped,
    notes,
    warnings
  };
}
function normaliseCssName(outDir) {
  const target2 = path.join(outDir, "bundle.css");
  if (existsSync(target2)) return;
  const css = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(".css")) css.push(p);
    }
  };
  walk(outDir);
  if (css.length === 1) renameSync(css[0], target2);
}
function lockOutput(own, usesRolldown) {
  const key = usesRolldown ? "rolldownOptions" : "rollupOptions";
  const otherKey = usesRolldown ? "rollupOptions" : "rolldownOptions";
  const lock = (build2) => {
    const mine = own();
    const locked = { ...build2 ?? {}, ...mine, [key]: lockedBundlerOptions(build2, mine[key] ?? {}, key, otherKey) };
    delete locked[otherKey];
    return locked;
  };
  return {
    name: "statecraft:lock-output",
    enforce: "post",
    config(config) {
      config.base = "./";
      config.build = lock(config.build);
    },
    // Vite 6 and later. Frameworks such as TanStack Start give the `client`
    // environment build settings of its own, which win over `build`.
    // `vite.build()` builds only that environment.
    configEnvironment(name, config) {
      if (name !== "client") return;
      config.build = lock(config.build);
    }
  };
}
const OWN_BUNDLER_KEYS = ["input", "output", "external", "preserveEntrySignatures"];
function lockedBundlerOptions(build2, mine, key, otherKey) {
  const merged = mergePlain(build2?.[otherKey] ?? {}, build2?.[key] ?? {});
  for (const k of OWN_BUNDLER_KEYS) {
    if (k in mine) merged[k] = mine[k];
    else delete merged[k];
  }
  return merged;
}
const isPlainObject = (v) => !!v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype;
function mergePlain(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) {
    const prev = out[k];
    if (isPlainObject(prev) && isPlainObject(v)) out[k] = mergePlain(prev, v);
    else if (Array.isArray(prev) && Array.isArray(v)) out[k] = [.../* @__PURE__ */ new Set([...prev, ...v])];
    else out[k] = v;
  }
  return out;
}
const STYLESHEET = /\.(css|pcss|postcss|scss|sass|less|styl)$/;
const toPosix = (p) => p.split(path.sep).join("/");
const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
function checkClassScanner(scanner, styles2) {
  if (!scanner || scanner.tool === "none") return;
  if (scanner.tool === "unocss") return;
  if (scanner.tool === "panda") {
    if (!scanner.config) {
      throw new DriverError(
        "No Panda config given",
        "`build.classScanner` is `panda`, which needs the path to your Panda config.",
        "Set `build.classScanner.config` in statecraft.yaml, for example `{ tool: panda, config: panda.config.ts }`."
      );
    }
    return;
  }
  if (!styles2.some((s) => path.isAbsolute(s))) {
    throw new DriverError(
      "No stylesheet for the class scanner",
      `\`build.classScanner\` is \`${scanner.tool}\`, but \`build.styles\` lists no stylesheet file in the repo.`,
      "List the stylesheet that loads your CSS tool in `build.styles` in statecraft.yaml."
    );
  }
  if (scanner.tool === "tailwind3" && !scanner.config) {
    throw new DriverError(
      "No Tailwind config given",
      "`build.classScanner` is `tailwind3`, which needs the path to your Tailwind config.",
      "Set `build.classScanner.config` in statecraft.yaml, for example `tailwind.config.js`."
    );
  }
}
function classScannerNotes(scanner) {
  if (!scanner) {
    return [
      "Classes typed in frames are styled only if a build has seen them. To style new classes straight away, set `build.classScanner` in statecraft.yaml."
    ];
  }
  return [];
}
function addFrameSources(code, file, ctx) {
  const { folders, scanner } = ctx;
  if (!scanner || folders.length === 0 || !STYLESHEET.test(file)) return null;
  if (scanner.tool !== "tailwind4" && scanner.tool !== "tailwind3") return null;
  const target2 = real(file);
  if (!ctx.styles.some((s) => path.isAbsolute(s) && real(s) === target2)) return null;
  if (scanner.tool === "tailwind4") {
    const lines = folders.map((f) => `@source ${JSON.stringify(toPosix(f))};`);
    if (supportsSourceNot(path.dirname(file))) {
      lines.push(`@source not ${JSON.stringify(toPosix(path.join(real(ctx.scratch), "dist")))};`);
    }
    return `${code}
${lines.join("\n")}
`;
  }
  const wrapper = writeTailwind3Wrapper(scanner.config, folders, ctx.scratch);
  let rel = toPosix(path.relative(path.dirname(file), wrapper));
  if (!rel.startsWith(".")) rel = `./${rel}`;
  const rest = code.replace(/@config\s+["'][^"']+["']\s*;?/, "");
  return insertAfterLeadingImports(rest, `@config ${JSON.stringify(rel)};
`, /\.(?:s[ac]ss|less)(?:\?|$)/.test(file));
}
const sourceNot = /* @__PURE__ */ new Map();
function supportsSourceNot(dir) {
  const pkg = findPackageDir("tailwindcss", dir);
  if (!pkg) return false;
  let known = sourceNot.get(pkg);
  if (known === void 0) {
    const [major, minor] = String(readPackageJson(pkg).version ?? "").split(".").map(Number);
    known = major > 4 || major === 4 && minor >= 1;
    sourceNot.set(pkg, known);
  }
  return known;
}
const LEADING_AT_RULE = /^@(?:charset|import|layer|use|forward)\b/i;
function insertAfterLeadingImports(code, insert, lineComments = false) {
  const n = code.length;
  const afterString = (j) => {
    const quote = code[j];
    for (j += 1; j < n && code[j] !== quote && code[j] !== "\n"; j += 1) if (code[j] === "\\") j += 1;
    return j + 1;
  };
  const afterBlockComment = (j) => {
    const k = code.indexOf("*/", j + 2);
    return k < 0 ? n : k + 2;
  };
  const afterLine = (j) => {
    const k = code.indexOf("\n", j);
    return k < 0 ? n : k + 1;
  };
  const afterStatement = (j) => {
    let depth = 0;
    while (j < n) {
      const c = code[j];
      if (c === '"' || c === "'") j = afterString(j);
      else if (code.startsWith("/*", j)) j = afterBlockComment(j);
      else if (lineComments && depth === 0 && code.startsWith("//", j)) j = afterLine(j);
      else if (c === "{" && depth === 0) return -1;
      else if (c === ";" && depth === 0) return j + 1;
      else {
        if (c === "(") depth += 1;
        else if (c === ")") depth = Math.max(0, depth - 1);
        j += 1;
      }
    }
    return -1;
  };
  let end = 0;
  while (end < n) {
    if (/\s/.test(code[end])) end += 1;
    else if (code.startsWith("/*", end)) end = afterBlockComment(end);
    else if (lineComments && code.startsWith("//", end)) end = afterLine(end);
    else if (LEADING_AT_RULE.test(code.slice(end, end + 10))) {
      const next = afterStatement(end);
      if (next < 0) break;
      end = next;
    } else break;
  }
  const head = code.slice(0, end);
  if (head.trim() === "") return `${insert}${code}`;
  return `${head}${head.endsWith("\n") ? "" : "\n"}${insert}${code.slice(end)}`;
}
function readIfExists(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}
function prepareFrameSources(ctx) {
  if (ctx.scanner?.tool === "tailwind3" && ctx.scanner.config && ctx.folders.length > 0) {
    writeTailwind3Wrapper(ctx.scanner.config, ctx.folders, ctx.scratch);
  }
}
function writeTailwind3Wrapper(userConfig, folders, scratch) {
  const wrapper = path.join(scratch, "statecraft-tailwind.config.mjs");
  const globs = folders.map((f) => `${toPosix(f)}/**/*`);
  const source = [
    "// Generated by Statecraft: the repo's Tailwind config, plus the frame folders.",
    `import userConfig from ${JSON.stringify(userConfig)};`,
    "const base = (userConfig && userConfig.default) || userConfig;",
    `const frames = ${JSON.stringify(globs)};`,
    "const content = Array.isArray(base.content)",
    "  ? [...base.content, ...frames]",
    "  : { ...base.content, files: [...((base.content && base.content.files) || []), ...frames] };",
    "export default { ...base, content };",
    ""
  ].join("\n");
  if (readIfExists(wrapper) !== source) writeFileSync(wrapper, source);
  return wrapper;
}
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => port ? resolve(port) : reject(new Error("No free port found")));
    });
  });
}
const MAX_FRAME_FILE_BYTES = 1024 * 1024;
function unocssContext(plugins) {
  const api = plugins.find((p) => p?.name === "unocss:api")?.api;
  const ctx = typeof api?.getContext === "function" ? api.getContext() : null;
  if (!ctx || typeof ctx.extract !== "function") {
    throw new DriverError(
      "No UnoCSS plugin",
      "`build.classScanner` is `unocss`, but the bundler config loads no UnoCSS plugin.",
      "Check that `build.pluginFilter.exclude` does not name a UnoCSS plugin, or set `build.classScanner` to `none` in statecraft.yaml."
    );
  }
  return ctx;
}
function loadsUnocssStylesheet(resolvedIds) {
  return resolvedIds.some((id) => typeof id === "string" && id.includes("__uno"));
}
function noUnocssStylesheet() {
  return new DriverError(
    "No UnoCSS stylesheet",
    "No entry in `build.styles` loads the stylesheet UnoCSS writes.",
    "Add `uno.css` to `build.styles` in statecraft.yaml."
  );
}
async function unocssFrames(ctx, folders) {
  const extract = async (file, code) => {
    try {
      await ctx.extract(code, file);
    } catch (err) {
      console.error(`[statecraft] UnoCSS could not read ${file}: ${err?.message ?? err}`);
    }
  };
  for (const file of folders.flatMap(filesIn)) {
    const code = readSmall(file);
    if (code !== null) await extract(file, code);
  }
  return { extract };
}
function readSmall(file) {
  try {
    if (statSync(file).size > MAX_FRAME_FILE_BYTES) return null;
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}
function filesIn(folder) {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    const full = path.join(folder, e.name);
    if (e.isDirectory()) return filesIn(full);
    return e.isFile() ? [full] : [];
  });
}
const FRAME_SCAN_ENTRY = "statecraft-frame-scan";
function frameScanModule(scratch, folders) {
  const dir = path.join(scratch, "frame-scan");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${FRAME_SCAN_ENTRY}.jsx`);
  const write = () => {
    const codes = folders.flatMap(filesIn).sort().map(readSmall).filter((c) => c !== null);
    const next = [
      "// Generated by Statecraft. The code of each frame, so UnoCSS finds its classes.",
      "export default [",
      ...codes.map((c) => `  ${JSON.stringify(c)},`),
      "];",
      ""
    ].join("\n");
    if (existsSync(file) && readFileSync(file, "utf8") === next) return;
    writeFileSync(file, next);
  };
  write();
  let timer = null;
  const watchers = [];
  for (const folder of folders) {
    try {
      watchers.push(
        watch(folder, { recursive: true }, () => {
          if (timer) clearTimeout(timer);
          timer = setTimeout(write, 10);
        })
      );
    } catch (err) {
      console.error(`[statecraft] Cannot watch ${folder}: ${err?.message ?? err}`);
    }
  }
  return {
    file,
    close() {
      for (const w of watchers) w.close();
    }
  };
}
const FRAME_FILE = /\.(?:jsx|tsx|vue)$/;
function pandaFramesCss(scratch) {
  return path.join(scratch, "panda-out", "statecraft-panda-frames.css");
}
function pandaBin(configRoot) {
  const dir = findPackageDir("@pandacss/dev", configRoot);
  if (!dir) {
    throw new DriverError(
      "Panda is not installed",
      "`build.classScanner` is `panda`, but `@pandacss/dev` is not installed in the repo.",
      "Install `@pandacss/dev` in the repo, or set `build.classScanner` to `none` in statecraft.yaml."
    );
  }
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const version = String(pkg.version ?? "0");
  if (majorOf(version) < 2) {
    throw new DriverError(
      "Panda is too old",
      `\`@pandacss/dev\` ${version} is installed. Statecraft scans frames with Panda 2 or later.`,
      "Upgrade Panda in the repo, or set `build.classScanner` to `none` in statecraft.yaml."
    );
  }
  const binField = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.panda ?? "bin.js";
  return { bin: path.join(dir, binField), version };
}
function cssImportSpecifier(config, configRoot) {
  const map = config.importMap;
  if (typeof map === "string") return `${map}/css`;
  if (map && typeof map === "object" && typeof map.css === "string") return map.css;
  return path.join(configRoot, config.outdir ?? "styled-system", "css");
}
function resolvedConfigFrom(debugOutput) {
  const start = debugOutput.indexOf("--- config.json ---");
  if (start < 0) return null;
  const body = debugOutput.slice(start + "--- config.json ---".length);
  const end = body.search(/\n--- [^\n]+ ---/);
  try {
    return JSON.parse(end < 0 ? body : body.slice(0, end));
  } catch {
    return null;
  }
}
async function startPandaFrames(scanner, configRoot, scratch, folders) {
  if (!scanner.config) {
    throw new DriverError(
      "No Panda config given",
      "`build.classScanner` is `panda`, which needs the path to your Panda config.",
      "Set `build.classScanner.config` in statecraft.yaml, for example `{ tool: panda, config: panda.config.ts }`."
    );
  }
  const { bin } = pandaBin(configRoot);
  const debug = spawnSync(process.execPath, [bin, "debug", "--dry", "--config", scanner.config, "--no-color"], {
    cwd: configRoot,
    encoding: "utf8",
    maxBuffer: 1 << 26
  });
  const config = resolvedConfigFrom(debug.stdout ?? "");
  if (!config) {
    throw new DriverError(
      "Panda config did not load",
      `\`panda debug\` could not read \`${scanner.config}\`.
${(debug.stderr ?? "").trim().slice(-1500)}`,
      "Check `build.classScanner.config` in statecraft.yaml."
    );
  }
  const importLine = `import { css } from ${JSON.stringify(cssImportSpecifier(config, configRoot))};
`;
  const scanDir = path.join(scratch, "panda-scan");
  rmSync(scanDir, { recursive: true, force: true });
  mkdirSync(scanDir, { recursive: true });
  const cssFile = pandaFramesCss(scratch);
  mkdirSync(path.dirname(cssFile), { recursive: true });
  if (!existsSync(cssFile)) writeFileSync(cssFile, "");
  const copyAll = () => {
    const wanted = /* @__PURE__ */ new Map();
    for (const file of folders.flatMap(filesIn)) {
      if (!FRAME_FILE.test(file)) continue;
      const code = readSmall(file);
      if (code === null) continue;
      const name = `${createHash("sha1").update(file).digest("hex").slice(0, 16)}${path.extname(file)}`;
      wanted.set(name, importLine + code);
    }
    for (const name of readdirSync(scanDir)) {
      if (!wanted.has(name)) rmSync(path.join(scanDir, name), { force: true });
    }
    for (const [name, text] of wanted) {
      const target2 = path.join(scanDir, name);
      if (existsSync(target2) && readFileSync(target2, "utf8") === text) continue;
      writeFileSync(target2, text);
    }
  };
  copyAll();
  let timer = null;
  const watchers = [];
  for (const folder of folders) {
    try {
      watchers.push(
        watch(folder, { recursive: true }, () => {
          if (timer) clearTimeout(timer);
          timer = setTimeout(copyAll, 10);
        })
      );
    } catch (err) {
      console.error(`[statecraft] Cannot watch ${folder}: ${err?.message ?? err}`);
    }
  }
  const before = statSync(cssFile).mtimeMs;
  const child = spawn(
    process.execPath,
    [bin, "cssgen", "--config", scanner.config, "--include", `${scanDir}/**/*`, "--minimal", "--watch", "--watch-debounce", "5", "--outfile", cssFile, "--no-color"],
    { cwd: configRoot, stdio: ["ignore", "pipe", "pipe"] }
  );
  const relay = (d) => process.stderr.write(`[panda] ${d}`);
  child.stdout?.on("data", relay);
  child.stderr?.on("data", relay);
  const stop = () => child.kill();
  process.on("exit", stop);
  const deadline = Date.now() + 2e4;
  while (Date.now() < deadline && child.exitCode === null && statSync(cssFile).mtimeMs === before) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (child.exitCode !== null) {
    throw new DriverError(
      "Panda could not scan frames",
      `\`panda cssgen\` stopped with exit code ${child.exitCode}.`,
      "Check `build.classScanner.config` in statecraft.yaml. The log above has Panda's own message."
    );
  }
  return {
    cssFile,
    close() {
      for (const w of watchers) w.close();
      stop();
    }
  };
}
const SERVE_READY_PREFIX = "STATECRAFT_SERVE_READY ";
const SERVE_WARNING_PREFIX = "STATECRAFT_SERVE_WARNING ";
let onServeReadyWarnings = null;
function registerServeReadyHook(hook) {
  onServeReadyWarnings = hook;
}
function emitServeReady(ready) {
  const plugins = ready.plugins ?? userPluginNames();
  const warnings = [...takeWarnings(), ...onServeReadyWarnings ? onServeReadyWarnings() : [], ...ready.warnings ?? []];
  const payload = {
    ...ready,
    ...warnings.length > 0 ? { warnings } : {},
    ...plugins ? { plugins } : {}
  };
  process.stdout.write(`
${SERVE_READY_PREFIX}${JSON.stringify(payload)}
`);
}
const MAX_FRAME_BYTES$1 = 1e6;
const MAX_LIVE_FRAMES = 300;
function ownScratchUrl(root, scratch, base) {
  const dir = realPath$1(scratch);
  const rel = path.relative(root, dir);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return { plain: `${base}${toPosix(rel)}/`, fs: `${base}@fs${toPosix(dir).replace(/^\/?/, "/")}/` };
}
function ownServerOptions(port, base = "/") {
  const origin = base === "/" ? `http://127.0.0.1:${port}` : void 0;
  return { host: "127.0.0.1", port, strictPort: true, hmr: {}, ws: {}, origin };
}
function withIgnored(user, test) {
  const list = user === void 0 || user === null ? [] : Array.isArray(user) ? user : [user];
  return [...list, test];
}
function frameSourcesPlugin(ctx) {
  const patched = /* @__PURE__ */ new Set();
  return {
    name: "statecraft:frame-sources",
    enforce: "pre",
    patched,
    transform(code, id) {
      const file = id.split("?")[0];
      const out = addFrameSources(code, file, ctx);
      if (out === null) return null;
      patched.add(file);
      return { code: out, map: null };
    }
  };
}
function realPath$1(p) {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}
async function serveWithVite(input, preloaded) {
  const loadedVite = preloaded ? { mod: preloaded.vite, version: preloaded.vite.version } : await importFromRepo("vite", input.configRoot);
  if (!loadedVite) {
    throw new DriverError("Vite is not installed", `Could not find the \`vite\` package from \`${input.configRoot}\`.`);
  }
  const vite = loadedVite.mod;
  const version = vite.version ?? loadedVite.version;
  if (majorOf(version) < 4) {
    throw new DriverError("Vite is too old", `Vite ${version} is installed. Statecraft needs Vite 4 or later.`, TOO_OLD_SUGGESTION);
  }
  process.env.NODE_ENV = "development";
  const loaded = preloaded ? { path: preloaded.file ?? path.join(input.configRoot, "vite.config"), config: preloaded.config } : await vite.loadConfigFromFile(
    { command: "serve", mode: "development", isSsrBuild: false, isPreview: false },
    input.configFile ?? void 0,
    input.configRoot
  );
  const user = typeof input.configIndex === "string" ? pickConfigKey(loaded?.config, input.configIndex) : loaded?.config ?? {};
  const configDir = preloaded ? input.configRoot : loaded ? path.dirname(loaded.path) : input.configRoot;
  const root = user.root ? path.resolve(configDir, user.root) : configDir;
  const excluded = (name) => isExcluded(input.pluginExclude, name);
  const allPlugins = await flattenPlugins$1(user.plugins);
  const userPlugins2 = allPlugins.filter((p) => !excluded(p?.name) && !preloaded?.leaveOut?.some((l) => l.name === p?.name));
  setUserPlugins(userPlugins2.map((p) => String(p?.name ?? "unnamed")));
  const keptSettings = excludedPluginSettings(input, allPlugins.some((p) => excluded(p?.name)), !!preloaded, "dev server");
  if (keptSettings) {
    process.stderr.write(`[statecraft] ${keptSettings.note}
`);
    if (keptSettings.settings === null) {
      warn({ code: "excluded_plugin_settings_unreadable", message: keptSettings.note });
    }
  }
  const pandaCss = input.classScanner?.tool === "panda" ? pandaFramesCss(input.scratch) : null;
  const written = writeEntry(input, pandaCss ? [...input.styles, pandaCss] : input.styles, { hot: true });
  const peers = planPeers(input.configRoot, input.scratch, { live: true, framework: input.framework });
  const base = normaliseBase(input.base);
  const liveFolder = path.join(input.scratch, "live-frames");
  rmSync(liveFolder, { recursive: true, force: true });
  mkdirSync(liveFolder, { recursive: true });
  const frameFolders = [...input.frameFolders, liveFolder].map(realPath$1);
  checkClassScanner(input.classScanner, input.styles);
  const panda = input.classScanner?.tool === "panda" ? await startPandaFrames(input.classScanner, input.configRoot, input.scratch, frameFolders) : null;
  const frameSourcesContext = {
    folders: frameFolders,
    scratch: input.scratch,
    scanner: input.classScanner,
    styles: input.styles
  };
  prepareFrameSources(frameSourcesContext);
  const frameFolderPaths = [.../* @__PURE__ */ new Set([...frameFolders, ...input.frameFolders.map((f) => path.resolve(f)), path.resolve(liveFolder)])];
  const isFrameFile = (file) => frameFolderPaths.some((f) => file === f || file.startsWith(`${f}${path.sep}`) || file.startsWith(`${f}/`));
  const frameSources = frameSourcesPlugin(frameSourcesContext);
  let unocss = null;
  const reloadStylesheets = async () => {
    for (const css of frameSources.patched) {
      for (const mod of server.moduleGraph.getModulesByFile(css) ?? []) {
        await server.reloadModule(mod);
      }
    }
  };
  const inlineFiles = written.inlineFiles;
  const inlineResolver = {
    name: "statecraft:inline-sources",
    enforce: "pre",
    async resolveId(source, importer) {
      if (!importer || !inlineFiles.has(importer) || !source.startsWith(".")) return null;
      return this.resolve(path.resolve(input.repoRoot, source), importer, { skipSelf: true });
    }
  };
  const defines = {};
  for (const [k, v] of input.defines) defines[k] = v;
  const { plugins: _p, build: userBuild, server: userServer, preview: _pv, test: _t, ...rest } = user;
  const identify = {
    name: "statecraft:identify",
    configureServer(server2) {
      const scratchUrl = ownScratchUrl(server2.config.root, input.scratch, base);
      if (scratchUrl) {
        server2.middlewares.use((req, _res, next) => {
          if (typeof req.url === "string" && req.url.startsWith(scratchUrl.plain)) {
            req.url = scratchUrl.fs + req.url.slice(scratchUrl.plain.length);
          }
          next();
        });
      }
      server2.middlewares.use(`${base}__statecraft/design-system`, (_req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.end(JSON.stringify({ designSystemId: input.designSystemId }));
      });
      server2.middlewares.use(`${base}__statecraft/frame`, (req, res) => {
        res.setHeader("Access-Control-Allow-Origin", "*");
        if (req.method === "OPTIONS") {
          res.setHeader("Access-Control-Allow-Methods", "POST");
          res.end();
          return;
        }
        const url = new URL(req.url ?? "", "http://x");
        const id = url.searchParams.get("id") ?? "";
        if (req.method !== "POST" || !/^[\w-]{1,64}$/.test(id)) {
          res.statusCode = 400;
          res.end();
          return;
        }
        const chunks = [];
        let size = 0;
        req.on("data", (c) => {
          size += c.length;
          if (size <= MAX_FRAME_BYTES$1) chunks.push(c);
        });
        req.on("end", async () => {
          if (size > MAX_FRAME_BYTES$1) {
            res.statusCode = 413;
            res.end();
            return;
          }
          const file = path.join(liveFolder, `${id}.jsx`);
          const code = Buffer.concat(chunks).toString("utf8");
          const previous = existsSync(file) ? readFileSync(file, "utf8") : null;
          if (previous !== code) {
            writeFileSync(file, code);
            if (previous === null) pruneLiveFrames(liveFolder);
            await unocss?.extract(file, code);
            await reloadStylesheets();
          } else if (url.searchParams.has("force")) {
            await reloadStylesheets();
          }
          res.statusCode = 204;
          res.end();
        });
      });
    }
  };
  const allow = [
    root,
    input.repoRoot,
    input.configRoot,
    ...input.installRoot ? [input.installRoot] : [],
    input.scratch,
    ...frameFolders
  ].map(realPath$1);
  const listenPort = input.port || await freePort();
  const ownServer = ownServerOptions(listenPort, base);
  const lockServer = {
    name: "statecraft:lock-server",
    enforce: "post",
    config(config) {
      config.server = { ...config.server ?? {}, ...ownServer };
    }
  };
  const server = await vite.createServer({
    ...rest,
    configFile: false,
    envFile: user.envFile,
    root,
    base,
    mode: "development",
    clearScreen: false,
    logLevel: "info",
    appType: "custom",
    // A tool such as Nuxt makes the whole config, and its plugins read the
    // app's entry from `build`. A plain Vite config's build settings do not
    // apply to a dev server.
    ...preloaded ? { build: userBuild } : {},
    plugins: [
      ...excludedSettingsPlugin(keptSettings),
      frameSources,
      identify,
      inlineResolver,
      ...peers ? [devPeerFacadePlugin(peers, input.configRoot)] : [],
      ...userPlugins2,
      lockServer
    ],
    define: { ...user.define ?? {}, ...defines },
    resolve: {
      ...user.resolve ?? {},
      alias: viteAliases(resolveAliases(input), user.resolve?.alias),
      dedupe: [
        .../* @__PURE__ */ new Set([...user.resolve?.dedupe ?? [], ...input.framework === "vue" ? ["vue"] : ["react", "react-dom"]])
      ]
    },
    optimizeDeps: {
      ...user.optimizeDeps ?? {},
      entries: [written.entryFile, ...peers ? [...peers.facades.values()] : []]
    },
    server: {
      ...userServer ?? {},
      // Nuxt and some app setups run Vite inside their own server. This server
      // listens itself, and sends hot updates on its own port.
      middlewareMode: false,
      ...ownServer,
      // Frames run on the canvas origin, so they load these modules cross-origin.
      cors: true,
      open: false,
      proxy: void 0,
      fs: { ...userServer?.fs ?? {}, allow: [.../* @__PURE__ */ new Set([...userServer?.fs?.allow ?? [], ...allow])] },
      watch: { ...userServer?.watch ?? {}, ignored: withIgnored(userServer?.watch?.ignored, isFrameFile) }
    }
  });
  await server.listen();
  if (input.classScanner?.tool === "unocss") {
    const container = server.environments?.client?.pluginContainer ?? server.pluginContainer;
    const ctx = unocssContext(server.config.plugins);
    const ids = await Promise.all(
      input.styles.map(async (s) => (await container.resolveId(s, written.entryFile).catch(() => null))?.id)
    );
    if (!loadsUnocssStylesheet(ids)) throw noUnocssStylesheet();
    unocss = await unocssFrames(ctx, frameFolders);
  }
  const synced = frameFolders.slice(0, -1);
  const changed = /* @__PURE__ */ new Set();
  let timer = null;
  const flush = async () => {
    timer = null;
    const files = [...changed];
    changed.clear();
    if (unocss) {
      for (const file of files) {
        const code = readSmall(file);
        if (code !== null) await unocss.extract(file, code);
      }
    }
    await reloadStylesheets();
  };
  const folderWatchers = [];
  for (const folder of synced) {
    try {
      folderWatchers.push(
        watch(folder, { recursive: true }, (_event, name) => {
          if (name) changed.add(path.join(folder, String(name)));
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => void flush(), 10);
        })
      );
    } catch (err) {
      console.error(`[statecraft] Cannot watch ${folder}: ${err?.message ?? err}`);
    }
  }
  const address = server.httpServer?.address();
  const port = typeof address === "object" && address ? address.port : input.port;
  const origin = `http://127.0.0.1:${port}`;
  const fsPath = (file) => `${base}@fs${toPosix(realPath$1(file)).replace(/^\/?/, "/")}`;
  const peerPaths = {};
  for (const [spec, file] of peers?.facades ?? []) peerPaths[spec] = fsPath(file);
  const ready = {
    origin,
    bundlerVersion: version,
    entry: fsPath(written.entryFile),
    peers: peerPaths,
    preambles: [`${base}@vite/client`, ...await reactRefreshPreamble(server, input.scratch, base)]
  };
  emitServeReady(ready);
  const stop = async () => {
    panda?.close();
    for (const w of folderWatchers) w.close();
    await server.close();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.stdin.on("end", stop);
  process.stdin.resume();
}
async function reactRefreshPreamble(server, scratch, base) {
  const container = server.environments?.client?.pluginContainer ?? server.pluginContainer;
  const resolved = await container?.resolveId("/@react-refresh").catch(() => null);
  if (!resolved) return [];
  const file = path.join(scratch, "statecraft-react-refresh.js");
  writeFileSync(
    file,
    [
      // Vite adds `base` to imports itself.
      "import RefreshRuntime from '/@react-refresh';",
      "RefreshRuntime.injectIntoGlobalHook(window);",
      "window.$RefreshReg$ = () => {};",
      "window.$RefreshSig$ = () => (type) => type;",
      "window.__vite_plugin_react_preamble_installed__ = true;",
      ""
    ].join("\n")
  );
  return [`${base}@fs${toPosix(realPath$1(file)).replace(/^\/?/, "/")}`];
}
function pruneLiveFrames(folder) {
  const files = readdirSync(folder).map((name) => ({ file: path.join(folder, name), at: statSync(path.join(folder, name)).mtimeMs })).sort((a, b) => b.at - a.at);
  for (const { file } of files.slice(MAX_LIVE_FRAMES)) rmSync(file, { force: true });
}
function normaliseBase(base) {
  const trimmed = (base ?? "/").replace(/^\/+|\/+$/g, "");
  return trimmed ? `/${trimmed}/` : "/";
}
const RELATIVE_IMPORT = /(\bfrom\s*|\bimport\s*\(?\s*)(['"])(\.\.?\/[^'"\s]+)\2/g;
const isJs = (name) => name.endsWith(".js") || name.endsWith(".mjs");
function jsFiles(dir, ignored) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = path.join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (isJs(name)) {
        const rel = path.relative(dir, p).split(path.sep).join("/");
        if (!ignored(rel)) out.push(rel);
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return out.sort();
}
function target(fromRel, spec, known) {
  const rel = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  return known.has(rel) ? rel : null;
}
function moduleHashes(outDir, plain, ignored = () => false) {
  const files = jsFiles(outDir, ignored);
  const known = new Set(files);
  const own = /* @__PURE__ */ new Map();
  const deps = /* @__PURE__ */ new Map();
  for (const rel of files) {
    const code = readFileSync(path.join(outDir, rel), "utf8");
    own.set(rel, createHash("sha256").update(code).digest("hex"));
    const found = /* @__PURE__ */ new Set();
    for (const m of code.matchAll(RELATIVE_IMPORT)) {
      const t = target(rel, m[3], known);
      if (t) found.add(t);
    }
    deps.set(rel, [...found]);
  }
  const hashes = /* @__PURE__ */ new Map();
  for (const rel of files) {
    const seen = /* @__PURE__ */ new Set([rel]);
    const stack = [rel];
    while (stack.length) {
      for (const d of deps.get(stack.pop()) ?? []) {
        if (!seen.has(d)) {
          seen.add(d);
          stack.push(d);
        }
      }
    }
    const h = createHash("sha256");
    for (const f of [...seen].sort()) h.update(f).update(own.get(f));
    hashes.set(rel, h.digest("hex").slice(0, 16));
  }
  return { hashes, plain };
}
function addImportHashes(code, fromRel, mods) {
  const known = new Set(mods.hashes.keys());
  return code.replace(RELATIVE_IMPORT, (whole, lead, quote, spec) => {
    const t = target(fromRel, spec, known);
    if (!t || mods.plain.has(t)) return whole;
    return `${lead}${quote}${spec}?h=${mods.hashes.get(t)}${quote}`;
  });
}
function peersHash(mods) {
  const h = createHash("sha256");
  for (const rel of [...mods.plain].sort()) h.update(rel).update(mods.hashes.get(rel) ?? "");
  return h.digest("hex");
}
const MAX_FRAME_BYTES = 1e6;
const TYPES = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf"
};
function realPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}
function prepareLiveFolder(input) {
  checkClassScanner(input.classScanner, input.styles);
  const liveFolder = path.join(input.scratch, "live-frames");
  rmSync(liveFolder, { recursive: true, force: true });
  mkdirSync(liveFolder, { recursive: true });
  const frameFolders = [...input.frameFolders, liveFolder].map(realPath);
  prepareFrameSources({ folders: frameFolders, scratch: input.scratch, scanner: input.classScanner, styles: input.styles });
  return { liveFolder, frameFolders };
}
function clientSource(v, hasCss, reimport) {
  return `// Generated by Statecraft.
const root = new URL('../', import.meta.url);
let link = null;
function addStylesheet(v) {
  const next = document.createElement('link');
  next.rel = 'stylesheet';
  next.href = new URL('bundle.css?v=' + v, root).href;
  const previous = link;
  next.onload = () => { if (previous) previous.remove(); };
  next.onerror = next.onload;
  document.head.appendChild(next);
  link = next;
}
const seen = { js: ${v.js}, css: ${v.css}, peers: ${v.peers} };
if (${hasCss}) addStylesheet(seen.css);
const events = new EventSource(new URL('__statecraft/events', root).href);
// Import the new build and pass its exports to the frame. Changed files have
// new addresses, so they run again; unchanged ones keep their running copy.
function importBuild() {
  return import(new URL('bundle.js?v=' + seen.js, root).href).then((mod) => {
    globalThis.dispatchEvent(new CustomEvent('statecraft:entry-update', { detail: mod }));
    return true;
  });
}
// Ask the canvas for a new copy of this frame. The canvas answers straight
// away, then swaps the copy in once it has rendered. A page with no canvas,
// or a canvas that does not answer, reloads here.
let reloading = false;
function reload() {
  if (reloading) return;
  reloading = true;
  if (window.parent === window) { location.reload(); return; }
  const fallback = setTimeout(() => location.reload(), 500);
  window.addEventListener('message', (e) => {
    if (e.source === window.parent && e.data && e.data.type === 'sc:frame-reload-ack') clearTimeout(fallback);
  });
  window.parent.postMessage({ type: 'sc:frame-reload' }, '*');
}
// Updates run one at a time. A change seen during one runs after it.
let updating = null;
let again = false;
function update() {
  if (updating) { again = true; return; }
  updating = Promise.resolve()
    .then(() => {
      if (typeof globalThis.__statecraftHotUpdate === 'function') return globalThis.__statecraftHotUpdate();
      if (${reimport}) return importBuild();
      return null;
    })
    .then(
      (applied) => {
        // No update for this frame's build, such as after the server stopped
        // sending hot updates: reload to get the new code.
        if (applied === null) { reload(); return; }
        updating = null;
        if (again) { again = false; update(); }
      },
      (err) => {
        console.warn('[statecraft] Update failed, reloading the frame.', err);
        reload();
      },
    );
}
events.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.css > seen.css) {
    seen.css = m.css;
    addStylesheet(m.css);
  }
  if (m.peers > seen.peers) {
    reload();
  } else if (m.js > seen.js) {
    seen.js = m.js;
    update();
  }
};
`;
}
function hashJs(dir, ignored = () => false) {
  const hash = createHash("sha256");
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = path.join(d, name);
      const rel = path.relative(dir, p);
      if (statSync(p).isDirectory()) walk(p);
      else if ((name.endsWith(".js") || name.endsWith(".mjs")) && !ignored(rel)) hash.update(rel).update(readFileSync(p));
    }
  };
  if (existsSync(dir)) walk(dir);
  return hash.digest("hex");
}
function createLiveServer(opts) {
  const { input, outDir, liveFolder } = opts;
  const base = normaliseBase(input.base);
  const cssFile = path.join(outDir, "bundle.css");
  const versions = { js: 0, css: 0, peers: 0 };
  let modules = null;
  let lastPeers = "";
  let started = false;
  let lastJs = "";
  let lastCss = "";
  const clients = /* @__PURE__ */ new Set();
  const message = () => `data: ${JSON.stringify(versions)}

`;
  const hasCss = () => existsSync(cssFile);
  const built = () => {
    const js = hashJs(outDir, opts.ignoredJs);
    const css = hasCss() ? createHash("sha256").update(readFileSync(cssFile)).digest("hex") : "";
    const changedJs = js !== lastJs;
    const changedCss = css !== lastCss;
    lastJs = js;
    lastCss = css;
    let changedPeers = false;
    if (opts.reimport) {
      modules = moduleHashes(outDir, new Set(Object.values(opts.peers())), opts.ignoredJs);
      const peers = peersHash(modules);
      changedPeers = peers !== lastPeers;
      lastPeers = peers;
    }
    if (!started) return;
    if (!changedJs && !changedCss) return;
    if (changedPeers) versions.peers += 1;
    if (changedJs) versions.js += 1;
    if (changedCss) versions.css += 1;
    const line = message();
    for (const res of clients) res.write(line);
  };
  const listen = async () => {
    started = true;
    const keepAlive = setInterval(() => {
      for (const res of clients) res.write(": ping\n\n");
    }, 2e4);
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      res.setHeader("Access-Control-Allow-Origin", "*");
      if (!url.pathname.startsWith(base)) {
        res.statusCode = 404;
        res.end();
        return;
      }
      const rel = url.pathname.slice(base.length);
      if (rel === "__statecraft/design-system") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ designSystemId: input.designSystemId }));
        return;
      }
      if (rel === "__statecraft/client.js") {
        res.setHeader("Content-Type", TYPES[".js"]);
        res.setHeader("Cache-Control", "no-store");
        res.end(clientSource(versions, hasCss(), opts.reimport === true));
        return;
      }
      if (rel === "__statecraft/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
          "Access-Control-Allow-Origin": "*"
        });
        res.write(message());
        clients.add(res);
        req.on("close", () => clients.delete(res));
        return;
      }
      if (rel === "__statecraft/frame") {
        receiveFrame(req, res, url, liveFolder, opts.onFrame);
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.statusCode = 405;
        res.end();
        return;
      }
      const file = path.resolve(outDir, decodeURIComponent(rel));
      if (!file.startsWith(`${outDir}${path.sep}`) || !existsSync(file) || !statSync(file).isFile()) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.setHeader("Content-Type", TYPES[path.extname(file)] ?? "application/octet-stream");
      res.setHeader("Cache-Control", "no-store");
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      const ext = path.extname(file);
      if (modules && (ext === ".js" || ext === ".mjs")) {
        const fromRel = path.relative(outDir, file).split(path.sep).join("/");
        res.end(addImportHashes(readFileSync(file, "utf8"), fromRel, modules));
        return;
      }
      res.end(readFileSync(file));
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(input.port ?? 0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : input.port;
    const peers = {};
    for (const [spec, rel] of Object.entries(opts.peers())) peers[spec] = `${base}${rel}`;
    const ready = {
      origin: `http://127.0.0.1:${port}`,
      bundlerVersion: opts.bundlerVersion,
      entry: `${base}bundle.js`,
      peers,
      preambles: [`${base}__statecraft/client.js`]
    };
    emitServeReady(ready);
    const stop = () => {
      clearInterval(keepAlive);
      for (const res of clients) res.end();
      opts.close(() => {
        server.close();
        process.exit(0);
      });
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    process.stdin.on("end", stop);
    process.stdin.resume();
  };
  return { built, listen };
}
function receiveFrame(req, res, url, liveFolder, onFrame) {
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Methods", "POST");
    res.end();
    return;
  }
  const id = url.searchParams.get("id") ?? "";
  if (req.method !== "POST" || !/^[\w-]{1,64}$/.test(id)) {
    res.statusCode = 400;
    res.end();
    return;
  }
  const chunks = [];
  let size = 0;
  req.on("data", (c) => {
    size += c.length;
    if (size <= MAX_FRAME_BYTES) chunks.push(c);
  });
  req.on("end", () => {
    if (size > MAX_FRAME_BYTES) {
      res.statusCode = 413;
      res.end();
      return;
    }
    const file = path.join(liveFolder, `${id}.jsx`);
    const code = Buffer.concat(chunks).toString("utf8");
    const previous = existsSync(file) ? readFileSync(file, "utf8") : null;
    if (previous !== code) {
      writeFileSync(file, code);
      if (previous === null) pruneLiveFrames(liveFolder);
      onFrame?.();
    }
    res.statusCode = 204;
    res.end();
  });
}
function nextRequire(dir) {
  return createRequire(path.join(dir, "package.json"));
}
function load(require2, id) {
  try {
    return require2(id);
  } catch (err) {
    throw new DriverError(
      "Could not load part of Next.js",
      `Statecraft uses \`${id}\` from your installed Next.js, and it did not load: ${err.message}`,
      "Check that dependencies are installed. If you upgraded Next.js, this version may not be supported yet."
    );
  }
}
function loadNextBundler(configRoot) {
  const dir = realpathSync(configRoot);
  const require2 = nextRequire(dir);
  let pkg;
  try {
    pkg = require2("next/package.json");
  } catch {
    throw new DriverError(
      "Next.js is not installed",
      `Could not find the \`next\` package from \`${configRoot}\`.`,
      "Install your dependencies, or check `build.bundlerRoot` in statecraft.yaml."
    );
  }
  const version = String(pkg.version ?? "0.0.0");
  if (majorOf(version) < 15) {
    throw new DriverError("Next.js is too old", `Next.js ${version} is installed. Statecraft needs Next.js 15 or later.`, TOO_OLD_SUGGESTION);
  }
  const compiled = load(require2, "next/dist/compiled/webpack/webpack");
  if (typeof compiled.init === "function") compiled.init();
  const webpack = compiled.webpack;
  return {
    version: `${version} (webpack ${webpack.version})`,
    create: webpack,
    DefinePlugin: webpack.DefinePlugin,
    require: require2,
    nextOwnRequire: createRequire(require2.resolve("next/package.json")),
    dir
  };
}
async function loadNextConfig(input, bundler) {
  const { require: require2, nextOwnRequire, dir } = bundler;
  process.env.NEXT_TELEMETRY_DISABLED = "1";
  load(nextOwnRequire, "@next/env").loadEnvConfig(dir, false);
  const { PHASE_PRODUCTION_BUILD } = load(require2, "next/constants");
  const nextConfig = await load(require2, "next/dist/server/config").default(PHASE_PRODUCTION_BUILD, dir);
  nextConfig.images = { ...nextConfig.images ?? {}, unoptimized: true };
  const swc = load(require2, "next/dist/build/swc");
  if (typeof swc.loadBindings === "function") await swc.loadBindings(nextConfig.experimental?.useWasmBinary);
  const { findPagesDir } = load(require2, "next/dist/lib/find-pages-dir");
  const { pagesDir, appDir } = findPagesDir(dir);
  const webpackConfig = load(require2, "next/dist/build/webpack-config");
  const { trace } = load(require2, "next/dist/trace");
  const info = await webpackConfig.loadProjectInfo({ dir, config: nextConfig, dev: false });
  const config = await webpackConfig.default(dir, {
    buildId: "statecraft",
    encryptionKey: Buffer.alloc(32).toString("base64"),
    config: nextConfig,
    compilerType: "client",
    dev: false,
    entrypoints: {},
    pagesDir,
    appDir,
    rewrites: { beforeFiles: [], afterFiles: [], fallback: [] },
    runWebpackSpan: trace("statecraft-build"),
    isCompileMode: false,
    previewProps: { previewModeId: "", previewModeSigningKey: "", previewModeEncryptionKey: "" },
    ...info
  });
  const { rules, notes } = turbopackRules(nextConfig.turbopack?.rules, require2);
  const resolved = turbopackResolve(nextConfig.turbopack, dir);
  notes.push(...resolved.notes);
  if (Object.keys(resolved.alias).length > 0 || resolved.extensions) {
    config.resolve ??= {};
    config.resolve.alias = { ...config.resolve.alias ?? {}, ...resolved.alias };
    if (resolved.extensions) config.resolve.extensions = resolved.extensions;
  }
  if (appDir) {
    const constants = load(require2, "next/dist/lib/constants");
    const alias = constants.RSC_ACTION_CLIENT_WRAPPER_ALIAS ?? "private-next-rsc-action-client-wrapper";
    const standIn = writeServerActionStandIn(input.scratch);
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    config.plugins = [
      ...config.plugins ?? [],
      new bundler.create.NormalModuleReplacementPlugin(new RegExp(`^${escaped}$`), standIn)
    ];
    notes.push("Server actions do not run in frames. Calling one does nothing and returns nothing.");
  }
  const prefix = `${String(nextConfig.assetPrefix || nextConfig.basePath || "").replace(/\/$/, "")}/_next/`;
  return {
    config,
    file: nextConfig.configFile ?? null,
    extraRules: rules,
    notes,
    cssUrlPrefixes: [prefix],
    // In an App Router app, components compile in Next's App Router browser
    // layer, as in the app's own build: React is Next's own copy, and a
    // `"use server"` file becomes a stub that calls the server.
    entryLayer: appDir ? "app-pages-browser" : void 0
  };
}
const SERVER_ACTION_STAND_IN = [
  "// Generated by Statecraft: server actions do not run in frames.",
  "function warn(name) {",
  "  console.warn('Statecraft: the server action ' + name + ' does not run in frames. It returned nothing.');",
  "}",
  "export function createServerReference(id, _callServer, _encode, _findSourceMapURL, name) {",
  "  return async function serverAction() {",
  "    warn(name || id);",
  "    return undefined;",
  "  };",
  "}",
  "export async function callServer(id) {",
  "  warn(id);",
  "  return undefined;",
  "}",
  "export function findSourceMapURL() {",
  "  return null;",
  "}",
  ""
].join("\n");
function writeServerActionStandIn(scratch) {
  mkdirSync(scratch, { recursive: true });
  const file = path.join(scratch, "statecraft-server-actions.js");
  writeFileSync(file, SERVER_ACTION_STAND_IN);
  return file;
}
function turbopackResolve(raw, dir) {
  const alias = {};
  const notes = [];
  const target2 = (v) => v.startsWith("./") || v.startsWith("../") ? path.resolve(dir, v) : v;
  for (const [key, value] of Object.entries(raw?.resolveAlias ?? {})) {
    if (key.includes("*")) {
      notes.push(`Left out the \`turbopack.resolveAlias\` entry for \`${key}\`: aliases with \`*\` are not supported yet.`);
      continue;
    }
    let chosen = value;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const conditions = value;
      chosen = "browser" in conditions ? conditions.browser : conditions.default;
      if (chosen === void 0) {
        notes.push(`Left out the \`turbopack.resolveAlias\` entry for \`${key}\`: it has no \`browser\` or \`default\` entry.`);
        continue;
      }
    }
    if (chosen === false) alias[key] = false;
    else if (typeof chosen === "string") alias[key] = target2(chosen);
    else if (Array.isArray(chosen)) alias[key] = chosen.filter((x) => typeof x === "string").map(target2);
  }
  const extensions = Array.isArray(raw?.resolveExtensions) ? raw.resolveExtensions.filter((x) => typeof x === "string") : void 0;
  if (Object.keys(alias).length > 0) notes.push(`Used ${Object.keys(alias).length} \`turbopack.resolveAlias\` entr${Object.keys(alias).length === 1 ? "y" : "ies"} from your Next config.`);
  if (extensions) notes.push("Used `turbopack.resolveExtensions` from your Next config.");
  return { alias, extensions, notes };
}
const EXTENSION = /\.([a-z0-9]+)$/i;
function globToRegExp(glob) {
  const parts = glob.split("**").map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*"));
  return new RegExp(`${parts.join(".*")}$`);
}
function loaderEntry(l, require2) {
  const name = typeof l === "string" ? l : l?.loader;
  if (typeof name !== "string") throw new DriverError("Bad turbopack rule", `A loader in \`turbopack.rules\` has no name.`);
  let resolved;
  try {
    resolved = require2.resolve(name);
  } catch {
    throw new DriverError(
      "Loader not installed",
      `\`turbopack.rules\` in your Next config uses \`${name}\`, which is not installed.`,
      "Install your dependencies."
    );
  }
  return typeof l === "string" ? { loader: resolved } : { loader: resolved, options: l.options };
}
function turbopackRules(raw, require2) {
  const rules = [];
  const notes = [];
  if (!raw || typeof raw !== "object") return { rules, notes };
  for (const [glob, value] of Object.entries(raw)) {
    for (const item of Array.isArray(value) && value.some((v) => v && typeof v === "object" && "loaders" in v) ? value : [value]) {
      const rule = Array.isArray(item) ? { loaders: item } : item;
      if (!rule || !Array.isArray(rule.loaders)) continue;
      if (rule.condition !== void 0) {
        notes.push(`Left out the \`turbopack.rules\` entry for \`${glob}\`: rules with a \`condition\` are not supported yet.`);
        continue;
      }
      const from = EXTENSION.exec(glob)?.[1];
      const to = rule.as ? EXTENSION.exec(rule.as)?.[1] : from;
      if (!from || from !== to) {
        notes.push(`Left out the \`turbopack.rules\` entry for \`${glob}\`${rule.as ? ` (as \`${rule.as}\`)` : ""}: rules that change a file's type are not supported yet.`);
        continue;
      }
      rules.push({ test: globToRegExp(glob), enforce: "pre", use: rule.loaders.map((l) => loaderEntry(l, require2)) });
      notes.push(`Ran the \`turbopack.rules\` entry for \`${glob}\` before Next's own loaders.`);
    }
  }
  return { rules, notes };
}
const LIVE_EXPORT = "live export";
const NORMAL_FLAG = 2;
const WRAPPED = Symbol("statecraft:live-export-fix");
function fixLiveExportTags(parser) {
  if (parser[WRAPPED] || typeof parser.tagVariable !== "function") return;
  const normal = parser.constructor?.VariableInfoFlags?.Normal ?? NORMAL_FLAG;
  const original = parser.tagVariable;
  parser.tagVariable = function(name, tag, data, flags) {
    const isLiveExport = typeof tag === "symbol" && tag.description === LIVE_EXPORT;
    return original.call(this, name, tag, data, flags === void 0 && isLiveExport ? normal : flags);
  };
  parser[WRAPPED] = true;
}
const liveExportFixPlugin = {
  apply(compiler) {
    compiler.hooks.normalModuleFactory.tap("statecraft:live-export-fix", (factory) => {
      for (const type of ["javascript/auto", "javascript/esm", "javascript/dynamic"]) {
        factory.hooks.parser.for(type).tap("statecraft:live-export-fix", fixLiveExportTags);
      }
    });
  }
};
const LABEL = { webpack: "webpack", rspack: "Rspack", rsbuild: "Rsbuild", nextjs: "Next.js" };
const PACKAGE = {
  webpack: "webpack",
  rspack: "@rspack/core",
  rsbuild: "@rsbuild/core",
  nextjs: "next"
};
async function loadBundler(kind, configRoot) {
  if (kind === "nextjs") {
    const next = loadNextBundler(configRoot);
    return { kind, version: next.version, create: next.create, mod: next, DefinePlugin: next.DefinePlugin };
  }
  const pkg = PACKAGE[kind];
  const loaded = await importFromRepo(pkg, configRoot);
  if (!loaded) {
    throw new DriverError(
      `${LABEL[kind]} is not installed`,
      `Could not find the \`${pkg}\` package from \`${configRoot}\`.`,
      "Install your dependencies, or check `build.bundler` and `build.bundlerRoot` in statecraft.yaml."
    );
  }
  const mod = loaded.mod;
  const create = kind === "webpack" ? mod.default ?? mod : mod.rspack ?? mod.default?.rspack ?? mod.default;
  const version = kind === "rsbuild" ? `${loaded.version} (Rspack ${create?.rspackVersion ?? "unknown"})` : String((kind === "rspack" ? create?.rspackVersion : create?.version) ?? loaded.version);
  if (typeof create !== "function") {
    throw new DriverError(`${LABEL[kind]} did not load`, `\`${pkg}\` ${version} does not export a compiler function.`);
  }
  if (kind === "webpack" && majorOf(version) < 5) {
    throw new DriverError(
      "webpack is too old",
      `webpack ${version} is installed. Statecraft needs webpack 5 or later, which can write ES modules.`,
      "Upgrade the repo to webpack 5 with webpack's migration guide at https://webpack.js.org/migrate/5/. Until then, remove `build.bundler` from statecraft.yaml to build with Statecraft's own bundler."
    );
  }
  if (kind === "rspack" && majorOf(version) < 1) {
    throw new DriverError("Rspack is too old", `Rspack ${version} is installed. Statecraft needs Rspack 1 or later.`, TOO_OLD_SUGGESTION);
  }
  if (kind === "rsbuild" && majorOf(loaded.version) < 1) {
    throw new DriverError("Rsbuild is too old", `Rsbuild ${loaded.version} is installed. Statecraft needs Rsbuild 1 or later.`, TOO_OLD_SUGGESTION);
  }
  return { kind, version, create, mod, DefinePlugin: create.DefinePlugin ?? mod.DefinePlugin };
}
async function loadUserConfig(input, bundler) {
  const kind = bundler.kind;
  if (kind === "rsbuild") return loadRsbuildConfig(input, bundler);
  if (kind === "nextjs") return loadNextConfig(input, bundler.mod);
  if (!input.configFile) {
    throw new DriverError(
      "No bundler config",
      `\`build.bundler: ${kind}\` needs the config file to use.`,
      `Set \`build.bundlerConfig\` in statecraft.yaml, for example \`${kind}.config.js\`.`
    );
  }
  if (!existsSync(input.configFile)) {
    throw new DriverError("Bundler config not found", `\`${input.configFile}\` does not exist. Check \`build.bundlerConfig\`.`);
  }
  const mod = await import(pathToFileURL(input.configFile).href);
  let config = mod.default ?? mod;
  if (config && config.__esModule && config.default) config = config.default;
  const prefix = kind === "webpack" ? "WEBPACK" : "RSPACK";
  const env = { [`${prefix}_BUNDLE`]: true, [`${prefix}_BUILD`]: true };
  if (typeof config === "function") config = await config(env, { mode: "production", env });
  config = await config;
  config = pickConfig(config, input, (c, i) => c?.name ?? `entry ${i}`);
  if (!config || typeof config !== "object") {
    throw new DriverError("Bundler config is empty", `\`${input.configFile}\` does not export a configuration.`);
  }
  return { config, file: input.configFile };
}
async function loadRsbuildConfig(input, bundler) {
  const { loadConfig, createRsbuild } = bundler.mod;
  const loaded = await loadConfig({
    cwd: input.configRoot,
    path: input.configFile,
    envMode: "production",
    command: "build"
  });
  const rsbuild = await createRsbuild({ cwd: input.configRoot, rsbuildConfig: loaded.content });
  const configs = await rsbuild.initConfigs();
  const config = pickConfig(configs, input, (c, i) => `environment \`${c?.name ?? i}\``);
  return { config, file: loaded.filePath ?? null };
}
function facadeSource(specifier) {
  const spec = JSON.stringify(specifier);
  return [
    `export * from ${spec};`,
    `import * as ns from ${spec};`,
    "const d = Reflect.get(ns, 'default');",
    "export default d === undefined ? ns : d;",
    ""
  ].join("\n");
}
const pluginName$3 = (p) => {
  const ctor = p?.constructor?.name;
  if (ctor && ctor !== "Object" && ctor !== "Function") return String(ctor);
  return String(p?.name || ctor || "unnamed");
};
function prepareConfig(input, user, bundler, extraRules = [], entryLayer, opts = {}) {
  const warnings = [];
  const written = writeEntry(input, input.styles, { hot: opts.hot ? "webpack" : false });
  const peers = planPeers(input.configRoot, input.scratch, { framework: input.framework });
  for (const [spec, file] of peers?.facades ?? []) writeFileSync(file, facadeSource(peers.targets.get(spec) ?? spec));
  const ownPeers = peers !== null && peers.facades.size > 0;
  const runtimeWarning = ownRuntimeWarning(peers);
  if (runtimeWarning) warn(runtimeWarning);
  const external = [
    .../* @__PURE__ */ new Set([
      ...input.externals,
      ...input.framework === "react" ? REACT_SHIM_EXTERNALS : [],
      ...ownPeers ? [] : input.fallbackExternals
    ])
  ];
  const entryOf = (file) => entryLayer ? { import: file, layer: entryLayer } : file;
  const entry = { bundle: entryOf(written.entryFile) };
  for (const [spec, file] of peers?.facades ?? []) entry[`peers/${peerFileStem(spec)}`] = entryOf(file);
  const fixedChunkNames = /* @__PURE__ */ new Set([...Object.keys(entry), "runtime"]);
  const excluded = (name) => input.pluginExclude.includes(name);
  const kept = [];
  const dropped = [];
  for (const p of user.plugins ?? []) {
    if (!p) continue;
    if (excluded(pluginName$3(p))) dropped.push(pluginName$3(p));
    else kept.push(p);
  }
  setUserPlugins(kept.map(pluginName$3));
  const inlineFiles = written.inlineFiles;
  const inlineSources = {
    apply(compiler) {
      compiler.hooks.normalModuleFactory.tap("statecraft:inline-sources", (factory) => {
        factory.hooks.beforeResolve.tap("statecraft:inline-sources", (data) => {
          const issuer = data?.contextInfo?.issuer;
          if (issuer && inlineFiles.has(issuer) && typeof data.request === "string" && data.request.startsWith(".")) {
            data.request = path.resolve(input.repoRoot, data.request);
          }
        });
      });
    }
  };
  const defines = {};
  for (const [k, v] of input.defines) defines[k] = v;
  const preludeFiles = preludePaths(written.preludeFile);
  const entryFiles = preludePaths(written.entryFile);
  const outDir = path.join(input.scratch, "dist");
  const {
    entry: _entry,
    output: userOutput = {},
    devServer: _devServer,
    watch: _watch,
    plugins: _plugins,
    externals: _externals,
    externalsType: _externalsType,
    ...rest
  } = user;
  const config = {
    ...rest,
    mode: "production",
    context: user.context ?? input.configRoot,
    entry,
    devtool: input.sourcemap ? "source-map" : false,
    // A persistent cache the repo turns on goes in the scratch folder. In the
    // repo's `node_modules/.cache`, the publish build, the live build and the
    // app's own builds share one cache and reuse each other's module graphs.
    cache: ownedCache(user.cache, input.scratch, input.cacheDir),
    experiments: {
      ...user.experiments ?? {},
      ...user.experiments?.cache !== void 0 ? { cache: ownedCache(user.experiments.cache, input.scratch, input.cacheDir) } : {},
      outputModule: true
    },
    output: {
      ...userOutput,
      path: outDir,
      // Entries and the runtime keep fixed names. Other chunks loaded at start
      // also use `filename`; they go to `assets/` with a hash. This is set
      // here, not in `splitChunks.filename`, which Rspack 1 does not accept.
      filename: (pathData) => fixedChunkNames.has(pathData.chunk?.name ?? "") ? "[name].js" : "assets/[name]-[contenthash].js",
      chunkFilename: "assets/[name]-[contenthash].js",
      // With a function for `filename`, native CSS defaults to `[id].css`.
      // Older webpack 5 releases reject these keys, and only native CSS uses them.
      ...bundler.kind === "rspack" || bundler.kind === "rsbuild" || user.experiments?.css ? { cssFilename: "[name].css", cssChunkFilename: "assets/[name]-[contenthash].css" } : {},
      assetModuleFilename: userOutput.assetModuleFilename ?? "assets/[name]-[hash][ext]",
      module: true,
      library: { type: "module" },
      // Next.js, for one, allows only its own library type.
      enabledLibraryTypes: [.../* @__PURE__ */ new Set([...userOutput.enabledLibraryTypes ?? [], "module"])],
      chunkFormat: "module",
      chunkLoading: "import",
      publicPath: "auto",
      clean: true
    },
    // Every entry shares one runtime and one copy of each module, so a frame
    // that maps `react` to `peers/react.js` gets the components' React.
    optimization: {
      ...user.optimization ?? {},
      runtimeChunk: "single",
      splitChunks: { chunks: "all", minSize: 0, cacheGroups: { default: false } }
    },
    // Statecraft's entry and peer files are in the scratch folder. In a
    // workspace whose package manager does not hoist, such as pnpm, the
    // app's packages are only in the config folder's `node_modules`.
    resolve: {
      ...user.resolve ?? {},
      alias: webpackAliases(resolveAliases(input), user.resolve?.alias),
      modules: [.../* @__PURE__ */ new Set([...user.resolve?.modules ?? ["node_modules"], path.join(input.configRoot, "node_modules")])]
    },
    externalsType: "module",
    externals: Object.fromEntries(external.map((s) => [s, s])),
    module: {
      ...user.module ?? {},
      rules: [
        // Keeps the prelude when the repo's package.json says `"sideEffects": false`.
        { test: (file) => preludeFiles.has(file), sideEffects: true },
        // Keeps the `build.styles` stylesheets the entry imports. A package
        // that says `"sideEffects": false`, such as a design-token package,
        // would otherwise have its stylesheet left out of `bundle.css`.
        { test: STYLESHEET, issuer: (file) => entryFiles.has(file), sideEffects: true },
        ...extraRules,
        ...user.module?.rules ?? []
      ]
    },
    plugins: [
      inlineSources,
      // Rspack parses in Rust, so this applies to webpack's own parser only.
      ...bundler.kind === "webpack" || bundler.kind === "nextjs" ? [liveExportFixPlugin] : [],
      ...Object.keys(defines).length > 0 ? [new bundler.DefinePlugin(defines)] : [],
      ...limitChunkCount(bundler),
      ...kept
    ]
  };
  return {
    config,
    written,
    peers,
    outDir,
    keptPlugins: kept.map(pluginName$3),
    droppedPlugins: dropped,
    warnings
  };
}
const MAX_CHUNKS = 400;
function limitChunkCount(bundler) {
  const Plugin = bundler.create?.optimize?.LimitChunkCountPlugin ?? bundler.mod?.optimize?.LimitChunkCountPlugin;
  return typeof Plugin === "function" ? [new Plugin({ maxChunks: MAX_CHUNKS })] : [];
}
function runOnce(bundler, config, paths) {
  return new Promise((resolve, reject) => {
    const compiler = bundler.create(config);
    compiler.run((err, stats) => {
      compiler.close(() => {
        if (err) return reject(err);
        if (stats.hasErrors()) return reject(buildErrors(bundler, stats, paths));
        resolve(stats);
      });
    });
  });
}
const SERVER_ONLY_IN_CLIENT = /marked with "use client"/;
function serverOnlyChains(stats, scratch, repoRoot) {
  const compilation = stats?.compilation;
  const graph = compilation?.moduleGraph;
  if (!graph) return [];
  const ours = (m) => typeof m?.resource === "string" && m.resource.startsWith(`${scratch}${path.sep}`);
  const rel = (f) => path.relative(repoRoot, f.split("?")[0]).split(path.sep).join("/");
  const out = /* @__PURE__ */ new Map();
  for (const error of compilation.errors ?? []) {
    if (!SERVER_ONLY_IN_CLIENT.test(String(error?.message ?? ""))) continue;
    const failing = error.module;
    if (typeof failing?.resource !== "string") continue;
    const seen = /* @__PURE__ */ new Set([failing]);
    const queue = [failing];
    while (queue.length > 0) {
      const m = queue.shift();
      for (const c of graph.getIncomingConnections(m) ?? []) {
        const from = c.originModule;
        if (!from) continue;
        if (ours(from)) {
          if (typeof m.resource !== "string") continue;
          const chain = { imported: rel(m.resource), reaches: rel(failing.resource) };
          out.set(`${chain.imported}\0${chain.reaches}`, chain);
        } else if (!seen.has(from)) {
          seen.add(from);
          queue.push(from);
        }
      }
    }
  }
  return [...out.values()];
}
function ownedCache(cache, scratch, cacheDir) {
  if (!cache || typeof cache !== "object") return cache;
  const c = cache;
  const directory = cacheDir ?? path.join(scratch, "bundler-cache");
  if (c.type === "filesystem") {
    const { cacheLocation: _cacheLocation, ...rest } = c;
    return { ...rest, cacheDirectory: directory };
  }
  if (c.type === "persistent") return { ...c, storage: { ...c.storage ?? {}, type: "filesystem", directory } };
  return cache;
}
function cacheWithoutHot(cache) {
  if (!cache || typeof cache !== "object") return cache;
  const c = cache;
  if (c.type === "filesystem") return { ...c, name: `${c.name ?? "default"}-statecraft-no-hot` };
  if (c.type === "persistent") return { ...c, version: `${c.version ?? ""}-statecraft-no-hot` };
  return cache;
}
function buildErrors(bundler, stats, paths) {
  const json = stats.toJson({ all: false, errors: true });
  const errors = json.errors ?? [];
  const text = errors.slice(0, 5).map((e) => typeof e === "string" ? e : [e.moduleName, e.message].filter(Boolean).join("\n")).join("\n\n");
  const chains = paths ? serverOnlyChains(stats, paths.scratch, paths.repoRoot) : [];
  if (chains.length > 0) {
    const lines = chains.map((c) => c.imported === c.reaches ? `- \`${c.imported}\`` : `- \`${c.imported}\`, which leads to \`${c.reaches}\``);
    return new DriverError(
      "The entry includes server code",
      [
        "These files in the entry lead to code that runs only on the server, such as `next/cache` or `next/headers`:",
        ...lines,
        "",
        "Server components cannot be used in frames, because frames run in the browser.",
        "",
        text
      ].join("\n"),
      "Remove the exports from these files from `build.entry` or `build.entrySource` in statecraft.yaml. Export the client components they use instead."
    );
  }
  const external = externalsError(text, paths?.externals);
  if (external) return external;
  return new DriverError(
    `${LABEL[bundler.kind]} build failed`,
    text || "The bundler reported errors.",
    "If a plugin in your config is only needed for the whole app, add its name to `build.pluginFilter.exclude` in statecraft.yaml."
  );
}
const SKIP_URL = /^(data:|#|\/|[a-z][a-z0-9+.-]*:)/i;
function writeBundleCss(stats, outDir, prefixes = []) {
  const json = stats.toJson({ all: false, entrypoints: true });
  const assets = json.entrypoints?.bundle?.assets ?? [];
  const css = assets.map((a) => typeof a === "string" ? a : a.name).filter((n) => n.endsWith(".css"));
  const target2 = path.join(outDir, "bundle.css");
  if (css.length === 1 && css[0] === "bundle.css" && prefixes.length === 0) return true;
  if (css.length === 0) {
    rmSync(target2, { force: true });
    return false;
  }
  const parts = css.map((name) => {
    const file = path.join(outDir, name);
    const dir = path.dirname(file);
    const code = readFileSync(file, "utf8");
    return code.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (whole, quote, url) => {
      const prefix = prefixes.find((p) => url.startsWith(p));
      if (prefix) return `url(${quote}${url.slice(prefix.length)}${quote})`;
      if (SKIP_URL.test(url) || dir === outDir) return whole;
      const rel = path.relative(outDir, path.resolve(dir, url)).split(path.sep).join("/");
      return `url(${quote}${rel}${quote})`;
    });
  });
  writeFileSync(target2, parts.join("\n"));
  return true;
}
function peerFiles$1(peers, outDir) {
  const out = {};
  for (const spec of peers?.facades.keys() ?? []) {
    const rel = `peers/${peerFileStem(spec)}.js`;
    if (existsSync(path.join(outDir, rel))) out[spec] = rel;
  }
  return out;
}
async function buildWithWebpack(input, kind) {
  process.chdir(input.configRoot);
  process.env.NODE_ENV = "production";
  const bundler = await loadBundler(kind, input.configRoot);
  const loaded = await loadUserConfig(input, bundler);
  const prepared = prepareConfig(input, loaded.config, bundler, loaded.extraRules ?? [], loaded.entryLayer);
  const stats = await runOnce(bundler, prepared.config, {
    scratch: realPath(input.scratch),
    repoRoot: realPath(input.repoRoot),
    externals: loaded.config?.externals
  });
  const warnings = [...prepared.warnings];
  writeWebpackPackageExports(stats, input.scratch);
  const hasCss = writeBundleCss(stats, prepared.outDir, loaded.cssUrlPrefixes);
  if (!existsSync(path.join(prepared.outDir, "bundle.js"))) {
    throw new DriverError("Bundle output missing", `${LABEL[kind]} finished but did not write ${path.join(prepared.outDir, "bundle.js")}.`);
  }
  if (!hasCss) {
    warnings.push({
      code: "no_stylesheet",
      message: "The bundle has no separate stylesheet. CSS that your config injects with JavaScript (style-loader) still works in frames. If your app imports a global stylesheet in its entry file, list it in `build.styles` in statecraft.yaml."
    });
  }
  const notes = [
    ...loaded.notes ?? [],
    `Used ${prepared.keptPlugins.length} plugin${prepared.keptPlugins.length === 1 ? "" : "s"} from your ${LABEL[kind]} config: ${prepared.keptPlugins.join(", ") || "none"}.`
  ];
  if (prepared.droppedPlugins.length > 0) {
    notes.push(`Left out ${prepared.droppedPlugins.length} plugin${prepared.droppedPlugins.length === 1 ? "" : "s"} listed in build.pluginFilter.exclude: ${prepared.droppedPlugins.join(", ")}.`);
  }
  const statsWarnings = stats.toJson({ all: false, warnings: true }).warnings ?? [];
  if (statsWarnings.length > 0) notes.push(`${LABEL[kind]} reported ${statsWarnings.length} warning${statsWarnings.length === 1 ? "" : "s"}.`);
  return {
    ok: true,
    bundler: kind,
    bundlerVersion: bundler.version,
    configFile: loaded.file,
    peers: peerFiles$1(prepared.peers, prepared.outDir),
    styles: input.styles.map((s) => path.isAbsolute(s) ? path.relative(input.repoRoot, s) : s),
    droppedPlugins: prepared.droppedPlugins,
    notes,
    warnings
  };
}
async function loadAstroVite(input, dev) {
  const fromRepo = createRequire(path.join(input.configRoot, "package.json"));
  let configEntry;
  let version;
  try {
    configEntry = fromRepo.resolve("astro/config");
    version = String(fromRepo("astro/package.json").version ?? "");
  } catch {
    throw new DriverError(
      "Astro is not installed",
      `Could not find the \`astro\` package from \`${input.configRoot}\`.`,
      "Install your dependencies, or check `build.bundlerRoot` in statecraft.yaml."
    );
  }
  const astroRequire = createRequire(configEntry);
  const vite = await import(pathToFileURL(astroRequire.resolve("vite")).href);
  const { getViteConfig } = await import(pathToFileURL(configEntry).href);
  if (typeof getViteConfig !== "function") {
    throw new DriverError(
      "This Astro version is not supported",
      `Astro ${version} has no \`getViteConfig\` in \`astro/config\`.`,
      "Statecraft supports Astro 3 or later."
    );
  }
  process.chdir(input.configRoot);
  process.env.NODE_ENV = dev ? "development" : "production";
  const command = dev ? "serve" : "build";
  const config = await getViteConfig({})({ command, mode: dev ? "development" : "production" });
  delete config.build;
  delete config.environments;
  delete config.configFile;
  return {
    vite,
    version,
    config,
    file: null,
    label: "Astro",
    bundler: "astro",
    notes: ["Built with your Astro config's Vite settings and integrations."]
  };
}
async function buildWithAstro(input) {
  return buildWithVite(input, await loadAstroVite(input, false));
}
async function serveWithAstro(input) {
  await serveWithVite(input, await loadAstroVite(input, true));
}
const STOP = Symbol("statecraft-stop-nuxt-build");
async function loadNuxtPackages(configRoot) {
  const repoRequire = createRequire(path.join(configRoot, "package.json"));
  let nuxtPkg;
  try {
    nuxtPkg = repoRequire.resolve("nuxt/package.json");
  } catch {
    throw new DriverError(
      "Nuxt is not installed",
      `Could not find the \`nuxt\` package from \`${configRoot}\`.`,
      "Install your dependencies, or check `build.bundlerRoot` in statecraft.yaml."
    );
  }
  const version = String(JSON.parse(readFileSync(nuxtPkg, "utf8")).version ?? "0.0.0");
  if (majorOf(version) < 3) {
    throw new DriverError("Nuxt is too old", `Nuxt ${version} is installed. Statecraft needs Nuxt 3 or later.`, TOO_OLD_SUGGESTION);
  }
  const nuxtRequire = createRequire(nuxtPkg);
  const load2 = async (id, from) => {
    try {
      return await import(pathToFileURL(from.resolve(id)).href);
    } catch (err) {
      throw new DriverError(
        "Could not load part of Nuxt",
        `Statecraft uses \`${id}\` from your installed Nuxt, and it did not load: ${err.message}`,
        "Check that dependencies are installed. If you upgraded Nuxt, this version may not be supported yet."
      );
    }
  };
  const kit = await load2("@nuxt/kit", nuxtRequire);
  const builderPkg = nuxtRequire.resolve("@nuxt/vite-builder/package.json");
  const vite = await load2("vite", createRequire(builderPkg));
  return { kit, vite, version };
}
function nuxtPrelude(nuxtOptions) {
  const runtime = nuxtOptions.runtimeConfig ?? {};
  const config = JSON.stringify({ public: runtime.public ?? {}, app: runtime.app ?? {} });
  const appId = JSON.stringify(String(nuxtOptions.appId ?? "nuxt-app"));
  return `{ const config = ${config}; window.__NUXT__ ??= { config, [${appId}]: { config } }; }`;
}
function nuxtInstallSource(userInstall, scratch) {
  const lines = [
    "// Generated by Statecraft: a Nuxt app for each frame, with the repo's Nuxt plugins.",
    "import { applyPlugins, createNuxtApp } from '#app/nuxt';",
    "import plugins from '#build/plugins';"
  ];
  let userPath = null;
  if (userInstall?.path) userPath = userInstall.path;
  if (userInstall?.source) {
    userPath = path.join(scratch, `statecraft-frame-install-user.${userInstall.language?.trim() || "ts"}`);
  }
  if (userPath) lines.push(`import userInstall from ${JSON.stringify(userPath)};`);
  lines.push(
    "export default async function installFrame(app) {",
    "  const nuxtApp = createNuxtApp({ vueApp: app });",
    "  await applyPlugins(nuxtApp, plugins);",
    "  await nuxtApp.hooks.callHook('app:created', app);",
    ...userPath ? ["  await userInstall(app);"] : [],
    "}",
    ""
  );
  return lines.join("\n");
}
async function prepareNuxt(input, dev) {
  if (input.framework !== "vue") {
    throw new DriverError("Nuxt needs Vue", "`build.bundler: nuxt` builds Vue design systems.", "Set `build.framework: vue`.");
  }
  process.chdir(input.configRoot);
  process.env.NODE_ENV = dev ? "development" : "production";
  const { kit, vite, version } = await loadNuxtPackages(input.configRoot);
  const nuxt = await kit.loadNuxt({
    cwd: input.configRoot,
    dev,
    overrides: {
      // Frames run in the browser only.
      ssr: false,
      telemetry: false,
      devtools: { enabled: false }
    }
  });
  try {
    let clientConfig = null;
    nuxt.hook("vite:configResolved", (config, env) => {
      if (!env?.isClient) return;
      clientConfig = config;
      throw STOP;
    });
    try {
      await kit.buildNuxt(nuxt);
    } catch (err) {
      if (err !== STOP) {
        throw new DriverError("Nuxt could not prepare the build", String(err?.message ?? err));
      }
    }
    if (!clientConfig) {
      throw new DriverError(
        "Nuxt did not create a Vite config",
        `Nuxt ${version} finished without calling its \`vite:configResolved\` hook for the browser build.`,
        "Statecraft supports Nuxt with its default Vite builder."
      );
    }
    if (dev) pointAppManifestAtScratch(clientConfig, nuxt.options, input.scratch);
    const userInstall = input.frameInstall?.path || input.frameInstall?.source ? input.frameInstall : void 0;
    if (userInstall?.source) {
      mkdirSync(input.scratch, { recursive: true });
      writeFileSync(
        path.join(input.scratch, `statecraft-frame-install-user.${userInstall.language?.trim() || "ts"}`),
        `${userInstall.source}
`
      );
    }
    return {
      nuxt,
      input: {
        ...input,
        frameInstall: { source: nuxtInstallSource(userInstall, input.scratch), language: "js" },
        prelude: nuxtPrelude(nuxt.options)
      },
      preloaded: {
        vite,
        version,
        config: clientConfig,
        file: nuxt.options._nuxtConfigFile ?? null,
        label: "Nuxt",
        leaveOut: [
          {
            // It also needs Nuxt's own app entry, so it fails in this build.
            name: "ssr-styles",
            reason: "it inlines styles for server rendering, which frames do not use."
          }
        ],
        bundler: "nuxt",
        notes: ["Built with Nuxt's client Vite config. Each frame gets a Nuxt app with your Nuxt plugins."]
      }
    };
  } catch (err) {
    await nuxt.close();
    throw err;
  }
}
function pointAppManifestAtScratch(config, nuxtOptions, scratch) {
  const target2 = nuxtOptions.alias?.["#app-manifest"];
  if (typeof target2 !== "string" || !target2.endsWith(".json") || existsSync(target2)) return;
  const file = path.join(scratch, "nuxt-app-manifest.json");
  mkdirSync(scratch, { recursive: true });
  writeFileSync(file, JSON.stringify({ id: String(nuxtOptions.buildId ?? "dev"), timestamp: Date.now(), prerendered: [] }));
  config.resolve ??= {};
  const alias = config.resolve.alias;
  if (Array.isArray(alias)) {
    config.resolve.alias = [{ find: "#app-manifest", replacement: file }, ...alias.filter((a) => a?.find !== "#app-manifest")];
  } else {
    config.resolve.alias = { ...alias ?? {}, "#app-manifest": file };
  }
}
async function buildWithNuxt(input) {
  const prepared = await prepareNuxt(input, false);
  try {
    return await buildWithVite(prepared.input, prepared.preloaded);
  } finally {
    await prepared.nuxt.close();
  }
}
async function serveWithNuxt(input) {
  const prepared = await prepareNuxt(input, true);
  await serveWithVite(prepared.input, prepared.preloaded);
}
const VUE_FLAGS = {
  __VUE_OPTIONS_API__: "true",
  __VUE_PROD_DEVTOOLS__: "false",
  __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: "false"
};
function vueFlagDefaults(input) {
  if (input.framework !== "vue") return {};
  const own = new Set(input.defines.map(([k]) => k));
  return Object.fromEntries(Object.entries(VUE_FLAGS).filter(([k]) => !own.has(k)));
}
function vueFlagsRollupPlugin(flags) {
  const names = Object.keys(flags);
  const pattern = names.length ? new RegExp(`(?<![\\w$.])(${names.join("|")})(?![\\w$])`, "g") : null;
  return {
    name: "statecraft:vue-flags",
    transform(code, id) {
      if (!pattern || !/\.(m|c)?[jt]sx?$/.test(id) || !code.includes("__VUE_")) return null;
      return { code: code.replace(pattern, (k) => flags[k] ?? k), map: null };
    }
  };
}
async function loadRollup(configRoot) {
  const require2 = createRequire(path.join(configRoot, "package.json"));
  let main2;
  let loader;
  try {
    main2 = require2.resolve("rollup");
    loader = require2.resolve("rollup/loadConfigFile");
  } catch {
    throw new DriverError(
      "Rollup is not installed",
      `Could not find the \`rollup\` package from \`${configRoot}\`.`,
      "Install your dependencies, or check `build.bundler` and `build.bundlerRoot` in statecraft.yaml."
    );
  }
  const rollup = await import(pathToFileURL(main2).href);
  const version = String(rollup.VERSION ?? rollup.default?.VERSION ?? "0.0.0");
  if (majorOf(version) < 3) {
    throw new DriverError("Rollup is too old", `Rollup ${version} is installed. Statecraft needs Rollup 3 or later.`, TOO_OLD_SUGGESTION);
  }
  const loaderMod = await import(pathToFileURL(loader).href);
  return {
    rollup: rollup.rollup ? rollup : rollup.default,
    loadConfigFile: loaderMod.loadConfigFile ?? loaderMod.default?.loadConfigFile,
    version
  };
}
const describeConfig = (c) => {
  const input = typeof c?.input === "string" ? c.input : JSON.stringify(c?.input ?? null);
  const outputs = Array.isArray(c?.output) ? c.output : c?.output ? [c.output] : [];
  const files = outputs.map((o) => o.file ?? o.dir).filter(Boolean);
  return `input ${input}${files.length ? `, output ${files.join(", ")}` : ""}`;
};
async function loadRollupConfig(input, loaded, watchMode) {
  if (!input.configFile) {
    throw new DriverError(
      "No bundler config",
      "`build.bundler: rollup` needs the config file to use.",
      "Set `build.bundlerConfig` in statecraft.yaml, for example `rollup.config.mjs`."
    );
  }
  if (!existsSync(input.configFile)) {
    throw new DriverError("Bundler config not found", `\`${input.configFile}\` does not exist. Check \`build.bundlerConfig\`.`);
  }
  const config = path.relative(input.configRoot, input.configFile);
  const commandOptions = { _: [], c: config, config, ...watchMode ? { w: true, watch: true } : {} };
  if (watchMode) process.env.ROLLUP_WATCH = "true";
  const result = await loaded.loadConfigFile(input.configFile, commandOptions, watchMode);
  result.warnings?.flush?.();
  const options = result.options ?? [];
  if (options.length === 0) {
    throw new DriverError("Bundler config is empty", `\`${input.configFile}\` does not export a configuration.`);
  }
  return pickConfig(options.length === 1 ? options[0] : options, input, describeConfig);
}
const pluginName$2 = (p) => String(p?.name ?? "unnamed");
const escapeRegExp$3 = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function prepareRollup(input, user, frameFolders = []) {
  const live = frameFolders.length > 0;
  const warnings = [];
  const written = writeEntry(input, input.styles);
  const peers = planPeers(input.configRoot, input.scratch, { live, framework: input.framework });
  const ownPeers = peers !== null && peers.facades.size > 0;
  const runtimeWarning = ownRuntimeWarning(peers);
  if (runtimeWarning) warn(runtimeWarning);
  const external = /* @__PURE__ */ new Set([
    ...input.externals,
    ...input.framework === "react" ? REACT_SHIM_EXTERNALS : [],
    ...ownPeers ? [] : input.fallbackExternals
  ]);
  const entries = { bundle: written.entryFile, "statecraft-prelude": written.preludeFile };
  for (const [spec, file] of peers?.facades ?? []) entries[`peers/${peerFileStem(spec)}`] = file;
  const kept = [];
  const dropped = [];
  for (const p of user.plugins ?? []) {
    if (!p) continue;
    if (input.pluginExclude.includes(pluginName$2(p))) dropped.push(pluginName$2(p));
    else kept.push(p);
  }
  setUserPlugins(kept.map(pluginName$2));
  const defines = [["process.env.NODE_ENV", '"production"'], ...input.defines];
  const definePattern = new RegExp(`(?<![\\w$.])(${defines.map(([k]) => escapeRegExp$3(k)).join("|")})(?![\\w$])`, "g");
  const defineValues = new Map(defines);
  const inlineFiles = written.inlineFiles;
  const aliases = resolveAliases(input);
  const statecraftFirst = {
    name: "statecraft:inputs",
    async resolveId(source, importer) {
      if (external.has(source)) return { id: source, external: true };
      const aliased = applyAlias(aliases, source);
      if (aliased !== null) return this.resolve(aliased, importer, { skipSelf: true });
      if (importer && inlineFiles.has(importer) && source.startsWith(".")) {
        return this.resolve(path.resolve(input.repoRoot, source), importer, { skipSelf: true });
      }
      return null;
    },
    transform(code, id) {
      if (frameFolders.length > 0 && STYLESHEET.test(id)) {
        const out = addFrameSources(code, id, {
          folders: frameFolders,
          scratch: input.scratch,
          scanner: input.classScanner,
          styles: input.styles
        });
        if (out !== null) {
          for (const f of frameFolders) this.addWatchFile(f);
          return { code: out, map: null };
        }
        return null;
      }
      if (!/\.(m|c)?[jt]sx?$/.test(id) || !definePattern.test(code)) return null;
      definePattern.lastIndex = 0;
      return { code: code.replace(definePattern, (k) => defineValues.get(k) ?? k), map: null };
    },
    // A frame's new classes do not change the stylesheet's own file, so
    // compile stylesheets again on every rebuild.
    shouldTransformCachedModule({ id }) {
      return frameFolders.length > 0 && STYLESHEET.test(id) ? true : null;
    }
  };
  const joinCss = {
    name: "statecraft:bundle-css",
    generateBundle(_options, bundle) {
      const css = Object.values(bundle).filter((f) => f.type === "asset" && f.fileName.endsWith(".css"));
      if (css.length === 0) return;
      const text = css.map((f) => typeof f.source === "string" ? f.source : Buffer.from(f.source).toString("utf8")).join("\n");
      for (const f of css) delete bundle[f.fileName];
      this.emitFile({ type: "asset", fileName: "bundle.css", source: text });
    }
  };
  const outDir = path.join(input.scratch, "dist");
  const outputs = Array.isArray(user.output) ? user.output : user.output ? [user.output] : [];
  const base = outputs.find((o) => ["es", "esm", "module"].includes(o.format)) ?? outputs[0] ?? {};
  const {
    file: _file,
    dir: _dir,
    format: _format,
    name: _name,
    globals: _globals,
    exports: _exports,
    preserveModules: _preserveModules,
    preserveModulesRoot: _preserveModulesRoot,
    inlineDynamicImports: _inlineDynamicImports,
    manualChunks: _manualChunks,
    entryFileNames: _entryFileNames,
    chunkFileNames: _chunkFileNames,
    assetFileNames: _assetFileNames,
    sourcemap: _sourcemap,
    plugins: outputPlugins = [],
    ...outputRest
  } = base;
  const { input: _input, output: _output, external: _external, plugins: _plugins, watch: _watch, cache: _cache, ...rest } = user;
  const options = {
    ...rest,
    input: entries,
    preserveEntrySignatures: "strict",
    plugins: [
      nodeImportsPlugin(input.scratch, input.repoRoot),
      packageExportsPlugin(input.scratch, input.repoRoot, written.entryFile),
      preludeSideEffectsPlugin(written.preludeFile),
      statecraftFirst,
      ...peers ? [peerFacadePlugin(peers, input.configRoot)] : [],
      ...kept,
      vueFlagsRollupPlugin(vueFlagDefaults(input)),
      joinCss
    ],
    // Rollup only generates the output in memory, and Statecraft writes the
    // files to its own folder (see `writeOutput`). `dir` is the config's own
    // output folder, because plugins use it: @rollup/plugin-typescript checks
    // the tsconfig's folders against it, and rollup-plugin-postcss extracts CSS
    // only when it is set. Nothing is written there.
    output: {
      ...outputRest,
      dir: path.resolve(realPath(input.configRoot), _dir ?? (_file ? path.dirname(_file) : "dist")),
      format: "es",
      entryFileNames: "[name].js",
      // Live frames: plugins such as rollup-plugin-postcss add the CSS to every
      // chunk's hash, so hashed names would change all the JavaScript on each
      // CSS change and reload the frame. The live server sends no-store.
      chunkFileNames: live ? "assets/[name].js" : "assets/[name]-[hash].js",
      assetFileNames: live ? "assets/[name][extname]" : "assets/[name]-[hash][extname]",
      sourcemap: input.sourcemap ?? false,
      // Output plugins only post-process the files, for example to minify
      // them. Live frames leave them out, as webpack's live mode leaves out
      // minifying: terser alone takes over a second on each rebuild.
      plugins: live ? [] : outputPlugins.filter((p) => p && !input.pluginExclude.includes(pluginName$2(p)))
    }
  };
  return { options, outDir, peers, kept: kept.map(pluginName$2), dropped, warnings };
}
const DECLARATION = /\.d\.[cm]?ts(\.map)?$/;
async function writeOutput(bundle, output, outDir) {
  const { output: files } = await bundle.generate(output);
  const written = /* @__PURE__ */ new Set();
  for (const f of files) {
    if (DECLARATION.test(f.fileName)) continue;
    const file = path.join(outDir, f.fileName);
    mkdirSync(path.dirname(file), { recursive: true });
    if (f.type === "chunk") {
      const map = f.map && output.sourcemap ? `
//# sourceMappingURL=${path.basename(f.fileName)}.map` : "";
      writeFileSync(file, f.code + map);
      if (map) {
        writeFileSync(`${file}.map`, f.map.toString());
        written.add(`${file}.map`);
      }
    } else {
      writeFileSync(file, f.source);
    }
    written.add(file);
  }
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (!written.has(p)) rmSync(p);
    }
  };
  walk(outDir);
}
function rollupError(err) {
  const message = String(err?.message ?? err);
  const plugin = err?.plugin ? ` (in plugin \`${err.plugin}\`)` : "";
  const file = err?.id ? `
${err.id}` : "";
  if (err?.code === "UNRESOLVED_IMPORT" || /require is not defined|Could not resolve/.test(message)) {
    return new DriverError(
      "Rollup build failed",
      `${message}${plugin}${file}`,
      "Statecraft bundles React and other packages from node_modules. Your Rollup config needs `@rollup/plugin-node-resolve` and `@rollup/plugin-commonjs` for that."
    );
  }
  return new DriverError(
    "Rollup build failed",
    `${message}${plugin}${file}`,
    "If a plugin in your config is only needed for the published package, add its name to `build.pluginFilter.exclude` in statecraft.yaml."
  );
}
function unresolvedImports(warnings) {
  return warnings.filter((w) => w?.code === "UNRESOLVED_IMPORT").map((w) => String(w.exporter ?? w.source ?? w.message));
}
function rollupPeerFiles(peers, outDir) {
  const out = {};
  for (const spec of peers?.facades.keys() ?? []) {
    const rel = `peers/${peerFileStem(spec)}.js`;
    if (existsSync(path.join(outDir, rel))) out[spec] = rel;
  }
  return out;
}
async function buildWithRollup(input) {
  process.chdir(input.configRoot);
  process.env.NODE_ENV = "production";
  const loaded = await loadRollup(input.configRoot);
  const user = await loadRollupConfig(input, loaded, false);
  const prepared = prepareRollup(input, user);
  rmSync(prepared.outDir, { recursive: true, force: true });
  const rollupWarnings = [];
  const userOnwarn = user.onwarn;
  let bundle;
  try {
    bundle = await loaded.rollup.rollup({
      ...prepared.options,
      onLog: void 0,
      onwarn: (w, warn2) => {
        rollupWarnings.push(w);
        if (typeof userOnwarn === "function") userOnwarn(w, warn2);
      }
    });
    await writeOutput(bundle, prepared.options.output, prepared.outDir);
  } catch (err) {
    throw rollupError(err);
  } finally {
    await bundle?.close?.();
  }
  const missing = unresolvedImports(rollupWarnings);
  if (missing.length > 0) {
    throw new DriverError(
      "Rollup could not resolve some imports",
      `These imports were left out of the bundle: ${[...new Set(missing)].slice(0, 8).join(", ")}.`,
      "Statecraft bundles React and other packages from node_modules. Your Rollup config needs `@rollup/plugin-node-resolve` and `@rollup/plugin-commonjs` for that."
    );
  }
  if (!existsSync(path.join(prepared.outDir, "bundle.js"))) {
    throw new DriverError("Bundle output missing", `Rollup finished but did not write ${path.join(prepared.outDir, "bundle.js")}.`);
  }
  const warnings = [...prepared.warnings];
  const cssFile = path.join(prepared.outDir, "bundle.css");
  if (!existsSync(cssFile)) {
    warnings.push({
      code: "no_stylesheet",
      message: "The bundle has no separate stylesheet. CSS that your config injects with JavaScript still works in frames. If your components need a global stylesheet, list it in `build.styles` in statecraft.yaml."
    });
  } else if (readFileSync(cssFile, "utf8").trim() === "") {
    rmSync(cssFile);
  }
  const notes = [
    `Used ${prepared.kept.length} plugin${prepared.kept.length === 1 ? "" : "s"} from your Rollup config: ${prepared.kept.join(", ") || "none"}.`
  ];
  if (prepared.dropped.length > 0) {
    notes.push(`Left out ${prepared.dropped.length} plugin${prepared.dropped.length === 1 ? "" : "s"} listed in build.pluginFilter.exclude: ${prepared.dropped.join(", ")}.`);
  }
  if (rollupWarnings.length > 0) notes.push(`Rollup reported ${rollupWarnings.length} warning${rollupWarnings.length === 1 ? "" : "s"}.`);
  return {
    ok: true,
    bundler: "rollup",
    bundlerVersion: loaded.version,
    configFile: input.configFile ?? null,
    peers: rollupPeerFiles(prepared.peers, prepared.outDir),
    styles: input.styles.map((s) => path.isAbsolute(s) ? path.relative(input.repoRoot, s) : s),
    droppedPlugins: prepared.dropped,
    notes,
    warnings
  };
}
async function serveWithRollup(input) {
  process.chdir(input.configRoot);
  process.env.NODE_ENV = "production";
  const loaded = await loadRollup(input.configRoot);
  const user = await loadRollupConfig(input, loaded, true);
  const tool = input.classScanner?.tool;
  if (tool === "unocss" || tool === "panda") {
    throw new DriverError(
      `\`${tool}\` is not supported with Rollup`,
      `\`build.classScanner\` is \`${tool}\`. With Rollup, Statecraft can add the frame folders only for Tailwind.`,
      "Set `build.classScanner` to `none` in statecraft.yaml. Classes typed in frames are then styled only once a build has seen them."
    );
  }
  const { liveFolder, frameFolders } = prepareLiveFolder(input);
  const prepared = prepareRollup(input, user, frameFolders);
  rmSync(prepared.outDir, { recursive: true, force: true });
  let watcher = null;
  const server = createLiveServer({
    reimport: true,
    input,
    outDir: prepared.outDir,
    liveFolder,
    bundlerVersion: loaded.version,
    peers: () => rollupPeerFiles(prepared.peers, prepared.outDir),
    close: (done) => {
      Promise.resolve(watcher?.close()).then(done, done);
    }
  });
  let started = false;
  let markReady = () => {
  };
  let failFirstBuild = () => {
  };
  const firstBuild = new Promise((resolve, reject) => {
    markReady = resolve;
    failFirstBuild = reject;
  });
  watcher = loaded.rollup.watch({
    ...prepared.options,
    onwarn: user.onwarn,
    watch: {
      ...user.watch ?? {},
      clearScreen: false,
      buildDelay: 0,
      skipWrite: true,
      exclude: [`${prepared.outDir}/**`, "**/node_modules/**"]
    }
  });
  let failed = false;
  watcher.on("event", async (event) => {
    if (event.code === "START") failed = false;
    if (event.code === "BUNDLE_END") {
      try {
        await writeOutput(event.result, prepared.options.output, prepared.outDir);
      } catch (err) {
        failed = true;
        await event.result?.close?.();
        if (!started) {
          await Promise.resolve(watcher?.close()).catch(() => {
          });
          failFirstBuild(rollupError(err));
          return;
        }
        console.error(`Statecraft: the build failed. Frames keep the last good build.
${rollupError(err).detail}`);
        return;
      }
      await event.result?.close?.();
    }
    if (event.code === "ERROR") {
      failed = true;
      await event.result?.close?.();
      if (!started) {
        await Promise.resolve(watcher?.close()).catch(() => {
        });
        failFirstBuild(rollupError(event.error));
        return;
      }
      console.error(`Statecraft: the build failed. Frames keep the last good build.
${rollupError(event.error).detail}`);
    }
    if (event.code === "END" && !failed) {
      started = true;
      server.built();
      markReady();
    }
  });
  await firstBuild;
  await server.listen();
}
async function loadTsup(configRoot) {
  const require2 = createRequire(path.join(configRoot, "package.json"));
  let pkgFile;
  try {
    pkgFile = require2.resolve("tsup/package.json");
  } catch {
    throw new DriverError(
      "tsup is not installed",
      `Could not find the \`tsup\` package from \`${configRoot}\`.`,
      "Install your dependencies, or check `build.bundler` and `build.bundlerRoot` in statecraft.yaml."
    );
  }
  const version = String(JSON.parse(readFileSync(pkgFile, "utf8")).version ?? "0.0.0");
  if (majorOf(version) < 8) {
    throw new DriverError("tsup is too old", `tsup ${version} is installed. Statecraft needs tsup 8 or later.`, TOO_OLD_SUGGESTION);
  }
  const tsupRequire = createRequire(pkgFile);
  const mod = tsupRequire(tsupRequire.resolve("tsup"));
  return { build: mod.build, version, tsupRequire };
}
async function loadTsupConfig(input, tsup, overrides) {
  const file = input.configFile;
  if (!file) {
    throw new DriverError(
      "No bundler config",
      "`build.bundler: tsup` needs the config file to use.",
      "Set `build.bundlerConfig` in statecraft.yaml, for example `tsup.config.ts`. If the options are in package.json under `tsup`, use `package.json`."
    );
  }
  if (!existsSync(file)) {
    throw new DriverError("Bundler config not found", `\`${file}\` does not exist. Check \`build.bundlerConfig\`.`);
  }
  let data;
  if (file.endsWith(".json")) {
    const json = JSON.parse(readFileSync(file, "utf8"));
    data = path.basename(file) === "package.json" ? json.tsup ?? {} : json;
  } else {
    const { bundleRequire } = tsup.tsupRequire("bundle-require");
    mkdirSync(input.scratch, { recursive: true });
    const loaded = await bundleRequire({
      filepath: file,
      getOutputFile: (_file, format) => path.join(input.scratch, `tsup.config.bundled_${Date.now()}.${format === "esm" ? "mjs" : "cjs"}`)
    });
    data = loaded.mod.tsup ?? loaded.mod.default ?? loaded.mod;
  }
  if (typeof data === "function") data = await data(overrides);
  return pickConfig(data ?? {}, input, (c, i) => `${c?.name ?? `entry ${i}`}: ${JSON.stringify(c?.entry ?? null)}`);
}
const isWithin$1 = (p, dir) => p === dir || p.startsWith(`${dir}${path.sep}`);
const escapeRegExp$2 = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const pluginName$1 = (p) => String(p?.name ?? "unnamed");
function frameStyleWrappers(styles2, frameFolders, scratch, scanner, label) {
  if (frameFolders.length === 0 || !scanner || scanner.tool === "none") return styles2;
  if (scanner.tool !== "tailwind4") {
    throw new DriverError(
      `\`${scanner.tool}\` is not supported with ${label}`,
      `\`build.classScanner\` is \`${scanner.tool}\`. With ${label}, Statecraft can add the frame folders only for Tailwind 4.`,
      "Set `build.classScanner` to `none` in statecraft.yaml. Classes typed in frames are then styled only once a build has seen them."
    );
  }
  const dir = path.join(scratch, "frame-styles");
  mkdirSync(dir, { recursive: true });
  return styles2.map((style, i) => {
    if (!path.isAbsolute(style) || !existsSync(style)) return style;
    const wrapper = path.join(dir, `${i}-${path.basename(style)}`);
    const sources = frameFolders.map((f) => `@source ${JSON.stringify(toPosix(f))};`);
    writeFileSync(wrapper, [`@import ${JSON.stringify(toPosix(style))};`, ...sources, ""].join("\n"));
    return wrapper;
  });
}
function tsupPublicDir(user, configRoot) {
  const value = user?.publicDir;
  if (value === true) return path.join(configRoot, "public");
  if (typeof value === "string" && value.trim()) return path.resolve(configRoot, value);
  return null;
}
function publicFolderEsbuildPlugin(publicDir) {
  return {
    name: "statecraft:public-folder",
    setup(build2) {
      build2.onResolve({ filter: /^\// }, (args) => {
        if (args.kind !== "import-rule" && args.kind !== "url-token") return void 0;
        const clean = args.path.replace(/[?#].*$/, "");
        const inPublic = publicDir ? path.join(publicDir, clean) : null;
        const found = inPublic !== null && isWithin$1(inPublic, publicDir) && existsSync(inPublic);
        if (args.kind === "import-rule") return found ? { path: inPublic } : void 0;
        if (!found && existsSync(clean)) return void 0;
        return { path: args.path, external: true };
      });
    }
  };
}
async function prepareTsup(input, user, frameFolders = []) {
  const warnings = [];
  const written = writeEntry(input, frameStyleWrappers(input.styles, frameFolders, input.scratch, input.classScanner, "tsup"));
  if (written.inlineFiles.size > 0) {
    throw new DriverError(
      "Inline sources are not supported with tsup",
      "`build.entrySource`, `build.frameSource` and `build.frameInstallSource` need a bundler that can resolve their imports from the repo root.",
      "Put the code in files in the repo, and use `build.entry`, `build.frame` or `build.frameInstall`."
    );
  }
  const live = frameFolders.length > 0;
  const peers = planPeers(input.configRoot, input.scratch, { live, framework: input.framework });
  if (peers) await writeExplicitFacades(peers, input.configRoot);
  const ownPeers = peers !== null && peers.facades.size > 0;
  const runtimeWarning = ownRuntimeWarning(peers);
  if (runtimeWarning) warn(runtimeWarning);
  const external = [
    .../* @__PURE__ */ new Set([
      ...input.externals,
      ...input.framework === "react" ? REACT_SHIM_EXTERNALS : [],
      ...ownPeers ? [] : input.fallbackExternals
    ])
  ];
  const entry = { bundle: written.entryFile, "statecraft-prelude": written.preludeFile };
  for (const [spec, file] of peers?.facades ?? []) entry[`peers/${peerFileStem(spec)}`] = file;
  const kept = [];
  const dropped = [];
  for (const p of user.esbuildPlugins ?? []) {
    if (!p) continue;
    if (input.pluginExclude.includes(pluginName$1(p))) dropped.push(pluginName$1(p));
    else kept.push(p);
  }
  setUserPlugins(kept.map(pluginName$1));
  const defines = {};
  for (const [k, v] of input.defines) defines[k] = v;
  const outDir = path.join(input.scratch, "dist");
  const options = {
    ...user,
    config: false,
    entry,
    format: ["esm"],
    outDir,
    splitting: true,
    bundle: true,
    platform: "browser",
    dts: false,
    experimentalDts: void 0,
    sourcemap: input.sourcemap ?? false,
    clean: true,
    watch: false,
    onSuccess: void 0,
    // Never copy the public folder into the bundle. `publicFolderEsbuildPlugin`
    // still reads it.
    publicDir: false,
    metafile: false,
    legacyOutput: false,
    shims: false,
    cjsInterop: false,
    skipNodeModulesBundle: false,
    outExtension: () => ({ js: ".js" }),
    // tsup leaves out every package in package.json's dependencies. Statecraft
    // bundles them all, except its own externals.
    external,
    noExternal: [new RegExp(`^(?!(?:${external.map(escapeRegExp$2).join("|")})$)`)],
    env: { ...user.env ?? {}, NODE_ENV: "production" },
    define: { ...vueFlagDefaults(input), ...user.define ?? {}, ...defines },
    esbuildPlugins: [
      preludeEsbuildPlugin(written.preludeFile),
      publicFolderEsbuildPlugin(tsupPublicDir(user, input.configRoot)),
      ...esbuildAliasPlugins(resolveAliases(input)),
      ...kept
    ]
  };
  return { options, outDir, peers, kept: kept.map(pluginName$1), dropped, warnings };
}
function preludeEsbuildPlugin(preludeFile) {
  const paths = preludePaths(preludeFile);
  return {
    name: "statecraft:prelude",
    setup(build2) {
      build2.onResolve({ filter: /statecraft-prelude\.js$/ }, (args) => {
        const resolved = path.resolve(args.resolveDir, args.path);
        return paths.has(resolved) ? { path: preludeFile, sideEffects: true } : void 0;
      });
    }
  };
}
function tsupPeerFiles(peers, outDir) {
  const out = {};
  for (const spec of peers?.facades.keys() ?? []) {
    const rel = `peers/${peerFileStem(spec)}.js`;
    if (existsSync(path.join(outDir, rel))) out[spec] = rel;
  }
  return out;
}
function collectCss(outDir) {
  const target2 = path.join(outDir, "bundle.css");
  const others = existsSync(outDir) ? readdirSync(outDir).filter((n) => n.endsWith(".css") && n !== "bundle.css") : [];
  if (others.length === 0) return existsSync(target2);
  const parts = [existsSync(target2) ? readFileSync(target2, "utf8") : "", ...others.map((n) => readFileSync(path.join(outDir, n), "utf8"))];
  writeFileSync(target2, parts.filter(Boolean).join("\n"));
  return true;
}
async function runTsup(tsup, options) {
  try {
    await tsup.build(options);
  } catch (err) {
    const e = err;
    const errors = e?.errors ?? [];
    const text = errors.length ? errors.slice(0, 5).map((x) => `${x.location?.file ? `${x.location.file}:${x.location.line}: ` : ""}${x.text}`).join("\n") : String(e?.message ?? e);
    throw new DriverError(
      "tsup build failed",
      text,
      "If an esbuild plugin in your config is only needed for the published package, add its name to `build.pluginFilter.exclude` in statecraft.yaml."
    );
  }
}
const OVERRIDES = { format: ["esm"], watch: false };
async function buildWithTsup(input) {
  process.chdir(input.configRoot);
  process.env.NODE_ENV = "production";
  const tsup = await loadTsup(input.configRoot);
  const user = await loadTsupConfig(input, tsup, OVERRIDES);
  const prepared = await prepareTsup(input, user);
  rmSync(prepared.outDir, { recursive: true, force: true });
  await runTsup(tsup, prepared.options);
  if (!existsSync(path.join(prepared.outDir, "bundle.js"))) {
    throw new DriverError("Bundle output missing", `tsup finished but did not write ${path.join(prepared.outDir, "bundle.js")}.`);
  }
  const warnings = [...prepared.warnings];
  if (!collectCss(prepared.outDir)) {
    warnings.push({
      code: "no_stylesheet",
      message: "The bundle has no separate stylesheet. CSS that tsup injects with JavaScript (`injectStyle`) still works in frames. If your components need a global stylesheet, list it in `build.styles` in statecraft.yaml."
    });
  }
  const notes = [`Used ${prepared.kept.length} esbuild plugin${prepared.kept.length === 1 ? "" : "s"} from your tsup config: ${prepared.kept.join(", ") || "none"}.`];
  if (prepared.dropped.length > 0) {
    notes.push(`Left out ${prepared.dropped.length} plugin${prepared.dropped.length === 1 ? "" : "s"} listed in build.pluginFilter.exclude: ${prepared.dropped.join(", ")}.`);
  }
  return {
    ok: true,
    bundler: "tsup",
    bundlerVersion: tsup.version,
    configFile: input.configFile ?? null,
    peers: tsupPeerFiles(prepared.peers, prepared.outDir),
    styles: input.styles.map((s) => path.isAbsolute(s) ? path.relative(input.repoRoot, s) : s),
    droppedPlugins: prepared.dropped,
    notes,
    warnings
  };
}
async function serveWithTsup(input) {
  process.chdir(input.configRoot);
  process.env.NODE_ENV = "production";
  const tsup = await loadTsup(input.configRoot);
  const user = await loadTsupConfig(input, tsup, { ...OVERRIDES, watch: true });
  const { liveFolder, frameFolders } = prepareLiveFolder(input);
  const prepared = await prepareTsup(input, user, frameFolders);
  const options = { ...prepared.options, clean: false, silent: true };
  rmSync(prepared.outDir, { recursive: true, force: true });
  let watcher = null;
  let frameChanged = () => {
  };
  const server = createLiveServer({
    reimport: true,
    onFrame: () => frameChanged(),
    input,
    outDir: prepared.outDir,
    liveFolder,
    bundlerVersion: tsup.version,
    peers: () => tsupPeerFiles(prepared.peers, prepared.outDir),
    close: (done) => {
      Promise.resolve(watcher?.close()).then(done, done);
    }
  });
  let running = null;
  let again = false;
  const rebuild = async () => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        try {
          await runTsup(tsup, options);
          collectCss(prepared.outDir);
          server.built();
        } catch (err) {
          console.error(`Statecraft: the build failed. Frames keep the last good build.
${err.detail ?? err}`);
        }
      } while (again);
    })();
    try {
      await running;
    } finally {
      running = null;
    }
  };
  await runTsup(tsup, options);
  collectCss(prepared.outDir);
  server.built();
  const generated = path.join(input.configRoot, ".statecraft-");
  const ignored = (p) => {
    const abs = path.resolve(p);
    if (isWithin$1(abs, liveFolder) || liveFolder.startsWith(`${abs}${path.sep}`)) return false;
    if (/[\\/](node_modules|\.git)([\\/]|$)/.test(abs)) return true;
    return abs.startsWith(generated) || isWithin$1(abs, prepared.outDir);
  };
  const { watch: watch2 } = tsup.tsupRequire("chokidar");
  watcher = watch2([input.configRoot, ...frameFolders], { ignoreInitial: true, ignored });
  let timer = null;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void rebuild(), 5);
  };
  watcher.on("all", schedule);
  frameChanged = schedule;
  await server.listen();
}
async function loadTsdown(configRoot) {
  const require2 = createRequire(path.join(configRoot, "package.json"));
  let pkgFile;
  try {
    pkgFile = require2.resolve("tsdown/package.json");
  } catch {
    throw new DriverError(
      "tsdown is not installed",
      `Could not find the \`tsdown\` package from \`${configRoot}\`.`,
      "Install your dependencies, or check `build.bundler` and `build.bundlerRoot` in statecraft.yaml."
    );
  }
  const version = String(JSON.parse(readFileSync(pkgFile, "utf8")).version ?? "0.0.0");
  const entry = createRequire(pkgFile).resolve("tsdown");
  const mod = await import(pathToFileURL(entry).href);
  if (typeof mod.build !== "function") {
    throw new DriverError("This tsdown version is not supported", `tsdown ${version} has no \`build\` function.`);
  }
  return { build: mod.build, version };
}
async function loadTsdownConfig(input, watch2) {
  const file = input.configFile;
  if (!file) {
    throw new DriverError(
      "No bundler config",
      "`build.bundler: tsdown` needs the config file to use.",
      "Set `build.bundlerConfig` in statecraft.yaml, for example `tsdown.config.ts`. If the options are in package.json under `tsdown`, use `package.json`."
    );
  }
  if (!existsSync(file)) {
    throw new DriverError("Bundler config not found", `\`${file}\` does not exist. Check \`build.bundlerConfig\`.`);
  }
  let data;
  if (file.endsWith(".json")) {
    const json = JSON.parse(readFileSync(file, "utf8"));
    data = path.basename(file) === "package.json" ? json.tsdown ?? {} : json;
  } else {
    if (/\.[cm]?ts$/.test(file) && !process.features.typescript) {
      throw new DriverError(
        "Node is too old for tsdown",
        `Node ${process.versions.node} cannot load TypeScript files such as \`${path.basename(file)}\`. tsdown needs Node 22.18 or later.`,
        'Build with Node 22.18 or later. Set it in the `node:` block of statecraft.yaml, for example `node: { version: "22.18.0" }`.'
      );
    }
    try {
      const mod = await import(pathToFileURL(file).href);
      data = mod.default ?? mod;
    } catch (err) {
      throw new DriverError(
        "Could not load the tsdown config",
        `${err?.message ?? err}`,
        "Node loads the config by removing its types. A config that uses TypeScript-only syntax, such as `enum`, cannot be loaded this way."
      );
    }
  }
  if (typeof data === "function") data = await data({}, { ci: false, watch: watch2 });
  return pickConfig(data ?? {}, input, (c, i) => `${c?.name ?? `config ${i}`}: ${JSON.stringify(c?.entry ?? null)}`);
}
const escapeRegExp$1 = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const pluginName = (p) => String(p?.name ?? "unnamed");
async function flattenPlugins(option) {
  const value = await option;
  if (!value) return [];
  if (Array.isArray(value)) return (await Promise.all(value.map(flattenPlugins))).flat();
  return [value];
}
function hooksWarning(hooks) {
  if (!hooks) return null;
  const names = typeof hooks === "object" ? Object.keys(hooks) : [];
  if (typeof hooks !== "function" && names.length === 0) return null;
  const which = names.length > 0 ? names.map((n) => `\`${n}\``).join(", ") : "the `hooks` function";
  return {
    code: "tsdown_hooks_not_run",
    message: `Statecraft did not run these hooks from your tsdown config: ${which}. Hooks are for the published package. They can need files from the \`copy\` step, which Statecraft also leaves out.`
  };
}
async function prepareTsdown(input, user, frameFolders = []) {
  const warnings = [];
  const written = writeEntry(input, frameStyleWrappers(input.styles, frameFolders, input.scratch, input.classScanner, "tsdown"));
  const live = frameFolders.length > 0;
  const peers = planPeers(input.configRoot, input.scratch, { live, framework: input.framework });
  if (peers) await writeExplicitFacades(peers, input.configRoot);
  const ownPeers = peers !== null && peers.facades.size > 0;
  const runtimeWarning = ownRuntimeWarning(peers);
  if (runtimeWarning) warn(runtimeWarning);
  const external = [
    .../* @__PURE__ */ new Set([
      ...input.externals,
      ...input.framework === "react" ? REACT_SHIM_EXTERNALS : [],
      ...ownPeers ? [] : input.fallbackExternals
    ])
  ];
  const entry = { bundle: written.entryFile, "statecraft-prelude": written.preludeFile };
  for (const [spec, file] of peers?.facades ?? []) entry[`peers/${peerFileStem(spec)}`] = file;
  const kept = [];
  const dropped = [];
  for (const p of await flattenPlugins(user.plugins)) {
    if (input.pluginExclude.includes(pluginName(p))) dropped.push(pluginName(p));
    else kept.push(p);
  }
  setUserPlugins(kept.map(pluginName));
  const inlineFiles = written.inlineFiles;
  const inlineSources = {
    name: "statecraft:inline-sources",
    resolveId(source, importer) {
      if (!importer || !inlineFiles.has(importer) || !source.startsWith(".")) return null;
      return this.resolve(path.resolve(input.repoRoot, source), importer, { skipSelf: true });
    }
  };
  const defines = {};
  for (const [k, v] of input.defines) defines[k] = v;
  const userOutput = user.outputOptions;
  const outDir = path.join(input.scratch, "dist");
  const {
    workspace: _workspace,
    external: _external,
    noExternal: _noExternal,
    format: _format,
    hooks,
    ...rest
  } = user;
  const hooksLeftOut = hooksWarning(hooks);
  if (hooksLeftOut) warn(hooksLeftOut);
  const options = {
    ...rest,
    config: false,
    cwd: input.configRoot,
    alias: { ...rest.alias ?? {}, ...Object.fromEntries(resolveAliases(input).map((a) => [a.name, a.target])) },
    entry,
    format: "esm",
    platform: "browser",
    outDir,
    unbundle: false,
    dts: false,
    unused: false,
    publint: false,
    attw: false,
    exports: false,
    report: false,
    exe: false,
    devtools: false,
    copy: void 0,
    hooks: void 0,
    onSuccess: void 0,
    watch: false,
    clean: true,
    hash: false,
    fixedExtension: false,
    outExtensions: () => ({ js: ".js" }),
    sourcemap: input.sourcemap ?? false,
    // tsdown leaves out every package in package.json's dependencies and
    // peerDependencies. Statecraft bundles them all, except its own externals.
    deps: {
      neverBundle: external,
      alwaysBundle: [new RegExp(`^(?!(?:${external.map(escapeRegExp$1).join("|")})$)`)]
    },
    env: { ...user.env ?? {}, NODE_ENV: "production" },
    define: { ...vueFlagDefaults(input), ...user.define ?? {}, ...defines },
    // One stylesheet, as a file, named for the bundle.
    css: user.css === false ? false : { ...user.css ?? {}, fileName: "bundle.css", splitting: false, inject: false },
    plugins: [
      nodeImportsPlugin(input.scratch, input.repoRoot),
      packageExportsPlugin(input.scratch, input.repoRoot, written.entryFile),
      preludeSideEffectsPlugin(written.preludeFile),
      inlineSources,
      ...kept
    ],
    outputOptions: async (opts, format, context) => {
      const base = typeof userOutput === "function" ? await userOutput(opts, format, context) ?? opts : { ...opts, ...userOutput ?? {} };
      return {
        ...base,
        entryFileNames: "[name].js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: (asset) => {
          const names = asset?.names ?? (asset?.name ? [asset.name] : []);
          return names.includes("bundle.css") ? "bundle.css" : "assets/[name]-[hash][extname]";
        }
      };
    }
  };
  return { options, outDir, peers, kept: kept.map(pluginName), dropped, warnings };
}
function peerFiles(peers, outDir) {
  const out = {};
  for (const spec of peers?.facades.keys() ?? []) {
    const rel = `peers/${peerFileStem(spec)}.js`;
    if (existsSync(path.join(outDir, rel))) out[spec] = rel;
  }
  return out;
}
function tsdownFailure(err, userPlugins2) {
  const e = err;
  const errors = Array.isArray(e?.errors) ? e.errors : [];
  const text = errors.length ? errors.slice(0, 5).map((x) => String(x?.message ?? x)).join("\n\n") : String(e?.message ?? e);
  const tagged = [...String(e?.message ?? "").matchAll(/\[plugin ([^\]\s]+)\]/g)].map((m) => m[1]);
  const named = [e?.plugin, ...errors.map((x) => x?.plugin), ...tagged];
  const plugin = named.find((n) => typeof n === "string" && userPlugins2.includes(n));
  if (!plugin) return new DriverError("tsdown build failed", text);
  return new DriverError(
    `The \`${plugin}\` plugin failed`,
    text,
    `If this plugin is only needed for the published package, add \`${plugin}\` to \`build.pluginFilter.exclude\` in statecraft.yaml.`
  );
}
async function runTsdown(tsdown, options, userPlugins2) {
  try {
    await tsdown.build(options);
  } catch (err) {
    throw tsdownFailure(err, userPlugins2);
  }
}
async function buildWithTsdown(input) {
  process.chdir(input.configRoot);
  process.env.NODE_ENV = "production";
  const tsdown = await loadTsdown(input.configRoot);
  const user = await loadTsdownConfig(input, false);
  const prepared = await prepareTsdown(input, user);
  rmSync(prepared.outDir, { recursive: true, force: true });
  await runTsdown(tsdown, { ...prepared.options, logLevel: "warn" }, prepared.kept);
  if (!existsSync(path.join(prepared.outDir, "bundle.js"))) {
    throw new DriverError("Bundle output missing", `tsdown finished but did not write ${path.join(prepared.outDir, "bundle.js")}.`);
  }
  const warnings = [...prepared.warnings];
  if (!existsSync(path.join(prepared.outDir, "bundle.css")) && input.styles.length > 0) {
    warnings.push({
      code: "no_stylesheet",
      message: "The bundle has no stylesheet, although `build.styles` lists one. tsdown handles CSS only with the `@tsdown/css` package installed, and leaves it out when the config sets `css: false`."
    });
  }
  const notes = [`Used ${prepared.kept.length} plugin${prepared.kept.length === 1 ? "" : "s"} from your tsdown config: ${prepared.kept.join(", ") || "none"}.`];
  if (prepared.dropped.length > 0) {
    notes.push(`Left out ${prepared.dropped.length} plugin${prepared.dropped.length === 1 ? "" : "s"} listed in build.pluginFilter.exclude: ${prepared.dropped.join(", ")}.`);
  }
  return {
    ok: true,
    bundler: "tsdown",
    bundlerVersion: tsdown.version,
    configFile: input.configFile ?? null,
    peers: peerFiles(prepared.peers, prepared.outDir),
    styles: input.styles.map((s) => path.isAbsolute(s) ? path.relative(input.repoRoot, s) : s),
    droppedPlugins: prepared.dropped,
    notes,
    warnings
  };
}
const isWithin = (p, dir) => p === dir || p.startsWith(`${dir}${path.sep}`);
async function serveWithTsdown(input) {
  process.chdir(input.configRoot);
  process.env.NODE_ENV = "production";
  const tsdown = await loadTsdown(input.configRoot);
  const user = await loadTsdownConfig(input, true);
  const { liveFolder, frameFolders } = prepareLiveFolder(input);
  const prepared = await prepareTsdown(input, user, frameFolders);
  const options = { ...prepared.options, clean: false, logLevel: "error" };
  rmSync(prepared.outDir, { recursive: true, force: true });
  const watchers = [];
  let frameChanged = () => {
  };
  const server = createLiveServer({
    reimport: true,
    onFrame: () => frameChanged(),
    input,
    outDir: prepared.outDir,
    liveFolder,
    bundlerVersion: tsdown.version,
    peers: () => peerFiles(prepared.peers, prepared.outDir),
    close: (done) => {
      for (const w of watchers) w.close();
      done();
    }
  });
  let running = null;
  let again = false;
  const rebuild = async () => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        try {
          await runTsdown(tsdown, options, prepared.kept);
          server.built();
        } catch (err) {
          console.error(`Statecraft: the build failed. Frames keep the last good build.
${err.detail ?? err}`);
        }
      } while (again);
    })();
    try {
      await running;
    } finally {
      running = null;
    }
  };
  await runTsdown(tsdown, options, prepared.kept);
  server.built();
  const root = realPath(input.configRoot);
  const live = realPath(liveFolder);
  const out = realPath(prepared.outDir);
  const generated = path.join(root, ".statecraft-");
  const ignored = (abs) => {
    if (isWithin(abs, live)) return false;
    if (/[\\/](node_modules|\.git)([\\/]|$)/.test(abs)) return true;
    return abs.startsWith(generated) || isWithin(abs, out);
  };
  let timer = null;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void rebuild(), 5);
  };
  frameChanged = schedule;
  const changed = (dir) => (_event, name) => {
    if (name && ignored(path.join(dir, name.toString()))) return;
    schedule();
  };
  const dirs = new Set(frameFolders.map(realPath));
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const abs = path.join(root, entry.name);
    if (entry.isDirectory() && !ignored(abs) && !isWithin(live, abs)) dirs.add(abs);
    else if (entry.isDirectory() && isWithin(live, abs)) dirs.add(live);
  }
  watchers.push(watch(root, changed(root)));
  for (const dir of dirs) {
    if (existsSync(dir)) watchers.push(watch(dir, { recursive: true }, changed(dir)));
  }
  await server.listen();
}
async function serveWithWebpack(input, kind) {
  process.chdir(input.configRoot);
  process.env.NODE_ENV = "production";
  const bundler = await loadBundler(kind, input.configRoot);
  const loaded = await loadUserConfig(input, bundler);
  const user = loaded.config;
  const { liveFolder, frameFolders } = prepareLiveFolder(input);
  globalThis.__statecraftFrameSources = (code, file) => addFrameSources(code, file, {
    folders: frameFolders,
    scratch: input.scratch,
    scanner: input.classScanner,
    styles: input.styles
  });
  mkdirSync(input.scratch, { recursive: true });
  const loaderFile = path.join(input.scratch, "statecraft-frame-sources-loader.cjs");
  writeFileSync(
    loaderFile,
    [
      "// Generated by Statecraft: adds the frame folders to the Tailwind sources.",
      "module.exports = function (code) {",
      "  const out = globalThis.__statecraftFrameSources(code, this.resourcePath);",
      "  return out === null ? code : out;",
      "};",
      ""
    ].join("\n")
  );
  const panda = input.classScanner?.tool === "panda" ? await startPandaFrames(input.classScanner, input.configRoot, input.scratch, frameFolders) : null;
  const entryInput = panda ? { ...input, styles: [...input.styles, panda.cssFile] } : input;
  const prepared = prepareConfig(
    entryInput,
    user,
    bundler,
    [...loaded.extraRules ?? [], { test: STYLESHEET, enforce: "pre", use: [{ loader: loaderFile }] }],
    loaded.entryLayer,
    { hot: true }
  );
  const { config, outDir } = prepared;
  config.optimization = { ...config.optimization, minimize: false };
  const Hot = bundler.create?.HotModuleReplacementPlugin ?? bundler.mod?.HotModuleReplacementPlugin;
  if (typeof Hot !== "function") {
    throw new DriverError(
      "No hot module replacement",
      `${bundler.kind} ${bundler.version} has no \`HotModuleReplacementPlugin\`, which live frames need.`
    );
  }
  const hotPlugin = new Hot();
  config.plugins = [...config.plugins ?? [], hotPlugin];
  for (const plugin of config.plugins) unhashCssNames(plugin);
  const unocss = input.classScanner?.tool === "unocss";
  const scan = unocss ? frameScanModule(input.scratch, frameFolders) : null;
  const scanOutput = `${FRAME_SCAN_ENTRY}.js`;
  if (scan) {
    config.entry = { ...config.entry, [FRAME_SCAN_ENTRY]: scan.file };
    const filename = config.output.filename;
    config.output.filename = (pathData, info) => pathData?.chunk?.name === FRAME_SCAN_ENTRY ? scanOutput : typeof filename === "function" ? filename(pathData, info) : filename;
  }
  let watching = null;
  let unoChecked = false;
  let unoMissing = false;
  const server = createLiveServer({
    input,
    outDir,
    liveFolder,
    bundlerVersion: bundler.version,
    peers: () => peerFiles$1(prepared.peers, outDir),
    close: (done) => {
      scan?.close();
      panda?.close();
      if (watching) watching.close(done);
      else done();
    },
    ignoredJs: (rel) => rel === scanOutput || HOT_UPDATE.test(rel)
  });
  let started = false;
  let markReady = () => {
  };
  let failFirstBuild = () => {
  };
  const firstBuild = new Promise((resolve, reject) => {
    markReady = resolve;
    failFirstBuild = reject;
  });
  const watchOptions = {
    ...user.watchOptions ?? {},
    aggregateTimeout: 5,
    ignored: watchIgnored(user.watchOptions?.ignored, [
      liveFolder,
      ...scan ? [path.dirname(scan.file)] : [],
      ...panda ? [path.dirname(panda.cssFile)] : []
    ])
  };
  const watch2 = () => watching = bundler.create(config).watch(watchOptions, onBuild);
  const onBuild = (err, stats) => {
    if (hotUnsupported(err, stats)) {
      console.error("Statecraft: this bundler cannot send hot updates as ES modules. Frames reload when code changes.");
      config.plugins = config.plugins.filter((p) => p !== hotPlugin);
      config.cache = cacheWithoutHot(config.cache);
      if (config.experiments?.cache !== void 0) {
        config.experiments = { ...config.experiments, cache: cacheWithoutHot(config.experiments.cache) };
      }
      watching.close(() => watch2());
      return;
    }
    if (err || stats.hasErrors()) {
      const e = err ?? buildErrors(bundler, stats, {
        scratch: realPath(input.scratch),
        repoRoot: realPath(input.repoRoot),
        externals: user.externals
      });
      if (!started) {
        scan?.close();
        panda?.close();
        if (watching) watching.close(() => failFirstBuild(e));
        else failFirstBuild(e);
        return;
      }
      console.error(`Statecraft: the build failed. Frames keep the last good build.
${e.message ?? e}`);
      return;
    }
    writeBundleCss(stats, outDir, loaded.cssUrlPrefixes);
    if (unocss && !unoChecked) {
      unoChecked = true;
      unoMissing = !loadsUnocss(stats);
    }
    started = true;
    server.built();
    markReady();
  };
  watch2();
  await firstBuild;
  if (unoMissing) {
    throw new DriverError(
      "No UnoCSS stylesheet",
      "`build.classScanner` is `unocss`, but the build has no module from UnoCSS's plugin.",
      "Check that the bundler config loads UnoCSS's webpack or Rspack plugin and that `build.styles` lists `uno.css` in statecraft.yaml."
    );
  }
  await server.listen();
}
const HASH = /[.-]?\[(?:contenthash|chunkhash|fullhash|hash)(?::\d+)?\]/g;
function unhashCssNames(plugin) {
  const options = plugin?.options;
  if (!options || typeof options !== "object") return;
  for (const key of ["filename", "chunkFilename"]) {
    const name = options[key];
    if (typeof name !== "string" || !name.endsWith(".css")) continue;
    const named = /\[(?:name|id)\]/.test(name);
    options[key] = named ? name.replace(HASH, "") : name.replace(/\[(?:contenthash|chunkhash|fullhash|hash)(?::\d+)?\]/, "[id]").replace(HASH, "");
  }
}
function hotUnsupported(err, stats) {
  const errors = [err, ...stats?.compilation?.errors ?? []].filter(Boolean);
  return errors.some((e) => /HMR is not implemented for module chunk format/.test(String(e?.message ?? e)));
}
const HOT_UPDATE = /\.hot-update\./;
function loadsUnocss(stats) {
  const modules = stats?.compilation?.modules;
  if (!modules) return true;
  for (const m of modules) {
    const id = String(m?.resource ?? m?.identifier?.() ?? "");
    if (id.includes("__uno")) return true;
  }
  return false;
}
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function watchIgnored(user, keep) {
  const kept = Array.isArray(keep) ? keep : [keep];
  const live = kept.flatMap((f) => [f, realPath(f)]).map((p) => escapeRegExp(p.split(path.sep).join("/")));
  const ours = `^(?!(?:${live.join("|")})(?:/|$)).*/\\.statecraft[^/]*(?:/|$)|/node_modules/`;
  if (user instanceof RegExp) return new RegExp(`${ours}|${user.source}`);
  const globs = typeof user === "string" ? [user] : Array.isArray(user) ? user.filter((x) => typeof x === "string") : [];
  return new RegExp([ours, ...globs.map(globToPattern)].join("|"));
}
function globToPattern(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      out += ".*";
      i++;
      if (glob[i + 1] === "/") i++;
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else out += escapeRegExp(c);
  }
  return out;
}
const REPO_WRITE_REPORT_MAX = 10;
const IGNORED_SEGMENTS = /* @__PURE__ */ new Set([
  ".git",
  "node_modules",
  ".nuxt",
  ".astro",
  ".next",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".parcel-cache"
]);
const VITE_TEMP_CONFIG = /\.timestamp-\d+-[0-9a-f]+\.[cm]?js$/i;
function realDir(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}
function resolveThroughExistingParent(target2) {
  const abs = path.resolve(target2);
  const parts = [];
  let cur = abs;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    parts.unshift(path.basename(cur));
    cur = parent;
  }
  const base = realDir(cur);
  return parts.length > 0 ? path.join(base, ...parts) : base;
}
function gitTopLevel(dir) {
  try {
    const out = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    return out ? realDir(out) : null;
  } catch {
    return null;
  }
}
function pathString(target2) {
  if (typeof target2 === "string") return target2;
  if (Buffer.isBuffer(target2)) return target2.toString("utf8");
  if (target2 instanceof URL) {
    try {
      return fileURLToPath(target2);
    } catch {
      return null;
    }
  }
  return null;
}
function repoRelativeWritePathResolved(target2, realTop, realScratch) {
  const raw = pathString(target2);
  if (!raw) return null;
  if (VITE_TEMP_CONFIG.test(path.basename(raw))) return null;
  const resolved = resolveThroughExistingParent(raw);
  if (resolved === realScratch || resolved.startsWith(`${realScratch}${path.sep}`)) return null;
  const rel = path.relative(realTop, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const segments = rel.split(/[\\/]/);
  if (segments.some((s) => IGNORED_SEGMENTS.has(s) || s.startsWith(".statecraft"))) {
    return null;
  }
  return segments.join("/");
}
function isWriteOpenFlags(flags) {
  if (typeof flags === "string") return /[wa+]/.test(flags);
  if (typeof flags === "number") {
    const mask = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND;
    return (flags & mask) !== 0;
  }
  return false;
}
function devServerRepoWriteWarning(paths, plugins = []) {
  const sorted = [...new Set(paths)].sort();
  if (sorted.length === 0) return null;
  const named = sorted.slice(0, REPO_WRITE_REPORT_MAX);
  const more = sorted.length - named.length;
  const list = more > 0 ? `${named.join(", ")}, +${more} more` : named.join(", ");
  const which = plugins.length === 0 ? "If that plugin is only needed by the app, add its name to `build.pluginFilter.exclude` in statecraft.yaml." : `The dev server ran these plugins from your config: ${plugins.join(", ")}. Add the one that wrote the files to \`build.pluginFilter.exclude\` in statecraft.yaml.`;
  return {
    code: "repo_modified_by_dev_server",
    message: `The dev server wrote ${sorted.length} path(s) into your repo: ${list}. Statecraft writes only to its own build folder, so one of the repo's plugins wrote them. ${which}`
  };
}
function watchServeRepoWrites(input, onLiveWarning) {
  const topLevel = gitTopLevel(input.repoRoot) ?? realDir(input.repoRoot);
  const scratch = resolveThroughExistingParent(input.scratch);
  const written = /* @__PURE__ */ new Set();
  let live = false;
  let lastReportedKey = "";
  let timer = null;
  let stopped = false;
  const survivingPaths = () => [...written].filter((rel) => orig.existsSync.call(fs, path.join(topLevel, rel))).sort();
  const flushLive = () => {
    timer = null;
    if (stopped) return;
    const active = survivingPaths();
    const key = active.join("\0");
    if (active.length === 0 || key === lastReportedKey) return;
    lastReportedKey = key;
    const warning = devServerRepoWriteWarning(active, userPluginNames() ?? []);
    if (warning) onLiveWarning(warning);
  };
  const note = (target2) => {
    if (stopped) return;
    const rel = repoRelativeWritePathResolved(target2, topLevel, scratch);
    if (!rel || written.has(rel)) return;
    written.add(rel);
    if (live) {
      if (timer) clearTimeout(timer);
      timer = setTimeout(flushLive, 150);
    }
  };
  const orig = {
    existsSync: fs.existsSync,
    writeFileSync: fs.writeFileSync,
    writeFile: fs.writeFile,
    appendFileSync: fs.appendFileSync,
    appendFile: fs.appendFile,
    copyFileSync: fs.copyFileSync,
    copyFile: fs.copyFile,
    cpSync: fs.cpSync,
    cp: fs.cp,
    renameSync: fs.renameSync,
    rename: fs.rename,
    createWriteStream: fs.createWriteStream,
    openSync: fs.openSync,
    open: fs.open,
    pWriteFile: fsPromises.writeFile,
    pAppendFile: fsPromises.appendFile,
    pCopyFile: fsPromises.copyFile,
    pCp: fsPromises.cp,
    pRename: fsPromises.rename,
    pOpen: fsPromises.open
  };
  fs.writeFileSync = ((file, ...rest) => {
    note(file);
    return orig.writeFileSync.call(fs, file, ...rest);
  });
  fs.writeFile = ((file, ...rest) => {
    note(file);
    return orig.writeFile.call(fs, file, ...rest);
  });
  fs.appendFileSync = ((file, ...rest) => {
    note(file);
    return orig.appendFileSync.call(fs, file, ...rest);
  });
  fs.appendFile = ((file, ...rest) => {
    note(file);
    return orig.appendFile.call(fs, file, ...rest);
  });
  fs.copyFileSync = ((src, dest, ...rest) => {
    note(dest);
    return orig.copyFileSync.call(fs, src, dest, ...rest);
  });
  fs.copyFile = ((src, dest, ...rest) => {
    note(dest);
    return orig.copyFile.call(fs, src, dest, ...rest);
  });
  fs.cpSync = ((src, dest, ...rest) => {
    note(dest);
    return orig.cpSync.call(fs, src, dest, ...rest);
  });
  fs.cp = ((src, dest, ...rest) => {
    note(dest);
    return orig.cp.call(fs, src, dest, ...rest);
  });
  fs.renameSync = ((oldPath, newPath) => {
    note(newPath);
    return orig.renameSync.call(fs, oldPath, newPath);
  });
  fs.rename = ((oldPath, newPath, ...rest) => {
    note(newPath);
    return orig.rename.call(fs, oldPath, newPath, ...rest);
  });
  fs.createWriteStream = ((file, ...rest) => {
    note(file);
    return orig.createWriteStream.call(fs, file, ...rest);
  });
  fs.openSync = ((file, flags, ...rest) => {
    if (isWriteOpenFlags(flags)) note(file);
    return orig.openSync.call(fs, file, flags, ...rest);
  });
  fs.open = ((file, flags, ...rest) => {
    if (typeof flags !== "function" && isWriteOpenFlags(flags)) note(file);
    return orig.open.call(fs, file, flags, ...rest);
  });
  fsPromises.writeFile = ((file, ...rest) => {
    note(file);
    return orig.pWriteFile.call(fsPromises, file, ...rest);
  });
  fsPromises.appendFile = ((file, ...rest) => {
    note(file);
    return orig.pAppendFile.call(fsPromises, file, ...rest);
  });
  fsPromises.copyFile = ((src, dest, ...rest) => {
    note(dest);
    return orig.pCopyFile.call(fsPromises, src, dest, ...rest);
  });
  fsPromises.cp = ((src, dest, ...rest) => {
    note(dest);
    return orig.pCp.call(fsPromises, src, dest, ...rest);
  });
  fsPromises.rename = ((oldPath, newPath) => {
    note(newPath);
    return orig.pRename.call(fsPromises, oldPath, newPath);
  });
  fsPromises.open = ((file, flags, ...rest) => {
    if (isWriteOpenFlags(flags)) note(file);
    return orig.pOpen.call(fsPromises, file, flags, ...rest);
  });
  syncBuiltinESMExports();
  return {
    paths() {
      return survivingPaths();
    },
    absolutePaths() {
      return [...written].sort().map((rel) => path.join(topLevel, rel));
    },
    takeInitialWarning(plugins) {
      live = true;
      const active = survivingPaths();
      lastReportedKey = active.join("\0");
      return devServerRepoWriteWarning(active, plugins ?? userPluginNames() ?? []);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      fs.writeFileSync = orig.writeFileSync;
      fs.writeFile = orig.writeFile;
      fs.appendFileSync = orig.appendFileSync;
      fs.appendFile = orig.appendFile;
      fs.copyFileSync = orig.copyFileSync;
      fs.copyFile = orig.copyFile;
      fs.cpSync = orig.cpSync;
      fs.cp = orig.cp;
      fs.renameSync = orig.renameSync;
      fs.rename = orig.rename;
      fs.createWriteStream = orig.createWriteStream;
      fs.openSync = orig.openSync;
      fs.open = orig.open;
      fsPromises.writeFile = orig.pWriteFile;
      fsPromises.appendFile = orig.pAppendFile;
      fsPromises.copyFile = orig.pCopyFile;
      fsPromises.cp = orig.pCp;
      fsPromises.rename = orig.pRename;
      fsPromises.open = orig.pOpen;
      syncBuiltinESMExports();
    }
  };
}
const LEFT_OVER = [
  { pattern: /@import\s*(?:url\(\s*)?["']?tailwindcss(?:\/[^"')\s;]*)?["']?/, shown: '@import "tailwindcss"' },
  { pattern: /@tailwind\s+[a-z]/, shown: "@tailwind" },
  { pattern: /@theme\b/, shown: "@theme" }
];
function unprocessedTailwind(css) {
  return LEFT_OVER.filter((r) => r.pattern.test(css)).map((r) => r.shown);
}
function tailwindAdvice(bundler) {
  if (bundler === "tsdown") {
    return "tsdown runs PostCSS only when its config sets `css: { transformer: 'postcss' }`. Without that, the Tailwind plugin in `postcss.config` does not run. Check that the tsdown config sets it.";
  }
  return "Check that the bundler config adds Tailwind: its Vite plugin, or its PostCSS plugin in `postcss.config`. For an Astro app, set `build.bundler: astro` in statecraft.yaml.";
}
function tailwindWarning(outDir, bundler) {
  const file = path.join(outDir, "bundle.css");
  if (!existsSync(file)) return null;
  const found = unprocessedTailwind(readFileSync(file, "utf8"));
  if (found.length === 0) return null;
  return {
    code: "tailwind_not_run",
    message: `The bundle's stylesheet still contains ${found.map((f) => `\`${f}\``).join(" and ")}, so Tailwind did not run and Tailwind classes have no styles. ` + tailwindAdvice(bundler)
  };
}
const OWN_FILE = (() => {
  try {
    return fileURLToPath(import.meta.url);
  } catch {
    return "";
  }
})();
function bundlerCommand(bundler, serve, input) {
  switch (bundler) {
    case "webpack":
      return ["webpack", "--mode", "production"];
    case "rspack":
      return ["rspack", "build", "--mode", "production"];
    case "rsbuild":
      return ["rsbuild", "build"];
    case "nextjs":
      return ["next", "build"];
    case "vite":
      return serve ? ["vite", "--mode", "development"] : ["vite", "build", "--mode", "production"];
    case "nuxt":
      return serve ? ["nuxt", "dev"] : ["nuxt", "build"];
    case "astro":
      return serve ? ["astro", "dev"] : ["astro", "build"];
    case "rollup": {
      const config = input.configFile ? path.relative(input.configRoot, input.configFile) : "rollup.config.mjs";
      return ["rollup", "-c", config, ...serve ? ["--watch"] : []];
    }
    case "tsup":
      return ["tsup", ...serve ? ["--watch"] : []];
    case "tsdown":
      return ["tsdown", ...serve ? ["--watch"] : []];
  }
}
function binPath(configRoot, bin) {
  let dir = path.resolve(configRoot);
  for (; ; ) {
    const candidate = path.join(dir, "node_modules", ".bin", bin);
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return path.join(path.resolve(configRoot), "node_modules", ".bin", bin);
    dir = parent;
  }
}
function setCommandLine(command, extra, configRoot, repoRoot) {
  const [bin, ...rest] = command;
  const args = [process.execPath, binPath(configRoot, bin), ...rest, ...extra];
  const root = realRoot(repoRoot);
  const reads = /* @__PURE__ */ new Map();
  let recording = true;
  const record = () => {
    if (!recording) return;
    const read = readerOf(new Error().stack ?? "", root);
    if (read) reads.set(`${read.file}:${read.line}`, read);
  };
  process.argv = new Proxy(args, {
    get(target2, key, receiver) {
      record();
      return Reflect.get(target2, key, receiver);
    }
  });
  return {
    shown: [...command, ...extra].join(" "),
    stop() {
      recording = false;
      process.argv = [...args];
      return [...reads.values()];
    }
  };
}
function readerOf(stack, root) {
  for (const line of stack.split("\n").slice(1)) {
    const m = line.match(/\(?((?:file:\/\/)?\/[^()]*?):(\d+):\d+\)?\s*$/);
    if (!m) continue;
    const file = m[1].startsWith("file://") ? safePath(m[1]) : m[1];
    if (!file || file === OWN_FILE || file.startsWith("node:")) continue;
    const copy = path.basename(file).match(/^(.+)\.timestamp-\d+-[0-9a-f]+\.mjs$/);
    if (copy) return { file: copy[1], line: null };
    if (file.split(path.sep).includes("node_modules")) return null;
    const real2 = realRoot(file);
    if (real2 !== root && !real2.startsWith(`${root}${path.sep}`)) return null;
    return { file: path.relative(root, real2), line: Number(m[2]) };
  }
  return null;
}
function commandLineWarning(reads, shown) {
  if (reads.length === 0) return null;
  const byFile = /* @__PURE__ */ new Map();
  for (const r of reads) {
    const lines = byFile.get(r.file) ?? [];
    if (r.line && !lines.includes(r.line)) lines.push(r.line);
    byFile.set(r.file, lines);
  }
  const places = [...byFile].slice(0, 3).map(([file, lines]) => {
    const sorted = lines.sort((a, b) => a - b).slice(0, 4);
    if (sorted.length === 0) return `\`${file}\``;
    if (sorted.length === 1) return `\`${file}\` line ${sorted[0]}`;
    return `\`${file}\` lines ${sorted.slice(0, -1).join(", ")} and ${sorted[sorted.length - 1]}`;
  });
  const where = places.length > 1 ? `${places.slice(0, -1).join(", ")} and ${places[places.length - 1]}` : places[0];
  return {
    code: "config_reads_command_line",
    message: `${where} ${byFile.size === 1 ? "reads" : "read"} the command line. Statecraft runs the config as \`${shown}\`. If the config needs other arguments, add them with \`build.bundlerArgs\` in statecraft.yaml.`
  };
}
function safePath(url) {
  try {
    return fileURLToPath(url);
  } catch {
    return "";
  }
}
function realRoot(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}
const RESULT_PREFIX = "STATECRAFT_BUILD_RESULT ";
let commandLine = null;
let serveRepoWrites = null;
function withArgvNote(suggestion) {
  const warning = commandLine ? commandLineWarning(commandLine.stop(), commandLine.shown) : null;
  if (!warning) return suggestion;
  return suggestion ? `${suggestion}

${warning.message}` : warning.message;
}
async function main() {
  const inputPath = process.argv[2];
  const mode = process.argv[3];
  const input = withRealFolders(JSON.parse(readFileSync(inputPath ?? 0, "utf8")));
  styles = input.styles ?? [];
  console.log = console.error;
  console.info = console.error;
  const bundler = input.bundler;
  const serve = mode === "serve";
  commandLine = setCommandLine(
    bundlerCommand(mode === EXCLUDED_SETTINGS_MODE ? "vite" : bundler, serve, input),
    input.bundlerArgs ?? [],
    input.configRoot,
    input.repoRoot
  );
  if (mode === EXCLUDED_SETTINGS_MODE) return printExcludedSettings(input);
  if (serve) {
    let serverReady = false;
    const earlyStdinStop = () => {
      if (!serverReady) process.exit(0);
    };
    process.stdin.on("end", earlyStdinStop);
    process.stdin.resume();
    serveRepoWrites = watchServeRepoWrites(input, (warning2) => {
      process.stdout.write(`
${SERVE_WARNING_PREFIX}${JSON.stringify(warning2)}
`);
    });
    registerServeReadyHook(() => {
      serverReady = true;
      process.stdin.off("end", earlyStdinStop);
      const extra = [];
      const argvWarning2 = commandLine ? commandLineWarning(commandLine.stop(), commandLine.shown) : null;
      if (argvWarning2) extra.push(argvWarning2);
      const repoWriteWarning = serveRepoWrites?.takeInitialWarning();
      if (repoWriteWarning) extra.push(repoWriteWarning);
      return extra;
    });
    if (bundler === "vite") await serveWithVite(input);
    else if (bundler === "rollup") await serveWithRollup(input);
    else if (bundler === "tsup") await serveWithTsup(input);
    else if (bundler === "tsdown") await serveWithTsdown(input);
    else if (bundler === "nuxt") await serveWithNuxt(input);
    else if (bundler === "astro") await serveWithAstro(input);
    else await serveWithWebpack(input, bundler);
    return new Promise(() => {
    });
  }
  checkClassScanner(input.classScanner, input.styles);
  const buildWrites = watchServeRepoWrites(input, () => {
  });
  let result;
  try {
    result = await build(input, bundler);
  } finally {
    buildWrites.stop();
  }
  result.repoWrites = buildWrites.absolutePaths();
  const argvWarning = commandLineWarning(commandLine.stop(), commandLine.shown);
  if (argvWarning) result.warnings.push(argvWarning);
  result.notes.push(...classScannerNotes(input.classScanner));
  const warning = tailwindWarning(path.join(input.scratch, "dist"), bundler);
  if (warning) result.warnings.push(warning);
  return result;
}
async function build(input, bundler) {
  rmSync(path.join(input.scratch, PACKAGE_EXPORTS_FILE), { force: true });
  switch (bundler) {
    case "vite":
      return buildWithVite(input);
    case "rollup":
      return buildWithRollup(input);
    case "tsup":
      return buildWithTsup(input);
    case "tsdown":
      return buildWithTsdown(input);
    case "nuxt":
      return buildWithNuxt(input);
    case "astro":
      return buildWithAstro(input);
    case "webpack":
    case "rspack":
    case "rsbuild":
    case "nextjs":
      return buildWithWebpack(input, bundler);
    default:
      throw new DriverError("Unsupported bundler", `\`${bundler}\` is not supported yet.`);
  }
}
let styles = [];
function emit(result, code) {
  process.stdout.write(`
${RESULT_PREFIX}${JSON.stringify(result)}
`, () => process.exit(code));
}
main().then(
  (result) => {
    if (result.ok) {
      result.warnings.unshift(...takeWarnings());
      result.plugins ??= userPluginNames();
    }
    emit(result, 0);
  },
  (err) => {
    const repoWriteWarning = serveRepoWrites?.takeInitialWarning();
    serveRepoWrites?.stop();
    if (repoWriteWarning) warn(repoWriteWarning);
    if (!(err instanceof DriverError)) console.error(err?.stack ?? String(err));
    emit(failureResult(err, { styles, withNote: withArgvNote }), 1);
  }
);
