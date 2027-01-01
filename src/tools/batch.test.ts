import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import pg from "pg";
import { runWithRequestSignal } from "../api.js";
import { stubClient, stubConnect, stubPoolQuery, useStubbedPool } from "../test-helpers/pool-stub.js";
import { batchTools } from "./batch.js";

const pgBatch = batchTools.find((t) => t.name === "pg_batch")!;

const pgError = (message: string, code: string) => Object.assign(new Error(message), { code });

function installStubs(respond: (sql: string) => unknown = () => undefined): string[] {
  const seen: string[] = [];
  stubPoolQuery(() => Promise.resolve({ rows: [], fields: [], rowCount: 0 }));
  stubConnect(() =>
    stubClient(async (config: unknown) => {
      const sql = typeof config === "string" ? config : ((config as { text?: string }).text ?? "");
      seen.push(sql);
      const answer = respond(sql);
      if (answer !== undefined) return answer;
      if (sql.startsWith("SELECT pg_backend_pid")) return { rows: [{ pid: 4242 }], fields: [], rowCount: 1 };
      if (sql.startsWith("DECLARE"))
        return Promise.reject(Object.assign(new Error("syntax error at or near"), { code: "42601" }));
      if (sql.startsWith("FETCH"))
        return { rows: [{ n: 1 }], fields: [{ name: "n", dataTypeID: 23 }], command: "FETCH", rowCount: 1 };
      if (
        sql === "DISCARD ALL" ||
        sql === "BEGIN" ||
        sql === "COMMIT" ||
        sql === "ROLLBACK" ||
        sql.startsWith("SET ") ||
        sql.startsWith("SAVEPOINT") ||
        sql.startsWith("RELEASE") ||
        sql.startsWith("CLOSE") ||
        sql.startsWith("ROLLBACK TO")
      ) {
        return { rows: [], fields: [], command: sql.split(" ")[0], rowCount: 0 };
      }
      return { rows: [], fields: [], command: "", rowCount: 0 };
    }),
  );
  return seen;
}

describe("pg_batch tool (stubbed pool)", () => {
  useStubbedPool();
  const original = process.env.ALLOW_WRITES;
  beforeEach(() => {
    process.env.ALLOW_WRITES = "1";
  });
  afterEach(() => {
    if (original === undefined) delete process.env.ALLOW_WRITES;
    else process.env.ALLOW_WRITES = original;
  });

  it("is registered with write annotations so it joins the approval class", () => {
    assert.equal(pgBatch.annotations.readOnlyHint, false);
    assert.equal(pgBatch.annotations.destructiveHint, true);
    assert.match(pgBatch.description, /commit.*DESTRUCTIVE|DESTRUCTIVE.*commit/is);
    assert.match(pgBatch.description, /ALLOW_WRITES=1/);
  });

  it("refuses when ALLOW_WRITES is off", async () => {
    delete process.env.ALLOW_WRITES;
    const seen = installStubs();
    const res = (await pgBatch.handler({ sql: "SELECT 1; SELECT 2", mode: "commit" })) as {
      ok: boolean;
      error?: string;
    };
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /ALLOW_WRITES/);
    assert.equal(seen.length, 0);
  });

  it("defaults mode to rollback and runs inside one transaction that rolls back", async () => {
    const seen = installStubs();
    const res = (await pgBatch.handler({ sql: "SELECT 1; SELECT 2" })) as {
      ok: boolean;
      error?: string;
      data?: { mode: string; rolled_back: boolean; statements: { index: number }[] };
    };
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data?.mode, "rollback");
    assert.equal(res.data?.rolled_back, true);
    assert.equal(res.data?.statements.length, 2);
    assert.ok(seen.includes("ROLLBACK"));
    assert.ok(!seen.includes("COMMIT"));
  });

  it("dry_run: true is rejected together with mode commit", async () => {
    installStubs();
    const res = (await pgBatch.handler({ sql: "SELECT 1", mode: "commit", dry_run: true })) as {
      ok: boolean;
      error?: string;
    };
    assert.equal(res.ok, false, "dry_run conflicts with commit");
    assert.match(res.error ?? "", /dry_run.*conflicts.*mode: "commit"|conflicts with `mode: "commit"`/);
  });

  it("dry_run: true with no mode runs rollback", async () => {
    installStubs();
    const res = (await pgBatch.handler({ sql: "SELECT 1", dry_run: true })) as {
      ok: boolean;
      error?: string;
      data?: { mode: string; rolled_back: boolean };
    };
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data?.mode, "rollback");
    assert.equal(res.data?.rolled_back, true);
  });

  it("commit mode commits and reports per-statement results", async () => {
    const seen = installStubs((sql) =>
      sql === "SELECT 1"
        ? { rows: [{ a: 1 }], fields: [{ name: "a", dataTypeID: 23 }], command: "SELECT", rowCount: 1 }
        : undefined,
    );
    const res = (await pgBatch.handler({ sql: "SELECT 1; SELECT 2", mode: "commit" })) as {
      ok: boolean;
      error?: string;
      data?: { statements: { index: number; verb: string; rows: unknown[] }[]; rolled_back: boolean };
    };
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data?.rolled_back, false);
    assert.deepEqual(
      res.data?.statements.map((s) => s.index),
      [0, 1],
    );
    assert.equal(res.data?.statements[0]?.verb, "SELECT");
    assert.deepEqual(res.data?.statements[0]?.rows, [{ a: 1 }]);
    assert.ok(seen.includes("COMMIT"));
  });

  it("commit mode surfaces the failing statement and rolls back", async () => {
    installStubs((sql) => (sql === "SELECT 1 / 0" ? Promise.reject(pgError("division by zero", "22012")) : undefined));
    const res = (await pgBatch.handler({ sql: "SELECT 1; SELECT 1 / 0; SELECT 3", mode: "commit" })) as {
      ok: boolean;
      error?: string;
      data?: { failed?: { index: number; sql: string; error: string } };
    };
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data?.failed?.index, 1);
    assert.equal(res.data?.failed?.sql, "SELECT 1 / 0");
    assert.match(res.data?.failed?.error ?? "", /division by zero/);
  });

  it("autocommit mode marks each statement committed and lists committed indices", async () => {
    const seen = installStubs();
    const res = (await pgBatch.handler({
      sql: "VACUUM t; CREATE INDEX CONCURRENTLY i ON t (a)",
      mode: "autocommit",
    })) as {
      ok: boolean;
      error?: string;
      data?: { committed?: number[]; statements: { committed?: boolean }[] };
    };
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(res.data?.committed, [0, 1]);
    assert.equal(res.data?.statements[0]?.committed, true);
    assert.ok(!seen.includes("BEGIN"));
  });

  it("forwards max_rows and timeout_ms and reports a clamped limit", async () => {
    process.env.POSTGRES_MAX_ROWS = "10";
    installStubs((sql) => {
      if (sql.startsWith("DECLARE")) return { rows: [], fields: [], command: "DECLARE", rowCount: 0 };
      return sql.startsWith("FETCH") ? { rows: [], fields: [], command: "FETCH", rowCount: 0 } : undefined;
    });
    try {
      const res = (await pgBatch.handler({ sql: "SELECT 1", mode: "commit", max_rows: 500, timeout_ms: 250 })) as {
        ok: boolean;
        data?: { limits?: { max_rows?: number; requested_max_rows?: number } };
      };
      assert.equal(res.ok, true);
      assert.deepEqual(res.data?.limits, { max_rows: 10, requested_max_rows: 500 });
    } finally {
      delete process.env.POSTGRES_MAX_ROWS;
    }
  });

  it("dry_run: true with mode autocommit resolves to rollback", async () => {
    const seen = installStubs();
    const res = (await pgBatch.handler({ sql: "SELECT 1; SELECT 2", mode: "autocommit", dry_run: true })) as {
      ok: boolean;
      error?: string;
      data?: { mode: string; rolled_back: boolean; statements: { committed?: boolean }[] };
    };
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data?.mode, "rollback", "dry_run wins over autocommit");
    assert.equal(res.data?.rolled_back, true);
    assert.equal(res.data?.statements[0]?.committed, undefined, "not autocommit: no committed flag");
    assert.ok(seen.includes("BEGIN"), JSON.stringify(seen));
    assert.ok(seen.includes("ROLLBACK"), JSON.stringify(seen));
    assert.ok(!seen.includes("COMMIT"), JSON.stringify(seen));
  });

  it("rollback mode mid-script failure keeps earlier statements and reports the rollback note", async () => {
    installStubs((sql) => (sql === "SELECT 1 / 0" ? Promise.reject(pgError("division by zero", "22012")) : undefined));
    const res = (await pgBatch.handler({ sql: "SELECT 1; SELECT 1 / 0; SELECT 3" })) as {
      ok: boolean;
      error?: string;
      data?: { failed?: { index: number; sql: string; error: string }; rolled_back: boolean; note: string };
    };
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data?.failed?.index, 1);
    assert.match(res.data?.failed?.error ?? "", /division by zero/);
    assert.equal(res.data?.rolled_back, true);
    assert.match(res.data?.note ?? "", /^rollback:/);
    assert.doesNotMatch(res.data?.note ?? "", /statement 1 failed/);
  });

  it("clamps timeout_ms above POSTGRES_STATEMENT_TIMEOUT_MS and reports it in limits", async () => {
    process.env.POSTGRES_STATEMENT_TIMEOUT_MS = "5000";
    const seen = installStubs();
    try {
      const res = (await pgBatch.handler({ sql: "SELECT 1", mode: "commit", timeout_ms: 999_999 })) as {
        ok: boolean;
        error?: string;
        data?: { limits?: { timeout_ms?: number; requested_timeout_ms?: number } };
      };
      assert.equal(res.ok, true, res.error);
      assert.deepEqual(res.data?.limits, { timeout_ms: 5000, requested_timeout_ms: 999_999 });
      // clamped to the cap, so no SET LOCAL above it is sent
      assert.ok(!seen.some((s) => s.startsWith("SET LOCAL statement_timeout")), JSON.stringify(seen));
    } finally {
      delete process.env.POSTGRES_STATEMENT_TIMEOUT_MS;
    }
  });

  it("rollback success data passes the advertised outputSchema", async () => {
    installStubs((sql) =>
      sql === "SELECT 1"
        ? { rows: [{ a: 1 }], fields: [{ name: "a", dataTypeID: 23 }], command: "SELECT", rowCount: 1 }
        : undefined,
    );
    const res = (await pgBatch.handler({ sql: "SELECT 1; SELECT 2" })) as {
      ok: boolean;
      data?: Record<string, unknown>;
    };
    assert.equal(res.ok, true);
    const parsed = pgBatch.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, `outputSchema rejected: ${JSON.stringify(parsed.error?.issues)}`);
    assert.equal(parsed.data?.rolled_back, true);
    assert.match(parsed.data?.note ?? "", /rolled back; nothing was committed/);
    assert.equal(parsed.data?.statements.length, 2);
  });

  it("commit failure data passes the advertised outputSchema, failed included", async () => {
    installStubs((sql) => (sql === "SELECT 1 / 0" ? Promise.reject(pgError("division by zero", "22012")) : undefined));
    const res = (await pgBatch.handler({ sql: "SELECT 1; SELECT 1 / 0", mode: "commit" })) as {
      ok: boolean;
      data?: Record<string, unknown>;
    };
    assert.equal(res.ok, true);
    const parsed = pgBatch.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, `outputSchema rejected: ${JSON.stringify(parsed.error?.issues)}`);
    assert.equal(parsed.data?.failed?.index, 1);
    assert.match(parsed.data?.failed?.error ?? "", /division by zero/);
    assert.equal(parsed.data?.rolled_back, true, "commit mode that failed rolls back");
  });

  it("autocommit data passes the advertised outputSchema, committed included", async () => {
    installStubs();
    const res = (await pgBatch.handler({
      sql: "VACUUM t; CREATE INDEX CONCURRENTLY i ON t (a)",
      mode: "autocommit",
    })) as { ok: boolean; data?: Record<string, unknown> };
    assert.equal(res.ok, true);
    const parsed = pgBatch.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, `outputSchema rejected: ${JSON.stringify(parsed.error?.issues)}`);
    assert.deepEqual(parsed.data?.committed, [0, 1]);
    assert.equal(parsed.data?.statements[0]?.committed, true);
    assert.equal(parsed.data?.rolled_back, false);
  });

  it("clamped limits and truncated data pass the advertised outputSchema", async () => {
    process.env.POSTGRES_MAX_ROWS = "10";
    installStubs((sql) => {
      if (sql.startsWith("DECLARE")) return { rows: [], fields: [], command: "DECLARE", rowCount: 0 };
      return sql.startsWith("FETCH")
        ? {
            rows: Array.from({ length: 11 }, (_, i) => ({ n: i + 1 })),
            fields: [{ name: "n", dataTypeID: 23 }],
            command: "FETCH",
            rowCount: 11,
          }
        : undefined;
    });
    try {
      const res = (await pgBatch.handler({ sql: "SELECT generate_series(1, 100)", mode: "commit", max_rows: 500 })) as {
        ok: boolean;
        data?: Record<string, unknown>;
      };
      assert.equal(res.ok, true);
      const parsed = pgBatch.outputSchema.safeParse(res.data);
      assert.equal(parsed.success, true, `outputSchema rejected: ${JSON.stringify(parsed.error?.issues)}`);
      assert.equal(parsed.data?.statements[0]?.truncated, true, "truncated must survive the schema");
      assert.deepEqual(parsed.data?.limits, { max_rows: 10, requested_max_rows: 500 });
    } finally {
      delete process.env.POSTGRES_MAX_ROWS;
    }
  });

  // Same seam as api.test.ts's "request cancellation" cases: the dispatcher's
  // socket destroy is a no-op on a stub with no `connection.stream`, so the
  // in-flight query never settles -- guard.aborted is what ends the race.
  it("cancels the backend and fails the call when the request signal aborts mid-batch", async () => {
    const controller = new AbortController();
    const cancelled: { sql: string; params: unknown[] }[] = [];
    const originalClientQuery = pg.Client.prototype.query;
    const originalClientConnect = pg.Client.prototype.connect;
    const originalClientEnd = pg.Client.prototype.end;
    pg.Client.prototype.connect = (() => Promise.resolve()) as unknown as typeof pg.Client.prototype.connect;
    pg.Client.prototype.query = ((sql: string, params: unknown[]) => {
      cancelled.push({ sql, params });
      return Promise.resolve({ rows: [{ cancelled: true }], rowCount: 1 });
    }) as unknown as typeof pg.Client.prototype.query;
    pg.Client.prototype.end = (() => Promise.resolve()) as typeof pg.Client.prototype.end;
    let firstStatementRan = false;
    const seen = installStubs((sql) => {
      if (sql === "SELECT 1 / 0") {
        firstStatementRan = true;
        controller.abort();
        return new Promise(() => {});
      }
      return undefined;
    });
    try {
      const res = (await runWithRequestSignal(controller.signal, () =>
        pgBatch.handler({ sql: "SELECT 1; SELECT 1 / 0; SELECT 3", mode: "commit" }),
      )) as { ok: boolean; error?: string; data?: { statements: unknown[] } };
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /cancelled/i);
      assert.ok(firstStatementRan, "the batch was actually in flight");
      assert.equal(res.data, undefined, "an aborted batch returns no per-statement results");
      assert.deepEqual(cancelled, [{ sql: "SELECT pg_cancel_backend($1) AS cancelled", params: [4242] }]);
      assert.ok(!seen.includes("SELECT 3"), "nothing after the cancelled statement was sent");
      assert.ok(!seen.includes("COMMIT"), JSON.stringify(seen));
    } finally {
      pg.Client.prototype.query = originalClientQuery;
      pg.Client.prototype.connect = originalClientConnect;
      pg.Client.prototype.end = originalClientEnd;
    }
  });
});
