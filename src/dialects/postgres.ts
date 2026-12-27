/** Postgres. */
import type { DatePart, Dialect, JsonStep, Selected } from "../dialect.ts";
import { type Frag, ident, join, Param } from "../sql.ts";
import type { AnyTable, Column, JsType } from "../table.ts";
import type { Lock, ScalarSym } from "../translate.ts";
import { diff } from "./postgres-schema.ts";

const LOCK_STRENGTH: Record<Lock["strength"], string> = {
  update: "UPDATE",
  noKeyUpdate: "NO KEY UPDATE",
  share: "SHARE",
  keyShare: "KEY SHARE",
};

const literal = (value: string): string => `'${value.replace(/'/g, "''")}'`;

const escapeLike = (value: string): string => value.replace(/[\\%_]/g, (char) => `\\${char}`);

const isText = (other: Frag | { readonly text: string }): other is { readonly text: string } =>
  typeof other === "object" && "text" in other;

const fromBase64 = (value: string): Uint8Array =>
  Uint8Array.from(atob(value), (char) => char.charCodeAt(0));

/** Converts what the driver returns for a computed expression. */
const fromDriver = (type: JsType): Selected["pre"] => {
  switch (type) {
    case "number":
      return (value) => (typeof value === "number" ? value : Number(value));
    case "bigint":
      return (value) => (typeof value === "bigint" ? value : BigInt(value));
    default:
      return undefined;
  }
};

/** Values inside JSON lose their type; these restore what the driver would return. */
const toJson = (s: ScalarSym): Frag => {
  if (s.decode !== undefined) return s.sql;
  if (s.col?.wire === "array") {
    // JSON numbers cannot hold an int8, and JSON has no dates
    if (s.col.element === "bigint") return ["(", s.sql, ")::text[]"];
    if (s.col.element === "date") {
      return [
        "(SELECT COALESCE(array_agg(extract(epoch from x) * 1000 ORDER BY o), '{}') FROM unnest(",
        s.sql,
        ") WITH ORDINALITY AS e(x, o) WHERE ",
        s.sql,
        " IS NOT NULL HAVING ",
        s.sql,
        " IS NOT NULL)",
      ];
    }
    return s.sql;
  }
  switch (s.col?.wire ?? s.type) {
    case "bigint":
      return ["(", s.sql, ")::text"];
    case "string":
      return s.col === undefined ? s.sql : ["(", s.sql, ")::text"];
    case "date":
      return ["(extract(epoch from ", s.sql, ") * 1000)"];
    case "bytes":
      return ["encode(", s.sql, ", 'base64')"];
    default:
      return s.sql;
  }
};

const fromJson = (s: ScalarSym): Selected["pre"] => {
  if (s.decode !== undefined) return undefined;
  if (s.col?.wire === "array") {
    if (s.col.element === "bigint") return (value: Array<string>) => value.map((x) => BigInt(x));
    if (s.col.element === "date") return (value: Array<number>) => value.map((x) => new Date(x));
    return undefined;
  }
  switch (s.col?.wire ?? s.type) {
    case "bigint":
      return (value) => BigInt(value);
    case "date":
      return (value) => new Date(value);
    case "bytes":
      return fromBase64;
    default:
      return undefined;
  }
};

const store = (col: Column, encoded: unknown, typed: boolean): Frag =>
  // `typed: false` where the context gives the parameter the column's own type
  col.wire === "json"
    ? new Param(JSON.stringify(encoded), typed ? "jsonb" : undefined)
    : new Param(encoded);

const tableName = (table: AnyTable): string =>
  table.schema === undefined ? ident(table.name) : `${ident(table.schema)}.${ident(table.name)}`;

/**
 * A VALUES list whose first row is typed NULLs taken from the table's row
 * type, which gives every parameter its column's type without naming it.
 */
const valuesList = (
  table: AnyTable,
  columns: ReadonlyArray<Column>,
  rows: ReadonlyArray<Frag>,
): Frag => {
  const name = tableName(table);
  return [
    "(VALUES (",
    columns.map((col) => `(NULL::${name}).${ident(col.name)}`).join(", "),
    "), ",
    join(rows, ", "),
    ")",
  ];
};

const jsonKey = (key: string | number): string =>
  typeof key === "number" ? String(key) : literal(key);

const jsonText = ({ base, key }: JsonStep): Frag => ["(", base, " ->> ", jsonKey(key), ")"];

const jsonScalar: Dialect["jsonScalar"] = (step, type) =>
  type === "string"
    ? jsonText(step)
    : [jsonText(step), type === "number" ? "::float8" : "::boolean"];

const TRIM = { both: "btrim(", start: "ltrim(", end: "rtrim(" };

const PART_OFFSET: Partial<Record<DatePart, string>> = { month: " - 1" };

export const postgres: Dialect = {
  name: "postgres",
  title: "Postgres",
  maxParams: 65535,

  placeholder: (index, cast) => (cast === undefined ? `$${index}` : `$${index}::${cast}`),
  bind: (value) => value,
  stored: (_, encoded) => encoded,
  store,
  assigned: (value) => value.sql,
  sameForm: () => true,
  plain: (value) => value,

  read: (value) => ({
    sql: value.sql,
    pre: value.col === undefined ? fromDriver(value.type) : undefined,
  }),
  readNested: (value) => ({ sql: toJson(value), pre: fromJson(value) }),
  rowKey: (index) => `c${index}`,
  jsonRows: (inner, alias) => [
    "COALESCE((SELECT json_agg(",
    ident(alias),
    ") FROM (",
    inner,
    ") AS ",
    ident(alias),
    "), '[]'::json)",
  ],
  jsonRow: (inner, alias) => [
    "(SELECT row_to_json(",
    ident(alias),
    ") FROM (",
    inner,
    ") AS ",
    ident(alias),
    ")",
  ],

  page: (limit, offset) =>
    (limit === null ? "" : ` LIMIT ${limit}`) + (offset === null ? "" : ` OFFSET ${offset}`),
  lock: (lock, of) => [
    " FOR ",
    LOCK_STRENGTH[lock.strength],
    // the joined rows of relations are not locked (nor can the nullable side of a LEFT JOIN be)
    of === undefined ? "" : [" OF ", ident(of)],
    lock.wait === "skipLocked" ? " SKIP LOCKED" : lock.wait === "noWait" ? " NOWAIT" : "",
  ],
  checkLock: () => {},
  distinctOn: true,
  union: (left, right, all) => ["(", left.sql, all ? ") UNION ALL (" : ") UNION (", right.sql, ")"],
  lateral: undefined,

  defaultValue: () => "DEFAULT",
  conflictNeedsWhere: false,
  returned: undefined,
  counting: undefined,
  // the new values are joined on the primary key
  updateRows: ({ table, keys, changed, rows, increment, filters }) => {
    const sets = changed.map((col, i) => `${ident(col.name)} = v.${ident(`n${i}`)}`);
    if (increment !== undefined) {
      sets.push(`${ident(increment.name)} = t.${ident(increment.name)} + 1`);
    }
    return [
      "UPDATE ",
      tableName(table),
      " AS t SET ",
      sets.join(", "),
      " FROM ",
      valuesList(table, [...keys, ...changed], rows),
      " AS v (",
      [...keys.map((_, i) => ident(`k${i}`)), ...changed.map((_, i) => ident(`n${i}`))].join(", "),
      ") WHERE ",
      keys.map((col, i) => `t.${ident(col.name)} = v.${ident(`k${i}`)}`).join(" AND "),
      ...filters,
    ];
  },
  deleteRows: ({ table, keys, rows, filters }) => [
    "DELETE FROM ",
    tableName(table),
    " AS t USING ",
    valuesList(table, keys, rows),
    " AS v (",
    keys.map((_, i) => ident(`k${i}`)).join(", "),
    ") WHERE ",
    keys.map((col, i) => `t.${ident(col.name)} = v.${ident(`k${i}`)}`).join(" AND "),
    ...filters,
  ],

  same: (l, r, negate) => [l, negate ? " IS DISTINCT FROM " : " IS NOT DISTINCT FROM ", r],
  equal: (l, r) => [l.sql, r.sql],
  inList: (t, value, list) => [
    value.sql,
    " = ANY(",
    t.scalar({ k: "const", value: list }, value).sql,
    ")",
  ],
  arrayHas: (array, element) => ["(", element.sql, " = ANY(", array.sql, "))"],
  length: (value) => [value.type === "array" ? "cardinality(" : "char_length(", value.sql, ")"],
  // JS division is floating point; Postgres would truncate integers.
  divide: (l, r) => ({
    sql: ["((", l.sql, ")::float8 / ", r.sql, ")"],
    nullable: l.nullable || r.nullable,
  }),
  remainder: (l, r) => ({
    sql: ["(", l.sql, " % ", r.sql, ")"],
    nullable: l.nullable || r.nullable,
  }),
  toNumber: (value) => ({ sql: ["(", value.sql, ")::float8"], nullable: value.nullable }),
  toText: (value) =>
    value.type === "string"
      ? value.sql
      : value.type === "number"
        ? ["(", value.sql, ")::float8::text"]
        : ["(", value.sql, ")::text"],
  stringToString: (value) => ["(", value, ")::text"],
  toFixed: (value, digits) => ["round((", value, ")::numeric, ", digits, ")::text"],
  nanIsNull: false,
  greatest: (values) => ["GREATEST(", join(values, ", "), ")"],
  least: (values) => ["LEAST(", join(values, ", "), ")"],

  startsWith: (value, other) =>
    isText(other)
      ? ["(", value, " LIKE ", new Param(`${escapeLike(other.text)}%`), ")"]
      : ["starts_with(", value, ", ", other, ")"],
  endsWith: (value, other) =>
    isText(other)
      ? ["(", value, " LIKE ", new Param(`%${escapeLike(other.text)}`), ")"]
      : ["(right(", value, ", char_length(", other, ")) = ", other, ")"],
  includes: (value, other) =>
    isText(other)
      ? ["(", value, " LIKE ", new Param(`%${escapeLike(other.text)}%`), ")"]
      : ["(strpos(", value, ", ", other, ") > 0)"],
  charAt: (value, index) => ["substr(", value, ", (", index, ") + 1, 1)"],
  indexOf: (value, other) => ["(strpos(", value, ", ", other, ") - 1)"],
  trim: (value, side) => [TRIM[side], value, ", E' \\t\\n\\r')"],
  slice: (value, from, to) =>
    to === undefined
      ? ["substr(", value, ", (", from.sql, ") + 1)"]
      : [
          "substr(",
          value,
          ", (",
          from.sql,
          ") + 1, GREATEST((",
          to.sql,
          ") - (",
          from.sql,
          "), 0))",
        ],
  // unlike lpad/rpad, JS never truncates a string that is already long enough
  pad: (value, side, length, fill) => [
    "CASE WHEN char_length(",
    value,
    ") >= ",
    length,
    " THEN ",
    value,
    side === "start" ? " ELSE lpad(" : " ELSE rpad(",
    value,
    ", ",
    length,
    fill === undefined ? "" : [", ", fill],
    ") END",
  ],

  now: "now()",
  millis: (date) => ["(extract(epoch from ", date.sql, ") * 1000)"],
  millisBetween: (l, r) => ["(extract(epoch from (", l.sql, " - ", r.sql, ")) * 1000)"],
  isoText: (date) => [
    "to_char(",
    date.sql,
    ` AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
  ],
  datePart: (date, part, utc) => [
    "(extract(",
    part,
    " from ",
    utc ? ["(", date.sql, " AT TIME ZONE 'UTC')"] : date.sql,
    ")::int",
    PART_OFFSET[part] ?? "",
    ")",
  ],

  count: (what, filter) => ["count(", what, ")", filter, "::int"],
  average: (what, filter) =>
    filter === undefined ? ["avg(", what, ")::float8"] : ["(avg(", what, ")", filter, ")::float8"],
  aggregateBool: (test, filter, some) => [
    "COALESCE(",
    some ? "bool_or(" : "bool_and(",
    test,
    ")",
    filter,
    some ? ", FALSE)" : ", TRUE)",
  ],

  jsonValue: ({ base, key }) => ["(", base, " -> ", jsonKey(key), ")"],
  jsonScalar,
  jsonUntyped: jsonScalar,
  jsonPresence: jsonText,
  jsonLength: (value) => ["jsonb_array_length((", value, ")::jsonb)"],
  jsonContains: (json, value) => [
    "((",
    json,
    ")::jsonb @> ",
    typeof value === "object" && "json" in value
      ? new Param(value.json, "jsonb")
      : ["(", value, ")::jsonb"],
    ")",
  ],
  jsonHasKey: (json, key) => ["((", json, ")::jsonb ? ", key, ")"],
  toJson: (value) => (value.type === "json" ? ["(", value.sql, ")::jsonb"] : value.sql),
  jsonConstant: (text) => new Param(text, "jsonb"),
  jsonWith: (base, set, removed) => {
    const built: Frag = [
      "jsonb_build_object(",
      join(
        set.map(([key, value]) => [literal(key), ", ", value]),
        ", ",
      ),
      ")",
    ];
    if (base === undefined) return built;
    const json: Frag = ["(", base.sql, ")::jsonb"];
    const object: Frag = base.certain
      ? json
      : ["CASE jsonb_typeof(", json, ") WHEN 'object' THEN ", json, " ELSE '{}'::jsonb END"];
    return [
      "(",
      object,
      removed.map((key) => ` - ${literal(key)}`),
      ...(set.length === 0 ? [] : [" || ", built]),
      ")",
    ];
  },
  jsonList: (items) => ["jsonb_build_array(", join(items, ", "), ")"],

  like: (value, pattern, _, caseSensitive) => [
    "(",
    value,
    caseSensitive ? " LIKE " : " ILIKE ",
    pattern,
    ")",
  ],
  textLiteral: (value) => `E'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`,

  columnType: ({ wire, type, integer, element }) => {
    if (wire === "array") {
      const inner =
        element === undefined ? undefined : scalarType(element.type, "", element.integer);
      return inner === undefined ? undefined : `${inner}[]`;
    }
    return scalarType(wire, type, integer);
  },
  isIdentityType: (type) => type === "integer" || type === "bigint",
  rowId: undefined,
  diff,
};

const scalarType = (wire: JsType, decoded: string, integer: boolean): string | undefined => {
  switch (wire) {
    case "string":
      // a number kept exactly: the driver returns numeric as a string
      return decoded === "number" ? "numeric" : "text";
    case "number":
      return integer ? "integer" : "double precision";
    case "bigint":
      return "bigint";
    case "boolean":
      return "boolean";
    case "date":
      return "timestamptz";
    case "bytes":
      return "bytea";
    case "json":
      return "jsonb";
    default:
      return undefined;
  }
};
