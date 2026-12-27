/** How values are stored in SQLite, and that they come back as they went in. */
import { DateTime, Effect, Schema } from "effect";
import { Model } from "effect/schema";
import { SqlClient } from "effect/sql/SqlClient";
import { beforeAll, describe, expect, test } from "vite-plus/test";
import { entity, Migrations, quote, Sql } from "../../src/index.ts";
import { dbContext } from "../../src/model.ts";
import { Client } from "../schema.ts";

class Owner extends Model.Class<Owner>("Owner")({
  id: Schema.Int,
  name: Schema.String,
}) {}

class Item extends Model.Class<Item>("Item")({
  id: Schema.Int,
  ownerId: Schema.Int,
  text: Schema.String,
  real: Schema.NullOr(Schema.Number),
  big: Schema.NullOr(Schema.BigInt),
  flag: Schema.NullOr(Schema.Boolean),
  millis: Schema.NullOr(Schema.Date),
  iso: Schema.NullOr(Schema.Date),
  utc: Schema.DateTimeUtcFromDate,
  bytes: Schema.NullOr(Schema.Uint8Array),
  json: Schema.NullOr(
    Schema.Struct({ on: Schema.Boolean, n: Schema.NullOr(Schema.Number), s: Schema.String }),
  ),
  tags: Schema.Array(Schema.String),
  dates: Schema.Array(Schema.Date),
  bigs: Schema.Array(Schema.BigInt),
  price: Schema.NumberFromString,
  bit: Schema.BooleanFromBit,
}) {}

const db = dbContext(
  {
    owners: entity(Owner, (e) => e.hasMany("items", () => Item, { foreignKey: "ownerId" })),
    items: entity(Item, (e) => e.property("iso", (p) => p.hasColumnType("TEXT"))),
  },
  { dialect: "sqlite", naming: "snake_case" },
);

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(Client)) as Effect.Effect<A, E>);

const at = new Date("2024-02-29T23:59:59.123Z");
const item = {
  id: 1,
  ownerId: 1,
  text: `it's "quoted" \u{1f600}\n`,
  real: 0.1 + 0.2,
  big: 9_007_199_254_740_993n,
  flag: true,
  millis: at,
  iso: at,
  utc: DateTime.makeUnsafe(at),
  bytes: new Uint8Array([0, 1, 254, 255]),
  json: { on: false, n: 1.5, s: "x" },
  tags: ["a", 'b"c'],
  dates: [at, new Date(0)],
  bigs: [1n, -9_223_372_036_854_775_808n],
  price: 12.25,
  bit: true,
};
const empty = {
  ...item,
  id: 2,
  text: "",
  real: null,
  big: null,
  flag: null,
  millis: null,
  iso: null,
  bytes: null,
  json: null,
  tags: [],
  dates: [],
  bigs: [],
  price: 0,
  bit: false,
};
const extreme = { ...item, id: 3, flag: false, real: Number.NEGATIVE_INFINITY, price: 1e21 };
const all = [
  item,
  empty,
  extreme,
  { ...item, id: 4, real: 1.7976931348623157e308 },
  { ...item, id: 5, real: -5e-324 },
];

beforeAll(() =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      for (const statement of Migrations.createScript(db)) yield* sql.unsafe(statement);
      yield* db.owners.insert({ id: 1, name: "Ada" });
      yield* db.items.insert(all.map((row) => Item.make(row)));
    }),
  ),
);

const items = db.items.orderBy((i) => i.id);

describe("values", () => {
  test("the storage: integers, text and blobs", async () => {
    const [row] = await run(
      SqlClient.use(
        (sql) =>
          sql.unsafe(`select flag, millis, iso, utc, json, tags, dates, bigs, price, bit,
            typeof(big), typeof(bytes), typeof(price), typeof(real) from items where id = 1`)
            .values,
      ),
    );
    expect(row).toEqual([
      1,
      at.getTime(),
      at.toISOString(),
      at.getTime(),
      '{"on":false,"n":1.5,"s":"x"}',
      '["a","b\\"c"]',
      `[${at.getTime()},0]`,
      "[1,-9223372036854775808]",
      12.25,
      1,
      "integer",
      "blob",
      "real",
      "real",
    ]);
  });

  test("they come back the same: as rows, in projections, and nested", async () => {
    const plain = all.map((row) => ({ ...row }));
    const spread = <A extends object>(rows: ReadonlyArray<A>) => rows.map((row) => ({ ...row }));
    expect(spread(await run(items.toArray()))).toEqual(plain);
    expect(
      await run(items.select((i) => ({ real: i.real, big: i.big, iso: i.iso })).toArray()),
    ).toEqual(all.map(({ real, big, iso }) => ({ real, big, iso })));
    const [owner] = await run(
      db.owners.select((o) => ({ name: o.name, items: o.items.orderBy((i) => i.id) })).toArray(),
    );
    expect(spread(owner!.items)).toEqual(plain);
    // and where a collection is joined after paging it
    const joined = await run(
      db.owners
        .selectMany(
          (o) => o.items.orderBy((i) => i.id).take(10),
          (o, i) => ({ owner: o.name, item: i }),
        )
        .toArray(),
    );
    expect(spread(joined.map((row) => row.item))).toEqual(plain);
  });

  test("each is found by its value", async () => {
    const ids = (query: { toArray(): Effect.Effect<Array<number>, unknown, SqlClient> }) =>
      run(query.toArray());
    const { real, big, bytes, text } = item;
    expect(await ids(items.where((i) => i.real === real).select((i) => i.id))).toEqual([1]);
    expect(
      await ids(
        items
          .where((i) => i.big === big)
          .take(1)
          .select((i) => i.id),
      ),
    ).toEqual([1]);
    expect(
      await ids(
        items
          .where((i) => i.bytes === bytes)
          .take(1)
          .select((i) => i.id),
      ),
    ).toEqual([1]);
    expect(
      await ids(
        items
          .where((i) => i.text === text)
          .take(1)
          .select((i) => i.id),
      ),
    ).toEqual([1]);
    expect(
      await ids(
        items
          .where((i) => i.price > 9 && i.price < 100)
          .take(1)
          .select((i) => i.id),
      ),
    ).toEqual([1]);
    expect(
      await ids(
        items
          .where((i) => i.bit)
          .take(1)
          .select((i) => i.id),
      ),
    ).toEqual([1]);
    expect(await ids(items.where((i) => !i.bit).select((i) => i.id))).toEqual([2]);
    const bigs = [big, 5n];
    expect(
      await ids(
        items
          .where((i) => bigs.includes(i.big!))
          .take(1)
          .select((i) => i.id),
      ),
    ).toEqual([1]);
    const infinite = [Number.NEGATIVE_INFINITY, Number.NaN];
    expect(await ids(items.where((i) => infinite.includes(i.real!)).select((i) => i.id))).toEqual([
      3,
    ]);
    const first = 1n;
    expect(
      await ids(
        items
          .where((i) => i.bigs.includes(first))
          .take(1)
          .select((i) => i.id),
      ),
    ).toEqual([1]);
    expect(
      await ids(
        items
          .where((i) => i.dates.includes(at))
          .take(1)
          .select((i) => i.id),
      ),
    ).toEqual([1]);
  });

  test("dates as milliseconds and as text are compared with each other", async () => {
    const later = new Date(at.getTime() + 1);
    const only = (predicate: (i: any) => boolean) =>
      run(
        items
          .where(predicate)
          .select((i) => i.id)
          .toArray(),
      );
    const withDates = [1, 3, 4, 5];
    expect(await only(quote((i: any) => i.iso === at))).toEqual(withDates);
    expect(await only(quote((i: any) => i.iso < later && i.millis < later))).toEqual(withDates);
    expect(await only(quote((i: any) => i.iso === i.millis))).toEqual([1, 2, 3, 4, 5]);
    expect(await only(quote((i: any) => i.iso !== i.millis))).toEqual([]);
    const both = [at, later];
    expect(await only(quote((i: any) => both.includes(i.iso) && both.includes(i.millis)))).toEqual(
      withDates,
    );
    expect(
      await run(
        items
          .select((i) => ({
            either: i.iso ?? i.utc,
            time: i.iso!.getTime(),
            text: i.iso!.toISOString(),
            year: i.iso!.getUTCFullYear(),
            local: i.millis!.getHours(),
            difference: i.millis!.getTime() - i.iso!.getTime(),
          }))
          .first(),
      ),
    ).toEqual({
      either: at,
      time: at.getTime(),
      text: at.toISOString(),
      year: 2024,
      local: at.getHours(),
      difference: 0,
    });
    expect(await run(items.max((i) => i.iso))).toEqual(at);
    await run(
      items.where((i) => i.id === 2).executeUpdate((i) => ({ iso: i.utc, millis: i.utc }) as never),
    );
    expect(
      await run(
        items
          .where((i) => i.id === 2)
          .select((i) => [i.iso, i.millis])
          .first(),
      ),
    ).toEqual([at, at]);
    await run(items.where((i) => i.id === 2).executeUpdate({ iso: Sql.now(), millis: null }));
    const [now] = await run(
      items
        .where((i) => i.id === 2)
        .select((i) => i.iso)
        .toArray(),
    );
    expect(Math.abs(now!.getTime() - Date.now())).toBeLessThan(60_000);
    await run(items.where((i) => i.id === 2).executeUpdate({ iso: null }));
  });

  test("what cannot be stored or read is an error, not another value", async () => {
    const fails = (effect: Effect.Effect<unknown, unknown, SqlClient>) =>
      expect(run(effect)).rejects;
    // SQLite goes on with a floating-point number, which has lost digits
    await fails(items.select((i) => i.big! * 1_000_000_000n).toArray()).toThrow(/BigInt/);
    await fails(items.where((i) => i.id === 1).executeUpdate({ real: Number.NaN })).toThrow(
      "SQLite cannot hold NaN",
    );
    await run(
      SqlClient.use((sql) =>
        sql.unsafe("update items set iso = '2024-01-01', flag = 2 where id = 5"),
      ),
    );
    await fails(
      items
        .where((i) => i.id === 5)
        .select((i) => i.iso)
        .toArray(),
    ).toThrow(/"iso" is "2024-01-01", not a date as Date.toISOString\(\) writes it/);
    await fails(
      items
        .where((i) => i.id === 5)
        .select((i) => i.flag)
        .toArray(),
    ).toThrow(/"flag" is 2, which is no boolean/);
    await run(items.where((i) => i.id === 5).executeUpdate({ iso: at, flag: true }));
    await fails(items.where((i) => i.json === i.json).toArray()).toThrow(
      "SQLite cannot compare JSON columns",
    );
  });
});

describe("strings that mean something to GLOB and LIKE", () => {
  const texts = [
    "a*b",
    "a?b",
    "a[b]",
    "axb",
    "a%b",
    "a_b",
    "a\\b",
    "AXB",
    "",
    "\u00a0x\t",
    "10",
    " 7 ",
    "1e3",
    "x1",
  ];
  beforeAll(() =>
    run(
      Effect.gen(function* () {
        yield* db.owners.insert(texts.map((name, i) => ({ id: 100 + i, name })));
      }),
    ),
  );
  const parts = ["a*", "a?", "a[", "a%", "a_", "a\\", "]", "*b", "", "b"];
  const checks: ReadonlyArray<(name: string, part: string) => boolean> = [
    quote((name: string, part: string) => name.startsWith(part)),
    quote((name: string, part: string) => name.endsWith(part)),
    quote((name: string, part: string) => name.includes(part)),
  ];
  test.each(parts)("%s", async (part) => {
    for (const check of checks) {
      const found = await run(
        db.owners
          .where((o) => o.id >= 100 && check(o.name, part))
          .orderBy((o) => o.id)
          .select((o) => o.name)
          .toArray(),
      );
      expect(found).toEqual(texts.filter((name) => check(name, part)));
    }
  });

  test("Sql.like tells case apart, Sql.ilike does not", async () => {
    const names = (query: { toArray(): Effect.Effect<Array<string>, unknown, SqlClient> }) =>
      run(query.toArray());
    const rows = db.owners.where((o) => o.id >= 100).orderBy((o) => o.id);
    expect(await names(rows.where((o) => Sql.like(o.name, "a_b")).select((o) => o.name))).toEqual(
      texts.filter((t) => /^a.b$/.test(t)),
    );
    expect(await names(rows.where((o) => Sql.like(o.name, "a\\%b")).select((o) => o.name))).toEqual(
      ["a%b"],
    );
    expect(await names(rows.where((o) => Sql.ilike(o.name, "a_b")).select((o) => o.name))).toEqual(
      texts.filter((t) => /^a.b$/i.test(t)),
    );
    await expect(
      names(rows.where((o) => Sql.like(o.name, o.name)).select((o) => o.name)),
    ).rejects.toThrow(/only a pattern that does not depend on the row/);
  });

  test("trim, Number and slices", async () => {
    const rows = await run(
      db.owners
        .where((o) => o.id >= 100)
        .orderBy((o) => o.id)
        .select((o) => ({
          name: o.name,
          trimmed: o.name.trim(),
          number: Number(o.name),
          slice: o.name.slice(1, 2),
          end: o.name.substring(o.name.length - 1),
        }))
        .toArray(),
    );
    for (const row of rows) {
      const { name } = row;
      const number = Number(name);
      expect(row).toEqual({
        name,
        trimmed: name.trim(),
        // SQLite has no NaN: null
        number: Number.isNaN(number) ? null : number,
        slice: name.slice(1, 2),
        end: name.substring(name.length - 1),
      });
    }
  });
});
