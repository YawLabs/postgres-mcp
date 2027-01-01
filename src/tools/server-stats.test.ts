import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stubClient, stubConnect, stubPoolQuery, useStubbedPool } from "../test-helpers/pool-stub.js";
import { serverStatsTools } from "./server-stats.js";

const pgServerStats = serverStatsTools.find((t) => t.name === "pg_server_stats")!;

// ─────────────────────────────────────────────────────────────────────────
// pg_server_stats WITHOUT a live DB.
//
// Version-branched: pg_stat_checkpointer is PG17+, num_done / slru_written are
// PG18+ columns, and the lock / recovery / autovacuum_scores sections exist
// only on PG19+. The stub captures the emitted SQL so each version's column
// list can be checked, and the "too old" refusal is driven with a 0 / 150000
// probe.
// ─────────────────────────────────────────────────────────────────────────

type StatsCategory = "version" | "checkpointer" | "lock" | "recovery" | "autovacuum" | "unknown";

function categorize(sql: string): StatsCategory {
  if (sql.includes("server_version_num")) return "version";
  if (sql.includes("pg_stat_checkpointer")) return "checkpointer";
  if (sql.includes("pg_stat_lock")) return "lock";
  if (sql.includes("pg_stat_recovery")) return "recovery";
  if (sql.includes("pg_stat_autovacuum_scores")) return "autovacuum";
  return "unknown";
}

const CHECKPOINTER_ROW: Record<string, unknown> = {
  num_timed: "10",
  num_requested: "2",
  restartpoints_timed: "3",
  restartpoints_req: "1",
  restartpoints_done: "4",
  write_time: 12.5,
  sync_time: 3.25,
  buffers_written: "500",
  stats_reset: "2026-08-01 00:00:00+00",
};

const RECOVERY_ROW: Record<string, unknown> = {
  promote_triggered: false,
  last_replayed_read_lsn: "0/3000000",
  last_replayed_end_lsn: "0/3000100",
  last_replayed_tli: 1,
  replay_end_lsn: "0/3000100",
  replay_end_tli: 1,
  recovery_last_xact_time: "2026-12-08 10:00:00+00",
  current_chunk_start_time: null,
  pause_state: "not paused",
};

function rowsFor(category: StatsCategory): Record<string, unknown>[] {
  switch (category) {
    case "checkpointer":
      return [CHECKPOINTER_ROW];
    case "lock":
      return [
        {
          locktype: "relation",
          waits: "5",
          wait_time: 100.25,
          fastpath_exceeded: "0",
          stats_reset: "2026-08-01 00:00:00+00",
        },
      ];
    case "recovery":
      return [RECOVERY_ROW];
    case "autovacuum":
      return [
        {
          schema: "public",
          table: "orders",
          score: 0.9,
          xid_score: 0.1,
          mxid_score: 0,
          vacuum_score: 0.9,
          vacuum_insert_score: 0,
          analyze_score: 0.2,
          do_vacuum: true,
          do_analyze: false,
          for_wraparound: false,
        },
      ];
    default:
      return [];
  }
}

interface StatsResponse {
  ok: boolean;
  error?: string;
  data?: {
    server_version_num: number;
    checkpointer: Record<string, unknown> | null;
    lock?: Record<string, unknown>[];
    recovery?: Record<string, unknown> | null;
    autovacuum_scores?: Record<string, unknown>[];
    truncated?: boolean;
    _warnings?: string[];
  };
}

describe("pg_server_stats (stubbed connect, no live DB)", () => {
  let seen: { sql: string; params: unknown[] }[] = [];

  function installStub(
    versionNum: number | null = 190_000,
    failing: StatsCategory[] = [],
    autovacuumRowCount?: number,
  ) {
    seen = [];
    stubPoolQuery(async (text) => {
      seen.push({ sql: text, params: [] });
      if (versionNum === null) throw new Error("version probe unavailable");
      return { rows: text.includes("server_version_num") ? [{ v: String(versionNum) }] : [] };
    });
    const client = stubClient(async (sql: string, params: unknown[] = []) => {
      seen.push({ sql, params });
      const category = categorize(sql);
      if (failing.includes(category)) throw new Error("permission denied");
      if (category === "autovacuum" && autovacuumRowCount !== undefined) {
        const base = rowsFor(category)[0] ?? {};
        return { rows: Array.from({ length: autovacuumRowCount }, (_, i) => ({ ...base, table: `t_${i}` })) };
      }
      return { rows: rowsFor(category) };
    });
    stubConnect(() => client);
  }

  function sqlFor(category: StatsCategory): string {
    return seen.find((q) => categorize(q.sql) === category)?.sql ?? "";
  }

  useStubbedPool();

  it("refuses below PostgreSQL 17 with a message naming the server version", async () => {
    installStub(160_000);
    const res = (await pgServerStats.handler({})) as StatsResponse;
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /requires PostgreSQL 17 or newer/);
    assert.match(res.error ?? "", /server_version_num=160000/);
    assert.equal(
      seen.some((q) => categorize(q.sql) !== "version"),
      false,
      "no section query may run on PG16",
    );
  });

  it("reports a failed version probe as the connection problem, not 'too old'", async () => {
    installStub(null);
    const res = (await pgServerStats.handler({})) as StatsResponse;
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /version probe unavailable/);
    assert.doesNotMatch(res.error ?? "", /requires PostgreSQL 17/);
  });

  // A probe that got an ANSWER (empty rows -> NaN -> 0) leaves
  // getVersionProbeFailure() undefined, so the handler cannot blame the
  // connection and instead says the version could not be determined.
  it("an unparsable version probe (empty rows, no throw) reports 'could not be determined' and asks for a retry", async () => {
    seen = [];
    stubPoolQuery(async (text) => {
      seen.push({ sql: text, params: [] });
      return { rows: [] };
    });
    const client = stubClient(async (sql: string, params: unknown[] = []) => {
      seen.push({ sql, params });
      return { rows: rowsFor(categorize(sql)) };
    });
    stubConnect(() => client);
    const res = (await pgServerStats.handler({})) as StatsResponse;
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /requires PostgreSQL 17 or newer/);
    assert.match(res.error ?? "", /could not be determined/);
    assert.match(res.error ?? "", /server_version_num/);
  });

  it("PG17 issues only the checkpointer query and omits the PG19 keys", async () => {
    installStub(170_000);
    const res = (await pgServerStats.handler({})) as StatsResponse;
    assert.equal(res.ok, true);
    const categories = seen.map((q) => categorize(q.sql)).filter((c) => c !== "version");
    assert.deepEqual(categories, ["checkpointer"]);
    const sql = sqlFor("checkpointer");
    assert.doesNotMatch(sql, /num_done|slru_written/);
    assert.equal("lock" in (res.data ?? {}), false);
    assert.equal("recovery" in (res.data ?? {}), false);
    assert.equal("autovacuum_scores" in (res.data ?? {}), false);
    const parsed = pgServerStats.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
  });

  it("PG18 adds num_done and slru_written to the checkpointer query, still no PG19 sections", async () => {
    installStub(180_000);
    const res = (await pgServerStats.handler({})) as StatsResponse;
    assert.equal(res.ok, true);
    const sql = sqlFor("checkpointer");
    assert.match(sql, /num_done::text AS num_done/);
    assert.match(sql, /slru_written::text AS slru_written/);
    assert.equal("lock" in (res.data ?? {}), false);
  });

  it("PG19 issues all four sections and returns the full response", async () => {
    installStub(190_000);
    const res = (await pgServerStats.handler({})) as StatsResponse;
    assert.equal(res.ok, true);
    const categories = seen.map((q) => categorize(q.sql)).filter((c) => c !== "version");
    assert.deepEqual(categories.sort(), ["autovacuum", "checkpointer", "lock", "recovery"]);
    assert.deepEqual(res.data?.lock, rowsFor("lock"));
    assert.deepEqual(res.data?.recovery, RECOVERY_ROW);
    assert.equal(res.data?.autovacuum_scores?.length, 1);
    const parsed = pgServerStats.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
  });

  it("passes autovacuumLimit and applies the default for direct callers; includeSystem controls the filter", async () => {
    installStub(190_000);
    await pgServerStats.handler({});
    // limit + 1 so truncation is MEASURED, not guessed from the row count.
    assert.deepEqual(seen.find((q) => categorize(q.sql) === "autovacuum")?.params, [26]);
    assert.match(sqlFor("autovacuum"), /WHERE schemaname NOT IN \('pg_catalog', 'information_schema'\)/);

    installStub(190_000);
    await pgServerStats.handler({ autovacuumLimit: 7, includeSystem: true });
    assert.deepEqual(seen.find((q) => categorize(q.sql) === "autovacuum")?.params, [8]);
    assert.doesNotMatch(sqlFor("autovacuum"), /NOT IN \('pg_catalog'/);
  });

  it("a null recovery row on a primary passes the schema (recovery is null, not absent)", async () => {
    installStub(190_000);
    const res = (await pgServerStats.handler({})) as StatsResponse;
    assert.equal(res.ok, true);
    // The stub returns the RECOVERY_ROW; override the recovery query to return [].
    seen = [];
    const client = stubClient(async (sql: string) => {
      if (categorize(sql) === "recovery") return { rows: [] };
      return { rows: rowsFor(categorize(sql)) };
    });
    stubConnect(() => client);
    const empty = (await pgServerStats.handler({})) as StatsResponse;
    assert.equal(empty.data?.recovery, null);
    const parsed = pgServerStats.outputSchema.safeParse(empty.data);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
  });

  it("each PG19 section fails independently into _warnings", async () => {
    installStub(190_000, ["lock", "recovery", "autovacuum"]);
    const res = (await pgServerStats.handler({})) as StatsResponse;
    assert.equal(res.ok, true);
    assert.deepEqual(res.data?.lock, []);
    assert.equal(res.data?.recovery, null);
    assert.deepEqual(res.data?.autovacuum_scores, []);
    const warnings = (res.data?._warnings ?? []).join("\n");
    assert.match(warnings, /lock fetch failed: permission denied/);
    assert.match(warnings, /recovery fetch failed: permission denied/);
    assert.match(warnings, /autovacuum_scores fetch failed: permission denied/);
    assert.notEqual(res.data?.checkpointer, null);
    const parsed = pgServerStats.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
  });

  it("a failed checkpointer fetch yields checkpointer: null plus a warning", async () => {
    installStub(190_000, ["checkpointer"]);
    const res = (await pgServerStats.handler({})) as StatsResponse;
    assert.equal(res.ok, true);
    assert.equal(res.data?.checkpointer, null);
    assert.match((res.data?._warnings ?? []).join("\n"), /checkpointer fetch failed: permission denied/);
    const parsed = pgServerStats.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
  });

  // Truncation boundary: autovacuum_scores fetches autovacuumLimit + 1 rows and
  // slices, so a result ending exactly on the cap is NOT truncated.
  it("omits truncated when autovacuum_scores fits exactly on the cap", async () => {
    installStub(190_000, [], 2);
    const res = (await pgServerStats.handler({ autovacuumLimit: 2 })) as StatsResponse;
    assert.equal(res.ok, true);
    assert.equal("truncated" in (res.data ?? {}), false);
    assert.equal(res.data?.autovacuum_scores?.length, 2);
    const parsed = pgServerStats.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
    assert.equal((parsed.data as { truncated?: boolean })?.truncated, undefined);
  });

  it("sets truncated: true and slices to autovacuumLimit when the query returns limit + 1 rows", async () => {
    installStub(190_000, [], 3);
    const res = (await pgServerStats.handler({ autovacuumLimit: 2 })) as StatsResponse;
    assert.equal(res.ok, true);
    assert.equal(res.data?.truncated, true);
    assert.equal(res.data?.autovacuum_scores?.length, 2, "autovacuum_scores must carry exactly `autovacuumLimit` rows");
    assert.equal((res.data?.autovacuum_scores?.at(-1) as { table?: string })?.table, "t_1");
    const parsed = pgServerStats.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
    // Declared, not merely tolerated: Zod strips an undeclared key.
    assert.equal((parsed.data as { truncated?: boolean })?.truncated, true);
  });

  it("a failed autovacuum_scores fetch is not reported as truncated", async () => {
    installStub(190_000, ["autovacuum"]);
    const res = (await pgServerStats.handler({})) as StatsResponse;
    assert.equal(res.ok, true);
    assert.equal("truncated" in (res.data ?? {}), false);
    assert.deepEqual(res.data?.autovacuum_scores, []);
  });

  // The autovacuum_scores cap must not disturb the sibling PG19 sections: they
  // are separate sub-queries, and a caller reading `lock` / `recovery` after a
  // cut still needs them intact.
  it("PG19 with a cut autovacuum_scores keeps lock and recovery intact", async () => {
    installStub(190_000, [], 3);
    const res = (await pgServerStats.handler({ autovacuumLimit: 2 })) as StatsResponse;
    assert.equal(res.ok, true);
    assert.equal(res.data?.truncated, true);
    assert.deepEqual(res.data?.lock, rowsFor("lock"), "the lock section must be untouched by the cap");
    assert.deepEqual(res.data?.recovery, RECOVERY_ROW, "the recovery row must be untouched by the cap");
    assert.ok((res.data?.autovacuum_scores?.length ?? 0) === 2, "autovacuum_scores carries exactly the cap");
    const parsed = pgServerStats.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
    const d = parsed.data as {
      truncated?: boolean;
      lock?: unknown[];
      recovery?: unknown;
    };
    assert.equal(d.truncated, true);
    assert.deepEqual(d.lock, rowsFor("lock"));
    assert.deepEqual(d.recovery, RECOVERY_ROW);
  });

  // Below PG19 there is no pg_stat_autovacuum_scores view at all. A stub that
  // hands back more rows than the limit anyway must not make the flag fire --
  // the section was never issued, so there is nothing the cap could have cut.
  it("below PG19 with an over-limit autovacuum stub, truncated is still never set", async () => {
    installStub(180_000, [], 5);
    const res = (await pgServerStats.handler({ autovacuumLimit: 2 })) as StatsResponse;
    assert.equal(res.ok, true);
    assert.equal("truncated" in (res.data ?? {}), false);
    assert.equal("autovacuum_scores" in (res.data ?? {}), false, "the key stays absent below PG19");
  });

  // The rendered `truncated` description must name its own knob. A duplicated
  // template (the "raise ... to see the rest" phrase appearing twice, or the
  // generic `limit` pasted in where `autovacuumLimit` belongs) reads as a tool
  // bug in the description rather than an instruction.
  it("the `truncated` description names autovacuumLimit, not the generic limit, and says 'to see the rest' once", () => {
    const desc = pgServerStats.outputSchema.shape.truncated.description ?? "";
    assert.ok(desc.length > 0, "the field must carry a description");
    assert.doesNotMatch(desc, /raise `limit` to see the rest/, "pg_server_stats' knob is autovacuumLimit");
    assert.match(desc, /raise `autovacuumLimit` to see the rest/);
    const hits = desc.match(/to see the rest/g) ?? [];
    assert.equal(hits.length, 1, `the phrase repeats ${hits.length}x: ${desc}`);
    assert.equal(desc.match(/`autovacuumLimit`/g)?.length, 2, `knob should appear twice: ${desc}`);
  });
});
