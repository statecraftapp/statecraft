// MIT-licensed validator, document ID, error, and wire-codec primitives.
// Isomorphic (browser + Node + worker): must never import Node-only modules.

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const BASE32_LOOKUP = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE32_ALPHABET.length; i++) {
  BASE32_LOOKUP[BASE32_ALPHABET.charCodeAt(i)] = i;
}

export type GenericId<TableName extends string> = string & {
  readonly __tableName: TableName;
};

export type Value =
  | null
  | bigint
  | number
  | boolean
  | string
  | ArrayBuffer
  | Value[]
  | { [key: string]: Value };

export class BackendError<T extends Value = Value> extends Error {
  readonly data: T;

  constructor(data: T) {
    const msg =
      typeof data === 'string'
        ? data
        : JSON.stringify(backendToJson(data as Value));
    super(msg);
    this.name = 'BackendError';
    this.data = data;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

// ---------------------------------------------------------------------------
// Table-tagged 26-char lowercase base32 IDs (`[a-z2-7]{26}`)
//
// Structure:
//   [0..6)   deterministic 6-char FNV-1a tag of `tableName`
//   [6..24)  18-char timestamp + random payload
//   [24..26) 2-char checksum over `tableName + ":" + id[0..24]`
//
// Satisfies `RUN_ID = /^[a-z0-9]{16,64}$/`, resolves table ownership in O(1)
// for `db.get(id)` / `db.patch(id)` / `db.delete(id)`, and guarantees
// `normalizeId(tableA, idFromTableB)` and `normalizeId('designSystems', 'shadcn')`
// always return `null`.
// ---------------------------------------------------------------------------

function fnv32(str: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function tableTagForName(tableName: string): string {
  const h1 = fnv32(`sc1:${tableName}`, 0x811c9dc5);
  const h2 = fnv32(`sc2:${tableName}`, 0x9e3779b9);
  return (
    BASE32_ALPHABET[h1 & 31] +
    BASE32_ALPHABET[(h1 >>> 5) & 31] +
    BASE32_ALPHABET[(h1 >>> 10) & 31] +
    BASE32_ALPHABET[h2 & 31] +
    BASE32_ALPHABET[(h2 >>> 5) & 31] +
    BASE32_ALPHABET[(h2 >>> 10) & 31]
  );
}

function idChecksum(tableName: string, prefix24: string): string {
  const h = fnv32(`chk:${tableName}:${prefix24}`, 0x811c9dc5);
  return BASE32_ALPHABET[h & 31] + BASE32_ALPHABET[(h >>> 5) & 31];
}

function randomBytes12(): Uint8Array {
  const buf = new Uint8Array(12);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(buf);
  } else {
    for (let i = 0; i < buf.length; i++) {
      buf[i] = Math.floor(Math.random() * 256);
    }
  }
  return buf;
}

export function mintDocumentId<TableName extends string>(
  tableName: TableName,
): GenericId<TableName> {
  const tag = tableTagForName(tableName);
  // 7 chars of ms timestamp (35 bits) + 11 chars of CSPRNG (55 bits) = 18 chars
  const now = BigInt(Date.now());
  let body = '';
  for (let i = 6; i >= 0; i--) {
    body += BASE32_ALPHABET[Number((now >> BigInt(i * 5)) & 31n)];
  }
  const rnd = randomBytes12();
  for (let i = 0; i < 11; i++) {
    body += BASE32_ALPHABET[rnd[i]! & 31];
  }
  const prefix24 = tag + body;
  return (prefix24 + idChecksum(tableName, prefix24)) as GenericId<TableName>;
}

const VALID_ID_LEN = 26;

export function isSyntacticallyValidId(raw: string): boolean {
  if (typeof raw !== 'string' || raw.length !== VALID_ID_LEN) return false;
  for (let i = 0; i < VALID_ID_LEN; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 128 || BASE32_LOOKUP[code] < 0) return false;
  }
  return true;
}

export function extractIdTableTag(raw: string): string | null {
  if (!isSyntacticallyValidId(raw)) return null;
  return raw.slice(0, 6);
}

export function normalizeIdForTable<TableName extends string>(
  tableName: TableName,
  raw: string,
): GenericId<TableName> | null {
  if (!isSyntacticallyValidId(raw)) return null;
  const expectedTag = tableTagForName(tableName);
  if (raw.slice(0, 6) !== expectedTag) return null;
  const prefix24 = raw.slice(0, 24);
  if (raw.slice(24, 26) !== idChecksum(tableName, prefix24)) return null;
  return raw as GenericId<TableName>;
}

// ---------------------------------------------------------------------------
// Base64 helpers (standard RFC 4648 base64 for `{"$bytes": "..."}`)
// ---------------------------------------------------------------------------

export function bytesToBase64(buffer: ArrayBuffer | Uint8Array): string {
  const bytes =
    buffer instanceof Uint8Array
      ? buffer
      : new Uint8Array(buffer);
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToArrayBuffer(b64: string): ArrayBuffer {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(b64, 'base64');
    const out = new Uint8Array(buf.byteLength);
    out.set(buf);
    return out.buffer;
  }
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out.buffer;
}

// ---------------------------------------------------------------------------
// Wire & storage JSON codec (`backendToJson` / `jsonToBackend`)
// ---------------------------------------------------------------------------

function assertValidFieldName(key: string): void {
  if (key.startsWith('$')) {
    throw new Error(
      `Field name "${key}" starts with "$", which is reserved.`,
    );
  }
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    if (c < 32 || c >= 127) {
      // Backend requires printable ASCII keys unless otherwise permitted;
      // check non-control characters at minimum.
      if (c < 32) {
        throw new Error(`Field name "${key}" contains control characters.`);
      }
    }
  }
}

export function backendToJson(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return { $float: 'NaN' };
    if (value === Infinity) return { $float: 'Infinity' };
    if (value === -Infinity) return { $float: '-Infinity' };
    if (Object.is(value, -0)) return { $float: '-0' };
    return value;
  }
  if (typeof value === 'bigint') {
    const buf = new ArrayBuffer(8);
    new DataView(buf).setBigInt64(0, value, true);
    return { $integer: bytesToBase64(buf) };
  }
  if (value instanceof ArrayBuffer) {
    return { $bytes: bytesToBase64(value) };
  }
  if (ArrayBuffer.isView(value)) {
    const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return { $bytes: bytesToBase64(view) };
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (item === undefined) {
        throw new Error('Arrays cannot contain undefined elements.');
      }
      return backendToJson(item);
    });
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== null && proto !== Object.prototype) {
      throw new Error(`Unsupported value instance in serialization: ${Object.prototype.toString.call(value)}`);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      assertValidFieldName(k);
      out[k] = backendToJson(v);
    }
    return out;
  }
  throw new Error(`Unsupported value of type ${typeof value}`);
}

export function jsonToBackend(json: unknown): unknown {
  if (json === null || json === undefined || typeof json !== 'object') {
    return json;
  }
  if (Array.isArray(json)) {
    return json.map((item) => jsonToBackend(item));
  }
  const obj = json as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 1) {
    if (typeof obj.$bytes === 'string') {
      return base64ToArrayBuffer(obj.$bytes);
    }
    if (typeof obj.$integer === 'string') {
      const ab = base64ToArrayBuffer(obj.$integer);
      return new DataView(ab).getBigInt64(0, true);
    }
    if (typeof obj.$float === 'string') {
      if (obj.$float === 'NaN') return NaN;
      if (obj.$float === 'Infinity') return Infinity;
      if (obj.$float === '-Infinity') return -Infinity;
      if (obj.$float === '-0') return -0;
    }
  }
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    assertValidFieldName(k);
    out[k] = jsonToBackend(obj[k]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Type-level field-path inference + `v.*` Validator system
// ---------------------------------------------------------------------------

export type IsOptional = 'optional' | 'required';

export type JoinFieldPaths<
  Start extends string,
  End extends string,
> = `${Start}.${End}`;

export interface Validator<
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  Type = unknown,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  Optional extends IsOptional = 'required',
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  FieldPaths extends string = never,
> {
  readonly kind: string;
  readonly isOptional: Optional;
  readonly tableName?: string;
  readonly fields?: Record<string, GenericValidator>;
  readonly members?: readonly GenericValidator[];
  readonly element?: GenericValidator;
  readonly keyValidator?: GenericValidator;
  readonly valueValidator?: GenericValidator;
  readonly literalValue?: unknown;
  readonly inner?: GenericValidator;
  /** Phantom carrier for TypeScript inference; undefined at runtime. */
  readonly type: Type;
  readonly fieldPaths: FieldPaths;
  validate(value: unknown, path?: string): void;
}

export type GenericValidator = Validator<any, any, any>;

export type Infer<V extends GenericValidator> = V['type'];

type Expand<T> = T extends infer O ? { [K in keyof O]: O[K] } : never;

type OptionalKeys<Fields extends Record<string, GenericValidator>> = {
  [K in keyof Fields]: Fields[K] extends Validator<any, 'optional', any>
    ? K
    : never;
}[keyof Fields];

type RequiredKeys<Fields extends Record<string, GenericValidator>> = Exclude<
  keyof Fields,
  OptionalKeys<Fields>
>;

export type ObjectTypeFromFields<
  Fields extends Record<string, GenericValidator>,
> = Expand<
  { [K in RequiredKeys<Fields>]: Infer<Fields[K]> } & {
    [K in OptionalKeys<Fields>]?: Exclude<Infer<Fields[K]>, undefined>;
  }
>;

export type ObjectFieldPaths<Fields extends Record<string, GenericValidator>> = {
  [K in keyof Fields & string]:
    | K
    | (Fields[K]['fieldPaths'] extends never
        ? never
        : JoinFieldPaths<K, Fields[K]['fieldPaths']>);
}[keyof Fields & string];

function failValidation(msg: string, path?: string): never {
  const where = path ? ` at path "${path}"` : '';
  throw new Error(`ArgumentValidationError: ${msg}${where}`);
}

function makeValidator<
  T,
  Opt extends IsOptional = 'required',
  FP extends string = never,
>(
  spec: Omit<Validator<T, Opt, FP>, 'type' | 'fieldPaths'>,
): Validator<T, Opt, FP> {
  return spec as unknown as Validator<T, Opt, FP>;
}

export const v = {
  id<TableName extends string>(
    tableName: TableName,
  ): Validator<GenericId<TableName>, 'required', never> {
    return makeValidator({
      kind: 'id',
      isOptional: 'required',
      tableName,
      validate(val, path) {
        if (typeof val !== 'string') {
          failValidation(`Expected ID for table "${tableName}", got ${typeof val}`, path);
        }
        if (normalizeIdForTable(tableName, val) === null) {
          failValidation(
            `Value "${val}" is not a valid ID for table "${tableName}"`,
            path,
          );
        }
      },
    });
  },

  null(): Validator<null, 'required', never> {
    return makeValidator({
      kind: 'null',
      isOptional: 'required',
      validate(val, path) {
        if (val !== null) failValidation(`Expected null, got ${typeof val}`, path);
      },
    });
  },

  number(): Validator<number, 'required', never> {
    return makeValidator({
      kind: 'float64',
      isOptional: 'required',
      validate(val, path) {
        if (typeof val !== 'number') {
          failValidation(`Expected number, got ${typeof val}`, path);
        }
      },
    });
  },

  float64(): Validator<number, 'required', never> {
    return v.number();
  },

  int64(): Validator<bigint, 'required', never> {
    return makeValidator({
      kind: 'int64',
      isOptional: 'required',
      validate(val, path) {
        if (typeof val !== 'bigint') {
          failValidation(`Expected bigint, got ${typeof val}`, path);
        }
      },
    });
  },

  boolean(): Validator<boolean, 'required', never> {
    return makeValidator({
      kind: 'boolean',
      isOptional: 'required',
      validate(val, path) {
        if (typeof val !== 'boolean') {
          failValidation(`Expected boolean, got ${typeof val}`, path);
        }
      },
    });
  },

  string(): Validator<string, 'required', never> {
    return makeValidator({
      kind: 'string',
      isOptional: 'required',
      validate(val, path) {
        if (typeof val !== 'string') {
          failValidation(`Expected string, got ${typeof val}`, path);
        }
      },
    });
  },

  bytes(): Validator<ArrayBuffer, 'required', never> {
    return makeValidator({
      kind: 'bytes',
      isOptional: 'required',
      validate(val, path) {
        if (!(val instanceof ArrayBuffer) && !ArrayBuffer.isView(val)) {
          failValidation(`Expected ArrayBuffer bytes, got ${typeof val}`, path);
        }
      },
    });
  },

  literal<const T extends string | number | bigint | boolean>(
    literal: T,
  ): Validator<T, 'required', never> {
    return makeValidator({
      kind: 'literal',
      isOptional: 'required',
      literalValue: literal,
      validate(val, path) {
        if (!Object.is(val, literal)) {
          failValidation(
            `Expected literal ${JSON.stringify(String(literal))}, got ${JSON.stringify(val)}`,
            path,
          );
        }
      },
    });
  },

  array<T extends GenericValidator>(
    element: T,
  ): Validator<Infer<T>[], 'required', never> {
    return makeValidator({
      kind: 'array',
      isOptional: 'required',
      element,
      validate(val, path) {
        if (!Array.isArray(val)) {
          failValidation(`Expected array, got ${typeof val}`, path);
        }
        for (let i = 0; i < val.length; i++) {
          element.validate(val[i], path ? `${path}[${i}]` : `[${i}]`);
        }
      },
    });
  },

  object<Fields extends Record<string, GenericValidator>>(
    fields: Fields,
  ): Validator<
    ObjectTypeFromFields<Fields>,
    'required',
    ObjectFieldPaths<Fields>
  > {
    return makeValidator({
      kind: 'object',
      isOptional: 'required',
      fields,
      validate(val, path) {
        if (val === null || typeof val !== 'object' || Array.isArray(val) || val instanceof ArrayBuffer || ArrayBuffer.isView(val)) {
          failValidation(`Expected object, got ${val === null ? 'null' : typeof val}`, path);
        }
        const record = val as Record<string, unknown>;
        for (const key of Object.keys(record)) {
          if (!(key in fields)) {
            if (record[key] === undefined) continue;
            // Exact substring matched by Rust CLI fallback paths (`daemon/core/src/backend_client.rs:2576`).
            throw new Error(
              `ArgumentValidationError: Object contains extra field \`${key}\` that is not in the validator.${path ? ` Path: "${path}"` : ''}`,
            );
          }
        }
        for (const [key, fieldValidator] of Object.entries(fields)) {
          const fieldVal = record[key];
          const subPath = path ? `${path}.${key}` : key;
          if (fieldVal === undefined) {
            if (fieldValidator.isOptional === 'optional') continue;
            failValidation(`Object is missing the required field \`${key}\``, path);
          }
          fieldValidator.validate(fieldVal, subPath);
        }
      },
    });
  },

  record<
    Key extends Validator<string, 'required', any>,
    Val extends GenericValidator,
  >(
    keys: Key,
    values: Val,
  ): Validator<Record<Infer<Key>, Infer<Val>>, 'required', string> {
    return makeValidator({
      kind: 'record',
      isOptional: 'required',
      keyValidator: keys,
      valueValidator: values,
      validate(val, path) {
        if (val === null || typeof val !== 'object' || Array.isArray(val) || val instanceof ArrayBuffer || ArrayBuffer.isView(val)) {
          failValidation(`Expected record object, got ${val === null ? 'null' : typeof val}`, path);
        }
        for (const [k, item] of Object.entries(val as Record<string, unknown>)) {
          assertValidFieldName(k);
          const subPath = path ? `${path}.${k}` : k;
          keys.validate(k, subPath);
          values.validate(item, subPath);
        }
      },
    });
  },

  union<T extends GenericValidator[]>(
    ...members: T
  ): Validator<Infer<T[number]>, 'required', T[number]['fieldPaths']> {
    return makeValidator({
      kind: 'union',
      isOptional: 'required',
      members,
      validate(val, path) {
        let lastErr: unknown = null;
        for (const member of members) {
          try {
            member.validate(val, path);
            return;
          } catch (err) {
            lastErr = err;
          }
        }
        if (lastErr instanceof Error) throw lastErr;
        failValidation('Value did not match any member of union', path);
      },
    });
  },

  any(): Validator<any, 'required', string> {
    return makeValidator({
      kind: 'any',
      isOptional: 'required',
      validate(val) {
        // Ensure value is serializable (rejects $-prefixed user keys and unserializable prototypes).
        backendToJson(val);
      },
    });
  },

  optional<T extends GenericValidator>(
    value: T,
  ): Validator<Infer<T> | undefined, 'optional', T['fieldPaths']> {
    return makeValidator({
      kind: 'optional',
      isOptional: 'optional',
      inner: value,
      validate(val, path) {
        if (val === undefined) return;
        value.validate(val, path);
      },
    });
  },
};

export function asObjectValidator(
  fieldsOrValidator: Record<string, GenericValidator> | GenericValidator,
): GenericValidator {
  if (
    typeof fieldsOrValidator === 'object' &&
    fieldsOrValidator !== null &&
    'validate' in fieldsOrValidator &&
    typeof (fieldsOrValidator as GenericValidator).validate === 'function' &&
    'kind' in fieldsOrValidator
  ) {
    return fieldsOrValidator as GenericValidator;
  }
  return v.object(fieldsOrValidator as Record<string, GenericValidator>);
}
