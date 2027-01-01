import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stubClient, stubConnect, stubPoolQuery, useStubbedPool } from "../test-helpers/pool-stub.js";
import { schemaTools } from "./schemas.js";

// ─────────────────────────────────────────────────────────────────────────
// pg_list_* wildcard schemas + name pattern, and the pg_describe_table
// additions (triggers / RLS / invalid indexes / storage), with NO live DB.
//
// Same stubbed-connect pattern as schemas.test.ts: the list tools go through
// runInternal (so the POOL query seam is stubbed), pg_describe_table goes
// through withSharedClient (the CONNECT seam) plus the version probe on the
// pool. Every assertion is on the SQL text the handler emits -- a stub that
// answers happily cannot reproduce a 42703, so the statement is the only
// thing worth checking.
// ─────────────────────────────────────────────────────────────────────────

const pgListTables = schemaTools.find((t) => t.name === "pg_list_tables")!;
const pgListViews = schemaTools.find((t) => t.name === "pg_list_views")!;
const pgListFunctions = schemaTools.find((t) => t.name === "pg_list_functions")!;
const pgDescribeTable = schemaTools.find((t) => t.name === "pg_describe_table")!;

/** The name filter + schema predicate every list tool shares. */
const USER_SCHEMA_FILTER =
  "n.nspname NOT IN ('pg_catalog', 'information_schema') " +
  "AND n.nspname NOT LIKE 'pg_toast%' " +
  "AND n.nspname NOT LIKE 'pg_temp_%'";

describe("pg_list_* schema wildcard and name pattern (stubbed pool, no live DB)", () => {
  useStubbedPool();

  async function capture(tool: (typeof schemaTools)[number], input: unknown) {
    let sql = "";
    let params: unknown[] = [];
    stubPoolQuery(async (text, p) => {
      sql = text;
      params = p;
      return { rows: [] };
    });
    const res = (await tool.handler(input as never)) as { ok: boolean; error?: string };
    assert.equal(res.ok, true, `expected ok, got error: ${res.error}`);
    return { sql, params };
  }

  for (const [name, tool] of [
    ["pg_list_tables", pgListTables],
    ["pg_list_views", pgListViews],
    ["pg_list_functions", pgListFunctions],
  ] as const) {
    it(`${name}: a plain schema binds by equality and never reaches the wildcard branch`, async () => {
      const { sql, params } = await capture(tool, { schema: "sales" });
      assert.deepEqual(params[0], "sales");
      // The predicate is one statement with the wildcard branch gated on $1,
      // so an explicit schema must not have been normalized into '*'.
      assert.match(sql, /\(\$1 = '\*' AND /);
      assert.match(sql, /OR n\.nspname = \$1\)/);
    });

    for (const wildcard of ["*", "all", "ALL"]) {
      it(`${name}: schema '${wildcard}' requests every non-system schema`, async () => {
        const { sql, params } = await capture(tool, { schema: wildcard });
        // Normalized to the canonical '*' before it is bound -- the SQL branch
        // compares against the literal, so an un-normalized 'all' would match
        // nothing at all.
        assert.equal(params[0], "*", `'${wildcard}' should normalize to the canonical wildcard`);
        assert.match(sql, /\(\$1 = '\*' AND /);
        assert.ok(sql.includes(USER_SCHEMA_FILTER), `wildcard branch must reuse userSchemaFilter:\n${sql}`);
        assert.doesNotMatch(sql, /NOT LIKE 'pg_%'/, "the '_' wildcard spelling excludes user schemas like pgagent");
      });
    }

    it(`${name}: omitted schema still defaults to 'public' (backward compatible)`, async () => {
      const { sql, params } = await capture(tool, {});
      assert.equal(params[0], "public");
      assert.match(sql, /OR n\.nspname = \$1\)/);
    });

    it(`${name}: pattern is bound as an ILIKE parameter, defaulting to '%'`, async () => {
      // pg_list_tables binds ($1 schema, $2 limit, $3 offset, $4 pattern);
      // the other two have no offset, so their pattern is $3.
      const patternParam = name === "pg_list_tables" ? "$4" : "$3";
      const patternIndex = name === "pg_list_tables" ? 3 : 2;
      const { sql, params } = await capture(tool, {});
      assert.ok(sql.includes(`ILIKE ${patternParam}`), `expected ILIKE ${patternParam} in:\n${sql}`);
      assert.equal(params[patternIndex], "%");
      const explicit = await capture(tool, { pattern: "%user%" });
      assert.equal(explicit.params[patternIndex], "%user%");
    });

    it(`${name}: rows carry the schema name, and the outputSchema accepts it`, async () => {
      const row =
        name === "pg_list_views"
          ? { schema: "sales", name: "v", type: "view", definition: "SELECT 1" }
          : name === "pg_list_functions"
            ? {
                schema: "sales",
                name: "f",
                arguments: "",
                return_type: "bigint",
                kind: "function",
                language: "sql",
              }
            : { schema: "sales", name: "t", type: "table", estimated_rows: 5 };
      stubPoolQuery(async () => ({ rows: [row] }));
      const res = (await tool.handler({ schema: "*" } as never)) as {
        ok: boolean;
        data?: { rows: Record<string, unknown>[]; truncated?: boolean };
      };
      assert.equal(res.ok, true);
      assert.equal(res.data?.rows[0]?.schema, "sales");
      const parsed = tool.outputSchema.safeParse(res.data);
      assert.equal(parsed.success, true, `outputSchema rejected the response: ${JSON.stringify(parsed.error?.issues)}`);
    });

    it(`${name}: sets truncated: true only when the query returns limit + 1 rows`, async () => {
      const row =
        name === "pg_list_views"
          ? { schema: "sales", name: "v", type: "view", definition: "SELECT 1" }
          : name === "pg_list_functions"
            ? { schema: "sales", name: "f", arguments: "", return_type: "bigint", kind: "function", language: "sql" }
            : { schema: "sales", name: "t", type: "table", estimated_rows: 5 };
      stubPoolQuery(async () => ({ rows: [row, row, row] }));
      const cap = (await tool.handler({ schema: "*", limit: 2 } as never)) as {
        ok: boolean;
        data?: { rows: unknown[]; truncated?: boolean };
      };
      assert.equal(cap.ok, true);
      assert.equal(cap.data?.truncated, true);
      assert.equal(cap.data?.rows.length, 2, "the response must carry exactly `limit` rows");

      stubPoolQuery(async () => ({ rows: [row, row] }));
      const full = (await tool.handler({ schema: "*", limit: 2 } as never)) as {
        ok: boolean;
        data?: { rows: unknown[]; truncated?: boolean };
      };
      assert.equal(full.ok, true);
      assert.equal("truncated" in (full.data ?? {}), false, "a listing exactly on the cap is not truncated");
      assert.equal(full.data?.rows.length, 2);
      assert.equal(tool.outputSchema.safeParse(full.data).success, true);
    });
  }

  it("pg_list_tables: orders by schema then name so a wildcard listing is grouped", async () => {
    const { sql } = await capture(pgListTables, { schema: "*" });
    assert.match(sql, /ORDER BY n\.nspname, c\.relname/);
  });

  it("pg_list_tables: a pattern narrows to matching relations", async () => {
    stubPoolQuery(async () => ({ rows: [{ schema: "public", name: "users", type: "table", estimated_rows: 1 }] }));
    const res = (await pgListTables.handler({ pattern: "user%" } as never)) as {
      ok: boolean;
      data?: { rows: unknown[] };
    };
    assert.equal(res.ok, true);
    assert.equal(res.data?.rows.length, 1);
  });

  // ── includeViews: the relkind set is a SQL literal, not a row filter ───

  it("pg_list_tables: includeViews omitted or false selects only ('r', 'f', 'p')", async () => {
    const omitted = await capture(pgListTables, {});
    assert.match(omitted.sql, /AND c\.relkind IN \('r', 'f', 'p'\)/);
    assert.doesNotMatch(omitted.sql, /c\.relkind IN \('r', 'v', 'm', 'f', 'p'\)/);

    const explicitFalse = await capture(pgListTables, { includeViews: false });
    assert.match(explicitFalse.sql, /AND c\.relkind IN \('r', 'f', 'p'\)/);
    assert.doesNotMatch(explicitFalse.sql, /c\.relkind IN \('r', 'v', 'm', 'f', 'p'\)/);
  });

  it("pg_list_tables: includeViews true selects ('r', 'v', 'm', 'f', 'p')", async () => {
    const { sql } = await capture(pgListTables, { includeViews: true });
    assert.match(sql, /AND c\.relkind IN \('r', 'v', 'm', 'f', 'p'\)/);
  });

  // ── truncated is MEASURED: the bound is limit + 1, never limit ─────────

  for (const [name, tool] of [
    ["pg_list_tables", pgListTables],
    ["pg_list_views", pgListViews],
    ["pg_list_functions", pgListFunctions],
  ] as const) {
    it(`${name}: binds limit + 1 as the SQL LIMIT so truncation is measurable`, async () => {
      const { params } = await capture(tool, { limit: 7 });
      // pg_list_tables binds ($1 schema, $2 limit, $3 offset, $4 pattern);
      // views/functions have no offset, so limit is still $2.
      assert.equal(params[1], 8, `${name} must ask for limit + 1 rows`);
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────
// pg_describe_table additions.
// ─────────────────────────────────────────────────────────────────────────

type DescribeQuery =
  | "kind"
  | "columns"
  | "primaryKey"
  | "foreignKeys"
  | "indexes"
  | "constraints"
  | "referencedBy"
  | "partitionParent"
  | "partitionChildren"
  | "triggers"
  | "policies"
  | "storage"
  | "unknown";

/** Mirrors schemas.test.ts:categorize -- same keys, same ordering. */
function categorize(sql: string): DescribeQuery {
  if (sql.includes("a.attgenerated")) return "columns";
  if (sql.includes("pg_get_indexdef")) return "indexes";
  if (sql.includes("pg_get_constraintdef")) return "constraints";
  if (sql.includes("i.indisprimary")) return "primaryKey";
  if (sql.includes("AS referenced_columns")) return "referencedBy";
  if (sql.includes("AS foreign_table")) return "foreignKeys";
  if (sql.includes("relpartbound")) return "partitionChildren";
  if (sql.includes("child.relispartition")) return "partitionParent";
  if (sql.includes("pg_get_triggerdef")) return "triggers";
  if (sql.includes("pg_catalog.pg_policies")) return "policies";
  if (sql.includes("pg_total_relation_size")) return "storage";
  if (sql.includes("CASE c.relkind")) return "kind";
  return "unknown";
}

const ID_COLUMN = {
  name: "id",
  type: "integer",
  nullable: false,
  default_value: null,
  generation_expression: null,
  generated: null,
  identity: "always",
  ordinal_position: 1,
  comment: null,
};

function defaultRows(sql: string): Record<string, unknown>[] {
  switch (categorize(sql)) {
    case "kind":
      return [{ kind: "table", comment: null }];
    case "columns":
      return [ID_COLUMN];
    case "primaryKey":
      return [{ column_name: "id" }];
    case "storage":
      return [
        {
          rls_enabled: false,
          rls_forced: false,
          estimated_rows: 42,
          total_size_bytes: "16384",
          relation_size_bytes: "8192",
        },
      ];
    default:
      return [];
  }
}

interface DescribeData {
  kind: string;
  indexes: { name: string; valid: boolean; ready: boolean }[];
  invalid_indexes: string[];
  triggers: { name: string; definition: string; enabled: string }[];
  rls_enabled: boolean;
  rls_forced: boolean;
  policies: {
    name: string;
    permissive: string;
    roles: string[];
    cmd: string;
    qual: string | null;
    with_check: string | null;
  }[];
  estimated_rows: number | null;
  total_size_bytes: string | null;
  relation_size_bytes: string | null;
  _warnings?: string[];
}

describe("pg_describe_table triggers / RLS / invalid indexes / storage (stubbed connect)", () => {
  let seen: { sql: string; params: unknown[] }[] = [];

  function installStub(
    overrides: Partial<Record<DescribeQuery, Record<string, unknown>[] | Error>> = {},
    versionNum = 180_000,
  ) {
    seen = [];
    stubPoolQuery(async (text) => ({
      rows: text.includes("server_version_num") ? [{ v: String(versionNum) }] : [],
    }));
    const client = stubClient(async (sql: string, params: unknown[] = []) => {
      seen.push({ sql, params });
      const override = overrides[categorize(sql)];
      if (override instanceof Error) throw override;
      return { rows: override ?? defaultRows(sql) };
    });
    stubConnect(() => client);
  }

  function sqlFor(category: DescribeQuery): string {
    return seen.find((q) => categorize(q.sql) === category)?.sql ?? "";
  }

  async function describe(): Promise<DescribeData> {
    const res = (await pgDescribeTable.handler({ schema: "public", table: "t" })) as {
      ok: boolean;
      data?: DescribeData;
      error?: string;
    };
    assert.equal(res.ok, true, `expected ok, got error: ${res.error}`);
    assert.ok(res.data, "expected data");
    return res.data;
  }

  useStubbedPool();

  // ── indexes: valid / ready / invalid_indexes ───────────────────────────

  it("indexes report valid and ready from pg_index", async () => {
    installStub({
      indexes: [
        {
          name: "t_pkey",
          definition: "CREATE UNIQUE INDEX t_pkey ON t USING btree (id)",
          is_unique: true,
          is_primary: true,
          valid: true,
          ready: true,
        },
      ],
    });
    await describe();
    const sql = sqlFor("indexes");
    assert.match(sql, /ix\.indisvalid AS valid/);
    assert.match(sql, /ix\.indisready AS ready/);
    const data = await describe();
    assert.equal(data.indexes[0]?.valid, true);
    assert.equal(data.indexes[0]?.ready, true);
    assert.deepEqual(data.invalid_indexes, []);
  });

  it("an invalid index is flagged, named in invalid_indexes, and warned about", async () => {
    installStub({
      indexes: [
        { name: "t_pkey", definition: "...", is_unique: true, is_primary: true, valid: true, ready: true },
        {
          name: "t_bad_idx",
          definition: "CREATE UNIQUE INDEX t_bad_idx ON t USING btree (v)",
          is_unique: true,
          is_primary: false,
          valid: false,
          ready: false,
        },
      ],
    });
    const data = await describe();
    const bad = data.indexes.find((i) => i.name === "t_bad_idx");
    assert.equal(bad?.valid, false);
    assert.deepEqual(data.invalid_indexes, ["t_bad_idx"]);
    const warning = (data._warnings ?? []).find((w) => w.includes("t_bad_idx")) ?? "";
    assert.match(warning, /invalid and ignored by the planner/);
    // The valid sibling must not be swept in with it.
    assert.ok(!(data._warnings ?? []).some((w) => w.includes("t_pkey")));
  });

  it("every invalid index is named in invalid_indexes and in ONE warning, and none when none are invalid", async () => {
    installStub({
      indexes: [
        { name: "a_idx", definition: "...", is_unique: false, is_primary: false, valid: false, ready: false },
        { name: "b_idx", definition: "...", is_unique: false, is_primary: false, valid: false, ready: false },
      ],
    });
    const data = await describe();
    assert.deepEqual(data.invalid_indexes, ["a_idx", "b_idx"]);
    const warnings = (data._warnings ?? []).filter((w) => /invalid and ignored by the planner/.test(w));
    assert.equal(warnings.length, 1, `expected one aggregated warning, got ${JSON.stringify(data._warnings)}`);
    assert.match(warnings[0]!, /a_idx, b_idx/);
  });

  it("estimated_rows is null when the storage stub returns null, with no storage warning", async () => {
    installStub({
      storage: [
        {
          rls_enabled: false,
          rls_forced: false,
          estimated_rows: null,
          total_size_bytes: "8192",
          relation_size_bytes: "8192",
        },
      ],
    });
    const data = await describe();
    assert.equal(data.estimated_rows, null);
    const storageWarning = (data._warnings ?? []).filter((w) => w.includes("storage/row-security fetch failed"));
    assert.equal(storageWarning.length, 0, `a null estimate is not a failed fetch: ${JSON.stringify(data._warnings)}`);
  });

  it("an index fetch failure leaves invalid_indexes empty and warns", async () => {
    installStub({ indexes: new Error("boom") });
    const data = await describe();
    assert.deepEqual(data.invalid_indexes, []);
    assert.match((data._warnings ?? []).join("\n"), /indexes fetch failed: boom/);
  });

  // ── triggers ───────────────────────────────────────────────────────────

  it("triggers query excludes internal triggers and maps tgenabled to a word", async () => {
    installStub({
      triggers: [
        {
          name: "t_audit",
          definition: "CREATE TRIGGER t_audit BEFORE INSERT ON public.t FOR EACH ROW EXECUTE FUNCTION audit()",
          enabled: "disabled",
        },
      ],
    });
    const data = await describe();
    const sql = sqlFor("triggers");
    assert.match(sql, /NOT t\.tgisinternal/);
    assert.match(sql, /pg_catalog\.pg_get_triggerdef\(t\.oid\) AS definition/);
    assert.match(sql, /WHEN 'O' THEN 'origin'/);
    assert.match(sql, /WHEN 'D' THEN 'disabled'/);
    assert.match(sql, /WHEN 'R' THEN 'replica'/);
    assert.match(sql, /WHEN 'A' THEN 'always'/);
    assert.deepEqual(data.triggers, [
      {
        name: "t_audit",
        definition: "CREATE TRIGGER t_audit BEFORE INSERT ON public.t FOR EACH ROW EXECUTE FUNCTION audit()",
        enabled: "disabled",
      },
    ]);
  });

  it("a trigger fetch failure leaves triggers empty and warns", async () => {
    installStub({ triggers: new Error("permission denied") });
    const data = await describe();
    assert.deepEqual(data.triggers, []);
    assert.match((data._warnings ?? []).join("\n"), /triggers fetch failed: permission denied/);
  });

  // ── row level security ─────────────────────────────────────────────────

  it("policies map from pg_policies, with roles cast to text[] and nullable expressions", async () => {
    installStub({
      storage: [
        {
          rls_enabled: true,
          rls_forced: true,
          estimated_rows: 42,
          total_size_bytes: "16384",
          relation_size_bytes: "8192",
        },
      ],
      policies: [
        {
          name: "p_sel",
          permissive: "PERMISSIVE",
          roles: ["public"],
          cmd: "SELECT",
          qual: "(v <> 'x'::text)",
          with_check: null,
        },
        {
          name: "p_ins",
          permissive: "RESTRICTIVE",
          roles: ["postgres"],
          cmd: "INSERT",
          qual: null,
          with_check: "true",
        },
      ],
    });
    const data = await describe();
    const sql = sqlFor("policies");
    assert.match(sql, /p\.roles::text\[\] AS roles/);
    assert.match(sql, /FROM pg_catalog\.pg_policies p/);
    assert.equal(data.rls_enabled, true);
    assert.equal(data.rls_forced, true);
    assert.deepEqual(data.policies, [
      {
        name: "p_sel",
        permissive: "PERMISSIVE",
        roles: ["public"],
        cmd: "SELECT",
        qual: "(v <> 'x'::text)",
        with_check: null,
      },
      { name: "p_ins", permissive: "RESTRICTIVE", roles: ["postgres"], cmd: "INSERT", qual: null, with_check: "true" },
    ]);
  });

  it("rls flags default to false and policies to [] when the storage/policy fetch fails", async () => {
    installStub({ storage: new Error("boom"), policies: new Error("boom") });
    const data = await describe();
    assert.equal(data.rls_enabled, false);
    assert.equal(data.rls_forced, false);
    assert.deepEqual(data.policies, []);
    assert.equal(data.estimated_rows, null);
    assert.equal(data.total_size_bytes, null);
    const warnings = (data._warnings ?? []).join("\n");
    assert.match(warnings, /policies fetch failed: boom/);
    assert.match(warnings, /storage\/row-security fetch failed: boom/);
  });

  // ── row estimate + sizes ───────────────────────────────────────────────

  it("storage query reports estimated_rows and sizes as decimal strings", async () => {
    installStub();
    const data = await describe();
    const sql = sqlFor("storage");
    assert.match(sql, /NULLIF\(round\(c\.reltuples\), -1\)::float8 AS estimated_rows/);
    assert.match(sql, /pg_catalog\.pg_total_relation_size\(c\.oid\)::text/);
    assert.match(sql, /pg_catalog\.pg_relation_size\(c\.oid\)::text/);
    assert.equal(data.estimated_rows, 42);
    assert.equal(data.total_size_bytes, "16384");
    assert.equal(data.relation_size_bytes, "8192");
  });

  it("a foreign table: sizes are null and the size functions are gated by relkind", async () => {
    installStub({
      kind: [{ kind: "foreign_table", comment: null }],
      storage: [
        {
          rls_enabled: false,
          rls_forced: false,
          estimated_rows: null,
          total_size_bytes: null,
          relation_size_bytes: null,
        },
      ],
    });
    const data = await describe();
    const sql = sqlFor("storage");
    // The size functions are wrapped in a relkind CASE: calling them outright
    // on a foreign table whose FDW does not implement the callbacks is a hard
    // error that would take the whole describe down with it.
    assert.match(sql, /WHEN c\.relkind IN \('r', 'm'\) THEN pg_catalog\.pg_total_relation_size\(c\.oid\)::text/);
    assert.doesNotMatch(sql, /WHEN c\.relkind NOT IN/);
    assert.equal(data.total_size_bytes, null);
    assert.equal(data.relation_size_bytes, null);
    assert.equal(data.estimated_rows, null);
    // No warning: a null size on a foreign table is the expected answer, not
    // a failed fetch.
    assert.equal(data._warnings, undefined, `unexpected warnings: ${JSON.stringify(data._warnings)}`);
  });

  it("a partitioned parent: sizes sum over the partition tree instead of reporting the parent's 0", async () => {
    installStub({
      kind: [{ kind: "partitioned_table", comment: null }],
      storage: [
        {
          rls_enabled: false,
          rls_forced: false,
          estimated_rows: null,
          total_size_bytes: "98304",
          relation_size_bytes: "73728",
        },
      ],
    });
    const data = await describe();
    const sql = sqlFor("storage");
    assert.match(sql, /WHEN c\.relkind = 'p' THEN \(/);
    assert.match(sql, /FROM pg_catalog\.pg_partition_tree\(c\.oid\) t/);
    assert.match(sql, /WHERE tc\.relkind IN \('r', 'm'\)/);
    assert.equal(data.total_size_bytes, "98304");
    assert.equal(data.relation_size_bytes, "73728");
  });

  // ── shape / wiring ─────────────────────────────────────────────────────

  it("the response passes the tool's own outputSchema, with no _warnings on a clean fetch", async () => {
    installStub({
      triggers: [{ name: "t_audit", definition: "CREATE TRIGGER ...", enabled: "origin" }],
      indexes: [{ name: "t_pkey", definition: "...", is_unique: true, is_primary: true, valid: true, ready: true }],
    });
    const data = await describe();
    assert.equal(data._warnings, undefined);
    const parsed = pgDescribeTable.outputSchema.safeParse({
      ...data,
      schema: "public",
      table: "t",
      comment: null,
      columns: [ID_COLUMN],
      primary_key: ["id"],
      foreign_keys: [],
      referenced_by: [],
      constraints: [],
    });
    assert.equal(parsed.success, true, `outputSchema rejected the response: ${JSON.stringify(parsed.error?.issues)}`);
  });

  it("the description documents the new sections", () => {
    const description = pgDescribeTable.description;
    assert.match(description, /`triggers`/);
    assert.match(description, /`policies`/);
    assert.match(description, /`invalid_indexes`/);
    assert.match(description, /`estimated_rows`/);
    assert.match(description, /`total_size_bytes`/);
  });
});
