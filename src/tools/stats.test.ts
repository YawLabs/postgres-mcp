import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stubClient, stubConnect, stubPoolQuery, useStubbedPool } from "../test-helpers/pool-stub.js";
import {
  compareVersions,
  hasStatementsInfo,
  indexLastScanCols,
  PG_STAT_STATEMENTS_INFO_MIN_VERSION,
  statementsRelation,
  statsTools,
  tableLastScanCols,
  withStatsReset,
} from "./stats.js";

describe("compareVersions", () => {
  it("equal versions return 0", () => {
    assert.equal(compareVersions("1.8", "1.8"), 0);
    assert.equal(compareVersions("1.8.0", "1.8.0"), 0);
  });

  it("missing trailing segments compare as 0 (1.8 == 1.8.0)", () => {
    assert.equal(compareVersions("1.8", "1.8.0"), 0);
    assert.equal(compareVersions("1.8.0", "1.8"), 0);
  });

  it("a < b returns negative", () => {
    assert.ok(compareVersions("1.7", "1.8") < 0);
    assert.ok(compareVersions("1.8", "1.10") < 0, "numeric, not lexical: 1.8 < 1.10");
    assert.ok(compareVersions("1.7.99", "1.8") < 0, "patch-level vs minor bump");
    assert.ok(compareVersions("1.8", "1.8.1") < 0, "extra patch beats no patch");
  });

  it("a > b returns positive", () => {
    assert.ok(compareVersions("1.8", "1.7") > 0);
    assert.ok(compareVersions("1.10", "1.8") > 0);
    assert.ok(compareVersions("2.0", "1.99") > 0);
  });

  it("trailing pre-release tag (1.10-beta) parses leading digits per segment", () => {
    // 1.10-beta should be treated like 1.10 for the column-rename detection.
    assert.equal(compareVersions("1.10-beta", "1.10"), 0);
    assert.ok(compareVersions("1.10-beta", "1.8") > 0);
    assert.ok(compareVersions("1.10-beta", "1.11") < 0);
  });

  it("trailing alphanumeric tag (1.8rc1) parses to 1.8", () => {
    assert.equal(compareVersions("1.8rc1", "1.8"), 0);
    assert.ok(compareVersions("1.8rc1", "1.7") > 0);
  });

  it("non-numeric segment falls back to 0 rather than NaN", () => {
    // Defensive: an extversion of `dev` or `unknown` shouldn't crash the
    // comparator; treat as 0 so we err on the "old" side and use the
    // pre-1.8 column names.
    assert.ok(compareVersions("dev", "1.8") < 0);
    assert.equal(compareVersions("dev", "0"), 0);
  });
});

describe("last-scan column gating (PG16)", () => {
  // The whole point of the gate: pg_stat_user_indexes.last_idx_scan and
  // pg_stat_user_tables.last_seq_scan / last_idx_scan were added in PG16.
  // Naming them on an older server is SQLSTATE 42703 (undefined_column),
  // which fails the entire tool rather than degrading the answer.
  // 0 is the version-unknown sentinel (api.ts returns it when the probe
  // fails); assume-oldest keeps a transient probe failure from producing SQL
  // the server cannot parse.
  it("emits nothing at all below PG16", () => {
    for (const v of [0, 90_600, 120_000, 150_000, 159_999]) {
      assert.equal(indexLastScanCols(v), "", `index fragment leaked at ${v}`);
      assert.equal(tableLastScanCols(v), "", `table fragment leaked at ${v}`);
    }
  });

  it("never names the PG16 columns below PG16", () => {
    // Stronger than the equality above: even a whitespace-only fragment must
    // not carry the column name, since that is what postgres would reject.
    for (const v of [0, 150_000, 159_999]) {
      assert.ok(!indexLastScanCols(v).includes("last_idx_scan"));
      assert.ok(!tableLastScanCols(v).includes("last_seq_scan"));
      assert.ok(!tableLastScanCols(v).includes("last_idx_scan"));
    }
  });

  it("includes the columns from PG16 up, with no upper bound", () => {
    // The `::text` cast keeps timestamptz from becoming a UTC-shifted JS Date.
    for (const v of [160_000, 170_000, 180_000, 190_000]) {
      assert.ok(
        indexLastScanCols(v).includes("s.last_idx_scan::text AS last_idx_scan"),
        `index fragment missing at ${v}`,
      );
      assert.ok(
        tableLastScanCols(v).includes("last_seq_scan::text AS last_seq_scan"),
        `table seq fragment missing at ${v}`,
      );
      assert.ok(
        tableLastScanCols(v).includes("last_idx_scan::text AS last_idx_scan"),
        `table idx fragment missing at ${v}`,
      );
    }
  });

  it("fragments start with a comma so they append after the last SELECT column", () => {
    // Without the leading comma the fragment fuses onto the previous column
    // (`... AS ratio last_seq_scan::text ...`) and postgres rejects the query.
    assert.ok(indexLastScanCols(160_000).startsWith(","));
    assert.ok(tableLastScanCols(160_000).startsWith(","));
  });
});

describe("pg_stat_statements_info gating (extversion 1.9)", () => {
  // pg_stat_statements_info arrived with extension 1.9 (PostgreSQL 14).
  // Naming the view on an older extension is SQLSTATE 42P01 (undefined_table),
  // which fails all of pg_top_queries rather than just costing the context.
  it("the floor is 1.9, matching the PG14 release note", () => {
    assert.equal(PG_STAT_STATEMENTS_INFO_MIN_VERSION, "1.9");
  });

  it("is false for every extversion below 1.9", () => {
    for (const v of ["1.0", "1.4", "1.7", "1.8", "1.8.1"]) {
      assert.equal(hasStatementsInfo(v), false, `view would have been named at ${v}`);
    }
  });

  it("is true from 1.9 up, with no upper bound", () => {
    // 1.10 is numerically above 1.9, not lexically below it.
    for (const v of ["1.9", "1.10", "1.11", "1.12", "2.0"]) {
      assert.equal(hasStatementsInfo(v), true, `view wrongly skipped at ${v}`);
    }
  });

  it("an unparseable extversion takes the conservative no-view branch", () => {
    // compareVersions maps a non-numeric segment to 0, so a weird extversion
    // errs toward omitting the columns rather than emitting SQL that throws.
    assert.equal(hasStatementsInfo("dev"), false);
    assert.equal(hasStatementsInfo("0"), false);
  });

  it("a pre-release tag on the boundary version still counts as 1.9", () => {
    assert.equal(hasStatementsInfo("1.9-beta"), true);
  });
});

describe("withStatsReset", () => {
  const rows = [{ index: "idx_a", scans: "0" }];

  it("carries the reset point through on a successful probe", () => {
    const out = withStatsReset(rows, {
      ok: true,
      data: [{ stats_reset: "2026-02-14 09:00:00+00", stats_reset_age_seconds: 604_800 }],
    });
    assert.deepEqual(out.rows, rows);
    assert.equal(out.stats_reset, "2026-02-14 09:00:00+00");
    assert.equal(out.stats_reset_age_seconds, 604_800);
    assert.equal(out._warnings, undefined, "clean probe must not emit warnings");
  });

  it("passes a genuine catalog NULL through without a warning", () => {
    // NULL means "never reset / start point unknown" -- a real answer, not a
    // failure. The description tells the caller how to read it.
    const out = withStatsReset(rows, {
      ok: true,
      data: [{ stats_reset: null, stats_reset_age_seconds: null }],
    });
    assert.equal(out.stats_reset, null);
    assert.equal(out.stats_reset_age_seconds, null);
    assert.equal(out._warnings, undefined);
  });

  it("warns (does not silently null) when the probe fails", () => {
    // The failure this guards: a failed probe and a never-reset database both
    // surface stats_reset: null. Only the warning distinguishes them, and a
    // drop-this-index recommendation hangs on that distinction.
    const out = withStatsReset(rows, { ok: false, error: "permission denied for view pg_stat_database" });
    assert.equal(out.stats_reset, null);
    assert.equal(out.stats_reset_age_seconds, null);
    assert.ok(out._warnings, "expected a _warnings entry");
    assert.equal(out._warnings?.length, 1);
    assert.match(out._warnings?.[0] ?? "", /permission denied/, "original pg error must survive");
  });

  it("warns when the probe succeeds but returns no row", () => {
    const out = withStatsReset(rows, { ok: true, data: [] });
    assert.equal(out.stats_reset, null);
    assert.ok(out._warnings?.[0]?.includes("pg_stat_database"));
  });

  it("preserves rows on every branch, including the failure branches", () => {
    // The reset probe is context, not the answer: losing the rows because the
    // context could not be read would be a worse failure than no context.
    assert.deepEqual(withStatsReset(rows, { ok: false, error: "boom" }).rows, rows);
    assert.deepEqual(withStatsReset(rows, { ok: true, data: [] }).rows, rows);
  });

  it("an empty row list is still a valid answer with context attached", () => {
    // 'No unused indexes found' is exactly the result an agent acts on, and it
    // is the case a per-row stats_reset column could not have covered.
    const out = withStatsReset([], {
      ok: true,
      data: [{ stats_reset: "2026-08-22 00:00:00+00", stats_reset_age_seconds: 60 }],
    });
    assert.deepEqual(out.rows, []);
    assert.equal(out.stats_reset_age_seconds, 60);
  });

  it("names the probed view in the no-row warning", () => {
    // pg_top_queries reads pg_stat_statements_info, not pg_stat_database. A
    // warning naming the wrong view sends the debugger to the wrong catalog.
    const out = withStatsReset(rows, { ok: true, data: [] }, "pg_stat_statements_info");
    assert.ok(out._warnings?.[0]?.includes("pg_stat_statements_info"));
    assert.ok(!out._warnings?.[0]?.includes("pg_stat_database"));
  });

  // `truncated` is an ORTHOGONAL fact: the row list was cut by the cap,
  // whatever happened to the reset probe. A failure branch that dropped it
  // would render a cut list as complete at exactly the moment the caller is
  // being warned that the context is missing too.
  it("carries truncated: true through the FAILED-probe branch", () => {
    const out = withStatsReset(rows, { ok: false, error: "permission denied" }, "pg_stat_database", true);
    assert.equal(out.truncated, true);
    assert.equal(out.rows.length, 1, "rows survive the failed probe");
    assert.ok(out._warnings?.length, "the warning must still fire alongside truncated");
  });

  it("carries truncated: true through the NO-ROW branch", () => {
    const out = withStatsReset(rows, { ok: true, data: [] }, "pg_stat_database", true);
    assert.equal(out.truncated, true);
    assert.ok(out._warnings?.length, "the no-row warning must still fire alongside truncated");
  });

  it("carries truncated: true through the SUCCESS branch", () => {
    const out = withStatsReset(
      rows,
      { ok: true, data: [{ stats_reset: "2026-02-14 09:00:00+00", stats_reset_age_seconds: 60 }] },
      "pg_stat_database",
      true,
    );
    assert.equal(out.truncated, true);
    assert.equal(out._warnings, undefined);
  });

  it("omits truncated on every branch when the cap did not bite", () => {
    // The default is false, and the key must be ABSENT (never `truncated:
    // false`) on all three branches -- the same convention pg_show_settings
    // established.
    for (const out of [
      withStatsReset(rows, { ok: false, error: "boom" }),
      withStatsReset(rows, { ok: true, data: [] }),
      withStatsReset(rows, { ok: true, data: [{ stats_reset: null, stats_reset_age_seconds: null }] }),
    ]) {
      assert.equal("truncated" in out, false, `truncated leaked: ${JSON.stringify(out)}`);
    }
  });
});

describe("withStatsReset dealloc pass-through", () => {
  const rows = [{ query: "SELECT ?", calls: "10" }];

  it("carries dealloc through from pg_stat_statements_info", () => {
    const out = withStatsReset(
      rows,
      { ok: true, data: [{ stats_reset: "2026-08-01 00:00:00+00", stats_reset_age_seconds: 1000, dealloc: "42" }] },
      "pg_stat_statements_info",
    );
    assert.equal(out.dealloc, "42");
    assert.equal(out.stats_reset, "2026-08-01 00:00:00+00");
  });

  it('keeps a "0" dealloc rather than dropping it as falsy', () => {
    // "nothing was evicted, so the ranking is complete" is the most common real
    // answer and the one a caller most needs to see. A truthiness check on the
    // string would silently omit exactly this case.
    const out = withStatsReset(
      rows,
      { ok: true, data: [{ stats_reset: null, stats_reset_age_seconds: null, dealloc: "0" }] },
      "pg_stat_statements_info",
    );
    assert.ok("dealloc" in out, "dealloc key must survive a 0 value");
    assert.equal(out.dealloc, "0");
  });

  it("omits the dealloc key entirely for the pg_stat_database probe", () => {
    // pg_stat_database has no eviction concept, so the table/index tools must
    // not grow a dealloc: null that reads as "nothing was ever evicted".
    const out = withStatsReset(rows, {
      ok: true,
      data: [{ stats_reset: "2026-08-01 00:00:00+00", stats_reset_age_seconds: 1000 }],
    });
    assert.ok(!("dealloc" in out), `dealloc leaked onto the pg_stat_database envelope: ${JSON.stringify(out)}`);
  });

  it("does not invent a dealloc when the probe fails or returns no row", () => {
    // Same rule as stats_reset: a failure must not surface as a reassuring
    // value. Absent + warned, never a fabricated count.
    const failed = withStatsReset(rows, { ok: false, error: "boom" }, "pg_stat_statements_info");
    assert.ok(!("dealloc" in failed), `dealloc appeared on a failed probe: ${JSON.stringify(failed)}`);
    assert.ok(failed._warnings, "expected a warning on the failed-probe branch");

    const empty = withStatsReset(rows, { ok: true, data: [] }, "pg_stat_statements_info");
    assert.ok(!("dealloc" in empty), `dealloc appeared on an empty probe: ${JSON.stringify(empty)}`);
    assert.ok(empty._warnings, "expected a warning on the no-row branch");
  });
});

// ─────────────────────────────────────────────────────────────────────────
// pg_top_queries and the stats envelope WITHOUT a live DB.
//
// Two things the suites above cannot reach.
//
// First, the sub-1.9 degraded envelope. `hasStatementsInfo` is tested as a
// predicate and `withStatsReset` as a formatter, but nothing checks that the
// handler WIRES them together -- a handler that computed the gate correctly
// and then ignored it stays green in both. Its only other test lives in the
// integration suite, which early-returns whenever hasStatementsInfo() is true,
// i.e. on every cluster anyone still runs, so that branch has never actually
// executed anywhere.
//
// Second, which ARGUMENTS each handler passes withStatsReset. Calling the
// helper directly proves the formatting; it cannot catch a handler that drops
// the sourceView positional and warns about the wrong catalog.
//
// Same stub shape as the pg_io_stats suite in io.test.ts: stub BOTH
// `pg.Pool.prototype.connect` (the shared client the paired queries run on)
// and `pg.Pool.prototype.query`, because runInternal's extversion probe and
// getServerVersionNum both go through the POOL rather than the shared client.
// Leaving the pool query alone sends those at the fake DATABASE_URL host and
// hangs on a connect timeout.
// ─────────────────────────────────────────────────────────────────────────

const pgTopQueries = statsTools.find((t) => t.name === "pg_top_queries")!;
const pgSeqScanTables = statsTools.find((t) => t.name === "pg_seq_scan_tables")!;
const pgUnusedIndexes = statsTools.find((t) => t.name === "pg_unused_indexes")!;

/** Which statement of which stats tool a given SQL string is. */
type StatsCategory = "version" | "extversion" | "info" | "ranking" | "reset" | "tables" | "indexes" | "unknown";

function categorize(sql: string): StatsCategory {
  if (sql.includes("server_version_num")) return "version";
  if (sql.includes("pg_catalog.pg_extension")) return "extversion";
  // Tested before "ranking": `pg_stat_statements` is a strict prefix of
  // `pg_stat_statements_info`, so the looser check would swallow the info
  // probe and this whole suite would assert against the wrong statement.
  if (sql.includes("pg_stat_statements_info")) return "info";
  // Optional schema prefix: the handler qualifies the view with the schema
  // the extension probe reports (see statementsRelation), which may be a
  // quoted identifier with spaces in it.
  if (/FROM (?:"[^"]*"\.|\S+\.)?pg_stat_statements\b/.test(sql)) return "ranking";
  if (sql.includes("pg_stat_database")) return "reset";
  if (sql.includes("pg_stat_user_tables")) return "tables";
  if (sql.includes("pg_stat_user_indexes")) return "indexes";
  return "unknown";
}

function rowsFor(sql: string): Record<string, unknown>[] {
  switch (categorize(sql)) {
    case "ranking":
      return [
        {
          query: "SELECT ?",
          calls: "10",
          total_time_ms: 12.5,
          mean_time_ms: 1.25,
          min_time_ms: 0.5,
          max_time_ms: 4,
          rows: "10",
          hit_percent: 99.5,
        },
      ];
    case "info":
      // dealloc "0" on purpose: the most common real value, and the one a
      // truthiness check would silently drop off the envelope.
      return [{ stats_reset: "2026-08-01 00:00:00+00", stats_reset_age_seconds: 1000, dealloc: "0" }];
    case "reset":
      // No dealloc key at all -- pg_stat_database has no eviction concept.
      return [{ stats_reset: "2026-08-01 00:00:00+00", stats_reset_age_seconds: 1000 }];
    case "tables":
      return [
        {
          schema: "public",
          table: "orders",
          seq_scans: "5",
          idx_scans: "0",
          live_tuples: "1000",
          seq_tup_read: "5000",
          ratio: null,
        },
      ];
    case "indexes":
      return [
        {
          schema: "public",
          table: "orders",
          index: "idx_orders_note",
          scans: "0",
          size_pretty: "8192 bytes",
          size_bytes: "8192",
          definition: "CREATE INDEX idx_orders_note ON public.orders USING btree (note)",
        },
      ];
    default:
      return [];
  }
}

/** The envelope every tool in this file returns, as a stubbed caller sees it. */
interface StatsResponse {
  ok: boolean;
  error?: string;
  data: {
    rows: Record<string, unknown>[];
    stats_reset?: string | null;
    stats_reset_age_seconds?: number | null;
    dealloc?: string | null;
    truncated?: boolean;
    _warnings?: string[];
  };
}

describe("stats tools (stubbed connect, no live DB)", () => {
  let seen: { sql: string; params: unknown[] }[] = [];
  let pooled: string[] = [];

  /**
   * @param extVersion the `pg_stat_statements` extversion the probe reports.
   * @param failing statements that throw, standing in for the permission-gated
   *   catalogs on managed providers.
   * @param empty statements that succeed with zero rows -- the branch that must
   *   not be reported as "never reset".
   * @param extSchema the schema the extension probe reports; omitted leaves the
   *   column off the probe row altogether.
   */
  function installStub(
    extVersion: string,
    {
      failing = [],
      empty = [],
      extSchema,
      rankingRows,
    }: {
      failing?: StatsCategory[];
      empty?: StatsCategory[];
      extSchema?: string;
      rankingRows?: Record<string, unknown>[];
    } = {},
  ) {
    seen = [];
    pooled = [];
    stubPoolQuery(async (text) => {
      pooled.push(text);
      switch (categorize(text)) {
        // PG18 so the PG16 last-scan gates never fire: this suite is about the
        // extversion gate and the reset envelope, not those.
        case "version":
          return { rows: [{ v: "180000" }] };
        case "extversion":
          return {
            rows: [extSchema === undefined ? { version: extVersion } : { version: extVersion, schema: extSchema }],
          };
        default:
          return { rows: [] };
      }
    });

    const client = stubClient(async (sql: string, params: unknown[] = []) => {
      seen.push({ sql, params });
      const category = categorize(sql);
      if (failing.includes(category)) throw new Error("permission denied for view");
      if (empty.includes(category)) return { rows: [] };
      if (category === "ranking" && rankingRows) return { rows: rankingRows };
      return { rows: rowsFor(sql) };
    });
    stubConnect(() => client);
  }

  // The shutdown() on the way in clears the pool AND the process-wide cached
  // server_version_num. Without it the first test's version leaks into every
  // later one and this suite becomes order-dependent.
  useStubbedPool();

  // ── The pre-1.9 degraded envelope ──────────────────────────────────────

  it("1.8: the ranking survives and the three context keys are ABSENT, not null", async () => {
    installStub("1.8");
    const res = (await pgTopQueries.handler({})) as StatsResponse;
    assert.equal(res.ok, true);
    // Losing the ranking because the CONTEXT view is missing would be a far
    // worse failure than shipping the ranking without context.
    assert.equal(res.data.rows.length, 1);
    // Asserted with `in` / Object.hasOwn rather than `== null` on purpose:
    // everywhere else in this file `stats_reset: null` MEANS "never reset /
    // start point unknown", and `dealloc: null` reads as "nothing was ever
    // evicted, the ranking is complete" -- a reassuring claim this extension
    // version has no way to support.
    for (const key of ["stats_reset", "stats_reset_age_seconds", "dealloc"]) {
      assert.equal(key in res.data, false, `${key} leaked onto the degraded envelope: ${JSON.stringify(res.data)}`);
      assert.equal(Object.hasOwn(res.data, key), false);
    }
  });

  it("1.8: pg_stat_statements_info is never NAMED -- the gate is not a try/catch", async () => {
    installStub("1.8");
    await pgTopQueries.handler({});
    // Naming a view that does not exist is SQLSTATE 42P01, which takes the
    // whole tool down rather than costing only the context. So: not "issued
    // and caught" -- not issued. Exactly one statement reaches the client.
    assert.equal(seen.length, 1, `expected only the ranking query, saw: ${seen.map((s) => categorize(s.sql))}`);
    assert.equal(categorize(seen[0]?.sql ?? ""), "ranking", "the ranking itself must still be issued");
    for (const sql of [...seen.map((s) => s.sql), ...pooled]) {
      assert.ok(!sql.includes("pg_stat_statements_info"), `the pre-1.9 path named the missing view: ${sql}`);
    }
  });

  it("1.8: the warning names the view, the running extversion and the 1.9 floor", async () => {
    installStub("1.8");
    const res = (await pgTopQueries.handler({})) as StatsResponse;
    const warnings = res.data._warnings ?? [];
    // Three absent keys with no explanation read as "the tool forgot them".
    // The warning is the only thing that says which view is missing and which
    // extension version to upgrade past, so all three facts have to be in it.
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /pg_stat_statements_info/);
    assert.match(warnings[0] ?? "", /1\.8/);
    assert.match(warnings[0] ?? "", /1\.9/);
  });

  it("1.9: the same handler populates all three keys (the gate is version-driven)", async () => {
    installStub("1.9");
    const res = (await pgTopQueries.handler({})) as StatsResponse;
    // Without this the assertions above would also pass for a handler that had
    // stopped reading the info view entirely, on every version.
    assert.equal(res.data.stats_reset, "2026-08-01 00:00:00+00");
    assert.equal(res.data.stats_reset_age_seconds, 1000);
    assert.equal(res.data.dealloc, "0", 'a "0" dealloc must survive onto the envelope');
    assert.equal("_warnings" in res.data, false);
    assert.ok(
      seen.some((s) => categorize(s.sql) === "info"),
      "1.9 must actually read pg_stat_statements_info",
    );
  });

  it("1.10: the boundary is numeric, not lexical, at handler level too", async () => {
    // "1.10" < "1.9" as strings. A lexical comparison here would demote every
    // PG15+ cluster to the degraded envelope, making that branch the only one
    // anyone ever saw.
    installStub("1.10");
    const res = (await pgTopQueries.handler({})) as StatsResponse;
    assert.equal("_warnings" in res.data, false);
    assert.equal(res.data.dealloc, "0");
  });

  // ── Which arguments each handler hands withStatsReset ───────────────────

  it("pg_top_queries: a failed info probe warns and keeps the ranking", async () => {
    installStub("1.9", { failing: ["info"] });
    const res = (await pgTopQueries.handler({})) as StatsResponse;
    // The probe is context, the ranking is the answer: only the ranking
    // failing is a tool failure. Handler-level counterpart of the
    // withStatsReset unit test -- it also proves the handler hands the INFO
    // result, not the ranking result, to the helper.
    assert.equal(res.ok, true);
    assert.equal(res.data.rows.length, 1);
    assert.equal(res.data.stats_reset, null);
    assert.match((res.data._warnings ?? []).join("\n"), /stats_reset lookup failed/);
    assert.match((res.data._warnings ?? []).join("\n"), /permission denied/, "the original pg error must survive");
    // A failed probe must not fabricate an eviction count.
    assert.equal("dealloc" in res.data, false);
  });

  it("pg_top_queries: an empty info view names THAT view, not pg_stat_database", async () => {
    installStub("1.9", { empty: ["info"] });
    const res = (await pgTopQueries.handler({})) as StatsResponse;
    const warning = (res.data._warnings ?? [])[0] ?? "";
    // The positional-argument regression: withStatsReset DEFAULTS sourceView to
    // pg_stat_database, so a handler that dropped its third argument still
    // warns -- about a catalog pg_top_queries never reads, sending whoever
    // debugs it to the wrong place. Only this assertion catches that.
    assert.match(warning, /pg_stat_statements_info/);
    assert.doesNotMatch(warning, /pg_stat_database/);
  });

  it("pg_unused_indexes: an empty pg_stat_database keeps the default view name", async () => {
    installStub("1.9", { empty: ["reset"] });
    const res = (await pgUnusedIndexes.handler({})) as StatsResponse;
    const warning = (res.data._warnings ?? [])[0] ?? "";
    // The mirror of the case above: the table/index tools must not inherit
    // pg_top_queries' source view, and must not grow a dealloc key from a
    // catalog that has no eviction concept.
    assert.match(warning, /pg_stat_database/);
    assert.doesNotMatch(warning, /pg_stat_statements_info/);
    assert.equal("dealloc" in res.data, false);
  });

  // ── SQL text the server evaluates, so a stub cannot prove it by rows ─────

  it("pg_top_queries: both views are qualified with the schema the extension lives in", async () => {
    // The install probe reads pg_catalog.pg_extension, which succeeds whatever
    // schema holds the extension. A bare view name then fails with 42P01 when
    // that schema is off the role's search_path -- contradicting the probe
    // that just passed. The quoted spelling is what regnamespace::text emits
    // for a name that needs quoting, and it must be pasted through untouched.
    installStub("1.9", { extSchema: '"Mon itoring"' });
    const res = (await pgTopQueries.handler({})) as StatsResponse;
    assert.equal(res.ok, true);
    const sqlOf = (c: StatsCategory) => seen.find((q) => categorize(q.sql) === c)?.sql ?? "";
    assert.match(sqlOf("ranking"), /FROM "Mon itoring"\.pg_stat_statements\n/);
    assert.match(sqlOf("info"), /FROM "Mon itoring"\.pg_stat_statements_info$/);
    assert.ok(
      pooled.some((q) => q.includes("extnamespace::regnamespace::text AS schema")),
      "the extension probe must ask for the schema",
    );
  });

  it("pg_top_queries: a NULL query text passes output validation instead of failing the tool", async () => {
    // pg_stat_statements returns query = NULL once its external query-text
    // file is lost or garbage-collected, and '<insufficient privilege>' for
    // another role's statement. The counters on such a row are still real, so
    // the row stays; the schema must accept it or the MCP layer rejects the
    // WHOLE result for one unreadable row.
    const base = rowsFor("FROM pg_stat_statements\n")[0] as Record<string, unknown>;
    installStub("1.9", {
      rankingRows: [
        { ...base, query: null },
        { ...base, query: "<insufficient privilege>" },
      ],
    });
    const res = (await pgTopQueries.handler({})) as StatsResponse;
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data.rows[0]?.query, null);
    const parsed = pgTopQueries.outputSchema!.safeParse(res.data);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
  });

  it("pg_top_queries: a probe row without a schema falls back to the bare view names", async () => {
    installStub("1.9");
    await pgTopQueries.handler({});
    const sqls = seen.map((q) => q.sql);
    assert.ok(sqls.some((q) => /FROM pg_stat_statements\n/.test(q)));
    assert.ok(sqls.some((q) => /FROM pg_stat_statements_info$/.test(q)));
  });

  it("statementsRelation qualifies only when a schema is known", () => {
    assert.equal(statementsRelation("monitoring", "pg_stat_statements"), "monitoring.pg_stat_statements");
    assert.equal(statementsRelation(null, "pg_stat_statements"), "pg_stat_statements");
    assert.equal(statementsRelation(undefined, "pg_stat_statements_info"), "pg_stat_statements_info");
    assert.equal(statementsRelation("", "pg_stat_statements"), "pg_stat_statements");
  });

  it("pg_seq_scan_tables: the ratio carries no precision cap", async () => {
    installStub("1.9");
    await pgSeqScanTables.handler({});
    const sql = seen.find((q) => categorize(q.sql) === "tables")?.sql ?? "";
    // numeric(10, 2) holds values below 10^8 only. A table seq-scanned 10^8
    // times against a single index scan -- the tool's headline offender --
    // raised 22003 there, and one such row failed the whole statement.
    // (Measured on PG 15/17: the round() form returns 100000000.)
    assert.match(sql, /ELSE round\(seq_scan::numeric \/ idx_scan, 2\)::float8\n\s+END AS ratio/);
    assert.doesNotMatch(sql, /numeric\(\d+,\s*\d+\)/, "a precision-capped cast is back in the row query");
  });

  it("pg_unused_indexes: every constraint-enforcing index kind is filtered out", async () => {
    installStub("1.9");
    await pgUnusedIndexes.handler({});
    const sql = seen.find((q) => categorize(q.sql) === "indexes")?.sql ?? "";
    // An EXCLUDE constraint's index is neither indisunique nor indisprimary,
    // so without its own predicate it is offered as a drop candidate while
    // enforcing a constraint on every write -- which the description promises
    // never happens.
    for (const flag of ["indisunique", "indisprimary", "indisexclusion"]) {
      assert.match(sql, new RegExp(`AND NOT i\\.${flag}\\b`), `${flag} indexes are not excluded`);
    }
    assert.match(
      pgUnusedIndexes.description,
      /PRIMARY KEY, EXCLUDE-constraint and ALL UNIQUE indexes are already excluded/,
    );
    // The query excludes EVERY unique index (NOT i.indisunique), not only a
    // UNIQUE constraint's index -- a standalone CREATE UNIQUE INDEX is excluded
    // too, so the description must say so or a caller reads its absence as a
    // bug.
    assert.match(pgUnusedIndexes.description, /standalone `CREATE UNIQUE INDEX`/);
  });

  it("pg_seq_scan_tables: a failed reset probe warns and keeps the rows", async () => {
    installStub("1.9", { failing: ["reset"] });
    const res = (await pgSeqScanTables.handler({})) as StatsResponse;
    assert.equal(res.ok, true);
    assert.equal(res.data.rows.length, 1, "the reset point is context; the rows are the answer");
    assert.equal(res.data.stats_reset, null);
    assert.equal(res.data.stats_reset_age_seconds, null);
    assert.match((res.data._warnings ?? []).join("\n"), /stats_reset lookup failed/);
  });

  // ── Truncation boundary ────────────────────────────────────────────────
  // Every capped stats query fetches limit + 1 rows and slices, so a result
  // ending exactly on the cap is NOT truncated.

  const topQueryRow = (i: number) => ({
    ...(rowsFor("FROM pg_stat_statements\n")[0] ?? {}),
    query: `SELECT ${i}`,
  });

  /** Override the stubbed row query with `n` distinct rows. */
  function withRowStub(n: number) {
    const client = stubClient(async (sql: string, params: unknown[] = []) => {
      seen.push({ sql, params });
      const category = categorize(sql);
      if (category === "ranking") {
        return { rows: Array.from({ length: n }, (_, i) => topQueryRow(i)) };
      }
      if (category === "tables") {
        return {
          rows: Array.from({ length: n }, (_, i) => ({
            ...(rowsFor("pg_stat_user_tables")[0] ?? {}),
            table: `t_${i}`,
          })),
        };
      }
      if (category === "indexes") {
        return {
          rows: Array.from({ length: n }, (_, i) => ({
            ...(rowsFor("pg_stat_user_indexes")[0] ?? {}),
            index: `idx_${i}`,
          })),
        };
      }
      return { rows: rowsFor(sql) };
    });
    stubConnect(() => client);
  }

  for (const [label, tool] of [
    ["pg_top_queries", pgTopQueries],
    ["pg_seq_scan_tables", pgSeqScanTables],
    ["pg_unused_indexes", pgUnusedIndexes],
  ] as const) {
    it(`${label}: omits truncated when the result fits exactly on the cap`, async () => {
      installStub("1.9");
      withRowStub(2);
      const res = (await tool.handler({ limit: 2 })) as StatsResponse;
      assert.equal(res.ok, true);
      assert.equal("truncated" in res.data, false);
      assert.equal(res.data.rows.length, 2);
      const parsed = tool.outputSchema.safeParse(res.data);
      assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
      // Zod STRIPS undeclared keys, so `.success` alone would pass even if the
      // schema had lost `truncated` -- assert the PARSED value.
      assert.equal((parsed.data as { truncated?: boolean }).truncated, undefined);
    });

    it(`${label}: sets truncated: true and slices to limit when the query returns limit + 1 rows`, async () => {
      installStub("1.9");
      withRowStub(3);
      const res = (await tool.handler({ limit: 2 })) as StatsResponse;
      assert.equal(res.ok, true);
      assert.equal(res.data.truncated, true);
      assert.equal(res.data.rows.length, 2, "the response must carry exactly `limit` rows");
      const parsed = tool.outputSchema.safeParse(res.data);
      assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
      // Declared, not merely tolerated: an undeclared `truncated` is stripped.
      assert.equal((parsed.data as { truncated?: boolean }).truncated, true);
    });
  }

  // ── What the handlers BIND, not just what the stub returns ──────────────
  // Truncation is measured by asking SQL for limit + 1 rows. A handler that
  // bound `limit` and still sliced would never see the extra row and could
  // never report truncation -- a stubbed row count cannot prove the bind.

  it("pg_top_queries binds limit + 1 into LIMIT $1", async () => {
    installStub("1.9");
    await pgTopQueries.handler({ limit: 2 });
    const q = seen.find((s) => categorize(s.sql) === "ranking");
    assert.deepEqual(q?.params, [3], "the ranking query must ask for one row past the cap");
    assert.match(q?.sql ?? "", /LIMIT \$1/);
  });

  it("pg_seq_scan_tables binds [minSize, limit + 1] (and schema as $3)", async () => {
    installStub("1.9");
    await pgSeqScanTables.handler({ limit: 2 });
    const noSchema = seen.find((s) => categorize(s.sql) === "tables");
    assert.deepEqual(noSchema?.params, [1000, 3], "default minSize with limit + 1 in $2");
    assert.match(noSchema?.sql ?? "", /LIMIT \$2/);

    installStub("1.9");
    await pgSeqScanTables.handler({ limit: 2, minSize: 0, schema: "public" });
    const withSchema = seen.find((s) => categorize(s.sql) === "tables");
    assert.deepEqual(withSchema?.params, [0, 3, "public"]);
  });

  it("pg_unused_indexes binds [maxScans, limit + 1] (and schema as $3)", async () => {
    installStub("1.9");
    await pgUnusedIndexes.handler({ limit: 2 });
    const noSchema = seen.find((s) => categorize(s.sql) === "indexes");
    assert.deepEqual(noSchema?.params, [10, 3], "default maxScans with limit + 1 in $2");
    assert.match(noSchema?.sql ?? "", /LIMIT \$2/);

    installStub("1.9");
    await pgUnusedIndexes.handler({ limit: 2, maxScans: 0, schema: "public" });
    const withSchema = seen.find((s) => categorize(s.sql) === "indexes");
    assert.deepEqual(withSchema?.params, [0, 3, "public"]);
  });

  // ── The pre-1.9 degraded envelopes carries truncation too ───────────────

  it("1.8: a cut ranking still reports truncated: true and slices, even with the info view missing", async () => {
    // The degraded branch builds its own envelope instead of going through
    // withStatsReset, so it has a SEPARATE place to forget the flag.
    const base = rowsFor("FROM pg_stat_statements\n")[0] ?? {};
    installStub("1.8", {
      rankingRows: [
        { ...base, query: "SELECT 0" },
        { ...base, query: "SELECT 1" },
        { ...base, query: "SELECT 2" },
      ],
    });
    const res = (await pgTopQueries.handler({ limit: 2 })) as StatsResponse;
    assert.equal(res.ok, true);
    assert.equal(res.data.truncated, true, "the 1.8 branch must report its own truncation");
    assert.equal(res.data.rows.length, 2, "and slice to exactly `limit` rows");
    assert.deepEqual(
      res.data.rows.map((r) => r.query),
      ["SELECT 0", "SELECT 1"],
    );
    const parsed = pgTopQueries.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
    assert.equal((parsed.data as { truncated?: boolean }).truncated, true, "declared in outputSchema");
    // The degraded warning is still there alongside it.
    assert.match((res.data._warnings ?? []).join("\n"), /pg_stat_statements_info/);
  });

  it("1.8: a ranking that fits on the cap omits truncated", async () => {
    const base = rowsFor("FROM pg_stat_statements\n")[0] ?? {};
    installStub("1.8", {
      rankingRows: [
        { ...base, query: "SELECT 0" },
        { ...base, query: "SELECT 1" },
      ],
    });
    const res = (await pgTopQueries.handler({ limit: 2 })) as StatsResponse;
    assert.equal(res.ok, true);
    assert.equal("truncated" in res.data, false);
    assert.equal(res.data.rows.length, 2);
  });
});
