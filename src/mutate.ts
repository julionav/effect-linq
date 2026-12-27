/**
 * INSERT, UPDATE and DELETE. Each call is one explicit, set-based statement:
 * there is no change tracking and no unit of work. The rows to change are
 * described by the same queries (and the same lambdas) that read them.
 */
import type { Dialect } from "./dialect.ts";
import { fail } from "./errors.ts";
import { checkScoped, fillScoped, scopedColumns } from "./filters.ts";
import { compileFrag, type Frag, ident, join } from "./sql.ts";
import type { AnyTable, Column } from "./table.ts";
import {
  aliased,
  type Callable,
  Deferred,
  type EntitySym,
  type Plan,
  type QuerySource,
  Select,
  type Sym,
  tableName,
  Translator,
} from "./translate.ts";

/** Column values: a lambda over the row, or a plain object. */
export type Values = { readonly fn: Callable } | { readonly value: unknown };

/** `undefined`: return the number of affected rows. `fn: undefined`: the whole row. */
export type Returning =
  | { readonly fn: Callable | undefined }
  /** only these columns: what a session needs back from an insert */
  | { readonly columns: ReadonlyArray<Column> }
  | undefined;

export interface Conflict {
  /** property names of the columns of the unique constraint */
  readonly target: ReadonlyArray<string> | undefined;
  /** `undefined`: DO NOTHING. `values: undefined`: overwrite with the inserted values. */
  readonly update:
    | {
        readonly values: Values | undefined;
        /** `DO UPDATE … WHERE`: over the existing row and the proposed one */
        readonly where?: Callable | undefined;
      }
    | undefined;
  /** `ON CONFLICT (…) WHERE`: the predicate of a partial unique index, over the row */
  readonly targetWhere?: Callable | undefined;
}

export interface WriteOptions {
  /** Allow the statement to run without any condition, on every row. */
  readonly unfiltered?: boolean;
}

/** A plain value as a bind parameter of the column's type. */
export const bind = (
  dialect: Dialect,
  col: Column,
  value: unknown,
  typed = true,
  validated = false,
): Frag => {
  // SchemaError propagates: the caller turns it into a typed failure.
  // A value its model already validated only needs encoding, if anything.
  const encoded = validated
    ? col.encode === undefined || value === null
      ? value
      : col.encode(value)
    : col.write(value);
  if (encoded === null || encoded === undefined) return "NULL";
  return dialect.store(col, encoded, typed);
};

const column = (table: AnyTable, key: string, operator: string): Column =>
  table.columns[key] ?? fail(`${operator}: "${key}" is not a column of "${table.name}"`);

interface Assignment {
  readonly col: Column;
  readonly sql: Frag;
  /** does not depend on any row */
  readonly constant: boolean;
}

const assignments = (
  t: Translator,
  values: Values,
  args: ReadonlyArray<Sym>,
  target: EntitySym,
  operator: string,
  extra?: OnUpdateValues,
): Array<Assignment> => {
  let entries: Array<readonly [string, Sym]>;
  if ("fn" in values) {
    const sym = t.apply(values.fn, args);
    if (sym.k === "object") entries = [...sym.props];
    else if (sym.k === "const" && typeof sym.value === "object" && sym.value !== null) {
      entries = Object.entries(sym.value).map(([key, value]) => [key, t.captured(value)] as const);
    } else return fail(`${operator}: the lambda must return an object of column values`);
  } else {
    if (typeof values.value !== "object" || values.value === null) {
      return fail(`${operator} expects an object of column values, or a lambda returning one`);
    }
    entries = Object.entries(values.value).map(([key, value]) => [key, t.captured(value)] as const);
  }
  const out: Array<Assignment> = [];
  const model = target.table.model;
  const scoped = new Map(scopedColumns(target.table, t.scope));
  for (const [key, sym] of entries) {
    const col = column(target.table, key, operator);
    // a row may not be moved out of the query filter's scope
    if (scoped.has(col) && !(sym.k === "const" && sym.value === undefined)) {
      if (sym.k !== "const") {
        return fail(
          `${operator}: "${target.table.name}.${key}" is scoped by a query filter; ` +
            "it can only be set to the filter's parameter",
        );
      }
      checkScoped(target.table, col, sym.value, scoped.get(col), operator);
    }
    if (model?.notUpdatable.has(key) && !(sym.k === "const" && sym.value === undefined)) {
      fail(`${operator}: "${key}" cannot be updated (it is not in the model's update variant)`);
    }
    if (sym.k === "const") {
      if (sym.value === undefined) continue;
      out.push({ col, sql: bind(t.dialect, col, sym.value), constant: true });
    } else {
      const built = col.wire === "json" && t.isBuilt(sym);
      out.push({
        col,
        sql: built
          ? t.jsonOf(sym, [(col.schema as any).ast])
          : t.dialect.assigned(t.scalar(sym, t.member(target, key)), col),
        constant: false,
      });
    }
  }
  if (out.length === 0) fail(`${operator}: no column values were given`);
  // columns the model refreshes on every update, unless they were given
  if (extra !== undefined) {
    for (const [col, value] of extra) {
      if (!out.some((item) => item.col === col)) {
        out.push({ col, sql: bind(t.dialect, col, value), constant: true });
      }
    }
  }
  return out;
};

/** Values for the columns a model refreshes on update (`Model.DateTimeUpdate`). */
export type OnUpdateValues = ReadonlyArray<readonly [Column, unknown]>;

const setClause = (items: ReadonlyArray<Assignment>): Frag =>
  join(
    items.map((item) => [ident(item.col.name), " = ", item.sql]),
    ", ",
  );

/** A statement whose result is the number of rows it affected. */
export const counted = (dialect: Dialect, statement: Frag): Plan =>
  dialect.counting === undefined
    ? { ...compileFrag(statement, dialect), count: true, read: () => 0 }
    : {
        ...compileFrag([statement, dialect.counting], dialect),
        read: (rows) => rows.length,
      };

/**
 * Appends RETURNING (or wraps the statement to count the rows it changed) and
 * builds the plan. `target` is the row as it is after the statement.
 */
const finish = (
  t: Translator,
  statement: Frag,
  target: EntitySym,
  returning: Returning,
  single: boolean,
): Plan => {
  if (returning === undefined) return counted(t.dialect, statement);
  const { returned } = t.dialect;
  if (returned !== undefined) {
    target = { ...target, ref: (col) => returned(target.table, col), navs: new Map() };
  }
  const joins = target.owner.joins.length;
  const columns: Array<Frag> = [];
  const shape: Sym =
    "columns" in returning
      ? {
          k: "object",
          props: new Map(returning.columns.map((col) => [col.key, t.member(target, col.key)])),
        }
      : returning.fn === undefined
        ? target
        : t.apply(returning.fn, [target]);
  const reader = t.plan(shape, columns);
  if (target.owner.joins.length !== joins) {
    fail(
      "returning() cannot follow a to-one relation (RETURNING has no joins); " +
        "return the key and query the relation separately",
    );
  }
  const compiled = compileFrag([statement, " RETURNING ", aliased(columns)], t.dialect);
  return {
    ...compiled,
    read: (rows) => {
      if (single) return rows.length === 0 ? undefined : reader(rows[0] as never);
      const out: Array<unknown> = [];
      for (let i = 0; i < rows.length; i++) out.push(reader(rows[i] as never));
      return out;
    },
  };
};

// ------------------------------------------------------------------ insert

/** Rows per INSERT statement so that the database's parameter limit holds. */
export const insertBatchSize = (dialect: Dialect, table: AnyTable): number =>
  Math.max(1, Math.min(5000, Math.floor(dialect.maxParams / Math.max(1, table.columnList.length))));

/**
 * The rows of each INSERT statement: as many as the parameter limit allows and,
 * where the database cannot say DEFAULT for one row, only rows that leave out
 * the same columns. The order of the rows is kept.
 */
export const insertBatches = <A>(
  dialect: Dialect,
  table: AnyTable,
  items: ReadonlyArray<A>,
  rowOf: (item: A) => unknown,
): ReadonlyArray<ReadonlyArray<A>> => {
  const size = insertBatchSize(dialect, table);
  const unnamed = table.columnList.filter((col) => dialect.defaultValue(table, col) === undefined);
  const batches: Array<Array<A>> = [];
  let last: string | undefined;
  for (const item of items) {
    const row = rowOf(item) as Record<string, unknown> | null;
    const leftOut = unnamed
      .filter((col) => row?.[col.key] === undefined)
      .map((col) => col.key)
      .join();
    const batch = batches.at(-1);
    if (batch === undefined || batch.length >= size || leftOut !== last) batches.push([item]);
    else batch.push(item);
    last = leftOut;
  }
  return batches;
};

export const compileInsert = (
  dialect: Dialect,
  source: QuerySource,
  rows: ReadonlyArray<unknown>,
  conflict: Conflict | undefined,
  returning: Returning,
  single: boolean,
  /** the rows went through the model's insert variant already */
  validated = false,
): Plan => {
  const table = source.table;
  if (source.ops.length > 0) fail("insert() must be called on a table, not on a query");
  // the columns a query filter scopes take the filter's parameter
  rows = rows.map((row) => fillScoped(table, source.scope, row, "insert()"));
  const used = new Set<Column>();
  for (const row of rows) {
    if (typeof row !== "object" || row === null) return fail("insert() expects objects");
    for (const key of Object.keys(row)) {
      const col = column(table, key, "insert()");
      if ((row as any)[key] !== undefined) used.add(col);
    }
    for (const col of table.columnList) {
      if ((row as any)[col.key] === undefined && !col.nullable && !col.hasDefault) {
        fail(
          `insert(): "${col.key}" is required by "${table.name}". ` +
            `If the database fills it in, list it in the table's "defaults".`,
        );
      }
    }
  }
  // every statement needs a column list; DEFAULT fills in what is left out
  const cols =
    used.size === 0
      ? [table.columnList.find((c) => dialect.defaultValue(table, c)) ?? table.columnList[0]!]
      : table.columnList.filter((c) => used.has(c));
  const t = new Translator(dialect, source.scope);
  const alias = t.alias("t");
  const target = t.entity(table, source.rels, alias, new Select(), false);
  const statement: Array<Frag> = [
    "INSERT INTO ",
    tableName(table),
    " AS ",
    ident(alias),
    " (",
    cols.map((col) => ident(col.name)).join(", "),
    ") VALUES ",
    join(
      rows.map((row) => [
        "(",
        join(
          cols.map((col) => {
            const value = (row as any)[col.key];
            if (value === undefined) {
              return (
                dialect.defaultValue(table, col) ??
                fail(
                  `insert(): only some of the rows give "${col.key}" of "${table.name}", which ` +
                    `takes more than one statement in ${dialect.title}`,
                )
              );
            }
            // a SQL expression such as Sql.now()
            if (value instanceof Deferred) {
              return dialect.assigned(t.scalar(t.captured(value)), col);
            }
            return bind(t.dialect, col, value, true, validated);
          }),
          ", ",
        ),
        ")",
      ]),
      ", ",
    ),
  ];
  if (conflict !== undefined) statement.push(onConflict(t, source, target, cols, conflict));
  return finish(t, statement, target, returning, single);
};

/**
 * `INSERT INTO table (…) SELECT …`: the rows of a query projected to the
 * table's columns, in one statement. `generated` are values for columns the
 * application fills in on insert (`Model.DateTimeInsert`) when the projection
 * leaves them out.
 */
export const compileInsertFrom = (
  dialect: Dialect,
  source: QuerySource,
  rows: QuerySource,
  conflict: Conflict | undefined,
  returning: Returning,
  generated: OnUpdateValues = [],
): Plan => {
  const table = source.table;
  if (source.ops.length > 0) fail("insertFrom() must be called on a table, not on a query");
  const t = new Translator(dialect, source.scope);
  const select = t.build(rows);
  const shape = select.shape;
  if (shape.k !== "object") {
    return fail(
      "insertFrom() expects a query projected to the table's columns: " +
        "query.select((r) => ({ column: value, … }))",
    );
  }
  const cols: Array<Column> = [];
  const values: Array<Frag> = [];
  for (const [key, sym] of shape.props) {
    const col = column(table, key, "insertFrom()");
    if (sym.k === "const") {
      if (sym.value === undefined) continue;
      cols.push(col);
      values.push(bind(t.dialect, col, sym.value));
    } else {
      cols.push(col);
      values.push(dialect.assigned(t.scalar(sym), col));
    }
  }
  // the columns a query filter scopes take the filter's parameter
  for (const [col, value] of scopedColumns(table, t.scope)) {
    const at = cols.indexOf(col);
    if (at < 0) {
      cols.push(col);
      values.push(bind(t.dialect, col, value));
      continue;
    }
    const sym = shape.props.get(col.key)!;
    if (sym.k !== "const") {
      return fail(
        `insertFrom(): "${table.name}.${col.key}" is scoped by a query filter and filled in ` +
          "from its parameter; leave it out of the projection",
      );
    }
    checkScoped(table, col, sym.value, value, "insertFrom()");
  }
  for (const [col, value] of generated) {
    if (!cols.includes(col)) {
      cols.push(col);
      values.push(bind(t.dialect, col, value, true, true));
    }
  }
  for (const col of table.columnList) {
    if (!cols.includes(col) && !col.nullable && !col.hasDefault) {
      fail(`insertFrom(): "${col.key}" is required by "${table.name}"; select a value for it`);
    }
  }
  if (cols.length === 0) fail("insertFrom(): the projection has no columns");
  // otherwise SQLite reads ON as the condition of a join
  if (conflict !== undefined && dialect.conflictNeedsWhere && select.where.length === 0) {
    select.where.push("TRUE");
  }
  const alias = t.alias("t");
  const target = t.entity(table, source.rels, alias, new Select(), false);
  const statement: Array<Frag> = [
    "INSERT INTO ",
    tableName(table),
    " AS ",
    ident(alias),
    " (",
    cols.map((col) => ident(col.name)).join(", "),
    ") ",
    t.render(select, join(values, ", ")),
  ];
  if (conflict !== undefined) statement.push(onConflict(t, source, target, cols, conflict));
  return finish(t, statement, target, returning, false);
};

/** `ON CONFLICT …` of an insert; `cols` are the columns it inserts. */
const onConflict = (
  t: Translator,
  source: QuerySource,
  target: EntitySym,
  cols: ReadonlyArray<Column>,
  conflict: Conflict,
): Frag => {
  const table = source.table;
  const statement: Array<Frag> = [" ON CONFLICT"];
  if (conflict.target !== undefined) {
    const keys = conflict.target.map((key) => column(table, key, "onConflict"));
    statement.push(" (", keys.map((col) => ident(col.name)).join(", "), ")");
  }
  if (conflict.targetWhere !== undefined) {
    if (conflict.target === undefined)
      fail("onConflict: targetWhere needs the conflicting columns");
    // the predicate of the index: its columns are not qualified
    const row: EntitySym = { ...target, ref: (col) => ident(col.name), navs: new Map() };
    const test = t.apply(conflict.targetWhere, [row]);
    if (target.owner.joins.length > 0) fail("onConflict: targetWhere cannot follow a relation");
    if (!(test.k === "const" && test.value === true)) statement.push(" WHERE ", t.bool(test));
  }
  if (conflict.update === undefined) {
    statement.push(" DO NOTHING");
  } else {
    if (conflict.target === undefined) fail("onConflictDoUpdate needs the conflicting columns");
    const proposed = t.entity(table, source.rels, "excluded", target.owner, false);
    let items: Array<Assignment>;
    if (conflict.update.values === undefined) {
      const keys = new Set(conflict.target);
      items = cols
        .filter((col) => !keys.has(col.key))
        .map((col) => ({ col, sql: proposed.ref(col), constant: false }));
      if (items.length === 0) fail("onConflictDoUpdate: there is no column left to update");
    } else {
      items = assignments(
        t,
        conflict.update.values,
        [target, proposed],
        target,
        "onConflictDoUpdate",
      );
    }
    if (target.owner.joins.length > 0) fail("onConflictDoUpdate cannot follow a to-one relation");
    statement.push(" DO UPDATE SET ", setClause(items));
    const where: Array<Frag> = [];
    if (conflict.update.where !== undefined) {
      const test = t.apply(conflict.update.where, [target, proposed]);
      if (target.owner.joins.length > 0) {
        fail("onConflictDoUpdate: where cannot follow a to-one relation");
      }
      if (!(test.k === "const" && test.value === true)) where.push(t.bool(test));
    }
    // a conflicting row the query filters hide is left as it is
    where.push(...t.filters(target));
    if (where.length > 0) statement.push(" WHERE ", join(where, " AND "));
  }
  return statement;
};

// ------------------------------------------------------- update and delete

interface Scope {
  readonly t: Translator;
  readonly select: Select;
  readonly row: EntitySym;
}

const scope = (dialect: Dialect, source: QuerySource, operator: string): Scope => {
  const t = new Translator(dialect, source.scope);
  const select = t.build(source);
  const row = select.shape;
  if (row.k !== "entity" || row.table !== source.table || row.nullable) {
    return fail(
      `${operator} applies to rows of "${source.table.name}"; ` +
        "the query must not project or group them (remove select/groupBy)",
    );
  }
  return { t, select, row };
};

/** Can the query be the statement's own WHERE clause? */
const isDirect = ({ select, row }: Scope): boolean =>
  !select.derived &&
  row.owner === select &&
  select.joins.length === 0 &&
  select.groupBy === null &&
  select.limit === null &&
  select.offset === null &&
  select.lock === null &&
  select.distinctOn === null &&
  !select.distinct;

const guard = (select: Select, options: WriteOptions | undefined, operator: string): void => {
  // A LEFT JOIN (a to-one relation that was navigated) removes no rows, and
  // neither does DISTINCT or an ORDER BY: only these narrow the statement.
  // the query filters do not count: they narrow every statement the same way
  const narrowed =
    select.where.length > select.filtered ||
    select.having.length > 0 ||
    select.limit !== null ||
    select.offset !== null ||
    select.derived ||
    select.joins.some((j) => j.kind !== "LEFT JOIN");
  if (!narrowed && !options?.unfiltered) {
    fail(
      `${operator} would affect every row of the table (there is no condition, or it folded ` +
        "away). Pass { unfiltered: true } if that is intended.",
    );
  }
};

const primaryKey = (table: AnyTable, operator: string): ReadonlyArray<Column> =>
  table.primaryKey.length > 0
    ? table.primaryKey
    : fail(
        `${operator} on a query with joins or paging needs "${table.name}" to have a primary key`,
      );

export const compileUpdate = (
  dialect: Dialect,
  source: QuerySource,
  values: Values,
  returning: Returning,
  options?: WriteOptions,
  onUpdate?: OnUpdateValues,
): Plan => {
  const s = scope(dialect, source, "executeUpdate()");
  const { t, select, row } = s;
  const table = source.table;
  const items = assignments(t, values, [row], row, "executeUpdate()", onUpdate);
  if (isDirect(s)) {
    guard(select, options, "executeUpdate()");
    const statement: Array<Frag> = ["UPDATE ", select.from, " SET ", setClause(items)];
    if (select.where.length > 0) statement.push(" WHERE ", join(select.where, " AND "));
    return finish(t, statement, row, returning, false);
  }
  // The query has joins, paging or grouping of its own: compute the keys and
  // the new values in a subquery, and join the table to it.
  guard(select, options, "executeUpdate()");
  const pk = primaryKey(table, "executeUpdate()");
  const alias = t.alias("u");
  const from = t.alias("s");
  const target = t.entity(table, source.rels, alias, new Select(), false);
  const columns: Array<Frag> = pk.map((col) => row.ref(col));
  const projected = items.map((item) =>
    item.constant
      ? item
      : { ...item, sql: `${ident(from)}.${ident(`c${columns.push(item.sql) - 1}`)}` },
  );
  const statement: Array<Frag> = [
    "UPDATE ",
    tableName(table),
    " AS ",
    ident(alias),
    " SET ",
    setClause(projected),
    " FROM (",
    t.render(select, aliased(columns)),
    ") AS ",
    ident(from),
    " WHERE ",
    join(
      pk.map((col, index) => [target.ref(col), " = ", `${ident(from)}.${ident(`c${index}`)}`]),
      " AND ",
    ),
  ];
  return finish(t, statement, target, returning, false);
};

export const compileDelete = (
  dialect: Dialect,
  source: QuerySource,
  returning: Returning,
  options?: WriteOptions,
): Plan => {
  const s = scope(dialect, source, "executeDelete()");
  const { t, select, row } = s;
  const table = source.table;
  if (isDirect(s)) {
    guard(select, options, "executeDelete()");
    const statement: Array<Frag> = ["DELETE FROM ", select.from];
    if (select.where.length > 0) statement.push(" WHERE ", join(select.where, " AND "));
    return finish(t, statement, row, returning, false);
  }
  guard(select, options, "executeDelete()");
  const pk = primaryKey(table, "executeDelete()");
  const alias = t.alias("d");
  const target = t.entity(table, source.rels, alias, new Select(), false);
  const keys = join(
    pk.map((col) => target.ref(col)),
    ", ",
  );
  const statement: Array<Frag> = [
    "DELETE FROM ",
    tableName(table),
    " AS ",
    ident(alias),
    " WHERE (",
    keys,
    ") IN (",
    t.render(select, aliased(pk.map((col) => row.ref(col)))),
    ")",
  ];
  return finish(t, statement, target, returning, false);
};
