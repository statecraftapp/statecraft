// Pure-Node ESM offline code generator for `backend/_generated/*`.
// Runs in <50 ms on Node 22.13+ without requiring TypeScript stripping or any external binary.

import fs from 'node:fs';
import path from 'node:path';

const EXCLUDED_ROOT_FILES = new Set([
  'tsconfig.json',
  'backend.config.ts',
  'auth.config.ts',
  'README.md',
]);

function collectBackendModules(backendDir, subDir = '') {
  const dir = subDir ? path.join(backendDir, subDir) : backendDir;
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name.startsWith('.') ||
      entry.name === '_generated' ||
      entry.name === '__tests__'
    ) {
      continue;
    }
    const rel = subDir ? `${subDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...collectBackendModules(backendDir, rel));
    } else if (
      entry.isFile() &&
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.d.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !(subDir === '' && EXCLUDED_ROOT_FILES.has(entry.name))
    ) {
      out.push(rel.slice(0, -3));
    }
  }
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function identForModule(modPath) {
  return modPath.replace(/[^a-zA-Z0-9_]/g, '_');
}

export function generateBackendBindings(repoRoot) {
  const backendDir = path.join(repoRoot, 'backend');
  const genDir = path.join(backendDir, '_generated');
  fs.mkdirSync(genDir, { recursive: true });

  const modules = collectBackendModules(backendDir);

  const typeImports = modules
    .map((m) => `import type * as ${identForModule(m)} from "../${m}.js";`)
    .join('\n');
  const modEntries = modules
    .map((m) => {
      const key = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(m) ? m : JSON.stringify(m);
      return `  ${key}: typeof ${identForModule(m)};`;
    })
    .join('\n');

  const apiDts = `/* eslint-disable */
/**
 * Generated \`api\` utility for the MIT Statecraft backend runtime.
 * Regenerate via \`node scripts/local/codegen.mjs\`.
 */

${typeImports}

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "../../server/runtime/server.js";

declare const fullApi: ApiFromModules<{
${modEntries}
}>;

export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: Record<string, any>;
`;

  const apiJs = `/* eslint-disable */
import { anyApi, componentsGeneric } from "../../server/runtime/server.js";

export const api = anyApi;
export const internal = anyApi;
export const components = componentsGeneric();
`;

  const dataModelDts = `/* eslint-disable */
import type {
  DataModelFromSchemaDefinition,
  DocumentByName,
  TableNamesInDataModel,
  SystemTableNames,
} from "../../server/runtime/server.js";
import type { GenericId } from "../../server/runtime/values.js";
import schema from "../schema.js";

export type TableNames = TableNamesInDataModel<DataModel>;

export type Doc<TableName extends TableNames> = DocumentByName<
  DataModel,
  TableName
>;

export type Id<TableName extends TableNames | SystemTableNames> =
  GenericId<TableName>;

export type DataModel = DataModelFromSchemaDefinition<typeof schema>;
`;

  const serverDts = `/* eslint-disable */
import type {
  ActionBuilder,
  HttpActionBuilder,
  MutationBuilder,
  QueryBuilder,
  GenericActionCtx,
  GenericMutationCtx,
  GenericQueryCtx,
  GenericDatabaseReader,
  GenericDatabaseWriter,
} from "../../server/runtime/server.js";
import type { DataModel } from "./dataModel.js";

export declare const query: QueryBuilder<DataModel, "public">;
export declare const internalQuery: QueryBuilder<DataModel, "internal">;
export declare const mutation: MutationBuilder<DataModel, "public">;
export declare const internalMutation: MutationBuilder<DataModel, "internal">;
export declare const action: ActionBuilder<DataModel, "public">;
export declare const internalAction: ActionBuilder<DataModel, "internal">;
export declare const httpAction: HttpActionBuilder;

export type QueryCtx = GenericQueryCtx<DataModel>;
export type MutationCtx = GenericMutationCtx<DataModel>;
export type ActionCtx = GenericActionCtx<DataModel>;
export type DatabaseReader = GenericDatabaseReader<DataModel>;
export type DatabaseWriter = GenericDatabaseWriter<DataModel>;
`;

  const serverJs = `/* eslint-disable */
import {
  actionGeneric,
  httpActionGeneric,
  queryGeneric,
  mutationGeneric,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
} from "../../server/runtime/server.js";

export const query = queryGeneric;
export const internalQuery = internalQueryGeneric;
export const mutation = mutationGeneric;
export const internalMutation = internalMutationGeneric;
export const action = actionGeneric;
export const internalAction = internalActionGeneric;
export const httpAction = httpActionGeneric;
`;

  const runtimeModules = modules.filter(
    (m) => m !== 'schema' && m !== 'http' && m !== 'crons',
  );
  const runtimeImports = runtimeModules
    .map((m) => `import * as ${identForModule(m)} from "../${m}.js";`)
    .join('\n');
  const runtimeMapEntries = runtimeModules
    .map((m) => `  ${JSON.stringify(m)}: ${identForModule(m)},`)
    .join('\n');

  const modulesTs = `/* eslint-disable */
import schema from "../schema.js";
import http from "../http.js";
import crons from "../crons.js";
${runtimeImports}

export { schema, http, crons };

export const backendModules: Record<string, Record<string, unknown>> = {
${runtimeMapEntries}
};
`;

  fs.writeFileSync(path.join(genDir, 'api.d.ts'), apiDts);
  fs.writeFileSync(path.join(genDir, 'api.js'), apiJs);
  fs.writeFileSync(path.join(genDir, 'dataModel.d.ts'), dataModelDts);
  fs.writeFileSync(path.join(genDir, 'server.d.ts'), serverDts);
  fs.writeFileSync(path.join(genDir, 'server.js'), serverJs);
  fs.writeFileSync(path.join(genDir, 'modules.ts'), modulesTs);

  return { moduleCount: modules.length };
}
