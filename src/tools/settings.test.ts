import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stubClient, stubConnect, stubPoolQuery, useStubbedPool } from "../test-helpers/pool-stub.js";
import { settingsTools } from "./settings.js";

const pgShowSettings = settingsTools.find((t) => t.name === "pg_show_settings")!;

// ─────────────────────────────────────────────────────────────────────────
// pg_show_settings WITHOUT a live DB.
//
// Same stubbed-connect pattern as the pg_health suite in health.test.ts: stub
// `pg.Pool.prototype.connect` for the shared client and
// `pg.Pool.prototype.query` so nothing can reach the fake DATABASE_URL host.
// pg_show_settings DOES probe the server version (pg_hba_file_rules gained
// rule_number / file_name in PG16), so the pool stub answers that probe too.
//
// No live server is needed to check what matters here: which three statements
// are issued, what they bind, which response keys are ABSENT rather than
// empty, and that every sub-query fails independently.
// ─────────────────────────────────────────────────────────────────────────

/** Which of the tool's three sub-queries a given SQL string is. */
type SettingsCategory = "settings" | "fileSettings" | "hba" | "unknown";

function categorize(sql: string): SettingsCategory {
  // Checked in this order because pg_file_settings and pg_hba_file_rules both
  // contain the substring `pg_` -- only pg_settings is unambiguous, so the
  // longer table names are matched first.
  if (sql.includes("pg_file_settings")) return "fileSettings";
  if (sql.includes("pg_hba_file_rules")) return "hba";
  if (sql.includes("pg_catalog.pg_settings")) return "settings";
  return "unknown";
}

/** A representative non-default GUC row, every select column populated. */
const WORK_MEM_ROW: Record<string, unknown> = {
  name: "work_mem",
  setting: "4MB",
  unit: null,
  category: "Resource Usage / Memory",
  short_desc: "Sets the maximum memory to be used for query workspaces.",
  context: "user",
  vartype: "integer",
  source: "configuration file",
  sourcefile: "/etc/postgresql/17/main/postgresql.conf",
  sourceline: 42,
  pending_restart: false,
  boot_val: "4MB",
  reset_val: "4MB",
  min_val: "64",
  max_val: "2147483647",
  enumvals: null,
};

/** A row whose nullable columns are ALL null, to pin the schema's nullability. */
const MAX_CONNECTIONS_ROW: Record<string, unknown> = {
  name: "max_connections",
  setting: "100",
  unit: null,
  category: "Connections and Authentication",
  short_desc: "Sets the maximum number of concurrent connections.",
  context: "postmaster",
  vartype: "integer",
  source: "default",
  sourcefile: null,
  sourceline: null,
  pending_restart: true,
  boot_val: "100",
  reset_val: "100",
  min_val: null,
  max_val: null,
  enumvals: null,
};

/** An enum GUC -- the one vartype that carries `enumvals`. */
const SSLMODE_ROW: Record<string, unknown> = {
  ...WORK_MEM_ROW,
  name: "ssl_min_protocol_version",
  setting: "TLSv1.2",
  context: "sighup",
  vartype: "enum",
  source: "environment variable",
  sourcefile: null,
  sourceline: null,
  pending_restart: true,
  boot_val: "TLSv1.2",
  reset_val: "TLSv1.2",
  min_val: null,
  max_val: null,
  enumvals: ["TLSv1", "TLSv1.1", "TLSv1.2", "TLSv1.3"],
};

const FILE_ERROR_ROW: Record<string, unknown> = {
  sourcefile: "/etc/postgresql/17/main/postgresql.conf",
  sourceline: 613,
  name: "shared_bufferss",
  setting: "2GB",
  applied: false,
  error: 'unrecognized configuration parameter "shared_bufferss"',
};

const HBA_ERROR_ROW: Record<string, unknown> = {
  rule_number: 5,
  file_name: "pg_hba.conf",
  line_number: 88,
  type: "host",
  database: ["all"],
  user_name: ["all"],
  address: "10.0.0.0/8",
  auth_method: null,
  error: "invalid authentication method",
};

function rowsFor(sql: string): Record<string, unknown>[] {
  switch (categorize(sql)) {
    case "settings":
      return [WORK_MEM_ROW, MAX_CONNECTIONS_ROW, SSLMODE_ROW];
    case "fileSettings":
      return [FILE_ERROR_ROW];
    case "hba":
      return [HBA_ERROR_ROW];
    default:
      return [];
  }
}

interface SettingsResponse {
  ok: boolean;
  error?: string;
  data?: {
    settings: Record<string, unknown>[];
    truncated?: boolean;
    file_errors?: Record<string, unknown>[];
    hba_errors?: Record<string, unknown>[];
    _warnings?: string[];
  };
}

describe("pg_show_settings (stubbed connect, no live DB)", () => {
  let seen: { sql: string; params: unknown[] }[] = [];
  /** Sub-queries the stub answers with zero rows; reset by every installStub. */
  let emptyRows: SettingsCategory[] = [];
  /**
   * Extra settings rows the stub appends after the three fixtures, for the
   * truncation tests. Reset by every installStub.
   */
  let extraSettingsRows = 0;

  /**
   * @param failing categories whose sub-query throws, standing in for the
   *   permission-gated catalogs on managed providers.
   */
  function installStub(failing: SettingsCategory[] = [], versionNum: number | null = 190_000) {
    seen = [];
    emptyRows = [];
    extraSettingsRows = 0;
    // The handler probes the server version (pg_hba_file_rules gained
    // rule_number / file_name in PG16), so the pool seam must answer it.
    // `null` makes the probe throw, the way a refused connection does.
    stubPoolQuery(async (text) => {
      if (versionNum === null) throw new Error("version probe unavailable");
      return { rows: text.includes("server_version_num") ? [{ v: String(versionNum) }] : [] };
    });

    const client = stubClient(async (sql: string, params: unknown[] = []) => {
      seen.push({ sql, params });
      const category = categorize(sql);
      if (failing.includes(category)) throw new Error("permission denied");
      if (emptyRows.includes(category)) return { rows: [] };
      const rows = rowsFor(sql);
      if (category === "settings" && extraSettingsRows > 0) {
        // Distinct names so a truncation test can tell the rows apart.
        const extra = Array.from({ length: extraSettingsRows }, (_, i) => ({
          ...WORK_MEM_ROW,
          name: `zz_extra_${i}`,
        }));
        return { rows: [...rows, ...extra] };
      }
      return { rows };
    });
    stubConnect(() => client);
  }

  function sqlFor(category: SettingsCategory): string {
    return seen.find((q) => categorize(q.sql) === category)?.sql ?? "";
  }

  function paramsFor(category: SettingsCategory): unknown[] | undefined {
    return seen.find((q) => categorize(q.sql) === category)?.params;
  }

  useStubbedPool();

  // ── The three documented statements ────────────────────────────────────

  it("issues exactly the three documented sub-queries on one shared client", async () => {
    installStub();
    const res = (await pgShowSettings.handler({})) as SettingsResponse;
    assert.equal(res.ok, true);
    // An "unknown" entry means a fourth statement appeared (or one was
    // rewritten past its discriminator), which would also escape the
    // per-category failure coverage below.
    assert.deepEqual(seen.map((q) => categorize(q.sql)).sort(), ["fileSettings", "hba", "settings"]);
  });

  it("binds the default pattern '%' and limit+1 (201), and filters only on ILIKE by default", async () => {
    installStub();
    await pgShowSettings.handler({});
    const sql = sqlFor("settings");
    // ILIKE, not LIKE: the pattern is matched case-insensitively on purpose.
    assert.match(sql, /WHERE name ILIKE \$1/);
    // limit + 1 is fetched so truncation is MEASURED, not guessed from
    // rows.length === limit.
    assert.deepEqual(paramsFor("settings"), ["%", 201]);
    // No onlyNonDefault filter and no LIMIT baked in as a literal.
    assert.doesNotMatch(sql, /source <> 'default'/);
    assert.match(sql, /LIMIT \$2/);
  });

  it("selects every documented pg_settings column", async () => {
    installStub();
    await pgShowSettings.handler({});
    const sql = sqlFor("settings");
    for (const column of [
      "name",
      "setting",
      "unit",
      "category",
      "short_desc",
      "context",
      "vartype",
      "source",
      "sourcefile",
      "sourceline",
      "pending_restart",
      "boot_val",
      "reset_val",
      "min_val",
      "max_val",
      "enumvals",
    ]) {
      assert.match(sql, new RegExp(`\\b${column}\\b`), `pg_settings query dropped ${column}`);
    }
    assert.match(sql, /FROM pg_catalog\.pg_settings/);
    assert.match(sql, /ORDER BY name/);
  });

  it("the config-file and hba queries select only ERROR rows, ordered deterministically", async () => {
    installStub();
    await pgShowSettings.handler({});
    const fileSql = sqlFor("fileSettings");
    assert.match(fileSql, /FROM pg_catalog\.pg_file_settings/);
    assert.match(fileSql, /WHERE error IS NOT NULL/);
    assert.match(fileSql, /ORDER BY sourcefile, sourceline/);
    assert.deepEqual(paramsFor("fileSettings"), []);

    const hbaSql = sqlFor("hba");
    assert.match(hbaSql, /FROM pg_catalog\.pg_hba_file_rules/);
    assert.match(hbaSql, /WHERE error IS NOT NULL/);
    assert.match(hbaSql, /ORDER BY rule_number/);
    assert.deepEqual(paramsFor("hba"), []);
  });

  // pg_hba_file_rules gained rule_number / file_name in PostgreSQL 16; naming
  // either on PG15 is a 42703 that loses the whole hba section (measured on a
  // live PG15 cluster). Below 16 the query selects line_number only and orders
  // by it.
  it("PG15 omits rule_number and file_name from the hba query and orders by line_number", async () => {
    installStub([], 150_000);
    await pgShowSettings.handler({});
    const hbaSql = sqlFor("hba");
    assert.doesNotMatch(hbaSql, /rule_number/);
    assert.doesNotMatch(hbaSql, /file_name/);
    assert.match(hbaSql, /ORDER BY line_number/);
    assert.match(hbaSql, /WHERE error IS NOT NULL/);
  });

  // A failed probe returns 0, the "assume oldest" sentinel -- so it must pick
  // the same pre-16 hba shape as PG15 rather than naming columns the server
  // may not have.
  it("a failed version probe picks the pre-16 hba shape: no rule_number/file_name, ordered by line_number", async () => {
    installStub([], null);
    const res = (await pgShowSettings.handler({})) as SettingsResponse;
    assert.equal(res.ok, true);
    const hbaSql = sqlFor("hba");
    assert.doesNotMatch(hbaSql, /rule_number/);
    assert.doesNotMatch(hbaSql, /file_name/);
    assert.match(hbaSql, /ORDER BY line_number/);
    assert.equal(pgShowSettings.outputSchema.safeParse(res.data).success, true);
  });

  // One `it` per version: getServerVersionNum() caches process-wide, and
  // useStubbedPool resets it only between tests.
  for (const version of [160_000, 170_000, 180_000, 190_000]) {
    it(`PG${version / 10_000} selects rule_number and file_name and orders by rule_number`, async () => {
      installStub([], version);
      await pgShowSettings.handler({});
      const hbaSql = sqlFor("hba");
      assert.match(hbaSql, /rule_number/);
      assert.match(hbaSql, /file_name/);
      assert.match(hbaSql, /ORDER BY rule_number/);
    });
  }

  // ── onlyNonDefault / explicit pattern+limit ────────────────────────────

  it("onlyNonDefault:true adds `source <> 'default'` to the settings query", async () => {
    installStub();
    await pgShowSettings.handler({ onlyNonDefault: true });
    const sql = sqlFor("settings");
    assert.match(sql, /AND source <> 'default'/);
    // The predicate sits INSIDE the WHERE, ahead of ORDER BY -- a fragment
    // appended after ORDER BY would be a syntax error, not a filter.
    const where = sql.slice(sql.indexOf("WHERE"), sql.indexOf("ORDER BY"));
    assert.match(where, /source <> 'default'/);
    // The bind list is unchanged: the filter is a literal, not a parameter.
    assert.deepEqual(paramsFor("settings"), ["%", 201]);
  });

  it("passes an explicit pattern and limit through to the settings query (limit+1 bound)", async () => {
    installStub();
    await pgShowSettings.handler({ pattern: "work%", limit: 7 });
    assert.deepEqual(paramsFor("settings"), ["work%", 8]);
  });

  // ── Truncation: the limit cap is visible, not silent ───────────────────
  //
  // PG19 has 420 pg_settings rows; the name-ordered default cap of 200 used
  // to drop work_mem / max_connections / shared_buffers with no signal. The
  // query now asks for limit + 1 and the response says truncated: true when
  // the cap cut rows.

  it("sets truncated: true and slices to limit when the query returns more than limit rows", async () => {
    installStub();
    extraSettingsRows = 5; // 3 fixtures + 5 = 8 rows
    const res = (await pgShowSettings.handler({ limit: 5 })) as SettingsResponse;
    assert.equal(res.ok, true);
    assert.equal(res.data?.truncated, true);
    assert.equal(res.data?.settings.length, 5, "the response must carry exactly `limit` rows");
    // The stub returns the 3 fixtures followed by zz_extra_0..4 (8 rows), so
    // the 5 kept rows end at zz_extra_1 and the dropped tail is zz_extra_2..4.
    assert.equal(res.data?.settings.at(-1)?.name, "zz_extra_1");
    assert.equal(pgShowSettings.outputSchema.safeParse(res.data).success, true);
  });

  it("omits truncated when the result fits (a result ending exactly on the cap is NOT truncated)", async () => {
    installStub();
    extraSettingsRows = 2; // 3 fixtures + 2 = 5 rows, limit 5 -> fits
    const res = (await pgShowSettings.handler({ limit: 5 })) as SettingsResponse;
    assert.equal(res.ok, true);
    assert.equal("truncated" in (res.data ?? {}), false);
    assert.equal(res.data?.settings.length, 5);
    assert.equal(pgShowSettings.outputSchema.safeParse(res.data).success, true);
  });

  it("default call over a 3-row fixture is not truncated and carries no truncated key", async () => {
    installStub();
    const res = (await pgShowSettings.handler({})) as SettingsResponse;
    assert.equal("truncated" in (res.data ?? {}), false);
    assert.equal(res.data?.settings.length, 3);
  });

  it("a failed settings fetch is not reported as truncated", async () => {
    installStub(["settings"]);
    const res = (await pgShowSettings.handler({})) as SettingsResponse;
    assert.equal(res.ok, true);
    assert.equal("truncated" in (res.data ?? {}), false);
    assert.deepEqual(res.data?.settings, []);
  });

  // ── Row passthrough and the output schema ──────────────────────────────

  it("passes every settings row through untouched and the outputSchema parses the response", async () => {
    installStub();
    const res = (await pgShowSettings.handler({})) as SettingsResponse;
    assert.equal(res.ok, true);
    assert.deepEqual(res.data?.settings, [WORK_MEM_ROW, MAX_CONNECTIONS_ROW, SSLMODE_ROW]);
    const parsed = pgShowSettings.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, `outputSchema rejected the response: ${JSON.stringify(parsed.error?.issues)}`);
  });

  it("outputSchema accepts nullable columns as null and text[] columns as arrays", async () => {
    installStub();
    const res = (await pgShowSettings.handler({})) as SettingsResponse;
    const parsed = pgShowSettings.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
    if (!parsed.success) return;
    // Declared, not merely tolerated: an undeclared key is stripped on parse,
    // which would silently drop sourcefile / enumvals from a real response.
    const wire = parsed.data.settings;
    assert.equal(wire[1]?.sourcefile, null);
    assert.equal(wire[1]?.pending_restart, true);
    assert.deepEqual(wire[2]?.enumvals, ["TLSv1", "TLSv1.1", "TLSv1.2", "TLSv1.3"]);
  });

  it("outputSchema parses a response carrying file_errors and hba_errors", async () => {
    installStub();
    const res = (await pgShowSettings.handler({})) as SettingsResponse;
    const parsed = pgShowSettings.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
    if (!parsed.success) return;
    assert.deepEqual(parsed.data.file_errors, [FILE_ERROR_ROW]);
    assert.deepEqual(parsed.data.hba_errors, [HBA_ERROR_ROW]);
  });

  // ── Absence vs presence of the optional keys ───────────────────────────

  it("file_errors and hba_errors are PRESENT when their sub-query returned rows", async () => {
    installStub();
    const res = (await pgShowSettings.handler({})) as SettingsResponse;
    assert.equal(Object.hasOwn(res.data!, "file_errors"), true);
    assert.equal(Object.hasOwn(res.data!, "hba_errors"), true);
    assert.deepEqual(res.data?.file_errors, [FILE_ERROR_ROW]);
    assert.deepEqual(res.data?.hba_errors, [HBA_ERROR_ROW]);
    // A clean run of all three leaves no _warnings key at all.
    assert.equal("_warnings" in res.data!, false);
  });

  it("file_errors and hba_errors are ABSENT keys when their sub-query returned no rows", async () => {
    installStub();
    emptyRows = ["fileSettings", "hba"];
    const res = (await pgShowSettings.handler({})) as SettingsResponse;
    assert.equal(res.ok, true);
    // Absence, not null and not []: an empty array would read as "the file is
    // clean", which is the same as absence here -- so the key is simply not
    // emitted and _warnings carries any REAL failure separately.
    assert.equal("file_errors" in res.data!, false);
    assert.equal("hba_errors" in res.data!, false);
    assert.equal(Object.hasOwn(res.data!, "file_errors"), false);
    assert.equal(Object.hasOwn(res.data!, "hba_errors"), false);
    assert.equal("_warnings" in res.data!, false);
    // The settings still come back.
    assert.equal(res.data?.settings.length, 3);
    assert.equal(pgShowSettings.outputSchema.safeParse(res.data).success, true);
  });

  // ── Partial failure ───────────────────────────────────────────────────

  it("settings denied: settings degrades to [] with a warning, the rest still returns", async () => {
    installStub(["settings"]);
    const res = (await pgShowSettings.handler({})) as SettingsResponse;
    assert.equal(res.ok, true);
    assert.deepEqual(res.data?.settings, []);
    assert.equal((res.data?._warnings ?? []).length, 1);
    assert.match((res.data?._warnings ?? []).join("\n"), /settings fetch failed: permission denied/);
    // The other two sub-queries are unaffected.
    assert.deepEqual(res.data?.file_errors, [FILE_ERROR_ROW]);
    assert.deepEqual(res.data?.hba_errors, [HBA_ERROR_ROW]);
    assert.equal(pgShowSettings.outputSchema.safeParse(res.data).success, true);
  });

  it("file_settings denied: warns, no file_errors key, settings and hba still return", async () => {
    installStub(["fileSettings"]);
    const res = (await pgShowSettings.handler({})) as SettingsResponse;
    assert.equal(res.ok, true);
    assert.equal((res.data?._warnings ?? []).length, 1);
    assert.match((res.data?._warnings ?? []).join("\n"), /file_settings fetch failed: permission denied/);
    assert.equal("file_errors" in res.data!, false);
    assert.equal(Object.hasOwn(res.data!, "file_errors"), false);
    assert.equal(res.data?.settings.length, 3);
    assert.deepEqual(res.data?.hba_errors, [HBA_ERROR_ROW]);
    assert.equal(pgShowSettings.outputSchema.safeParse(res.data).success, true);
  });

  it("pg_hba_file_rules denied: warns, no hba_errors key, settings and file_errors still return", async () => {
    installStub(["hba"]);
    const res = (await pgShowSettings.handler({})) as SettingsResponse;
    // pg_hba_file_rules is permission-gated on some deployments, so a refusal
    // is an expected path -- it must never fail the call.
    assert.equal(res.ok, true);
    assert.equal((res.data?._warnings ?? []).length, 1);
    assert.match((res.data?._warnings ?? []).join("\n"), /pg_hba_file_rules fetch failed: permission denied/);
    assert.equal("hba_errors" in res.data!, false);
    assert.equal(Object.hasOwn(res.data!, "hba_errors"), false);
    assert.equal(res.data?.settings.length, 3);
    assert.deepEqual(res.data?.file_errors, [FILE_ERROR_ROW]);
    assert.equal(pgShowSettings.outputSchema.safeParse(res.data).success, true);
  });

  it("all three denied: still ok:true with settings [] and three warnings", async () => {
    installStub(["settings", "fileSettings", "hba"]);
    const res = (await pgShowSettings.handler({})) as SettingsResponse;
    // Each check is an independent `if`, never an early return -- one failure
    // must not swallow the other two warnings.
    assert.equal(res.ok, true);
    assert.deepEqual(res.data?.settings, []);
    assert.equal((res.data?._warnings ?? []).length, 3);
    assert.match((res.data?._warnings ?? []).join("\n"), /settings fetch failed/);
    assert.match((res.data?._warnings ?? []).join("\n"), /file_settings fetch failed/);
    assert.match((res.data?._warnings ?? []).join("\n"), /pg_hba_file_rules fetch failed/);
    assert.equal("file_errors" in res.data!, false);
    assert.equal("hba_errors" in res.data!, false);
    assert.equal(pgShowSettings.outputSchema.safeParse(res.data).success, true);
  });

  // ── Schema and metadata shape the registry tests also check ───────────

  it("declares the documented annotations and an input schema with Zod defaults", () => {
    assert.deepEqual(pgShowSettings.annotations, {
      title: "Show server settings (GUCs)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
    const parsed = pgShowSettings.inputSchema.parse({});
    assert.deepEqual(parsed, { pattern: "%", onlyNonDefault: false, limit: 200 });
  });

  it("rejects an empty pattern and an out-of-range limit at the schema layer", () => {
    assert.equal(pgShowSettings.inputSchema.safeParse({ pattern: "" }).success, false);
    assert.equal(pgShowSettings.inputSchema.safeParse({ limit: 0 }).success, false);
    assert.equal(pgShowSettings.inputSchema.safeParse({ limit: 1001 }).success, false);
  });
});
