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
    _warnings?: string[];
  };
}

describe("pg_server_stats (stubbed connect, no live DB)", () => {
  let seen: { sql: string; params: unknown[] }[] = [];

  function installStub(versionNum: number | null = 190_000, failing: StatsCategory[] = []) {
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
    assert.deepEqual(seen.find((q) => categorize(q.sql) === "autovacuum")?.params, [25]);
    assert.match(sqlFor("autovacuum"), /WHERE schemaname NOT IN \('pg_catalog', 'information_schema'\)/);

    installStub(190_000);
    await pgServerStats.handler({ autovacuumLimit: 7, includeSystem: true });
    assert.deepEqual(seen.find((q) => categorize(q.sql) === "autovacuum")?.params, [7]);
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
});
