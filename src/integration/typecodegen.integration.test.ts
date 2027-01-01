// SERIALIZATION: see the note at the top of query.integration.test.ts. This
// file creates and drops its own scratch schema, so it must run serialized
// with the rest of the integration files.
//
// Live-server coverage for pg_generate_types: a scratch schema with a spread
// of column types, an enum, an enum array, a domain, a view, a materialized
// view and a primary key. Everything the catalog query resolves (type
// mapping, array elements, enum labels, nullability, PK flags) is asserted
// against the real text the tool returns.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { runInternal } from "../api.js";
import { typecodegenTools } from "../tools/typecodegen.js";
import { integrationEnabled } from "./fixtures.js";

const SCHEMA = "pgmcp_typecodegen_test";
const pgGenerateTypes = typecodegenTools.find((t) => t.name === "pg_generate_types");
if (!pgGenerateTypes) throw new Error("pg_generate_types must be defined");

type GenerateEnvelope = {
  ok: boolean;
  error?: string;
  data?: {
    typescript: string;
    schema_count: number;
    relation_count: number;
    _warnings?: string[];
  };
};

describe("integration: pg_generate_types", { skip: !integrationEnabled() }, () => {
  before(async () => {
    const dropped = await runInternal(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    assert.equal(dropped.ok, true, dropped.error);
    const created = await runInternal(`CREATE SCHEMA ${SCHEMA}`);
    assert.equal(created.ok, true, created.error);

    const statements = [
      `CREATE TYPE ${SCHEMA}.order_status AS ENUM ('new', 'shipped', 'it''s-done')`,
      `CREATE DOMAIN ${SCHEMA}.posint AS int4 CHECK (VALUE > 0)`,
      `CREATE TABLE ${SCHEMA}.orders (
         id serial PRIMARY KEY,
         status ${SCHEMA}.order_status NOT NULL,
         status_history ${SCHEMA}.order_status[],
         customer_id int4 NOT NULL,
         total numeric(12,2),
         big_id int8,
         paid boolean NOT NULL DEFAULT false,
         placed_on date NOT NULL,
         meta jsonb,
         raw_meta json,
         ip inet,
         blob bytea,
         tags text[],
         scores int4[],
         small smallint,
         ratio float8,
         quantity ${SCHEMA}.posint,
         label text,
         "weird col" text
       )`,
      `CREATE TABLE ${SCHEMA}.line_items (
         order_id int4 NOT NULL REFERENCES ${SCHEMA}.orders(id),
         line_no int4 NOT NULL,
         qty int4 NOT NULL,
         PRIMARY KEY (order_id, line_no)
       )`,
      `CREATE VIEW ${SCHEMA}.order_totals AS
         SELECT o.id, o.status, sum(li.qty) AS qty
         FROM ${SCHEMA}.orders o LEFT JOIN ${SCHEMA}.line_items li ON li.order_id = o.id
         GROUP BY o.id, o.status`,
      `CREATE MATERIALIZED VIEW ${SCHEMA}.order_status_counts AS
         SELECT status, count(*) AS n FROM ${SCHEMA}.orders GROUP BY status`,
    ];
    for (const sql of statements) {
      const res = await runInternal(sql);
      assert.equal(res.ok, true, `${sql}\n${res.error}`);
    }
  });

  after(async () => {
    await runInternal(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  });

  it("generates interfaces for the scratch schema's tables, views and matview", async () => {
    const res = (await pgGenerateTypes!.handler({ schemas: [SCHEMA] })) as GenerateEnvelope;
    assert.equal(res.ok, true, res.error);
    const ts = res.data?.typescript ?? "";

    // Three relations: orders (r), line_items (r), order_totals (v), and the
    // materialized view is included by default too -- 4 in all.
    assert.equal(res.data?.relation_count, 4, ts);
    assert.equal(res.data?.schema_count, 1);
    for (const name of ["OrdersRow", "LineItemsRow", "OrderTotalsRow", "OrderStatusCountsRow"]) {
      assert.ok(ts.includes(`export interface ${name} {`), `missing ${name} in:\n${ts}`);
    }
    assert.match(ts, /export interface Database \{/);
    assert.match(ts, new RegExp(`  ${SCHEMA}: \\{`));
  });

  it("maps the spread of column types correctly in the orders interface", async () => {
    const res = (await pgGenerateTypes!.handler({ schemas: [SCHEMA], tables: ["orders"] })) as GenerateEnvelope;
    assert.equal(res.ok, true, res.error);
    const ts = res.data?.typescript ?? "";
    assert.equal(res.data?.relation_count, 1, ts);

    // Literal expected body lines (each ends with `;` and optional `// ...`).
    const expectations: Array<[RegExp, string]> = [
      [/^ {2}id: number; \/\/ PK, has default$/m, "serial PK is number, non-null, PK + default"],
      [/^ {2}status: 'new' \| 'shipped' \| 'it\\'s-done';$/m, "enum is a nullable-quoted union, NOT NULL so no | null"],
      // Measured on PG 19: a user enum array has no pg-types array parser, so
      // it arrives as the raw literal string `"{new,shipped}"` -- string, not
      // `('new' | 'shipped')[]`.
      [/^ {2}status_history: string \| null;$/m, "enum array arrives as the raw literal -> string"],
      [/^ {2}customer_id: number;$/m, "NOT NULL int4 is bare number"],
      [/^ {2}total: string \| null;$/m, "numeric is string"],
      [/^ {2}big_id: string \| null;$/m, "int8 is string"],
      [/^ {2}paid: boolean; \/\/ has default$/m, "bool with default"],
      [/^ {2}placed_on: string;$/m, "date is string (raw text)"],
      [/^ {2}meta: unknown \| null;$/m, "jsonb is unknown"],
      [/^ {2}raw_meta: unknown \| null;$/m, "json is unknown"],
      [/^ {2}ip: string \| null;$/m, "inet is string"],
      [/^ {2}blob: string \| null;$/m, "bytea is string"],
      [/^ {2}tags: string\[\] \| null;$/m, "text[] is string[]"],
      [/^ {2}scores: number\[\] \| null;$/m, "int4[] is number[]"],
      [/^ {2}small: number \| null;$/m, "smallint is number"],
      [/^ {2}ratio: number \| null;$/m, "float8 is number"],
      [/^ {2}quantity: number \| null;$/m, "domain over int4 resolves to number"],
      [/^ {2}label: string \| null;$/m, "plain nullable text"],
      [/^ {2}'weird col': string \| null;$/m, "invalid identifier is quoted"],
    ];
    for (const [re, why] of expectations) {
      assert.match(ts, re, `${why}\n---\n${ts}`);
    }
  });

  it("marks only the KEY columns of a composite primary key, excluding nothing else", async () => {
    const res = (await pgGenerateTypes!.handler({ schemas: [SCHEMA], tables: ["line_items"] })) as GenerateEnvelope;
    assert.equal(res.ok, true, res.error);
    const ts = res.data?.typescript ?? "";
    assert.match(ts, /^ {2}order_id: number; \/\/ PK$/m, ts);
    assert.match(ts, /^ {2}line_no: number; \/\/ PK$/m, ts);
    assert.match(ts, /^ {2}qty: number;$/m, ts);
  });

  it("types every view and materialized-view column nullable, even the ones the table marks NOT NULL", async () => {
    const res = (await pgGenerateTypes!.handler({ schemas: [SCHEMA], tables: ["order_totals"] })) as GenerateEnvelope;
    assert.equal(res.ok, true, res.error);
    const ts = res.data?.typescript ?? "";
    // `id` and `status` are NOT NULL on the base table, but a view does not
    // record NOT NULL -- measured: pg_attribute.attnotnull is false for every
    // view column on PG 18.
    assert.match(ts, /^ {2}id: number \| null;$/m, ts);
    assert.match(ts, /^ {2}status: 'new' \| 'shipped' \| 'it\\'s-done' \| null;$/m, ts);
    assert.match(ts, /^ {2}qty: string \| null;$/m, "sum(int4) is int8 -> string");
  });

  it("excludes views when include_views is false", async () => {
    const res = (await pgGenerateTypes!.handler({
      schemas: [SCHEMA],
      include_views: false,
    })) as GenerateEnvelope;
    assert.equal(res.ok, true, res.error);
    const ts = res.data?.typescript ?? "";
    assert.equal(res.data?.relation_count, 2, ts);
    assert.ok(ts.includes("export interface OrdersRow {"), ts);
    assert.ok(ts.includes("export interface LineItemsRow {"), ts);
    assert.ok(!ts.includes("OrderTotalsRow"), ts);
    assert.ok(!ts.includes("OrderStatusCountsRow"), ts);
  });

  it("emits TS enums with enum_style 'enum', escaping a label's apostrophe", async () => {
    const res = (await pgGenerateTypes!.handler({
      schemas: [SCHEMA],
      tables: ["orders"],
      enum_style: "enum",
    })) as GenerateEnvelope;
    assert.equal(res.ok, true, res.error);
    const ts = res.data?.typescript ?? "";
    assert.match(ts, /export enum OrderStatusEnum \{/);
    assert.match(ts, /^ {2}new = 'new',$/m);
    assert.match(ts, /^ {2}shipped = 'shipped',$/m);
    assert.match(ts, /^ {2}it_s_done = 'it\\'s-done',$/m);
    assert.match(ts, /^ {2}status: OrderStatusEnum;$/m, ts);
    // The enum array column is `string` (no parser), so the enum is
    // referenced only by `status` and appears once -- no `OrderStatusEnum[]`.
    assert.match(ts, /^ {2}status_history: string \| null;$/m, ts);
    assert.ok(!ts.includes("OrderStatusEnum[]"), ts);
  });

  it("generates across every user schema with the '*' wildcard", async () => {
    const res = (await pgGenerateTypes!.handler({ schemas: ["*"] })) as GenerateEnvelope;
    assert.equal(res.ok, true, res.error);
    const ts = res.data?.typescript ?? "";
    // The scratch schema's tables appear (prefixed, since several schemas are
    // in play), and no system schema leaks in.
    assert.ok(ts.includes(`${toPascal(SCHEMA)}_OrdersRow`), ts.slice(0, 2000));
    assert.ok(!ts.includes("pg_catalog: {"), "pg_catalog must never be included");
    assert.ok(!ts.includes("information_schema: {"), "information_schema must never be included");
    assert.ok((res.data?.schema_count ?? 0) >= 1);
  });

  it("returns an empty, valid result for a schema with no relations (and for a missing one)", async () => {
    const res = (await pgGenerateTypes!.handler({ schemas: ["no_such_schema_xyz"] })) as GenerateEnvelope;
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data?.relation_count, 0);
    assert.equal(res.data?.schema_count, 0);
    assert.ok(!(res.data?.typescript ?? "").includes("export interface"));
  });

  it("filters to an unknown table name as an empty result rather than an error", async () => {
    const res = (await pgGenerateTypes!.handler({
      schemas: [SCHEMA],
      tables: ["no_such_table_xyz"],
    })) as GenerateEnvelope;
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data?.relation_count, 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Edge shapes in a second scratch schema: a zero-column table, a dropped
// column, a generated column, a composite PK with an INCLUDE column, two
// domains (over an enum, over an int array) and the postgres builtin arrays
// node-pg does register a parser for.
// ─────────────────────────────────────────────────────────────────────────

const SCHEMA_EDGE = "pgmcp_typecodegen_edge";

/** The body of one generated interface, up to its closing brace. */
function bodyOf(ts: string, interfaceName: string): string {
  const start = ts.indexOf(`export interface ${interfaceName} {`);
  assert.ok(start >= 0, `missing ${interfaceName} in:\n${ts}`);
  const end = ts.indexOf("\n}", start);
  return ts.slice(start, end === -1 ? undefined : end);
}

describe("integration: pg_generate_types edge shapes", { skip: !integrationEnabled() }, () => {
  before(async () => {
    await runInternal(`DROP SCHEMA IF EXISTS ${SCHEMA_EDGE} CASCADE`);
    try {
      const created = await runInternal(`CREATE SCHEMA ${SCHEMA_EDGE}`);
      assert.equal(created.ok, true, created.error);

      const statements = [
        `CREATE TYPE ${SCHEMA_EDGE}.status AS ENUM ('new', 'shipped')`,
        `CREATE DOMAIN ${SCHEMA_EDGE}.d_status AS ${SCHEMA_EDGE}.status`,
        `CREATE DOMAIN ${SCHEMA_EDGE}.d_intarr AS int4[]`,
        `CREATE TABLE ${SCHEMA_EDGE}.edge (
           a int4 NOT NULL,
           b int4,
           gone int4,
           doubled int4 GENERATED ALWAYS AS (a * 2) STORED,
           k1 int4 NOT NULL,
           k2 int4 NOT NULL,
           inc int4,
           st ${SCHEMA_EDGE}.d_status,
           ia ${SCHEMA_EDGE}.d_intarr,
           nums numeric[],
           bigs int8[],
           dates date[],
           ts timestamp[],
           jb jsonb[],
           PRIMARY KEY (k1, k2) INCLUDE (inc)
         )`,
        `ALTER TABLE ${SCHEMA_EDGE}.edge DROP COLUMN gone`,
        `CREATE TABLE ${SCHEMA_EDGE}.z ()`,
        `CREATE TABLE ${SCHEMA_EDGE}.emptied (x int4)`,
        `ALTER TABLE ${SCHEMA_EDGE}.emptied DROP COLUMN x`,
      ];
      for (const sql of statements) {
        const res = await runInternal(sql);
        assert.equal(res.ok, true, `${sql}\n${res.error}`);
      }
    } catch (err) {
      await runInternal(`DROP SCHEMA IF EXISTS ${SCHEMA_EDGE} CASCADE`);
      throw err;
    }
  });

  after(async () => {
    await runInternal(`DROP SCHEMA IF EXISTS ${SCHEMA_EDGE} CASCADE`);
  });

  async function typesForEdge(): Promise<string> {
    const res = (await pgGenerateTypes!.handler({ schemas: [SCHEMA_EDGE] })) as GenerateEnvelope;
    assert.equal(res.ok, true, res.error);
    return res.data?.typescript ?? "";
  }

  it("renders a live zero-column table as an empty interface", async () => {
    const ts = await typesForEdge();
    assert.match(ts, /export interface ZRow \{\}/, ts);
    // A table whose every column was dropped is the same shape.
    assert.match(ts, /export interface EmptiedRow \{\}/, ts);
    assert.ok(!ts.includes("''"), `no phantom empty property:\n${ts}`);
  });

  it("omits a dropped column and does not mark a generated column `has default`", async () => {
    const ts = await typesForEdge();
    const body = bodyOf(ts, "EdgeRow");
    assert.ok(!/\bgone\b/.test(body), `a dropped column must not appear:\n${body}`);
    // GENERATED ALWAYS AS (...) STORED sets attgenerated, which is not a
    // default the caller can supply -- no `// has default` mark.
    assert.match(body, /^ {2}doubled: number \| null;$/m, body);
    assert.ok(!body.includes("has default"), `generated column must not gain the mark:\n${body}`);
  });

  it("marks only the KEY columns of a composite PK with INCLUDE", async () => {
    const body = bodyOf(await typesForEdge(), "EdgeRow");
    assert.match(body, /^ {2}k1: number; \/\/ PK$/m, body);
    assert.match(body, /^ {2}k2: number; \/\/ PK$/m, body);
    assert.match(body, /^ {2}inc: number \| null;$/m, "the INCLUDE column is not part of the key");
  });

  it("resolves a domain over an enum and a domain over an int array", async () => {
    const body = bodyOf(await typesForEdge(), "EdgeRow");
    // The catalog query walks typbasetype, so a domain over an enum lands on
    // the enum's own labels rather than `unknown`.
    assert.match(body, /^ {2}st: 'new' \| 'shipped' \| null;$/m, body);
    // The typbasetype walk resolves the domain `d_intarr` to its base type
    // `int4[]` (`_int4`), which pg-types DOES register a parser for, so the
    // column is `number[]` -- the domain adds no wrapper of its own here.
    assert.match(body, /^ {2}ia: number\[\] \| null;$/m, body);
  });

  it("types the postgres builtin arrays node-pg parses, per the element rule", async () => {
    const body = bodyOf(await typesForEdge(), "EdgeRow");
    assert.match(body, /^ {2}nums: number\[\] \| null;$/m, "numeric[] is parsed as float array");
    assert.match(body, /^ {2}bigs: string\[\] \| null;$/m, "int8[] keeps int8's string");
    assert.match(body, /^ {2}dates: string\[\] \| null;$/m, "date[] via the raw text parser");
    assert.match(body, /^ {2}ts: string\[\] \| null;$/m, "timestamp[] via the raw text parser");
    assert.match(body, /^ {2}jb: unknown\[\] \| null;$/m, "jsonb[] parses into unknown");
  });
});

/** pascalCase mirror of the tool's own naming, only for the wildcard assertion. */
function toPascal(name: string): string {
  return name
    .split(/[^A-Za-z0-9$]+/)
    .filter((p) => p.length > 0)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join("");
}
