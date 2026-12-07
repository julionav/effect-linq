/**
 * Query filters (EF Core's `HasQueryFilter`): predicates an entity declares
 * once, with named parameters, and that every query of a context bound with
 * those parameters applies wherever the entity's table is read or written.
 */
import { fail } from "./errors.ts";
import type { Quote } from "./ir.ts";
import type { AnyTable, Column } from "./table.ts";

/** A filter of a table: `(row, params) => boolean`, compiled like any other lambda. */
export interface QueryFilter {
  /** the name of its parameter in `filters: { [name]: value }` */
  readonly name: string;
  readonly quote: Quote;
  /** set by `scopedBy`: the column that holds the parameter, filled in on insert */
  readonly column?: Column | undefined;
}

/**
 * The filter parameters a context was bound with: their values by name, or
 * `"off"` for the explicitly unfiltered (privileged) context. `undefined`:
 * bound without any, so a filtered table cannot be read at all.
 */
export type FilterScope = "off" | { readonly [name: string]: unknown } | undefined;

/** What `on(client, options)` and `bindContext(model, client, options)` accept. */
export interface BindOptions {
  /**
   * The value of each query filter's parameter, by name, or `"off"` to read
   * and write every row (for privileged code only).
   */
  readonly filters?: "off" | { readonly [name: string]: unknown };
}

export const scopeOf = (options: BindOptions | undefined): FilterScope => {
  const filters = options?.filters;
  if (filters === undefined || filters === "off") return filters;
  if (typeof filters !== "object" || filters === null) {
    return fail(`filters must be an object of parameter values, or "off"`);
  }
  return Object.freeze({ ...filters });
};

/** Do two bindings give the same parameters? */
export const sameScope = (a: FilterScope, b: FilterScope): boolean => {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === "off" || b === "off") return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && Object.is(a[key], b[key]))
  );
};

/** The parameter `name`, or a defect saying how to bind it. */
export const parameter = (table: AnyTable, scope: FilterScope, name: string): unknown => {
  if (
    scope === undefined ||
    scope === "off" ||
    !Object.hasOwn(scope, name) ||
    scope[name] === undefined
  ) {
    return fail(
      `"${table.name}" has the query filter "${name}", but this context was bound without ` +
        `its parameter. Bind it with on(client, { filters: { ${name}: … } }), or with ` +
        `{ filters: "off" } for code that may see every row`,
    );
  }
  return scope[name];
};

/** Validate every filter and return the values to write to `scopedBy` columns. */
export const scopedColumns = (
  table: AnyTable,
  scope: FilterScope,
): ReadonlyArray<readonly [Column, unknown]> => {
  if (scope === "off") return [];
  const out: Array<readonly [Column, unknown]> = [];
  for (const filter of table.filters ?? []) {
    const value = parameter(table, scope, filter.name);
    if (filter.column !== undefined) {
      out.push([filter.column, value]);
    }
  }
  return out;
};

/**
 * A row to insert, with its `scopedBy` columns filled in from the
 * parameters. A row that gives another value for one is a defect.
 */
export const fillScoped = <R>(table: AnyTable, scope: FilterScope, row: R, operator: string): R => {
  const columns = scopedColumns(table, scope);
  if (columns.length === 0 || typeof row !== "object" || row === null) return row;
  let out: Record<string, unknown> | undefined;
  for (const [col, value] of columns) {
    const given = (row as Record<string, unknown>)[col.key];
    if (given === undefined) {
      out ??= { ...(row as Record<string, unknown>) };
      out[col.key] = value;
    } else if (!Object.is(given, value)) {
      checkScoped(table, col, given, value, operator);
    }
  }
  return (out ?? row) as R;
};

/** A value written to a `scopedBy` column must be the parameter's. */
export const checkScoped = (
  table: AnyTable,
  col: Column,
  given: unknown,
  value: unknown,
  operator: string,
): void => {
  if (Object.is(given, value)) return;
  fail(
    `${operator}: "${table.name}.${col.key}" is scoped by a query filter to ${show(value)}, ` +
      `but ${show(given)} was given. Leave it out (it is filled in), or use a context bound ` +
      `with { filters: "off" }`,
  );
};

const show = (value: unknown): string => {
  try {
    return typeof value === "bigint" ? `${value}n` : (JSON.stringify(value) ?? String(value));
  } catch {
    return String(value);
  }
};
