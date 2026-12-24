// MIT-licensed schema, function builder, query/context types, HTTP router, and cron primitives.
// Isomorphic (browser + Node + worker): must never import Node-only modules.

import {
  asObjectValidator,
  v,
  type GenericId,
  type GenericValidator,
  type Infer,
  type ObjectTypeFromFields,
  type Validator,
  type Value,
} from './values.js';

type Expand<T> = T extends infer O ? { [K in keyof O]: O[K] } : never;

// ---------------------------------------------------------------------------
// System tables & DataModel types
// ---------------------------------------------------------------------------

export type SystemDataModel = {
  _storage: {
    document: {
      _id: GenericId<'_storage'>;
      _creationTime: number;
      contentType?: string;
      sha256: string;
      size: number;
    };
    fieldPaths: '_id' | '_creationTime' | 'contentType' | 'sha256' | 'size';
    indexes: {
      by_creation_time: ['_creationTime'];
    };
  };
  _scheduled_functions: {
    document: {
      _id: GenericId<'_scheduled_functions'>;
      _creationTime: number;
      name: string;
      args: unknown[];
      scheduledTime: number;
      completedTime?: number;
      state:
        | { kind: 'pending' }
        | { kind: 'inProgress' }
        | { kind: 'success' }
        | { kind: 'failed'; error: string }
        | { kind: 'canceled' };
    };
    fieldPaths:
      | '_id'
      | '_creationTime'
      | 'name'
      | 'args'
      | 'scheduledTime'
      | 'completedTime'
      | 'state';
    indexes: {
      by_creation_time: ['_creationTime'];
    };
  };
};

export type SystemTableNames = keyof SystemDataModel & string;

export type GenericTableInfo = {
  document: Record<string, any>;
  fieldPaths: string;
  indexes: Record<string, readonly string[]>;
};

export type GenericDataModel = Record<string, GenericTableInfo>;

export type TableNamesInDataModel<DataModel extends GenericDataModel> =
  keyof DataModel & string;

export type DocumentByName<
  DataModel extends GenericDataModel,
  TableName extends TableNamesInDataModel<DataModel>,
> = DataModel[TableName]['document'];

// Distribute `{ _id, _creationTime }` across union table arms (`runs` table!).
type WithSystemFields<TableName extends string, Doc> = Doc extends any
  ? Expand<{ _id: GenericId<TableName>; _creationTime: number } & Doc>
  : never;

// ---------------------------------------------------------------------------
// Schema & Table definitions (`defineTable`, `defineSchema`)
// ---------------------------------------------------------------------------

export interface IndexDescriptor {
  readonly indexDescriptor: string;
  readonly fields: readonly string[];
}

export interface TableDefinition<
  DocumentType = any,
  FieldPaths extends string = string,
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  Indexes extends Record<string, readonly string[]> = {},
> {
  readonly validator: GenericValidator;
  readonly indexes: readonly IndexDescriptor[];
  /** Phantom type carriers */
  readonly __docType?: DocumentType;
  readonly __fieldPaths?: FieldPaths;
  readonly __indexes?: Indexes;

  index<
    IndexName extends string,
    FirstField extends FieldPaths,
    RestFields extends FieldPaths[],
  >(
    name: IndexName,
    fields: [FirstField, ...RestFields],
  ): TableDefinition<
    DocumentType,
    FieldPaths,
    Expand<
      Indexes & {
        [K in IndexName]: [FirstField, ...RestFields, '_creationTime'];
      }
    >
  >;
}

class TableDefinitionImpl implements TableDefinition<any, any, any> {
  readonly validator: GenericValidator;
  readonly indexes: IndexDescriptor[];

  constructor(validator: GenericValidator, indexes: IndexDescriptor[] = []) {
    this.validator = validator;
    this.indexes = indexes;
  }

  index(name: string, fields: [string, ...string[]]): any {
    return new TableDefinitionImpl(this.validator, [
      ...this.indexes,
      { indexDescriptor: name, fields: [...fields] },
    ]);
  }
}

export function defineTable<
  DocumentSchema extends Record<string, GenericValidator>,
>(
  documentSchema: DocumentSchema,
): TableDefinition<
  ObjectTypeFromFields<DocumentSchema>,
  ObjectTypeFromFields<DocumentSchema> extends any
    ? Validator<
        ObjectTypeFromFields<DocumentSchema>,
        'required',
        {
          [K in keyof DocumentSchema & string]:
            | K
            | (DocumentSchema[K]['fieldPaths'] extends never
                ? never
                : `${K}.${DocumentSchema[K]['fieldPaths']}`);
        }[keyof DocumentSchema & string]
      >['fieldPaths']
    : string,
  { by_creation_time: ['_creationTime'] }
>;
export function defineTable<
  DocumentValidator extends Validator<Record<string, any>, 'required', any>,
>(
  documentSchema: DocumentValidator,
): TableDefinition<
  Infer<DocumentValidator>,
  DocumentValidator['fieldPaths'],
  { by_creation_time: ['_creationTime'] }
>;
export function defineTable(
  documentSchema: Record<string, GenericValidator> | GenericValidator,
): any {
  return new TableDefinitionImpl(asObjectValidator(documentSchema));
}

export interface SchemaDefinition<
  Tables extends Record<string, TableDefinition<any, any, any>> = Record<
    string,
    TableDefinition<any, any, any>
  >,
> {
  readonly tables: Tables;
  readonly schemaValidation: boolean;
}

export function defineSchema<
  Tables extends Record<string, TableDefinition<any, any, any>>,
>(
  schema: Tables,
  options?: { schemaValidation?: boolean },
): SchemaDefinition<Tables> {
  return {
    tables: schema,
    schemaValidation: options?.schemaValidation ?? true,
  };
}

export type DataModelFromSchemaDefinition<
  S extends SchemaDefinition<any>,
> = S extends SchemaDefinition<infer Tables>
  ? {
      [TableName in keyof Tables & string]: Tables[TableName] extends TableDefinition<
        infer DocType,
        infer FieldPaths,
        infer Indexes
      >
        ? {
            document: WithSystemFields<TableName, DocType>;
            fieldPaths: '_id' | '_creationTime' | FieldPaths;
            indexes: Indexes & {
              by_id: ['_id'];
              by_creation_time: ['_creationTime'];
            };
          }
        : never;
    }
  : never;

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

export interface PaginationOptions {
  numItems: number;
  cursor: string | null;
  endCursor?: string | null;
  id?: number;
  maximumRowsRead?: number;
  maximumBytesRead?: number;
}

export interface PaginationResult<T> {
  page: T[];
  isDone: boolean;
  continueCursor: string;
  splitCursor?: string | null;
  pageStatus?: 'SplitRecommended' | 'SplitRequired' | null;
}

export const paginationOptsValidator = v.object({
  numItems: v.number(),
  cursor: v.union(v.string(), v.null()),
  endCursor: v.optional(v.union(v.string(), v.null())),
  id: v.optional(v.number()),
  maximumRowsRead: v.optional(v.number()),
  maximumBytesRead: v.optional(v.number()),
});

// ---------------------------------------------------------------------------
// Query Builder, Filter Builder & Index Range Builder types
// ---------------------------------------------------------------------------

type FieldTypeFromDoc<Doc, Path extends string> = Doc extends any
  ? Path extends keyof Doc
    ? Doc[Path]
    : Path extends `${infer Head}.${infer Tail}`
      ? Head extends keyof Doc
        ? NonNullable<Doc[Head]> extends Record<string, any>
          ?
              | FieldTypeFromDoc<NonNullable<Doc[Head]>, Tail>
              | (undefined extends Doc[Head] ? undefined : never)
          : any
        : any
      : Path extends '_creationTime'
        ? number
        : Path extends '_id'
          ? string
          : any
  : never;

export interface LowerBoundIndexRangeBuilder<
  Doc,
  IndexFields extends readonly string[],
  FieldNum extends number = 0,
> {
  gt<FieldName extends IndexFields[FieldNum] & string>(
    fieldName: FieldName,
    value: FieldTypeFromDoc<Doc, FieldName>,
  ): UpperBoundIndexRangeBuilder<Doc, FieldName>;
  gte<FieldName extends IndexFields[FieldNum] & string>(
    fieldName: FieldName,
    value: FieldTypeFromDoc<Doc, FieldName>,
  ): UpperBoundIndexRangeBuilder<Doc, FieldName>;
  lt<FieldName extends IndexFields[FieldNum] & string>(
    fieldName: FieldName,
    value: FieldTypeFromDoc<Doc, FieldName>,
  ): IndexRange;
  lte<FieldName extends IndexFields[FieldNum] & string>(
    fieldName: FieldName,
    value: FieldTypeFromDoc<Doc, FieldName>,
  ): IndexRange;
}

export interface UpperBoundIndexRangeBuilder<Doc, FieldName extends string>
  extends IndexRange {
  lt(
    fieldName: FieldName,
    value: FieldTypeFromDoc<Doc, FieldName>,
  ): IndexRange;
  lte(
    fieldName: FieldName,
    value: FieldTypeFromDoc<Doc, FieldName>,
  ): IndexRange;
}

// Tuple recursion up to depth 5 (covers all Statecraft compound indexes + `_creationTime`)
type NextIndexMap = [1, 2, 3, 4, 5, 5];

type IsAny<T> = 0 extends 1 & T ? true : false;

export interface IndexRangeBuilder<
  Doc,
  IndexFields extends readonly string[],
  FieldNum extends number = 0,
> extends LowerBoundIndexRangeBuilder<Doc, IndexFields, FieldNum>,
    IndexRange {
  eq<
    FieldName extends IsAny<IndexFields> extends true
      ? string
      : IndexFields[FieldNum] & string,
  >(
    fieldName: FieldName,
    value: IsAny<Doc> extends true ? any : FieldTypeFromDoc<Doc, FieldName>,
  ): IsAny<IndexFields> extends true
    ? IndexRangeBuilder<Doc, any, 0>
    : NextIndexMap[FieldNum] extends IndexFields['length']
      ? IndexRange
      : IndexRangeBuilder<Doc, IndexFields, NextIndexMap[FieldNum]>;
}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface IndexRange {}

export interface Expression<T = any> {
  readonly __exprType?: T;
}

export type ExpressionOrValue<T> = T | Expression<T>;

export interface FilterBuilder<TableInfo extends GenericTableInfo> {
  field<FieldPath extends TableInfo['fieldPaths']>(
    fieldPath: FieldPath,
  ): Expression<FieldTypeFromDoc<TableInfo['document'], FieldPath>>;
  eq<T>(l: ExpressionOrValue<T>, r: ExpressionOrValue<T>): Expression<boolean>;
  neq<T>(l: ExpressionOrValue<T>, r: ExpressionOrValue<T>): Expression<boolean>;
  lt<T>(l: ExpressionOrValue<T>, r: ExpressionOrValue<T>): Expression<boolean>;
  lte<T>(l: ExpressionOrValue<T>, r: ExpressionOrValue<T>): Expression<boolean>;
  gt<T>(l: ExpressionOrValue<T>, r: ExpressionOrValue<T>): Expression<boolean>;
  gte<T>(l: ExpressionOrValue<T>, r: ExpressionOrValue<T>): Expression<boolean>;
  and(...exprs: ExpressionOrValue<boolean>[]): Expression<boolean>;
  or(...exprs: ExpressionOrValue<boolean>[]): Expression<boolean>;
  not(x: ExpressionOrValue<boolean>): Expression<boolean>;
  add(l: ExpressionOrValue<number>, r: ExpressionOrValue<number>): Expression<number>;
  sub(l: ExpressionOrValue<number>, r: ExpressionOrValue<number>): Expression<number>;
  mul(l: ExpressionOrValue<number>, r: ExpressionOrValue<number>): Expression<number>;
  div(l: ExpressionOrValue<number>, r: ExpressionOrValue<number>): Expression<number>;
  mod(l: ExpressionOrValue<number>, r: ExpressionOrValue<number>): Expression<number>;
  neg(x: ExpressionOrValue<number>): Expression<number>;
}

export interface OrderedQuery<TableInfo extends GenericTableInfo>
  extends AsyncIterable<TableInfo['document']> {
  filter(
    predicate: (q: FilterBuilder<TableInfo>) => ExpressionOrValue<boolean>,
  ): OrderedQuery<TableInfo>;
  paginate(
    paginationOpts: PaginationOptions,
  ): Promise<PaginationResult<TableInfo['document']>>;
  collect(): Promise<TableInfo['document'][]>;
  take(n: number): Promise<TableInfo['document'][]>;
  first(): Promise<TableInfo['document'] | null>;
  unique(): Promise<TableInfo['document'] | null>;
}

export interface Query<TableInfo extends GenericTableInfo>
  extends OrderedQuery<TableInfo> {
  filter(
    predicate: (q: FilterBuilder<TableInfo>) => ExpressionOrValue<boolean>,
  ): Query<TableInfo>;
  order(order: 'asc' | 'desc'): OrderedQuery<TableInfo>;
}

export interface QueryInitializer<TableInfo extends GenericTableInfo>
  extends Query<TableInfo> {
  fullTableScan(): Query<TableInfo>;
  withIndex<IndexName extends keyof TableInfo['indexes'] & string>(
    indexName: IndexName,
    indexRange?: (
      q: IndexRangeBuilder<
        TableInfo['document'],
        TableInfo['indexes'][IndexName],
        0
      >,
    ) => IndexRange,
  ): Query<TableInfo>;
}

// ---------------------------------------------------------------------------
// DatabaseReader, DatabaseWriter, Storage, Scheduler, Auth, Ctx
// ---------------------------------------------------------------------------

export interface BaseDatabaseReader<DataModel extends GenericDataModel> {
  get<TableName extends TableNamesInDataModel<DataModel>>(
    id: GenericId<TableName>,
  ): Promise<DocumentByName<DataModel, TableName> | null>;
  get<TableName extends TableNamesInDataModel<DataModel>>(
    table: TableName,
    id: GenericId<TableName>,
  ): Promise<DocumentByName<DataModel, TableName> | null>;
  query<TableName extends TableNamesInDataModel<DataModel>>(
    tableName: TableName,
  ): QueryInitializer<DataModel[TableName]>;
  normalizeId<TableName extends TableNamesInDataModel<DataModel>>(
    tableName: TableName,
    id: string,
  ): GenericId<TableName> | null;
}

export interface GenericDatabaseReader<DataModel extends GenericDataModel>
  extends BaseDatabaseReader<DataModel> {
  system: BaseDatabaseReader<SystemDataModel>;
}

type WithoutSystemFields<Doc> = Doc extends any
  ? Omit<Doc, '_id' | '_creationTime'>
  : never;

type PatchValue<Doc> = Doc extends any
  ? {
      [K in keyof WithoutSystemFields<Doc>]?:
        | WithoutSystemFields<Doc>[K]
        | undefined;
    }
  : never;

export interface GenericDatabaseWriter<DataModel extends GenericDataModel>
  extends GenericDatabaseReader<DataModel> {
  insert<TableName extends TableNamesInDataModel<DataModel>>(
    table: TableName,
    value: WithoutSystemFields<DocumentByName<DataModel, TableName>>,
  ): Promise<GenericId<TableName>>;
  patch<TableName extends TableNamesInDataModel<DataModel>>(
    id: GenericId<TableName>,
    value: PatchValue<DocumentByName<DataModel, TableName>>,
  ): Promise<void>;
  patch<TableName extends TableNamesInDataModel<DataModel>>(
    table: TableName,
    id: GenericId<TableName>,
    value: PatchValue<DocumentByName<DataModel, TableName>>,
  ): Promise<void>;
  replace<TableName extends TableNamesInDataModel<DataModel>>(
    id: GenericId<TableName>,
    value: WithoutSystemFields<DocumentByName<DataModel, TableName>>,
  ): Promise<void>;
  replace<TableName extends TableNamesInDataModel<DataModel>>(
    table: TableName,
    id: GenericId<TableName>,
    value: WithoutSystemFields<DocumentByName<DataModel, TableName>>,
  ): Promise<void>;
  delete<TableName extends TableNamesInDataModel<DataModel>>(
    id: GenericId<TableName>,
  ): Promise<void>;
  delete<TableName extends TableNamesInDataModel<DataModel>>(
    table: TableName,
    id: GenericId<TableName>,
  ): Promise<void>;
}

export interface FileMetadata {
  storageId: GenericId<'_storage'>;
  sha256: string;
  size: number;
  contentType: string | null;
}

export interface StorageReader {
  getUrl(storageId: GenericId<'_storage'> | string): Promise<string | null>;
  getMetadata(
    storageId: GenericId<'_storage'> | string,
  ): Promise<FileMetadata | null>;
}

export interface StorageWriter extends StorageReader {
  generateUploadUrl(): Promise<string>;
  delete(storageId: GenericId<'_storage'> | string): Promise<void>;
}

export interface StorageActionWriter extends StorageWriter {
  get(storageId: GenericId<'_storage'> | string): Promise<Blob | null>;
  store(
    blob: Blob,
    options?: { sha256?: string },
  ): Promise<GenericId<'_storage'>>;
}

export interface UserIdentity {
  readonly tokenIdentifier: string;
  readonly subject: string;
  readonly issuer: string;
  readonly name?: string;
  readonly givenName?: string;
  readonly familyName?: string;
  readonly nickname?: string;
  readonly preferredUsername?: string;
  readonly profileUrl?: string;
  readonly pictureUrl?: string;
  readonly email?: string;
  readonly emailVerified?: boolean;
  [key: string]: Value | undefined;
}

export interface Auth {
  getUserIdentity(): Promise<UserIdentity | null>;
}

export type FunctionType = 'query' | 'mutation' | 'action';
export type FunctionVisibility = 'public' | 'internal';

export const functionName = Symbol.for('functionName');

export interface FunctionReference<
  Type extends FunctionType,
  Visibility extends FunctionVisibility = 'public',
  Args extends Record<string, any> = any,
  ReturnType = any,
  ComponentPath = string | undefined,
> {
  readonly _type: Type;
  readonly _visibility: Visibility;
  readonly _args: Args;
  readonly _returnType: ReturnType;
  readonly _componentPath: ComponentPath;
  readonly [functionName]?: string;
}

export type OptionalRestArgs<FuncRef extends FunctionReference<any, any>> =
  keyof FuncRef['_args'] extends never
    ? [args?: Record<string, never>]
    : Record<string, never> extends FuncRef['_args']
      ? [args?: FuncRef['_args']]
      : [args: FuncRef['_args']];

export type ArgsAndOptions<
  FuncRef extends FunctionReference<any, any>,
  Options,
> = keyof FuncRef['_args'] extends never
  ? [args?: Record<string, never>, options?: Options]
  : Record<string, never> extends FuncRef['_args']
    ? [args?: FuncRef['_args'], options?: Options]
    : [args: FuncRef['_args'], options?: Options];

export type FunctionArgs<FuncRef extends FunctionReference<any, any>> =
  FuncRef['_args'];

export type FunctionReturnType<FuncRef extends FunctionReference<any, any>> =
  Awaited<FuncRef['_returnType']>;

export type SchedulableFunctionReference = FunctionReference<
  'mutation' | 'action',
  'public' | 'internal'
>;

export interface Scheduler {
  runAfter<FuncRef extends SchedulableFunctionReference>(
    delayMs: number,
    functionReference: FuncRef,
    ...args: OptionalRestArgs<FuncRef>
  ): Promise<GenericId<'_scheduled_functions'>>;
  runAt<FuncRef extends SchedulableFunctionReference>(
    timestamp: number | Date,
    functionReference: FuncRef,
    ...args: OptionalRestArgs<FuncRef>
  ): Promise<GenericId<'_scheduled_functions'>>;
}

export interface GenericQueryCtx<DataModel extends GenericDataModel> {
  db: GenericDatabaseReader<DataModel>;
  auth: Auth;
  storage: StorageReader;
  runQuery<Query extends FunctionReference<'query', 'public' | 'internal'>>(
    query: Query,
    ...args: OptionalRestArgs<Query>
  ): Promise<FunctionReturnType<Query>>;
}

export interface GenericMutationCtx<DataModel extends GenericDataModel> {
  db: GenericDatabaseWriter<DataModel>;
  auth: Auth;
  storage: StorageWriter;
  scheduler: Scheduler;
  runQuery<Query extends FunctionReference<'query', 'public' | 'internal'>>(
    query: Query,
    ...args: OptionalRestArgs<Query>
  ): Promise<FunctionReturnType<Query>>;
  runMutation<
    Mutation extends FunctionReference<'mutation', 'public' | 'internal'>,
  >(
    mutation: Mutation,
    ...args: OptionalRestArgs<Mutation>
  ): Promise<FunctionReturnType<Mutation>>;
}

export interface GenericActionCtx<DataModel extends GenericDataModel> {
  readonly __dataModel?: DataModel;
  auth: Auth;
  storage: StorageActionWriter;
  scheduler: Scheduler;
  runQuery<Query extends FunctionReference<'query', 'public' | 'internal'>>(
    query: Query,
    ...args: OptionalRestArgs<Query>
  ): Promise<FunctionReturnType<Query>>;
  runMutation<
    Mutation extends FunctionReference<'mutation', 'public' | 'internal'>,
  >(
    mutation: Mutation,
    ...args: OptionalRestArgs<Mutation>
  ): Promise<FunctionReturnType<Mutation>>;
  runAction<Action extends FunctionReference<'action', 'public' | 'internal'>>(
    action: Action,
    ...args: OptionalRestArgs<Action>
  ): Promise<FunctionReturnType<Action>>;
}

// ---------------------------------------------------------------------------
// Registered Function wrappers & Builders
// ---------------------------------------------------------------------------

export interface RegisteredFunctionMeta<
  Kind extends FunctionType | 'httpAction' = FunctionType | 'httpAction',
  Visibility extends FunctionVisibility = FunctionVisibility,
> {
  readonly isStatecraftFunction: true;
  readonly kind: Kind;
  readonly visibility: Visibility;
  readonly argsValidator?: GenericValidator;
  readonly returnsValidator?: GenericValidator;
  readonly handler: (...args: any[]) => any;
  readonly _handler: (...args: any[]) => any;
}

export interface RegisteredQuery<
  Visibility extends FunctionVisibility,
  Args extends Record<string, any>,
  Output,
> extends RegisteredFunctionMeta<'query', Visibility> {
  readonly isQuery: true;
  readonly isPublic?: Visibility extends 'public' ? true : never;
  readonly isInternal?: Visibility extends 'internal' ? true : never;
  readonly _args?: Args;
  readonly _output?: Output;
}

export interface RegisteredMutation<
  Visibility extends FunctionVisibility,
  Args extends Record<string, any>,
  Output,
> extends RegisteredFunctionMeta<'mutation', Visibility> {
  readonly isMutation: true;
  readonly isPublic?: Visibility extends 'public' ? true : never;
  readonly isInternal?: Visibility extends 'internal' ? true : never;
  readonly _args?: Args;
  readonly _output?: Output;
}

export interface RegisteredAction<
  Visibility extends FunctionVisibility,
  Args extends Record<string, any>,
  Output,
> extends RegisteredFunctionMeta<'action', Visibility> {
  readonly isAction: true;
  readonly isPublic?: Visibility extends 'public' ? true : never;
  readonly isInternal?: Visibility extends 'internal' ? true : never;
  readonly _args?: Args;
  readonly _output?: Output;
}

export interface PublicHttpAction
  extends RegisteredFunctionMeta<'httpAction', 'public'> {
  readonly isHttp: true;
}

type ArgsObjectFor<ArgsValidator> =
  ArgsValidator extends Record<string, GenericValidator>
    ? ObjectTypeFromFields<ArgsValidator>
    : ArgsValidator extends GenericValidator
      ? Infer<ArgsValidator>
      : Record<string, any>;

export type QueryBuilder<
  DataModel extends GenericDataModel,
  Visibility extends FunctionVisibility,
> = {
  <
    ArgsValidator extends
      | Record<string, GenericValidator>
      | GenericValidator = Record<string, never>,
    ReturnsValidator extends GenericValidator | undefined = undefined,
    Output = ReturnsValidator extends GenericValidator
      ? Infer<ReturnsValidator>
      : any,
  >(func: {
    args?: ArgsValidator;
    returns?: ReturnsValidator;
    handler: (
      ctx: GenericQueryCtx<DataModel>,
      args: ArgsObjectFor<ArgsValidator>,
    ) => Promise<Output> | Output;
  }): RegisteredQuery<
    Visibility,
    ArgsObjectFor<ArgsValidator>,
    Promise<Awaited<Output>>
  >;
  <Output>(
    func: (
      ctx: GenericQueryCtx<DataModel>,
      args: Record<string, any>,
    ) => Promise<Output> | Output,
  ): RegisteredQuery<Visibility, Record<string, any>, Promise<Awaited<Output>>>;
};

export type MutationBuilder<
  DataModel extends GenericDataModel,
  Visibility extends FunctionVisibility,
> = {
  <
    ArgsValidator extends
      | Record<string, GenericValidator>
      | GenericValidator = Record<string, never>,
    ReturnsValidator extends GenericValidator | undefined = undefined,
    Output = ReturnsValidator extends GenericValidator
      ? Infer<ReturnsValidator>
      : any,
  >(func: {
    args?: ArgsValidator;
    returns?: ReturnsValidator;
    handler: (
      ctx: GenericMutationCtx<DataModel>,
      args: ArgsObjectFor<ArgsValidator>,
    ) => Promise<Output> | Output;
  }): RegisteredMutation<
    Visibility,
    ArgsObjectFor<ArgsValidator>,
    Promise<Awaited<Output>>
  >;
  <Output>(
    func: (
      ctx: GenericMutationCtx<DataModel>,
      args: Record<string, any>,
    ) => Promise<Output> | Output,
  ): RegisteredMutation<
    Visibility,
    Record<string, any>,
    Promise<Awaited<Output>>
  >;
};

export type ActionBuilder<
  DataModel extends GenericDataModel,
  Visibility extends FunctionVisibility,
> = {
  <
    ArgsValidator extends
      | Record<string, GenericValidator>
      | GenericValidator = Record<string, never>,
    ReturnsValidator extends GenericValidator | undefined = undefined,
    Output = ReturnsValidator extends GenericValidator
      ? Infer<ReturnsValidator>
      : any,
  >(func: {
    args?: ArgsValidator;
    returns?: ReturnsValidator;
    handler: (
      ctx: GenericActionCtx<DataModel>,
      args: ArgsObjectFor<ArgsValidator>,
    ) => Promise<Output> | Output;
  }): RegisteredAction<
    Visibility,
    ArgsObjectFor<ArgsValidator>,
    Promise<Awaited<Output>>
  >;
  <Output>(
    func: (
      ctx: GenericActionCtx<DataModel>,
      args: Record<string, any>,
    ) => Promise<Output> | Output,
  ): RegisteredAction<
    Visibility,
    Record<string, any>,
    Promise<Awaited<Output>>
  >;
};

export type HttpActionBuilder = (
  func: (ctx: GenericActionCtx<any>, request: Request) => Promise<Response>,
) => PublicHttpAction;

function makeFunctionBuilder<Kind extends FunctionType>(
  kind: Kind,
  visibility: FunctionVisibility,
) {
  return (input: any): any => {
    const isFn = typeof input === 'function';
    const handler = isFn ? input : input.handler;
    const argsValidator =
      !isFn && input.args !== undefined
        ? asObjectValidator(input.args)
        : undefined;
    const returnsValidator = !isFn ? input.returns : undefined;
    return {
      isStatecraftFunction: true,
      kind,
      visibility,
      isQuery: kind === 'query' ? true : undefined,
      isMutation: kind === 'mutation' ? true : undefined,
      isAction: kind === 'action' ? true : undefined,
      isPublic: visibility === 'public' ? true : undefined,
      isInternal: visibility === 'internal' ? true : undefined,
      argsValidator,
      returnsValidator,
      handler,
      _handler: handler,
    };
  };
}

export const queryGeneric: QueryBuilder<any, 'public'> = makeFunctionBuilder(
  'query',
  'public',
);
export const internalQueryGeneric: QueryBuilder<any, 'internal'> =
  makeFunctionBuilder('query', 'internal');
export const mutationGeneric: MutationBuilder<any, 'public'> =
  makeFunctionBuilder('mutation', 'public');
export const internalMutationGeneric: MutationBuilder<any, 'internal'> =
  makeFunctionBuilder('mutation', 'internal');
export const actionGeneric: ActionBuilder<any, 'public'> = makeFunctionBuilder(
  'action',
  'public',
);
export const internalActionGeneric: ActionBuilder<any, 'internal'> =
  makeFunctionBuilder('action', 'internal');

export const httpActionGeneric: HttpActionBuilder = (handler) => ({
  isStatecraftFunction: true,
  kind: 'httpAction',
  visibility: 'public',
  isHttp: true,
  handler,
  _handler: handler,
});

// ---------------------------------------------------------------------------
// API Type Mapping (`ApiFromModules`, `FilterApi`, `anyApi`, `getFunctionName`)
// ---------------------------------------------------------------------------

type FunctionReferenceFromExport<Export> =
  Export extends RegisteredQuery<infer Vis, infer Args, infer Out>
    ? FunctionReference<'query', Vis, Args, Awaited<Out>>
    : Export extends RegisteredMutation<infer Vis, infer Args, infer Out>
      ? FunctionReference<'mutation', Vis, Args, Awaited<Out>>
      : Export extends RegisteredAction<infer Vis, infer Args, infer Out>
        ? FunctionReference<'action', Vis, Args, Awaited<Out>>
        : never;

type ModuleApi<Mod> = {
  [K in keyof Mod as FunctionReferenceFromExport<Mod[K]> extends never
    ? never
    : K]: FunctionReferenceFromExport<Mod[K]>;
};

type NestModulePath<Path extends string, Value> =
  Path extends `${infer Head}/${infer Tail}`
    ? { [K in Head]: NestModulePath<Tail, Value> }
    : { [K in Path]: Value };

type UnionToIntersection<U> = (
  U extends any ? (k: U) => void : never
) extends (k: infer I) => void
  ? I
  : never;

export type ApiFromModules<AllModules extends Record<string, Record<string, any>>> =
  UnionToIntersection<
    {
      [ModPath in keyof AllModules & string]: keyof ModuleApi<
        AllModules[ModPath]
      > extends never
        ? Record<never, never>
        : NestModulePath<ModPath, ModuleApi<AllModules[ModPath]>>;
    }[keyof AllModules & string]
  >;

export type FilterApi<API, Predicate> = Expand<{
  [K in keyof API as API[K] extends Predicate
    ? K
    : API[K] extends FunctionReference<any, any, any, any>
      ? never
      : API[K] extends Record<string, any>
        ? keyof FilterApi<API[K], Predicate> extends never
          ? never
          : K
        : never]: API[K] extends Predicate
    ? API[K]
    : FilterApi<API[K], Predicate>;
}>;

function createApiProxy(pathParts: string[] = []): any {
  const target = () => {};
  return new Proxy(target, {
    get(_t, prop) {
      if (prop === functionName) {
        if (pathParts.length < 2) {
          throw new Error(
            `Invalid function reference path: ${pathParts.join('/')}`,
          );
        }
        const fn = pathParts[pathParts.length - 1]!;
        const mod = pathParts.slice(0, -1).join('/');
        return `${mod}:${fn}`;
      }
      if (typeof prop === 'symbol') {
        if (prop === Symbol.toPrimitive) {
          return () => {
            if (pathParts.length < 2) return pathParts.join('/');
            return `${pathParts.slice(0, -1).join('/')}:${pathParts[pathParts.length - 1]}`;
          };
        }
        return undefined;
      }
      if (prop === 'then' || prop === 'toJSON') {
        return undefined;
      }
      return createApiProxy([...pathParts, prop]);
    },
  });
}

export const anyApi: any = createApiProxy();

export function componentsGeneric(): any {
  return createApiProxy(['$component']);
}

export function getFunctionName(
  fnReference: FunctionReference<any, any, any, any> | string,
): string {
  if (typeof fnReference === 'string') return fnReference;
  const name = (fnReference as any)?.[functionName];
  if (typeof name === 'string') return name;
  throw new Error(`Expected a FunctionReference, received: ${String(fnReference)}`);
}

// ---------------------------------------------------------------------------
// HTTP Router (`httpRouter`)
// ---------------------------------------------------------------------------

export type RoutableMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'OPTIONS' | 'PATCH';

export type HttpRouteSpec =
  | {
      path: string;
      method: RoutableMethod;
      handler: PublicHttpAction;
    }
  | {
      pathPrefix: string;
      method: RoutableMethod;
      handler: PublicHttpAction;
    };

export class HttpRouter {
  readonly exactRoutes: Array<{
    path: string;
    method: RoutableMethod;
    handler: PublicHttpAction;
  }> = [];
  readonly prefixRoutes: Array<{
    pathPrefix: string;
    method: RoutableMethod;
    handler: PublicHttpAction;
  }> = [];

  route(spec: HttpRouteSpec): void {
    if ('path' in spec) {
      this.exactRoutes.push({
        path: spec.path,
        method: spec.method,
        handler: spec.handler,
      });
    } else {
      this.prefixRoutes.push({
        pathPrefix: spec.pathPrefix,
        method: spec.method,
        handler: spec.handler,
      });
    }
  }

  lookup(
    pathname: string,
    method: string,
  ): [PublicHttpAction, RoutableMethod, string] | null {
    const normalizedMethod = (method === 'HEAD' ? 'GET' : method.toUpperCase()) as RoutableMethod;
    for (const r of this.exactRoutes) {
      if (r.method === normalizedMethod && r.path === pathname) {
        return [r.handler, r.method, r.path];
      }
    }
    // Longest prefix wins, matching Backend HttpRouter behavior.
    let best: { pathPrefix: string; method: RoutableMethod; handler: PublicHttpAction } | null =
      null;
    for (const r of this.prefixRoutes) {
      if (r.method === normalizedMethod && pathname.startsWith(r.pathPrefix)) {
        if (!best || r.pathPrefix.length > best.pathPrefix.length) {
          best = r;
        }
      }
    }
    return best ? [best.handler, best.method, best.pathPrefix] : null;
  }
}

export function httpRouter(): HttpRouter {
  return new HttpRouter();
}

// ---------------------------------------------------------------------------
// Crons (`cronJobs`) & App Config (`defineApp`)
// ---------------------------------------------------------------------------

export interface CronJobSpec {
  readonly identifier: string;
  readonly intervalMs: number;
  readonly fnName: string;
  readonly args: Record<string, unknown>;
}

export class Crons {
  readonly jobs: CronJobSpec[] = [];

  interval<FuncRef extends SchedulableFunctionReference>(
    identifier: string,
    schedule: { seconds?: number; minutes?: number; hours?: number },
    functionReference: FuncRef,
    ...args: OptionalRestArgs<FuncRef>
  ): void {
    const intervalMs =
      ((schedule.hours ?? 0) * 3600 +
        (schedule.minutes ?? 0) * 60 +
        (schedule.seconds ?? 0)) *
      1000;
    if (intervalMs <= 0) {
      throw new Error(`Invalid cron interval for "${identifier}"`);
    }
    this.jobs.push({
      identifier,
      intervalMs,
      fnName: getFunctionName(functionReference),
      args: (args[0] as Record<string, unknown>) ?? {},
    });
  }
}

export function cronJobs(): Crons {
  return new Crons();
}

export function defineApp() {
  return {
    use(_component: unknown, _opts?: unknown) {},
  };
}
