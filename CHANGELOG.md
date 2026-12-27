# Changelog

## 0.5.0

- **SQLite** (3.42 or later), next to Postgres, with `@effect/sql-sqlite-bun` and
  `@effect/sql-sqlite-node`. A context follows the client it runs on, so queries, writes,
  sessions, query filters and upserts need no change; see [SQLite](README.md#sqlite) for how
  values are stored and what is different. The SQL for Postgres is the same as before.
- **`dialect: "sqlite"`** in a context's options, for what has no client: migrations and
  `toSql()`. A context that names a database does not accept a client of the other.
- **Migrations of SQLite** use `ALTER TABLE` for what it can do and make the table anew for the
  rest, with its rows, their order and its numbering. `entity(…).withoutRowId()`.
- **`property("nr", (p) => p.isRowId())`** maps SQLite's `rowid`, the order of insertion.
- **Fix:** a field with a constructor default (`Schema.withConstructorDefault`) in all its variants
  was set back to the default by every `executeUpdate` and session save that did not name it. Only
  fields whose update variant has a schema of its own (`Model.DateTimeUpdate`) are refreshed.
- **Fix:** the Bun plugin's output passes the type check of `Bun.build({ compile: { aot: true } })`.
- **Setting keys of a JSON column:** `executeUpdate((a) => ({ settings: { ...a.settings, plan } }))`
  changes only what it names, on both databases, and builds JSON from values of the row.
- `forUpdate()` and `Sql.jsonContains` are `LinqError`s on SQLite.
- **`validateReads: true`** in a context's options checks everything that is read by its schema.
  Schemas that change nothing (literals, structs in JSON) were, and are by default, not run.
- **`query.toResults()`**, on both databases: each row as a `Result`, so that one that cannot be
  read does not take the others with it. The failure has the row's primary key and the error.

## 0.4.2

- `Sql.literal(value)` renders an escaped PostgreSQL string literal in a query lambda.
  It lets `targetWhere` match a partial index whose predicate contains a string, even
  when PostgreSQL uses a generic query plan. Ordinary string values remain bound.

## 0.4.1

Two fixes of values inside a lambda that do not depend on the row. Both were computed in
JavaScript and folded into the statement without an error.

- **A query named inside a lambda is a subquery.** `!db.x.any((o) => …)` was `!<Effect>`, so the
  condition folded to `FALSE`; `others.some(…)` on an `asMany()` query threw
  `others.some is not a function`. The operators around a value that does not depend on the row
  (`!`, `&&`, `||`, `??`, `?:`, comparisons, arithmetic), collection methods (`some`, `every`,
  `filter`, `map`, `flatMap`, `includes`, `contains`, `length`) and calls of the file's
  module-level helpers are now lowered by the build step, and the translator computes them in
  JavaScript only when their operands are plain values. A query there is `EXISTS`, a scalar
  subquery or `IN (…)`, correlated when its predicate uses the outer row, read with the query
  filters and parameters of the enclosing statement's context.
- **SQL functions in such expressions are SQL.** `datePart("epoch", clockTimestamp()) * 1000`
  (two `Sql.fn`s) was bound as `NaN`. It is now SQL, as are `??` and comparisons around it,
  including inside a module-level helper (`const dbMillis = () => … * 1000`).
- **SQL expressions as write values:** `Sql.expr(() => …)`, and a SQL function's result, are
  accepted by `insert` (the model no longer rejects them; the other fields are still validated)
  and by `executeUpdate` objects, and written as SQL.
- **Errors instead of folded values:** an Effect that is not a query's terminal operator
  (`firstOption()`), a query used as a condition, and a SQL function's result used in JavaScript
  arithmetic (`Sql.now() * 1000` outside a lambda) are `LinqError`s.

The build step now also quotes the lambda of `Sql.expr` (`.expr(…)`).

## 0.4.0

- **Query filters:** `entity(Pin, (e) => e.hasQueryFilter("org", (p, { org }) => p.orgId === org))`
  and the shorthand `e.scopedBy("org", "orgId")`, which also fills the column in on insert.
  A context bound with `on(client, { filters: { org } })` (or `bindContext(model, client,
  options)`, or `AppDb.layerWith(options)`) applies them to every reference of the table: root
  queries, joins, subqueries, `hasMany`/`hasOne` navigation, `union`, aggregates, `forUpdate`,
  `executeUpdate`/`executeDelete`, `insertFrom` sources, upserts and sessions. A context bound
  without a filter's parameter fails closed (the query dies); `{ filters: "off" }` is the
  explicit unfiltered context.

## 0.3.0

- **`AppDb.on(client)`**, `AppDb.model.on(client)` and `bindContext(model, client)`: the context
  bound to a client known only at run time, such as a request's transaction with row-level
  security. Queries, writes, `session()` and `transaction()` all run on that client.
- **JSON writes:** `Schema.Json`, and `Schema.Unknown` on a column configured with
  `hasColumnType("jsonb")` or `"json"`, are bound as JSON by `insert`, `executeUpdate` and
  upserts. A string is stored as a JSON string. Paths into a `Schema.Json` column are untyped.
- **Row locks:** `query.forUpdate({ strength, skipLocked, noWait })` (`FOR UPDATE`,
  `FOR NO KEY UPDATE`, `FOR SHARE`, `FOR KEY SHARE`, with `SKIP LOCKED` or `NOWAIT`). As the
  target of `executeUpdate`/`executeDelete` the lock goes into the subquery that picks the rows,
  which makes a job queue. Rejected with `groupBy`, `distinct`, `distinctBy` and aggregates.
- **Conditional upserts:** `onConflictDoUpdate(target, values, { targetWhere, where })` and
  `onConflictDoNothing(target, { targetWhere })`, for partial unique indexes
  (`ON CONFLICT (…) WHERE …`) and `DO UPDATE … WHERE …`.
- **`insertFrom(query)`:** `INSERT INTO … SELECT …` from a query projected to the table's
  columns, with `onConflictDoNothing`, `onConflictDoUpdate` and `returning`.
- **`Sql.jsonContains`** (`@>`) and **`Sql.jsonHasKey`** (`?`).
- **`distinctBy(key)`** (`DISTINCT ON`, the key put first in ORDER BY), and **`union`** /
  **`concat`** of two queries with the same shape.

The build step now also looks for `distinctBy` and `onConflictDoNothing`, and for the
`where`/`targetWhere` lambdas written in the options of an upsert.

## 0.2.0

- Published as `@blitz/effect-linq`; Bun plugin; JSON paths; a cheaper pre-filter for files
  without query operators.
