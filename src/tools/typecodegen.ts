import { z } from "zod";
import { runInternal, userSchemaFilter } from "../api.js";
import { warningsField } from "./output.js";
import { identSchema } from "./params.js";

/**
 * pg_generate_types -- generate TypeScript row interfaces from the live
 * PostgreSQL catalog.
 *
 * ONE catalog query per call (no N+1): the column metadata, the recursive
 * domain / array element type resolution, the enum label lists and the primary
 * key flags all come back in a single rowset ordered by schema, relation and
 * column position. The handler only maps rows to TypeScript text.
 *
 * Read-only by construction: the statement is a fixed SELECT over pg_catalog,
 * sent as an `internal` query through runInternal, and it never executes
 * caller-supplied SQL.
 */

/** Hard cap on relations rendered in one call. Overflow is reported, never silent. */
const MAX_RELATIONS = 500;

/** The wildcard asking for every non-system schema -- same spelling and alias as the pg_list_* tools. */
const ALL_SCHEMAS = "*";

function isAllSchemas(schema: string): boolean {
  return schema === ALL_SCHEMAS || schema.toLowerCase() === "all";
}

/** One column row as the catalog query returns it. */
interface ColumnRow {
  schema: string;
  relation: string;
  relkind: string;
  ordinal: number;
  name: string;
  not_null: boolean;
  has_default: boolean;
  is_primary_key: boolean;
  type_name: string;
  type_type: string;
  type_category: string;
  type_schema: string;
  elem_name: string | null;
  elem_type: string | null;
  elem_schema: string | null;
  enum_labels: string[] | null;
  elem_labels: string[] | null;
}

/**
 * Why int8 / numeric / money map to `string` rather than `number`.
 *
 * This is a deliberate choice, not an omission. A JS number is an IEEE-754
 * double, exact only to 2^53; int8 holds up to 2^63 and numeric is arbitrary
 * precision, so either one can round-trip through a `number` type silently
 * wrong. node-pg agrees -- it hands int8 back as a string (pg-types
 * parseBigInteger) and numeric as text -- so a `number` declaration would
 * contradict what the driver actually returns. float4 / float8 stay `number`
 * because they ARE doubles.
 */
const STRING_TYPES = new Set([
  // exact-precision numerics -- see the comment above
  "int8",
  "numeric",
  "money",
  // text and identifier-ish
  "text",
  "varchar",
  "bpchar",
  "char",
  "name",
  "citext",
  "uuid",
  "xml",
  // temporal: this server returns RAW postgres text for date and timestamp
  // (see RAW_TEMPORAL_TYPE_OIDS in api.ts) and timestamptz arrives as an ISO
  // string once JSON-serialized -- so every temporal column reaches a tool
  // caller as a string.
  "date",
  "timestamp",
  "timestamptz",
  "time",
  "timetz",
  // network
  "inet",
  "cidr",
  "macaddr",
  "macaddr8",
  // bit strings: pg-types registers no parser for bit/varbit, so the raw text
  // `"101"` reaches the caller as a string.
  "bit",
  "varbit",
  // full-text search types arrive as their text literal (`'a' & 'b'`).
  "tsvector",
  "tsquery",
  // binary: mcp-wrapper's jsonReplacer rewrites a Buffer to the `\x`-hex text.
  "bytea",
]);

/**
 * `bytea` -> `string`, not `Buffer`: mcp-wrapper.ts's jsonReplacer rewrites a
 * Buffer to the `\x`-hex string postgres itself prints, and that is what a
 * tool caller receives over MCP (`ok`-path responses all go through the
 * replacer). Measured: a bytea column in `pg_query`'s JSON is `"\\x00ff"`.
 */

/** Types that map to a JS number. `oid` (26) is parsed with parseInt by pg-types. */
const NUMBER_TYPES = new Set(["int2", "int4", "float4", "float8", "oid"]);

/**
 * A `postgres-interval` instance: node-pg's parser for OID 1186 (and 1187 for
 * the array form) builds this object, whose fields are present ONLY when
 * non-zero -- a zero interval is `{}`. Every field optional for that reason.
 */
const INTERVAL_TS_TYPE =
  "{ years?: number; months?: number; days?: number; hours?: number; minutes?: number; seconds?: number; milliseconds?: number }";

/** point / circle: pg-types parses them into `{x, y}` / `{x, y, radius}` objects. */
const POINT_TS_TYPE = "{ x: number; y: number }";
const CIRCLE_TS_TYPE = "{ x: number; y: number; radius: number }";

/**
 * Element type names whose ARRAY form (`_name`) node-pg registers a real
 * array parser for (pg-types lib/textParsers.js `init`). Anything else whose
 * typelem points at it -- a user enum array, a domain's array, `_int4range`,
 * `_citext` -- has NO registered parser, so node-pg hands back the raw array
 * literal text `"{a,b}"`, NOT a JS array.
 */
const PARSED_ARRAY_ELEMENTS = new Set([
  "_bool",
  "_cidr",
  "_money",
  "_bytea",
  "_int2",
  "_int4",
  "_regproc",
  "_text",
  "_bpchar",
  "_varchar",
  "_int8",
  "_point",
  "_float4",
  "_float8",
  "_oid",
  "_macaddr",
  "_inet",
  "_timestamp",
  "_date",
  "_time",
  "_timestamptz",
  "_interval",
  "_numeric",
  "_timetz",
  "_uuid",
  "_jsonb",
  "_json",
  "_numrange",
]);

/** Types that map to a JS boolean. */
const BOOLEAN_TYPES = new Set(["bool"]);

/**
 * json / jsonb -> `unknown`, not `string` and not `any`.
 *
 * Measured on PG 18 with the installed node-pg: pg-types registers OID 114 and
 * 3802 with `JSON.parse.bind(JSON)`, so both come back as already-parsed JS
 * objects / arrays, not JSON text. `string` would therefore be a lie, and
 * `any` would silently switch off checking at every use site. `unknown` is the
 * honest default: the shape is whatever the producer wrote, and the caller
 * narrows it once.
 */
const JSON_TYPES = new Set(["json", "jsonb"]);

/**
 * A TypeScript string literal with `\`, `'`, and the line terminators escaped:
 * the enum label `it's` must render as `'it\'s'`, and a raw newline inside a
 * single-quoted literal is a TS syntax error.
 */
function quoteTsString(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n").replace(/\r/g, "\\r")}'`;
}

/** A key that can be written bare in a TS interface (reserved words are legal property names). */
const TS_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * Text safe inside a `/** ... *\/` doc comment: a relation literally named
 * `a*\/b` (legal in postgres) would otherwise close the comment early and
 * emit the rest of the name as code -- measured: `evil*\/ const pwn = 1; /*`
 * turned into live TypeScript. A newline in a name would end a `//` line
 * comment for the same reason, so line terminators collapse to a space.
 */
function commentText(value: string): string {
  return value.replace(/\*\//g, "* /").replace(/[\r\n]+/g, " ");
}

/**
 * A property key for an interface body: bare when the column name is already a
 * valid TS identifier, otherwise a quoted string literal. `user id` and
 * `weird-col` render safely this way (reserved words like `default` are valid
 * unquoted property names in TypeScript).
 */
function propertyKey(name: string): string {
  return TS_IDENTIFIER.test(name) ? name : quoteTsString(name);
}

/**
 * PascalCase a postgres name into a type name: split on anything that is not
 * an identifier character, capitalize each word, join. A name that cannot
 * start a TS identifier (a leading digit, an empty result) is prefixed so the
 * emitted type always compiles.
 */
function pascalCase(name: string): string {
  // Underscore is a word separator here, not part of a word, so
  // `user_post_counts` becomes `UserPostCounts` rather than `User_post_counts`.
  const parts = name
    .split(/[^A-Za-z0-9$]+/)
    .filter((p) => p.length > 0)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1));
  let joined = parts.join("");
  if (joined === "") joined = "Table";
  if (!/^[A-Za-z_$]/.test(joined)) joined = `T${joined}`;
  return joined;
}

/** A TS enum MEMBER name from a postgres enum label: alnum / underscore, prefixed when needed. */
function tsEnumMember(label: string): string {
  const cleaned = label.replace(/[^A-Za-z0-9_$]+/g, "_").replace(/^_+|_+$/g, "");
  if (cleaned === "") return "_";
  if (!/^[A-Za-z_$]/.test(cleaned)) return `_${cleaned}`;
  return cleaned;
}

/** A unique name from `base`, appending `_2`, `_3`, ... when the base is taken. */
function uniqueName(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let i = 2; ; i++) {
    const candidate = `${base}_${i}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

/**
 * Maps one (non-array) postgres type to a TypeScript type expression.
 *
 * `enumRef` is only called for an enum type when the caller asked for named
 * TS enums; for the default `union` style the labels are inlined as quoted
 * literals. An empty enum is legal in postgres (`CREATE TYPE e AS ENUM ()`),
 * and a bare union with zero members is a TS syntax error, so it becomes
 * `never`.
 */
function mapScalarType(
  typeName: string,
  typeType: string,
  typeCategory: string,
  enumLabels: string[] | null,
  enumStyle: "union" | "enum",
  enumRef: (schema: string, name: string) => string,
  typeSchema: string | null,
): string {
  if (typeType === "e" || typeCategory === "E") {
    if (enumStyle === "enum") return enumRef(typeSchema ?? "public", typeName);
    const labels = enumLabels ?? [];
    if (labels.length === 0) return "never";
    return labels.map(quoteTsString).join(" | ");
  }
  if (BOOLEAN_TYPES.has(typeName)) return "boolean";
  if (NUMBER_TYPES.has(typeName)) return "number";
  // Measured at runtime: node-pg's parser for OID 1186 (1187 for the array)
  // builds a postgres-interval object, not a string; point / circle likewise
  // arrive as `{x, y}` objects (pg-types parsePoint / parseCircle).
  if (typeName === "interval") return INTERVAL_TS_TYPE;
  if (typeName === "point") return POINT_TS_TYPE;
  if (typeName === "circle") return CIRCLE_TS_TYPE;
  if (STRING_TYPES.has(typeName)) return "string";
  if (JSON_TYPES.has(typeName)) return "unknown";
  // Range / multirange types arrive from node-pg as their text literal.
  if (typeCategory === "R" || typeType === "r" || typeType === "m") return "string";
  // Any other unregistered scalar type (composite, geometric, extension type)
  // arrives as its raw text via pg-types' noParse fallback, but unknown is the
  // conservative declaration: a future custom parser would change the shape.
  return "unknown";
}

/**
 * The TypeScript type expression for one column, descending into the element
 * type when the column is an array (typcategory 'A').
 *
 * NOT every postgres array arrives as a JS array. pg-types registers an array
 * parser only for its own built-in list (PARSED_ARRAY_ELEMENTS above); an
 * array of a user-defined type -- an enum array, a domain's array, an
 * `int4range[]`, a `citext[]` -- hits pg-types' noParse fallback, so node-pg
 * hands back the raw array literal string `"{a,b}"` (measured on PG 19).
 * Those columns are therefore typed `string`, not `T[]`.
 *
 * For the arrays that DO have a parser, the catalog query has already resolved
 * a domain element to its base type. A postgres array can contain NULL
 * elements; `T[]` is the documented, developer-friendly default rather than a
 * `(T | null)[]` on every column.
 */
function columnTsType(
  row: ColumnRow,
  enumStyle: "union" | "enum",
  enumRef: (schema: string, name: string) => string,
): string {
  if (row.type_category === "A") {
    // Decide on the ARRAY type's own name (pg-types registers by OID, which
    // follows the typname `_int4`, `_uuid`, ...), never on the resolved
    // element: `_posint` (domain over int4) resolves its element to `int4` but
    // has no parser, so its runtime value is `"{1,2}"`.
    if (!PARSED_ARRAY_ELEMENTS.has(row.type_name)) return "string";
    const elemName = row.elem_name ?? "";
    if (elemName === "") return "unknown[]";
    // pg-types parses `_numeric` (OID 1231) with parseFloatArray, so a
    // numeric[] is a JS number[] even though a scalar numeric is a string.
    if (elemName === "numeric") return "number[]";
    const elemType = row.elem_type ?? "b";
    // The catalog row does not carry the element's typcategory; enum / range
    // are the only two branches where it matters, and typtype identifies both.
    const elemCategory = elemType === "e" ? "E" : elemType === "r" || elemType === "m" ? "R" : "B";
    const base = mapScalarType(elemName, elemType, elemCategory, row.elem_labels, enumStyle, enumRef, row.elem_schema);
    // Parenthesize a union element: `('a' | 'b')[]`, never `'a' | 'b'[]` --
    // in TypeScript the `[]` suffix binds to the LAST union member alone, so
    // the unparenthesized form means `'a' | ('b'[])`. `never[]` and
    // `MoodEnum[]` are single tokens and stay bare.
    return `${base.includes(" | ") ? `(${base})` : base}[]`;
  }
  return mapScalarType(
    row.type_name,
    row.type_type,
    row.type_category,
    row.enum_labels,
    enumStyle,
    enumRef,
    row.type_schema,
  );
}

/** Options for {@link generateTypeSource}. */
export interface GenerateOptions {
  /** How enum-typed columns render. Default "union". */
  enumStyle?: "union" | "enum";
  /** Emit the leading "generated by" comment block. Default true. */
  includeHeader?: boolean;
}

/**
 * Build the TypeScript source text from catalog rows.
 *
 * Exported so unit tests can drive it directly with hand-built rows and assert
 * on the generated text, the same way the other suites assert on emitted SQL.
 *
 * Shape: `export enum` blocks first (only for enumStyle "enum"), then one
 * `export interface <Relation>Row` per relation -- prefixed `<Schema>_` when
 * the rows span more than one schema, so same-named tables in different
 * schemas cannot collide -- then a `Database` interface mapping schema ->
 * relation -> row type.
 */
export function generateTypeSource(rows: ColumnRow[], options: GenerateOptions = {}): string {
  const enumStyle = options.enumStyle ?? "union";
  const includeHeader = options.includeHeader ?? true;

  // Group rows by (schema, relation), preserving catalog order: the query is
  // ordered by schema, relation, attnum, so each interface's columns appear in
  // declared order and relations in a stable order.
  const relations: { schema: string; relation: string; relkind: string; rows: ColumnRow[] }[] = [];
  const byKey = new Map<string, (typeof relations)[number]>();
  for (const row of rows) {
    const key = `${row.schema}\u0000${row.relation}`;
    let rel = byKey.get(key);
    if (rel === undefined) {
      rel = { schema: row.schema, relation: row.relation, relkind: row.relkind, rows: [] };
      byKey.set(key, rel);
      relations.push(rel);
    }
    rel.rows.push(row);
  }

  // Name registries: two postgres names can PascalCase to the same TS name
  // (`a_b` and `aB` both -> `AB`), and two schemas can define an enum with the
  // same name. Both would be a duplicate identifier in the emitted file, so
  // every generated name is uniqued.
  const usedTypeNames = new Set<string>();
  const enumTypeNames = new Map<string, string>();

  // Interface naming: the schema is folded into the name only when the rows
  // span more than one schema. A single-schema call emits the short
  // `UsersRow`; a multi-schema call emits `Auth_UsersRow` / `Public_UsersRow`
  // so two same-named tables never collide. Which form applies is derived
  // from the rows themselves, so it matches what was actually rendered.
  const schemasSeen = new Set(relations.map((r) => r.schema));
  const multiSchema = schemasSeen.size > 1;

  /** The TS enum type name for (enum schema, enum name), declaring it on first sight. */
  const enumBlocks: string[] = [];
  const enumRef = (schema: string, name: string): string => {
    const key = `${schema}\u0000${name}`;
    const existing = enumTypeNames.get(key);
    if (existing !== undefined) return existing;
    // Reserve the name (and find its unique spelling) up front. Two schemas'
    // same-named enums get <Name>Enum and <Name>Enum_2 via uniqueName.
    const typeName = uniqueName(`${pascalCase(name)}Enum`, usedTypeNames);
    enumTypeNames.set(key, typeName);
    return typeName;
  };

  // Interface names are computed after enum names are known so a schema/table
  // pair cannot collide with an enum type name either.
  const renderedRelations = relations.map((rel) => {
    const base = multiSchema
      ? `${pascalCase(rel.schema)}_${pascalCase(rel.relation)}Row`
      : `${pascalCase(rel.relation)}Row`;
    const interfaceName = uniqueName(base, usedTypeNames);
    return { ...rel, interfaceName };
  });

  // Emit enum declarations (once per enum type) before the interfaces that
  // reference them. Walking the rows here means the labels come straight from
  // the catalog query's array_agg, in enumsortorder.
  if (enumStyle === "enum") {
    const declared = new Set<string>();
    for (const row of rows) {
      // An enum used ONLY by an unparsed array column is never referenced in
      // the output (`status[]` is `string`), so declaring it would emit an
      // unused enum. The elem candidate is considered only for arrays pg-types
      // actually parses.
      const elemReferenced = row.type_category === "A" && PARSED_ARRAY_ELEMENTS.has(row.type_name);
      const candidates: Array<{
        labels: string[] | null;
        name: string | null;
        typeType: string | null;
        schema: string | null;
      }> = [
        ...(row.type_category === "A"
          ? []
          : [{ labels: row.enum_labels, name: row.type_name, typeType: row.type_type, schema: row.type_schema }]),
        ...(elemReferenced
          ? [{ labels: row.elem_labels, name: row.elem_name, typeType: row.elem_type, schema: row.elem_schema }]
          : []),
      ];
      for (const c of candidates) {
        if (c.typeType !== "e" || c.name === null) continue;
        // Same key shape enumRef builds, so the declaration and every column
        // reference resolve to the SAME TS enum name.
        const key = `${c.schema ?? "public"}\u0000${c.name}`;
        if (declared.has(key)) continue;
        declared.add(key);
        const labels = c.labels ?? [];
        // Reserve the enum's TS name through the SAME registry the referencing
        // columns look it up in, so the declaration and the reference agree.
        if (!enumTypeNames.has(key)) {
          enumTypeNames.set(key, uniqueName(`${pascalCase(c.name)}Enum`, usedTypeNames));
        }
        const tsName = enumTypeNames.get(key) as string;
        const usedMembers = new Set<string>();
        // `enum E {}` is valid TypeScript, so an empty postgres enum produces
        // an empty (compilable) declaration rather than a syntax error.
        const members = labels.map((label) => {
          const member = uniqueName(tsEnumMember(label), usedMembers);
          return `  ${member} = ${quoteTsString(label)},`;
        });
        enumBlocks.push(`export enum ${tsName} {\n${members.join("\n")}\n}`);
      }
    }
  }

  const rendered = renderedRelations.map((rel) => {
    const isViewLike = rel.relkind === "v" || rel.relkind === "m";
    // A zero-column relation (`CREATE TABLE z ()`) comes back as ONE
    // placeholder row with `name === ""` (see normalizeRow), and renders as an
    // empty interface rather than a phantom `''` property.
    const columns = rel.rows
      .filter((row) => row.name !== "")
      .map((row) => {
        const tsType = columnTsType(row, enumStyle, enumRef);
        // Nullable: for views and materialized views postgres never records
        // NOT NULL (measured on PG 18: every view column reports attnotnull =
        // false), so those columns are deliberately nullable here -- the tool
        // cannot prove a view column is NOT NULL. Tables and partitioned /
        // foreign tables honour attnotnull, and a primary-key column is never
        // nullable.
        const nullable = isViewLike ? true : !row.is_primary_key && !row.not_null;
        // The catalog flags are surfaced as trailing comments: `PK` marks the
        // primary key (the upsert conflict target), `has default` tells a reader
        // the column may be omitted on INSERT.
        const marks: string[] = [];
        if (row.is_primary_key) marks.push("PK");
        if (row.has_default) marks.push("has default");
        const note = marks.length > 0 ? ` // ${marks.join(", ")}` : "";
        return `  ${propertyKey(row.name)}: ${nullable ? `${tsType} | null` : tsType};${note}`;
      });
    return { ...rel, columns };
  });

  const out: string[] = [];
  if (includeHeader) {
    out.push("// Generated by pg_generate_types from the live PostgreSQL catalog.");
    out.push("// Do not edit by hand -- regenerate after a migration.");
    out.push("");
  }

  for (const block of enumBlocks) {
    out.push(block);
    out.push("");
  }

  for (const rel of rendered) {
    const kindLabel = rel.relkind === "v" ? "view" : rel.relkind === "m" ? "materialized view" : "table";
    out.push(`/** ${kindLabel} ${commentText(rel.schema)}.${commentText(rel.relation)} */`);
    if (rel.columns.length === 0) {
      out.push(`export interface ${rel.interfaceName} {}`);
    } else {
      out.push(`export interface ${rel.interfaceName} {`);
      out.push(...rel.columns);
      out.push("}");
    }
    out.push("");
  }

  // Aggregate `Database` interface: schema -> relation -> row interface, keyed
  // by the RAW postgres names (quoted when not a valid identifier) so
  // `db.test_fixture.user_post_counts` resolves to its row type.
  const bySchema = new Map<string, typeof rendered>();
  for (const rel of rendered) {
    const list = bySchema.get(rel.schema) ?? [];
    list.push(rel);
    bySchema.set(rel.schema, list);
  }
  if (bySchema.size > 0) {
    out.push("/** Row type lookup by schema name, then relation name. */");
    out.push("export interface Database {");
    for (const [schema, rels] of bySchema) {
      out.push(`  ${propertyKey(schema)}: {`);
      for (const rel of rels) {
        out.push(`    ${propertyKey(rel.relation)}: ${rel.interfaceName};`);
      }
      out.push("  };");
    }
    out.push("}");
    out.push("");
  }

  return `${out.join("\n").replace(/\n+$/, "")}\n`;
}

/**
 * ONE catalog query: every column of every requested relation in a single
 * rowset. No N+1 -- the schema loop happens in memory on the returned rows.
 *
 * Parameters:
 *   $1  text[]  schema names, or exactly ARRAY['*'] for every non-system schema
 *   $2  text[]  relation-name filter (NULL = no filter)
 *   $3  boolean include views / materialized views (false = tables only)
 *
 * The type resolution is a recursive walk up `typbasetype` so a DOMAIN over
 * int4 (or over an enum, or over an array) maps through to its base type.
 * `pg_index.indisprimary` is checked against the KEY columns only
 * (`indkey[0:indnkeyatts-1]`, the same slice pg_describe_table uses) so an
 * INCLUDE column is not mis-marked as part of the key. `attgenerated = ''`
 * keeps a generated column's expression out of `has_default`.
 */
const COLUMNS_QUERY = `
  SELECT
    n.nspname AS schema,
    c.relname AS relation,
    c.relkind::text AS relkind,
    COALESCE(a.attnum, 0) AS ordinal,
    COALESCE(a.attname, '') AS name,
    COALESCE(a.attnotnull, false) AS not_null,
    COALESCE(a.atthasdef AND a.attgenerated = '', false) AS has_default,
    COALESCE((
      SELECT true
      FROM pg_catalog.pg_index i
      WHERE i.indrelid = c.oid
        AND i.indisprimary
        AND a.attnum = ANY(i.indkey[0:i.indnkeyatts - 1])
      LIMIT 1
    ), false) AS is_primary_key,
    rt.typname AS type_name,
    rt.typtype::text AS type_type,
    rt.typcategory::text AS type_category,
    tns.nspname AS type_schema,
    et.typname AS elem_name,
    et.typtype::text AS elem_type,
    ens.nspname AS elem_schema,
    el.labels AS enum_labels,
    eel.labels AS elem_labels
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  -- Bounded in SQL: only the first MAX_RELATIONS + 1 relations (one extra so
  -- the handler can tell that more matched) send their columns over the wire.
  -- The + 1 also keeps the read side honest: a schema with thousands of
  -- tables no longer ships every column of every table just to discard them.
  JOIN (
    SELECT r.oid
    FROM pg_catalog.pg_class r
    JOIN pg_catalog.pg_namespace rn ON rn.oid = r.relnamespace
    WHERE (($1::text[] = ARRAY['*'] AND ${userSchemaFilter("rn.nspname")}) OR rn.nspname = ANY($1::text[]))
      AND r.relkind IN ('r', 'p', 'f', 'v', 'm')
      AND ($2::text[] IS NULL OR r.relname = ANY($2::text[]))
      AND ($3::boolean OR r.relkind NOT IN ('v', 'm'))
    ORDER BY rn.nspname, r.relname
    LIMIT ${MAX_RELATIONS + 1}
  ) capped ON capped.oid = c.oid
  -- LEFT JOIN, not INNER: a legal zero-column table (CREATE TABLE z ()) has
  -- no pg_attribute row with attnum > 0, and an INNER JOIN dropped it from the
  -- output entirely (measured on PG 19). It comes back as one placeholder row
  -- with an empty name, which renders as an empty interface.
  LEFT JOIN pg_catalog.pg_attribute a
    ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
  -- LEFT JOIN so the zero-column placeholder row (a.atttypid IS NULL) survives.
  LEFT JOIN LATERAL (
    WITH RECURSIVE chain AS (
      SELECT t.oid, t.typname, t.typtype, t.typcategory, t.typelem, t.typbasetype, t.typnamespace, 0 AS depth
      FROM pg_catalog.pg_type t
      WHERE t.oid = a.atttypid
      UNION ALL
      SELECT b.oid, b.typname, b.typtype, b.typcategory, b.typelem, b.typbasetype, b.typnamespace, ch.depth + 1
      FROM chain ch
      JOIN pg_catalog.pg_type b ON b.oid = ch.typbasetype
      WHERE ch.typtype = 'd' AND ch.depth < 16
    )
    SELECT * FROM chain ORDER BY depth DESC LIMIT 1
  ) rt ON TRUE
  LEFT JOIN LATERAL (
    WITH RECURSIVE chain AS (
      SELECT t.oid, t.typname, t.typtype, t.typcategory, t.typelem, t.typbasetype, t.typnamespace, 0 AS depth
      FROM pg_catalog.pg_type t
      WHERE t.oid = rt.typelem
      UNION ALL
      SELECT b.oid, b.typname, b.typtype, b.typcategory, b.typelem, b.typbasetype, b.typnamespace, ch.depth + 1
      FROM chain ch
      JOIN pg_catalog.pg_type b ON b.oid = ch.typbasetype
      WHERE ch.typtype = 'd' AND ch.depth < 16
    )
    SELECT * FROM chain ORDER BY depth DESC LIMIT 1
  ) et ON rt.typcategory = 'A'
  LEFT JOIN pg_catalog.pg_namespace tns ON tns.oid = rt.typnamespace
  LEFT JOIN pg_catalog.pg_namespace ens ON ens.oid = et.typnamespace
  LEFT JOIN LATERAL (
    SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
    FROM pg_catalog.pg_enum e
    WHERE rt.typtype = 'e' AND e.enumtypid = rt.oid
  ) el ON TRUE
  LEFT JOIN LATERAL (
    SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
    FROM pg_catalog.pg_enum e
    WHERE et.typtype = 'e' AND e.enumtypid = et.oid
  ) eel ON TRUE
  WHERE (($1::text[] = ARRAY['*'] AND ${userSchemaFilter("n.nspname")}) OR n.nspname = ANY($1::text[]))
    AND c.relkind IN ('r', 'p', 'f', 'v', 'm')
    AND ($2::text[] IS NULL OR c.relname = ANY($2::text[]))
    AND ($3::boolean OR c.relkind NOT IN ('v', 'm'))
  ORDER BY n.nspname, c.relname, a.attnum
`;

/** A column row that came back malformed from the catalog is defensively coerced, never trusted. */
function normalizeRow(raw: unknown): ColumnRow | null {
  if (raw === null || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
  const bool = (v: unknown): boolean => v === true;
  const labels = (v: unknown): string[] | null =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null;
  const schema = str(r.schema);
  const relation = str(r.relation);
  const name = str(r.name);
  // A row with no schema / relation cannot be placed in any interface; skip
  // it rather than emitting `undefined: unknown` text. An empty column name
  // is KEPT: it is the zero-column-relation placeholder the LEFT JOIN emits.
  if (schema === "" || relation === "") return null;
  return {
    schema,
    relation,
    relkind: str(r.relkind, "r") || "r",
    ordinal: typeof r.ordinal === "number" && Number.isFinite(r.ordinal) ? r.ordinal : 0,
    name,
    not_null: bool(r.not_null),
    has_default: bool(r.has_default),
    is_primary_key: bool(r.is_primary_key),
    type_name: str(r.type_name) || "unknown",
    type_type: str(r.type_type, "b") || "b",
    type_category: str(r.type_category, "X") || "X",
    type_schema: str(r.type_schema) || "pg_catalog",
    elem_name: typeof r.elem_name === "string" ? r.elem_name : null,
    elem_type: typeof r.elem_type === "string" ? r.elem_type : null,
    elem_schema: typeof r.elem_schema === "string" ? r.elem_schema : null,
    enum_labels: labels(r.enum_labels),
    elem_labels: labels(r.elem_labels),
  };
}

export const typecodegenTools = [
  {
    name: "pg_generate_types",
    description:
      "READ-ONLY. Generate TypeScript type definitions from the live PostgreSQL schema. Returns the " +
      "generated source text: one `export interface <Relation>Row` per table / view / materialized " +
      "view (prefixed `<Schema>_` when the result spans more than one schema), plus a `Database` " +
      "interface mapping schema name then relation name to its row type. `schemas` defaults to " +
      "['public']; pass ['*'] ('all' is accepted as an alias) for " +
      "every non-system schema (pg_catalog, information_schema, pg_toast, pg_temp_* excluded). " +
      "`tables` narrows to specific relation names; `include_views` (default true) decides whether " +
      "views and materialized views are included; `enum_style` picks the enum representation: " +
      "`union` (default) inlines `'active' | 'paused'` on the column, `enum` emits `export enum` " +
      "declarations and references them. Type mapping: int2/int4/float4/float8/oid -> number; " +
      "int8/numeric/money (precision beyond a JS number) and all text, temporal, network, bit and " +
      "binary types -> string (this server returns date/timestamp as raw text; bytea arrives as " +
      "the `\\x`-hex string); bool -> boolean; interval -> `{ years?, months?, days?, hours?, " +
      "minutes?, seconds?, milliseconds? }` and point/circle -> `{ x, y }` / `{ x, y, radius }` " +
      "(node-pg parses them into objects); json/jsonb -> unknown; arrays -> T[] where node-pg has " +
      "an array parser for the type (btree's built-ins, numeric[] as number[]), and `string` when " +
      "it does not -- a user enum array, a domain's array, a range array arrive as the raw " +
      "`{a,b}` literal; enums -> a union of quoted literals; range types -> string; any " +
      "other user-defined type -> unknown. Nullable columns -- and every view / materialized-view " +
      "column, since postgres does not record NOT NULL for views -- are typed `T | null`; " +
      "primary-key columns are never nullable. Column names that are not valid TypeScript " +
      "identifiers are emitted as quoted property names; interface names are PascalCased. At most " +
      `${MAX_RELATIONS} relations are rendered per call; when more match, the output is truncated ` +
      "and `_warnings` says so. The text reflects the database at call time -- regenerate after a " +
      "migration.",
    annotations: {
      title: "Generate TypeScript types from schema",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      schemas: z
        .array(identSchema)
        .min(1)
        .optional()
        .describe(
          "Schemas to generate types for (default ['public']). Pass ['*'] ('all' is accepted as an " +
            "alias) for every non-system schema: pg_catalog, information_schema, pg_toast and " +
            "pg_temp_* are excluded.",
        ),
      tables: z
        .array(identSchema)
        .min(1)
        .optional()
        .describe("Optional filter: only generate types for these relation names (tables and views)."),
      include_views: z
        .boolean()
        .default(true)
        .describe("If true (default), include views and materialized views, not just tables."),
      enum_style: z
        .enum(["union", "enum"])
        .default("union")
        .describe(
          "How enum-typed columns are represented: 'union' (default) inlines `'active' | 'paused'`; " +
            "'enum' emits named `export enum` declarations and references them.",
        ),
    }),
    outputSchema: z.object({
      typescript: z.string().describe("The generated TypeScript source text, ready to save as a .ts file."),
      schema_count: z.number().describe("Number of schemas that contributed at least one relation."),
      relation_count: z.number().describe("Number of relations (tables + views) rendered into interfaces."),
      _warnings: warningsField,
    }),
    handler: async (input: unknown) => {
      // Zod defaults re-applied for direct (non-MCP) callers -- see pg_list_tables.
      const {
        schemas: rawSchemas = ["public"],
        tables,
        include_views: includeViews = true,
        enum_style: enumStyle = "union",
      } = (input ?? {}) as {
        schemas?: string[];
        tables?: string[];
        include_views?: boolean;
        enum_style?: "union" | "enum";
      };

      // Normalize the wildcard the same way the pg_list_* tools do: '*' (and
      // its 'all' alias) becomes exactly ['*'], which the SQL predicate reads.
      const schemas = rawSchemas.some(isAllSchemas) ? [ALL_SCHEMAS] : rawSchemas;

      const res = await runInternal<ColumnRow>(COLUMNS_QUERY, [schemas, tables ?? null, includeViews]);
      if (!res.ok) return res;

      const warnings: string[] = [];
      // Defensive: a malformed row is dropped rather than crashing the tool or
      // emitting `undefined` into the generated text.
      const rows: ColumnRow[] = [];
      let droppedRows = 0;
      for (const raw of res.data ?? []) {
        const row = normalizeRow(raw);
        if (row === null) droppedRows += 1;
        else rows.push(row);
      }
      if (droppedRows > 0) {
        warnings.push(`ignored ${droppedRows} malformed catalog row(s) with no schema / relation name`);
      }

      // Distinct relations, in catalog order (the query orders by schema, name).
      const relationKeys: string[] = [];
      const seenKeys = new Set<string>();
      for (const row of rows) {
        const key = `${row.schema}\u0000${row.relation}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          relationKeys.push(key);
        }
      }

      let includedRows = rows;
      if (relationKeys.length > MAX_RELATIONS) {
        const kept = new Set(relationKeys.slice(0, MAX_RELATIONS));
        includedRows = rows.filter((row) => kept.has(`${row.schema}\u0000${row.relation}`));
        // The SQL caps the relation set at MAX_RELATIONS + 1, so when the
        // count IS that cap the true total is unknown -- say "more than" rather
        // than reporting the capped count as fact.
        const matched = relationKeys.length;
        const matchedLabel = matched === MAX_RELATIONS + 1 ? `more than ${MAX_RELATIONS}` : `at least ${matched}`;
        warnings.push(
          `output truncated: ${matchedLabel} relations matched, only the first ${MAX_RELATIONS} were ` +
            "rendered -- narrow the request with `schemas` or `tables`.",
        );
      }

      const typescript = generateTypeSource(includedRows, { enumStyle, includeHeader: true });
      const schemaCount = new Set(includedRows.map((r) => r.schema)).size;
      const relationCount = new Set(includedRows.map((r) => `${r.schema}\u0000${r.relation}`)).size;

      return {
        ok: true,
        data: {
          typescript,
          schema_count: schemaCount,
          relation_count: relationCount,
          ...(warnings.length > 0 ? { _warnings: warnings } : {}),
        },
      };
    },
  },
] as const;
