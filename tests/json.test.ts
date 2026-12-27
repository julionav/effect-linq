/** Paths into JSON columns: `row.settings.owner.name`. */
import { Effect, Layer, Schema } from "effect";
import { Model } from "effect/schema";
import { SqlClient } from "effect/sql/SqlClient";
import { beforeAll, describe, expect, expectTypeOf, test } from "vite-plus/test";
import { DbContext, entity, LinqError, Sql } from "../src/index.ts";
import { byDialect, Client, ddl, sqlite } from "./schema.ts";

class Account extends Model.Class<Account>("Account")({
  id: Schema.Number,
  settings: Schema.Struct({
    plan: Schema.String,
    seats: Schema.Number,
    active: Schema.Boolean,
    nick: Schema.optional(Schema.String),
    owner: Schema.Struct({ name: Schema.String, tags: Schema.Array(Schema.String) }),
    limits: Schema.NullOr(Schema.Struct({ max: Schema.Number })),
    items: Schema.Array(Schema.Struct({ sku: Schema.String, qty: Schema.Number })),
  }),
  extra: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
  legacy: Schema.Struct({ code: Schema.String }),
}) {}

// columns whose schema says any JSON (`Schema.Json`), or nothing (`Schema.Unknown`)
class Doc extends Model.Class<Doc>("Doc")({
  id: Schema.Number,
  data: Schema.Json,
  blob: Schema.NullOr(Schema.Unknown),
  note: Schema.NullOr(Schema.Unknown),
  at: Schema.Number,
}) {}

class JsonDb extends DbContext.Service<JsonDb>()("test/JsonDb", {
  accounts: entity(Account, (e) =>
    e
      .toTable("j_accounts")
      .hasKey("id")
      .property("legacy", (p) => p.hasColumnType("json")),
  ),
  docs: entity(Doc, (e) =>
    e
      .toTable("j_docs")
      .hasKey("id")
      .property("blob", (p) => p.hasColumnType("jsonb"))
      .property("note", (p) => p.hasColumnType("json")),
  ),
}) {}

const Live = JsonDb.layer.pipe(Layer.provideMerge(Client));

const run = <A, E>(effect: Effect.Effect<A, E, JsonDb | SqlClient>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(Live)) as Effect.Effect<A, E>);

const context = Effect.gen(function* () {
  return yield* JsonDb;
});

const use = <A, E>(
  f: (db: Effect.Success<typeof context>) => Effect.Effect<A, E, never>,
): Promise<A> => run(Effect.flatMap(context, f));

const accounts = JsonDb.model.accounts;

beforeAll(async () => {
  await run(
    Effect.gen(function* () {
      yield* ddl(`drop table if exists j_accounts, j_docs`);
      yield* ddl(
        `create table j_docs (id int primary key, data jsonb not null, blob jsonb, note json, at int not null default 0)`,
      );
      yield* ddl(
        `create table j_accounts (id int primary key, settings jsonb not null, extra jsonb, legacy json not null)`,
      );
      const db = yield* JsonDb;
      yield* db.accounts.insert([
        {
          id: 1,
          settings: {
            plan: "pro",
            seats: 10,
            active: true,
            nick: "ada",
            owner: { name: "Ada", tags: ["admin", "it's"] },
            limits: { max: 5 },
            items: [
              { sku: "a", qty: 2 },
              { sku: "b", qty: 7 },
            ],
          },
          extra: { region: "eu", score: 42, beta: true, nested: { deep: "x" }, gone: null },
          legacy: { code: "L1" },
        },
        {
          id: 2,
          settings: {
            plan: "free",
            seats: 1,
            active: false,
            owner: { name: "Grace", tags: [] },
            limits: null,
            items: [],
          },
          extra: null,
          legacy: { code: "L2" },
        },
        {
          id: 3,
          settings: {
            plan: "pro",
            seats: 3,
            active: true,
            owner: { name: "Linus", tags: ["dev"] },
            limits: { max: 50 },
            items: [{ sku: "c", qty: 1 }],
          },
          extra: { region: "us", score: 7 },
          legacy: { code: "L3" },
        },
      ]);
    }),
  );
});

describe("JSON paths", () => {
  test("a property is read as what its schema says it is", async () => {
    const query = accounts
      .where((a) => a.settings.plan === "pro" && a.settings.seats > 5)
      .select((a) => ({ id: a.id, plan: a.settings.plan, seats: a.settings.seats }));
    expect(query.toSql()).toEqual({
      sql:
        `SELECT "t0"."id" AS "c0", ("t0"."settings" ->> 'plan') AS "c1", ` +
        `("t0"."settings" ->> 'seats')::float8 AS "c2" FROM "j_accounts" AS "t0" ` +
        `WHERE ((("t0"."settings" ->> 'plan') = $1) AND (("t0"."settings" ->> 'seats')::float8 > 5))`,
      params: ["pro"],
    });
    const rows = await run(query.toArray());
    expect(rows).toEqual([{ id: 1, plan: "pro", seats: 10 }]);
    expectTypeOf(rows).toEqualTypeOf<Array<{ id: number; plan: string; seats: number }>>();
  });

  test("nested objects, booleans and ordering", async () => {
    const rows = await use((db) =>
      db.accounts
        .where((a) => a.settings.active)
        .orderByDescending((a) => a.settings.seats)
        .select((a) => ({ owner: a.settings.owner.name, active: a.settings.active }))
        .toArray(),
    );
    expect(rows).toEqual([
      { owner: "Ada", active: true },
      { owner: "Linus", active: true },
    ]);
    expectTypeOf(rows).toEqualTypeOf<Array<{ owner: string; active: boolean }>>();
  });

  test("string methods and arithmetic work on what a path yields", async () => {
    const rows = await use((db) =>
      db.accounts
        .where((a) => a.settings.owner.name.toLowerCase().startsWith("a"))
        .select((a) => ({ double: a.settings.seats * 2, label: a.settings.plan + "!" }))
        .toArray(),
    );
    expect(rows).toEqual([{ double: 20, label: "pro!" }]);
  });

  test("a missing key, an optional property and a JSON null are all null", async () => {
    const rows = await use((db) =>
      db.accounts
        .orderBy((a) => a.id)
        .select((a) => ({
          nick: a.settings.nick ?? "none",
          max: a.settings.limits?.max ?? -1,
          unlimited: a.settings.limits === null,
        }))
        .toArray(),
    );
    expect(rows).toEqual([
      { nick: "ada", max: 5, unlimited: false },
      { nick: "none", max: -1, unlimited: true },
      { nick: "none", max: 50, unlimited: false },
    ]);
    const limited = await use((db) =>
      db.accounts
        .where((a) => a.settings.limits !== null)
        .select((a) => a.id)
        .toArray(),
    );
    expect(limited.sort((a, b) => a - b)).toEqual([1, 3]);
  });

  test("an object or array inside the JSON comes back as it is stored", async () => {
    const rows = await use((db) =>
      db.accounts
        .where((a) => a.id === 1)
        .select((a) => ({
          owner: a.settings.owner,
          tags: a.settings.owner.tags,
          items: a.settings.items,
        }))
        .toArray(),
    );
    expect(rows).toEqual([
      {
        owner: { name: "Ada", tags: ["admin", "it's"] },
        tags: ["admin", "it's"],
        items: [
          { sku: "a", qty: 2 },
          { sku: "b", qty: 7 },
        ],
      },
    ]);
  });

  test("array elements and length", async () => {
    const rows = await use((db) =>
      db.accounts
        .orderBy((a) => a.id)
        .select((a) => ({
          first: a.settings.items[0]?.sku ?? null,
          tag: a.settings.owner.tags[1] ?? null,
          count: a.settings.items.length,
        }))
        .toArray(),
    );
    expect(rows).toEqual([
      { first: "a", tag: "it's", count: 2 },
      { first: null, tag: null, count: 0 },
      { first: "c", tag: null, count: 1 },
    ]);
    const busy = await use((db) =>
      db.accounts
        .where((a) => a.settings.items.length > 1)
        .select((a) => a.id)
        .toArray(),
    );
    expect(busy).toEqual([1]);
  });

  test("a value without a schema is compared as what it is compared with", async () => {
    const query = accounts
      .where((a) => a.extra!.region === "eu" && (a.extra!.score as number) > 40)
      .select((a) => a.id);
    expect(query.toSql().sql).toContain(
      `((("t0"."extra" ->> 'region') = $1) AND (("t0"."extra" ->> 'score')::float8 > 40))`,
    );
    expect(await run(query.toArray())).toEqual([1]);

    const rows = await use((db) =>
      db.accounts
        .orderBy((a) => a.id)
        .select((a) => ({
          beta: a.extra!.beta === true,
          deep: (a.extra!.nested as { deep: string }).deep === "x",
          raw: a.extra!.nested,
          gone: a.extra!.gone === null,
        }))
        .toArray(),
    );
    expect(rows).toEqual([
      { beta: true, deep: true, raw: { deep: "x" }, gone: true },
      { beta: false, deep: false, raw: null, gone: true },
      { beta: false, deep: false, raw: null, gone: true },
    ]);
  });

  test("grouping and aggregating by a path", async () => {
    const rows = await use((db) =>
      db.accounts
        .groupBy((a) => a.settings.plan)
        .select((g) => ({ plan: g.key, seats: g.sum((a) => a.settings.seats), n: g.count() }))
        .orderBy((r) => r.plan)
        .toArray(),
    );
    expect(rows).toEqual([
      { plan: "free", seats: 1, n: 1 },
      { plan: "pro", seats: 13, n: 2 },
    ]);
  });

  test("a json (not jsonb) column and a key that needs quoting", async () => {
    const rows = await use((db) =>
      db.accounts
        .where((a) => a.legacy.code === "L2")
        .select((a) => a.id)
        .toArray(),
    );
    expect(rows).toEqual([2]);
    expect(accounts.select((a) => a.extra!["it's"]).toSql().sql).toContain(`-> 'it''s'`);
  });

  test("updating by a path, and a path the schema does not have", async () => {
    const count = await use((db) =>
      db.accounts
        .where((a) => a.settings.plan === "free")
        .executeUpdate({ extra: { region: "none" } }),
    );
    expect(count).toBe(1);
    const moved = await use((db) =>
      db.accounts
        .where((a) => a.extra!.region === "none")
        .select((a) => a.settings.owner.name)
        .toArray(),
    );
    expect(moved).toEqual(["Grace"]);
    expect(() =>
      accounts.select((a) => (a.settings as unknown as { nope: string }).nope).toSql(),
    ).toThrow(LinqError);
    expect(() => accounts.select((a) => (a.id as unknown as { x: number }).x).toSql()).toThrow(
      /cannot be translated/,
    );
  });
});

describe("writing JSON values", () => {
  const docs = JsonDb.model.docs;
  const types = (id: number) =>
    run(
      SqlClient.use(
        (sql) =>
          sql.unsafe(
            byDialect({
              postgres: `select jsonb_typeof(data), jsonb_typeof(blob), json_typeof(note) from j_docs where id = $1`,
              // by the names Postgres has for them
              sqlite: `select ${["data", "blob", "note"]
                .map(
                  (name) =>
                    `(select case value when 'text' then 'string' when 'integer' then 'number' when 'real' then 'number' when 'true' then 'boolean' when 'false' then 'boolean' else value end from (select json_type(${name}) as value))`,
                )
                .join(", ")} from j_docs where id = ?1`,
            }),
            [id],
          ).values,
      ),
    );

  test("Schema.Json and Schema.Unknown on json and jsonb columns are written as JSON", async () => {
    const nested = { a: { b: [1, { c: "it's" }] }, d: null, e: true };
    const insert = docs.insert({
      id: 1,
      data: nested,
      blob: [1, "two", { three: 3 }],
      note: { n: 1 },
      at: 1,
    });
    expect(insert.toSql()).toEqual({
      sql:
        `INSERT INTO "j_docs" AS "t0" ("id", "data", "blob", "note", "at") ` +
        `VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5)`,
      params: [1, JSON.stringify(nested), `[1,"two",{"three":3}]`, `{"n":1}`, 1],
    });
    const row = await use((db) =>
      db.docs
        .insert({ id: 1, data: nested, blob: [1, "two", { three: 3 }], note: { n: 1 }, at: 1 })
        .returning(),
    );
    expect(row).toMatchObject({ data: nested, blob: [1, "two", { three: 3 }], note: { n: 1 } });
    expect(await types(1)).toEqual([["object", "array", "object"]]);
    // a path into a Schema.Json column is untyped, like Schema.Unknown in a record
    expect(
      await use((db) =>
        db.docs
          .where((d) => (d.data as any).a.b[1].c === "it's")
          .select((d) => d.id)
          .toArray(),
      ),
    ).toEqual([1]);
  });

  test("a string is a JSON string, not JSON text to parse", async () => {
    const text = `{"looks":"like an object"}`;
    const row = await use((db) =>
      db.docs.insert({ id: 2, data: text, blob: "plain", note: text, at: 1 }).returning(),
    );
    expect(row).toMatchObject({ data: text, blob: "plain", note: text });
    expect(await types(2)).toEqual([["string", "string", "string"]]);
  });

  test("executeUpdate with object values", async () => {
    const update = docs
      .where((d) => d.id === 1)
      .executeUpdate({ data: { x: [1, 2] }, blob: { y: { z: null } }, note: "n" });
    expect(update.toSql()).toEqual({
      sql:
        `UPDATE "j_docs" AS "t0" SET "data" = $1::jsonb, "blob" = $2::jsonb, "note" = $3::jsonb ` +
        `WHERE ("t0"."id" = 1)`,
      params: [`{"x":[1,2]}`, `{"y":{"z":null}}`, `"n"`],
    });
    expect(
      await use((db) =>
        db.docs
          .where((d) => d.id === 1)
          .executeUpdate({ data: { x: [1, 2] }, blob: { y: { z: null } }, note: "n" })
          .returning((d) => ({ data: d.data, blob: d.blob, note: d.note })),
      ),
    ).toEqual([{ data: { x: [1, 2] }, blob: { y: { z: null } }, note: "n" }]);
    expect(await types(1)).toEqual([["object", "object", "string"]]);
  });

  test("upserts", async () => {
    // without values: the existing row takes the inserted ones
    const replaced = await use((db) =>
      db.docs
        .insert({ id: 2, data: [{ k: 1 }], blob: { b: [true] }, note: null, at: 2 })
        .onConflictDoUpdate("id")
        .returning((d) => ({ data: d.data, blob: d.blob, note: d.note })),
    );
    expect(replaced).toEqual([{ data: [{ k: 1 }], blob: { b: [true] }, note: null }]);
    // with values
    const upsert = docs
      .insert({ id: 2, data: 1, blob: null, note: null, at: 3 })
      .onConflictDoUpdate("id", { data: { merged: ["x"] }, blob: "s" });
    expect(upsert.toSql().sql).toContain(
      `ON CONFLICT ("id") DO UPDATE SET "data" = $4::jsonb, "blob" = $5::jsonb`,
    );
    const rows = await use((db) =>
      db.docs
        .insert({ id: 2, data: 1, blob: null, note: null, at: 3 })
        .onConflictDoUpdate("id", { data: { merged: ["x"] }, blob: "s" })
        .returning((d) => ({ data: d.data, blob: d.blob })),
    );
    expect(rows).toEqual([{ data: { merged: ["x"] }, blob: "s" }]);
    expect(await types(2)).toEqual([["object", "string", null]]);
  });
});

describe("containment and keys", () => {
  test.runIf(sqlite)("SQLite has no containment", async () => {
    const query = accounts.where((a) => Sql.jsonContains(a.settings, { plan: "pro" }));
    await expect(run(query.toArray())).rejects.toThrow(/Sql.jsonContains is Postgres' @>/);
  });

  test.skipIf(sqlite)("Sql.jsonContains is @>", async () => {
    const query = accounts
      .where((a) => Sql.jsonContains(a.settings, { plan: "pro", owner: { tags: ["admin"] } }))
      .select((a) => a.id);
    expect(query.toSql()).toEqual({
      sql: `SELECT "t0"."id" AS "c0" FROM "j_accounts" AS "t0" WHERE (("t0"."settings")::jsonb @> $1::jsonb)`,
      params: [`{"plan":"pro","owner":{"tags":["admin"]}}`],
    });
    expect(await run(query.toArray())).toEqual([1]);
    // on a path, on a nullable column, on a json (not jsonb) column, and negated
    const pro = "pro";
    expect(
      await run(
        accounts
          .where(
            (a) =>
              Sql.jsonContains(a.settings.items, [{ sku: "c" }]) ||
              Sql.jsonContains(a.extra, { region: "eu" }),
          )
          .orderBy((a) => a.id)
          .select((a) => a.id)
          .toArray(),
      ),
    ).toEqual([1, 3]);
    expect(
      await run(
        accounts
          .where((a) => !Sql.jsonContains(a.extra, { score: 42 }) && a.settings.plan === pro)
          .select((a) => a.id)
          .toArray(),
      ),
    ).toEqual([3]);
    expect(
      await run(
        accounts
          .where((a) => Sql.jsonContains(a.legacy, { code: "L3" }))
          .select((a) => a.id)
          .toArray(),
      ),
    ).toEqual([3]);
  });

  test("Sql.jsonHasKey is ?", async () => {
    const key = "nick";
    const query = accounts.where((a) => Sql.jsonHasKey(a.settings, key)).select((a) => a.id);
    expect(query.toSql()).toEqual({
      sql: `SELECT "t0"."id" AS "c0" FROM "j_accounts" AS "t0" WHERE (("t0"."settings")::jsonb ? $1::text)`,
      params: ["nick"],
    });
    expect(await run(query.toArray())).toEqual([1]);
    expect(
      await run(
        accounts
          .where((a) => Sql.jsonHasKey(a.extra, "score") && !Sql.jsonHasKey(a.extra, "beta"))
          .select((a) => a.id)
          .toArray(),
      ),
    ).toEqual([3]);
    expect(() => accounts.where((a) => Sql.jsonHasKey(a.id, "x")).toSql()).toThrow(LinqError);
  });
});

describe("setting keys of a JSON value", () => {
  // of the row's own, so that other tests see what they wrote
  const set = <A>(
    f: (db: Effect.Success<typeof context>) => Effect.Effect<A, any, never>,
  ): Promise<{ settings: any; extra: any; legacy: any }> =>
    use((db) =>
      Effect.gen(function* () {
        yield* db.accounts.where((a) => a.id === 9).executeDelete();
        yield* db.accounts.insert({
          id: 9,
          settings: {
            plan: "pro",
            seats: 10,
            active: true,
            nick: "ada",
            owner: { name: "it's", tags: ["a", 'b"c'] },
            limits: null,
            items: [{ sku: "a", qty: 2 }],
          },
          extra: null,
          legacy: { code: "L9" },
        });
        yield* f(db);
        const row = yield* db.accounts.where((a) => a.id === 9).first();
        yield* db.accounts.where((a) => a.id === 9).executeDelete();
        return row;
      }),
    );

  test("a spread keeps what it does not name", async () => {
    const plan = "it's";
    const { settings } = await set((db) =>
      db.accounts
        .where((a) => a.id === 9)
        .executeUpdate((a) => ({ settings: { ...a.settings, plan, active: false } })),
    );
    expect(settings).toEqual({
      plan: "it's",
      seats: 10,
      active: false,
      nick: "ada",
      owner: { name: "it's", tags: ["a", 'b"c'] },
      limits: null,
      items: [{ sku: "a", qty: 2 }],
    });
  });

  test("paths, values of the row, nulls and objects made in the statement", async () => {
    const { settings, legacy } = await set((db) =>
      db.accounts
        .where((a) => a.id === 9)
        .executeUpdate((a) => ({
          settings: {
            ...a.settings,
            seats: a.settings.seats + a.id,
            active: a.id > 100,
            nick: undefined,
            owner: { ...a.settings.owner, name: a.settings.plan },
            limits: { max: a.id },
            items: [
              { sku: a.legacy.code, qty: a.id },
              { sku: "x", qty: 1 },
            ],
          },
          legacy: { ...a.legacy, code: `${a.legacy.code}!` },
        })),
    );
    expect(settings).toEqual({
      plan: "pro",
      seats: 19,
      active: false,
      owner: { name: "pro", tags: ["a", 'b"c'] },
      limits: { max: 9 },
      items: [
        { sku: "L9", qty: 9 },
        { sku: "x", qty: 1 },
      ],
    });
    expect(legacy).toEqual({ code: "L9!" });
    const cleared = await set((db) =>
      db.accounts
        .where((a) => a.id === 9)
        .executeUpdate((a) => ({ settings: { ...a.settings, limits: null } })),
    );
    expect(cleared.settings.limits).toBe(null);
    expect(cleared.settings.plan).toBe("pro");
  });

  test("what is null is spread as nothing, as in JavaScript", async () => {
    const { extra, settings } = await set((db) =>
      db.accounts
        .where((a) => a.id === 9)
        .executeUpdate((a) => ({
          extra: { ...a.extra, on: true, list: [1, a.id], nested: { deep: a.settings.plan } },
          settings: { ...a.settings, limits: { ...a.settings.limits, max: 3 } },
        })),
    );
    expect(extra).toEqual({ on: true, list: [1, 9], nested: { deep: "pro" } });
    expect(settings.limits).toEqual({ max: 3 });
  });

  test("in an upsert, and over a join", async () => {
    const { settings } = await set((db) =>
      Effect.gen(function* () {
        const row = yield* db.accounts.where((a) => a.id === 9).first();
        yield* db.accounts
          .insert({ ...row, settings: { ...row.settings, plan: "new", seats: 1 } })
          .onConflictDoUpdate("id", (old, proposed) => ({
            settings: { ...old.settings, plan: proposed.settings.plan },
          }));
        yield* db.accounts
          .where((a) => a.id === 9)
          .orderBy((a) => a.id)
          .take(1)
          .executeUpdate((a) => ({ settings: { ...a.settings, nick: a.settings.plan } }));
      }),
    );
    expect(settings).toMatchObject({ plan: "new", seats: 10, nick: "new" });
  });

  test("what cannot be written is an error", () => {
    const one = accounts.where((a) => a.id === 9);
    const failing = (update: () => { returning: () => unknown }) =>
      expect(() => (update().returning() as any).toSql());
    failing(() =>
      one.executeUpdate((a) => ({ settings: { ...a.settings, plan: 5 as never } })),
    ).toThrow(/does not match its schema/);
    failing(() =>
      one.executeUpdate((a) => ({ settings: { ...a.settings, plann: a.id } as never })),
    ).toThrow(/"plann" is not a property/);
    failing(() =>
      one.executeUpdate((a) => ({ settings: { seats: 1, ...(a.settings as object) } as never })),
    ).toThrow(/has to be spread before/);
    failing(() =>
      one.executeUpdate((a) => ({ extra: { ...(a.settings.items as any), x: 1 } })),
    ).toThrow(/array cannot be spread/);
    expect(() => accounts.select((a) => ({ ...a.settings, plan: "x" })).toSql()).toThrow(
      /cannot be selected/,
    );
  });
});
