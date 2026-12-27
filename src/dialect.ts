/**
 * What differs between databases, behind one interface. The translator, the
 * writes, the sessions and the migrations ask the dialect for the SQL of an
 * operation and for how a value travels; none of them knows which database it
 * is. There is one implementation per database, in `dialects/`.
 */
import { SqlClient } from "effect/sql/SqlClient";
import { postgres } from "./dialects/postgres.ts";
import { sqlite } from "./dialects/sqlite.ts";
import { fail } from "./errors.ts";
import type { Diff, Snapshot } from "./migrations.ts";
import type { Frag } from "./sql.ts";
import type { AnyTable, Column, JsType } from "./table.ts";
import type { Lock, ScalarSym, Translator } from "./translate.ts";

export type DialectName = "postgres" | "sqlite";

/** A piece of a date, as `Date`'s getters name them; months count from 0 and days from 1. */
export type DatePart = "year" | "month" | "day" | "dow" | "hour" | "minute" | "second";

/** A value on its way from the database to the reader of a row. */
export interface Selected {
  readonly sql: Frag;
  /** gives the schema's encoded form of what the driver returned */
  readonly pre?: ((value: any) => unknown) | undefined;
  /** inside a JSON row: the SQL that puts the selected column into the JSON */
  readonly embed?: ((ref: string) => Frag) | undefined;
}

/** By column index, how each column of a subquery goes into a JSON row. */
export type Embedding = Map<number, (ref: string) => Frag>;

/** A JSON property or element: its container, and the name or index. */
export interface JsonStep {
  readonly base: Frag;
  readonly key: string | number;
}

/** One UPDATE or DELETE for many rows, each with values of its own. */
export interface BatchWrite {
  readonly table: AnyTable;
  /** the columns that identify a row, and the ones that change */
  readonly keys: ReadonlyArray<Column>;
  readonly changed: ReadonlyArray<Column>;
  /** a `(…)` per row: the keys, then the changed columns */
  readonly rows: ReadonlyArray<Frag>;
  /** a column that is incremented, too */
  readonly increment: Column | undefined;
  /** further conditions over the row `t`, each with its ` AND ` */
  readonly filters: ReadonlyArray<Frag>;
}

export interface Dialect {
  readonly name: DialectName;
  /** the name to show in messages */
  readonly title: string;
  /** the most bind parameters a statement can have */
  readonly maxParams: number;

  // ----- parameters and stored values

  /**
   * The placeholder of a parameter; `cast` is a hint of its type, and `again`
   * says that the statement has had the parameter already.
   */
  readonly placeholder: (index: number, cast: string | undefined, again: boolean) => string;
  /** The last word on what the driver is given for a parameter. */
  readonly bind: (value: unknown) => unknown;
  /** What is bound for a value of a column, given in the schema's encoded form. */
  readonly stored: (col: Column, encoded: unknown) => unknown;
  /** A value written to a column. `typed: false`: the context gives the parameter its type. */
  readonly store: (col: Column, encoded: unknown, typed: boolean) => Frag;
  /** An expression written to a column. */
  readonly assigned: (value: ScalarSym, col: Column) => Frag;
  /** Are both values represented alike, so that they can be compared or alternate? */
  readonly sameForm: (a: ScalarSym, b: ScalarSym) => boolean;
  /** The value in the representation computed values have, whatever its column stores. */
  readonly plain: (value: ScalarSym) => ScalarSym;

  // ----- reading rows

  readonly read: (value: ScalarSym) => Selected;
  /** The same inside a nested collection, which travels as JSON. */
  readonly readNested: (value: ScalarSym) => Selected;
  /** Where the reader finds a column in a JSON row. */
  readonly rowKey: (index: number) => string | number;
  /** The rows of `(inner) AS alias` as one JSON array. */
  readonly jsonRows: (inner: Frag, alias: string, count: number, embed: Embedding) => Frag;
  /** The only row of `(inner) AS alias` as JSON, or NULL. */
  readonly jsonRow: (inner: Frag, alias: string, count: number, embed: Embedding) => Frag;

  // ----- clauses

  readonly page: (limit: number | null, offset: number | null) => string;
  /** Fails when the database has no row locks. `of`: the table to lock, when there are joins. */
  readonly lock: (lock: Lock, of: string | undefined) => Frag;
  /** Fails when a query is built with a lock the database does not have. */
  readonly checkLock: () => void;
  /** Is there `DISTINCT ON`? Otherwise the rows are numbered by a window function. */
  readonly distinctOn: boolean;
  /** Both sides of a union; `bare` sides have neither ORDER BY nor paging. */
  readonly union: (
    left: { readonly sql: Frag; readonly bare: boolean },
    right: { readonly sql: Frag; readonly bare: boolean },
    all: boolean,
  ) => Frag;
  /** A correlated subquery in FROM. `undefined`: `LATERAL`. */
  readonly lateral:
    | {
        /** column `index` of the subquery, seen from outside */
        readonly column: (alias: string, index: number, type: JsType) => string;
        /** how a column of the type goes into the row */
        readonly embed: (type: JsType) => ((ref: string) => Frag) | undefined;
        /** what a stored column counts as for these two */
        readonly typeOf: (col: Column) => JsType;
        readonly from: (inner: Frag, alias: string, count: number, embed: Embedding) => Frag;
      }
    | undefined;

  // ----- writes

  /**
   * The value of a column that one row of several leaves out. Undefined when it
   * cannot be written: such a row needs a statement without the column.
   */
  readonly defaultValue: (table: AnyTable, col: Column) => Frag | undefined;
  /** Must an `INSERT … SELECT` with `ON CONFLICT` have a WHERE clause? */
  readonly conflictNeedsWhere: boolean;
  /** How RETURNING refers to a column of the written table. */
  readonly returned: ((table: AnyTable, col: Column) => string) | undefined;
  /** `undefined`: the driver reports the affected rows. Otherwise the clause to count them by. */
  readonly counting: string | undefined;
  readonly updateRows: (write: BatchWrite) => Frag;
  readonly deleteRows: (write: BatchWrite) => Frag;

  // ----- operators and functions

  /** Null-safe equality. */
  readonly same: (l: Frag, r: Frag, negate: boolean) => Frag;
  /** Equality of two values, neither or one of which can be null. */
  readonly equal: (l: ScalarSym, r: ScalarSym) => readonly [Frag, Frag];
  /** `value IN (a JavaScript array without nulls)`. */
  readonly inList: (t: Translator, value: ScalarSym, list: ReadonlyArray<unknown>) => Frag;
  /** An array column has the element. */
  readonly arrayHas: (array: ScalarSym, element: ScalarSym) => Frag;
  readonly length: (value: ScalarSym) => Frag;
  readonly divide: (l: ScalarSym, r: ScalarSym) => { sql: Frag; nullable: boolean };
  readonly remainder: (
    l: ScalarSym,
    r: ScalarSym,
    type: JsType,
  ) => { sql: Frag; nullable: boolean };
  /** The value as a JavaScript number: `Number(x)`, `+x`. */
  readonly toNumber: (value: ScalarSym) => { sql: Frag; nullable: boolean };
  /** The value as text, NULL staying NULL: `String(x)`, `${x}`. */
  readonly toText: (value: ScalarSym) => Frag;
  /** `toString()` of a string. */
  readonly stringToString: (value: Frag) => Frag;
  readonly toFixed: (value: Frag, digits: Frag) => Frag;
  /** Is the result NULL where the square root or power is not a number? */
  readonly nanIsNull: boolean;
  readonly greatest: (values: ReadonlyArray<Frag>) => Frag;
  readonly least: (values: ReadonlyArray<Frag>) => Frag;

  readonly startsWith: (value: Frag, other: Frag | { readonly text: string }) => Frag;
  readonly endsWith: (value: Frag, other: Frag | { readonly text: string }) => Frag;
  readonly includes: (value: Frag, other: Frag | { readonly text: string }) => Frag;
  readonly charAt: (value: Frag, index: Frag) => Frag;
  /** `indexOf`: -1 when it is not there. */
  readonly indexOf: (value: Frag, other: Frag) => Frag;
  readonly trim: (value: Frag, side: "both" | "start" | "end") => Frag;
  /** `substring` and `slice`; the bounds are constants that are not negative, or expressions. */
  readonly slice: (value: Frag, from: Bound, to: Bound | undefined, fromEnd: boolean) => Frag;
  readonly pad: (value: Frag, side: "start" | "end", length: Frag, fill: Frag | undefined) => Frag;

  readonly now: Frag;
  readonly millis: (date: ScalarSym) => Frag;
  readonly millisBetween: (l: ScalarSym, r: ScalarSym) => Frag;
  readonly isoText: (date: ScalarSym) => Frag;
  /** `utc: false`: in the time zone of the session. */
  readonly datePart: (date: ScalarSym, part: DatePart, utc: boolean) => Frag;

  readonly count: (what: Frag, filter: Frag) => Frag;
  /** `filter`: over the rows of a group; `undefined`: over a query. */
  readonly average: (what: Frag, filter: Frag | undefined) => Frag;
  /** Does the condition hold for some, or for every, row of the group? */
  readonly aggregateBool: (test: Frag, filter: Frag, some: boolean) => Frag;

  // ----- JSON

  readonly jsonValue: (step: JsonStep) => Frag;
  /** The value as text, a number or a boolean, as its schema says. */
  readonly jsonScalar: (step: JsonStep, type: "string" | "number" | "boolean") => Frag;
  /** The same where no schema says what is stored: NULL when it is something else. */
  readonly jsonUntyped: (step: JsonStep, type: "string" | "number" | "boolean") => Frag;
  /** NULL when the value is missing or a JSON `null`. */
  readonly jsonPresence: (step: JsonStep) => Frag;
  readonly jsonLength: (value: Frag) => Frag;
  readonly jsonContains: (json: Frag, value: Frag | { readonly json: string }) => Frag;
  readonly jsonHasKey: (json: Frag, key: Frag) => Frag;
  /** A value as JSON, for `jsonWith` and `jsonList`. NULL is the JSON `null`. */
  readonly toJson: (value: ScalarSym) => Frag;
  /** A constant as JSON, given as its text. */
  readonly jsonConstant: (text: string) => Frag;
  /**
   * The object with some keys set and others removed. `base: undefined`: a new
   * object. `certain: false`: what is no object, or missing, counts as `{}`.
   */
  readonly jsonWith: (
    base: { readonly sql: Frag; readonly certain: boolean } | undefined,
    set: ReadonlyArray<readonly [key: string, value: Frag]>,
    removed: ReadonlyArray<string>,
  ) => Frag;
  readonly jsonList: (items: ReadonlyArray<Frag>) => Frag;

  // ----- `Sql.like`, `Sql.ilike`, `Sql.literal`

  readonly like: (
    value: Frag,
    pattern: Frag,
    constant: string | undefined,
    caseSensitive: boolean,
  ) => Frag;
  readonly textLiteral: (value: string) => string;

  // ----- schema

  /** The type of a column whose schema implies one. `undefined`: it has to be stated. */
  readonly columnType: (kind: ColumnKind) => string | undefined;
  /** Can the database number a key of this type by itself? */
  readonly isIdentityType: (type: string | undefined) => boolean;
  /** Has the table's insertion order a column (`isRowId()`)? */
  readonly rowId: string | undefined;
  readonly diff: (from: Snapshot, to: Snapshot) => Diff;
}

export interface Bound {
  readonly sql: Frag;
  readonly constant: boolean;
}

export interface ColumnKind {
  readonly wire: JsType;
  readonly type: JsType;
  readonly integer: boolean;
  readonly element: { readonly type: JsType; readonly integer: boolean } | undefined;
}

const DIALECTS: Record<DialectName, Dialect> = { postgres, sqlite };

export const dialectNamed = (name: DialectName | undefined): Dialect =>
  DIALECTS[name ?? "postgres"] ?? fail(`unknown dialect "${String(name)}"`);

const BY_CLIENT = {
  pg: () => postgres,
  sqlite: () => sqlite,
  orElse: () => fail("effect-linq runs on Postgres and SQLite clients of Effect SQL only"),
};

/** The dialect of an Effect SQL client, which knows it (a stand-in that only shows SQL may not). */
export const dialectOf = (client: SqlClient): Dialect =>
  client.onDialectOrElse?.(BY_CLIENT) ?? postgres;

/**
 * The dialect of a table's statements on `client`. A context that names its
 * dialect does not run on a client of another one: its column types would lie.
 */
export const dialectFor = (table: AnyTable, client: SqlClient | undefined): Dialect => {
  const dialect = client === undefined ? dialectNamed(table.dialect) : dialectOf(client);
  if (table.rowId !== undefined && dialect.rowId === undefined) {
    fail(
      `"${table.name}.${table.rowId.key}" is SQLite's rowid, which ${dialect.title} does not have`,
    );
  }
  if (table.dialect !== undefined && table.dialect !== dialect.name) {
    fail(
      `"${table.name}" belongs to a context for ${dialectNamed(table.dialect).title}, ` +
        `but the client is for ${dialect.title}`,
    );
  }
  return dialect;
};
