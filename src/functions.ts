/**
 * SQL features with no JavaScript equivalent, for use inside query lambdas:
 * `db.users.where(u => Sql.ilike(u.name, "a%"))`.
 */
import { LinqError } from "./errors.ts";
import { type Quote, QuoteSymbol } from "./ir.ts";
import { join } from "./sql.ts";
import type { JsType } from "./table.ts";
import { callable, Deferred, type FnImpl, SqlFnSymbol } from "./translate.ts";

const define = <F extends (...args: Array<any>) => unknown>(impl: FnImpl): F => {
  // Called directly (all arguments are plain values), the function defers to
  // the translator; called with row-dependent arguments, the translator finds
  // the implementation on the function itself.
  const f = (...args: Array<unknown>): Deferred => new Deferred(impl, args);
  (f as any)[SqlFnSymbol] = impl;
  return f as never;
};

const pattern = (caseSensitive: boolean) =>
  define<(value: string | null, pattern: string) => boolean>((t, args) => {
    const value = t.scalar(args[0]!);
    const given = args[1]!;
    const other = t.scalar(given, value);
    const constant =
      given.k === "const" && typeof given.value === "string" ? given.value : undefined;
    return {
      k: "scalar",
      sql: t.dialect.like(value.sql, other.sql, constant, caseSensitive),
      type: "boolean",
      nullable: value.nullable || other.nullable,
      pred: true,
    };
  });

/** `value LIKE pattern`; `\\` escapes `%` and `_`. */
export const like = pattern(true);

/** `value ILIKE pattern` (case-insensitive) */
export const ilike = pattern(false);

/** The database's `now()`. */
export const now = define<() => Date>((t) => ({
  k: "scalar",
  sql: t.dialect.now,
  type: "date",
  nullable: false,
}));

/**
 * An inline string literal for predicates that must match a partial index.
 * Use ordinary bound values in other query predicates.
 */
export const literal = define<<S extends string>(value: S) => S>((t, args) => {
  const arg = args[0];
  if (args.length !== 1 || arg?.k !== "const" || typeof arg.value !== "string") {
    throw new LinqError("Sql.literal expects a string constant");
  }
  if (arg.value.includes("\0")) {
    throw new LinqError("Sql.literal cannot contain a NUL character");
  }
  return {
    k: "scalar",
    sql: t.dialect.textLiteral(arg.value),
    type: "string",
    nullable: false,
  };
});

/**
 * Declares a SQL function so it can be called inside query lambdas.
 *
 * ```ts
 * const unaccent = Sql.fn<[text: string], string>("unaccent", "string")
 * db.users.where(u => unaccent(u.name) === "jose")
 * ```
 */
export const fn = <Args extends ReadonlyArray<unknown>, R>(
  name: string,
  returns: JsType = "unknown",
): ((...args: Args) => R) => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(name)) {
    throw new LinqError(`Sql.fn: "${name}" is not a valid function name`);
  }
  return define((t, args) => {
    const scalars = args.map((arg) => t.scalar(arg));
    return {
      k: "scalar",
      sql: [
        name,
        "(",
        join(
          scalars.map((scalar) => scalar.sql),
          ", ",
        ),
        ")",
      ],
      type: returns,
      nullable: true,
    };
  });
};

/** The left side of a JSON operator: a json or jsonb value, as jsonb. */
const asJsonb = (t: Parameters<FnImpl>[0], arg: Parameters<FnImpl>[1][number]) => {
  const value = t.scalar(arg);
  if (value.type !== "json" && value.type !== "unknown") {
    throw new LinqError("Sql.jsonContains and Sql.jsonHasKey apply to a json or jsonb value");
  }
  return value;
};

/**
 * `json @> value`: the JSON value contains `value` (Postgres' containment:
 * every key and element of `value` is in it). A jsonb column with a GIN index
 * is searched by the index. Postgres only.
 *
 * ```ts
 * db.accounts.where((a) => Sql.jsonContains(a.settings, { plan: "pro", owner: { name: "Ada" } }))
 * ```
 */
export const jsonContains = define<(json: unknown, value: unknown) => boolean>((t, args) => {
  const json = asJsonb(t, args[0]!);
  const other = args[1]!;
  const value = other.k === "const" ? { json: JSON.stringify(other.value) } : t.scalar(other).sql;
  return {
    k: "scalar",
    sql: t.dialect.jsonContains(json.sql, value),
    type: "boolean",
    nullable: json.nullable,
    pred: true,
  };
});

/**
 * `json ? key`: the JSON object has the key (or the JSON array has the string
 * as an element), at the top level.
 *
 * ```ts
 * db.accounts.where((a) => Sql.jsonHasKey(a.extra, "region"))
 * ```
 */
export const jsonHasKey = define<(json: unknown, key: string) => boolean>((t, args) => {
  const json = asJsonb(t, args[0]!);
  const key = t.scalar(args[1]!);
  return {
    k: "scalar",
    sql: t.dialect.jsonHasKey(json.sql, key.sql),
    type: "boolean",
    nullable: json.nullable || key.nullable,
    pred: true,
  };
});

/**
 * A SQL expression where a plain value is expected: an `insert` value, an
 * `executeUpdate` object value, or a value captured by a query lambda. The
 * lambda takes no row; it is translated like the body of a query lambda, so
 * arithmetic, `??` and comparisons around SQL functions are SQL:
 *
 * ```ts
 * const datePart = Sql.fn<[part: string, at: Date], number>("date_part", "number")
 * const clockTimestamp = Sql.fn<[], Date>("clock_timestamp", "date")
 * const dbMillis = () => datePart("epoch", clockTimestamp()) * 1000
 *
 * db.workers.insert({ id, heartbeatAt: Sql.expr(() => dbMillis()) })
 * // INSERT … VALUES ($1, (date_part($2, clock_timestamp()) * 1000))
 * ```
 *
 * The column's schema does not validate the value: the database computes it.
 */
export const expr = <A>(fn: () => A): A => {
  const quote =
    typeof fn === "function" ? ((fn as any)[QuoteSymbol] as Quote | undefined) : undefined;
  if (quote === undefined) {
    throw new LinqError(
      "The function passed to Sql.expr() was not compiled to an expression tree. Add the " +
        "effect-linq plugin to your build, and pass the lambda inline: Sql.expr(() => …)",
    );
  }
  return new Deferred((t) => t.apply(callable(quote), []), []) as never;
};
