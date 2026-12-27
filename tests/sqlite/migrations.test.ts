/** Migrations of SQLite, run by Effect's migrator. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { NodeServices } from "@effect/platform-node";
import { Cause, Effect, Exit, Layer, Schema } from "effect";
import { Model } from "effect/schema";
import * as Migrator from "effect/sql/Migrator";
import { fromFileSystem } from "effect/sql/MigratorFileSystem";
import { SqlClient } from "effect/sql/SqlClient";
import { afterAll, beforeEach, describe, expect, test } from "vite-plus/test";
import { entity, Migrations } from "../../src/index.ts";
import { dbContext } from "../../src/model.ts";
import { clientOf, newFile } from "../sqlite-schema.ts";

// the generated files import "effect", so they have to be inside the package
const root = mkdtempSync(new URL("./.migrations-", import.meta.url).pathname);
afterAll(() => rmSync(root, { recursive: true, force: true }));

let live: Layer.Layer<any, unknown>;
let directory: string;
let tests = 0;
beforeEach(() => {
  live = Layer.mergeAll(clientOf(newFile()), NodeServices.layer);
  directory = `${root}/${tests++}`;
});

const run = <A, E>(effect: Effect.Effect<A, E, any>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(live)) as Effect.Effect<A, E>);

const rowsOf = (statement: string) =>
  SqlClient.use((sql) => sql.unsafe(statement).values) as Effect.Effect<
    ReadonlyArray<ReadonlyArray<unknown>>,
    unknown,
    SqlClient
  >;

const migrateFrom = (from: string) => Migrator.make({})({ loader: fromFileSystem(from) });

class Team extends Model.Class<Team>("Team")({
  id: Model.GeneratedByDb(Schema.Int),
  name: Schema.String,
}) {}
class Person extends Model.Class<Person>("Person")({
  email: Schema.String,
  teamId: Schema.NullOr(Schema.Int),
  active: Schema.Boolean,
  joined: Schema.Date,
}) {}
class Badge extends Model.Class<Badge>("Badge")({
  email: Schema.String,
  kind: Schema.String,
  settings: Schema.Struct({ color: Schema.String }),
}) {}

const people = (e: any) =>
  e
    .toTable("people")
    .hasKey("email")
    .property("active", (p: any) => p.hasDefaultSql("1"))
    .hasIndex(["teamId"]);
const badges = entity(Badge, (e) => e.toTable("badges").hasKey("email", "kind").withoutRowId());

const v1 = dbContext(
  {
    teams: entity(Team, (e) => e.toTable("teams")),
    people: entity(Person, (e) =>
      people(e).hasOptional("team", () => Team, { foreignKey: "teamId", onDelete: "cascade" }),
    ),
    badges,
  },
  { dialect: "sqlite", naming: "snake_case" },
);

const seed = Effect.gen(function* () {
  yield* rowsOf("insert into teams (name) values ('one'), ('two'), ('three')");
  yield* rowsOf("delete from teams where id = 3");
  yield* rowsOf(
    "insert into people (email, team_id, joined) values ('z', 1, 1), ('a', 2, 2), ('m', 1, 3)",
  );
  yield* rowsOf("insert into badges values ('z', 'gold', '{\"color\":\"red\"}')");
});

describe("migrations", () => {
  test("the first one creates what the model describes", async () => {
    const first = await run(Migrations.add({ context: v1, directory, name: "initial" }));
    expect(first.statements).toMatchInlineSnapshot(`
      [
        "CREATE TABLE "teams" (
        "id" INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        "name" TEXT NOT NULL
      )",
        "CREATE TABLE "people" (
        "email" TEXT NOT NULL,
        "team_id" INTEGER,
        "active" INTEGER DEFAULT 1 NOT NULL,
        "joined" INTEGER NOT NULL,
        PRIMARY KEY ("email"),
        CONSTRAINT "people_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams" ("id") ON DELETE CASCADE
      )",
        "CREATE TABLE "badges" (
        "email" TEXT NOT NULL,
        "kind" TEXT NOT NULL,
        "settings" TEXT NOT NULL,
        PRIMARY KEY ("email", "kind")
      ) WITHOUT ROWID",
        "CREATE INDEX "people_team_id_idx" ON "people" ("team_id")",
      ]
    `);
    expect(first.warnings).toEqual([]);
    await run(migrateFrom(directory));
    await run(seed);
    // nothing changed, nothing to do
    expect((await run(Migrations.add({ context: v1, directory, name: "again" }))).file).toBe(
      undefined,
    );
    expect(JSON.parse(readFileSync(`${directory}/snapshot.json`, "utf8")).dialect).toBe("sqlite");
  });

  test("columns are added and dropped in place where SQLite can", async () => {
    class PersonV2 extends Model.Class<PersonV2>("Person")({
      email: Schema.String,
      teamId: Schema.NullOr(Schema.Int),
      active: Schema.Boolean,
      nick: Schema.NullOr(Schema.String),
      score: Schema.Number,
      leadId: Schema.NullOr(Schema.Int),
    }) {}
    const v2 = dbContext(
      {
        teams: entity(Team, (e) => e.toTable("teams")),
        people: entity(PersonV2, (e) =>
          people(e)
            .property("score", (p: any) => p.hasDefaultSql("0.5"))
            .hasOptional("team", () => Team, { foreignKey: "teamId", onDelete: "cascade" })
            .hasOptional("lead", () => Team, { foreignKey: "leadId" }),
        ),
        badges,
      },
      { dialect: "sqlite", naming: "snake_case" },
    );
    await run(Migrations.add({ context: v1, directory, name: "initial" }));
    await run(migrateFrom(directory));
    await run(seed);
    const second = await run(Migrations.add({ context: v2, directory, name: "columns" }));
    expect(second.statements).toMatchInlineSnapshot(`
      [
        "ALTER TABLE "people" DROP COLUMN "joined"",
        "ALTER TABLE "people" ADD COLUMN "nick" TEXT",
        "ALTER TABLE "people" ADD COLUMN "score" REAL DEFAULT 0.5 NOT NULL",
        "ALTER TABLE "people" ADD COLUMN "lead_id" INTEGER CONSTRAINT "people_lead_id_fkey" REFERENCES "teams" ("id")",
      ]
    `);
    expect(second.warnings).toEqual(["people.joined is dropped, with its data"]);
    await run(migrateFrom(directory));
    expect(
      await run(rowsOf("select email, active, nick, score, lead_id from people order by rowid")),
    ).toEqual([
      ["z", 1, null, 0.5, null],
      ["a", 1, null, 0.5, null],
      ["m", 1, null, 0.5, null],
    ]);
  });

  test("other changes make the table anew: rows, their order and the numbering are kept", async () => {
    class PersonV2 extends Model.Class<PersonV2>("Person")({
      email: Schema.String,
      teamId: Schema.Int,
      active: Schema.Boolean,
      joined: Schema.NullOr(Schema.Date),
    }) {}
    const v2 = dbContext(
      {
        teams: entity(Team, (e) => e.toTable("teams")),
        people: entity(PersonV2, (e) =>
          people(e).hasOne("team", () => Team, { foreignKey: "teamId", onDelete: "cascade" }),
        ),
        badges,
      },
      { dialect: "sqlite", naming: "snake_case" },
    );
    await run(Migrations.add({ context: v1, directory, name: "initial" }));
    await run(migrateFrom(directory));
    await run(seed);
    const second = await run(Migrations.add({ context: v2, directory, name: "anew" }));
    expect(second.statements).toMatchInlineSnapshot(`
      [
        "CREATE TABLE "linq_new_people" (
        "email" TEXT NOT NULL,
        "team_id" INTEGER NOT NULL,
        "active" INTEGER DEFAULT 1 NOT NULL,
        "joined" INTEGER,
        PRIMARY KEY ("email"),
        CONSTRAINT "people_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams" ("id") ON DELETE CASCADE
      )",
        "INSERT INTO "linq_new_people" (rowid, "email", "team_id", "active", "joined") SELECT rowid, "email", "team_id", "active", "joined" FROM "people" ORDER BY rowid",
        "DROP TABLE "people"",
        "ALTER TABLE "linq_new_people" RENAME TO "people"",
        "CREATE INDEX "people_team_id_idx" ON "people" ("team_id")",
      ]
    `);
    expect(second.warnings).toEqual([
      "people.team_id becomes NOT NULL: this fails if it holds nulls",
      "people is made anew: triggers and indexes the model does not know are gone afterwards",
    ]);
    expect(second.foreignKeysOff).toBe(undefined);
    await run(migrateFrom(directory));
    expect(
      await run(rowsOf("select email, team_id, joined, rowid from people order by rowid")),
    ).toEqual([
      ["z", 1, 1, 1],
      ["a", 2, 2, 2],
      ["m", 1, 3, 3],
    ]);
    expect(
      await run(
        rowsOf("select name from sqlite_schema where type = 'index' and name like 'people%'"),
      ),
    ).toHaveLength(1);
  });

  test("a table that others refer to is only made anew without enforced foreign keys", async () => {
    class TeamV2 extends Model.Class<TeamV2>("Team")({
      id: Model.GeneratedByDb(Schema.Int),
      name: Schema.NullOr(Schema.String),
    }) {}
    const v2 = dbContext(
      {
        teams: entity(TeamV2, (e) => e.toTable("teams")),
        people: entity(Person, (e) =>
          people(e).hasOptional("team", () => TeamV2, {
            foreignKey: "teamId",
            onDelete: "cascade",
          }),
        ),
        badges,
      },
      { dialect: "sqlite", naming: "snake_case" },
    );
    await run(Migrations.add({ context: v1, directory, name: "initial" }));
    await run(migrateFrom(directory));
    await run(seed);
    const second = await run(Migrations.add({ context: v2, directory, name: "teams" }));
    expect(second.foreignKeysOff).toBe(true);
    const enforced = await Effect.runPromiseExit(
      Effect.andThen(rowsOf("pragma foreign_keys = on"), migrateFrom(directory)).pipe(
        Effect.provide(live),
      ) as Effect.Effect<unknown, unknown>,
    );
    expect(Exit.isFailure(enforced) && Cause.pretty(enforced.cause)).toContain(
      "foreign_keys = OFF",
    );
    expect(await run(rowsOf("select count(*) from people"))).toEqual([[3]]);

    await run(Effect.andThen(rowsOf("pragma foreign_keys = off"), migrateFrom(directory)));
    expect(await run(rowsOf("select email, team_id from people order by rowid"))).toHaveLength(3);
    expect(await run(rowsOf("pragma foreign_key_check"))).toEqual([]);
    // the number of the deleted row is not given again
    await run(rowsOf("insert into teams (name) values (null)"));
    expect(await run(rowsOf("select id, name from teams order by id"))).toEqual([
      [1, "one"],
      [2, "two"],
      [4, null],
    ]);
  });

  test("dropped tables go in the order of their references", () => {
    const { statements } = Migrations.diff(Migrations.snapshot(v1), {
      version: 1,
      dialect: "sqlite",
      tables: {},
    });
    expect(statements).toEqual([
      'DROP TABLE "people"',
      'DROP TABLE "teams"',
      'DROP TABLE "badges"',
    ]);
  });

  test("what a model of SQLite cannot be", () => {
    const script = (context: { readonly $model: any }) => () => Migrations.createScript(context);
    expect(
      script(dbContext({ teams: entity(Team) }, { dialect: "sqlite", schema: "other" })),
    ).toThrow(/cannot reach an attached database/);
    expect(
      script(dbContext({ teams: entity(Team, (e) => e.withoutRowId()) }, { dialect: "sqlite" })),
    ).toThrow(/a table without rowid needs a primary key that is not generated/);
    expect(() =>
      Migrations.diff(
        { ...Migrations.snapshot(v1), dialect: undefined } as never,
        Migrations.snapshot(v1),
      ),
    ).toThrow(/written for another database/);
  });
});
