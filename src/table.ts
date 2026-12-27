import { type Effect, Schema } from "effect";
import type { Model } from "effect/schema";
import type { DialectName } from "./dialect.ts";
import { fail } from "./errors.ts";
import type { QueryFilter } from "./filters.ts";

/** How a value behaves in JavaScript; drives operator translation. */
export type JsType =
  | "string"
  | "number"
  | "boolean"
  | "bigint"
  | "date"
  | "bytes"
  | "array"
  | "json"
  | "unknown";

export const TableTypeId: unique symbol = Symbol.for("effect-linq/Table") as never;

export interface Column {
  /** property name on the row */
  readonly key: string;
  /** column name in the database */
  readonly name: string;
  readonly schema: Schema.Top;
  /** type of the decoded value */
  readonly type: JsType;
  /** type of the value the driver returns */
  readonly wire: JsType;
  /** for an array column, the type of its elements as the driver returns them */
  readonly element: JsType | undefined;
  readonly nullable: boolean;
  /** the database fills it in when an insert leaves it out */
  readonly hasDefault: boolean;
  /** undefined when the schema has no transformation */
  readonly decode: ((value: unknown) => unknown) | undefined;
  readonly encode: ((value: unknown) => unknown) | undefined;
  /** Validates and encodes a value to be written; throws a `SchemaError`. */
  readonly write: (value: unknown) => unknown;
  /** what the context says about the column in the database */
  readonly declared: DeclaredColumn | undefined;
}

export interface DeclaredColumn {
  /** the type it was configured with, as opposed to one inferred for migrations */
  readonly type?: string | undefined;
  readonly defaultSql?: string | undefined;
  /** SQLite's `rowid`: it is there without being declared, and cannot be written */
  readonly rowId?: boolean | undefined;
}

export type Fields = { readonly [key: string]: Schema.Top };

export interface Table<
  Name extends string = string,
  F extends Fields = Fields,
  D extends keyof F = never,
> {
  /** phantom: the columns with a database default */
  readonly "~defaults"?: D;
  readonly [TableTypeId]: typeof TableTypeId;
  readonly name: Name;
  /** the database its context is for, when the context says so */
  readonly dialect: DialectName | undefined;
  readonly schema: string | undefined;
  readonly fields: F;
  readonly columns: { readonly [key: string]: Column };
  readonly columnList: ReadonlyArray<Column>;
  readonly primaryKey: ReadonlyArray<Column>;
  /** SQLite's `rowid`, when the model maps it */
  readonly rowId: Column | undefined;
  /** optimistic concurrency counter, see {@link TableOptions.version} */
  readonly version: Column | undefined;
  /** set when the table was declared from a `Model.Class`, see {@link ModelTable} */
  readonly model?: ModelInfo | undefined;
  /** what the database needs to know to create the table, see `Migrations` */
  readonly ddl?: TableDdl | undefined;
  /** query filters every query of a bound context applies, see `hasQueryFilter` */
  readonly filters?: ReadonlyArray<QueryFilter> | undefined;
}

/** What a table declared from a `Model.Class` knows beyond its columns. */
export interface ModelInfo {
  /** rows are created with this prototype, so they are instances of the class */
  readonly proto: object;
  /** Fills in what the application generates on insert (ids, timestamps) and validates. */
  readonly makeInsert: (
    input: unknown,
  ) => Effect.Effect<Record<string, unknown>, Schema.SchemaError>;
  /** Columns refreshed on every update, such as `Model.DateTimeUpdate`, with their new value. */
  readonly onUpdate: ReadonlyArray<{
    readonly col: Column;
    readonly make: Effect.Effect<unknown, Schema.SchemaError>;
  }>;
  /** Columns the application fills in on insert, such as `Model.DateTimeInsert`, with their value. */
  readonly onInsert?: ReadonlyArray<{
    readonly col: Column;
    readonly make: Effect.Effect<unknown, Schema.SchemaError>;
  }>;
  /** columns the application may not set in an update */
  readonly notUpdatable: ReadonlySet<string>;
}

export interface ColumnDdl {
  /** the database's type, such as `text` or `numeric(12,2)` */
  readonly type: string;
  readonly defaultSql: string | undefined;
  readonly identity: boolean;
}

export interface IndexDdl {
  readonly name: string;
  readonly columns: ReadonlyArray<string>;
  readonly unique: boolean;
}

export interface ForeignKeyDdl {
  readonly name: string;
  readonly columns: ReadonlyArray<string>;
  /** resolved lazily: the referenced table may be declared later */
  readonly references: () => { readonly table: AnyTable; readonly columns: ReadonlyArray<string> };
  readonly onDelete: "no action" | "restrict" | "cascade" | "set null" | "set default";
}

export interface TableDdl {
  /** by property name */
  readonly columns: { readonly [key: string]: ColumnDdl };
  readonly indexes: ReadonlyArray<IndexDdl>;
  readonly foreignKeys: ReadonlyArray<ForeignKeyDdl>;
  /** SQLite's `WITHOUT ROWID` */
  readonly withoutRowId?: boolean;
}

/** A table declared from a `Model.Class`: rows are instances, and writes follow its variants. */
export interface ModelTable<
  Name extends string,
  M extends Model.Any,
  Scoped extends string = never,
> extends Table<Name, M["fields"] & Fields, never> {
  readonly "~model"?: M;
  /** phantom: the columns `scopedBy` fills in on insert */
  readonly "~scoped"?: Scoped;
}

type ScopedOf<T> = T extends { readonly "~scoped"?: infer S } ? Extract<S, string> : never;

/** `I` with the columns a query filter fills in made optional. */
type WithScoped<I, S extends PropertyKey> = [S] extends [never]
  ? I
  : Omit<I, S & keyof I> & Partial<Pick<I, S & keyof I>>;

export type AnyTable = Table<string, any, any>;

type ModelOf<T> = T extends { readonly "~model"?: infer M } ? Exclude<M, undefined> : never;

/** The decoded row of a table. */
export type RowOf<T> = [ModelOf<T>] extends [never]
  ? T extends Table<string, infer F, any>
    ? { readonly [K in keyof F]: F[K]["Type"] }
    : never
  : ModelOf<T> extends { readonly Type: infer R }
    ? R
    : never;

type OptionalOnInsert<F extends Fields, D> = {
  [K in keyof F]: K extends D ? K : null extends F[K]["Encoded"] ? K : never;
}[keyof F];

/**
 * What `insert` accepts: nullable columns and columns declared in `defaults`
 * may be left out.
 */
export type InsertOf<T> = [ModelOf<T>] extends [never]
  ? PlainInsertOf<T>
  : ModelOf<T> extends { readonly insert: { readonly "~type.make.in": infer I } }
    ? WithScoped<I, ScopedOf<T>>
    : never;

type PlainInsertOf<T> =
  T extends Table<string, infer F, infer D>
    ? { readonly [K in Exclude<keyof F, OptionalOnInsert<F, D>>]: F[K]["Type"] } & {
        readonly [K in OptionalOnInsert<F, D>]?: F[K]["Type"];
      } extends infer O
      ? { readonly [K in keyof O]: O[K] }
      : never
    : never;

/** What `executeUpdate` accepts: any subset of the columns. */
export type UpdateOf<T> = [ModelOf<T>] extends [never]
  ? T extends Table<string, infer F, any>
    ? { readonly [K in keyof F]?: F[K]["Type"] }
    : never
  : ModelOf<T> extends { readonly update: { readonly Type: infer U } }
    ? { readonly [K in keyof U]?: U[K] }
    : never;

export interface TableOptions<F, D extends keyof F = never> {
  /**
   * Columns the database fills in when an insert leaves them out (identity
   * and serial columns, `DEFAULT now()`, ...). They become optional in `insert`.
   */
  readonly defaults?: ReadonlyArray<D>;
  /**
   * A number or bigint column used as an optimistic concurrency counter by
   * sessions: saving a changed row checks that it still has the value that
   * was read, and increments it.
   */
  readonly version?: keyof F & string;
  /** Postgres schema (defaults to the search path), or attached database of SQLite. */
  readonly schema?: string;
  /** The database, when the statements are to be shown without a client. */
  readonly dialect?: DialectName | undefined;
  /** Check what is read by its schema, also where the schema changes nothing. */
  readonly validateReads?: boolean | undefined;
  /** What is known about columns in the database. */
  readonly declared?: { readonly [K in keyof F]?: DeclaredColumn };
  /**
   * Columns stored as `json` or `jsonb` whose schema does not say so
   * (`Schema.Unknown`): their values are written as JSON.
   */
  readonly json?: ReadonlyArray<keyof F & string>;
  /**
   * Column names: a function of the property name, or a record of overrides.
   * Defaults to the property name. See {@link snakeCase}.
   */
  readonly columns?: ((key: string) => string) | { readonly [K in keyof F]?: string };
  /** Defaults to `id`. */
  readonly primaryKey?: (keyof F & string) | ReadonlyArray<keyof F & string>;
}

export const snakeCase = (key: string): string =>
  key.replace(/[A-Z]/g, (letter, index: number) => (index === 0 ? "" : "_") + letter.toLowerCase());

/** `Schema.Json` and `Schema.MutableJson`: any JSON value. */
export const isJsonSchema = (ast: any): boolean => {
  const id: unknown = ast?._tag === "Declaration" ? ast.annotations?.representation?.id : undefined;
  return id === "effect/schema/Json" || id === "effect/schema/MutableJson";
};

export const classify = (ast: any): JsType => {
  switch (ast._tag) {
    case "String":
    case "TemplateLiteral":
      return "string";
    case "Number":
      return "number";
    case "Boolean":
      return "boolean";
    case "BigInt":
      return "bigint";
    case "Literal":
      return typeof ast.literal === "string"
        ? "string"
        : typeof ast.literal === "number"
          ? "number"
          : typeof ast.literal === "boolean"
            ? "boolean"
            : typeof ast.literal === "bigint"
              ? "bigint"
              : "unknown";
    case "Arrays": {
      // an array of objects (or of arrays) can only be a JSON column
      const element = ast.rest?.[0] ?? ast.elements?.[0];
      const inner = element === undefined ? "unknown" : classify(element);
      return inner === "json" || inner === "array" ? "json" : "array";
    }
    case "Objects":
      return "json";
    case "Declaration": {
      const id: unknown = ast.annotations?.representation?.id;
      if (typeof id !== "string") return "unknown";
      if (isJsonSchema(ast)) return "json";
      if (id.endsWith("/Date") || id.includes("DateTime")) return "date";
      if (id.endsWith("/Uint8Array")) return "bytes";
      return "unknown";
    }
    case "Union": {
      let found: JsType | undefined;
      for (const member of ast.types) {
        if (member._tag === "Null" || member._tag === "Undefined") continue;
        const type = classify(member);
        if (found === undefined) found = type;
        else if (found !== type) return "unknown";
      }
      return found ?? "unknown";
    }
    default:
      return "unknown";
  }
};

const storedAsts = new WeakMap<Column, unknown>();

/** The schema of what a column stores, which is what JSON paths navigate. */
export const storedAst = (col: Column): unknown => {
  let ast = storedAsts.get(col);
  if (ast === undefined) {
    ast = (Schema.toEncoded(col.schema as any) as Schema.Top).ast;
    storedAsts.set(col, ast);
  }
  return ast;
};

const elementOf = (ast: any): JsType | undefined => {
  if (ast._tag === "Union") {
    const rest = ast.types.filter((t: any) => t._tag !== "Null" && t._tag !== "Undefined");
    return rest.length === 1 ? elementOf(rest[0]) : undefined;
  }
  if (ast._tag !== "Arrays" || ast.rest.length !== 1) return undefined;
  return classify(ast.rest[0]);
};

const INT_CHECKS = new Set([
  "effect/schema/isInt",
  "effect/schema/isInt32",
  "effect/schema/isUint32",
  "effect/schema/isUint8",
  "effect/schema/isInt16",
]);

/** Does the schema only accept integers? */
export const isInteger = (ast: any): boolean => {
  if (ast?._tag === "Union") return ast.types.some(isInteger);
  const visit = (check: any): boolean =>
    INT_CHECKS.has(check?.annotations?.representation?.id) ||
    (Array.isArray(check?.checks) && check.checks.some(visit));
  return Array.isArray(ast?.checks) && ast.checks.some(visit);
};

/** Is the column a number that is always an integer? */
export const isIntegerColumn = (col: Column): boolean =>
  col.wire === "number" && isInteger(storedAst(col));

const makeColumn = (
  key: string,
  name: string,
  schema: Schema.Top,
  hasDefault: boolean,
  json: boolean,
  declared: DeclaredColumn | undefined,
  validateReads: boolean,
): Column => {
  const encoded = Schema.toEncoded(schema as any) as Schema.Top;
  const transforms = encoded.ast !== schema.ast;
  const type = classify((Schema.toType(schema as any) as Schema.Top).ast);
  const wire = classify(encoded.ast);
  // A json or jsonb column whose schema does not say JSON (`Schema.Unknown`)
  // still stores JSON. One that encodes to text (`Model.JsonFromString`) is
  // left alone: the text is the JSON, and Postgres parses it.
  const stored = json && wire === "unknown";
  return {
    key,
    name,
    schema,
    type: stored && type === "unknown" ? "json" : type,
    wire: stored ? "json" : wire,
    element: elementOf(encoded.ast),
    nullable: Schema.is(encoded as any)(null),
    hasDefault,
    decode:
      transforms || validateReads ? (Schema.decodeUnknownSync(schema as any) as any) : undefined,
    encode: transforms ? (Schema.encodeUnknownSync(schema as any) as any) : undefined,
    write: Schema.encodeUnknownSync(schema as any) as any,
    declared,
  };
};

/**
 * Describes a table. `fields` is a record of schemas, or anything with a
 * `fields` property (a `Schema.Struct`, a `Schema.Class`, a `Model.Class`).
 *
 * Each schema decodes from what the Postgres driver returns for the column:
 * `number` for int4/float8, `bigint` for int8, `string` for numeric/uuid/date,
 * `Date` for timestamps, `Uint8Array` for bytea. SQLite's values are brought
 * to the same forms first, so one schema serves both.
 */
export const make = <const Name extends string, F extends Fields, const D extends keyof F = never>(
  name: Name,
  fields: F | { readonly fields: F },
  options: TableOptions<F, D> = {},
): Table<Name, F, D> => {
  const resolved: F =
    "fields" in fields && !Schema.isSchema((fields as any).fields)
      ? ((fields as any).fields as F)
      : (fields as F);
  const naming = options.columns;
  const defaults = new Set<PropertyKey>(options.defaults ?? []);
  const json = new Set<PropertyKey>(options.json ?? []);
  for (const key of defaults) {
    if (!(key in resolved)) return fail(`Table "${name}": default "${String(key)}" is not a field`);
  }
  // without a prototype: `constructor` or `toString` are not columns
  const columns: Record<string, Column> = Object.create(null);
  for (const key of Object.keys(resolved)) {
    const schema = resolved[key]!;
    if (!Schema.isSchema(schema)) {
      return fail(`Table "${name}": field "${key}" is not a Schema`);
    }
    const columnName = typeof naming === "function" ? naming(key) : ((naming as any)?.[key] ?? key);
    columns[key] = makeColumn(
      key,
      columnName,
      schema,
      defaults.has(key),
      json.has(key),
      options.declared?.[key],
      options.validateReads ?? false,
    );
  }
  const keys =
    options.primaryKey === undefined
      ? "id" in columns
        ? ["id"]
        : []
      : typeof options.primaryKey === "string"
        ? [options.primaryKey]
        : [...options.primaryKey];
  const primaryKey = keys.map(
    (key) => columns[key] ?? fail(`Table "${name}": primary key "${key}" is not a field`),
  );
  let version: Column | undefined;
  if (options.version !== undefined) {
    version =
      columns[options.version] ??
      fail(`Table "${name}": version column "${options.version}" is not a field`);
    if (version.type !== "number" && version.type !== "bigint") {
      return fail(`Table "${name}": the version column must be a number or a bigint`);
    }
  }
  return {
    version,
    rowId: Object.values(columns).find((col) => col.declared?.rowId),
    [TableTypeId]: TableTypeId,
    name,
    dialect: options.dialect,
    schema: options.schema,
    fields: resolved,
    columns,
    columnList: Object.values(columns),
    primaryKey,
  };
};

export const isTable = (u: unknown): u is AnyTable =>
  typeof u === "object" && u !== null && TableTypeId in u;
