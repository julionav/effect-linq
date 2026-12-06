# Changelog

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
