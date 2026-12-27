/**
 * The tables and rows of `global-setup.ts` in SQLite, and a client for them:
 * Bun's under Bun, node:sqlite's under Node. Each test file has a database of
 * its own, attached under the name Postgres' schema has, so that the same
 * table declarations serve both.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { afterAll } from "vite-plus/test";

const at = (iso: string): number => Date.parse(iso);

const writeTables = (prefix: string): string => `
create table linq_test.${prefix}_authors (
  id integer primary key autoincrement,
  name text not null,
  email text not null unique,
  age int,
  balance numeric not null default 0,
  active int not null default 1,
  manager_id int references ${prefix}_authors(id),
  created_at int not null default (cast(unixepoch('subsec') * 1000 as integer))
);
create table linq_test.${prefix}_books (
  id integer primary key autoincrement,
  author_id int not null references ${prefix}_authors(id) on delete cascade,
  title text not null,
  tags text not null default '[]',
  meta text,
  raw text,
  cover blob,
  views int not null default 0,
  published_at int
);
create table linq_test.${prefix}_stock (
  warehouse text not null, sku text not null, qty int not null, primary key (warehouse, sku)
) without rowid;
create table linq_test.${prefix}_log (message text not null);
create table linq_test.${prefix}_accounts (
  id integer primary key autoincrement,
  owner text not null,
  balance numeric not null default 0,
  version int not null default 1
);`;

const ddl = `
create table linq_test.users (
  id int primary key, name text not null, email text not null unique, age int,
  is_admin int not null default 0, balance numeric not null default 0, manager_id int, created_at int not null
);
create table linq_test.profiles (user_id int primary key, bio text, avatar blob);
create table linq_test.posts (
  id int primary key, author_id int not null, title text not null, body text not null,
  views int not null default 0, published int not null default 0, tags text not null default '[]',
  meta text, created_at int not null
);
create table linq_test.comments (
  id int primary key, post_id int not null, author_id int not null, body text not null,
  score int not null default 0, created_at int not null
);
${writeTables("w")}${writeTables("s")}${writeTables("r")}
create table linq_test.r_things (id int primary key, owner int not null, big text not null, dates text, items text not null);
create index linq_test.posts_author on posts (author_id);
create index linq_test.comments_post on comments (post_id);
insert into linq_test.users values
  (1, 'Ada', 'ada@example.com', 36, 1, 1000.50, null, ${at("2024-01-01T00:00:00Z")}),
  (2, 'Grace', 'grace@example.com', 45, 0, 250.00, 1, ${at("2024-02-01T00:00:00Z")}),
  (3, 'Linus', 'linus@example.com', null, 0, 0, 1, ${at("2024-03-01T00:00:00Z")}),
  (4, 'Margaret', 'margaret@example.com', 29, 0, 75.25, 2, ${at("2024-04-01T00:00:00Z")}),
  (5, 'O''Brien', 'obrien@example.com', 17, 0, 0, 2, ${at("2024-05-01T00:00:00Z")});
insert into linq_test.profiles values (1, 'First programmer', x'0102ff'), (2, null, null);
insert into linq_test.posts values
  (1, 1, 'Notes on the Engine', 'body one', 9007199254740993, 1, '["math","engine"]', '{"featured": true, "rank": 1}', ${at("2024-06-01T10:00:00Z")}),
  (2, 1, 'Bernoulli numbers', 'body two', 120, 1, '["math"]', null, ${at("2024-06-02T10:00:00Z")}),
  (3, 2, 'COBOL tips', 'body three', 40, 1, '["cobol"]', '{"featured": false}', ${at("2024-06-03T10:00:00Z")}),
  (4, 2, 'Draft: bugs', 'body four', 0, 0, '[]', null, ${at("2024-06-04T10:00:00Z")}),
  (5, 3, '100% kernel_stuff', 'body five', 5000, 1, '["linux","c"]', null, ${at("2024-06-05T10:00:00Z")});
insert into linq_test.comments values
  (1, 1, 2, 'Brilliant', 5, ${at("2024-07-01T00:00:00Z")}),
  (2, 1, 3, 'Needs a kernel', -1, ${at("2024-07-02T00:00:00Z")}),
  (3, 2, 2, 'Checked the math', 3, ${at("2024-07-03T00:00:00Z")}),
  (4, 3, 1, 'Nice', 2, ${at("2024-07-04T00:00:00Z")}),
  (5, 5, 1, 'Fast', 7, ${at("2024-07-05T00:00:00Z")}),
  (6, 5, 4, 'Agreed', 1, ${at("2024-07-06T00:00:00Z")});
`;

const isBun = "Bun" in globalThis;

/** The client of the runtime the tests run in. */
export const clientOf = (filename: string): Layer.Layer<SqlClient, SqlError> =>
  Layer.unwrap(
    Effect.promise(async (): Promise<Layer.Layer<SqlClient, SqlError>> =>
      isBun
        ? (await import("@effect/sql-sqlite-bun")).SqliteClient.layer({ filename })
        : (await import("@effect/sql-sqlite-node")).SqliteClient.layer({ filename }),
    ),
  );

const folder = mkdtempSync(join(tmpdir(), "linq-sqlite-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

/** A new, empty database file. */
let files = 0;
export const newFile = (): string => join(folder, `${files++}.db`);

const attached = (file: string) =>
  Layer.effectDiscard(
    SqlClient.use((sql) =>
      Effect.gen(function* () {
        yield* sql.unsafe("pragma foreign_keys = on");
        yield* sql.unsafe("attach database ?1 as linq_test", [file]);
      }),
    ),
  ).pipe(Layer.provideMerge(clientOf(":memory:")));

const file = newFile();
await Effect.runPromise(
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    for (const statement of ddl.split(/;\n/)) {
      if (statement.trim() !== "") yield* sql.unsafe(statement);
    }
  }).pipe(Effect.provide(attached(file))),
);

export const SqliteLive = attached(file);
