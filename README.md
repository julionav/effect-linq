# effect-linq

LINQ to SQL for TypeScript, in the style of EF Core, on top of
[Effect SQL](https://effect.website). Entities are Effect models, the context is an Effect
service, and queries are plain lambdas, compiled to expression trees at build time and translated
to SQL for Postgres or SQLite at run time.

```ts
const minAge = 18;

const query = db.users
  .where((u) => u.age !== null && u.age >= minAge && u.posts.some((p) => p.published))
  .orderByDescending((u) => u.createdAt)
  .take(20)
  .select((u) => ({
    name: u.name,
    boss: u.manager.name,
    posts: u.posts.count(),
    latest: u.posts
      .orderByDescending((p) => p.createdAt)
      .take(3)
      .select((p) => ({ title: p.title, comments: p.comments.count() })),
  }));

const rows = yield * query;
// one SQL statement; `minAge` is a bind parameter; `rows` is fully typed
```

Writes come in two styles: explicit statements (`insert`, `executeUpdate`, `executeDelete`), and
opt-in [change tracking](#change-tracking) through a session (`load`, assign, `saveChanges`).

Status: early (0.x), published to npm as `@blitz/effect-linq`. Postgres, and
[SQLite](#sqlite). What changed in each release is in [CHANGELOG.md](CHANGELOG.md).
See [Benchmarks](#benchmarks), [What is proven](#what-is-proven) and [Limitations](#limitations).

## Setup

Requirements: Effect 4.1 or later (`effect` and `@effect/sql-pg`, or a [SQLite](#sqlite) client),
and one of: a build that can run a Vite/Rollup-style plugin, Bun, or Node 22.15 or later.

```sh
bun add @blitz/effect-linq effect @effect/sql-pg
```

The lambdas need a build step. Add the plugin wherever your code is compiled:

```ts
// vite.config.ts (Vite, Vitest, and `vp pack` / tsdown / Rolldown all take the same plugin)
import { linq } from "@blitz/effect-linq/vite";
import { defineConfig } from "vite-plus";

export default defineConfig({
  plugins: [linq()], // dev server and tests
  pack: { plugins: [linq({ strict: true })] }, // library / server builds
});
```

For code that Node runs directly, with no bundler:

```sh
node --import @blitz/effect-linq/register app.ts
```

For code that Bun runs directly, preload the Bun plugin, on the command line or in `bunfig.toml`:

```sh
bun --preload @blitz/effect-linq/bun/register main.ts
```

```toml
# bunfig.toml
preload = ["@blitz/effect-linq/bun/register"]
```

To choose which files it compiles, preload a script of your own instead. The options are those of
the Vite plugin (`include`, `exclude`, `strict`, `methods`, `functions`):

```ts
// linq.preload.ts, then: bun --preload ./linq.preload.ts main.ts
import { plugin } from "bun";
import { linq } from "@blitz/effect-linq/bun";

plugin(linq({ include: /[\\/]src[\\/].*\.ts$/ }));
```

The same plugin goes in a build step. A bundle made with it has the lambdas compiled in, so it runs
with no preload and without `oxc-parser`. Bun takes plugins through its JavaScript API only, not
through the `bun build` command:

```ts
// build.ts, then: bun build.ts && bun dist/main.js
import { linq } from "@blitz/effect-linq/bun";

const result = await Bun.build({
  entrypoints: ["src/main.ts"],
  outdir: "dist",
  target: "bun",
  plugins: [linq({ strict: true })], // strict: an untranslatable lambda fails the build
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
```

`compile: { outfile, aot: true }` works too: Bun's ahead-of-time compiler checks the types of what
the plugin returns, so what the plugin adds to a TypeScript file is typed.

Whichever way the code is compiled, a file is only parsed when its text shows a call of a query
operator with a function in it. On a 1,739-file, 9.7 MB server that leaves 167 files to parse and
47 ms of work in total.

A lambda that was not compiled is rejected the moment it is passed to an operator, with a message
that says so. Nothing is ever guessed from `Function.prototype.toString`.

## Models

Entities are Effect [`Model.Class`](https://effect.website) classes. Nothing about them is
specific to this library:

```ts
import { Schema } from "effect";
import { Model } from "effect/schema";

export class User extends Model.Class<User>("User")({
  id: Model.GeneratedByDb(UserId),
  email: Schema.String,
  name: Schema.NonEmptyString,
  age: Schema.NullOr(Schema.Int),
  balance: Schema.NumberFromString, // numeric arrives as a string
  version: Model.GeneratedByDb(Schema.Int),
  createdAt: Model.DateTimeInsertFromDate, // set on insert
  updatedAt: Model.DateTimeUpdateFromDate, // refreshed on every update
}) {}

export class Post extends Model.Class<Post>("Post")({
  id: Model.GeneratedByDb(Schema.Int),
  authorId: UserId,
  title: Schema.String,
  published: Schema.Boolean,
  tags: Schema.Array(Schema.String),
}) {}
```

The model's variants decide how rows are read and written:

- **Rows are instances of the class** (`row instanceof User`), with the types of its select
  variant.
- **`insert` takes the insert variant.** Database-generated fields cannot be given, and what the
  application generates (`Model.DateTimeInsert`, `Model.UuidV4Insert`) is filled in.
- **Updates follow the update variant.** Fields it omits cannot be set, and fields it refreshes
  (`Model.DateTimeUpdate`) are set by every `executeUpdate` and every session save.

## The context

Everything the models do not say (table and column names, keys, column types, indexes,
relations) is configured once, with a fluent builder per entity, as in EF Core's
`OnModelCreating`. The context is an Effect service:

```ts
import { DbContext, entity } from "@blitz/effect-linq";

export class AppDb extends DbContext.Service<AppDb>()(
  "app/AppDb",
  {
    users: entity(User, (e) =>
      e
        .hasKey("id")
        .property("balance", (p) => p.hasColumnType("numeric(12,2)").hasDefaultSql("0"))
        .property("version", (p) => p.hasDefaultSql("1").isConcurrencyToken())
        .hasIndex("email", { unique: true })
        .hasMany("posts", () => Post, { foreignKey: "authorId" }),
    ),
    posts: entity(Post, (e) =>
      e
        .toTable("blog_posts")
        .hasOne("author", () => User, { foreignKey: "authorId", onDelete: "cascade" }),
    ),
  },
  { naming: "snake_case" }, // also: schema
) {}
```

| Builder                              | What it sets                                                                                 |
| ------------------------------------ | -------------------------------------------------------------------------------------------- |
| `toTable(name, { schema })`          | the table; defaults to the entity's key under the naming convention                          |
| `hasKey(...fields)`                  | the primary key; defaults to `id`                                                            |
| `property(field, (p) => …)`          | `hasColumnName`, `hasColumnType`, `hasDefaultSql`, `useIdentityColumn`, `isConcurrencyToken` |
| `hasIndex(fields, { unique, name })` | an index                                                                                     |
| `hasOne` / `hasOptional` / `hasMany` | a relation, by `{ foreignKey, onDelete }` or by a lambda for anything else                   |

A relation given by `foreignKey` also becomes a foreign key constraint in migrations. A lambda
(`(user, post) => post.authorId === user.id && post.published`) is only a relation.

### Installing it

As with `services.AddDbContext<AppDb>(...)` in EF Core, the context is installed once, at the
composition root. This is the only place the rest of Effect SQL appears: the context's layer
goes on top of any Effect SQL client for Postgres or [SQLite](#sqlite).

```ts
import { PgClient } from "@effect/sql-pg";
import { Layer, Redacted } from "effect";

const AppDbLive = AppDb.layer.pipe(
  Layer.provide(PgClient.layer({ url: Redacted.make(process.env.DATABASE_URL!) })),
);
```

### Using it

Application code asks for the context like any other service, and needs nothing else:

```ts
const program = Effect.gen(function* () {
  const db = yield* AppDb;

  const adults = yield* db.users.where((u) => (u.age ?? 0) >= 18).orderBy((u) => u.name);
  const user = yield* db.users.insert({ email, name, age: 36, balance: 0 }).returning();
  yield* db.posts.where((p) => p.authorId === user.id && !p.published).executeDelete();
}); // Effect<void, SqlError | SchemaError, AppDb>

Effect.runPromise(program.pipe(Effect.provide(AppDbLive)));
```

A service of your own depends on it the same way:

```ts
export class Accounts extends Context.Service<Accounts, { … }>()("app/Accounts") {
  static readonly layer = Layer.effect(
    Accounts,
    Effect.gen(function* () {
      const db = yield* AppDb;
      return Accounts.of({
        deposit: (id, amount) =>
          db.users.where((u) => u.id === id).executeUpdate((u) => ({ balance: u.balance + amount })),
      });
    }),
  );
}
```

| On the service            |                                                                              |
| ------------------------- | ---------------------------------------------------------------------------- |
| `db.users`, `db.posts`, … | queries and writes                                                           |
| `db.session()`            | a unit of work with [change tracking](#change-tracking)                      |
| `db.transaction(effect)`  | runs effects in one transaction; statements and session saves both take part |
| `AppDb.layer`             | the layer that provides the context, given a client                          |
| `AppDb.model`             | the model without a connection, for migrations and shared expressions        |
| `AppDb.on(client)`        | the context bound to a client known only at run time (see below)             |

In tests, provide `AppDb.layer` over a different client layer (a test database or container);
nothing else changes.

### A client known at run time

The layer binds the context to the client of the environment once. When the client is only known
per request, such as a transaction that sets row-level security for the caller, bind the context
to it where it is known. Effect SQL keys transactions by client, so a statement run on another
client would run outside that transaction:

```ts
const handle = (client: SqlClient) =>
  client.withTransaction(
    Effect.gen(function* () {
      yield* client`select set_config('app.user_id', ${userId}, true)`;
      const db = AppDb.on(client); // also AppDb.model.on(client), or bindContext(AppDb.model, client)
      yield* db.posts.where((p) => p.published).executeUpdate({ views: 0n });
      // queries, writes, db.session() and db.transaction() all use `client`
    }),
  );
```

### Query filters

A query filter (EF Core's `HasQueryFilter`) is a condition an entity declares once, with a named
parameter, so that code cannot forget it: a multi-tenant app declares the tenant predicate on each
tenant table and binds the tenant per request.

```ts
export class AppDb extends DbContext.Service<AppDb>()("app/AppDb", {
  orgs: entity(Org),
  // the condition, written as a lambda over the row and the parameters
  pins: entity(Pin, (e) =>
    e.hasQueryFilter("org", (p, { org }: { org: string }) => p.orgId === org),
  ),
  // the same equality, and the column is filled in from the parameter on insert
  projects: entity(Project, (e) =>
    e.scopedBy("org", "orgId").hasMany("pins", () => Pin, { foreignKey: "projectId" }),
  ),
}) {}

const db = AppDb.on(client, { filters: { org: orgId } }); // or bindContext(AppDb.model, client, options)
yield * db.pins; // WHERE "org_id" = $1
yield * db.projects.insert({ name: "Docs" }); // org_id = orgId
const admin = AppDb.on(client, { filters: "off" }); // every row: privileged code only
```

A context bound with the parameter applies the filter wherever the table is read or written:
root queries, `join` and `leftJoin` (in the ON clause), subqueries and `asMany`, `hasMany`
navigation, `include`, `selectMany`, `union`, aggregates, `forUpdate`, `executeUpdate` and
`executeDelete` (also through joins and paging), the source query of `insertFrom`, the
`DO UPDATE` of an upsert (a conflicting row of another tenant is left as it is), and sessions
(`load`, `find`, and the `UPDATE`/`DELETE` of `saveChanges`). A to-one relation whose row the filter
hides reads as absent (`null`). A query of the unbound `AppDb.model` used inside a bound one takes
the bound one's parameters; queries of contexts bound with different parameters cannot be mixed.

It **fails closed**: a context bound without a filter's parameter (`AppDb.on(client)`, the
`AppDb.layer` service, or `AppDb.model` run on its own) cannot read or write a filtered table: the
query dies with a `LinqError` that says how to bind it. `{ filters: "off" }` is the only way to
see every row, and there is no per-query `ignoreQueryFilters()`. For a service of privileged code,
`AppDb.layerWith({ filters: "off" })` (or `{ filters: { org } }`) is the layer bound with them.

`scopedBy` columns are written from the parameter: `insert`, upserts, `insertFrom` and
`session.add` fill them in (the insert type makes them optional), a different value is a
defect, and `executeUpdate` or a saved session cannot change them. The filter does not count
as a condition for `executeUpdate`/`executeDelete`'s every-row guard.

### Migrations

Migrations are optional. Queries, writes and change tracking only read the entity configuration,
so entities can describe tables that already exist and are migrated by hand or by another tool;
nothing looks for a snapshot or a migration table unless you call `Migrations`.

When you do want them, they are generated from the model and run by Effect's `Migrator`. `Migrations.add` compares
the model with a snapshot kept beside the migration files, writes the difference as the next
`<id>_<name>.ts`, and updates the snapshot. It never touches a database.

```ts
// scripts/add-migration.ts — run: node --import @blitz/effect-linq/register scripts/add-migration.ts add_posts
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { Migrations } from "@blitz/effect-linq";
import { AppDb } from "../src/db.ts";

const added = await Effect.runPromise(
  Migrations.add({ context: AppDb.model, directory: "migrations", name: process.argv[2]! }).pipe(
    Effect.provide(NodeServices.layer),
  ),
);
console.log(added.file ?? "no changes", added.warnings);
```

The files are ordinary Effect migrations, so Effect's migrator runs them, before the context is
used:

```ts
import { PgMigrator } from "@effect/sql-pg";
import { fromFileSystem } from "effect/sql/MigratorFileSystem";

const MigratorLive = PgMigrator.layer({ loader: fromFileSystem("migrations") });

const AppLive = AppDb.layer.pipe(
  Layer.provideMerge(MigratorLive),
  Layer.provide(PgClient.layer({ url })),
);
```

Generated SQL covers tables, columns (type, nullability, default, identity), primary keys,
indexes and foreign keys. Column types are inferred from the schemas (`Schema.Int` → `integer`,
`Schema.BigInt` → `bigint`, `Schema.Date` → `timestamptz`, arrays, structs → `jsonb`) and stated
with `hasColumnType` where they cannot be. Destructive changes are written with a `WARNING`
comment. A rename is seen as a drop and an add: edit the file to `RENAME` when the data must be
kept. `Migrations.diff`, `snapshot` and `createScript` are available for other workflows.

### Relations

| Declared with | In a lambda                                 | In a result               |
| ------------- | ------------------------------------------- | ------------------------- |
| `hasOne`      | the row                                     | the row                   |
| `hasOptional` | the row, every column `T \| null`           | the row, or `null`        |
| `hasMany`     | a collection (`some`, `count`, `select`, …) | an array, in the same SQL |

Relations are only loaded when selected (`select(p => ({ author: p.author }))`) or included
(`db.posts.include("author")`); the result type follows.

## Operators

On a query, and on collections inside a lambda:

`where` · `select` · `selectMany` · `orderBy` / `orderByDescending` / `thenBy` / `thenByDescending` ·
`take` · `skip` · `distinct` · `groupBy` · `join` · `leftJoin` · `include`

On a query only: `distinctBy(key)`, `union(other)` / `concat(other)`, and `forUpdate(options?)`
(see [Row locks](#row-locks)).

- **`distinctBy(key)`** is `DISTINCT ON`: one row per key, the first in the order given before
  it. Postgres needs ORDER BY to start with the key, so the key is put first:
  `db.positions.orderByDescending((p) => p.at).distinctBy((p) => p.deviceId)` is the latest
  position of each device (`ORDER BY "device_id", "at" DESC`). Operators after it (`orderBy`,
  `where`, `take`, `count`) apply to the rows it kept.
- **`union(other)`** (`UNION`, without duplicates) and **`concat(other)`** (`UNION ALL`) combine
  two queries that select the same shape: the same table's rows, or projections with the same
  keys. Constants become columns (`{ id: u.id, kind: "admin" }`), paging on either side is kept,
  and anything after applies to the combined rows.

Terminal (each returns an Effect; inside a lambda they are subqueries):

`yield* query` / `toArray()` · `toResults()` · `first()` · `firstOption()` · `count()` · `any()` · `all()` · `sum()` ·
`min()` · `max()` · `average()`

`toResults()` gives each row apart, as a `Result`: a row that does not match its schema is a failure
in its place, with its primary key, where `toArray()` fails as a whole.

Also `toSql()` for logging, `quote(fn)` to keep an expression in a variable, and
`query.asMany()` to use any query as a subquery.

### Row locks

`forUpdate()` locks the rows a query reads until the transaction ends:

```ts
yield *
  db.transaction(
    Effect.gen(function* () {
      const account = yield* db.accounts
        .where((a) => a.id === id)
        .forUpdate()
        .first();
      // …no one else can change the row until this transaction ends
    }),
  );
```

| Option                                               | SQL                                                 |
| ---------------------------------------------------- | --------------------------------------------------- |
| (none)                                               | `FOR UPDATE`                                        |
| `strength: "noKeyUpdate"` / `"share"` / `"keyShare"` | `FOR NO KEY UPDATE` / `FOR SHARE` / `FOR KEY SHARE` |
| `skipLocked: true`                                   | `… SKIP LOCKED`: rows locked by others are left out |
| `noWait: true`                                       | `… NOWAIT`: fail at once instead of waiting         |

It composes with `where`, `orderBy`, `take`, `skip` and `select` in any order. Only the rows of
the query's own table are locked: when the query follows a relation, the clause is
`FOR UPDATE OF` that table. It cannot be combined with `groupBy`, `distinct` or an aggregate
(`count()`, `sum()`, …), which Postgres cannot lock; those fail when the query is built.

As the target of `executeUpdate` or `executeDelete`, the lock goes into the subquery that picks
the rows. With `skipLocked`, that is a job queue whose workers never claim the same job:

```ts
const claimed =
  yield *
  db.transaction(
    db.jobs
      .where((j) => j.claimedBy === null)
      .orderBy((j) => j.seq)
      .take(10)
      .forUpdate({ skipLocked: true })
      .executeUpdate((j) => ({ claimedBy: worker, attempts: j.attempts + 1 }))
      .returning(),
  );
// UPDATE "jobs" AS "u1" SET … FROM (SELECT "t0"."id" AS "c0" FROM "jobs" AS "t0"
//   WHERE ("t0"."claimed_by" IS NULL) ORDER BY "t0"."seq" LIMIT 10 FOR UPDATE SKIP LOCKED) AS "s2"
// WHERE "u1"."id" = "s2"."c0" RETURNING …
```

### Inside a lambda

- Comparison, arithmetic and logical operators, `??`, `?:`, template literals, object and array
  literals, spread, destructured parameters, optional chaining.
- Strings: `startsWith`, `endsWith`, `includes`, `toLowerCase`, `toUpperCase`, `trim*`,
  `substring`, `slice`, `charAt`, `indexOf`, `replaceAll`, `concat`, `padStart`, `padEnd`, `length`.
- Numbers: `Math.abs/floor/ceil/round/trunc/sign/sqrt/pow/min/max`, `toFixed`, `Number()`.
- Dates: comparison, `getTime`, `toISOString`, and the `getUTC*` parts.
- Arrays: `ids.includes(u.id)` (one array parameter), `list.some(x => …)`, `[a, b].includes(x)`,
  and array columns (`p.tags.includes("x")`, `p.tags.length`).
- JSON columns: `a.settings.owner.name`, `a.settings.items[0].sku`, `a.settings.items.length`.
  See [JSON columns](#json-columns).
- `Sql.like`, `Sql.ilike`, `Sql.jsonContains` (`@>`), `Sql.jsonHasKey` (`?`), `Sql.now()`, and `Sql.fn("name")` to declare any SQL function.
- Other queries, as subqueries (see below).
- Anything that does not depend on the row is ordinary JavaScript, evaluated when the query runs
  and bound as a parameter. Conditions on such values fold away, so optional filters cost nothing:

```ts
db.users.where((u) => filter.name === undefined || u.name === filter.name);
// no WHERE clause at all when filter.name is undefined
```

Two kinds of value are SQL even where they do not depend on the row: queries and SQL
functions. The operators around them (`!`, `&&`, `??`, `* 1000`, `<`, …) are then SQL too,
whether the value is written inline, kept in a variable or returned by a helper:

```ts
const others = db.bindings.asMany();
db.bindings.where(
  (b) =>
    b.id === id &&
    !db.bindings.any((o) => o.orgId === org && o.sessionId === sid) && // NOT EXISTS (…)
    others.some((o) => o.sessionId === b.sessionId && o.id !== b.id) && // correlated EXISTS
    others.count() < 10, // (SELECT count(*) …) < 10
);

const datePart = Sql.fn<[part: string, at: Date], number>("date_part", "number");
const clockTimestamp = Sql.fn<[], Date>("clock_timestamp", "date");
const dbMillis = () => datePart("epoch", clockTimestamp()) * 1000;
db.workers.where((w) => w.heartbeatAt < dbMillis() - stale);
// WHERE "heartbeat_at" < ((date_part($1::text, clock_timestamp()) * 1000) - $2)
```

- **A query** (`db.x`, any `Query`, `asMany()`) is a collection: `any`, `some`, `all`, `every`,
  `count`, `length`, `sum`, `min`, `max`, `average`, `includes` (`IN (…)`, on a query of one
  column) and `first()` (a scalar subquery, or a row) translate as they do on a relation. A
  predicate may use the outer row, which makes the subquery correlated. Query filters apply,
  with the parameters of the enclosing statement's context.
- **A SQL function** (`Sql.now()`, a `Sql.fn`) called with plain values is SQL, and so is
  everything computed from it in the lambda. A module-level helper of the same file (`dbMillis`
  above) is expanded rather than called; a helper from another file must be a `quote`.
- **What has no SQL meaning is an error**, never a folded value: an Effect other than a query's
  terminal operator (`firstOption()`), a query used as a condition (`!db.x` rather than
  `!db.x.any()`), and a SQL function's result computed in JavaScript (`dbMillis()` outside a
  lambda throws instead of giving `NaN`).

### JSON columns

A property path into a `json` or `jsonb` column is translated with `->` and `->>`. The column's
schema says what is stored at the path, and so how it is read:

```ts
class Account extends Model.Class<Account>("Account")({
  id: Schema.Number,
  settings: Schema.Struct({
    plan: Schema.String,
    seats: Schema.Number,
    owner: Schema.Struct({ name: Schema.String }),
    limits: Schema.NullOr(Schema.Struct({ max: Schema.Number })),
  }),
  extra: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
}) {}

db.accounts
  .where((a) => a.settings.plan === "pro" && a.settings.seats > 5)
  .orderBy((a) => a.settings.owner.name)
  .select((a) => ({ id: a.id, max: a.settings.limits?.max ?? 0 }));
// WHERE ("settings" ->> 'plan') = $1 AND ("settings" ->> 'seats')::float8 > 5
```

- A string is read as text, a number as `float8`, a boolean as `boolean`, and from there every
  operator and method listed above applies, as do `groupBy`, `orderBy` and the aggregates.
- An object or array inside the JSON is selected as it is stored.
- A missing key, an optional property and a JSON `null` are all `null`.
- Where the schema says nothing (`Schema.Unknown`, the values of a `Schema.Record`), any path is
  accepted and the value is read as what it is compared with: `a.extra.region === "eu"` compares
  text, `a.extra.score > 40` a number.
- A path the schema does not have is an error when the query is built.
- `Sql.jsonContains(a.settings, { plan: "pro" })` is `@>` (the value is bound as `jsonb`), and
  `Sql.jsonHasKey(a.extra, "region")` is `?`. Both take a column or a path, `json` or `jsonb`, and
  a `jsonb` column with a GIN index is searched by it.

Written values (`insert`, `executeUpdate`, upserts) are bound as JSON (`$1::jsonb`) whenever the
column holds JSON: a struct, an array of objects, `Schema.Json`, or `Schema.Unknown` on a column
configured with `hasColumnType("jsonb")` (or `"json"`). Objects, arrays, numbers and booleans are
stored as such, and a string is stored as a JSON string, never parsed as JSON text. A path into a
`Schema.Json` column is untyped, as for `Schema.Unknown`.

An update sets single keys as JavaScript would, by spreading the value first. The rest stays as it
is stored, and nothing is read into the application:

```ts
db.accounts
  .where((a) => a.id === id)
  .executeUpdate((a) => ({
    settings: { ...a.settings, plan: "pro", owner: { ...a.settings.owner, name: a.name } },
  }));
// Postgres: settings || jsonb_build_object('plan', …, 'owner', …)
// SQLite:   json_set(settings, '$."plan"', …, '$."owner"', …)
```

- The new values are constants, which are encoded by the schema of their key, or come from the row.
  Objects and arrays can be built from both.
- `undefined` removes the key. A value that is null, or no object, is spread as `{}`.
- It works in `executeUpdate` and `onConflictDoUpdate`, not in `select`.

## SQLite

The same models, queries, writes and sessions run on SQLite 3.42 or later, through
`@effect/sql-sqlite-bun` or `@effect/sql-sqlite-node`. Statements follow the client they run on.
The context says `sqlite` for what has no client, which is migrations and `toSql()`:

```ts
class Note extends Model.Class<Note>("Note")({
  id: Schema.String,
  tags: Schema.Array(Schema.String),
  pinned: Schema.Boolean,
  at: Schema.Date,
  nr: Model.GeneratedByDb(Schema.Int),
}) {}

export class AppDb extends DbContext.Service<AppDb>()(
  "app/AppDb",
  { notes: entity(Note, (e) => e.property("nr", (p) => p.isRowId())) },
  { dialect: "sqlite" },
) {}

export const AppDbLive = AppDb.layer.pipe(
  Layer.provideMerge(SqliteMigrator.layer({ loader: fromFileSystem("migrations") })),
  Layer.provide(SqliteClient.layer({ filename: "app.db" })),
);
```

**How values are stored**

| Schema                                      | In SQLite                                                                                                       |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `Schema.Boolean`                            | `INTEGER`, 0 or 1                                                                                               |
| `Schema.Date`, `Schema.DateTimeUtcFromDate` | `INTEGER`, milliseconds since 1970; or, with `hasColumnType("TEXT")`, text exactly as `toISOString()` writes it |
| structs, `Schema.Json`, arrays              | `TEXT`, JSON                                                                                                    |
| `Schema.BigInt`                             | `INTEGER`; read without loss above 2^53                                                                         |
| `Schema.NumberFromString`                   | `NUMERIC`, a floating-point number: SQLite has no exact decimals                                                |
| `Schema.Uint8Array`                         | `BLOB`                                                                                                          |

`Schema.BooleanFromBit`, `Schema.fromJsonString(…)` and the like work too. A stored value that is
none of these (a boolean of 2, a date in another text form) is an error when it is read.

SQLite does not enforce the types of columns. `validateReads: true` in the context's options checks
all that is read by its schema; without it only schemas that change a value (such as dates) run, as
in Postgres.

**The order of insertion** is `rowid`. `isRowId()` maps it to a field that the database fills in:
`db.notes.orderBy((n) => n.nr)`. It is not a column of its own: migrations leave it out, and it
cannot be written. `VACUUM` may give the rows of a table without an `INTEGER PRIMARY KEY` other
numbers, in the same order, so do not keep them elsewhere. A table declared
`e.withoutRowId()` has none.

**Migrations** are generated and run in the same way. A change that `ALTER TABLE` of SQLite cannot make is made by
creating the table anew and copying the rows, in their order; triggers and indexes that the model
does not know are lost, and a warning says so. If other tables refer to that table, dropping the
old one would delete their rows while foreign keys are enforced, so the generated file refuses to
run then: set `PRAGMA foreign_keys = OFF` before the migrator, and `ON` after it.

**What is different from Postgres**

- `forUpdate()` and `Sql.jsonContains` are errors. So are `Sql.like` with a pattern that depends on
  the row, comparing whole JSON objects, arrays of bytes, and writing `NaN`.
- `null` sorts first, not last. Text sorts by code point.
- `toLowerCase`, `toUpperCase` and `Sql.ilike` know only the letters A to Z.
- Division by zero, `Math.sqrt` of a negative number and `Number("x")` are `null`, not an error.
- A `bigint` result beyond 64 bits is an error when it is read.
- An `insert` of rows that leave out different columns with a default is several statements, in one
  transaction, unless the model states the default with `hasDefaultSql`.
- For `targetWhere` to match a partial index, strings need `Sql.literal`, as in Postgres.
- `Sql.fn` names SQLite's functions. One that returns `"date"` has to return milliseconds.

## Writes

Each write is one SQL statement, run when its Effect is. Rows that were read are plain values:
changing them does nothing, and nothing is saved implicitly.

```ts
// insert: one row or many, as the model's insert variant; generated fields are left out
const user = yield * db.users.insert({ name: "Ada", age: 36 }).returning();
const count = yield * db.users.insert([a, b, c]);

// update and delete apply to the rows of a query, without loading them
yield * db.users.where((u) => u.id === id).executeUpdate({ name: "Ada L." });
yield *
  db.posts
    .where((p) => p.author.isAdmin && !p.published)
    .executeUpdate((p) => ({ views: p.views + 1n, title: `${p.author.name}: ${p.title}` }));
yield * db.posts.where((p) => p.createdAt < cutoff).executeDelete();

// insert the rows of a query: INSERT INTO … SELECT …
yield *
  db.archive
    .insertFrom(
      db.orders.where((o) => o.closed).select((o) => ({ orderId: o.id, total: o.total * 2 })),
    )
    .onConflictDoNothing("orderId");

// upsert
yield *
  db.stock
    .insert({ warehouse, sku, qty })
    .onConflictDoUpdate(["warehouse", "sku"], (existing, proposed) => ({
      qty: existing.qty + proposed.qty,
    }));
```

- **Result.** Each is an Effect of the number of rows affected. `.returning()` gives the rows
  instead (the deleted rows, for a delete), and `.returning((row) => …)` a projection of them,
  which may include collections (`row.posts.count()`). `.toSql()` shows the statement.
- **Values** are validated and encoded by the column's schema, and are always bind parameters. A
  value that does not match is a `SchemaError` failure before any SQL runs.
- **SQL expressions as values:** `Sql.now()`, a `Sql.fn` call, or `Sql.expr(() => …)` for an
  expression around them (`Sql.expr(() => dbMillis())`), can be given to `insert` and to the
  object of `executeUpdate`. They are written as SQL, and the column's schema does not validate
  them (the database computes them); the other values of the row are validated as usual. In an
  `executeUpdate` lambda no wrapper is needed: `executeUpdate(() => ({ heartbeatAt: dbMillis() }))`.
- **`executeUpdate`** takes a plain object, or a lambda over the row for values computed in the
  database (`u.balance + amount`, relations, subqueries). `undefined` leaves a column alone;
  `null` sets it to NULL. (`cond ? value : undefined` is an expression, and its `undefined` is
  NULL.)
- **Queries with joins, paging or a lock** work: `orderBy(…).take(10).executeDelete()`,
  conditions on relations and `forUpdate()` become a subquery on the primary key.
- **No accidental full-table writes.** A statement that nothing narrows (no condition left after
  folding, no paging, no inner join) is rejected; pass `{ unfiltered: true }` to mean it.
- **`insertFrom(query)`** inserts what a query selects, in one statement. The query is projected
  to the table's columns (`select((r) => ({ column: value, … }))`, checked by the type checker);
  columns it leaves out take their database default, or the value the model generates on insert
  (`Model.DateTimeInsert`). It takes `onConflictDoNothing`, `onConflictDoUpdate` and
  `returning` like `insert`.
- **Large inserts** are split to stay under the database's parameter limit, inside one transaction.
- **`onConflictDoNothing(target?, { targetWhere })`** and
  **`onConflictDoUpdate(target, values?, { targetWhere, where })`**; without `values`, the existing
  row takes every inserted value. `targetWhere` is the predicate of a partial unique index
  (`ON CONFLICT (…) WHERE …`), and `where` updates the existing row only when it holds
  (`DO UPDATE … WHERE …`); a row it leaves alone is not counted or returned:

```ts
// one live position per device (a unique index WHERE NOT retired); keep only the newest
yield *
  db.positions.insert(position).onConflictDoUpdate("device", undefined, {
    targetWhere: (p) => !p.retired,
    where: (existing, proposed) => existing.at < proposed.at,
  });
// INSERT … ON CONFLICT ("device") WHERE NOT "retired"
//   DO UPDATE SET "at" = "excluded"."at", … WHERE ("t0"."at" < "excluded"."at")
```

Use `targetWhere: (row) => row.status === Sql.literal("pending")` when the partial index
compares to that string. PostgreSQL's generic plan needs the string in the predicate to infer
the index. Use regular bind parameters for request values.

- The names `executeUpdate` / `executeDelete` (as in EF Core) are deliberate: the build step finds
  query lambdas by method name, and `update` is too common a name elsewhere (`Ref.update`).

## Change tracking

A session is a unit of work: it remembers the rows it loads, and `saveChanges` writes whatever
was changed on them. It is opt-in per unit of work; queries run outside a session are never
tracked.

```ts
const uow = db.session();
const order = yield * uow.first(db.orders.where((o) => o.id === id).include("lines"));
order.status = "shipped"; // rows are plain mutable objects
for (const line of order.lines) line.shipped = line.quantity;
uow.remove(order.lines[0]!);
const note = uow.add(db.notes, { orderId: order.id, text: "left the warehouse" });
yield * uow.saveChanges(); // one transaction
note.id; // generated values are filled in
```

- **Reading:** `uow.load(query)`, `uow.first(query)`, `uow.firstOption(query)` and
  `uow.find(db.orders, key)`. Every table row in the result is tracked, including rows reached
  through `include` or selected inside a projection.
- **Identity map:** a session holds one object per primary key. Loading a row again returns the
  same object with its local changes; `find` answers from the map without a query.
- **Detection is by snapshot,** with no proxies: `saveChanges` compares each row with a copy
  taken when it was loaded (see [How it is fast](#how-it-is-fast)). In-place changes (`row.tags.push("x")`, `row.meta.rank = 2`,
  `date.setHours(…)`) are noticed. Assigning an equal value is not a change.
- **`saveChanges` batches:** one `INSERT … RETURNING` per table, one `UPDATE` per table and set
  of changed columns (only those columns are written), one `DELETE` per table. Inserts run
  first, in the order tables were first added to; then updates; then deletes, in removal order.
- **A failed save writes nothing** and leaves the session as it was, so it can be retried. The
  exception is a transaction of your own around `saveChanges` that rolls back after it
  succeeded: the session then believes the changes were saved, so discard it.
- **Optimistic concurrency:** a row that is gone fails the save with `ConcurrencyError`. With
  `isConcurrencyToken()` on a number column, so does a row someone else changed; the column is
  checked and incremented on every save.
- **`uow.changes()`**, `hasChanges()`, `state(row)`, `detach(row)` and `clear()` inspect and
  manage what is tracked.

What it does not do: relations are not tracked. Pushing into `order.lines` or assigning
`line.order` changes nothing; use `add` and set the foreign key. A parent and its children are
saved with two `saveChanges` calls (the first yields the parent's key), inside
`sql.withTransaction` if they must be atomic. A session is for one fiber and one unit of work.

Measurements are under [Benchmarks](#benchmarks).

### How it is fast

- **Snapshots are stored by column.** Each table has one array per column, and a tracked row is
  a slot number: there is no snapshot object per row, and arrays of numbers stay unboxed.
- **The hot loops are generated per table.** Taking a snapshot and scanning for changes are
  compiled (`new Function`) into straight-line property reads for that table's columns, and
  arrays and structs get copy and compare functions generated from their schemas. Where code
  generation is not allowed (a Content Security Policy, some edge runtimes) a generic
  implementation with the same behaviour is used.
- **The scan is allowed false alarms, never misses.** It compares with `!==`; a row it flags is
  then compared exactly, which is where `NaN` and equal-but-distinct objects are sorted out.

Two alternatives were measured and rejected, both in `bench/tracking.ts`:

- **Proxies** know their changes for free, but every property read through one costs about 7×
  a plain read (360 µs against 47 µs for four properties of 10,000 rows), and reads far
  outnumber saves.
- **Native code** (Rust compiled to WebAssembly, `bench/wasm/diff.rs`). In its best case,
  numeric columns only, copying the current values into WebAssembly memory and comparing there
  takes 40 µs for 10,000 rows; the generated JavaScript takes 43 µs for the same columns. The
  rows live in the JavaScript heap, so reading them is the cost either way, and strings and
  objects cannot cross the boundary cheaply at all.

## Sharing queries

Lambdas do not have to be inline. There are three kinds of reusable piece.

**Expressions** are functions of a row. Declare them with `quote`; passing a query of the model
first types the row parameter:

```ts
// queries/users.ts
export const isAdult = quote(AppDb.model.users, (u) => u.age !== null && u.age >= 18);
export const olderThan = quote(
  AppDb.model.users,
  (u, age: number) => u.age !== null && u.age > age,
);
export const displayName = quote(AppDb.model.users, (u) => `${u.name} <${u.email}>`);
export const publishedPosts = quote(AppDb.model.users, (u) => u.posts.where((p) => p.published));

// an expression can use other expressions
export const isActiveAuthor = quote(
  AppDb.model.users,
  (u) => isAdult(u) && publishedPosts(u).some(),
);
```

They can be passed to an operator or called inside any lambda, on the row or a related one
(a required relation; an optional one has nullable columns, so it is a different type):

```ts
db.users.where(isAdult);
db.users.where((u) => olderThan(u, min) && !u.isAdmin).select((u) => displayName(u));
db.posts.where((p) => isActiveAuthor(p.author));
```

A call is expanded into the surrounding query, so the result is still one SQL statement and
extra arguments are bind parameters. The expression also remains the ordinary function it was,
so it can be called in unit tests (its parameter type is the query's row, relations included).

Inside one file, `quote` is optional: a module-level `const helper = (row) => …` that a query
refers to by name is picked up by the build step. A helper that takes no row
(`const dbMillis = () => datePart("epoch", clockTimestamp()) * 1000`) is expanded the same way,
so the SQL functions and queries in it stay SQL. Across files it is required, because the build
step sees one file at a time; a helper that was missed is reported when the query is built.

**Query functions** take a query and return one. They are plain TypeScript and compose with
`pipe`:

```ts
type Post = RowIn<typeof AppDb.model.posts>; // the row a query's lambdas receive

export const published = <W, Env>(posts: Query<Post, W, Env>) => posts.where((p) => p.published);
export const newest =
  (n: number) =>
  <W, Env>(posts: Query<Post, W, Env>) =>
    posts.orderByDescending((p) => p.createdAt).take(n);

db.posts.pipe(published, newest(10));
```

Keeping `W` and `Env` generic keeps the result writable (`.pipe(published).executeDelete()`)
and free of any requirement beyond the context.

**Whole queries with parameters** are functions that return a query; the result stays
composable: `const postsByAuthor = (id: UserId) => db.posts.where((p) => p.authorId === id)`.

## Semantics

The translation follows JavaScript, not SQL, wherever the two differ and it is practical:

- `a === b` is null-safe; `a !== 1` and `!(a === 1)` are true when `a` is null.
- Truthiness (`!s`, `s || fallback`, `Boolean(n)`) treats `null`, `''` and `0` as JavaScript does.
- `/` is floating-point division; `Math.round` rounds half up; `String(null)` is `"null"`.
- Values compared with a column are encoded through that column's schema.
- Strings, dates, arrays and captured numbers are always bind parameters. Only numbers written
  literally in a lambda, and `take`/`skip` counts (checked to be integers), are inlined.

## How it works

1. **Build time** (`@blitz/effect-linq/compiler`, ~900 lines on `oxc-parser`). Every arrow function passed
   to a query operator is wrapped: the original function is kept, and a JSON expression tree is
   attached to it. The largest subexpressions that do not mention a lambda parameter become
   thunks, so captured variables are read lazily, at execution. The transform is syntactic (it
   knows method names, not types), so a lambda passed to some unrelated `.where()` is wrapped too;
   that is harmless, since it remains the same function.
2. **Run time.** Operators build an immutable list of steps. Executing replays them over symbolic
   values (row, column, constant, collection, group), producing a SQL fragment tree and a reader
   that turns driver rows into results. To-one relations become `LEFT JOIN`s, to-many relations
   correlated subqueries, nested collections `json_agg`, and anything applied after `take` /
   `distinct` / an aggregate wraps the query in a subquery.
3. **Execution** goes through the Effect SQL client the context was installed on, so pooling,
   transactions, tracing and errors are Effect SQL's.

## What is proven

Run `vp test` (needs Postgres, see below). Most of the 404 tests run twice, on Postgres and on
SQLite; `vp test --project sqlite` needs no server, and `bun --bun vp test --project sqlite` uses
Bun's client instead of Node's:

- **Differential** (`tests/differential.test.ts`): 140 expressions each run twice over the same 300
  rows, in the database and as the original JavaScript function, and must agree. This is what backs
  the semantics section.
- **Behaviour** (`tests/query.test.ts`): relations, nested collections, grouping, joins, paging,
  subqueries, codecs, bigint precision through JSON, injection attempts, transactions, errors.
- **SQL and plans** (`tests/sql.test.ts`): pinned SQL for representative queries, and `EXPLAIN`
  checks that parameters and relation joins stay index-friendly.
- **Writes** (`tests/write.test.ts`): every statement form against real tables, codecs both ways,
  40 concurrent increments with none lost, a 23,000-row insert that is split and rolls back as
  a whole, the full-table guard, transactions, pinned SQL and a plan check.
- **Change tracking** (`tests/session.test.ts`): detection for every column type including
  in-place changes, the identity map, batching (statement counts are asserted), failed saves
  that leave nothing behind, version conflicts under concurrency, and 25,000-row change sets.
- **Values that do not depend on the row** (`tests/lambda-sql.test.ts`): queries named inside a
  lambda (inline, in a variable, `asMany()`) as `EXISTS`, `NOT EXISTS`, scalar and `IN`
  subqueries under query filters, and SQL functions in arithmetic, `??` and comparisons, in
  conditions, `insert` and `executeUpdate`, pinned and run.
- **Sharing** (`tests/sharing.test.ts`, `tests/shared/queries.ts`): expressions and query
  functions imported from another file, same-file helpers, and what the build step picks up.
- **Build** (`tests/e2e.test.ts`): the package is built with `vp pack`, an example app is built
  against it minified with the plugin in strict mode and run by plain Node; the same source run
  through the Node loader hook, by Bun with its plugin preloaded, and from a `Bun.build` bundle,
  must print the same output.
- **JSON paths** (`tests/json.test.ts`): typed and untyped paths into `jsonb` and `json` columns,
  nulls and missing keys, array elements, grouping and ordering by a path; JSON writes of
  `Schema.Json` and `Schema.Unknown` columns; `Sql.jsonContains` and `Sql.jsonHasKey`.
- **Locks, upserts, insertFrom** (`tests/lock.test.ts`, `tests/upsert.test.ts`,
  `tests/insert-from.test.ts`): pinned lock clauses, two concurrent `SKIP LOCKED` claims that
  never take the same job, partial unique indexes and conditional updates, `INSERT … SELECT`.
- **SQLite** (`tests/sqlite/`): every kind of value stored, read back, nested and compared, the
  characters that mean something to `GLOB` and `LIKE`, `rowid`, pinned SQL, and migrations run by
  Effect's migrator, with tables made anew without losing rows, order or numbering.
- **Compiler and types** (`tests/compiler.test.ts`, `tests/types.test.ts`).
- **Model** (`tests/model.test.ts`, `tests/models.ts`): `Model.Class` entities configured with the
  builder; two generations of migrations generated from the model and run by `PgMigrator`; the
  context as a service, with another service depending on it, transactions and a swapped layer.
- **Review** (`tests/review.test.ts`): a regression test for each defect two independent reviews
  found, among them partial writes on a failed one-statement save, the full-table guard on
  queries that follow relations, and identity-map key collisions.

```sh
docker run -d --name linq-pg -e POSTGRES_PASSWORD=linq -e POSTGRES_DB=linq -p 54871:5432 postgres:17-alpine
vp test    # or set LINQ_TEST_DATABASE_URL
vp check
vp pack
```

## Benchmarks

Benchmarks use [strobe](https://github.com/anomalyco/strobe), which runs two sides in alternating
pairs of fresh processes and gives a verdict with a confidence interval, or says it cannot tell.
[`perf/linq.bench.ts`](perf/linq.bench.ts) has three implementations of the same journeys against
the same 20,000-row Postgres table:

- **raw**: hand-written SQL through Effect SQL, rows decoded with the same schemas
- **statements**: effect-linq queries, `insert()` and `executeUpdate()`
- **session**: effect-linq with change tracking

```sh
bun run bench:check      # each case once: does it run?
bun run bench:overhead   # raw -> statements: what the library adds
bun run bench            # statements -> session: what tracking adds
bunx strobe bench perf/linq.bench.ts --base main --head .   # did a change help?
```

Results on an Apple M4 Max, macOS, Postgres 17 in Docker on the same machine, Node 22. Each
figure is one measured run, which repeats the journey as noted. The machine was not quiet (strobe
warned of 26–32% background CPU load), and several comparisons did not reach a verdict. Read the
intervals, not the medians.

**What the library adds** (raw → statements):

| Journey                       | raw     | statements | Run time                          | CPU time            |
| ----------------------------- | ------- | ---------- | --------------------------------- | ------------------- |
| 30 queries of 1,000 rows      | 29.7 ms | 28.8 ms    | not decided (−10% to +2%)         | +6% (+2% to +9%)    |
| 4 queries of 10,000 rows      | 36.0 ms | 36.6 ms    | not decided (−5% to +70%)         | −6% (−10% to 0%)    |
| 5× load 100 rows, update each | 43.5 ms | 45.2 ms    | +4% (+1% to +9%), slightly slower | +26% (+22% to +30%) |
| 4× insert 1,000 rows          | 33.0 ms | 31.6 ms    | not decided (−10% to +16%)        | 0% (−16% to +28%)   |

Reads and inserts cost about the same as hand-written SQL. A statement per row costs a quarter
more CPU, because each `executeUpdate` is translated when it runs; that is 4% of the wall time,
which the database dominates.

**What change tracking adds** (statements → session):

| Journey                       | statements | session | Run time                    | CPU time            |
| ----------------------------- | ---------- | ------- | --------------------------- | ------------------- |
| 30 queries of 1,000 rows      | 31.0 ms    | 39.4 ms | +23% (+6% to +42%), slower  | +13% (+10% to +16%) |
| 4 queries of 10,000 rows      | 42.9 ms    | 48.0 ms | +12% (+2% to +17%), slower  | +33% (+25% to +44%) |
| 5× load 100 rows, update each | 45.6 ms    | 19.7 ms | −58% (−66% to −49%), faster | −36% (−62% to −30%) |
| 4× insert 1,000 rows          | 32.6 ms    | 39.6 ms | +23% (+1% to +49%), slower  | +75% (+66% to +86%) |

Tracking makes reads slower and pays for itself when many rows are edited to different values:
one batched `UPDATE` instead of a hundred. Inserting through a session is slower than
`insert([...])`, because it gets back and tracks every inserted row. When one expression
describes the change, a single set-based `executeUpdate` beats both and needs no read.

Looking for changes among 10,000 tracked rows takes about 64 µs (12.9 ms for 200 scans, 12.6 to
13.0 ms across six launches), roughly 6 ns per row.

Strobe also referees changes to the library itself. The last round of optimisation, measured
with `--base HEAD --head .`: a statement per row became 24% faster (−36% to −6%; CPU −69%) by
taking the affected-row count from the driver instead of wrapping each write in a counting
query, and session inserts 8% faster (−16% to −1%; CPU −13%) by fetching back only the columns
the database filled in. No other journey moved.

`bun run bench:experiments` runs the two design experiments described under
[How it is fast](#how-it-is-fast) (proxies, and Rust compiled to WebAssembly).

## Limitations

Known gaps, roughly in the order they would matter:

- **Migrations are forward-only** (as Effect's `Migrator` is) and do not detect renames. There is
  no command-line tool yet: `Migrations.add` is called from a script. Check constraints, views,
  enums and extensions are not generated.
- **A `Model.Class` field must be in the select variant** to be a column, and fields that are
  not plain columns (in Postgres, `Model.JsonFromString` and the SQLite-oriented variants) need a
  matching `hasColumnType`.

- **Change tracking does not follow relations:** no cascading saves of object graphs, no
  ordering of statements by foreign key beyond inserts-updates-deletes, and inserted rows are
  matched to their generated values by position in `RETURNING`.
- `returning()` cannot follow a to-one relation, and an `executeUpdate` over a join that yields
  the same row twice applies one of the values, as in SQL.
- **Postgres and SQLite only.** Postgres is tested on 17 with `@effect/sql-pg` 4.1; the SQL uses
  `json_agg`, `FILTER`, `LATERAL` and `starts_with`. [SQLite](#sqlite) says what differs there.
- **Where JavaScript is not followed:** `<`/`>` with null (SQL: no match; JS coerces null to 0),
  string ordering (database collation), `%` on float columns, division by zero (an error), and
  date parts from non-UTC getters (session time zone).
- **Equality between two nullable columns** uses `IS NOT DISTINCT FROM`, which cannot use an
  index. Relation joins are exempt (they use `=`).
- **Lambdas are found syntactically:** inline at the operator call, wrapped in `quote()`, or a
  module-level `const` arrow function in the same file (not `let`, `function` declarations or
  class members). Operators on your own wrapper types need the plugin's `methods` option. Lambda
  bodies are single expressions, and `function` lambdas cannot use `this` or `arguments`.
- **`strict: true` has no per-call opt-out:** an unrelated `.all(…)`, `.select(…)` or `.first(…)`
  call with a multi-statement arrow function (an Express or Hono `app.all(path, handler)`) fails
  the build. Use `exclude` for such files, or leave `strict` off for them.
- **Smaller divergences from JavaScript:** `a && b` used as a value is a boolean; a constant in
  the projection of a left-joined query is not null for unmatched rows; a `leftJoin` condition
  cannot follow a relation.
- **Update lambdas are checked for unknown columns when they run,** not by the type checker.
  Neither is a column that `insertFrom` must set and its projection leaves out.
- **Upsert options are written inline:** the build step finds the lambdas of `targetWhere` and
  `where` in an object literal written in the `onConflictDoUpdate`/`onConflictDoNothing` call,
  not in an object kept in a variable. For Postgres to match a partial index, `targetWhere`
  should use what is inlined (booleans, `null` checks, numbers written in the lambda): a string
  is a bind parameter, and Postgres cannot prove a predicate with a parameter implies the index's.
- **`union` and `concat`** cannot combine projections with collections or `include`d relations,
  and `union` needs comparable values (a `json` column, unlike `jsonb`, has no equality).
- **Query filters** use only the row's own columns (not relations), and their parameters are not
  type-checked at `on(client, { filters })` (unknown names are rejected when binding). A
  `hasQueryFilter` that is not `scopedBy` does not check the values an insert writes, and a row
  of another tenant can still be referenced by a foreign key: the filter hides it, the database
  does not forbid it. Row-level security remains the defense in depth.
- **Row locks** cannot name other tables (`FOR UPDATE OF` is always the query's own table) and
  cannot be used inside a lambda.
- **`include` is one level**, by name. For filtered or nested loading, use `select`.
- **`groupBy` must be followed by `select`**; groups cannot be materialized as arrays.
- **JSON paths read what is stored.** A schema that transforms values inside a JSON column (a
  date kept as a string) is not applied to a value selected by path. There is no `some`/`includes`
  over a JSON array (`Sql.jsonContains(a.items, [{ sku }])` covers many uses). An update can set
  keys, but not single elements of an array, and no keys of an object that its schema transforms as
  a whole (a `Schema.Class`, renamed keys).
- **No streaming**, no compiled-query cache (translation is cheap, but it is done every time).
- Without `strict`, an unsupported construct is a build warning plus an error when the lambda is
  used, because the plugin cannot tell a query lambda from a lookalike.
- Built against Effect 4.1's SQL modules (the tests pass on 4.1.0, 4.1.4 and 4.2.1) and checked with
  TypeScript 7 only.
