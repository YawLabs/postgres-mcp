import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stubClient, stubConnect, stubPoolQuery, useStubbedPool } from "../test-helpers/pool-stub.js";
import { activityTools } from "./activity.js";

const pgActivity = activityTools.find((t) => t.name === "pg_activity")!;

// ─────────────────────────────────────────────────────────────────────────
// pg_activity WITHOUT a live DB.
//
// The tool is version-branched: the server version decides which columns the
// progress SQL may NAME (max_dead_tuples on PG15-16 vs max_dead_tuple_bytes on
// PG17+, delay_time on PG18+, mode/started_by on PG19+) and whether the
// pg_stat_progress_repack section and pg_wait_events join are issued at all.
// A stub that captures the emitted SQL is the only place the cross-version
// column references can be checked.
// ─────────────────────────────────────────────────────────────────────────

type ActivityCategory =
  | "version"
  | "vacuum"
  | "analyze"
  | "createIndex"
  | "cluster"
  | "repack"
  | "copy"
  | "baseBackup"
  | "waits"
  | "unknown";

function categorize(sql: string): ActivityCategory {
  if (sql.includes("server_version_num")) return "version";
  if (sql.includes("pg_stat_progress_vacuum")) return "vacuum";
  if (sql.includes("pg_stat_progress_analyze")) return "analyze";
  if (sql.includes("pg_stat_progress_create_index")) return "createIndex";
  if (sql.includes("pg_stat_progress_cluster")) return "cluster";
  if (sql.includes("pg_stat_progress_repack")) return "repack";
  if (sql.includes("pg_stat_progress_copy")) return "copy";
  if (sql.includes("pg_stat_progress_basebackup")) return "baseBackup";
  if (sql.includes("pg_stat_activity")) return "waits";
  return "unknown";
}

function rowsFor(category: ActivityCategory): Record<string, unknown>[] {
  switch (category) {
    case "vacuum":
      return [
        {
          pid: 100,
          datname: "app",
          relid: "16384",
          phase: "scanning heap",
          heap_blks_total: "1000",
          heap_blks_scanned: "400",
          heap_blks_vacuumed: "0",
          index_vacuum_count: "0",
        },
      ];
    case "waits":
      return [{ wait_event_type: "Lock", wait_event: "transactionid", sessions: "2" }];
    default:
      return [];
  }
}

interface ActivityResponse {
  ok: boolean;
  error?: string;
  data?: {
    server_version_num: number;
    progress: Record<string, Record<string, unknown>[] | undefined>;
    waits: Record<string, unknown>[];
    truncated?: boolean;
    _warnings?: string[];
  };
}

describe("pg_activity (stubbed connect, no live DB)", () => {
  let seen: { sql: string; params: unknown[] }[] = [];

  function installStub(versionNum: number | null = 190_000, failing: ActivityCategory[] = [], waitsRowCount?: number) {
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
      if (category === "waits" && waitsRowCount !== undefined) {
        const base = rowsFor(category)[0] ?? {};
        return { rows: Array.from({ length: waitsRowCount }, (_, i) => ({ ...base, wait_event: `Event${i}` })) };
      }
      return { rows: rowsFor(category) };
    });
    stubConnect(() => client);
  }

  function sqlFor(category: ActivityCategory): string {
    return seen.find((q) => categorize(q.sql) === category)?.sql ?? "";
  }

  useStubbedPool();

  it("PG19 issues every section, including repack and the pg_wait_events join", async () => {
    installStub(190_000);
    const res = (await pgActivity.handler({})) as ActivityResponse;
    assert.equal(res.ok, true);
    const categories = seen.map((q) => categorize(q.sql)).filter((c) => c !== "version");
    assert.deepEqual(categories.sort(), [
      "analyze",
      "baseBackup",
      "cluster",
      "copy",
      "createIndex",
      "repack",
      "vacuum",
      "waits",
    ]);
    assert.ok(res.data?.progress.repack, "PG19 response should carry progress.repack");
    assert.match(sqlFor("waits"), /LEFT JOIN pg_catalog\.pg_wait_events w/);
    assert.match(sqlFor("waits"), /w\.description AS description/);
  });

  // getServerVersionNum() caches process-wide, and useStubbedPool resets it
  // only between TESTS -- so each version gets its own `it`, never a loop over
  // versions inside one.
  // pg_wait_events was added in PostgreSQL 17, so the join is present on
  // PG17+ -- only PG15/16 (and an unknown version) lack it.
  for (const version of [170_000, 180_000]) {
    it(`PG${version / 10_000} omits repack but keeps the pg_wait_events join and the wait summary`, async () => {
      installStub(version);
      const res = (await pgActivity.handler({})) as ActivityResponse;
      assert.equal(res.ok, true);
      assert.equal(
        seen.some((q) => categorize(q.sql) === "repack"),
        false,
        "must not query repack",
      );
      assert.equal("repack" in (res.data?.progress ?? {}), false, "repack key must be absent below PG19");
      const waits = sqlFor("waits");
      assert.match(waits, /FROM pg_catalog\.pg_stat_activity a/);
      assert.match(waits, /LEFT JOIN pg_catalog\.pg_wait_events w/);
      assert.match(waits, /w\.description AS description/);
    });
  }

  for (const version of [150_000, 160_000]) {
    it(`PG${version / 10_000} omits repack and the pg_wait_events join but keeps the wait summary`, async () => {
      installStub(version);
      const res = (await pgActivity.handler({})) as ActivityResponse;
      assert.equal(res.ok, true);
      assert.equal("repack" in (res.data?.progress ?? {}), false, "repack key must be absent below PG19");
      const waits = sqlFor("waits");
      assert.match(waits, /FROM pg_catalog\.pg_stat_activity a/);
      assert.doesNotMatch(waits, /pg_wait_events/);
      assert.doesNotMatch(waits, /w\.description/);
    });
  }

  for (const version of [170_000, 180_000, 190_000]) {
    it(`PG${version / 10_000} uses the byte-based vacuum counters and never the PG15-16 tuple columns`, async () => {
      installStub(version);
      await pgActivity.handler({});
      const sql = sqlFor("vacuum");
      assert.match(sql, /max_dead_tuple_bytes::text AS max_dead_tuple_bytes/);
      assert.match(sql, /dead_tuple_bytes::text AS dead_tuple_bytes/);
      assert.match(sql, /num_dead_item_ids::text AS num_dead_item_ids/);
      assert.match(sql, /indexes_total::text AS indexes_total/);
      assert.match(sql, /indexes_processed::text AS indexes_processed/);
      assert.doesNotMatch(sql, /\bmax_dead_tuples\b/);
      assert.doesNotMatch(sql, /\bnum_dead_tuples\b/);
    });
  }

  it("PG15 uses the tuple-based vacuum counters and none of the PG17+ columns", async () => {
    installStub(150_000);
    const res = (await pgActivity.handler({})) as ActivityResponse;
    assert.equal(res.ok, true);
    const sql = sqlFor("vacuum");
    assert.match(sql, /max_dead_tuples::text AS max_dead_tuples/);
    assert.match(sql, /num_dead_tuples::text AS num_dead_tuples/);
    assert.doesNotMatch(sql, /max_dead_tuple_bytes|dead_tuple_bytes|num_dead_item_ids|indexes_total|indexes_processed/);
    assert.doesNotMatch(sql, /delay_time|started_by|\bmode\b/);
    assert.equal("repack" in (res.data?.progress ?? {}), false);
  });

  it("an unknown version (0) selects neither dead-tuple branch and omits PG17+ extras", async () => {
    installStub(null);
    const res = (await pgActivity.handler({})) as ActivityResponse;
    assert.equal(res.ok, true);
    const sql = sqlFor("vacuum");
    assert.doesNotMatch(sql, /max_dead_tuples|num_dead_tuples|max_dead_tuple_bytes|dead_tuple_bytes|num_dead_item_ids/);
    assert.doesNotMatch(sql, /delay_time|started_by/);
    assert.doesNotMatch(sqlFor("analyze"), /delay_time|started_by/);
    assert.doesNotMatch(sqlFor("copy"), /tuples_skipped/);
    assert.doesNotMatch(sqlFor("baseBackup"), /backup_type/);
    assert.doesNotMatch(sqlFor("waits"), /pg_wait_events/);
    assert.equal("repack" in (res.data?.progress ?? {}), false);
    assert.equal(res.data?.server_version_num, 0);
  });

  it("PG18 adds delay_time to vacuum and analyze, and not started_by or mode", async () => {
    installStub(180_000);
    await pgActivity.handler({});
    assert.match(sqlFor("vacuum"), /round\(delay_time::numeric, 2\)::float8 AS delay_time/);
    assert.match(sqlFor("analyze"), /round\(delay_time::numeric, 2\)::float8 AS delay_time/);
    assert.doesNotMatch(sqlFor("vacuum"), /started_by|\bmode\b/);
    assert.doesNotMatch(sqlFor("analyze"), /started_by/);
  });

  it("PG19 adds started_by and mode, tuples_skipped and backup_type", async () => {
    installStub(190_000);
    await pgActivity.handler({});
    assert.match(sqlFor("vacuum"), /\bmode,\s*started_by/);
    assert.match(sqlFor("analyze"), /started_by/);
    assert.match(sqlFor("copy"), /tuples_skipped::text AS tuples_skipped/);
    assert.match(sqlFor("baseBackup"), /backup_type/);
  });

  it("PG15 omits tuples_skipped and backup_type; PG17 adds tuples_skipped only", async () => {
    installStub(150_000);
    await pgActivity.handler({});
    assert.doesNotMatch(sqlFor("copy"), /tuples_skipped/);
    assert.doesNotMatch(sqlFor("baseBackup"), /backup_type/);
  });

  it("PG17 adds tuples_skipped to copy and not backup_type", async () => {
    installStub(170_000);
    await pgActivity.handler({});
    assert.match(sqlFor("copy"), /tuples_skipped::text AS tuples_skipped/);
    assert.doesNotMatch(sqlFor("baseBackup"), /backup_type/);
  });

  it("passes the limit to the waits query and re-applies the default for direct callers", async () => {
    installStub(190_000);
    await pgActivity.handler({});
    // limit + 1 so truncation is MEASURED, not guessed from the row count.
    assert.deepEqual(seen.find((q) => categorize(q.sql) === "waits")?.params, [21]);
    installStub(190_000);
    await pgActivity.handler({ limit: 5 });
    assert.deepEqual(seen.find((q) => categorize(q.sql) === "waits")?.params, [6]);
  });

  // The waits summary used to list idle clients (state='idle', wait event
  // Client/ClientRead), idle-in-transaction sessions (also Client/ClientRead)
  // and background workers (state NULL, Activity/*), so on a quiet server the
  // "busiest first" list was six main-loops and an idle client -- measured on
  // PG19. `state <> 'idle'` drops idle clients AND NULL-state background
  // workers (NULL <> 'idle' is not true); `state NOT LIKE 'idle in
  // transaction%'` drops idle-in-transaction and idle-in-transaction-aborted.
  it("excludes idle and idle-in-transaction sessions and background workers from the waits summary", async () => {
    for (const version of [150_000, 190_000]) {
      installStub(version);
      await pgActivity.handler({});
      const waits = sqlFor("waits");
      assert.match(waits, /AND a\.state <> 'idle'/, `PG${version / 10_000}`);
      assert.match(waits, /AND a\.state NOT LIKE 'idle in transaction%'/);
      // The filters must sit inside the WHERE, ahead of GROUP BY.
      const where = waits.slice(waits.indexOf("WHERE"), waits.indexOf("GROUP BY"));
      assert.match(where, /a\.state <> 'idle'/);
      assert.match(where, /a\.state NOT LIKE 'idle in transaction%'/);
    }
  });

  for (const version of [150_000, 170_000, 180_000, 190_000]) {
    it(`PG${version / 10_000}: the response passes the declared outputSchema`, async () => {
      installStub(version);
      const res = (await pgActivity.handler({})) as ActivityResponse;
      const parsed = pgActivity.outputSchema.safeParse(res.data);
      assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
    });
  }

  it("a failed section warns and leaves the other sections intact", async () => {
    installStub(190_000, ["vacuum", "waits"]);
    const res = (await pgActivity.handler({})) as ActivityResponse;
    assert.equal(res.ok, true);
    assert.deepEqual(res.data?.progress.vacuum, []);
    assert.deepEqual(res.data?.waits, []);
    const warnings = (res.data?._warnings ?? []).join("\n");
    assert.match(warnings, /vacuum fetch failed: permission denied/);
    assert.match(warnings, /waits fetch failed: permission denied/);
    assert.equal(res.data?.progress.analyze?.length, 0);
    const parsed = pgActivity.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
  });

  // PG19 only: the repack section WAS issued, so a failure warns and leaves it
  // as [] -- the key stays present (unlike below PG19, where it is absent
  // because the query was never issued).
  it("a failed repack fetch on PG19 warns and keeps repack as [] rather than an absent key", async () => {
    installStub(190_000, ["repack"]);
    const res = (await pgActivity.handler({})) as ActivityResponse;
    assert.equal(res.ok, true);
    assert.equal("repack" in (res.data?.progress ?? {}), true, "repack key must be present on PG19");
    assert.deepEqual(res.data?.progress.repack, []);
    const warnings = (res.data?._warnings ?? []).join("\n");
    assert.match(warnings, /repack fetch failed: permission denied/);
    assert.deepEqual(res.data?.waits, rowsFor("waits"));
    const parsed = pgActivity.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
  });

  // Truncation boundary: the waits query fetches limit + 1 rows and slices, so
  // a result ending exactly on the cap is NOT truncated.
  it("omits truncated when waits fits exactly on the cap", async () => {
    installStub(190_000, [], 2);
    const res = (await pgActivity.handler({ limit: 2 })) as ActivityResponse;
    assert.equal(res.ok, true);
    assert.equal("truncated" in (res.data ?? {}), false);
    assert.equal(res.data?.waits.length, 2);
    const parsed = pgActivity.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
    assert.equal((parsed.data as { truncated?: boolean } | undefined)?.truncated, undefined);
  });

  it("sets truncated: true and slices to limit when waits returns limit + 1 rows", async () => {
    installStub(190_000, [], 3);
    const res = (await pgActivity.handler({ limit: 2 })) as ActivityResponse;
    assert.equal(res.ok, true);
    assert.equal(res.data?.truncated, true);
    assert.equal(res.data?.waits.length, 2, "waits must carry exactly `limit` rows");
    assert.equal(res.data?.waits.at(-1)?.wait_event, "Event1");
    const parsed = pgActivity.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
    // Declared, not merely tolerated: Zod strips an undeclared key.
    assert.equal((parsed.data as { truncated?: boolean } | undefined)?.truncated, true);
  });

  it("a failed waits fetch is not reported as truncated", async () => {
    installStub(190_000, ["waits"]);
    const res = (await pgActivity.handler({})) as ActivityResponse;
    assert.equal(res.ok, true);
    assert.equal("truncated" in (res.data ?? {}), false);
    assert.deepEqual(res.data?.waits, []);
    // The failure is still surfaced -- and only through _warnings, which is
    // the signal that distinguishes "no waits" from "could not look".
    assert.match((res.data?._warnings ?? []).join("\n"), /waits fetch failed: permission denied/);
    const parsed = pgActivity.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
    assert.equal((parsed.data as { truncated?: boolean } | undefined)?.truncated, undefined);
  });
});
