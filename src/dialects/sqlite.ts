/**
 * SQLite (3.42 or later).
 *
 * It has integers, reals, text and blobs. The rest is stored the way SQLite
 * people do: a boolean as 0 or 1, JSON and arrays as JSON text, a date as
 * milliseconds since 1970 (or, in a TEXT column, as `Date.toISOString` writes
 * it). Computed values have one form each: 0 or 1, and milliseconds.
 */
import type { BatchWrite, Bound, Dialect, Embedding, JsonStep, Selected } from "../dialect.ts";
import { fail } from "../errors.ts";
import { type Frag, ident, join, Param } from "../sql.ts";
import { type AnyTable, type Column, isIntegerColumn } from "../table.ts";
import type { ScalarSym } from "../translate.ts";
import { diff } from "./sqlite-schema.ts";

const literal = (value: string): string => `'${value.replaceAll("'", "''")}'`;

const isText = (other: Frag | { readonly text: string }): other is { readonly text: string } =>
  typeof other === "object" && "text" in other;

const tableName = (table: AnyTable): string =>
  table.schema === undefined ? ident(table.name) : `${ident(table.schema)}.${ident(table.name)}`;

// ----------------------------------------------------------- stored values

/** SQLite's own rule for which declared types prefer text. */
const holdsText = (col: Column): boolean => /char|clob|text/i.test(col.declared?.type ?? "");

type DateForm = "millis" | "text";

const columnDateForm = (col: Column): DateForm =>
  col.wire === "string" || (col.wire === "date" && holdsText(col)) ? "text" : "millis";

/** How a date is represented; undefined for a value that is not a date. */
const dateForm = (value: ScalarSym): DateForm | undefined => {
  if (value.type !== "date") return undefined;
  const col = value.col ?? value.as;
  return col === undefined ? "millis" : columnDateForm(col);
};

const ISO = /^(?:\d{4}|[+-]\d{6})-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

const arrayText = (col: Column, values: ReadonlyArray<unknown>): string => {
  switch (col.element) {
    case "bigint":
      return `[${values.join(",")}]`;
    case "date":
      return JSON.stringify(values.map((value) => (value as Date).getTime()));
    case "number":
      return listText(values.map(bind));
    case "bytes":
      return fail(`"${col.name}": SQLite keeps arrays as JSON, which cannot hold bytes`);
    default:
      return JSON.stringify(values);
  }
};

const stored = (col: Column, encoded: unknown): unknown => {
  if (encoded === null || encoded === undefined) return null;
  switch (col.wire) {
    case "boolean":
      return encoded ? 1 : 0;
    case "date":
      return columnDateForm(col) === "text"
        ? (encoded as Date).toISOString()
        : (encoded as Date).getTime();
    case "json":
      return JSON.stringify(encoded);
    case "array":
      return arrayText(col, encoded as ReadonlyArray<unknown>);
    case "string":
      // text never equals, and always exceeds, a number
      if (col.type === "bigint" && !holdsText(col)) return BigInt(encoded as string);
      if (col.type !== "number") return encoded;
      return holdsText(col)
        ? fail(
            `"${col.name}" holds numbers in a ${col.declared!.type} column, which SQLite would ` +
              "compare as text; declare it NUMERIC",
          )
        : Number(encoded);
    default:
      return encoded;
  }
};

const isJsonColumn = (col: Column): boolean => col.wire === "json" || col.wire === "array";

// ----------------------------------------------------------- reading values

const toBoolean =
  (value: ScalarSym) =>
  (raw: unknown): boolean => {
    const bit = Number(raw);
    if (bit === 0) return false;
    if (bit === 1) return true;
    return fail(
      `${value.col === undefined ? "a condition" : `"${value.col.name}"`} is ` +
        `${JSON.stringify(raw)}, which is no boolean: SQLite keeps those as 0 and 1`,
    );
  };

const toDate = (value: ScalarSym): ((raw: unknown) => Date) => {
  const name = value.col === undefined ? "a date" : `"${value.col.name}"`;
  if (dateForm(value) === "text") {
    return (raw) =>
      typeof raw === "string" && ISO.test(raw)
        ? new Date(raw)
        : fail(`${name} is ${JSON.stringify(raw)}, not a date as Date.toISOString() writes it`);
  }
  return (raw) =>
    typeof raw === "string"
      ? fail(
          `${name} is the text ${JSON.stringify(raw)}, not milliseconds; if the column holds ` +
            `dates as text, say so with hasColumnType("TEXT")`,
        )
      : new Date(Number(raw));
};

const parse = (raw: unknown): any => (typeof raw === "string" ? JSON.parse(raw) : raw);

const toDates = (raw: ReadonlyArray<number>): ReadonlyArray<Date> => raw.map((x) => new Date(x));

/** JSON.parse would round them */
const toBigints = (raw: string): ReadonlyArray<bigint> => {
  const inner = raw.trim().slice(1, -1).trim();
  return inner === "" ? [] : inner.split(",").map((x) => BigInt(x.trim()));
};

// JSON rounds a real to 15 digits: it travels as text with 17, which is exact
const embedReal = (ref: string): Frag =>
  `CASE WHEN typeof(${ref}) = 'real' AND abs(${ref}) < 9e999 THEN format('%!.17g', ${ref}) ELSE ${ref} END`;
const embedBytes = (ref: string): Frag => `CASE WHEN ${ref} IS NOT NULL THEN hex(${ref}) END`;
const embedJson = (ref: string): Frag => `json(${ref})`;
const embedAny = (ref: string): Frag =>
  `CASE WHEN typeof(${ref}) = 'real' AND abs(${ref}) < 9e999 ` +
  `THEN json_object('real', format('%!.17g', ${ref})) ELSE ${ref} END`;

const fromHex = (raw: string): Uint8Array =>
  Uint8Array.from({ length: raw.length / 2 }, (_, i) =>
    Number.parseInt(raw.slice(2 * i, 2 * i + 2), 16),
  );

const asText = (sql: Frag): Frag => ["CAST(", sql, " AS TEXT)"];

const read = (value: ScalarSym): Selected => {
  const sql = value.sql;
  if (value.decode !== undefined) return { sql };
  switch (value.col?.wire ?? value.type) {
    case "boolean":
      return { sql, pre: toBoolean(value) };
    case "date":
      return { sql, pre: toDate(value) };
    case "number":
      // a client that reads integers as bigint
      return { sql, pre: (raw) => (typeof raw === "bigint" ? Number(raw) : raw) };
    case "bigint":
      return { sql: asText(sql), pre: BigInt };
    case "string":
      if (value.col?.type === "number") return { sql, pre: String };
      return value.col?.type === "bigint" ? { sql: asText(sql) } : { sql };
    case "array":
      if (value.col?.element === "bigint") return { sql, pre: toBigints };
      if (value.col?.element === "date") return { sql, pre: (raw) => toDates(parse(raw)) };
      return { sql, pre: parse };
    case "json":
      return { sql, pre: parse };
    default:
      return { sql };
  }
};

const readNested = (value: ScalarSym): Selected => {
  const plain = read(value);
  if (value.decode !== undefined) return { sql: value.sql, embed: embedJson };
  const whole = isWhole(value);
  switch (value.col?.wire ?? value.type) {
    case "number":
      return whole ? plain : { sql: value.sql, embed: embedReal, pre: Number };
    case "string":
      if (value.col?.type !== "number") return plain;
      return { sql: value.sql, embed: embedReal, pre: (raw) => String(Number(raw)) };
    case "bytes":
      return { sql: value.sql, embed: embedBytes, pre: fromHex };
    case "array":
      if (value.col?.element === "bigint") return plain;
      if (value.col?.element === "date") return { sql: value.sql, embed: embedJson, pre: toDates };
      return { sql: value.sql, embed: embedJson };
    case "json":
      return { sql: value.sql, embed: embedJson };
    case "unknown":
      return {
        sql: value.sql,
        embed: embedAny,
        pre: (raw) => (typeof raw === "object" ? Number(raw.real) : raw),
      };
    default:
      return plain;
  }
};

/** A JSON array of the columns of each row: shorter than objects, and read by index. */
const jsonArray = (alias: string, count: number, embed: Embedding): Frag => [
  "json_array(",
  join(
    Array.from({ length: count }, (_, i): Frag => {
      const ref = `${ident(alias)}.${ident(`c${i}`)}`;
      return embed.get(i)?.(ref) ?? ref;
    }),
    ", ",
  ),
  ")",
];

const jsonRows: Dialect["jsonRows"] = (inner, alias, count, embed) => [
  "(SELECT json_group_array(",
  jsonArray(alias, count, embed),
  ") FROM (",
  inner,
  ") AS ",
  ident(alias),
  ")",
];

// ------------------------------------------------------------------- dates

const millis = (date: ScalarSym): Frag =>
  dateForm(date) === "text"
    ? ["CAST(round(unixepoch(", date.sql, ", 'subsec') * 1000) AS INTEGER)"]
    : date.sql;

const strftime = (format: string, date: ScalarSym, utc: boolean): Frag => [
  `strftime('${format}', `,
  dateForm(date) === "text" ? date.sql : ["(", date.sql, ") / 1000.0, 'unixepoch'"],
  utc ? ")" : ", 'localtime')",
];

const PARTS = {
  year: "%Y",
  month: "%m",
  day: "%d",
  dow: "%w",
  hour: "%H",
  minute: "%M",
  second: "%S",
};

// ----------------------------------------------------------------- numbers

/** Is the value known to be an integer? */
const isWhole = (value: ScalarSym): boolean =>
  value.whole === true || (value.col !== undefined && isIntegerColumn(value.col));

/** A number as JavaScript prints it: the fewest digits that read back as the same number. */
const numberText = (x: Frag): Frag => {
  const digits = (n: number): Frag => [`format('%!.${n}g', `, x, ")"];
  return [
    "CASE WHEN ",
    x,
    " = CAST(",
    x,
    " AS INTEGER) THEN CAST(CAST(",
    x,
    " AS INTEGER) AS TEXT) WHEN CAST(",
    digits(15),
    " AS REAL) = ",
    x,
    " THEN ",
    digits(15),
    " WHEN CAST(",
    digits(16),
    " AS REAL) = ",
    x,
    " THEN ",
    digits(16),
    " WHEN ",
    x,
    " IS NOT NULL THEN ",
    digits(17),
    " END",
  ];
};

/** A number literal other than 0, by which a division cannot fail. */
const isNonZeroLiteral = (sql: Frag): boolean =>
  typeof sql === "string" && /^\(?-?[\d.e+-]+\)?$/.test(sql) && !/^\(?-?[0.]+\)?$/.test(sql);

// ------------------------------------------------------------------ strings

const escapeGlob = (value: string): string => value.replace(/[*?[]/g, (char) => `[${char}]`);

/** The LIKE pattern as one for GLOB, which tells upper from lower case. */
const likeToGlob = (pattern: string): string => {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === "%") out += "*";
    else if (char === "_") out += "?";
    else if (char === "\\" && i + 1 < pattern.length) out += escapeGlob(pattern[++i]!);
    else out += escapeGlob(char);
  }
  return out;
};

/** What `String.prototype.trim` removes. */
const SPACES =
  "char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, " +
  "8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)";

const TRIM = { both: "trim(", start: "ltrim(", end: "rtrim(" };

/** An index as `slice` (from the end when negative) or `substring` (0 when negative) read it. */
const position = (value: Frag, bound: Bound, fromEnd: boolean): Frag =>
  bound.constant
    ? bound.sql
    : fromEnd
      ? [
          "CASE WHEN ",
          bound.sql,
          " < 0 THEN max(length(",
          value,
          ") + ",
          bound.sql,
          ", 0) ELSE ",
          bound.sql,
          " END",
        ]
      : ["max(", bound.sql, ", 0)"];

// -------------------------------------------------------------------- JSON

const pathOf = (key: string | number): string => {
  if (typeof key === "number") return `'$[${key}]'`;
  if (/["\\]/.test(key)) {
    fail(`the JSON property ${JSON.stringify(key)} cannot be named in a path of SQLite`);
  }
  return literal(`$."${key}"`);
};

const jsonText = ({ base, key }: JsonStep): Frag => ["(", base, " ->> ", pathOf(key), ")"];
const jsonType = ({ base, key }: JsonStep): Frag => ["json_type(", base, ", ", pathOf(key), ")"];

const isLiteralList = (list: ReadonlyArray<unknown>): boolean =>
  list.every((value) => !(value instanceof Uint8Array));

/** A JSON array of values as they are bound: bigints and infinities included. */
const listText = (list: ReadonlyArray<unknown>): string =>
  `[${list
    .map((value) => {
      if (typeof value === "bigint") return String(value);
      if (typeof value === "number" && !Number.isFinite(value))
        return value > 0 ? "9e999" : "-9e999";
      return JSON.stringify(value);
    })
    .join(",")}]`;

const bind = (value: unknown): unknown => {
  switch (typeof value) {
    case "number":
      // it would become NULL
      return Number.isNaN(value) ? fail("SQLite cannot hold NaN") : value;
    case "boolean":
      return value ? 1 : 0;
    case "undefined":
      return null;
    case "object":
      if (value === null || value instanceof Uint8Array) return value;
      return value instanceof Date ? value.getTime() : JSON.stringify(value);
    default:
      return value;
  }
};

// ------------------------------------------------------------ batch writes

const values = (write: BatchWrite): Frag => [
  "WITH v(",
  [
    ...write.keys.map((_, i) => ident(`k${i}`)),
    ...write.changed.map((_, i) => ident(`n${i}`)),
  ].join(", "),
  ") AS (VALUES ",
  join(write.rows, ", "),
  ") ",
];

export const sqlite: Dialect = {
  name: "sqlite",
  title: "SQLite",
  maxParams: 32766,

  // a bare ? is the next number, and unlike a numbered one has no name for a driver to look up
  placeholder: (index, _, again) => (again ? `?${index}` : "?"),
  bind,
  stored,
  store: (col, encoded) => new Param(stored(col, encoded)),
  assigned: (value, col) => {
    if (isJsonColumn(col)) {
      return value.type === "json" || value.type === "array" || value.type === "unknown"
        ? value.sql
        : fail(`"${col.name}" holds JSON, and was given a ${value.type}`);
    }
    const form = dateForm(value);
    if (form === undefined || form === columnDateForm(col)) return value.sql;
    return form === "text" ? millis(value) : strftime("%Y-%m-%dT%H:%M:%fZ", value, true);
  },
  sameForm: (a, b) => {
    const [l, r] = [dateForm(a), dateForm(b)];
    return l === undefined || r === undefined || l === r;
  },
  plain: (value) => {
    if (dateForm(value) !== "text") return value;
    const { col: _, as: __, ...rest } = value;
    return { ...rest, sql: millis(value) };
  },

  read,
  readNested,
  rowKey: (index) => index,
  // the rows keep the order of the subquery: SQLite sorts it for such an aggregate
  jsonRows,
  jsonRow: (inner, alias, count, embed) => [
    "(SELECT ",
    jsonArray(alias, count, embed),
    " FROM (",
    inner,
    ") AS ",
    ident(alias),
    ")",
  ],

  page: (limit, offset) =>
    limit === null && offset === null
      ? ""
      : ` LIMIT ${limit ?? -1}${offset === null ? "" : ` OFFSET ${offset}`}`,
  lock: () => noLocks(),
  checkLock: () => noLocks(),
  distinctOn: false,
  union: (left, right, all) => {
    const side = (x: { readonly sql: Frag; readonly bare: boolean }): Frag =>
      x.bare ? x.sql : ["SELECT * FROM (", x.sql, ")"];
    return [side(left), all ? " UNION ALL " : " UNION ", side(right)];
  },
  // a table-valued function is the only thing in FROM that sees the tables before it
  lateral: {
    column: (alias, index, type) => {
      const value = `(${ident(alias)}."value" ->> '$[${index}]')`;
      if (type === "bytes") return `unhex(${value})`;
      return type === "number" ? `(${value} + 0)` : value;
    },
    embed: (type) =>
      type === "number"
        ? embedReal
        : type === "bytes"
          ? embedBytes
          : // the text of JSON, not the JSON itself
            type === "json" || type === "array"
            ? (ref) => `(${ref} || '')`
            : undefined,
    typeOf: (col) => (col.wire === "string" && col.type === "number" ? "number" : col.wire),
    from: (inner, alias, count, embed) => [
      "json_each(",
      jsonRows(inner, alias, count, embed),
      ") AS ",
      ident(alias),
    ],
  },

  defaultValue: (table, col) => {
    if (col.declared?.defaultSql !== undefined) return `(${col.declared.defaultSql})`;
    const numbered = table.primaryKey.length === 1 && table.primaryKey[0] === col;
    if ((!col.hasDefault && col.nullable) || (numbered && isIntegerColumn(col))) return "NULL";
    // there is no DEFAULT in VALUES
    return undefined;
  },
  conflictNeedsWhere: true,
  // RETURNING does not see the alias of the table
  returned: (table, col) => `${ident(table.name)}.${ident(col.name)}`,
  counting: " RETURNING 1",
  updateRows: (write) => {
    const { table, keys, changed, increment } = write;
    const sets = changed.map((col, i) => `${ident(col.name)} = v.${ident(`n${i}`)}`);
    if (increment !== undefined) {
      sets.push(`${ident(increment.name)} = t.${ident(increment.name)} + 1`);
    }
    return [
      values(write),
      "UPDATE ",
      tableName(table),
      " AS t SET ",
      sets.join(", "),
      " FROM v WHERE ",
      keys.map((col, i) => `t.${ident(col.name)} = v.${ident(`k${i}`)}`).join(" AND "),
      ...write.filters,
    ];
  },
  deleteRows: (write) => [
    values(write),
    "DELETE FROM ",
    tableName(write.table),
    " AS t WHERE (",
    write.keys.map((col) => `t.${ident(col.name)}`).join(", "),
    ") IN (SELECT * FROM v)",
    ...write.filters,
  ],

  same: (l, r, negate) => [l, negate ? " IS NOT " : " IS ", r],
  equal: (l, r) => {
    if (l.type !== "array" && r.type !== "array") {
      return l.col?.wire === "json" || r.col?.wire === "json"
        ? fail("SQLite cannot compare JSON columns; compare the properties that matter")
        : [l.sql, r.sql];
    }
    return [
      ["json(", l.sql, ")"],
      ["json(", r.sql, ")"],
    ];
  },
  // one parameter for the whole list, as in Postgres, so the statement stays the same
  inList: (t, value, list) => {
    const read = t.jsonAs(value, { k: "const", value: list[0] });
    const col = read.k === "scalar" ? (read.col ?? read.as) : undefined;
    const sql = read.k === "scalar" ? read.sql : value.sql;
    // nothing equals NaN
    const items = list
      .filter((item) => !Number.isNaN(item))
      .map((item) =>
        col === undefined
          ? bind(item)
          : stored(col, col.encode === undefined ? item : col.encode(item)),
      );
    return isLiteralList(items)
      ? [sql, " IN (SELECT value FROM json_each(", new Param(listText(items)), "))"]
      : [
          sql,
          " IN (",
          join(
            items.map((item) => new Param(item)),
            ", ",
          ),
          ")",
        ];
  },
  arrayHas: (array, element) => [
    "EXISTS (SELECT 1 FROM json_each(",
    array.sql,
    ") WHERE value ",
    element.nullable ? "IS " : "= ",
    element.type === "date" ? millis(element) : element.sql,
    ")",
  ],
  length: (value) => [value.type === "array" ? "json_array_length(" : "length(", value.sql, ")"],
  // by zero it is NULL, which compares like NaN
  divide: (l, r) => ({
    sql: ["(CAST(", l.sql, " AS REAL) / ", r.sql, ")"],
    nullable: l.nullable || r.nullable || !isNonZeroLiteral(r.sql),
  }),
  remainder: (l, r, type) => ({
    // `%` would cut both to integers
    sql: type === "bigint" ? ["(", l.sql, " % ", r.sql, ")"] : ["mod(", l.sql, ", ", r.sql, ")"],
    nullable: l.nullable || r.nullable || !isNonZeroLiteral(r.sql),
  }),
  toNumber: (value) => {
    switch (value.type) {
      case "number":
      case "boolean":
        return { sql: value.sql, nullable: value.nullable };
      case "date":
        return { sql: millis(value), nullable: value.nullable };
      case "string":
        // CAST reads any text as a number; what is not one is NULL, which compares like NaN
        return {
          sql: [
            "CASE WHEN trim(",
            value.sql,
            ") = '' THEN 0 WHEN ",
            value.sql,
            " = CAST(",
            value.sql,
            " AS NUMERIC) THEN CAST(",
            value.sql,
            " AS REAL) END",
          ],
          nullable: true,
        };
      default:
        return { sql: ["CAST(", value.sql, " AS REAL)"], nullable: value.nullable };
    }
  },
  toText: (value) => {
    switch (value.type) {
      case "string":
        return value.sql;
      case "number":
        return isWhole(value) ? asText(value.sql) : numberText(value.sql);
      case "boolean":
        return ["CASE ", value.sql, " WHEN 1 THEN 'true' WHEN 0 THEN 'false' END"];
      case "date":
        return fail("a date has no text in SQLite; use toISOString()");
      case "json":
      case "array":
      case "bytes":
        return fail(`${value.type === "bytes" ? "bytes" : "JSON"} cannot be made text in SQLite`);
      default:
        return asText(value.sql);
    }
  },
  stringToString: (value) => value,
  toFixed: (value, digits) => [
    "CASE WHEN ",
    value,
    " IS NOT NULL THEN format('%.*f', ",
    digits,
    ", ",
    value,
    ") END",
  ],
  nanIsNull: true,
  // with one argument they would be the aggregates
  greatest: (xs) => (xs.length === 1 ? xs[0]! : ["max(", join(xs, ", "), ")"]),
  least: (xs) => (xs.length === 1 ? xs[0]! : ["min(", join(xs, ", "), ")"]),

  // LIKE ignores case; GLOB does not, and an index serves it
  startsWith: (value, other) =>
    isText(other)
      ? ["(", value, " GLOB ", new Param(`${escapeGlob(other.text)}*`), ")"]
      : ["(substr(", value, ", 1, length(", other, ")) = ", other, ")"],
  endsWith: (value, other) =>
    isText(other)
      ? other.text === ""
        ? ["(", value, " GLOB '*')"]
        : ["(substr(", value, `, -${[...other.text].length}) = `, new Param(other.text), ")"]
      : ["(", other, " = '' OR substr(", value, ", -length(", other, ")) = ", other, ")"],
  includes: (value, other) => [
    "(instr(",
    value,
    ", ",
    isText(other) ? new Param(other.text) : other,
    ") > 0)",
  ],
  charAt: (value, index) => [
    "CASE WHEN ",
    index,
    " >= 0 THEN substr(",
    value,
    ", ",
    index,
    " + 1, 1) ELSE '' END",
  ],
  indexOf: (value, other) => ["(instr(", value, ", ", other, ") - 1)"],
  trim: (value, side) => [TRIM[side], value, ", ", SPACES, ")"],
  slice: (value, from, to, fromEnd) => {
    const start = position(value, from, fromEnd);
    if (to === undefined) return ["substr(", value, ", ", start, " + 1)"];
    const end = position(value, to, fromEnd);
    return fromEnd
      ? ["substr(", value, ", ", start, " + 1, max(", end, " - ", start, ", 0))"]
      : // `substring` swaps its bounds when they are the wrong way round
        ["substr(", value, ", min(", start, ", ", end, ") + 1, abs(", end, " - ", start, "))"];
  },
  pad: (value, side, length, fill) => {
    const missing: Frag = [
      "substr(replace(hex(zeroblob(",
      length,
      ")), '00', ",
      fill ?? "' '",
      "), 1, ",
      length,
      " - length(",
      value,
      "))",
    ];
    return [
      "CASE WHEN length(",
      value,
      ") >= ",
      length,
      " THEN ",
      value,
      " ELSE ",
      side === "start" ? [missing, " || ", value] : [value, " || ", missing],
      " END",
    ];
  },

  now: "CAST(round(unixepoch('now', 'subsec') * 1000) AS INTEGER)",
  millis,
  millisBetween: (l, r) => ["(", millis(l), " - ", millis(r), ")"],
  isoText: (date) =>
    date.col?.wire === "date" && dateForm(date) === "text"
      ? date.sql
      : strftime("%Y-%m-%dT%H:%M:%fZ", date, true),
  datePart: (date, part, utc) => [
    "(CAST(",
    strftime(PARTS[part], date, utc),
    " AS INTEGER)",
    part === "month" ? " - 1" : "",
    ")",
  ],

  count: (what, filter) => ["count(", what, ")", filter],
  average: (what, filter) => ["avg(", what, ")", filter ?? ""],
  aggregateBool: (test, filter, some) =>
    some
      ? ["COALESCE(max(", test, ")", filter, ", FALSE)"]
      : ["COALESCE(min(COALESCE(", test, ", FALSE))", filter, ", TRUE)"],

  jsonValue: ({ base, key }) => ["(", base, " -> ", pathOf(key), ")"],
  jsonScalar: jsonText,
  jsonUntyped: (step, type) => {
    const kind = jsonType(step);
    switch (type) {
      case "string":
        return ["CASE ", kind, " WHEN 'text' THEN ", jsonText(step), " END"];
      case "number":
        return ["CASE WHEN ", kind, " IN ('integer', 'real') THEN ", jsonText(step), " END"];
      case "boolean":
        return ["CASE ", kind, " WHEN 'true' THEN 1 WHEN 'false' THEN 0 END"];
    }
  },
  jsonPresence: jsonText,
  jsonLength: (value) => ["json_array_length(", value, ")"],
  jsonContains: () =>
    fail(
      "Sql.jsonContains is Postgres' @>, which SQLite does not have; compare the properties, " +
        "or use .includes() on an array column",
    ),
  jsonHasKey: (json, key) => [
    "EXISTS (SELECT 1 FROM json_each(",
    json,
    ") AS e WHERE CASE json_type(",
    json,
    ") WHEN 'object' THEN e.key = ",
    key,
    " WHEN 'array' THEN e.type = 'text' AND e.value = ",
    key,
    " END)",
  ],
  // the functions take text for a string unless json() says that it is JSON
  toJson: (value) => {
    switch (value.type) {
      case "boolean":
        return ["json(CASE ", value.sql, " WHEN 1 THEN 'true' WHEN 0 THEN 'false' END)"];
      case "json":
      case "array":
        return ["json(", value.sql, ")"];
      default:
        return value.sql;
    }
  },
  jsonConstant: (text) => ["json(", new Param(text), ")"],
  jsonWith: (base, set, removed) => {
    if (base === undefined) {
      return [
        "json_object(",
        join(
          set.map(([key, value]) => [literal(key), ", ", value]),
          ", ",
        ),
        ")",
      ];
    }
    let json: Frag = base.certain
      ? base.sql
      : ["CASE json_type(", base.sql, ") WHEN 'object' THEN ", base.sql, " ELSE '{}' END"];
    if (removed.length > 0)
      json = ["json_remove(", json, removed.map((k) => `, ${pathOf(k)}`), ")"];
    if (set.length === 0) return json;
    return ["json_set(", json, set.map(([key, value]) => [", ", pathOf(key), ", ", value]), ")"];
  },
  jsonList: (items) => ["json_array(", join(items, ", "), ")"],

  like: (value, pattern, constant, caseSensitive) =>
    !caseSensitive
      ? ["(", value, " LIKE ", pattern, " ESCAPE '\\')"]
      : constant === undefined
        ? fail(
            "Sql.like: LIKE ignores case in SQLite, so only a pattern that does not depend on " +
              "the row can be translated; use Sql.ilike, or startsWith, endsWith and includes",
          )
        : ["(", value, " GLOB ", new Param(likeToGlob(constant)), ")"],
  textLiteral: literal,

  columnType: ({ wire, type, integer }) => {
    switch (wire) {
      case "string":
        return type === "number" ? "NUMERIC" : type === "bigint" ? "INTEGER" : "TEXT";
      case "number":
        return integer || type === "boolean" || type === "date" ? "INTEGER" : "REAL";
      case "bigint":
      case "boolean":
      case "date":
        return "INTEGER";
      case "bytes":
        return "BLOB";
      case "json":
      case "array":
        return "TEXT";
      default:
        return undefined;
    }
  },
  isIdentityType: (type) => type?.toUpperCase() === "INTEGER",
  rowId: "rowid",
  diff,
};

const noLocks = (): never =>
  fail(
    "forUpdate(): SQLite has no row locks, and only one transaction writes at a time; " +
      "leave forUpdate() out",
  );
