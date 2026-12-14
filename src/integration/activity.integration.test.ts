// SERIALIZATION: these integration files MUST run serialized in one process
// (--test-concurrency=1 via scripts/run-tests.mjs). The pg pool, typeNameCache,
// and process.env are process-global singletons.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { PG17, PG19 } from "../api.js";
import { activityTools } from "../tools/activity.js";
import { serverStatsTools } from "../tools/server-stats.js";
import { settingsTools } from "../tools/settings.js";
import { integrationEnabled, probeServerVersionNum, setupFixtures, teardownFixtures } from "./fixtures.js";

const pgActivity = activityTools.find((t) => t.name === "pg_activity")!;
const pgServerStats = serverStatsTools.find((t) => t.name === "pg_server_stats")!;
const pgShowSettings = settingsTools.find((t) => t.name === "pg_show_settings")!;

// The unit suites match SQL by substring against a stub, so a column name
// that would 42703 on a real server, a bad cast, or a keyword alias all pass
// there. These call the real handlers against whichever server DATABASE_URL
// names (the WSL matrix runs PG15/17/18; the local Windows server is PG19).

describe("integration: pg_activity", { skip: !integrationEnabled() }, () => {
  before(setupFixtures);
  after(teardownFixtures);

  it("executes every progress query on this server and passes the outputSchema", async () => {
    const version = await probeServerVersionNum();
    const res = (await pgActivity.handler({})) as {
      ok: boolean;
      error?: string;
      data?: Record<string, unknown>;
    };
    assert.equal(res.ok, true, `expected ok, got error: ${res.error}`);
    const parsed = pgActivity.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, `outputSchema rejected: ${JSON.stringify(parsed.error?.issues)}`);
    const data = res.data as {
      server_version_num: number;
      progress: Record<string, unknown>;
      _warnings?: string[];
    };
    assert.equal(data.server_version_num, version);
    // Progress views are readable by any role; a 42703 (wrong column for this
    // version) would surface as a _warnings entry rather than a failure.
    assert.equal(data._warnings, undefined, `unexpected warnings: ${JSON.stringify(data._warnings)}`);
    if (version >= PG19) {
      assert.ok(Array.isArray(data.progress.repack), "PG19+ must carry progress.repack");
    } else {
      assert.equal("repack" in data.progress, false, "below PG19 progress.repack must be absent");
    }
  });

  it("sees a real VACUUM in progress (pg_stat_progress_vacuum) when one can be observed", async () => {
    // A VACUUM on a tiny table can finish between two statements, so this test
    // is best-effort: it asserts only that IF a vacuum row is visible the
    // handler's row shape parses. The SQL-executes assertion above is the
    // load-bearing one.
    const version = await probeServerVersionNum();
    const res = (await pgActivity.handler({ limit: 5 })) as {
      ok: boolean;
      data?: { progress: { vacuum: Record<string, unknown>[] } };
    };
    assert.equal(res.ok, true);
    for (const row of res.data?.progress.vacuum ?? []) {
      assert.equal(typeof row.pid, "number");
      if (version >= PG17) {
        assert.ok("max_dead_tuple_bytes" in row, "PG17+ vacuum rows carry the byte counters");
        assert.equal("max_dead_tuples" in row, false, "PG17+ must not carry the PG15-16 tuple columns");
      }
    }
  });

  it("drops idle ClientRead and background-worker waits, and gates description on PG17+", async () => {
    const version = await probeServerVersionNum();
    const res = (await pgActivity.handler({ limit: 50 })) as unknown as {
      ok: boolean;
      error?: string;
      data?: {
        waits: { wait_event_type: string; wait_event: string; description?: string | null; sessions: string }[];
        _warnings?: string[];
      };
    };
    assert.equal(res.ok, true, `expected ok, got error: ${res.error}`);
    const parsed = pgActivity.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, `outputSchema rejected: ${JSON.stringify(parsed.error?.issues)}`);
    assert.equal(res.data?._warnings, undefined, `unexpected warnings: ${JSON.stringify(res.data?._warnings)}`);

    // The waits query filters `a.state <> 'idle'` AND `a.state NOT LIKE 'idle
    // in transaction%'` (an idle session and an idle-in-transaction session
    // both sit on Client/ClientRead -- measured on PG19) and thereby also drops
    // background workers, whose state is NULL (e.g. Activity/IoWorkerMain). The
    // list is cluster-wide and legitimately EMPTY on an idle server, so every
    // assertion is per row and an empty array passes.
    for (const row of res.data?.waits ?? []) {
      const shape = JSON.stringify(row);
      assert.ok(
        !(row.wait_event_type === "Client" && row.wait_event === "ClientRead"),
        `idle ClientRead session leaked into waits: ${shape}`,
      );
      assert.ok(
        !(row.wait_event_type === "Activity" && /Main$|Hibernate$/.test(row.wait_event)),
        `background worker leaked into waits: ${shape}`,
      );
      assert.equal(typeof row.sessions, "string", `sessions must be bigint-as-text: ${shape}`);
      if (version >= PG17) {
        // Present as null when the pair is not in pg_wait_events; the KEY is
        // what the version gate controls.
        assert.ok(
          Object.hasOwn(row, "description"),
          `${row.wait_event_type}/${row.wait_event}: description key missing on PG17+, keys: ${Object.keys(row).join(", ")}`,
        );
      } else {
        assert.equal(
          Object.hasOwn(row, "description"),
          false,
          `${row.wait_event_type}/${row.wait_event}: description must be ABSENT below PG17 (server_version_num=${version})`,
        );
      }
    }
  });
});

describe("integration: pg_server_stats", { skip: !integrationEnabled() }, () => {
  before(setupFixtures);
  after(teardownFixtures);

  it("refuses below PG17 and returns the checkpointer row on PG17+", async () => {
    const version = await probeServerVersionNum();
    const res = (await pgServerStats.handler({})) as {
      ok: boolean;
      error?: string;
      data?: Record<string, unknown>;
    };
    if (version < PG17) {
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /requires PostgreSQL 17 or newer/);
      return;
    }
    assert.equal(res.ok, true, `expected ok, got error: ${res.error}`);
    const parsed = pgServerStats.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, `outputSchema rejected: ${JSON.stringify(parsed.error?.issues)}`);
    const data = res.data as {
      checkpointer: Record<string, unknown> | null;
      lock?: unknown[];
      recovery?: unknown;
      autovacuum_scores?: unknown[];
      _warnings?: string[];
    };
    assert.equal(data._warnings, undefined, `unexpected warnings: ${JSON.stringify(data._warnings)}`);
    assert.notEqual(data.checkpointer, null, "pg_stat_checkpointer must return its single row");
    if (version >= PG19) {
      assert.ok(Array.isArray(data.lock), "PG19+ carries lock");
      assert.ok(Array.isArray(data.autovacuum_scores), "PG19+ carries autovacuum_scores");
      assert.ok("recovery" in data, "PG19+ carries the recovery key (null on a primary)");
    } else {
      assert.equal("lock" in data, false, "below PG19 lock must be absent");
      assert.equal("recovery" in data, false, "below PG19 recovery must be absent");
      assert.equal("autovacuum_scores" in data, false, "below PG19 autovacuum_scores must be absent");
    }
  });
});

describe("integration: pg_show_settings", { skip: !integrationEnabled() }, () => {
  before(setupFixtures);
  after(teardownFixtures);

  it("executes all three catalogs against a real server and passes the outputSchema", async () => {
    const res = (await pgShowSettings.handler({ pattern: "work_mem" })) as {
      ok: boolean;
      error?: string;
      data?: { settings: { name: string; setting: string; source: string }[]; _warnings?: string[] };
    };
    assert.equal(res.ok, true, `expected ok, got error: ${res.error}`);
    const parsed = pgShowSettings.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, `outputSchema rejected: ${JSON.stringify(parsed.error?.issues)}`);
    const workMem = res.data?.settings.find((s) => s.name === "work_mem");
    assert.ok(workMem, `work_mem missing from pg_settings: ${JSON.stringify(res.data?.settings)}`);
    // The connecting role is a superuser on the integration clusters, so
    // pg_hba_file_rules and pg_file_settings are readable and the only
    // warnings possible are real failures.
    assert.equal(res.data?._warnings, undefined, `unexpected warnings: ${JSON.stringify(res.data?._warnings)}`);
  });

  it("sets truncated only when the limit cap actually cut pg_settings rows", async () => {
    // The handler fetches limit + 1 rows and sets truncated only when it got
    // MORE than limit (settings.ts:360-362) -- truncation is MEASURED, not
    // guessed from rows.length === limit. These assertions cover both arms
    // against the real catalog.
    const res = (await pgShowSettings.handler({ limit: 5 })) as {
      ok: boolean;
      error?: string;
      data?: { settings: { name: string }[]; truncated?: boolean; _warnings?: string[] };
    };
    assert.equal(res.ok, true, `expected ok, got error: ${res.error}`);
    const parsed = pgShowSettings.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, `outputSchema rejected: ${JSON.stringify(parsed.error?.issues)}`);
    // Every supported major exposes hundreds of GUCs, so a limit of 5 always
    // cuts rows.
    assert.equal(res.data?.settings.length, 5, "limit 5 must return exactly 5 settings");
    assert.equal(res.data?.truncated, true, "limit 5 must report truncated: true");

    // At the schema maximum (1000) the answer depends on the server's GUC
    // count (~420 on PG19): when the whole catalog came back, the truncated
    // key must be ABSENT. Written against the observed length so it holds on
    // any server, including one with exactly 1000 settings.
    const res2 = (await pgShowSettings.handler({ limit: 1000 })) as {
      ok: boolean;
      data?: { settings: { name: string }[]; truncated?: boolean };
    };
    assert.equal(res2.ok, true);
    const all = res2.data?.settings ?? [];
    assert.ok(all.length > 0, "limit 1000 must return settings");
    assert.equal(
      Object.hasOwn(res2.data ?? {}, "truncated"),
      all.length === 1000,
      `truncated key must be present iff the cap cut rows (returned ${all.length})`,
    );
    if (Object.hasOwn(res2.data ?? {}, "truncated")) {
      assert.equal(res2.data?.truncated, true);
    }

    // Default call: limit defaults to 200, so at most 200 rows and the key is
    // absent or the boolean true -- never false. When the 1000-row call
    // returned the whole catalog (< 1000 rows) the total is known, so the
    // default cap's bit can be asserted exactly instead of guessed.
    const res3 = (await pgShowSettings.handler({})) as {
      ok: boolean;
      data?: { settings: { name: string }[]; truncated?: boolean };
    };
    assert.equal(res3.ok, true);
    const def: { settings: unknown[]; truncated?: unknown } = res3.data ?? { settings: [] };
    assert.ok(def.settings.length > 0, "the default call must return settings");
    assert.ok(def.settings.length <= 200, `default limit is 200, got ${def.settings.length}`);
    assert.equal(
      typeof def.truncated === "boolean" || def.truncated === undefined,
      true,
      `truncated must be a boolean or absent, got ${JSON.stringify(def.truncated)}`,
    );
    if (Object.hasOwn(def, "truncated")) {
      assert.equal(def.truncated, true, "truncated is never emitted as false");
      assert.equal(def.settings.length, 200, "truncated: true means the 200-row cap bit");
    }
    if (all.length < 1000) {
      assert.equal(Object.hasOwn(def, "truncated"), all.length > 200, `server has ${all.length} settings`);
    }
  });
});
