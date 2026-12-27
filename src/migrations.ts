/**
 * Migrations generated from the model, for Effect's `Migrator`.
 *
 * The model is compared with a snapshot of itself from the last time a
 * migration was added; the differences become SQL in a new migration file,
 * and the snapshot is updated. The files are what `PgMigrator.layer` with
 * `fromFileSystem`, `fromGlob` or `fromRecord` runs: this module only writes
 * them, it never runs anything against a database.
 *
 * ```ts
 * // scripts/add-migration.ts, run as:
 * //   node --import @blitz/effect-linq/register scripts/add-migration.ts add_posts
 * await Effect.runPromise(
 *   Migrations.add({ context: db, directory: "migrations", name: process.argv[2]! }).pipe(
 *     Effect.provide(NodeServices.layer),
 *   ),
 * );
 * ```
 */
import { Effect, FileSystem, Path } from "effect";
import { type DialectName, dialectNamed } from "./dialect.ts";
import { fail } from "./errors.ts";
import type { ContextModel } from "./model.ts";
import type { AnyTable } from "./table.ts";

export interface ColumnSnapshot {
  readonly name: string;
  readonly type: string;
  readonly nullable: boolean;
  readonly default: string | null;
  readonly identity: boolean;
}

export interface TableSnapshot {
  readonly withoutRowId?: true;
  readonly schema: string | null;
  readonly name: string;
  readonly columns: ReadonlyArray<ColumnSnapshot>;
  readonly primaryKey: ReadonlyArray<string>;
  readonly indexes: ReadonlyArray<{
    readonly name: string;
    readonly columns: ReadonlyArray<string>;
    readonly unique: boolean;
  }>;
  readonly foreignKeys: ReadonlyArray<{
    readonly name: string;
    readonly columns: ReadonlyArray<string>;
    readonly references: {
      readonly schema: string | null;
      readonly table: string;
      readonly columns: ReadonlyArray<string>;
    };
    readonly onDelete: string;
  }>;
}

/** The model as migrations see it: plain JSON, kept next to the migration files. */
export interface Snapshot {
  readonly version: 1;
  /** left out for Postgres */
  readonly dialect?: Exclude<DialectName, "postgres">;
  readonly tables: { readonly [qualifiedName: string]: TableSnapshot };
}

export const empty: Snapshot = { version: 1, tables: {} };

type Context = { readonly $model: ContextModel };

/** The name of a table in a snapshot. */
export const keyOf = (table: {
  readonly schema: string | null | undefined;
  readonly name: string;
}) => (table.schema == null ? table.name : `${table.schema}.${table.name}`);

const tableSnapshot = (table: AnyTable): TableSnapshot => {
  const ddl = table.ddl ?? fail(`"${table.name}" was not declared in a dbContext`);
  return {
    schema: table.schema ?? null,
    name: table.name,
    columns: table.columnList
      // SQLite's rowid is there by itself
      .filter((col) => !col.declared?.rowId)
      .map((col) => {
        const column = ddl.columns[col.key]!;
        return {
          name: col.name,
          type: column.type,
          nullable: col.nullable,
          default: column.defaultSql ?? null,
          identity: column.identity,
        };
      }),
    primaryKey: table.primaryKey.map((col) => col.name),
    indexes: ddl.indexes.map((index) => ({ ...index })),
    foreignKeys: ddl.foreignKeys.map((fk) => {
      const target = fk.references();
      return {
        name: fk.name,
        columns: fk.columns,
        references: {
          schema: target.table.schema ?? null,
          table: target.table.name,
          columns: target.columns,
        },
        onDelete: fk.onDelete,
      };
    }),
    ...(ddl.withoutRowId ? { withoutRowId: true } : {}),
  };
};

/** The model of a context, as a snapshot. */
export const snapshot = (context: Context): Snapshot => {
  const tables: Record<string, TableSnapshot> = {};
  for (const table of context.$model.tables) tables[keyOf(table)] = tableSnapshot(table);
  const { dialect } = context.$model;
  return dialect === undefined || dialect === "postgres"
    ? { version: 1, tables }
    : { version: 1, dialect, tables };
};

export interface Diff {
  /** SQL statements, in an order that can be run as they are. */
  readonly statements: ReadonlyArray<string>;
  /** Changes that lose data or may fail on existing rows; review them. */
  readonly warnings: ReadonlyArray<string>;
  /**
   * SQLite: tables that others refer to are made anew. With foreign keys
   * enforced, dropping the old table would delete the rows that refer to it,
   * so the generated file refuses to run then.
   */
  readonly foreignKeysOff?: boolean;
}

/**
 * The statements that take a database from one model to another.
 *
 * A renamed table or column is seen as one dropped and one added: edit the
 * generated migration to `RENAME` instead when the data must be kept.
 */
export const diff = (from: Snapshot, to: Snapshot): Diff => {
  if (Object.keys(from.tables).length > 0 && from.dialect !== to.dialect) {
    fail("the snapshot was written for another database than the context is for");
  }
  return dialectNamed(to.dialect).diff(from, to);
};

/** The statements that create everything in the model, for a new database or a test. */
export const createScript = (context: Context): ReadonlyArray<string> =>
  diff(empty, snapshot(context)).statements;

/** The source of a migration file that runs the statements. */
export const render = (
  statements: ReadonlyArray<string>,
  warnings: ReadonlyArray<string> = [],
  options?: { readonly foreignKeysOff?: boolean | undefined },
): string => {
  const literal = (sql: string): string =>
    "`" + sql.replaceAll("\\", "\\\\").replaceAll("`", "\\`").replaceAll("${", "\\${") + "`";
  return [
    `// Generated by effect-linq from the model. Review it, and edit it if a change`,
    `// should keep data (a rename is generated as a drop and an add).`,
    ...warnings.map((warning) => `// WARNING: ${warning}`),
    `import { Effect } from "effect";`,
    `import { SqlClient } from "effect/sql/SqlClient";`,
    ``,
    `export default Effect.gen(function* () {`,
    `  const sql = yield* SqlClient;`,
    ...(options?.foreignKeysOff
      ? [
          `  // a table that others refer to is made anew: dropping the old one would delete their rows`,
          `  const [enforced] = yield* sql.unsafe("PRAGMA foreign_keys").values;`,
          `  if (Number(enforced?.[0]) === 1) {`,
          `    return yield* Effect.die(`,
          `      new Error("run this migration with PRAGMA foreign_keys = OFF, set before the migrator starts"),`,
          `    );`,
          `  }`,
        ]
      : []),
    ...statements.map(
      (statement) => `  yield* sql.unsafe(${literal(statement).replaceAll("\n", "\n  ")});`,
    ),
    `});`,
    ``,
  ].join("\n");
};

export interface AddOptions {
  readonly context: Context;
  /** Where the migration files and `snapshot.json` are kept. */
  readonly directory: string;
  /** A short name, such as `add_posts`. */
  readonly name: string;
}

export interface Added extends Diff {
  /** The file that was written, or undefined when the model has not changed. */
  readonly file: string | undefined;
}

/**
 * Writes the next migration: the difference between the model and the
 * snapshot in `directory`, as `<id>_<name>.ts`, and the new snapshot.
 * Nothing is written when there is no difference.
 */
export const add = (
  options: AddOptions,
): Effect.Effect<Added, unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!/^[A-Za-z0-9_-]+$/.test(options.name)) {
      return yield* Effect.die(
        new Error(`migration name "${options.name}" must be letters, digits, _ or -`),
      );
    }
    yield* fs.makeDirectory(options.directory, { recursive: true });
    const snapshotFile = path.join(options.directory, "snapshot.json");
    const previous: Snapshot = (yield* fs.exists(snapshotFile))
      ? JSON.parse(yield* fs.readFileString(snapshotFile))
      : empty;
    const next = snapshot(options.context);
    const changes = diff(previous, next);
    if (changes.statements.length === 0) return { ...changes, file: undefined };
    let last = 0;
    for (const file of yield* fs.readDirectory(options.directory)) {
      const match = /^(\d+)_[^.]+\.(js|ts|mjs|mts)$/.exec(file);
      if (match !== null) last = Math.max(last, Number(match[1]));
    }
    const file = path.join(
      options.directory,
      `${String(last + 1).padStart(4, "0")}_${options.name}.ts`,
    );
    yield* fs.writeFileString(file, render(changes.statements, changes.warnings, changes));
    yield* fs.writeFileString(snapshotFile, `${JSON.stringify(next, null, 2)}\n`);
    return { ...changes, file };
  });
