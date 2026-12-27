/** The SQL generated for SQLite, pinned, and what only SQLite has or lacks. */
import { Effect, Schema } from "effect";
import { Model } from "effect/schema";
import { SqlClient } from "effect/sql/SqlClient";
import { beforeEach, describe, expect, test } from "vite-plus/test";
import { entity, Migrations } from "../../src/index.ts";
import { session } from "../../src/session.ts";
import { dbContext } from "../../src/model.ts";
import { Client } from "../schema.ts";

class Thread extends Model.Class<Thread>("Thread")({
  id: Schema.String,
  title: Schema.String,
  open: Schema.Boolean,
  nr: Model.GeneratedByDb(Schema.Int),
}) {}
class Message extends Model.Class<Message>("Message")({
  id: Schema.String,
  threadId: Schema.String,
  body: Schema.String,
  at: Schema.Date,
}) {}

const entities = {
  threads: entity(Thread, (e) =>
    e
      .toTable("threads")
      .hasKey("id")
      .property("nr", (p) => p.isRowId())
      .hasMany("messages", () => Message, { foreignKey: "threadId" }),
  ),
  messages: entity(Message, (e) =>
    e
      .toTable("messages")
      .hasKey("id")
      .hasOne("thread", () => Thread, { foreignKey: "threadId" }),
  ),
};
const db = dbContext(entities, { dialect: "sqlite", naming: "snake_case" });

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(Client)) as Effect.Effect<A, E>);
const sqlOf = (query: { toSql(): { sql: string } }): string => query.toSql().sql;

beforeEach(() =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* sql.unsafe("drop table if exists messages");
      yield* sql.unsafe("drop table if exists threads");
      for (const statement of Migrations.createScript(db)) yield* sql.unsafe(statement);
      yield* db.threads.insert([
        { id: "z", title: "first", open: true },
        { id: "a", title: "second", open: false },
        { id: "m", title: "third", open: true },
      ]);
      yield* db.messages.insert(
        ["z", "z", "z", "a"].map((threadId, i) => ({
          id: `m${i}`,
          threadId,
          body: `body ${i}`,
          at: new Date(i * 1000),
        })),
      );
    }),
  ),
);

describe("generated SQL", () => {
  test("a query with a nested collection", () => {
    const ids = ["a", "z"];
    expect(
      sqlOf(
        db.threads
          .where((t) => ids.includes(t.id) && t.title.startsWith("f"))
          .orderBy((t) => t.nr)
          .skip(1)
          .select((t) => ({
            id: t.id,
            messages: t.messages
              .orderByDescending((m) => m.at)
              .take(2)
              .select((m) => ({ body: m.body, at: m.at })),
          })),
      ),
    ).toMatchInlineSnapshot(
      `"SELECT "t0"."id" AS "c0", (SELECT json_group_array(json_array("s2"."c0", "s2"."c1")) FROM (SELECT "t1"."body" AS "c0", "t1"."at" AS "c1" FROM "messages" AS "t1" WHERE ("t1"."thread_id" = "t0"."id") ORDER BY "t1"."at" DESC LIMIT 2) AS "s2") AS "c1" FROM "threads" AS "t0" WHERE (("t0"."id" IN (SELECT value FROM json_each(?))) AND ("t0"."title" GLOB ?)) ORDER BY "t0"."rowid" LIMIT -1 OFFSET 1"`,
    );
  });

  test("the last message of each thread", async () => {
    const query = db.messages
      .orderBy((m) => m.threadId)
      .thenByDescending((m) => m.at)
      .distinctBy((m) => m.threadId)
      .select((m) => m.id);
    expect(sqlOf(query)).toMatchInlineSnapshot(
      `"SELECT "s1"."c0" AS "c0" FROM (SELECT "t0"."id" AS "c0", "t0"."thread_id" AS "c1", "t0"."body" AS "c2", "t0"."at" AS "c3", "t0"."thread_id" AS "c4", "t0"."at" AS "c5", row_number() OVER (PARTITION BY "t0"."thread_id" ORDER BY "t0"."thread_id", "t0"."at" DESC) AS "c6" FROM "messages" AS "t0") AS "s1" WHERE "s1"."c6" = 1 ORDER BY "s1"."c4", "s1"."c5" DESC"`,
    );
    expect(await run(query.toArray())).toEqual(["m3", "m2"]);
  });

  test("a paged collection of each row", async () => {
    const query = db.threads
      .selectMany(
        (t) => t.messages.orderByDescending((m) => m.at).take(2),
        (t, m) => ({ title: t.title, body: m.body }),
      )
      .orderBy((r) => r.body);
    expect(sqlOf(query)).toMatchInlineSnapshot(
      `"SELECT "t0"."title" AS "c0", ("s2"."value" ->> '$[2]') AS "c1" FROM "threads" AS "t0" INNER JOIN json_each((SELECT json_group_array(json_array("s2"."c0", "s2"."c1", "s2"."c2", "s2"."c3", "s2"."c4")) FROM (SELECT "t1"."id" AS "c0", "t1"."thread_id" AS "c1", "t1"."body" AS "c2", "t1"."at" AS "c3", "t1"."at" AS "c4" FROM "messages" AS "t1" WHERE ("t1"."thread_id" = "t0"."id") ORDER BY "t1"."at" DESC LIMIT 2) AS "s2")) AS "s2" ON TRUE ORDER BY ("s2"."value" ->> '$[2]')"`,
    );
    expect(await run(query.toArray())).toEqual([
      { title: "first", body: "body 1" },
      { title: "first", body: "body 2" },
      { title: "second", body: "body 3" },
    ]);
  });
});

describe("the rowid", () => {
  test("is the order of insertion, and is read like any column", async () => {
    expect(
      await run(
        db.threads
          .orderBy((t) => t.nr)
          .select((t) => [t.nr, t.id])
          .toArray(),
      ),
    ).toEqual([
      [1, "z"],
      [2, "a"],
      [3, "m"],
    ]);
    const [added] = await run(
      db.threads.insert([{ id: "b", title: "fourth", open: true }]).returning(),
    );
    expect(added!.nr).toBe(4);
    const last = await run(
      Effect.gen(function* () {
        const uow = session();
        const thread = uow.add(db.threads, { id: "c", title: "fifth", open: true });
        yield* uow.saveChanges();
        thread.title = "changed";
        yield* uow.saveChanges();
        return thread.nr;
      }),
    );
    expect(last).toBe(5);
    expect(
      await run(
        db.threads
          .where((t) => t.nr > 3)
          .select((t) => t.title)
          .toArray(),
      ),
    ).toEqual(["fourth", "changed"]);
  });

  test("cannot be written, declared twice or used on Postgres", () => {
    expect(() =>
      sqlOf(db.threads.where((t) => t.id === "a").executeUpdate({ nr: 9 } as never)),
    ).toThrow(/nr/);
    expect(() =>
      dbContext({
        threads: entity(Thread, (e) => e.property("nr", (p) => p.isRowId()).withoutRowId()),
      }),
    ).toThrow(/but the table is withoutRowId/);
    expect(() => sqlOf(dbContext(entities).threads.asMany() as never)).toThrow(
      /"threads.nr" is SQLite's rowid, which Postgres does not have/,
    );
  });
});

describe("what SQLite does not have", () => {
  test("row locks", () => {
    expect(() => sqlOf(db.threads.forUpdate())).toThrow(/SQLite has no row locks/);
  });

  test("a context for one database does not take a client of the other", async () => {
    const postgres = dbContext(
      { messages: entity(Message, (e) => e.toTable("messages")) },
      { dialect: "postgres" },
    );
    await expect(run(postgres.messages.toArray())).rejects.toThrow(/Postgres/);
  });
});
