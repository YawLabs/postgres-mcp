// SERIALIZATION: see the note at the top of query.integration.test.ts. This
// file rebuilds the shared pool and mutates process.env between tests, so it
// must run serialized with the rest of the integration files.
//
// Coverage for the four pg_query / pg_batch features that only a live server
// can prove: dry_run rollback, raw date/timestamp text, per-call limits +
// truncation, and pg_batch's three modes (including VACUUM and CREATE INDEX
// CONCURRENTLY, which need the autocommit path).

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { runInternal, shutdown } from "../api.js";
import { batchTools } from "../tools/batch.js";
import { queryTools } from "../tools/query.js";
import { integrationEnabled } from "./fixtures.js";

const SCHEMA = "pgmcp_features_test";
const pgQuery = queryTools.find((t) => t.name === "pg_query");
const pgReadonly = queryTools.find((t) => t.name === "pg_readonly");
const pgBatch = batchTools.find((t) => t.name === "pg_batch");
if (!pgQuery || !pgReadonly || !pgBatch) throw new Error("pg_query, pg_readonly and pg_batch must be defined");

type QueryEnvelope = {
  ok: boolean;
  error?: string;
  data?: {
    rows: Record<string, unknown>[];
    rowCount: number | null;
    fields: { name: string; dataTypeID: number; dataTypeName?: string }[];
    truncated?: boolean;
    rolled_back?: boolean;
    note?: string;
    limits?: { max_rows?: number; requested_max_rows?: number; timeout_ms?: number; requested_timeout_ms?: number };
  };
};

type BatchEnvelope = {
  ok: boolean;
  error?: string;
  data?: {
    mode: string;
    rolled_back: boolean;
    note: string;
    statements: {
      index: number;
      verb: string;
      rowCount: number | null;
      rows: Record<string, unknown>[];
      truncated?: boolean;
      committed?: boolean;
    }[];
    failed?: { index: number; sql: string; error: string };
    committed?: number[];
    limits?: { max_rows?: number; requested_max_rows?: number };
  };
};

const ENV_KEYS = [
  "ALLOW_WRITES",
  "POSTGRES_MAX_ROWS",
  "POSTGRES_QUERY_DEADLINE_MS",
  "POSTGRES_STATEMENT_TIMEOUT_MS",
] as const;

describe("integration: pg_query / pg_readonly / pg_batch features", { skip: !integrationEnabled() }, () => {
  const savedEnv = new Map<string, string | undefined>();

  before(async () => {
    for (const k of ENV_KEYS) savedEnv.set(k, process.env[k]);
    const dropped = await runInternal(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    assert.equal(dropped.ok, true, dropped.error);
    const created = await runInternal(`CREATE SCHEMA ${SCHEMA}`);
    assert.equal(created.ok, true, created.error);
    const t = await runInternal(`CREATE TABLE ${SCHEMA}.dryrun (id INT PRIMARY KEY, label TEXT, d DATE, ts TIMESTAMP)`);
    assert.equal(t.ok, true, t.error);
    const seeded = await runInternal(
      `INSERT INTO ${SCHEMA}.dryrun (id, label, d, ts) VALUES
        (1, 'keep', DATE '2026-03-01', TIMESTAMP '2026-03-01 12:34:56.789'),
        (2, 'keep2', DATE '2026-03-02', TIMESTAMP '2026-03-02 00:00:00')`,
    );
    assert.equal(seeded.ok, true, seeded.error);
  });

  after(async () => {
    await runInternal(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    for (const k of ENV_KEYS) {
      const v = savedEnv.get(k);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await shutdown();
  });

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      const v = savedEnv.get(k);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  describe("Feature 1: dry_run", () => {
    it("UPDATE ... RETURNING with dry_run leaves the row unchanged and reports rowCount", async () => {
      process.env.ALLOW_WRITES = "1";
      const res = (await pgQuery!.handler({
        sql: `UPDATE ${SCHEMA}.dryrun SET label = 'changed' WHERE id = 1 RETURNING id, label`,
        dry_run: true,
      })) as QueryEnvelope;
      assert.equal(res.ok, true, res.error);
      assert.deepEqual(
        res.data?.rows,
        [{ id: 1, label: "changed" }],
        "the dry run returns what the UPDATE would have returned",
      );
      assert.equal(res.data?.rowCount, 1, "the affected-row count is reported");
      assert.equal(res.data?.rolled_back, true);
      assert.match(res.data?.note ?? "", /rolled back; nothing was committed/);

      const after = (await pgQuery!.handler({
        sql: `SELECT label FROM ${SCHEMA}.dryrun WHERE id = 1`,
      })) as QueryEnvelope;
      assert.equal(after.ok, true, after.error);
      assert.equal(after.data?.rows[0]?.label, "keep", "the UPDATE must have been rolled back");
    });

    it("dry_run requires ALLOW_WRITES (same gate as the write path)", async () => {
      delete process.env.ALLOW_WRITES;
      const res = (await pgQuery!.handler({
        sql: `UPDATE ${SCHEMA}.dryrun SET label = 'changed' WHERE id = 1`,
        dry_run: true,
      })) as QueryEnvelope;
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /ALLOW_WRITES/);
    });

    it("dry_run on a read-only statement is allowed and just rolls back", async () => {
      process.env.ALLOW_WRITES = "1";
      const res = (await pgQuery!.handler({ sql: "SELECT 42 AS answer", dry_run: true })) as QueryEnvelope;
      assert.equal(res.ok, true, res.error);
      assert.deepEqual(res.data?.rows, [{ answer: 42 }]);
      assert.equal(res.data?.rolled_back, true);
    });
  });

  describe("Feature 2: DATE / TIMESTAMP raw text", () => {
    it("DATE comes back as postgres's exact string, not a shifted ISO instant", async () => {
      const res = (await pgQuery!.handler({ sql: "SELECT DATE '2026-03-01' AS d" })) as QueryEnvelope;
      assert.equal(res.ok, true, res.error);
      assert.strictEqual(res.data?.rows[0]?.d, "2026-03-01");
    });

    it("TIMESTAMP WITHOUT TIME ZONE keeps its text, including fractional seconds", async () => {
      const res = (await pgQuery!.handler({
        sql: "SELECT TIMESTAMP '2026-03-01 12:34:56.789' AS ts",
      })) as QueryEnvelope;
      assert.equal(res.ok, true, res.error);
      assert.strictEqual(res.data?.rows[0]?.ts, "2026-03-01 12:34:56.789");
    });

    it("DATE[] and TIMESTAMP[] array columns come back as raw text arrays", async () => {
      const res = (await pgQuery!.handler({
        sql: "SELECT ARRAY[DATE '2026-03-01', DATE '2026-03-02'] AS ds, ARRAY[TIMESTAMP '2026-03-01 01:02:03'] AS tss",
      })) as QueryEnvelope;
      assert.equal(res.ok, true, res.error);
      assert.deepEqual(res.data?.rows[0]?.ds, ["2026-03-01", "2026-03-02"]);
      assert.deepEqual(res.data?.rows[0]?.tss, ["2026-03-01 01:02:03"]);
    });

    it("reads DATE and TIMESTAMP columns back unshifted from a real table", async () => {
      const res = (await pgQuery!.handler({
        sql: `SELECT id, d, ts FROM ${SCHEMA}.dryrun WHERE id = 1`,
      })) as QueryEnvelope;
      assert.equal(res.ok, true, res.error);
      assert.strictEqual(res.data?.rows[0]?.d, "2026-03-01");
      assert.strictEqual(res.data?.rows[0]?.ts, "2026-03-01 12:34:56.789");
    });
  });

  describe("Feature 4: per-call max_rows / timeout_ms and truncated flag", () => {
    it("a generate_series hitting max_rows returns truncated: true and only max_rows rows", async () => {
      const res = (await pgQuery!.handler({
        sql: "SELECT generate_series(1, 100) AS i",
        max_rows: 5,
      })) as QueryEnvelope;
      assert.equal(res.ok, true, res.error);
      assert.equal(res.data?.rows.length, 5);
      assert.equal(res.data?.truncated, true);
      assert.equal(res.data?.rowCount, 5);
    });

    it("max_rows above POSTGRES_MAX_ROWS is clamped and reported in limits", async () => {
      const original = process.env.POSTGRES_MAX_ROWS;
      process.env.POSTGRES_MAX_ROWS = "3";
      try {
        const res = (await pgQuery!.handler({
          sql: "SELECT generate_series(1, 100) AS i",
          max_rows: 50,
        })) as QueryEnvelope;
        assert.equal(res.ok, true, res.error);
        assert.equal(res.data?.rows.length, 3);
        assert.equal(res.data?.truncated, true);
        assert.deepEqual(res.data?.limits, { max_rows: 3, requested_max_rows: 50 });
      } finally {
        if (original === undefined) delete process.env.POSTGRES_MAX_ROWS;
        else process.env.POSTGRES_MAX_ROWS = original;
      }
    });

    it("pg_readonly honors max_rows and reports truncated: true", async () => {
      const res = (await pgReadonly!.handler({
        sql: "SELECT generate_series(1, 100) AS i",
        max_rows: 4,
      })) as QueryEnvelope;
      assert.equal(res.ok, true, res.error);
      assert.equal(res.data?.rows.length, 4);
      assert.equal(res.data?.truncated, true);
    });

    it("timeout_ms=100 on pg_sleep(2) errors with a statement timeout", async () => {
      const res = (await pgQuery!.handler({
        sql: "SELECT pg_sleep(2)",
        timeout_ms: 100,
      })) as QueryEnvelope;
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /statement timeout|canceling statement/i);
    });

    it("timeout_ms=100 on pg_readonly also errors with a statement timeout", async () => {
      const res = (await pgReadonly!.handler({
        sql: "SELECT pg_sleep(2)",
        timeout_ms: 100,
      })) as QueryEnvelope;
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /statement timeout|canceling statement/i);
    });

    it("a per-call timeout_ms does not leak to the next pooled call", async () => {
      const slow = (await pgQuery!.handler({ sql: "SELECT pg_sleep(0.05)", timeout_ms: 1000 })) as QueryEnvelope;
      assert.equal(slow.ok, true, slow.error);
      // A later call with no timeout_ms must run under the configured timeout
      // (30 s default), so a 0.5 s sleep succeeds even though the previous
      // call set a 1 s LOCAL timeout. If the LOCAL had leaked as a session
      // value, this would still succeed -- so assert the SET LOCAL was
      // transaction-scoped by a query that reads the session value.
      const guc = (await pgQuery!.handler({ sql: "SHOW statement_timeout" })) as QueryEnvelope;
      assert.equal(guc.ok, true, guc.error);
      assert.notEqual(guc.data?.rows[0]?.statement_timeout, "1s", "SET LOCAL must not change the session setting");
      assert.notEqual(guc.data?.rows[0]?.statement_timeout, "100ms");
    });
  });

  describe("Feature 3: pg_batch", () => {
    it("commit mode runs a multi-statement script in one transaction and commits it", async () => {
      delete process.env.ALLOW_WRITES;
      const refused = (await pgBatch!.handler({
        sql: `CREATE TABLE ${SCHEMA}.batch_commit (id INT)`,
        mode: "commit",
      })) as BatchEnvelope;
      assert.equal(refused.ok, false);
      assert.match(refused.error ?? "", /ALLOW_WRITES/);

      process.env.ALLOW_WRITES = "1";
      const res = (await pgBatch!.handler({
        sql: `DROP TABLE IF EXISTS ${SCHEMA}.batch_commit;
              CREATE TABLE ${SCHEMA}.batch_commit (id INT PRIMARY KEY);
              INSERT INTO ${SCHEMA}.batch_commit (id) VALUES (1), (2);
              SELECT count(*)::int AS n FROM ${SCHEMA}.batch_commit`,
        mode: "commit",
      })) as BatchEnvelope;
      assert.equal(res.ok, true, res.error);
      assert.equal(res.data?.rolled_back, false);
      assert.equal(res.data?.failed, undefined);
      assert.deepEqual(
        res.data?.statements.map((s) => s.verb),
        ["DROP", "CREATE", "INSERT", "SELECT"],
      );
      assert.deepEqual(res.data?.statements[3]?.rows, [{ n: 2 }]);

      const check = (await pgQuery!.handler({
        sql: `SELECT count(*)::int AS n FROM ${SCHEMA}.batch_commit`,
      })) as QueryEnvelope;
      assert.equal(check.data?.rows[0]?.n, 2, "the committed batch really landed");
    });

    it("commit mode rolls back everything when a mid-script statement fails, naming it", async () => {
      process.env.ALLOW_WRITES = "1";
      const res = (await pgBatch!.handler({
        sql: `CREATE TABLE ${SCHEMA}.batch_fail (id INT PRIMARY KEY);
              INSERT INTO ${SCHEMA}.batch_fail (id) VALUES (1);
              INSERT INTO ${SCHEMA}.batch_fail (id) VALUES (1);
              SELECT 'never'`,
        mode: "commit",
      })) as BatchEnvelope;
      assert.equal(res.ok, true, res.error);
      assert.equal(res.data?.failed?.index, 2);
      assert.match(res.data?.failed?.sql ?? "", /INSERT INTO .*batch_fail/);
      assert.match(res.data?.failed?.error ?? "", /duplicate key value/);
      // The earlier statements ran but were rolled back -- and the report says
      // so: `rolled_back` is true and the note names the failure rather than
      // claiming "every statement ran ... that was committed".
      assert.equal(res.data?.rolled_back, true, "a failed commit mode rolls back and must say so");
      assert.match(res.data?.note ?? "", /rolled back/i);
      assert.doesNotMatch(res.data?.note ?? "", /transaction that was committed/);
      assert.deepEqual(
        res.data?.statements.map((s) => s.index),
        [0, 1],
      );
      const exists = (await pgQuery!.handler({
        sql: `SELECT to_regclass('${SCHEMA}.batch_fail') AS t`,
      })) as QueryEnvelope;
      assert.equal(exists.data?.rows[0]?.t, null, "the whole transaction must have been rolled back");
    });

    it("rollback mode previews a migration without persisting it", async () => {
      process.env.ALLOW_WRITES = "1";
      const res = (await pgBatch!.handler({
        sql: `CREATE TABLE ${SCHEMA}.batch_preview (id INT);
              INSERT INTO ${SCHEMA}.batch_preview (id) VALUES (1);
              SELECT count(*)::int AS n FROM ${SCHEMA}.batch_preview`,
        mode: "rollback",
      })) as BatchEnvelope;
      assert.equal(res.ok, true, res.error);
      assert.equal(res.data?.rolled_back, true);
      assert.deepEqual(res.data?.statements[2]?.rows, [{ n: 1 }], "the preview sees its own writes");
      const exists = (await pgQuery!.handler({
        sql: `SELECT to_regclass('${SCHEMA}.batch_preview') AS t`,
      })) as QueryEnvelope;
      assert.equal(exists.data?.rows[0]?.t, null, "rollback mode must not persist the CREATE TABLE");
    });

    it("autocommit mode runs VACUUM and CREATE INDEX CONCURRENTLY, which refuse a transaction block", async () => {
      process.env.ALLOW_WRITES = "1";
      // pg_query itself cannot run VACUUM (25001), proving the point the
      // autocommit mode exists for.
      const viaQuery = (await pgQuery!.handler({ sql: `VACUUM ${SCHEMA}.dryrun` })) as QueryEnvelope;
      assert.equal(viaQuery.ok, false, "VACUUM must still be refused through pg_query");
      assert.match(viaQuery.error ?? "", /25001|transaction block/);

      const res = (await pgBatch!.handler({
        sql: `VACUUM ${SCHEMA}.dryrun;
              CREATE INDEX CONCURRENTLY dryrun_label_idx ON ${SCHEMA}.dryrun (label);`,
        mode: "autocommit",
      })) as BatchEnvelope;
      assert.equal(res.ok, true, res.error);
      assert.equal(res.data?.failed, undefined);
      assert.deepEqual(res.data?.committed, [0, 1]);
      assert.deepEqual(
        res.data?.statements.map((s) => s.verb),
        ["VACUUM", "CREATE"],
      );
      const idx = (await pgQuery!.handler({
        sql: `SELECT to_regclass('${SCHEMA}.dryrun_label_idx') AS i`,
      })) as QueryEnvelope;
      assert.notEqual(idx.data?.rows[0]?.i, null, "the concurrently-built index exists");
    });

    it("autocommit mode stops on the first error and reports which statements already committed", async () => {
      process.env.ALLOW_WRITES = "1";
      await runInternal(`DROP TABLE IF EXISTS ${SCHEMA}.batch_auto`);
      const res = (await pgBatch!.handler({
        sql: `CREATE TABLE ${SCHEMA}.batch_auto (id INT PRIMARY KEY);
              INSERT INTO ${SCHEMA}.batch_auto (id) VALUES (1);
              INSERT INTO ${SCHEMA}.batch_auto (id) VALUES (1);
              INSERT INTO ${SCHEMA}.batch_auto (id) VALUES (2)`,
        mode: "autocommit",
      })) as BatchEnvelope;
      assert.equal(res.ok, true, res.error);
      assert.equal(res.data?.failed?.index, 2);
      assert.match(res.data?.failed?.error ?? "", /duplicate key value/);
      assert.deepEqual(res.data?.committed, [0, 1]);
      const check = (await pgQuery!.handler({
        sql: `SELECT count(*)::int AS n FROM ${SCHEMA}.batch_auto`,
      })) as QueryEnvelope;
      assert.equal(check.data?.rows[0]?.n, 1, "the committed statements stay; the failed one and after did not run");
    });

    it("dry_run: true runs the script as rollback", async () => {
      process.env.ALLOW_WRITES = "1";
      const res = (await pgBatch!.handler({
        sql: `SELECT 1 AS a; SELECT 2 AS b`,
        dry_run: true,
      })) as BatchEnvelope;
      assert.equal(res.ok, true, res.error);
      assert.equal(res.data?.mode, "rollback");
      assert.equal(res.data?.rolled_back, true);
      assert.deepEqual(
        res.data?.statements.map((s) => s.rows),
        [[{ a: 1 }], [{ b: 2 }]],
      );
    });

    it("splits around dollar-quoted function bodies", async () => {
      process.env.ALLOW_WRITES = "1";
      await runInternal(`DROP FUNCTION IF EXISTS ${SCHEMA}.batch_fn()`);
      const res = (await pgBatch!.handler({
        sql: `CREATE FUNCTION ${SCHEMA}.batch_fn() RETURNS int LANGUAGE plpgsql AS $body$
              BEGIN
                RETURN 7;
              END;
              $body$;
              SELECT ${SCHEMA}.batch_fn() AS n`,
        mode: "commit",
      })) as BatchEnvelope;
      assert.equal(res.ok, true, res.error);
      assert.equal(res.data?.statements.length, 2, JSON.stringify(res.data?.statements));
      assert.deepEqual(res.data?.statements[1]?.rows, [{ n: 7 }]);
    });

    it("refuses BEGIN in autocommit instead of reporting rows committed that the connection reset rolls back", async () => {
      // Measured before the fix: `BEGIN; CREATE TABLE ...; INSERT ...` in
      // autocommit returned ok:true, committed:[0,1,2], and the table did not
      // exist afterwards. The refusal must arrive before anything is sent, and
      // the table (if it were created) must not exist after.
      process.env.ALLOW_WRITES = "1";
      const res = (await pgBatch!.handler({
        sql: `BEGIN; CREATE TABLE ${SCHEMA}.batch_begin_auto (id INT); INSERT INTO ${SCHEMA}.batch_begin_auto (id) VALUES (1)`,
        mode: "autocommit",
      })) as BatchEnvelope;
      assert.equal(res.ok, false, "BEGIN must be refused in autocommit");
      assert.match(res.error ?? "", /autocommit.*does not own|does not own.*transaction/i);
      const exists = (await pgQuery!.handler({
        sql: `SELECT to_regclass('${SCHEMA}.batch_begin_auto') AS t`,
      })) as QueryEnvelope;
      assert.equal(exists.data?.rows[0]?.t, null);
    });
  });
});
