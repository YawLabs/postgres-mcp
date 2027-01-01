import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stubPoolQuery, useStubbedPool } from "../test-helpers/pool-stub.js";
import { generateTypeSource, typecodegenTools } from "./typecodegen.js";

// ─────────────────────────────────────────────────────────────────────────
// pg_generate_types WITHOUT a live DB.
//
// Same stubbed-pool pattern as src/tools/schemas.test.ts: pg_generate_types
// runs ONE catalog query through runInternal (the pool seam), so
// stubPoolQuery answers it with hand-built rows and the suite asserts on the
// TypeScript text the handler returns.
//
// The mapping table is exercised via generateTypeSource as well, driven
// directly with single-column rows, so every postgres type group has its own
// focused assertion rather than a wall-of-text check.
// ─────────────────────────────────────────────────────────────────────────

const generateTypes = typecodegenTools.find((t) => t.name === "pg_generate_types")!;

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

/** A well-formed catalog row with everything optional defaulted to the boring case. */
function col(overrides: Partial<ColumnRow> & { name: string }): ColumnRow {
  return {
    schema: "public",
    relation: "widgets",
    relkind: "r",
    ordinal: 1,
    not_null: false,
    has_default: false,
    is_primary_key: false,
    type_name: "text",
    type_type: "b",
    type_category: "S",
    type_schema: "pg_catalog",
    elem_name: null,
    elem_type: null,
    elem_schema: null,
    enum_labels: null,
    elem_labels: null,
    ...overrides,
  };
}

/** The single-column interface body line generateTypeSource emits (bare or quoted key). */
function singleColumnLine(overrides: Partial<ColumnRow> & { name: string }): string {
  const src = generateTypeSource([col(overrides)], { includeHeader: false });
  // Locate the line inside the interface body, whatever quoting the key got.
  // Stop at the interface's OWN closing `}` line -- an object type literal in
  // the property type (`{ x: number; y: number }`) carries a `}` of its own.
  const start = src.indexOf("export interface");
  assert.ok(start !== -1, `no interface in:\n${src}`);
  const body = src.slice(start).split("\n").slice(1);
  const end = body.findIndex((l) => l === "}");
  const lines = end === -1 ? body : body.slice(0, end);
  const line = lines.find((l) => l.startsWith("  ") && l.includes(": "));
  assert.ok(line, `no property line for ${overrides.name} in:\n${src}`);
  return line;
}

/**
 * The TS type expression for one column, with the trailing `;` and any comment
 * stripped. Only the FINAL `;` is removed: an object type literal
 * (`{ x: number; y: number }`) carries its own semicolons.
 */
function tsTypeOf(overrides: Partial<ColumnRow> & { name: string }): string {
  return singleColumnLine(overrides)
    .replace(/^\s+[^:]+:\s*/, "")
    .replace(/;\s*(\/\/.*)?$/, "");
}

type HandlerResponse = {
  ok: boolean;
  error?: string;
  data?: {
    typescript: string;
    schema_count: number;
    relation_count: number;
    _warnings?: string[];
  };
};

describe("pg_generate_types type mapping (no live DB)", () => {
  it("maps the small integer and float types to number", () => {
    for (const [type_name, category] of [
      ["int2", "N"],
      ["int4", "N"],
      ["float4", "N"],
      ["float8", "N"],
    ] as const) {
      assert.equal(tsTypeOf({ name: "v", type_name, type_category: category }), "number | null", type_name);
    }
  });

  it("maps int8 / numeric / money to string -- precision beyond a JS number", () => {
    for (const type_name of ["int8", "numeric", "money"]) {
      assert.equal(
        tsTypeOf({ name: "v", type_name, type_category: "N" }),
        "string | null",
        `${type_name} must not be number: it can exceed 2^53`,
      );
    }
  });

  it("maps bool to boolean", () => {
    assert.equal(tsTypeOf({ name: "v", type_name: "bool", type_category: "B" }), "boolean | null");
  });

  it("maps text, temporal, network, bit and binary types to string", () => {
    const stringTypes: Array<[string, string]> = [
      ["text", "S"],
      ["varchar", "S"],
      ["bpchar", "S"],
      ["char", "S"],
      ["name", "S"],
      ["citext", "S"],
      ["uuid", "U"],
      ["xml", "U"],
      ["date", "D"],
      ["timestamp", "D"],
      ["timestamptz", "D"],
      ["time", "D"],
      ["timetz", "D"],
      ["inet", "I"],
      ["cidr", "I"],
      ["macaddr", "U"],
      ["macaddr8", "U"],
      // bytea: mcp-wrapper's jsonReplacer turns the Buffer into the `\x`-hex
      // string postgres prints, which is what a tool caller receives.
      ["bytea", "U"],
      ["bit", "V"],
      ["varbit", "V"],
      ["tsvector", "U"],
      ["tsquery", "U"],
    ];
    for (const [type_name, type_category] of stringTypes) {
      assert.equal(tsTypeOf({ name: "v", type_name, type_category }), "string | null", type_name);
    }
  });

  it("maps interval to the postgres-interval object shape, not a string", () => {
    // Measured through runInternal: `'1 day 02:00:00'::interval` arrives as
    // `{ days: 1, hours: 2 }` (postgres-interval), whose keys exist only when
    // non-zero -- `'0'::interval` is `{}`.
    assert.equal(
      tsTypeOf({ name: "v", type_name: "interval", type_category: "T" }),
      "{ years?: number; months?: number; days?: number; hours?: number; minutes?: number; seconds?: number; milliseconds?: number } | null",
    );
  });

  it("maps point and circle to their parsed object shapes", () => {
    assert.equal(tsTypeOf({ name: "v", type_name: "point", type_category: "G" }), "{ x: number; y: number } | null");
    assert.equal(
      tsTypeOf({ name: "v", type_name: "circle", type_category: "G" }),
      "{ x: number; y: number; radius: number } | null",
    );
  });

  it("maps oid to number (pg-types parses it with parseInt)", () => {
    assert.equal(tsTypeOf({ name: "v", type_name: "oid", type_category: "N" }), "number | null");
  });

  it("maps json and jsonb to unknown (node-pg hands back parsed JS values)", () => {
    for (const type_name of ["json", "jsonb"]) {
      assert.equal(tsTypeOf({ name: "v", type_name, type_category: "U" }), "unknown | null", type_name);
    }
  });

  it("maps range types to string (their text literal), not unknown", () => {
    assert.equal(tsTypeOf({ name: "v", type_name: "int4range", type_type: "r", type_category: "R" }), "string | null");
  });

  it("maps the PARSED_ARRAY_ELEMENTS members through the per-element rule", () => {
    // Each row is a type whose array form pg-types DOES register a parser for,
    // so the column is `T[]` with T derived from the element type -- not the
    // raw-literal `string` an unparsed array gets.
    const parsed: Array<[string, string, string, string]> = [
      ["_date", "date", "b", "string"],
      ["_timestamp", "timestamp", "b", "string"],
      ["_json", "json", "b", "unknown"],
      ["_money", "money", "b", "string"],
      ["_cidr", "cidr", "b", "string"],
      ["_inet", "inet", "b", "string"],
      ["_uuid", "uuid", "b", "string"],
      ["_numrange", "numrange", "r", "string"],
      ["_point", "point", "b", "{ x: number; y: number }"],
      ["_float8", "float8", "b", "number"],
      ["_oid", "oid", "b", "number"],
      ["_bytea", "bytea", "b", "string"],
      ["_time", "time", "b", "string"],
      ["_timetz", "timetz", "b", "string"],
      ["_regproc", "regproc", "b", "unknown"],
    ];
    for (const [type_name, elem_name, elem_type, expected] of parsed) {
      assert.equal(
        tsTypeOf({
          name: "v",
          type_name,
          type_type: "b",
          type_category: "A",
          elem_name,
          elem_type,
          elem_schema: "pg_catalog",
        }),
        `${expected}[] | null`,
        type_name,
      );
    }
  });

  it("maps a multirange (typtype 'm', category not R) to string", () => {
    assert.equal(
      tsTypeOf({ name: "v", type_name: "int4multirange", type_type: "m", type_category: "B" }),
      "string | null",
    );
    assert.equal(
      tsTypeOf({ name: "v", type_name: "datemultirange", type_type: "m", type_category: "B" }),
      "string | null",
    );
  });

  it("maps an unknown user-defined type to unknown", () => {
    assert.equal(
      tsTypeOf({
        name: "v",
        type_name: "my_composite",
        type_type: "c",
        type_category: "C",
        type_schema: "public",
      }),
      "unknown | null",
    );
    // A pgvector-style extension type is a base type this mapping does not know.
    assert.equal(tsTypeOf({ name: "v", type_name: "vector", type_category: "U" }), "unknown | null");
  });

  it("maps arrays to T[] via the element type, for the types pg-types has an array parser for", () => {
    const arrays: Array<[string, string, string, string, string[] | null]> = [
      ["_int4", "int4", "b", "number", null],
      ["_int8", "int8", "b", "string", null],
      ["_text", "text", "b", "string", null],
      ["_timestamptz", "timestamptz", "b", "string", null],
      ["_jsonb", "jsonb", "b", "unknown", null],
      ["_bool", "bool", "b", "boolean", null],
      // node-pg's parseFloatArray parses `_numeric` (OID 1231), so numeric[]
      // is number[] even though a scalar numeric is a string.
      ["_numeric", "numeric", "b", "number", null],
      [
        "_interval",
        "interval",
        "b",
        "{ years?: number; months?: number; days?: number; hours?: number; minutes?: number; seconds?: number; milliseconds?: number }",
        null,
      ],
    ];
    for (const [type_name, elem_name, elem_type, expected, elem_labels] of arrays) {
      assert.equal(
        tsTypeOf({
          name: "v",
          type_name,
          type_type: "b",
          type_category: "A",
          elem_name,
          elem_type,
          elem_schema: "pg_catalog",
          elem_labels,
        }),
        `${expected}[] | null`,
        type_name,
      );
    }
  });

  it("types arrays with NO pg-types parser as string (the raw array literal)", () => {
    // Measured through runInternal on PG 19: `status[]` (`_status`) arrives as
    // the string `"{a,b}"`, a domain's array (`_posint`) as `"{1,2}"` and
    // `int4range[]` as `'{"[1,2)"}'` -- pg-types registers a parser for none of
    // them, so declaring `T[]` would be a lie.
    for (const [type_name, elem_name, elem_type, elem_labels] of [
      ["_status", "status", "e", ["a", "b"]],
      ["_posint", "int4", "b", null],
      ["_int4range", "int4range", "r", null],
    ] as Array<[string, string, string, string[] | null]>) {
      assert.equal(
        tsTypeOf({
          name: "v",
          type_name,
          type_type: "b",
          type_category: "A",
          elem_name,
          elem_type,
          elem_schema: "public",
          elem_labels,
        }),
        "string | null",
        type_name,
      );
    }
  });

  it("degrades an array row with no resolvable element to unknown[]", () => {
    // postgres has no true array-of-array type, but a malformed catalog row
    // (typelem unset) must still render a valid TS type rather than throw.
    assert.equal(
      tsTypeOf({ name: "v", type_name: "_int4", type_category: "A", elem_name: null, elem_type: null }),
      "unknown[] | null",
    );
  });

  it("maps an enum column to a union of quoted literals (default style)", () => {
    const t = tsTypeOf({
      name: "status",
      type_name: "mood",
      type_type: "e",
      type_category: "E",
      type_schema: "public",
      enum_labels: ["active", "paused"],
    });
    assert.equal(t, "'active' | 'paused' | null");
  });

  it("escapes single quotes and line terminators in enum labels", () => {
    const t = tsTypeOf({
      name: "status",
      type_name: "tricky",
      type_type: "e",
      type_category: "E",
      enum_labels: ["it's", 'say "hi"', "line\nbreak", "back\\slash"],
    });
    // `'it\'s'` -- the apostrophe escaped; embedded double quotes need no
    // escape inside a single-quoted TS literal; newline and backslash escaped.
    assert.equal(t, "'it\\'s' | 'say \"hi\"' | 'line\\nbreak' | 'back\\\\slash' | null");
    assert.ok(!t.includes("\n"), "a raw newline would break the TS literal");
  });

  it("maps an empty postgres enum to never rather than an invalid empty union", () => {
    const t = tsTypeOf({
      name: "status",
      type_name: "empty_enum",
      type_type: "e",
      type_category: "E",
      enum_labels: [],
    });
    assert.equal(t, "never | null");
  });
});

describe("pg_generate_types nullability and primary keys", () => {
  it("marks a nullable column `T | null` and a NOT NULL column bare T", () => {
    assert.equal(tsTypeOf({ name: "a", not_null: false }), "string | null");
    assert.equal(tsTypeOf({ name: "b", not_null: true }), "string");
  });

  it("never marks a primary-key column nullable, even when attnotnull reads false", () => {
    const line = singleColumnLine({ name: "id", type_name: "int4", type_category: "N", is_primary_key: true });
    assert.equal(line, "  id: number; // PK");
  });

  it("comments a defaulted column `has default`", () => {
    const line = singleColumnLine({ name: "created_at", type_name: "timestamptz", has_default: true });
    assert.equal(line, "  created_at: string | null; // has default");
  });

  it("combines PK and default marks in one comment", () => {
    const line = singleColumnLine({
      name: "id",
      type_name: "int4",
      type_category: "N",
      not_null: true,
      is_primary_key: true,
      has_default: true,
    });
    assert.equal(line, "  id: number; // PK, has default");
  });

  it("treats every view and materialized-view column as nullable whatever attnotnull says", () => {
    // Measured on PG 18: view columns always report attnotnull = false, and
    // postgres does not record NOT NULL for a view at all. Even a row that
    // claims not_null = true on a view is typed nullable.
    for (const relkind of ["v", "m"]) {
      assert.equal(tsTypeOf({ name: "a", relkind, not_null: true }), "string | null", relkind);
      assert.equal(tsTypeOf({ name: "a", relkind, not_null: false }), "string | null", relkind);
    }
    // A matched primary-key view column (impossible today, but the guard is
    // total) stays nullable too: a view has no PK in postgres.
    assert.equal(
      tsTypeOf({ name: "id", relkind: "v", type_name: "int4", type_category: "N", is_primary_key: true }),
      "number | null",
    );
  });

  it("honours attnotnull on tables, partitioned tables and foreign tables", () => {
    for (const relkind of ["r", "p", "f"]) {
      assert.equal(tsTypeOf({ name: "a", relkind, not_null: true }), "string", relkind);
      assert.equal(tsTypeOf({ name: "a", relkind, not_null: false }), "string | null", relkind);
    }
  });
});

describe("pg_generate_types identifiers and structure", () => {
  it("quotes column names that are not valid TS identifiers", () => {
    assert.equal(tsTypeOf({ name: "user id" }), "string | null");
    assert.match(singleColumnLine({ name: "user id" }), /^ {2}'user id': string \| null;$/);
    assert.match(singleColumnLine({ name: "weird-col" }), /^ {2}'weird-col': string \| null;$/);
    assert.match(singleColumnLine({ name: "1st" }), /^ {2}'1st': string \| null;$/);
  });

  it("escapes a single quote inside a quoted column name", () => {
    assert.equal(singleColumnLine({ name: "a'b" }), "  'a\\'b': string | null;");
  });

  it("leaves reserved words unquoted -- they are legal TS property names", () => {
    for (const name of ["default", "class", "interface", "return"]) {
      assert.match(singleColumnLine({ name }), new RegExp(`^  ${name}:`), name);
    }
  });

  it("keeps a double quote inside a quoted column name unescaped (single-quoted property key)", () => {
    // propertyKey emits single-quoted literals, so a `"` needs no escape and
    // stays readable.
    assert.equal(singleColumnLine({ name: 'col "x"' }), "  'col \"x\"': string | null;");
  });

  it("emits one interface per relation, in catalog order, with the relkind in the doc comment", () => {
    const rows = [
      col({ relation: "users", relkind: "r", name: "id", type_name: "int4", type_category: "N", is_primary_key: true }),
      col({ relation: "users", relkind: "r", name: "email" }),
      col({ relation: "user_counts", relkind: "v", name: "total", type_name: "int8", type_category: "N" }),
      col({ relation: "cached_counts", relkind: "m", name: "total", type_name: "int8", type_category: "N" }),
    ];
    const src = generateTypeSource(rows, { includeHeader: false });
    const order = ["UsersRow", "UserCountsRow", "CachedCountsRow"].map((n) => src.indexOf(`export interface ${n}`));
    assert.ok(
      order.every((i) => i >= 0),
      `missing interfaces in:\n${src}`,
    );
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
      "interfaces must keep catalog order",
    );
    assert.match(src, /\/\*\* table public\.users \*\//);
    assert.match(src, /\/\*\* view public\.user_counts \*\//);
    assert.match(src, /\/\*\* materialized view public\.cached_counts \*\//);
  });

  it("omits the schema prefix for a single-schema call and adds it when schemas span", () => {
    const single = generateTypeSource([col({ relation: "users", name: "id" })], { includeHeader: false });
    assert.match(single, /export interface UsersRow \{/);
    assert.ok(!single.includes("Public_UsersRow"));

    const multi = generateTypeSource(
      [
        col({ schema: "auth", relation: "users", name: "id" }),
        col({ schema: "billing", relation: "users", name: "id" }),
      ],
      { includeHeader: false },
    );
    assert.match(multi, /export interface Auth_UsersRow \{/);
    assert.match(multi, /export interface Billing_UsersRow \{/);
  });

  it("PascalCases awkward relation names into valid TS identifiers", () => {
    const src = generateTypeSource(
      [
        col({ relation: "user_post_counts", name: "n" }),
        col({ relation: "Odd Table", name: "n" }),
        col({ relation: "2024_stats", name: "n" }),
      ],
      { includeHeader: false },
    );
    assert.match(src, /export interface UserPostCountsRow \{/);
    assert.match(src, /export interface OddTableRow \{/);
    assert.match(
      src,
      /export interface T2024StatsRow \{/,
      "a leading digit must be prefixed to stay a valid identifier",
    );
  });

  it("uniques interface names that collide after PascalCasing", () => {
    const src = generateTypeSource([col({ relation: "a_b", name: "n" }), col({ relation: "aB", name: "n" })], {
      includeHeader: false,
    });
    const names = [...src.matchAll(/export interface (\w+) \{/g)].map((m) => m[1]);
    assert.equal(new Set(names).size, names.length, `duplicate interface names: ${names.join(", ")}`);
    assert.ok(names.includes("ABRow"));
    assert.ok(names.includes("ABRow_2"), names.join(","));
  });

  it("emits an empty interface for a zero-column table rather than dropping it", () => {
    // The catalog query LEFT JOINs pg_attribute and emits ONE placeholder row
    // with an empty column name for a zero-column relation (`CREATE TABLE z ()`,
    // measured present in pg_class on PG 19). The generator renders that as an
    // empty interface and never emits a phantom `''` property.
    const src = generateTypeSource([col({ relation: "z", name: "", type_name: "unknown", type_category: "X" })], {
      includeHeader: false,
    });
    assert.match(src, /export interface ZRow \{\}/);
    assert.ok(!src.includes("'':"), src);
    assert.match(src, /export interface Database \{/);

    // No rows at all (an empty schema) still yields no interfaces and no
    // stray Database block.
    assert.equal(generateTypeSource([], { includeHeader: false }).trim(), "");
  });

  it("escapes `*/` and newlines out of the doc comment so a hostile name cannot end it early", () => {
    // Measured: a relation named `evil*/ const pwn = 1; /*` emitted live
    // TypeScript outside the comment and the file failed tsc.
    const src = generateTypeSource([col({ relation: "evil*/ const pwn = 1; /*", name: "id" })], {
      includeHeader: false,
    });
    const docLine = src.split("\n").find((l) => l.startsWith("/**"));
    assert.ok(docLine, `no doc comment in:\n${src}`);
    assert.ok(!docLine.slice(3, -3).includes("*/"), `doc comment closed early: ${docLine}`);
    assert.ok(!/\*\//.test(src.slice(src.indexOf("/**") + 3, src.indexOf("*/", src.indexOf("/**") + 3))));
  });

  it("collapses a newline in a relation name to a space in the doc comment", () => {
    const src = generateTypeSource([col({ relation: "a\nb", name: "id" })], { includeHeader: false });
    const docLine = src.split("\n").find((l) => l.startsWith("/**"));
    assert.ok(docLine, `no doc comment in:\n${src}`);
    // A raw newline would break the `/** ... */` line into two, and the second
    // half would be a bare `b */` the compiler reads as code.
    assert.equal(docLine, "/** table public.a b */");
    assert.ok(!docLine.slice(3, -3).includes("\n"), docLine);
  });

  it("escapes a `*/` in the SCHEMA name too, not only the relation name", () => {
    const src = generateTypeSource([col({ schema: "evil*/x", relation: "t", name: "id" })], {
      includeHeader: false,
    });
    const docLine = src.split("\n").find((l) => l.startsWith("/**"));
    assert.ok(docLine, `no doc comment in:\n${src}`);
    assert.equal(docLine, "/** table evil* /x.t */");
    // The doc comment must close on its own line, not at the injected `*/`.
    assert.equal(docLine.indexOf("*/"), docLine.length - 2, `doc comment closed early: ${docLine}`);
  });

  it("falls back to TableRow when a name PascalCases to nothing, and uniques collisions", () => {
    // Two DIFFERENT relation names that both PascalCase to nothing: `___` and
    // `---`. Same-key relations would group into one interface, so the names
    // have to differ to exercise the collision.
    const src = generateTypeSource([col({ relation: "___", name: "n" }), col({ relation: "---", name: "n" })], {
      includeHeader: false,
    });
    const names = [...src.matchAll(/export interface (\w+) \{/g)].map((m) => m[1]);
    assert.ok(names.includes("TableRow"), names.join(", "));
    assert.ok(names.includes("TableRow_2"), names.join(", "));
    assert.equal(new Set(names).size, names.length, `duplicate interface names: ${names.join(", ")}`);
  });

  it("uniques a _3 chain when three relations collide after PascalCasing", () => {
    const src = generateTypeSource(
      [col({ relation: "a_b", name: "n" }), col({ relation: "aB", name: "n" }), col({ relation: "a-b", name: "n" })],
      { includeHeader: false },
    );
    const names = [...src.matchAll(/export interface (\w+) \{/g)].map((m) => m[1]);
    assert.ok(names.includes("ABRow"), names.join(", "));
    assert.ok(names.includes("ABRow_2"), names.join(", "));
    assert.ok(names.includes("ABRow_3"), names.join(", "));
    assert.equal(new Set(names).size, names.length, `duplicate interface names: ${names.join(", ")}`);
  });

  it("renders the Database interface mapping schema -> relation -> Row type", () => {
    const src = generateTypeSource(
      [
        col({ schema: "public", relation: "users", name: "id", type_name: "int4", type_category: "N" }),
        col({ schema: "public", relation: "user-post counts", name: "n" }),
        col({ schema: "auth", relation: "sessions", name: "id" }),
      ],
      { includeHeader: false },
    );
    assert.match(src, /export interface Database \{/);
    assert.match(src, / {2}public: \{/);
    assert.match(src, / {4}users: Public_UsersRow;/);
    assert.match(
      src,
      / {4}'user-post counts': Public_UserPostCountsRow;/,
      "a relation that is not a valid identifier is quoted",
    );
    assert.match(src, / {2}auth: \{/);
    assert.match(src, / {4}sessions: Auth_SessionsRow;/);
  });

  it("quotes a schema name that is not a valid TS identifier in the Database map", () => {
    const src = generateTypeSource([col({ schema: "my schema", relation: "t", name: "id" })], {
      includeHeader: false,
    });
    assert.match(src, / {2}'my schema': \{/);
  });

  it("includes the generated-by header by default and drops it when asked", () => {
    const withHeader = generateTypeSource([col({ name: "id" })]);
    assert.match(withHeader, /Generated by pg_generate_types/);
    const without = generateTypeSource([col({ name: "id" })], { includeHeader: false });
    assert.ok(!without.includes("Generated by"));
  });

  it("keeps columns in catalog order inside each interface", () => {
    const rows = ["z_first", "a_second", "m_third"].map((name, i) => col({ name, ordinal: i + 1 }));
    const src = generateTypeSource(rows, { includeHeader: false });
    const body = src.slice(src.indexOf("export interface WidgetsRow {"));
    const idx = ["z_first", "a_second", "m_third"].map((n) => body.indexOf(`${n}:`));
    assert.ok(idx.every((i) => i >= 0));
    assert.deepEqual(
      idx,
      [...idx].sort((a, b) => a - b),
      "column order must follow the catalog rowset",
    );
  });

  it("groups rows from interleaved input by (schema, relation) without splitting an interface", () => {
    const src = generateTypeSource(
      [col({ relation: "a", name: "x" }), col({ relation: "b", name: "y" }), col({ relation: "a", name: "z" })],
      { includeHeader: false },
    );
    const aBody = src.slice(
      src.indexOf("export interface ARow {"),
      src.indexOf("}", src.indexOf("export interface ARow {")),
    );
    assert.ok(aBody.includes("x:") && aBody.includes("z:"), `ARow must hold both columns:\n${src}`);
    assert.ok(!aBody.includes("y:"), "the b.y column must not leak into ARow");
  });
});

describe("pg_generate_types enum_style 'enum'", () => {
  it("emits an export enum per enum type and references it from the column", () => {
    const src = generateTypeSource(
      [
        col({
          name: "status",
          type_name: "mood",
          type_type: "e",
          type_category: "E",
          enum_labels: ["active", "paused"],
        }),
      ],
      { enumStyle: "enum", includeHeader: false },
    );
    assert.match(src, /export enum MoodEnum \{/);
    assert.match(src, / {2}active = 'active',/);
    assert.match(src, / {2}paused = 'paused',/);
    assert.match(src, / {2}status: MoodEnum \| null;/);
    // The enum declaration precedes the interface that uses it.
    assert.ok(src.indexOf("export enum MoodEnum") < src.indexOf("export interface WidgetsRow"));
  });

  it("types an enum array as string (node-pg has no array parser for a user enum) and declares no unused enum", () => {
    // Measured on PG 19: `status[]` arrives as the raw literal `"{a,b}"`.
    // The column is therefore `string`, and an enum referenced ONLY through an
    // array column earns no declaration -- `enum_style: "enum"` would otherwise
    // promise an `Enum[]` that nothing produces.
    const src = generateTypeSource(
      [
        col({
          name: "moods",
          type_name: "_mood",
          type_category: "A",
          elem_name: "mood",
          elem_type: "e",
          elem_schema: "public",
          elem_labels: ["active", "paused"],
        }),
      ],
      { enumStyle: "enum", includeHeader: false },
    );
    assert.match(src, / {2}moods: string \| null;/);
    assert.ok(!src.includes("export enum MoodEnum"), src);
  });

  it("sanitizes enum member names and escapes their values", () => {
    const src = generateTypeSource(
      [
        col({
          name: "s",
          type_name: "tricky",
          type_type: "e",
          type_category: "E",
          enum_labels: ["it's", "has space", "1st", "dup", "dup"],
        }),
      ],
      { enumStyle: "enum", includeHeader: false },
    );
    // Member names: apostrophe/space -> _, leading digit prefixed, a duplicate
    // label gets a unique member name. Values keep the real label text.
    assert.match(src, / {2}it_s = 'it\\'s',/);
    assert.match(src, / {2}has_space = 'has space',/);
    assert.match(src, / {2}_1st = '1st',/);
    assert.match(src, / {2}dup = 'dup',/);
    assert.match(src, / {2}dup_2 = 'dup',/);
  });

  it("maps a label that sanitizes to empty onto `_`, and uniques colliding members", () => {
    const src = generateTypeSource(
      [
        col({
          name: "s",
          type_name: "weird",
          type_type: "e",
          type_category: "E",
          enum_labels: ["-", " ", "a-b", "a b"],
        }),
      ],
      { enumStyle: "enum", includeHeader: false },
    );
    // '-' and ' ' both sanitize to the empty string -> the `_` fallback, and
    // the second one that lands there is uniqued to `__2` -- a duplicate member
    // name is a TS compile error, and so is a bare empty member.
    assert.match(src, /^ {2}_ = '-',$/m);
    assert.match(src, /^ {2}__2 = ' ',$/m);
    // 'a-b' and 'a b' both sanitize to `a_b`; the second gets a unique suffix.
    assert.match(src, /^ {2}a_b = 'a-b',$/m);
    assert.match(src, /^ {2}a_b_2 = 'a b',$/m);
  });

  it("emits a valid, empty enum block for an enum with no labels", () => {
    const src = generateTypeSource(
      [col({ name: "s", type_name: "nothing", type_type: "e", type_category: "E", enum_labels: [] })],
      { enumStyle: "enum", includeHeader: false },
    );
    assert.ok(src.includes("export enum NothingEnum {\n\n}"), `empty enum block malformed:\n${src}`);
    assert.match(src, /^ {2}s: NothingEnum \| null;$/m);
  });

  it("does not throw when enum_labels is null in enum style", () => {
    const src = generateTypeSource(
      [col({ name: "s", type_name: "nulllabels", type_type: "e", type_category: "E", enum_labels: null })],
      { enumStyle: "enum", includeHeader: false },
    );
    assert.ok(src.includes("export enum NulllabelsEnum {\n\n}"), `null labels should render empty:\n${src}`);
    assert.match(src, /^ {2}s: NulllabelsEnum \| null;$/m);
  });

  it("uniques same-named enums from two schemas", () => {
    const src = generateTypeSource(
      [
        col({
          schema: "a",
          relation: "t",
          name: "m",
          type_name: "mood",
          type_type: "e",
          type_category: "E",
          type_schema: "a",
          enum_labels: ["x"],
        }),
        col({
          schema: "b",
          relation: "t",
          name: "m",
          type_name: "mood",
          type_type: "e",
          type_category: "E",
          type_schema: "b",
          enum_labels: ["y"],
        }),
      ],
      { enumStyle: "enum", includeHeader: false },
    );
    const enums = [...src.matchAll(/export enum (\w+) \{/g)].map((m) => m[1]);
    assert.equal(enums.length, 2, `expected two enum declarations, got ${enums.join(", ")}`);
    assert.equal(new Set(enums).size, 2, `enum names collided: ${enums.join(", ")}`);
    // Each column must reference its OWN schema's enum.
    assert.match(src, / {2}m: (MoodEnum|MoodEnum_2) \| null;/);
  });

  it("declares an enum once even when several columns use it", () => {
    const row = (name: string) =>
      col({ name, type_name: "mood", type_type: "e", type_category: "E", enum_labels: ["a", "b"] });
    const src = generateTypeSource([row("one"), row("two")], { enumStyle: "enum", includeHeader: false });
    assert.equal([...src.matchAll(/export enum MoodEnum \{/g)].length, 1);
    assert.match(src, / {2}one: MoodEnum \| null;/);
    assert.match(src, / {2}two: MoodEnum \| null;/);
  });

  it("does not emit an enum block for the default union style", () => {
    const src = generateTypeSource(
      [col({ name: "s", type_name: "mood", type_type: "e", type_category: "E", enum_labels: ["a"] })],
      { includeHeader: false },
    );
    assert.ok(!src.includes("export enum"));
    assert.match(src, / {2}s: 'a' \| null;/);
  });
});

describe("pg_generate_types handler (stubbed pool, no live DB)", () => {
  useStubbedPool();

  /** Stub the pool so the single catalog query answers with `rows`. */
  function stubCatalog(rows: unknown[] | Error, seen?: Array<{ sql: string; params: unknown[] }>) {
    stubPoolQuery(async (sql, params) => {
      seen?.push({ sql, params });
      if (rows instanceof Error) throw rows;
      return { rows };
    });
  }

  it("issues exactly ONE catalog query for the whole call (no N+1)", async () => {
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    stubCatalog(
      [
        col({ relation: "a", name: "id", type_name: "int4", type_category: "N" }),
        col({ relation: "b", name: "id", type_name: "int4", type_category: "N" }),
      ],
      seen,
    );
    const res = (await generateTypes.handler({})) as HandlerResponse;
    assert.equal(res.ok, true, res.error);
    assert.equal(seen.length, 1, `expected one query, saw ${seen.length}`);
    // pg_class is the driving table now (LEFT JOIN pg_attribute), so a
    // zero-column table still appears.
    assert.match(seen[0]!.sql, /LEFT JOIN pg_catalog\.pg_attribute a/);
    // Defaults: schemas ['public'], no table filter, views included.
    assert.deepEqual(seen[0]!.params, [["public"], null, true]);
  });

  it("returns the generated typescript plus counts, with no _warnings on a clean result", async () => {
    stubCatalog([
      col({
        schema: "public",
        relation: "users",
        name: "id",
        type_name: "int4",
        type_category: "N",
        is_primary_key: true,
      }),
      col({
        schema: "public",
        relation: "posts",
        name: "id",
        type_name: "int4",
        type_category: "N",
        is_primary_key: true,
      }),
    ]);
    const res = (await generateTypes.handler({})) as HandlerResponse;
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(res.data?._warnings, undefined);
    assert.equal(res.data?.relation_count, 2);
    assert.equal(res.data?.schema_count, 1);
    assert.match(res.data?.typescript ?? "", /export interface UsersRow \{/);
    assert.match(res.data?.typescript ?? "", /export interface PostsRow \{/);
  });

  it("defaults schemas to ['public'] and passes the wildcard through as ['*']", async () => {
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    stubCatalog([], seen);
    await generateTypes.handler({});
    assert.deepEqual(seen[0]!.params[0], ["public"]);

    await generateTypes.handler({ schemas: ["*"] });
    assert.deepEqual(seen[1]!.params[0], ["*"]);

    // 'all' is accepted as an alias, like the pg_list_* tools.
    await generateTypes.handler({ schemas: ["all"] });
    assert.deepEqual(seen[2]!.params[0], ["*"]);

    // A wildcard mixed with a concrete name is still the wildcard.
    await generateTypes.handler({ schemas: ["public", "ALL"] });
    assert.deepEqual(seen[3]!.params[0], ["*"]);
  });

  it("passes the tables filter and include_views through as query parameters", async () => {
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    stubCatalog([], seen);
    await generateTypes.handler({ tables: ["users", "posts"], include_views: false });
    assert.deepEqual(seen[0]!.params, [["public"], ["users", "posts"], false]);
    await generateTypes.handler({ include_views: false });
    assert.deepEqual(seen[1]!.params, [["public"], null, false]);
  });

  it("returns an empty result cleanly when a schema has no relations", async () => {
    stubCatalog([]);
    const res = (await generateTypes.handler({ schemas: ["empty_schema"] })) as HandlerResponse;
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data?.relation_count, 0);
    assert.equal(res.data?.schema_count, 0);
    assert.deepEqual(res.data?._warnings, undefined);
    // The text is the header alone -- no interfaces, no Database block, no error.
    assert.ok(!res.data?.typescript?.includes("export interface"), res.data?.typescript);
    assert.match(res.data?.typescript ?? "", /Generated by pg_generate_types/);
  });

  it("surfaces a catalog query failure as the normal { ok: false, error }", async () => {
    stubCatalog(new Error("permission denied for table pg_attribute"));
    const res = (await generateTypes.handler({})) as HandlerResponse;
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /permission denied|pg_attribute/);
  });

  it("drops malformed metadata rows instead of crashing or emitting undefined", async () => {
    stubCatalog([
      null,
      "not an object",
      { schema: "public" }, // no relation / name
      { relation: "t" }, // no schema
      // A row carrying a wrong-shaped label array and non-boolean flags must
      // still render, degraded, rather than throw.
      {
        schema: "public",
        relation: "t",
        relkind: "r",
        ordinal: "not a number",
        name: "weird",
        not_null: "yes",
        has_default: 1,
        is_primary_key: 0,
        type_name: "int4",
        type_type: "b",
        type_category: "N",
        type_schema: "pg_catalog",
        elem_name: 42,
        elem_type: null,
        elem_schema: null,
        enum_labels: ["ok", 7, null],
        elem_labels: "not an array",
      },
    ]);
    const res = (await generateTypes.handler({})) as HandlerResponse;
    assert.equal(res.ok, true, res.error);
    assert.match(res.data?.typescript ?? "", /export interface TRow \{/);
    assert.match(res.data?.typescript ?? "", / {2}weird: number \| null;/);
    assert.equal(
      res.data?._warnings?.some((w) => /malformed catalog row/.test(w)),
      true,
      JSON.stringify(res.data?._warnings),
    );
    assert.ok(!(res.data?.typescript ?? "").includes("undefined"), "no `undefined` may leak into emitted TS");
  });

  it("treats a row whose type fields are missing as unknown rather than throwing", async () => {
    stubCatalog([{ schema: "public", relation: "t", name: "mystery" }]);
    const res = (await generateTypes.handler({})) as HandlerResponse;
    assert.equal(res.ok, true, res.error);
    assert.match(res.data?.typescript ?? "", / {2}mystery: unknown \| null;/);
  });

  it("reports truncation in _warnings when more than the relation cap matched", async () => {
    const rows: ColumnRow[] = [];
    for (let i = 0; i < 501; i++) {
      rows.push(
        col({ relation: `t_${String(i).padStart(3, "0")}`, name: "id", type_name: "int4", type_category: "N" }),
      );
    }
    stubCatalog(rows);
    const res = (await generateTypes.handler({})) as HandlerResponse;
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data?.relation_count, 500);
    assert.equal(res.data?._warnings?.length, 1, JSON.stringify(res.data?._warnings));
    assert.match(res.data?._warnings?.[0] ?? "", /truncated: more than 500 relations matched, only the first 500/);
    assert.match(res.data?._warnings?.[0] ?? "", /narrow the request/);
    assert.ok(
      !(res.data?.typescript ?? "").includes("export interface T_500Row"),
      "the 501st relation must be omitted",
    );
  });

  it("does not warn when the match count is exactly the cap", async () => {
    const rows: ColumnRow[] = [];
    for (let i = 0; i < 500; i++) {
      rows.push(
        col({ relation: `t_${String(i).padStart(3, "0")}`, name: "id", type_name: "int4", type_category: "N" }),
      );
    }
    stubCatalog(rows);
    const res = (await generateTypes.handler({})) as HandlerResponse;
    assert.equal(res.data?.relation_count, 500);
    assert.deepEqual(res.data?._warnings, undefined);
  });

  it("honours enum_style 'enum' end-to-end through the handler", async () => {
    stubCatalog([
      col({
        name: "status",
        relation: "orders",
        type_name: "order_status",
        type_type: "e",
        type_category: "E",
        enum_labels: ["new", "shipped"],
      }),
    ]);
    const res = (await generateTypes.handler({ enum_style: "enum" })) as HandlerResponse;
    assert.equal(res.ok, true, res.error);
    assert.match(res.data?.typescript ?? "", /export enum OrderStatusEnum \{/);
    assert.match(res.data?.typescript ?? "", / {2}status: OrderStatusEnum \| null;/);
  });

  it("includes views by default and can exclude them", async () => {
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    stubCatalog([col({ relation: "v1", relkind: "v", name: "id", type_name: "int4", type_category: "N" })], seen);
    const included = (await generateTypes.handler({})) as HandlerResponse;
    assert.equal(included.data?.relation_count, 1);
    assert.equal(seen[0]!.params[2], true);
    assert.match(seen[0]!.sql, /c\.relkind NOT IN \('v', 'm'\)/);

    stubCatalog([], seen);
    await generateTypes.handler({ include_views: false });
    assert.equal(seen[1]!.params[2], false);
  });

  it("applies the non-system-schema filter in SQL when the wildcard is used", async () => {
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    stubCatalog([], seen);
    await generateTypes.handler({ schemas: ["*"] });
    const sql = seen[0]!.sql;
    assert.match(sql, /pg_catalog/);
    assert.match(sql, /information_schema/);
    assert.match(sql, /pg_toast/);
    assert.match(sql, /pg_temp_/);
  });

  it("slices primary-key detection to the KEY columns, excluding INCLUDE columns", async () => {
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    stubCatalog([], seen);
    await generateTypes.handler({});
    assert.match(
      seen[0]!.sql,
      /a\.attnum = ANY\(i\.indkey\[0:i\.indnkeyatts - 1\]\)/,
      "PK detection must exclude INCLUDE columns, like pg_describe_table",
    );
  });

  it("keeps a row with a missing or non-string name as the empty placeholder, and drops only schema-less rows", async () => {
    stubCatalog([
      col({ relation: "w", name: "id", not_null: true, type_name: "int4", type_category: "N" }),
      // Same relation, same ordinal: a row whose `name` is missing entirely.
      {
        schema: "public",
        relation: "w",
        relkind: "r",
        ordinal: 2,
        type_name: "text",
        type_type: "b",
        type_category: "S",
      },
      // A row whose `name` is not a string at all.
      { ...col({ relation: "w", name: "x", ordinal: 3 }), name: 42 },
    ]);
    const res = (await generateTypes.handler({})) as HandlerResponse;
    assert.equal(res.ok, true, res.error);
    const ts = res.data?.typescript ?? "";
    // normalizeRow coerces a non-string name to "", which is the SAME empty
    // placeholder a zero-column relation carries -- the interface renders only
    // its real column and no phantom property appears.
    assert.match(ts, /export interface WRow \{\n {2}id: number;\n\}/, ts);
    assert.ok(!ts.includes("''"), `an empty name must not become a property:\n${ts}`);
    // None of these rows had a missing schema / relation, so nothing is
    // reported as malformed.
    assert.deepEqual(res.data?._warnings, undefined);
  });

  it("counts only rows with no schema / relation in the malformed-row warning", async () => {
    stubCatalog([
      null,
      "not an object",
      { schema: "public" }, // no relation
      { relation: "t" }, // no schema
      { schema: "", relation: "t" }, // empty schema
      { schema: "public", relation: "" }, // empty relation
      col({ relation: "ok", name: "id" }),
    ]);
    const res = (await generateTypes.handler({})) as HandlerResponse;
    assert.equal(res.ok, true, res.error);
    const warning = (res.data?._warnings ?? []).find((w) => /malformed catalog row/.test(w)) ?? "";
    assert.match(
      warning,
      /ignored 6 malformed catalog row\(s\)/,
      `expected exactly 6 dropped rows in: ${JSON.stringify(res.data?._warnings)}`,
    );
    assert.match(res.data?.typescript ?? "", /export interface OkRow \{/);
  });

  it("bounds the catalog query in SQL at MAX_RELATIONS + 1 (LIMIT 501)", async () => {
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    stubCatalog([], seen);
    await generateTypes.handler({});
    assert.match(seen[0]!.sql, /\bLIMIT 501\b/, "the catalog query must cap the relation set in SQL");
  });

  it("reports the omitted count and still truncates when more than 501 relations matched", async () => {
    const rows: ColumnRow[] = [];
    for (let i = 0; i < 700; i++) {
      rows.push(
        col({ relation: `t_${String(i).padStart(4, "0")}`, name: "id", type_name: "int4", type_category: "N" }),
      );
    }
    stubCatalog(rows);
    const res = (await generateTypes.handler({})) as HandlerResponse;
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data?.relation_count, 500);
    const warning = res.data?._warnings?.[0] ?? "";
    assert.match(warning, /at least 700 relations matched, only the first 500/);
    assert.match(warning, /narrow the request/, `missing the narrowing hint: ${warning}`);
    assert.ok(!(res.data?.typescript ?? "").includes("T_0650Row"), "relations past the cap must be omitted");
  });

  it("keeps generated columns' expressions out of has_default", async () => {
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    stubCatalog([], seen);
    await generateTypes.handler({});
    assert.match(seen[0]!.sql, /a\.atthasdef AND a\.attgenerated = ''/);
  });
});
