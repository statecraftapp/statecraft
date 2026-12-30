// MIT-licensed dual-handle `node:sqlite` (WAL MVCC) execution engine for Statecraft.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import {
  BackendError,
  extractIdTableTag,
  jsonToBackend,
  mintDocumentId,
  normalizeIdForTable,
  tableTagForName,
  type GenericValidator,
} from './values.js';
import {
  getFunctionName,
  type Auth,
  type BaseDatabaseReader,
  type Crons,
  type FilterBuilder,
  type FunctionReference,
  type GenericActionCtx,
  type GenericDatabaseReader,
  type GenericDatabaseWriter,
  type GenericMutationCtx,
  type GenericQueryCtx,
  type HttpRouter,
  type IndexDescriptor,
  type PaginationOptions,
  type PaginationResult,
  type RegisteredFunctionMeta,
  type SchemaDefinition,
  type TableDefinition,
  type UserIdentity,
} from './server.js';
import { LocalStorageManager } from './storage.js';
import { JobScheduler } from './scheduler.js';
import {
  runtimeRateLimitSymbol,
  type RateLimitConfig,
  type RateLimitResult,
  type RateLimitRunner,
} from './rateLimiter.js';

// ---------------------------------------------------------------------------
// FIFO AsyncMutex for serializing `writerDb` top-level transactions
// ---------------------------------------------------------------------------

class AsyncMutex {
  private locked = false;
  private readonly queue: Array<() => void> = [];

  async acquire(): Promise<() => void> {
    if (!this.locked) {
      this.locked = true;
      return () => this.release();
    }
    await new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
    return () => this.release();
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) {
      next();
    } else {
      this.locked = false;
    }
  }
}

// ---------------------------------------------------------------------------
// ReadSet & WriteSet tracking for reactive WebSocket subscriptions
// ---------------------------------------------------------------------------

export interface ReadSet {
  /** Full-table scans (`db.query(table)` without leading `eq` index key, or `'*'` wildcard). */
  readonly tables: Set<string>;
  /** Leading index equality keys (`${table}#${field}=${serializedValue}`). */
  readonly indexKeys: Set<string>;
  /** Exact `${table}:${_id}` pairs touched via `db.get(id)`. */
  readonly docs: Set<string>;
}

export interface WriteSet {
  /** Tables receiving inserts, patches, replaces, or deletes. */
  readonly tables: Set<string>;
  /** Leading index equality keys (`${table}#${field}=${serializedValue}`) from old and new document images. */
  readonly indexKeys: Set<string>;
  /** Exact `${table}:${_id}` pairs inserted, patched, replaced, or deleted. */
  readonly docs: Set<string>;
}

export function createEmptyReadSet(): ReadSet {
  return {
    tables: new Set(),
    indexKeys: new Set(),
    docs: new Set(),
  };
}

export function createEmptyWriteSet(): WriteSet {
  return {
    tables: new Set(),
    indexKeys: new Set(),
    docs: new Set(),
  };
}

export function mergeWriteSetInto(target: WriteSet, source: WriteSet): void {
  for (const t of source.tables) target.tables.add(t);
  for (const k of source.indexKeys) target.indexKeys.add(k);
  for (const d of source.docs) target.docs.add(d);
}

export function readSetIntersectsWriteSet(
  readSet: ReadSet,
  writeSet: WriteSet,
): boolean {
  if (readSet.tables.has('*')) return true;
  for (const t of readSet.tables) {
    if (writeSet.tables.has(t)) return true;
  }
  for (const k of readSet.indexKeys) {
    if (writeSet.indexKeys.has(k)) return true;
  }
  for (const d of readSet.docs) {
    if (writeSet.docs.has(d)) return true;
  }
  return false;
}

export function formatIndexPartitionKey(
  tableName: string,
  fieldPath: string,
  val: unknown,
): string {
  const b = encodeIndexBound(val);
  return `${tableName}#${fieldPath}=${b.tier}:${String(b.sqlVal)}`;
}

// ---------------------------------------------------------------------------
// Native SQLite BLOB Sidecar & 9-Tier Canonical Document Storage Codec
// ---------------------------------------------------------------------------

const INLINE_BYTES_THRESHOLD = 1024;
// v3: split finite numbers into tiers 31 (negative) / 32 (-0) / 33 (+0 and positive),
// and store byte values at indexed paths inline so index keys hold the full value.
const USER_SCHEMA_ENGINE_VERSION = 3;

function sortableI64Hex(val: bigint): string {
  return BigInt.asUintN(64, val ^ (1n << 63n))
    .toString(16)
    .padStart(16, '0');
}

function decodeSortableI64Hex(hex: string): bigint {
  const u = BigInt(`0x${hex}`);
  return BigInt.asIntN(64, u ^ (1n << 63n));
}

/**
 * Encode a document value for SQLite JSONB storage.
 *
 * Byte values of at least `INLINE_BYTES_THRESHOLD` move into the `_doc_blobs`
 * sidecar, except at an indexed field path (`inlinePaths`): there the full hex
 * stays inline so index keys compare whole values rather than a prefix.
 * Field names starting with `$` are rejected, matching Backend, because the
 * codec reserves them for its own type tags.
 */
function encodeValueForSql(
  val: unknown,
  blobs: Uint8Array[],
  inlinePaths?: ReadonlySet<string>,
  path = '',
  forceInline = false,
): unknown {
  const inlineHere = forceInline || (path !== '' && (inlinePaths?.has(path) ?? false));
  if (val === null || val === undefined) return null;
  if (typeof val === 'boolean' || typeof val === 'string') return val;
  if (typeof val === 'bigint') {
    return { $i64: sortableI64Hex(val) };
  }
  if (typeof val === 'number') {
    if (Number.isNaN(val)) return { $f64: 'NaN' };
    if (val === -Infinity) return { $f64: '-Infinity' };
    if (val === Infinity) return { $f64: 'Infinity' };
    if (Object.is(val, -0)) return { $f64: '-0' };
    return val;
  }
  if (val instanceof ArrayBuffer || ArrayBuffer.isView(val)) {
    const u8 =
      val instanceof ArrayBuffer
        ? new Uint8Array(val)
        : new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
    if (!inlineHere && u8.byteLength >= INLINE_BYTES_THRESHOLD) {
      const slot = blobs.length;
      blobs.push(u8);
      const prefixHex = Buffer.from(u8.subarray(0, 64)).toString('hex');
      return { $bytes: prefixHex, $blob: slot };
    }
    return { $bytes: Buffer.from(u8).toString('hex') };
  }
  if (Array.isArray(val)) {
    return val.map((item) =>
      encodeValueForSql(item, blobs, inlinePaths, `${path}[]`, inlineHere),
    );
  }
  if (typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(rec).sort()) {
      if (rec[k] === undefined) continue;
      if (k.startsWith('$')) {
        throw new Error(
          `Field name "${k}" starts with "$", which is reserved and cannot be stored`,
        );
      }
      const childPath = path ? `${path}.${k}` : k;
      out[k] = encodeValueForSql(rec[k], blobs, inlinePaths, childPath, inlineHere);
    }
    return out;
  }
  throw new Error(`Unsupported value in SQLite encoder: ${typeof val}`);
}

function decodeValueFromSql(
  val: unknown,
  blobMap: Map<number, Uint8Array> | null,
): unknown {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    return val.map((item) => decodeValueFromSql(item, blobMap));
  }
  const rec = val as Record<string, unknown>;
  if (typeof rec.$i64 === 'string' && Object.keys(rec).length === 1) {
    return decodeSortableI64Hex(rec.$i64);
  }
  if (typeof rec.$f64 === 'string' && Object.keys(rec).length === 1) {
    if (rec.$f64 === 'NaN') return NaN;
    if (rec.$f64 === '-Infinity') return -Infinity;
    if (rec.$f64 === 'Infinity') return Infinity;
    if (rec.$f64 === '-0') return -0;
  }
  if (typeof rec.$bytes === 'string') {
    if (typeof rec.$blob === 'number') {
      const blob = blobMap?.get(rec.$blob);
      if (!blob) {
        throw new Error(`Missing sidecar BLOB slot ${rec.$blob}`);
      }
      return blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength);
    }
    if (Object.keys(rec).length === 1) {
      const buf = Buffer.from(rec.$bytes, 'hex');
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    }
  }
  // Backward-compatible fallback for rows written with wire `backendToJson` tags (`$integer`, `$float`).
  if (
    ('$integer' in rec || '$float' in rec) &&
    Object.keys(rec).length === 1
  ) {
    return jsonToBackend(rec);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    out[k] = decodeValueFromSql(v, blobMap);
  }
  return out;
}

// ---------------------------------------------------------------------------
// SQLite JSON path & 9-tier expression index helpers
// ---------------------------------------------------------------------------

function quoteSqlIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

function toSqliteJsonPath(fieldPath: string): string {
  const segments = fieldPath.split('.');
  const escaped = segments.map(
    (s) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`,
  );
  return `$.${escaped.join('.')}`;
}

function fieldSqlParts(fieldPath: string): {
  isSystem: boolean;
  jsonPath: string | null;
  tierSql: string | null;
  valueSql: string;
} {
  if (fieldPath === '_id') {
    return { isSystem: true, jsonPath: null, tierSql: null, valueSql: '_id' };
  }
  if (fieldPath === '_creationTime') {
    return { isSystem: true, jsonPath: null, tierSql: null, valueSql: '_creationTime' };
  }
  const jp = toSqliteJsonPath(fieldPath).replace(/'/g, "''");
  // Number tiers follow IEEE-754 total order: -Inf (30) < negative (31) < -0 (32)
  // < +0 and positive (33) < +Inf (34) < NaN (35).
  const tierSql = `(CASE WHEN json_type(doc, '${jp}') IS NULL THEN 0 WHEN json_type(doc, '${jp}') = 'null' THEN 10 WHEN json_type(doc, '${jp}') = 'object' AND json_type(doc, '${jp}."$i64"') = 'text' THEN 20 WHEN json_type(doc, '${jp}') = 'object' AND json_extract(doc, '${jp}."$f64"') = '-Infinity' THEN 30 WHEN json_type(doc, '${jp}') IN ('integer', 'real') AND json_extract(doc, '${jp}') < 0 THEN 31 WHEN json_type(doc, '${jp}') = 'object' AND json_extract(doc, '${jp}."$f64"') = '-0' THEN 32 WHEN json_type(doc, '${jp}') IN ('integer', 'real') THEN 33 WHEN json_type(doc, '${jp}') = 'object' AND json_extract(doc, '${jp}."$f64"') = 'Infinity' THEN 34 WHEN json_type(doc, '${jp}') = 'object' AND json_extract(doc, '${jp}."$f64"') = 'NaN' THEN 35 WHEN json_type(doc, '${jp}') IN ('false', 'true') THEN 40 WHEN json_type(doc, '${jp}') = 'text' THEN 50 WHEN json_type(doc, '${jp}') = 'object' AND json_type(doc, '${jp}."$bytes"') = 'text' THEN 60 WHEN json_type(doc, '${jp}') = 'array' THEN 70 ELSE 80 END)`;
  const valueSql = `(CASE WHEN json_type(doc, '${jp}') IS NULL OR json_type(doc, '${jp}') = 'null' THEN 0 WHEN json_type(doc, '${jp}') = 'object' AND json_type(doc, '${jp}."$i64"') = 'text' THEN json_extract(doc, '${jp}."$i64"') WHEN json_type(doc, '${jp}') = 'object' AND json_type(doc, '${jp}."$f64"') = 'text' THEN 0 WHEN json_type(doc, '${jp}') = 'object' AND json_type(doc, '${jp}."$bytes"') = 'text' THEN json_extract(doc, '${jp}."$bytes"') WHEN json_type(doc, '${jp}') IN ('array', 'object') THEN json(json_extract(doc, '${jp}')) ELSE json_extract(doc, '${jp}') END)`;
  return {
    isSystem: false,
    jsonPath: jp,
    tierSql,
    valueSql,
  };
}

interface EncodedIndexBound {
  tier: number;
  hasValue: boolean;
  sqlVal: SQLInputValue;
}

function encodeIndexBound(val: unknown): EncodedIndexBound {
  if (val === undefined) return { tier: 0, hasValue: false, sqlVal: 0 };
  if (val === null) return { tier: 10, hasValue: false, sqlVal: 0 };
  if (typeof val === 'bigint') {
    return { tier: 20, hasValue: true, sqlVal: sortableI64Hex(val) };
  }
  if (typeof val === 'number') {
    if (val === -Infinity) return { tier: 30, hasValue: false, sqlVal: 0 };
    if (val === Infinity) return { tier: 34, hasValue: false, sqlVal: 0 };
    if (Number.isNaN(val)) return { tier: 35, hasValue: false, sqlVal: 0 };
    if (Object.is(val, -0)) return { tier: 32, hasValue: false, sqlVal: 0 };
    if (val < 0) return { tier: 31, hasValue: true, sqlVal: val };
    return { tier: 33, hasValue: true, sqlVal: val };
  }
  if (typeof val === 'boolean') {
    return { tier: 40, hasValue: true, sqlVal: val ? 1 : 0 };
  }
  if (typeof val === 'string') {
    return { tier: 50, hasValue: true, sqlVal: val };
  }
  if (val instanceof ArrayBuffer || ArrayBuffer.isView(val)) {
    const u8 =
      val instanceof ArrayBuffer
        ? new Uint8Array(val)
        : new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
    // Byte values at indexed paths are always stored inline, so the full hex
    // is the index key.
    return { tier: 60, hasValue: true, sqlVal: Buffer.from(u8).toString('hex') };
  }
  const dummyBlobs: Uint8Array[] = [];
  const encoded = encodeValueForSql(val, dummyBlobs, undefined, '', true);
  if (Array.isArray(val)) {
    return { tier: 70, hasValue: true, sqlVal: JSON.stringify(encoded) };
  }
  return { tier: 80, hasValue: true, sqlVal: JSON.stringify(encoded) };
}

function bindSystemSqlParam(val: unknown): SQLInputValue {
  if (val === null || val === undefined) return 0;
  if (typeof val === 'number' || typeof val === 'bigint' || typeof val === 'string') {
    return val;
  }
  if (typeof val === 'boolean') return val ? 1 : 0;
  return String(val);
}

// ---------------------------------------------------------------------------
// Patch & Deep Undefined Cleanup
// ---------------------------------------------------------------------------

function stripUndefinedDeep(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (
    value === null ||
    typeof value !== 'object' ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value)
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined) continue;
    out[k] = stripUndefinedDeep(v);
  }
  return out;
}

function applyDocumentPatch(
  existing: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...existing };
  delete next._id;
  delete next._creationTime;
  for (const key of Object.keys(patch)) {
    if (key === '_id' || key === '_creationTime') continue;
    const val = patch[key];
    if (val === undefined) {
      delete next[key];
    } else {
      next[key] = stripUndefinedDeep(val);
    }
  }
  return next;
}

// ---------------------------------------------------------------------------
// Filter AST & Backend-Ordered Comparison Semantics
// ---------------------------------------------------------------------------

type FilterExprNode =
  | { kind: 'field'; path: string }
  | { kind: 'op'; op: string; args: unknown[] };

function isFilterExprNode(x: unknown): x is FilterExprNode {
  return (
    typeof x === 'object' &&
    x !== null &&
    '__scFilterNode' in x &&
    (x as { __scFilterNode?: boolean }).__scFilterNode === true
  );
}

function makeFilterNode(node: FilterExprNode): FilterExprNode & { __scFilterNode: true } {
  return { ...node, __scFilterNode: true };
}

function createFilterBuilder(): FilterBuilder<any> {
  return {
    field: (fieldPath: string) => makeFilterNode({ kind: 'field', path: fieldPath }) as any,
    eq: (l, r) => makeFilterNode({ kind: 'op', op: 'eq', args: [l, r] }) as any,
    neq: (l, r) => makeFilterNode({ kind: 'op', op: 'neq', args: [l, r] }) as any,
    lt: (l, r) => makeFilterNode({ kind: 'op', op: 'lt', args: [l, r] }) as any,
    lte: (l, r) => makeFilterNode({ kind: 'op', op: 'lte', args: [l, r] }) as any,
    gt: (l, r) => makeFilterNode({ kind: 'op', op: 'gt', args: [l, r] }) as any,
    gte: (l, r) => makeFilterNode({ kind: 'op', op: 'gte', args: [l, r] }) as any,
    and: (...exprs) => makeFilterNode({ kind: 'op', op: 'and', args: exprs }) as any,
    or: (...exprs) => makeFilterNode({ kind: 'op', op: 'or', args: exprs }) as any,
    not: (x) => makeFilterNode({ kind: 'op', op: 'not', args: [x] }) as any,
    add: (l, r) => makeFilterNode({ kind: 'op', op: 'add', args: [l, r] }) as any,
    sub: (l, r) => makeFilterNode({ kind: 'op', op: 'sub', args: [l, r] }) as any,
    mul: (l, r) => makeFilterNode({ kind: 'op', op: 'mul', args: [l, r] }) as any,
    div: (l, r) => makeFilterNode({ kind: 'op', op: 'div', args: [l, r] }) as any,
    mod: (l, r) => makeFilterNode({ kind: 'op', op: 'mod', args: [l, r] }) as any,
    neg: (x) => makeFilterNode({ kind: 'op', op: 'neg', args: [x] }) as any,
  };
}

function getFieldByPath(doc: Record<string, unknown>, fieldPath: string): unknown {
  if (!fieldPath.includes('.')) return doc[fieldPath];
  let cur: unknown = doc;
  for (const part of fieldPath.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

// Type rank matching Backend total value ordering:
// undefined (0) < null (1) < bigint (2) < number (3) < boolean (4) < string (5) < bytes (6) < array (7) < object (8)
function valueTypeRank(v: unknown): number {
  if (v === undefined) return 0;
  if (v === null) return 1;
  if (typeof v === 'bigint') return 2;
  if (typeof v === 'number') return 3;
  if (typeof v === 'boolean') return 4;
  if (typeof v === 'string') return 5;
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return 6;
  if (Array.isArray(v)) return 7;
  return 8;
}

export function compareBackendValues(a: unknown, b: unknown): number {
  const ra = valueTypeRank(a);
  const rb = valueTypeRank(b);
  if (ra !== rb) return ra - rb;
  switch (ra) {
    case 0:
    case 1:
      return 0;
    case 2:
      return (a as bigint) < (b as bigint) ? -1 : (a as bigint) > (b as bigint) ? 1 : 0;
    case 3: {
      const na = a as number;
      const nb = b as number;
      if (Number.isNaN(na) && Number.isNaN(nb)) return 0;
      if (Number.isNaN(na)) return 1;
      if (Number.isNaN(nb)) return -1;
      if (na === nb) {
        // IEEE-754 total order: -0 sorts before +0 and is a distinct value.
        if (na === 0) {
          const aNeg = Object.is(na, -0);
          const bNeg = Object.is(nb, -0);
          if (aNeg !== bNeg) return aNeg ? -1 : 1;
        }
        return 0;
      }
      return na < nb ? -1 : 1;
    }
    case 4:
      return (a as boolean) === (b as boolean) ? 0 : (a as boolean) ? 1 : -1;
    case 5:
      return (a as string) < (b as string) ? -1 : (a as string) > (b as string) ? 1 : 0;
    case 6: {
      const ua = a instanceof Uint8Array ? a : new Uint8Array(a as ArrayBuffer);
      const ub = b instanceof Uint8Array ? b : new Uint8Array(b as ArrayBuffer);
      const len = Math.min(ua.length, ub.length);
      for (let i = 0; i < len; i++) {
        if (ua[i]! !== ub[i]!) return ua[i]! - ub[i]!;
      }
      return ua.length - ub.length;
    }
    case 7: {
      const aa = a as unknown[];
      const ab = b as unknown[];
      const len = Math.min(aa.length, ab.length);
      for (let i = 0; i < len; i++) {
        const c = compareBackendValues(aa[i], ab[i]);
        if (c !== 0) return c;
      }
      return aa.length - ab.length;
    }
    default: {
      const oa = a as Record<string, unknown>;
      const ob = b as Record<string, unknown>;
      const ka = Object.keys(oa).sort();
      const kb = Object.keys(ob).sort();
      const len = Math.min(ka.length, kb.length);
      for (let i = 0; i < len; i++) {
        if (ka[i]! !== kb[i]!) return ka[i]! < kb[i]! ? -1 : 1;
        const c = compareBackendValues(oa[ka[i]!], ob[kb[i]!]);
        if (c !== 0) return c;
      }
      return ka.length - kb.length;
    }
  }
}

function evalFilterValue(expr: unknown, doc: Record<string, unknown>): unknown {
  if (!isFilterExprNode(expr)) return expr;
  if (expr.kind === 'field') return getFieldByPath(doc, expr.path);
  const { op, args } = expr;
  switch (op) {
    case 'and':
      return args.every((a) => Boolean(evalFilterValue(a, doc)));
    case 'or':
      return args.some((a) => Boolean(evalFilterValue(a, doc)));
    case 'not':
      return !evalFilterValue(args[0], doc);
    case 'eq':
      return compareBackendValues(evalFilterValue(args[0], doc), evalFilterValue(args[1], doc)) === 0;
    case 'neq':
      return compareBackendValues(evalFilterValue(args[0], doc), evalFilterValue(args[1], doc)) !== 0;
    case 'lt':
      return compareBackendValues(evalFilterValue(args[0], doc), evalFilterValue(args[1], doc)) < 0;
    case 'lte':
      return compareBackendValues(evalFilterValue(args[0], doc), evalFilterValue(args[1], doc)) <= 0;
    case 'gt':
      return compareBackendValues(evalFilterValue(args[0], doc), evalFilterValue(args[1], doc)) > 0;
    case 'gte':
      return compareBackendValues(evalFilterValue(args[0], doc), evalFilterValue(args[1], doc)) >= 0;
    case 'add':
      return Number(evalFilterValue(args[0], doc)) + Number(evalFilterValue(args[1], doc));
    case 'sub':
      return Number(evalFilterValue(args[0], doc)) - Number(evalFilterValue(args[1], doc));
    case 'mul':
      return Number(evalFilterValue(args[0], doc)) * Number(evalFilterValue(args[1], doc));
    case 'div':
      return Number(evalFilterValue(args[0], doc)) / Number(evalFilterValue(args[1], doc));
    case 'mod':
      return Number(evalFilterValue(args[0], doc)) % Number(evalFilterValue(args[1], doc));
    case 'neg':
      return -Number(evalFilterValue(args[0], doc));
    default:
      throw new Error(`Unsupported filter op: ${op}`);
  }
}

// ---------------------------------------------------------------------------
// Index Range Recording & SQL Query Compilation
// ---------------------------------------------------------------------------

interface RangeConstraint {
  op: 'eq' | 'gt' | 'gte' | 'lt' | 'lte';
  field: string;
  value: unknown;
}

function collectRangeConstraints(
  rangeFn?: (q: any) => any,
): RangeConstraint[] {
  if (!rangeFn) return [];
  const ops: RangeConstraint[] = [];
  const builder: any = {
    eq(field: string, value: unknown) {
      ops.push({ op: 'eq', field, value });
      return builder;
    },
    gt(field: string, value: unknown) {
      ops.push({ op: 'gt', field, value });
      return builder;
    },
    gte(field: string, value: unknown) {
      ops.push({ op: 'gte', field, value });
      return builder;
    },
    lt(field: string, value: unknown) {
      ops.push({ op: 'lt', field, value });
      return builder;
    },
    lte(field: string, value: unknown) {
      ops.push({ op: 'lte', field, value });
      return builder;
    },
  };
  rangeFn(builder);
  return ops;
}

interface CompiledTableInfo {
  readonly name: string;
  readonly isSystem: boolean;
  readonly isEphemeral: boolean;
  readonly validator?: GenericValidator;
  readonly indexes: Map<string, readonly string[]>;
  readonly leadingIndexFields: ReadonlySet<string>;
  /** Every non-system field path that appears in any index of the table. */
  readonly indexedPaths: ReadonlySet<string>;
}

// ---------------------------------------------------------------------------
// Main `StatecraftSqliteEngine`
// ---------------------------------------------------------------------------

export interface SqliteEngineOptions {
  /** Path to `.sqlite3` file. Omit to allocate an auto-cleaned temp WAL file (for tests). */
  dbPath?: string;
  storageDir?: string;
  signingSecret?: string;
  getPublicBaseUrl?: () => string;
  schema: SchemaDefinition<any>;
  modules?: Record<string, Record<string, unknown>>;
  httpRouter?: HttpRouter;
  crons?: Crons;
  /**
   * User tables stored purely in an in-memory SQLite handle (`:memory:`) so
   * high-frequency ephemeral state (such as cursor/viewport `presence`) incurs
   * zero disk writes or WAL churn while retaining full index and WS reactivity.
   * Defaults to `['presence']`.
   */
  ephemeralTables?: Iterable<string>;
  resolveAuthIdentity?: (bearerToken: string | null) => Promise<UserIdentity | null>;
  onError?: (label: string, err: unknown) => void;
}

interface ActiveMutationFrame {
  readonly writeSet: WriteSet;
  readonly postCommitUnlinks: string[];
  hasScheduledJobs: boolean;
  savepointCounter: number;
}

export class StatecraftSqliteEngine {
  readonly dbPath: string;
  private readonly lockFilePath: string | null;
  private readonly tempDirToClean: string | null;
  readonly writerDb: DatabaseSync;
  readonly readerDb: DatabaseSync;
  readonly ephemeralDb: DatabaseSync;
  readonly storage: LocalStorageManager;
  readonly scheduler: JobScheduler;

  private readonly schemaValidation: boolean;
  private readonly ephemeralTableNames: ReadonlySet<string>;
  private readonly tables = new Map<string, CompiledTableInfo>();
  private readonly tableNameByTag = new Map<string, string>();
  private readonly functions = new Map<string, RegisteredFunctionMeta>();
  private readonly httpRouter?: HttpRouter;
  private readonly resolveAuthIdentityFn?: (
    bearerToken: string | null,
  ) => Promise<UserIdentity | null>;
  private readonly onError?: (label: string, err: unknown) => void;

  private readonly writerMutex = new AsyncMutex();
  private ephemeralDirtyPromise: Promise<void> | null = null;
  private markEphemeralDirtyFn: (() => void) | null = null;
  private readonly commitListeners = new Set<(writeSet: WriteSet) => void>();
  private lastCreationTime = 0;
  private walCheckpointTimer: ReturnType<typeof setInterval> | null = null;
  private presenceSweepTimer: ReturnType<typeof setInterval> | null = null;
  private static readonly STMT_CACHE_MAX = 256;
  private readonly stmtCaches = new Map<DatabaseSync, Map<string, StatementSync>>();
  private closePromise: Promise<void> | null = null;
  private closed = false;

  constructor(opts: SqliteEngineOptions) {
    if (opts.dbPath && opts.dbPath !== ':memory:') {
      this.dbPath = path.resolve(opts.dbPath);
      this.tempDirToClean = null;
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
      this.lockFilePath = `${this.dbPath}.lock`;
      this.acquireProcessLock(this.lockFilePath);
    } else {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'statecraft-sqlite-'));
      this.dbPath = path.join(tmp, 'statecraft.sqlite3');
      this.tempDirToClean = tmp;
      this.lockFilePath = null;
    }

    const storageDir =
      opts.storageDir ??
      path.join(path.dirname(this.dbPath), 'storage');

    this.schemaValidation = opts.schema.schemaValidation;
    this.ephemeralTableNames = new Set(opts.ephemeralTables ?? ['presence']);
    this.httpRouter = opts.httpRouter;
    this.resolveAuthIdentityFn = opts.resolveAuthIdentity;
    this.onError = opts.onError;

    this.ephemeralDb = new DatabaseSync(':memory:');
    this.writerDb = new DatabaseSync(this.dbPath);
    this.writerDb.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA cache_size = -64000;
    `);

    this.storage = new LocalStorageManager({
      storageDir,
      signingSecret: opts.signingSecret ?? 'statecraft-dev-storage-secret',
      getPublicBaseUrl: opts.getPublicBaseUrl ?? (() => 'http://127.0.0.1:6310'),
      nextCreationTime: () => this.nextCreationTime(),
    });
    this.storage.initSchema(this.writerDb);

    this.scheduler = new JobScheduler({
      nextCreationTime: () => this.nextCreationTime(),
      runExclusiveWrite: (fn) => this.runExclusiveRawWrite(fn),
      executeScheduledFunction: async (fnName, args) => {
        const fnMeta = this.functions.get(fnName);
        if (!fnMeta) {
          throw new Error(`Scheduled function "${fnName}" is not registered`);
        }
        if (fnMeta.kind === 'mutation') {
          await this.runMutation(fnName, args, { allowInternal: true });
        } else if (fnMeta.kind === 'action') {
          await this.runAction(fnName, args, { allowInternal: true });
        } else {
          throw new Error(`Cannot schedule a ${fnMeta.kind} ("${fnName}")`);
        }
      },
      onError: opts.onError,
    });
    this.scheduler.initSchema(this.writerDb);

    this.initRateLimitSchema();
    this.initBlobSidecarSchema();
    this.compileSchema(opts.schema);

    // Open dedicated read-only WAL handle AFTER WAL mode and DDL exist.
    this.readerDb = new DatabaseSync(this.dbPath, { readOnly: true });
    this.readerDb.exec(`PRAGMA busy_timeout = 5000;`);
    this.readerDb.exec(`PRAGMA cache_size = -32000;`);

    this.seedMonotonicClock();

    if (opts.modules) {
      this.registerModules(opts.modules);
    }
    if (opts.crons) {
      this.scheduler.startCrons(opts.crons.jobs);
    }
    // Kick scheduler on boot so any overdue or crash-recovered `inProgress -> pending`
    // jobs drain immediately without waiting for a future `runAfter` call.
    this.scheduler.notifyCommitted();

    // Periodic passive WAL checkpoint so long-running team servers bound -wal size.
    this.walCheckpointTimer = setInterval(() => {
      if (this.closed) return;
      void this.runExclusiveRawWrite((db) => {
        try {
          db.exec('PRAGMA wal_checkpoint(PASSIVE);');
        } catch {
          // Best effort
        }
      });
    }, 5 * 60_000);
    this.walCheckpointTimer.unref?.();

    // Periodic TTL sweep for ephemeral `:memory:` `presence` rows left by closed tabs.
    if (this.tables.get('presence')?.isEphemeral) {
      this.presenceSweepTimer = setInterval(() => {
        if (this.closed) return;
        void this.sweepExpiredEphemeralPresence().catch((err) =>
          this.onError?.('presenceSweep', err),
        );
      }, 60_000);
      this.presenceSweepTimer.unref?.();
    }
  }

  private acquireProcessLock(lockPath: string): void {
    const payload = JSON.stringify({ pid: process.pid, startedAt: Date.now() });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.writeFileSync(lockPath, payload, { flag: 'wx' });
        return;
      } catch (err: any) {
        if (err?.code !== 'EEXIST') throw err;
        try {
          const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as {
            pid?: number;
          };
          if (
            typeof raw.pid === 'number' &&
            raw.pid > 0 &&
            raw.pid !== process.pid
          ) {
            try {
              process.kill(raw.pid, 0);
              throw new Error(
                `SQLite database "${this.dbPath}" is already locked by running process ${raw.pid}. Scale single-writer deployments to 1 replica.`,
              );
            } catch (killErr: any) {
              if (killErr?.code !== 'ESRCH') {
                throw killErr;
              }
            }
          }
          fs.unlinkSync(lockPath);
        } catch (innerErr: any) {
          if (
            innerErr instanceof Error &&
            innerErr.message.includes('already locked by running process')
          ) {
            throw innerErr;
          }
          try {
            fs.unlinkSync(lockPath);
          } catch {
            // ignore
          }
        }
      }
    }
    throw new Error(
      `Failed to acquire SQLite process lock "${lockPath}" after 3 attempts.`,
    );
  }

  private initBlobSidecarSchema(): void {
    const ddl = `
      CREATE TABLE IF NOT EXISTS "_doc_blobs" (
        tableName TEXT NOT NULL,
        docId TEXT NOT NULL,
        slot INTEGER NOT NULL,
        data BLOB NOT NULL,
        PRIMARY KEY (tableName, docId, slot)
      ) WITHOUT ROWID;
    `;
    this.writerDb.exec(ddl);
    this.ephemeralDb.exec(ddl);
  }

  private prepareCached(db: DatabaseSync, sql: string): StatementSync {
    let cache = this.stmtCaches.get(db);
    if (!cache) {
      cache = new Map();
      this.stmtCaches.set(db, cache);
    }
    const hit = cache.get(sql);
    if (hit) {
      cache.delete(sql);
      cache.set(sql, hit);
      return hit;
    }
    const stmt = db.prepare(sql);
    if (cache.size >= StatecraftSqliteEngine.STMT_CACHE_MAX) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(sql, stmt);
    return stmt;
  }

  /**
   * Sweep abandoned rows from the ephemeral `:memory:` `presence` table.
   * Defaults to a 5-minute staleness cutoff (`presence` active window is 30–60s).
   *
   * Runs under `writerMutex` in its own `ephemeralDb` transaction, so it can
   * never join (and be rolled back with) an in-flight mutation's transaction,
   * and the commit event is emitted only after the deletes are durable.
   */
  async sweepExpiredEphemeralPresence(
    cutoffMs = Date.now() - 5 * 60_000,
  ): Promise<number> {
    const info = this.tables.get('presence');
    if (!info || !info.isEphemeral || this.closed) return 0;
    const release = await this.writerMutex.acquire();
    let ws: WriteSet | null = null;
    let swept = 0;
    try {
      if (this.closed) return 0;
      const rows = this.prepareCached(
        this.ephemeralDb,
        `SELECT _id FROM "presence" WHERE json_extract(doc, '$."lastSeen"') < ?`,
      ).all(cutoffMs) as Array<{ _id: string }>;
      if (rows.length === 0) return 0;
      const delDoc = this.prepareCached(
        this.ephemeralDb,
        `DELETE FROM "presence" WHERE _id = ?`,
      );
      const delBlobs = this.prepareCached(
        this.ephemeralDb,
        `DELETE FROM "_doc_blobs" WHERE tableName = 'presence' AND docId = ?`,
      );
      const pending = createEmptyWriteSet();
      pending.tables.add('presence');
      this.ephemeralDb.exec('BEGIN');
      try {
        for (const r of rows) {
          const existing = this.getByIdSync(
            this.ephemeralDb,
            'presence',
            r._id,
            false,
          );
          if (existing) this.recordDocIndexKeys(info, existing, pending);
          delDoc.run(r._id);
          delBlobs.run(r._id);
          pending.docs.add(`presence:${r._id}`);
        }
        this.ephemeralDb.exec('COMMIT');
      } catch (err) {
        try {
          this.ephemeralDb.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
      ws = pending;
      swept = rows.length;
    } finally {
      release();
    }
    if (ws) this.emitCommit(ws);
    return swept;
  }

  /** Directory that holds online backups; never follows a symlink. */
  get backupsDir(): string {
    return path.join(path.dirname(this.dbPath), 'backups');
  }

  /**
   * Hot online SQLite backup (`VACUUM INTO`) serialized under `writerMutex`.
   *
   * The destination is always a new file inside `backupsDir`: `fileName` must
   * be a plain file name, existing files are never overwritten or unlinked, and
   * a symlinked backups directory is refused. Returns the absolute path.
   */
  async backupTo(fileName?: string): Promise<string> {
    const name =
      fileName ??
      `statecraft-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite3`;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)) {
      throw new Error(
        'Backup name must be a plain file name (letters, digits, ".", "_" or "-")',
      );
    }
    const dir = this.backupsDir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Backups directory "${dir}" is not a plain directory`);
    }
    const dest = path.join(dir, name);
    const release = await this.writerMutex.acquire();
    try {
      if (fs.existsSync(dest)) {
        throw new Error(`Backup "${name}" already exists`);
      }
      this.writerDb.prepare('VACUUM INTO ?').run(dest);
    } finally {
      release();
    }
    return dest;
  }

  /** Fast `<0.05ms` MVCC session liveness check on `readerDb` for JWT revocation enforcement. */
  isAuthSessionLive(sessionId: string, expectedUserId?: string): boolean {
    if (this.closed || !this.tables.has('authSessions')) return false;
    try {
      const row = this.prepareCached(
        this.readerDb,
        `SELECT json_extract(doc, '$."userId"') AS userId, json_extract(doc, '$."expirationTime"') AS expirationTime FROM "authSessions" WHERE _id = ?`,
      ).get(sessionId) as
        | { userId: unknown; expirationTime: unknown }
        | undefined;
      if (!row) return false;
      if (expectedUserId && row.userId !== expectedUserId) return false;
      if (
        typeof row.expirationTime === 'number' &&
        row.expirationTime <= Date.now()
      ) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private initRateLimitSchema(): void {
    this.writerDb.exec(`
      CREATE TABLE IF NOT EXISTS "_rate_limits" (
        bucket TEXT NOT NULL,
        key TEXT NOT NULL,
        tokens REAL NOT NULL,
        updatedAtMs REAL NOT NULL,
        PRIMARY KEY (bucket, key)
      );
    `);
  }

  private registerTableTag(tableName: string): void {
    const tag = tableTagForName(tableName);
    const existing = this.tableNameByTag.get(tag);
    if (existing && existing !== tableName) {
      throw new Error(
        `Table ID tag collision between "${existing}" and "${tableName}" (${tag})`,
      );
    }
    this.tableNameByTag.set(tag, tableName);
  }

  private compileSchema(schema: SchemaDefinition<any>): void {
    const verRow = this.writerDb
      .prepare('PRAGMA user_version')
      .get() as { user_version?: number } | undefined;
    const needsIndexRebuild = (verRow?.user_version ?? 0) < USER_SCHEMA_ENGINE_VERSION;
    if (needsIndexRebuild) {
      const oldIndexes = this.writerDb
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx!_%' ESCAPE '!' AND name NOT LIKE 'idx!_!_%' ESCAPE '!'`,
        )
        .all() as Array<{ name: string }>;
      for (const idx of oldIndexes) {
        this.writerDb.exec(`DROP INDEX IF EXISTS ${quoteSqlIdent(idx.name)};`);
      }
    }

    // Register system tables
    this.registerTableTag('_storage');
    this.tables.set('_storage', {
      name: '_storage',
      isSystem: true,
      isEphemeral: false,
      indexes: new Map([
        ['by_id', ['_id']],
        ['by_creation_time', ['_creationTime']],
      ]),
      leadingIndexFields: new Set(['_id', '_creationTime']),
      indexedPaths: new Set(),
    });
    this.registerTableTag('_scheduled_functions');
    this.tables.set('_scheduled_functions', {
      name: '_scheduled_functions',
      isSystem: true,
      isEphemeral: false,
      indexes: new Map([
        ['by_id', ['_id']],
        ['by_creation_time', ['_creationTime']],
      ]),
      leadingIndexFields: new Set(['_id', '_creationTime']),
      indexedPaths: new Set(),
    });

    for (const [tableName, tableDef] of Object.entries(
      schema.tables as Record<string, TableDefinition<any, any, any>>,
    )) {
      this.registerTableTag(tableName);
      const isEphemeral = this.ephemeralTableNames.has(tableName);
      const ddlDb = isEphemeral ? this.ephemeralDb : this.writerDb;
      const qTable = quoteSqlIdent(tableName);
      ddlDb.exec(`
        CREATE TABLE IF NOT EXISTS ${qTable} (
          _id TEXT PRIMARY KEY,
          _creationTime REAL NOT NULL,
          doc BLOB NOT NULL
        );
        CREATE INDEX IF NOT EXISTS ${quoteSqlIdent(`idx_${tableName}__by_creation_time`)}
          ON ${qTable} (_creationTime);
      `);

      const indexMap = new Map<string, readonly string[]>();
      indexMap.set('by_id', ['_id']);
      indexMap.set('by_creation_time', ['_creationTime']);
      const leadingFields = new Set<string>();
      const indexedPaths = new Set<string>();

      for (const idx of tableDef.indexes as readonly IndexDescriptor[]) {
        const fields =
          idx.fields[idx.fields.length - 1] === '_creationTime'
            ? [...idx.fields]
            : [...idx.fields, '_creationTime'];
        indexMap.set(idx.indexDescriptor, fields);
        if (fields[0] && fields[0] !== '_creationTime' && fields[0] !== '_id') {
          leadingFields.add(fields[0]);
        }
        for (const f of fields) {
          if (f !== '_creationTime' && f !== '_id') indexedPaths.add(f);
        }

        const exprCols: string[] = [];
        for (const f of fields) {
          const parts = fieldSqlParts(f);
          if (parts.tierSql) exprCols.push(parts.tierSql);
          exprCols.push(parts.valueSql);
        }
        const idxIdent = quoteSqlIdent(
          `idx_${tableName}__${idx.indexDescriptor}`,
        );
        ddlDb.exec(
          `CREATE INDEX IF NOT EXISTS ${idxIdent} ON ${qTable} (${exprCols.join(', ')});`,
        );
      }

      this.tables.set(tableName, {
        name: tableName,
        isSystem: false,
        isEphemeral,
        validator: tableDef.validator,
        indexes: indexMap,
        leadingIndexFields: leadingFields,
        indexedPaths,
      });
    }

    if (needsIndexRebuild) {
      this.writerDb.exec(`PRAGMA user_version = ${USER_SCHEMA_ENGINE_VERSION};`);
    }
  }

  private seedMonotonicClock(): void {
    let maxTs = Date.now();
    for (const t of this.tables.values()) {
      const targetDb = t.isEphemeral ? this.ephemeralDb : this.writerDb;
      const row = targetDb
        .prepare(
          `SELECT MAX(_creationTime) AS m FROM ${quoteSqlIdent(t.name)}`,
        )
        .get() as { m: number | null } | undefined;
      if (row && typeof row.m === 'number' && row.m > maxTs) {
        maxTs = row.m;
      }
    }
    this.lastCreationTime = maxTs;
  }

  nextCreationTime(): number {
    const now = Date.now();
    // Exact binary increment `2^-10` ms (0.0009765625) avoids IEEE-754 float64 rounding drift.
    this.lastCreationTime = Math.max(now, this.lastCreationTime + 1 / 1024);
    return this.lastCreationTime;
  }

  registerModules(modules: Record<string, Record<string, unknown>>): void {
    for (const [modPath, exportsObj] of Object.entries(modules)) {
      if (!exportsObj || typeof exportsObj !== 'object') continue;
      for (const [exportName, exportedVal] of Object.entries(exportsObj)) {
        if (
          exportedVal &&
          typeof exportedVal === 'object' &&
          (exportedVal as RegisteredFunctionMeta).isStatecraftFunction === true
        ) {
          this.functions.set(
            `${modPath}:${exportName}`,
            exportedVal as RegisteredFunctionMeta,
          );
        }
      }
    }
  }

  registerFunction(fnPath: string, fnMeta: RegisteredFunctionMeta): void {
    this.functions.set(fnPath, fnMeta);
  }

  getRegisteredFunction(fnPath: string): RegisteredFunctionMeta | undefined {
    return this.functions.get(fnPath);
  }

  onCommit(listener: (writeSet: WriteSet) => void): () => void {
    this.commitListeners.add(listener);
    return () => {
      this.commitListeners.delete(listener);
    };
  }

  private emitCommit(writeSet: WriteSet): void {
    if (
      writeSet.tables.size === 0 &&
      writeSet.indexKeys.size === 0 &&
      writeSet.docs.size === 0
    ) {
      return;
    }
    for (const listener of this.commitListeners) {
      try {
        listener(writeSet);
      } catch (err) {
        this.onError?.('commitListener', err);
      }
    }
  }

  private recordDocIndexKeys(
    info: CompiledTableInfo,
    docObj: Record<string, unknown>,
    writeSet: WriteSet,
  ): void {
    for (const leadField of info.leadingIndexFields) {
      const v = getFieldByPath(docObj, leadField);
      writeSet.indexKeys.add(formatIndexPartitionKey(info.name, leadField, v));
    }
  }

  private writeDocAndBlobsSync(
    targetDb: DatabaseSync,
    tableName: string,
    docId: string,
    creationTime: number | null,
    docObj: Record<string, unknown>,
    isUpdate: boolean,
  ): void {
    const blobs: Uint8Array[] = [];
    const sqlDoc = encodeValueForSql(
      docObj,
      blobs,
      this.tables.get(tableName)?.indexedPaths,
    );
    const encodedJson = JSON.stringify(sqlDoc);
    if (isUpdate) {
      this.prepareCached(
        targetDb,
        `UPDATE ${quoteSqlIdent(tableName)} SET doc = jsonb(?) WHERE _id = ?`,
      ).run(encodedJson, docId);
      this.prepareCached(
        targetDb,
        `DELETE FROM "_doc_blobs" WHERE tableName = ? AND docId = ?`,
      ).run(tableName, docId);
    } else {
      this.prepareCached(
        targetDb,
        `INSERT INTO ${quoteSqlIdent(tableName)} (_id, _creationTime, doc) VALUES (?, ?, jsonb(?))`,
      ).run(docId, creationTime!, encodedJson);
    }
    if (blobs.length > 0) {
      const insBlob = this.prepareCached(
        targetDb,
        `INSERT INTO "_doc_blobs" (tableName, docId, slot, data) VALUES (?, ?, ?, ?)`,
      );
      for (let slot = 0; slot < blobs.length; slot++) {
        insBlob.run(tableName, docId, slot, blobs[slot]!);
      }
    }
  }

  /**
   * Run `fn` in an exclusive `BEGIN IMMEDIATE` transaction on `writerDb`.
   * `fn` records what it touched in `writeSet`; the set is emitted to commit
   * listeners (reactive subscriptions) after the transaction commits.
   */
  async runExclusiveRawWrite<T>(
    fn: (
      writerDb: DatabaseSync,
      postCommitUnlinks: string[],
      writeSet: WriteSet,
    ) => T,
  ): Promise<T> {
    const release = await this.writerMutex.acquire();
    const unlinks: string[] = [];
    const writeSet = createEmptyWriteSet();
    let committed = false;
    let out: T;
    this.writerDb.exec('BEGIN IMMEDIATE');
    try {
      out = fn(this.writerDb, unlinks, writeSet);
      this.writerDb.exec('COMMIT');
      committed = true;
      for (const file of unlinks) {
        try {
          fs.unlinkSync(file);
        } catch {
          // Best-effort post-commit file removal
        }
      }
    } catch (err) {
      try {
        this.writerDb.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    } finally {
      release();
    }
    if (committed) this.emitCommit(writeSet);
    return out;
  }

  // -------------------------------------------------------------------------
  // Rate Limit Execution (Transactional in Mutations, Exclusive in Actions)
  // -------------------------------------------------------------------------

  private consumeRateLimitSync(
    db: DatabaseSync,
    name: string,
    key: string,
    config: RateLimitConfig,
    count: number,
  ): RateLimitResult {
    const now = Date.now();
    const capacity = config.capacity ?? config.rate;
    const row = this.prepareCached(
      db,
      `SELECT tokens, updatedAtMs FROM "_rate_limits" WHERE bucket = ? AND key = ?`,
    ).get(name, key) as { tokens: number; updatedAtMs: number } | undefined;

    let available = capacity;
    let updatedAtMs = now;

    if (row) {
      if (config.kind === 'fixed window') {
        const windowStart = Math.floor(now / config.period) * config.period;
        if (row.updatedAtMs < windowStart) {
          available = capacity;
          updatedAtMs = windowStart;
        } else {
          available = row.tokens;
          updatedAtMs = row.updatedAtMs;
        }
      } else {
        const elapsed = Math.max(0, now - row.updatedAtMs);
        const refill = (elapsed / config.period) * config.rate;
        available = Math.min(capacity, row.tokens + refill);
        updatedAtMs = now;
      }
    } else if (config.kind === 'fixed window') {
      updatedAtMs = Math.floor(now / config.period) * config.period;
    }

    if (available < count) {
      const deficit = count - available;
      const retryAfter =
        config.kind === 'fixed window'
          ? updatedAtMs + config.period - now
          : Math.ceil((deficit / config.rate) * config.period);
      if (row && config.kind === 'token bucket') {
        this.prepareCached(
          db,
          `UPDATE "_rate_limits" SET tokens = ?, updatedAtMs = ? WHERE bucket = ? AND key = ?`,
        ).run(available, updatedAtMs, name, key);
      }
      return { ok: false, retryAfter: Math.max(1, retryAfter) };
    }

    const remaining = available - count;
    this.prepareCached(
      db,
      `INSERT INTO "_rate_limits" (bucket, key, tokens, updatedAtMs)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(bucket, key) DO UPDATE SET tokens = excluded.tokens, updatedAtMs = excluded.updatedAtMs`,
    ).run(name, key, remaining, updatedAtMs);

    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // Row Hydration & DatabaseReader / DatabaseWriter Construction
  // -------------------------------------------------------------------------

  private loadBlobsForDocs(
    targetDb: DatabaseSync,
    tableName: string,
    docIds: readonly string[],
  ): Map<string, Map<number, Uint8Array>> {
    const out = new Map<string, Map<number, Uint8Array>>();
    if (docIds.length === 0) return out;
    // Chunk below SQLite's bind-parameter limit (999) to avoid N+1 per-row blob queries.
    const CHUNK_SIZE = 500;
    for (let i = 0; i < docIds.length; i += CHUNK_SIZE) {
      const chunk = docIds.slice(i, i + CHUNK_SIZE);
      const rows = (
        chunk.length === 1
          ? this.prepareCached(
              targetDb,
              `SELECT docId, slot, data FROM "_doc_blobs" WHERE tableName = ? AND docId = ?`,
            ).all(tableName, chunk[0]!)
          : targetDb
              .prepare(
                `SELECT docId, slot, data FROM "_doc_blobs" WHERE tableName = ? AND docId IN (${chunk.map(() => '?').join(', ')})`,
              )
              .all(tableName, ...chunk)
      ) as Array<{ docId: string; slot: number; data: Uint8Array }>;
      for (const r of rows) {
        let docMap = out.get(r.docId);
        if (!docMap) {
          docMap = new Map();
          out.set(r.docId, docMap);
        }
        docMap.set(Number(r.slot), r.data);
      }
    }
    return out;
  }

  private hydrateUserRow(
    targetDb: DatabaseSync,
    tableName: string,
    raw: {
      _id: string;
      _creationTime: number;
      docJson: string;
    },
    preloadedBlobMap?: Map<number, Uint8Array> | null,
  ): Record<string, unknown> {
    let blobMap: Map<number, Uint8Array> | null = preloadedBlobMap ?? null;
    if (preloadedBlobMap === undefined && raw.docJson.includes('"$blob"')) {
      const rows = this.prepareCached(
        targetDb,
        `SELECT slot, data FROM "_doc_blobs" WHERE tableName = ? AND docId = ?`,
      ).all(tableName, raw._id) as Array<{ slot: number; data: Uint8Array }>;
      blobMap = new Map();
      for (const r of rows) {
        blobMap.set(Number(r.slot), r.data);
      }
    }
    const rawParsed = JSON.parse(raw.docJson) as Record<string, unknown>;
    const parsed = raw.docJson.includes('"$')
      ? (decodeValueFromSql(rawParsed, blobMap) as Record<string, unknown>)
      : rawParsed;
    parsed._id = raw._id;
    parsed._creationTime = raw._creationTime;
    return parsed;
  }

  private hydrateSystemRow(
    tableName: string,
    raw: Record<string, unknown>,
  ): Record<string, unknown> {
    if (tableName === '_storage') {
      const out: Record<string, unknown> = {
        _id: raw._id,
        _creationTime: raw._creationTime,
        sha256: raw.sha256,
        size: raw.size,
      };
      if (raw.contentType !== null && raw.contentType !== undefined) {
        out.contentType = raw.contentType;
      }
      return out;
    }
    if (tableName === '_scheduled_functions') {
      const stateKind = String(raw.stateKind);
      const state =
        stateKind === 'failed'
          ? { kind: 'failed', error: String(raw.errorText ?? '') }
          : { kind: stateKind };
      const out: Record<string, unknown> = {
        _id: raw._id,
        _creationTime: raw._creationTime,
        name: raw.name,
        args: [jsonToBackend(JSON.parse(String(raw.argsJson ?? '{}')))],
        scheduledTime: raw.scheduledTime,
        state,
      };
      if (raw.completedTime !== null && raw.completedTime !== undefined) {
        out.completedTime = raw.completedTime;
      }
      return out;
    }
    throw new Error(`Unknown system table: ${tableName}`);
  }

  private resolveTableForId(
    explicitTable: string | null,
    rawId: string,
    systemOnly: boolean,
  ): CompiledTableInfo {
    const tag = extractIdTableTag(rawId);
    if (!tag) {
      throw new Error(`Invalid document ID "${rawId}"`);
    }
    const tableName = this.tableNameByTag.get(tag);
    if (!tableName) {
      throw new Error(`Document ID "${rawId}" does not match any schema table`);
    }
    if (explicitTable !== null && explicitTable !== tableName) {
      throw new Error(
        `Document ID "${rawId}" belongs to table "${tableName}", expected "${explicitTable}"`,
      );
    }
    const info = this.tables.get(tableName);
    if (!info) {
      throw new Error(`Unknown table "${tableName}"`);
    }
    if (systemOnly && !info.isSystem) {
      throw new Error(
        `Table "${tableName}" is not a system table; use ctx.db instead of ctx.db.system`,
      );
    }
    if (!systemOnly && info.isSystem) {
      throw new Error(
        `Table "${tableName}" is a system table; use ctx.db.system instead of ctx.db`,
      );
    }
    if (normalizeIdForTable(tableName, rawId) === null) {
      throw new Error(`Invalid checksum on document ID "${rawId}"`);
    }
    return info;
  }

  private getByIdSync(
    db: DatabaseSync,
    explicitTable: string | null,
    rawId: string,
    systemOnly: boolean,
    readSet?: ReadSet,
  ): Record<string, unknown> | null {
    const info = this.resolveTableForId(explicitTable, rawId, systemOnly);
    const targetDb = info.isEphemeral ? this.ephemeralDb : db;
    const qTable = quoteSqlIdent(info.name);

    if (info.isSystem) {
      const cols =
        info.name === '_storage'
          ? '_id, _creationTime, sha256, size, contentType'
          : '_id, _creationTime, name, argsJson, scheduledTime, completedTime, stateKind, errorText';
      const row = this.prepareCached(
        targetDb,
        `SELECT ${cols} FROM ${qTable} WHERE _id = ?`,
      ).get(rawId) as Record<string, unknown> | undefined;
      if (readSet) {
        readSet.docs.add(`${info.name}:${rawId}`);
      }
      return row ? this.hydrateSystemRow(info.name, row) : null;
    }

    const row = this.prepareCached(
      targetDb,
      `SELECT _id, _creationTime, json(doc) AS docJson FROM ${qTable} WHERE _id = ?`,
    ).get(rawId) as
      | { _id: string; _creationTime: number; docJson: string }
      | undefined;

    if (readSet) {
      readSet.docs.add(`${info.name}:${rawId}`);
    }
    return row ? this.hydrateUserRow(targetDb, info.name, row) : null;
  }

  private buildQueryChain(
    db: DatabaseSync,
    info: CompiledTableInfo,
    readSet?: ReadSet,
  ): any {
    const targetDb = info.isEphemeral ? this.ephemeralDb : db;
    const waitForCommittedEphemeral = async () => {
      while (info.isEphemeral && db === this.readerDb && this.ephemeralDirtyPromise) {
        await this.ephemeralDirtyPromise;
      }
    };
    let selectedIndexName = 'by_creation_time';
    let rangeConstraints: RangeConstraint[] = [];
    let direction: 'asc' | 'desc' = 'asc';
    const filterPredicates: Array<(q: FilterBuilder<any>) => unknown> = [];

    interface SortKeyComponent {
      kind: 'tier' | 'val';
      field: string;
      exprSql: string;
      isSystem: boolean;
    }

    const compilePlan = () => {
      const indexFields = info.indexes.get(selectedIndexName);
      if (!indexFields) {
        throw new Error(
          `Index "${selectedIndexName}" does not exist on table "${info.name}"`,
        );
      }

      // Validate that `withIndex` constraints address fields of `selectedIndexName` in valid prefix order.
      let maxSeenIdx = 0;
      let sawInequality = false;
      const constraintsByField = new Map<string, RangeConstraint[]>();
      for (const c of rangeConstraints) {
        const pos = indexFields.indexOf(c.field);
        if (pos === -1) {
          throw new Error(
            `Field "${c.field}" is not part of index "${selectedIndexName}" on table "${info.name}" (fields: ${indexFields.join(', ')})`,
          );
        }
        if (pos > maxSeenIdx) {
          if (sawInequality || pos > maxSeenIdx + 1) {
            throw new Error(
              `Out-of-order or skipped prefix field "${c.field}" on index "${selectedIndexName}" of table "${info.name}"`,
            );
          }
          maxSeenIdx = pos;
        } else if (pos < maxSeenIdx) {
          throw new Error(
            `Field "${c.field}" cannot follow "${indexFields[maxSeenIdx]}" on index "${selectedIndexName}" of table "${info.name}"`,
          );
        }
        if (c.op === 'eq') {
          if (sawInequality) {
            throw new Error(
              `Equality constraint on "${c.field}" cannot follow a range bound on index "${selectedIndexName}"`,
            );
          }
        } else {
          sawInequality = true;
        }
        let arr = constraintsByField.get(c.field);
        if (!arr) {
          arr = [];
          constraintsByField.set(c.field, arr);
        }
        arr.push(c);
      }

      // Partition-aware ReadSet recording: a leading equality constraint scopes
      // invalidations to that exact partition key instead of the entire table.
      if (readSet) {
        const leadField = indexFields[0];
        const leadEq =
          leadField !== undefined
            ? rangeConstraints.find(
                (c) => c.op === 'eq' && c.field === leadField,
              )
            : undefined;
        if (leadEq && leadField === '_id') {
          readSet.docs.add(`${info.name}:${String(leadEq.value)}`);
        } else if (
          leadEq &&
          leadField &&
          info.leadingIndexFields.has(leadField)
        ) {
          readSet.indexKeys.add(
            formatIndexPartitionKey(info.name, leadField, leadEq.value),
          );
        } else {
          readSet.tables.add(info.name);
        }
      }

      const whereClauses: string[] = [];
      const sqlParams: SQLInputValue[] = [];
      const eqFields = new Set<string>();
      const pinnedTierFields = new Set<string>();

      for (const [field, fieldOps] of constraintsByField.entries()) {
        const parts = fieldSqlParts(field);
        const eqOp = fieldOps.find((o) => o.op === 'eq');
        if (eqOp) {
          eqFields.add(field);
          pinnedTierFields.add(field);
          if (parts.isSystem) {
            whereClauses.push(`${parts.valueSql} = ?`);
            sqlParams.push(bindSystemSqlParam(eqOp.value));
          } else {
            const b = encodeIndexBound(eqOp.value);
            whereClauses.push(`${parts.tierSql} = ${b.tier}`);
            if (b.hasValue) {
              whereClauses.push(`${parts.valueSql} = ?`);
              sqlParams.push(b.sqlVal);
            }
          }
          continue;
        }

        // Range bounds (`gt`, `gte`, `lt`, `lte`) on `field`
        if (parts.isSystem) {
          for (const c of fieldOps) {
            const sqlOp =
              c.op === 'gt'
                ? '>'
                : c.op === 'gte'
                  ? '>='
                  : c.op === 'lt'
                    ? '<'
                    : '<=';
            whereClauses.push(`${parts.valueSql} ${sqlOp} ?`);
            sqlParams.push(bindSystemSqlParam(c.value));
          }
          continue;
        }

        const lowerOps = fieldOps.filter(
          (o) => o.op === 'gt' || o.op === 'gte',
        );
        const upperOps = fieldOps.filter(
          (o) => o.op === 'lt' || o.op === 'lte',
        );
        const loBound =
          lowerOps.length > 0 ? encodeIndexBound(lowerOps[0]!.value) : null;
        const hiBound =
          upperOps.length > 0 ? encodeIndexBound(upperOps[0]!.value) : null;

        // Fast-path: when both lower and upper bounds fall in the exact same tier
        // (e.g. `gt('turnIndex', 5).lt('turnIndex', 50)`), pin `tierSql = T` directly
        // so SQLite omits `tierSql` from `ORDER BY` and avoids any temp B-tree sort.
        if (loBound && hiBound && loBound.tier === hiBound.tier) {
          pinnedTierFields.add(field);
          whereClauses.push(`${parts.tierSql} = ${loBound.tier}`);
          for (const c of fieldOps) {
            const b = encodeIndexBound(c.value);
            if (!b.hasValue) {
              if (c.op === 'gt' || c.op === 'lt') {
                whereClauses.push('1 = 0');
              }
              continue;
            }
            const sqlOp =
              c.op === 'gt'
                ? '>'
                : c.op === 'gte'
                  ? '>='
                  : c.op === 'lt'
                    ? '<'
                    : '<=';
            whereClauses.push(`${parts.valueSql} ${sqlOp} ?`);
            sqlParams.push(b.sqlVal);
          }
          continue;
        }

        for (const c of fieldOps) {
          const b = encodeIndexBound(c.value);
          const sqlOp =
            c.op === 'gt'
              ? '>'
              : c.op === 'gte'
                ? '>='
                : c.op === 'lt'
                  ? '<'
                  : '<=';
          if (!b.hasValue) {
            if (b.tier === 0 && c.op === 'gte') {
              // Everything is >= undefined
            } else if (b.tier === 0 && c.op === 'lt') {
              whereClauses.push('1 = 0');
            } else {
              if (b.tier === 0 && c.op === 'lte') {
                pinnedTierFields.add(field);
                whereClauses.push(`${parts.tierSql} = 0`);
              } else {
                whereClauses.push(`${parts.tierSql} ${sqlOp} ${b.tier}`);
              }
            }
          } else {
            // Native SQLite row-value tuple inequality uses multi-column B-tree seeks without `OR`.
            whereClauses.push(
              `(${parts.tierSql}, ${parts.valueSql}) ${sqlOp} (${b.tier}, ?)`,
            );
            sqlParams.push(b.sqlVal);
          }
        }
      }

      const dirSql = direction === 'desc' ? 'DESC' : 'ASC';
      const sortKeys: SortKeyComponent[] = [];
      for (const f of indexFields) {
        if (eqFields.has(f)) continue;
        const parts = fieldSqlParts(f);
        if (parts.tierSql && !pinnedTierFields.has(f)) {
          sortKeys.push({
            kind: 'tier',
            field: f,
            exprSql: parts.tierSql,
            isSystem: false,
          });
        }
        sortKeys.push({
          kind: 'val',
          field: f,
          exprSql: parts.valueSql,
          isSystem: parts.isSystem,
        });
      }
      if (sortKeys.length === 0) {
        sortKeys.push({
          kind: 'val',
          field: '_creationTime',
          exprSql: '_creationTime',
          isSystem: true,
        });
      }

      return { whereClauses, sqlParams, sortKeys, dirSql };
    };

    const extractSortCursorTuple = (
      doc: Record<string, unknown>,
      sortKeys: readonly SortKeyComponent[],
    ): Array<number | string> => {
      return sortKeys.map((sk) => {
        const v = getFieldByPath(doc, sk.field);
        if (sk.isSystem) {
          return typeof v === 'number' || typeof v === 'string' ? v : String(v ?? '');
        }
        const b = encodeIndexBound(v);
        if (sk.kind === 'tier') return b.tier;
        return typeof b.sqlVal === 'bigint' ? Number(b.sqlVal) : (b.sqlVal as number | string);
      });
    };

    const compileAndFetch = (
      sqlLimit?: number,
      afterCursorTuple?: ReadonlyArray<number | string>,
    ): {
      rows: Record<string, unknown>[];
      sortKeys: SortKeyComponent[];
    } => {
      const { whereClauses, sqlParams, sortKeys, dirSql } = compilePlan();

      if (afterCursorTuple && afterCursorTuple.length !== sortKeys.length) {
        throw new BackendError({
          code: 'VALIDATION',
          message: 'InvalidCursor: the cursor does not belong to this query',
        });
      }
      if (afterCursorTuple && afterCursorTuple.length === sortKeys.length) {
        const cmpOp = direction === 'desc' ? '<' : '>';
        if (sortKeys.length === 1) {
          whereClauses.push(`${sortKeys[0]!.exprSql} ${cmpOp} ?`);
          sqlParams.push(afterCursorTuple[0]!);
        } else {
          const lhs = sortKeys.map((sk) => sk.exprSql).join(', ');
          const rhs = sortKeys.map(() => '?').join(', ');
          whereClauses.push(`(${lhs}) ${cmpOp} (${rhs})`);
          for (const item of afterCursorTuple) {
            sqlParams.push(item);
          }
        }
      }

      const orderClauses = sortKeys.map((sk) => `${sk.exprSql} ${dirSql}`);
      const qTable = quoteSqlIdent(info.name);
      const selectCols = info.isSystem
        ? info.name === '_storage'
          ? '_id, _creationTime, sha256, size, contentType'
          : '_id, _creationTime, name, argsJson, scheduledTime, completedTime, stateKind, errorText'
        : '_id, _creationTime, json(doc) AS docJson';

      let sql = `SELECT ${selectCols} FROM ${qTable}`;
      if (whereClauses.length > 0) {
        sql += ` WHERE ${whereClauses.join(' AND ')}`;
      }
      sql += ` ORDER BY ${orderClauses.join(', ')}`;

      const canPushLimitToSql =
        sqlLimit !== undefined &&
        Number.isFinite(sqlLimit) &&
        filterPredicates.length === 0;
      if (canPushLimitToSql) {
        sql += ` LIMIT ?`;
        sqlParams.push(Math.max(0, Math.floor(sqlLimit)));
      }

      const compiledAsts = filterPredicates.map((fn) =>
        fn(createFilterBuilder()),
      );

      const stmt = this.prepareCached(targetDb, sql);
      const out: Record<string, unknown>[] = [];

      if (
        filterPredicates.length > 0 &&
        sqlLimit !== undefined &&
        Number.isFinite(sqlLimit)
      ) {
        for (const rawRow of stmt.iterate(...sqlParams) as Iterable<
          Record<string, unknown>
        >) {
          const doc = info.isSystem
            ? this.hydrateSystemRow(info.name, rawRow)
            : this.hydrateUserRow(
                targetDb,
                info.name,
                rawRow as { _id: string; _creationTime: number; docJson: string },
              );
          if (compiledAsts.every((ast) => Boolean(evalFilterValue(ast, doc)))) {
            out.push(doc);
            if (out.length >= sqlLimit) break;
          }
        }
        return { rows: out, sortKeys };
      }

      const rawRows = stmt.all(...sqlParams) as Array<Record<string, unknown>>;
      let preloadedBlobs: Map<string, Map<number, Uint8Array>> | undefined;
      if (!info.isSystem && rawRows.length > 0) {
        const blobDocIds: string[] = [];
        for (const rawRow of rawRows) {
          if ((rawRow as { docJson: string }).docJson.includes('"$blob"')) {
            blobDocIds.push((rawRow as { _id: string })._id);
          }
        }
        if (blobDocIds.length > 0) {
          preloadedBlobs = this.loadBlobsForDocs(targetDb, info.name, blobDocIds);
        }
      }
      for (const rawRow of rawRows) {
        const doc = info.isSystem
          ? this.hydrateSystemRow(info.name, rawRow)
          : this.hydrateUserRow(
              targetDb,
              info.name,
              rawRow as { _id: string; _creationTime: number; docJson: string },
              preloadedBlobs
                ? (preloadedBlobs.get((rawRow as { _id: string })._id) ?? null)
                : undefined,
            );
        if (
          compiledAsts.length === 0 ||
          compiledAsts.every((ast) => Boolean(evalFilterValue(ast, doc)))
        ) {
          out.push(doc);
        }
      }
      return { rows: out, sortKeys };
    };

    const queryObj: any = {
      fullTableScan() {
        return queryObj;
      },
      withIndex(indexName: string, rangeFn?: (q: any) => any) {
        selectedIndexName = indexName;
        rangeConstraints = collectRangeConstraints(rangeFn);
        return queryObj;
      },
      order(ord: 'asc' | 'desc') {
        direction = ord;
        return queryObj;
      },
      filter(predicate: (q: FilterBuilder<any>) => unknown) {
        filterPredicates.push(predicate);
        return queryObj;
      },
      async collect() {
        await waitForCommittedEphemeral();
        return compileAndFetch().rows;
      },
      async take(n: number) {
        if (typeof n !== 'number' || Number.isNaN(n)) {
          throw new Error(`query.take(n) expected a valid number, got ${String(n)}`);
        }
        if (n <= 0) return [];
        await waitForCommittedEphemeral();
        if (!Number.isFinite(n)) {
          return compileAndFetch().rows;
        }
        return compileAndFetch(n).rows;
      },
      async first() {
        await waitForCommittedEphemeral();
        const { rows } = compileAndFetch(1);
        return rows[0] ?? null;
      },
      async unique() {
        await waitForCommittedEphemeral();
        const { rows } = compileAndFetch(2);
        if (rows.length > 1) {
          throw new Error(
            `query.unique() expected at most 1 document on table "${info.name}", found multiple`,
          );
        }
        return rows[0] ?? null;
      },
      async paginate(opts: PaginationOptions): Promise<PaginationResult<any>> {
        await waitForCommittedEphemeral();
        if (opts.cursor === 'sc_ks:end') {
          return { page: [], isDone: true, continueCursor: 'sc_ks:end' };
        }
        let cursorTuple: Array<number | string> | undefined;
        const invalidCursor = () =>
          new BackendError({
            code: 'VALIDATION',
            message: 'InvalidCursor: the pagination cursor is malformed',
          });
        if (opts.cursor && opts.cursor.startsWith('sc_ks:')) {
          const b64 = opts.cursor.slice('sc_ks:'.length);
          let parsed: unknown;
          try {
            parsed = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
          } catch {
            throw invalidCursor();
          }
          if (
            !Array.isArray(parsed) ||
            parsed.length === 0 ||
            !parsed.every(
              (p) =>
                typeof p === 'string' ||
                (typeof p === 'number' && Number.isFinite(p)),
            )
          ) {
            throw invalidCursor();
          }
          cursorTuple = parsed as Array<number | string>;
        } else if (opts.cursor && opts.cursor.startsWith('sc_ofs:')) {
          // Offset cursor minted before keyset pagination (for example, held
          // in a scheduled job's arguments across an upgrade). Offsets cannot
          // be translated into a key position, so the scan restarts once from
          // the beginning and continues with keyset cursors from there.
          cursorTuple = undefined;
        } else if (opts.cursor) {
          throw invalidCursor();
        }
        const limit = Math.max(1, Math.floor(opts.numItems));
        const { rows, sortKeys } = compileAndFetch(limit + 1, cursorTuple);
        const page = rows.slice(0, limit);
        const isDone = rows.length <= limit;
        let continueCursor = 'sc_ks:end';
        if (page.length > 0) {
          const lastTuple = extractSortCursorTuple(
            page[page.length - 1]!,
            sortKeys,
          );
          continueCursor = `sc_ks:${Buffer.from(
            JSON.stringify(lastTuple),
            'utf8',
          ).toString('base64url')}`;
        } else if (opts.cursor) {
          continueCursor = opts.cursor;
        }
        return {
          page,
          isDone,
          continueCursor,
        };
      },
      async *[Symbol.asyncIterator]() {
        await waitForCommittedEphemeral();
        const { rows } = compileAndFetch();
        for (const row of rows) {
          yield row;
        }
      },
    };

    return queryObj;
  }

  private createBaseReader(
    db: DatabaseSync,
    systemOnly: boolean,
    readSet?: ReadSet,
  ): BaseDatabaseReader<any> {
    return {
      get: async (arg1: string, arg2?: string) => {
        const explicitTable = arg2 !== undefined ? arg1 : null;
        const rawId = arg2 !== undefined ? arg2 : arg1;
        if (db === this.readerDb && this.ephemeralDirtyPromise) {
          const tag = extractIdTableTag(rawId);
          const tName = tag ? this.tableNameByTag.get(tag) : undefined;
          if (tName && this.ephemeralTableNames.has(tName)) {
            while (this.ephemeralDirtyPromise) {
              await this.ephemeralDirtyPromise;
            }
          }
        }
        return this.getByIdSync(db, explicitTable, rawId, systemOnly, readSet) as any;
      },
      query: (tableName: string) => {
        const info = this.tables.get(tableName);
        if (!info) {
          throw new Error(`Table "${tableName}" is not defined in schema`);
        }
        if (systemOnly && !info.isSystem) {
          throw new Error(
            `Table "${tableName}" is not a system table; use ctx.db.query`,
          );
        }
        if (!systemOnly && info.isSystem) {
          throw new Error(
            `Table "${tableName}" is a system table; use ctx.db.system.query`,
          );
        }
        return this.buildQueryChain(db, info, readSet);
      },
      normalizeId: (tableName: string, rawId: string) => {
        const info = this.tables.get(tableName);
        if (!info) return null;
        if (systemOnly && !info.isSystem) return null;
        if (!systemOnly && info.isSystem) return null;
        return normalizeIdForTable(tableName, rawId) as any;
      },
    };
  }

  private createDatabaseReader(
    db: DatabaseSync,
    readSet?: ReadSet,
  ): GenericDatabaseReader<any> {
    const userReader = this.createBaseReader(db, false, readSet);
    const systemReader = this.createBaseReader(db, true, readSet);
    return {
      ...userReader,
      system: systemReader,
    };
  }

  private createDatabaseWriter(
    frame: ActiveMutationFrame,
  ): GenericDatabaseWriter<any> {
    const reader = this.createDatabaseReader(this.writerDb);
    return {
      ...reader,
      insert: async (tableName: string, rawValue: Record<string, unknown>) => {
        const info = this.tables.get(tableName);
        if (!info || info.isSystem) {
          throw new Error(`Cannot insert into unknown or system table "${tableName}"`);
        }
        const cleaned = (stripUndefinedDeep(rawValue) ?? {}) as Record<
          string,
          unknown
        >;
        delete cleaned._id;
        delete cleaned._creationTime;

        if (this.schemaValidation && info.validator) {
          info.validator.validate(cleaned, tableName);
        }
        const id = mintDocumentId(tableName);
        const creationTime = this.nextCreationTime();

        const targetDb = info.isEphemeral ? this.ephemeralDb : this.writerDb;
        if (info.isEphemeral) this.markEphemeralDirtyFn?.();
        this.writeDocAndBlobsSync(
          targetDb,
          tableName,
          id,
          creationTime,
          cleaned,
          false,
        );

        frame.writeSet.tables.add(tableName);
        frame.writeSet.docs.add(`${tableName}:${id}`);
        this.recordDocIndexKeys(info, cleaned, frame.writeSet);
        return id as any;
      },

      patch: async (arg1: any, arg2: any, arg3?: any) => {
        const explicitTable = arg3 !== undefined ? String(arg1) : null;
        const rawId = arg3 !== undefined ? String(arg2) : String(arg1);
        const partial = (arg3 !== undefined ? arg3 : arg2) as Record<
          string,
          unknown
        >;

        const info = this.resolveTableForId(explicitTable, rawId, false);
        const existing = this.getByIdSync(
          this.writerDb,
          info.name,
          rawId,
          false,
        );
        if (!existing) {
          throw new Error(
            `Patch on nonexistent document ID "${rawId}" in table "${info.name}"`,
          );
        }

        const merged = applyDocumentPatch(existing, partial);
        if (this.schemaValidation && info.validator) {
          info.validator.validate(merged, info.name);
        }
        const targetDb = info.isEphemeral ? this.ephemeralDb : this.writerDb;
        if (info.isEphemeral) this.markEphemeralDirtyFn?.();
        this.writeDocAndBlobsSync(
          targetDb,
          info.name,
          rawId,
          null,
          merged,
          true,
        );

        frame.writeSet.tables.add(info.name);
        frame.writeSet.docs.add(`${info.name}:${rawId}`);
        this.recordDocIndexKeys(info, existing, frame.writeSet);
        this.recordDocIndexKeys(info, merged, frame.writeSet);
      },

      replace: async (arg1: any, arg2: any, arg3?: any) => {
        const explicitTable = arg3 !== undefined ? String(arg1) : null;
        const rawId = arg3 !== undefined ? String(arg2) : String(arg1);
        const replacement = (arg3 !== undefined ? arg3 : arg2) as Record<
          string,
          unknown
        >;

        const info = this.resolveTableForId(explicitTable, rawId, false);
        const existing = this.getByIdSync(
          this.writerDb,
          info.name,
          rawId,
          false,
        );
        if (!existing) {
          throw new Error(
            `Replace on nonexistent document ID "${rawId}" in table "${info.name}"`,
          );
        }

        const cleaned = (stripUndefinedDeep(replacement) ?? {}) as Record<
          string,
          unknown
        >;
        delete cleaned._id;
        delete cleaned._creationTime;

        if (this.schemaValidation && info.validator) {
          info.validator.validate(cleaned, info.name);
        }
        const targetDb = info.isEphemeral ? this.ephemeralDb : this.writerDb;
        if (info.isEphemeral) this.markEphemeralDirtyFn?.();
        this.writeDocAndBlobsSync(
          targetDb,
          info.name,
          rawId,
          null,
          cleaned,
          true,
        );

        frame.writeSet.tables.add(info.name);
        frame.writeSet.docs.add(`${info.name}:${rawId}`);
        this.recordDocIndexKeys(info, existing, frame.writeSet);
        this.recordDocIndexKeys(info, cleaned, frame.writeSet);
      },

      delete: async (arg1: any, arg2?: any) => {
        const explicitTable = arg2 !== undefined ? String(arg1) : null;
        const rawId = arg2 !== undefined ? String(arg2) : String(arg1);

        const info = this.resolveTableForId(explicitTable, rawId, false);
        const existing = this.getByIdSync(
          this.writerDb,
          info.name,
          rawId,
          false,
        );
        if (!existing) {
          throw new Error(
            `Delete on nonexistent document ID "${rawId}" in table "${info.name}"`,
          );
        }
        const targetDb = info.isEphemeral ? this.ephemeralDb : this.writerDb;
        if (info.isEphemeral) this.markEphemeralDirtyFn?.();
        this.prepareCached(
          targetDb,
          `DELETE FROM ${quoteSqlIdent(info.name)} WHERE _id = ?`,
        ).run(rawId);
        this.prepareCached(
          targetDb,
          `DELETE FROM "_doc_blobs" WHERE tableName = ? AND docId = ?`,
        ).run(info.name, rawId);
        frame.writeSet.tables.add(info.name);
        frame.writeSet.docs.add(`${info.name}:${rawId}`);
        this.recordDocIndexKeys(info, existing, frame.writeSet);
      },
    };
  }

  // -------------------------------------------------------------------------
  // Function Execution (`runQuery`, `runMutation`, `runAction`, `runHttpAction`)
  // -------------------------------------------------------------------------

  private resolveAuthObj(
    identity?: UserIdentity | null,
    bearerToken?: string | null,
  ): {
    auth: Auth;
    getIdentity: () => Promise<UserIdentity | null>;
  } {
    let resolved = identity !== undefined;
    let cached: UserIdentity | null = identity ?? null;
    const getIdentity = async (): Promise<UserIdentity | null> => {
      if (!resolved) {
        resolved = true;
        if (this.resolveAuthIdentityFn) {
          cached = await this.resolveAuthIdentityFn(bearerToken ?? null);
        } else {
          cached = null;
        }
      }
      // Re-check session liveness on every call, so a long-running action
      // stops acting as the user the moment the session is revoked.
      if (cached && !this.identitySessionStillLive(cached)) return null;
      return cached;
    };
    return {
      auth: { getUserIdentity: getIdentity },
      getIdentity,
    };
  }

  /**
   * True unless `identity` names a real `authSessions` document that has been
   * deleted, has expired, or belongs to another user. Identities whose subject
   * carries no session document id (service calls, unit-test mocks) pass.
   */
  private identitySessionStillLive(identity: UserIdentity): boolean {
    if (this.closed || !this.tables.has('authSessions')) return true;
    const [uid, sid] = (identity.subject ?? '').split('|');
    if (!uid || !sid) return true;
    if (normalizeIdForTable('authSessions', sid) === null) return true;
    return this.isAuthSessionLive(sid, uid);
  }

  private prepareFunctionCall(
    refOrPath: FunctionReference<any, any> | string,
    expectedKind: 'query' | 'mutation' | 'action',
    rawArgs: Record<string, unknown> | undefined,
    allowInternal: boolean,
  ): { fnPath: string; fnMeta: RegisteredFunctionMeta; args: Record<string, unknown> } {
    const fnPath = getFunctionName(refOrPath);
    const fnMeta = this.functions.get(fnPath);
    if (!fnMeta) {
      throw new Error(`Could not find public function for '${fnPath}'`);
    }
    if (fnMeta.kind !== expectedKind) {
      throw new Error(
        `Function '${fnPath}' is a ${fnMeta.kind}, expected ${expectedKind}`,
      );
    }
    if (fnMeta.visibility === 'internal' && !allowInternal) {
      throw new Error(`Could not find public function for '${fnPath}'`);
    }
    const args = rawArgs ?? {};
    if (fnMeta.argsValidator) {
      fnMeta.argsValidator.validate(args);
    }
    return { fnPath, fnMeta, args };
  }

  async executeQueryWithReadSet<T = unknown>(
    refOrPath: FunctionReference<'query', any> | string,
    rawArgs?: Record<string, unknown>,
    opts?: {
      allowInternal?: boolean;
      identity?: UserIdentity | null;
      bearerToken?: string | null;
      useWriterDb?: boolean;
      readSet?: ReadSet;
    },
  ): Promise<{ value: T; readSet: ReadSet }> {
    const readSet: ReadSet = opts?.readSet ?? createEmptyReadSet();
    const { fnMeta, args } = this.prepareFunctionCall(
      refOrPath,
      'query',
      rawArgs,
      opts?.allowInternal ?? false,
    );
    const dbHandle = opts?.useWriterDb ? this.writerDb : this.readerDb;
    const { auth, getIdentity } = this.resolveAuthObj(
      opts?.identity,
      opts?.bearerToken,
    );

    const ctx: GenericQueryCtx<any> = {
      db: this.createDatabaseReader(dbHandle, readSet),
      auth,
      storage: this.storage.createReader(dbHandle, (sid) =>
        readSet.docs.add(`_storage:${sid}`),
      ),
      runQuery: async (childQuery: any, ...childArgs: any[]) => {
        const id = await getIdentity();
        const childReadSet = createEmptyReadSet();
        try {
          const childRes = await this.executeQueryWithReadSet(
            childQuery,
            childArgs[0] ?? {},
            {
              allowInternal: true,
              identity: id,
              useWriterDb: opts?.useWriterDb,
              readSet: childReadSet,
            },
          );
          return childRes.value as any;
        } finally {
          for (const t of childReadSet.tables) readSet.tables.add(t);
          for (const k of childReadSet.indexKeys) readSet.indexKeys.add(k);
          for (const d of childReadSet.docs) readSet.docs.add(d);
        }
      },
    };

    const out = await fnMeta.handler(ctx, args);
    if (fnMeta.returnsValidator) {
      fnMeta.returnsValidator.validate(out, 'returns');
    }
    return { value: out as T, readSet };
  }

  async runQuery<T = unknown>(
    refOrPath: FunctionReference<'query', any> | string,
    rawArgs?: Record<string, unknown>,
    opts?: {
      allowInternal?: boolean;
      identity?: UserIdentity | null;
      bearerToken?: string | null;
    },
  ): Promise<T> {
    const { value } = await this.executeQueryWithReadSet<T>(
      refOrPath,
      rawArgs,
      opts,
    );
    return value;
  }

  async runMutation<T = unknown>(
    refOrPath: FunctionReference<'mutation', any> | string,
    rawArgs?: Record<string, unknown>,
    opts?: {
      allowInternal?: boolean;
      identity?: UserIdentity | null;
      bearerToken?: string | null;
      _parentFrame?: ActiveMutationFrame;
    },
  ): Promise<T> {
    const { fnMeta, args } = this.prepareFunctionCall(
      refOrPath,
      'mutation',
      rawArgs,
      opts?.allowInternal ?? false,
    );

    // Pre-resolve auth outside the writer lock so JWT signature verification never holds `writerMutex`.
    const { auth, getIdentity } = this.resolveAuthObj(
      opts?.identity,
      opts?.bearerToken,
    );
    if (opts?.identity === undefined && opts?.bearerToken) {
      await getIdentity();
    }

    if (opts?._parentFrame) {
      // Nested `ctx.runMutation`: run inside a SQLite SAVEPOINT on the existing writer lock.
      const parent = opts._parentFrame;
      const spName = `sc_sp_${++parent.savepointCounter}`;
      const childFrame: ActiveMutationFrame = {
        writeSet: createEmptyWriteSet(),
        postCommitUnlinks: [],
        hasScheduledJobs: false,
        savepointCounter: parent.savepointCounter,
      };
      this.writerDb.exec(`SAVEPOINT ${spName}`);
      this.ephemeralDb.exec(`SAVEPOINT ${spName}`);
      try {
        const out = await this.invokeMutationHandler<T>(
          fnMeta,
          args,
          auth,
          getIdentity,
          childFrame,
        );
        this.writerDb.exec(`RELEASE SAVEPOINT ${spName}`);
        this.ephemeralDb.exec(`RELEASE SAVEPOINT ${spName}`);
        parent.savepointCounter = childFrame.savepointCounter;
        mergeWriteSetInto(parent.writeSet, childFrame.writeSet);
        parent.postCommitUnlinks.push(...childFrame.postCommitUnlinks);
        if (childFrame.hasScheduledJobs) parent.hasScheduledJobs = true;
        return out;
      } catch (err) {
        this.writerDb.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
        this.writerDb.exec(`RELEASE SAVEPOINT ${spName}`);
        this.ephemeralDb.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
        this.ephemeralDb.exec(`RELEASE SAVEPOINT ${spName}`);
        throw err;
      }
    }

    const release = await this.writerMutex.acquire();
    if (this.closed) {
      release();
      throw new Error('StatecraftSqliteEngine is closed');
    }
    const frame: ActiveMutationFrame = {
      writeSet: createEmptyWriteSet(),
      postCommitUnlinks: [],
      hasScheduledJobs: false,
      savepointCounter: 0,
    };
    let resolveEphemeralClean = null as (() => void) | null;
    this.markEphemeralDirtyFn = () => {
      if (!this.ephemeralDirtyPromise) {
        this.ephemeralDirtyPromise = new Promise<void>((res) => {
          resolveEphemeralClean = res;
        });
      }
    };
    // Deferred `BEGIN` on `writerDb` avoids acquiring a WAL write transaction or
    // touching disk at all when a mutation only mutates ephemeral tables (e.g. `presence`).
    this.writerDb.exec('BEGIN');
    this.ephemeralDb.exec('BEGIN');
    try {
      const out = await this.invokeMutationHandler<T>(
        fnMeta,
        args,
        auth,
        getIdentity,
        frame,
      );
      this.writerDb.exec('COMMIT');
      this.ephemeralDb.exec('COMMIT');
      this.ephemeralDirtyPromise = null;
      this.markEphemeralDirtyFn = null;
      resolveEphemeralClean?.();
      for (const file of frame.postCommitUnlinks) {
        try {
          fs.unlinkSync(file);
        } catch {
          // Best-effort post-commit unlink
        }
      }
      this.emitCommit(frame.writeSet);
      if (frame.hasScheduledJobs) {
        this.scheduler.notifyCommitted();
      }
      return out;
    } catch (err) {
      try {
        this.writerDb.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      try {
        this.ephemeralDb.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      this.ephemeralDirtyPromise = null;
      this.markEphemeralDirtyFn = null;
      resolveEphemeralClean?.();
      throw err;
    } finally {
      this.ephemeralDirtyPromise = null;
      this.markEphemeralDirtyFn = null;
      resolveEphemeralClean?.();
      release();
    }
  }

  private async invokeMutationHandler<T>(
    fnMeta: RegisteredFunctionMeta,
    args: Record<string, unknown>,
    auth: Auth,
    getIdentity: () => Promise<UserIdentity | null>,
    frame: ActiveMutationFrame,
  ): Promise<T> {
    const rateLimitRunner: RateLimitRunner = {
      consume: async (name, key, config, count = 1) =>
        this.consumeRateLimitSync(this.writerDb, name, key, config, count),
    };

    const ctx: GenericMutationCtx<any> & {
      [runtimeRateLimitSymbol]: RateLimitRunner;
    } = {
      db: this.createDatabaseWriter(frame),
      auth,
      storage: this.storage.createMutationWriter(
        this.writerDb,
        frame.postCommitUnlinks,
        undefined,
        (sid) => {
          frame.writeSet.tables.add('_storage');
          frame.writeSet.docs.add(`_storage:${sid}`);
        },
      ),
      scheduler: this.scheduler.createMutationScheduler(this.writerDb, (jobId) => {
        frame.hasScheduledJobs = true;
        frame.writeSet.tables.add('_scheduled_functions');
        frame.writeSet.docs.add(`_scheduled_functions:${jobId}`);
      }),
      runQuery: async (childQuery: any, ...childArgs: any[]) => {
        const id = await getIdentity();
        const res = await this.executeQueryWithReadSet(
          childQuery,
          childArgs[0] ?? {},
          {
            allowInternal: true,
            identity: id,
            useWriterDb: true,
          },
        );
        return res.value as any;
      },
      runMutation: async (childMut: any, ...childArgs: any[]) => {
        const id = await getIdentity();
        return this.runMutation(childMut, childArgs[0] ?? {}, {
          allowInternal: true,
          identity: id,
          _parentFrame: frame,
        });
      },
      [runtimeRateLimitSymbol]: rateLimitRunner,
    };

    const out = await fnMeta.handler(ctx, args);
    if (fnMeta.returnsValidator) {
      fnMeta.returnsValidator.validate(out, 'returns');
    }
    return out as T;
  }

  private buildActionCtx(
    auth: Auth,
    getIdentity: () => Promise<UserIdentity | null>,
  ): GenericActionCtx<any> {
    const rateLimitRunner: RateLimitRunner = {
      consume: async (name, key, config, count = 1) =>
        this.runExclusiveRawWrite((db) =>
          this.consumeRateLimitSync(db, name, key, config, count),
        ),
    };

    const ctx: GenericActionCtx<any> & {
      [runtimeRateLimitSymbol]: RateLimitRunner;
    } = {
      auth,
      storage: this.storage.createActionWriter(this.readerDb, (fn) =>
        this.runExclusiveRawWrite(fn),
      ),
      scheduler: this.scheduler.createActionScheduler(),
      runQuery: async (childQuery: any, ...childArgs: any[]) => {
        const id = await getIdentity();
        return this.runQuery(childQuery, childArgs[0] ?? {}, {
          allowInternal: true,
          identity: id,
        });
      },
      runMutation: async (childMut: any, ...childArgs: any[]) => {
        const id = await getIdentity();
        return this.runMutation(childMut, childArgs[0] ?? {}, {
          allowInternal: true,
          identity: id,
        });
      },
      runAction: async (childAction: any, ...childArgs: any[]) => {
        const id = await getIdentity();
        return this.runAction(childAction, childArgs[0] ?? {}, {
          allowInternal: true,
          identity: id,
        });
      },
      [runtimeRateLimitSymbol]: rateLimitRunner,
    };
    return ctx;
  }

  async runAction<T = unknown>(
    refOrPath: FunctionReference<'action', any> | string,
    rawArgs?: Record<string, unknown>,
    opts?: {
      allowInternal?: boolean;
      identity?: UserIdentity | null;
      bearerToken?: string | null;
    },
  ): Promise<T> {
    const { fnMeta, args } = this.prepareFunctionCall(
      refOrPath,
      'action',
      rawArgs,
      opts?.allowInternal ?? false,
    );
    const { auth, getIdentity } = this.resolveAuthObj(
      opts?.identity,
      opts?.bearerToken,
    );
    const ctx = this.buildActionCtx(auth, getIdentity);
    const out = await fnMeta.handler(ctx, args);
    if (fnMeta.returnsValidator) {
      fnMeta.returnsValidator.validate(out, 'returns');
    }
    return out as T;
  }

  hasHttpRoute(pathname: string, method: string): boolean {
    if (!this.httpRouter) return false;
    return this.httpRouter.lookup(pathname, method) !== null;
  }

  hasAnyHttpRouteForPath(pathname: string): boolean {
    if (!this.httpRouter) return false;
    for (const m of ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      if (this.httpRouter.lookup(pathname, m) !== null) return true;
    }
    return false;
  }

  async runHttpAction(
    request: Request,
    opts?: {
      identity?: UserIdentity | null;
      bearerToken?: string | null;
    },
  ): Promise<Response | null> {
    if (!this.httpRouter) return null;
    const url = new URL(request.url);
    const matched = this.httpRouter.lookup(url.pathname, request.method);
    if (!matched) return null;

    const [httpActionMeta] = matched;
    let bearer = opts?.bearerToken;
    if (bearer === undefined) {
      const authHeader = request.headers.get('authorization');
      const m = /^Bearer\s+(.+)$/i.exec(authHeader ?? '');
      bearer = m ? m[1]!.trim() : null;
    }
    const { auth, getIdentity } = this.resolveAuthObj(opts?.identity, bearer);
    const ctx = this.buildActionCtx(auth, getIdentity);
    return httpActionMeta.handler(ctx, request);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    if (this.walCheckpointTimer) {
      clearInterval(this.walCheckpointTimer);
      this.walCheckpointTimer = null;
    }
    if (this.presenceSweepTimer) {
      clearInterval(this.presenceSweepTimer);
      this.presenceSweepTimer = null;
    }
    this.closePromise = (async () => {
      await this.scheduler.stopAsync();
      const release = await this.writerMutex.acquire();
      try {
        this.stmtCaches.clear();
        try {
          this.writerDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        } catch {
          // Best-effort final WAL checkpoint
        }
        try {
          this.ephemeralDb.close();
        } catch {
          // ignore
        }
        try {
          this.readerDb.close();
        } catch {
          // ignore
        }
        try {
          this.writerDb.close();
        } catch {
          // ignore
        }
      } finally {
        release();
      }
      if (this.lockFilePath) {
        try {
          fs.unlinkSync(this.lockFilePath);
        } catch {
          // ignore
        }
      }
      if (this.tempDirToClean) {
        try {
          fs.rmSync(this.tempDirToClean, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    })();
    return this.closePromise;
  }
}
