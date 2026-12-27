/**
 * The statements that take a SQLite database from one model to another.
 *
 * SQLite's ALTER TABLE adds, drops and renames columns, and no more. Any
 * other change makes the table anew: create it under another name, copy the
 * rows, drop the old one and rename (https://sqlite.org/lang_altertable.html).
 */
import { fail } from "../errors.ts";
import type { ColumnSnapshot, Diff, Snapshot, TableSnapshot } from "../migrations.ts";
import { ident } from "../sql.ts";

type ForeignKey = TableSnapshot["foreignKeys"][number];

/** A default SQLite takes without parentheses. */
const LITERAL =
  /^(?:[+-]?\d+(?:\.\d+)?|'(?:[^']|'')*'|null|true|false|current_(?:time|date|timestamp))$/i;
/** … and of those, what ADD COLUMN takes: nothing that has to be computed for each row. */
const CONSTANT = /^(?:[+-]?\d+(?:\.\d+)?|'(?:[^']|'')*'|null|true|false)$/i;

const defaultSql = (sql: string): string => (LITERAL.test(sql.trim()) ? sql.trim() : `(${sql})`);

const names = (columns: ReadonlyArray<string>): string => columns.map(ident).join(", ");

const references = (fk: ForeignKey): string =>
  `REFERENCES ${ident(fk.references.table)} (${names(fk.references.columns)})` +
  (fk.onDelete === "no action" ? "" : ` ON DELETE ${fk.onDelete.toUpperCase()}`);

const columnSql = (column: ColumnSnapshot): string =>
  `${ident(column.name)} ${column.type}` +
  (column.identity ? " PRIMARY KEY AUTOINCREMENT" : "") +
  (column.default === null ? "" : ` DEFAULT ${defaultSql(column.default)}`) +
  (column.nullable ? "" : " NOT NULL");

const tableSql = (table: TableSnapshot, name: string): string => {
  const numbered = table.columns.some((column) => column.identity);
  if (numbered && table.primaryKey.length !== 1) {
    fail(`"${table.name}": SQLite numbers rows only by a primary key of one INTEGER column`);
  }
  if (table.withoutRowId && (numbered || table.primaryKey.length === 0)) {
    fail(`"${table.name}": a table without rowid needs a primary key that is not generated`);
  }
  const lines = table.columns.map(columnSql);
  if (table.primaryKey.length > 0 && !numbered) {
    lines.push(`PRIMARY KEY (${names(table.primaryKey)})`);
  }
  for (const fk of table.foreignKeys) {
    lines.push(`CONSTRAINT ${ident(fk.name)} FOREIGN KEY (${names(fk.columns)}) ${references(fk)}`);
  }
  return (
    `CREATE TABLE ${ident(name)} (\n  ${lines.join(",\n  ")}\n)` +
    (table.withoutRowId ? " WITHOUT ROWID" : "")
  );
};

const indexSql = (table: TableSnapshot, index: TableSnapshot["indexes"][number]): string =>
  `CREATE ${index.unique ? "UNIQUE " : ""}INDEX ${ident(index.name)} ON ${ident(table.name)} (${names(index.columns)})`;

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Is the key SQLite's rowid itself? */
const keyIsRowId = (table: TableSnapshot): boolean =>
  table.primaryKey.length === 1 &&
  table.columns.some((c) => c.name === table.primaryKey[0] && c.type.toUpperCase() === "INTEGER");

/** Has rows whose rowid, their order of insertion, nothing else keeps. */
const hasHiddenRowId = (table: TableSnapshot): boolean => !table.withoutRowId && !keyIsRowId(table);

/** The statements that change the table by ALTER TABLE, or undefined when that cannot be done. */
const alter = (previous: TableSnapshot, next: TableSnapshot): Array<string> | undefined => {
  if (!same(previous.primaryKey, next.primaryKey)) return undefined;
  if (previous.withoutRowId !== next.withoutRowId) return undefined;
  const before = new Map(previous.columns.map((column) => [column.name, column]));
  const after = new Set(next.columns.map((column) => column.name));
  const keys = new Map(next.foreignKeys.map((fk) => [fk.name, fk]));
  for (const fk of previous.foreignKeys) {
    if (!same(keys.get(fk.name), fk)) return undefined;
    keys.delete(fk.name);
  }
  const out: Array<string> = [];
  for (const column of previous.columns) {
    if (after.has(column.name)) continue;
    if (column.identity || previous.foreignKeys.some((fk) => fk.columns.includes(column.name))) {
      return undefined;
    }
    out.push(`ALTER TABLE ${ident(next.name)} DROP COLUMN ${ident(column.name)}`);
  }
  for (const column of next.columns) {
    const old = before.get(column.name);
    if (old !== undefined) {
      if (!same(old, column)) return undefined;
      continue;
    }
    const constant = column.default !== null && CONSTANT.test(column.default.trim());
    if (column.identity || (column.default === null ? !column.nullable : !constant)) {
      return undefined;
    }
    const fk = [...keys.values()].find((key) => same(key.columns, [column.name]));
    if (fk !== undefined) {
      if (column.default !== null) return undefined;
      keys.delete(fk.name);
    }
    out.push(
      `ALTER TABLE ${ident(next.name)} ADD COLUMN ${columnSql(column)}` +
        (fk === undefined ? "" : ` CONSTRAINT ${ident(fk.name)} ${references(fk)}`),
    );
  }
  return keys.size > 0 ? undefined : out;
};

/** The statements that make the table anew, with its rows. */
const rebuild = (previous: TableSnapshot, next: TableSnapshot): Array<string> => {
  const temporary = `linq_new_${next.name}`;
  const before = new Map(previous.columns.map((column) => [column.name, column]));
  const kept = next.columns.filter((column) => before.has(column.name));
  const into = kept.map((column) => ident(column.name));
  const from = kept.map((column) =>
    // a column that gets a default with its NOT NULL gives it to the rows without a value
    before.get(column.name)!.nullable && !column.nullable && column.default !== null
      ? `COALESCE(${ident(column.name)}, ${defaultSql(column.default)})`
      : ident(column.name),
  );
  if (hasHiddenRowId(previous) && hasHiddenRowId(next)) {
    into.unshift("rowid");
    from.unshift("rowid");
  }
  const out = [tableSql(next, temporary)];
  if (kept.length > 0) {
    out.push(
      `INSERT INTO ${ident(temporary)} (${into.join(", ")}) SELECT ${from.join(", ")} FROM ${ident(previous.name)}` +
        (previous.withoutRowId ? "" : " ORDER BY rowid"),
    );
  }
  const numbered = (table: TableSnapshot) => table.columns.some((column) => column.identity);
  if (numbered(previous) && numbered(next)) {
    // the numbers of deleted rows are not given again
    const [old, fresh] = [previous.name, temporary].map(
      (name) => `'${name.replaceAll("'", "''")}'`,
    );
    out.push(
      `DELETE FROM sqlite_sequence WHERE name = ${fresh}`,
      `INSERT INTO sqlite_sequence (name, seq) SELECT ${fresh}, seq FROM sqlite_sequence WHERE name = ${old}`,
    );
  }
  out.push(
    `DROP TABLE ${ident(previous.name)}`,
    `ALTER TABLE ${ident(temporary)} RENAME TO ${ident(next.name)}`,
  );
  return out;
};

export const diff = (from: Snapshot, to: Snapshot): Diff => {
  const warnings: Array<string> = [];
  const dropIndexes: Array<string> = [];
  const tables: Array<string> = [];
  const changes: Array<string> = [];
  const indexes: Array<string> = [];
  let foreignKeysOff = false;

  const all = [...Object.values(from.tables), ...Object.values(to.tables)];
  const withSchema = all.find((table) => table.schema !== null);
  if (withSchema !== undefined) {
    fail(`"${withSchema.name}": migrations of SQLite cannot reach an attached database (a schema)`);
  }
  const isReferenced = (name: string): boolean =>
    all.some(
      (table) =>
        table.name !== name && table.foreignKeys.some((fk) => fk.references.table === name),
    );

  for (const [key, next] of Object.entries(to.tables)) {
    const previous = from.tables[key];
    if (previous === undefined) {
      tables.push(tableSql(next, next.name));
      for (const index of next.indexes) indexes.push(indexSql(next, index));
      continue;
    }
    const before = new Map(previous.columns.map((column) => [column.name, column]));
    const after = new Set(next.columns.map((column) => column.name));
    for (const column of next.columns) {
      const old = before.get(column.name);
      if (old === undefined) {
        if (!column.nullable && column.default === null) {
          warnings.push(
            `${key}.${column.name} is added NOT NULL without a default: this fails if the table has rows`,
          );
        }
        continue;
      }
      if (old.type !== column.type) {
        warnings.push(`${key}.${column.name} changes type from ${old.type} to ${column.type}`);
      }
      if (old.nullable && !column.nullable && column.default === null) {
        warnings.push(`${key}.${column.name} becomes NOT NULL: this fails if it holds nulls`);
      }
    }
    for (const column of previous.columns) {
      if (!after.has(column.name)) warnings.push(`${key}.${column.name} is dropped, with its data`);
    }

    const altered = alter(previous, next);
    if (altered === undefined) {
      warnings.push(
        `${key} is made anew: triggers and indexes the model does not know are gone afterwards`,
      );
      if (isReferenced(next.name)) foreignKeysOff = true;
      changes.push(...rebuild(previous, next));
      // the old indexes went with the old table
      for (const index of next.indexes) indexes.push(indexSql(next, index));
      continue;
    }
    changes.push(...altered);
    const oldIndexes = new Map(previous.indexes.map((index) => [index.name, index]));
    for (const index of next.indexes) {
      const old = oldIndexes.get(index.name);
      oldIndexes.delete(index.name);
      if (old !== undefined && same(old, index)) continue;
      if (old !== undefined) dropIndexes.push(`DROP INDEX ${ident(index.name)}`);
      indexes.push(indexSql(next, index));
    }
    for (const index of oldIndexes.values()) dropIndexes.push(`DROP INDEX ${ident(index.name)}`);
  }

  // a table goes before those it refers to
  const dropped = Object.values(from.tables).filter((table) => to.tables[table.name] === undefined);
  const dropTables: Array<string> = [];
  while (dropped.length > 0) {
    const free = dropped.findIndex((table) =>
      dropped.every(
        (other) =>
          other === table || !other.foreignKeys.some((fk) => fk.references.table === table.name),
      ),
    );
    const [table] = dropped.splice(Math.max(free, 0), 1);
    dropTables.push(`DROP TABLE ${ident(table!.name)}`);
    warnings.push(`${table!.name} is dropped, with its data`);
  }

  return {
    statements: [...dropIndexes, ...tables, ...changes, ...dropTables, ...indexes],
    warnings,
    ...(foreignKeysOff ? { foreignKeysOff } : {}),
  };
};
