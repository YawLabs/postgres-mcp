import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { stubClient, stubConnect, stubPoolQuery, useStubbedPool } from "../test-helpers/pool-stub.js";
import { queryTools } from "./query.js";

const pgReadonly = queryTools.find((t) => t.name === "pg_readonly")!;
const pgQuery = queryTools.find((t) => t.name === "pg_query")!;

/**
 * Stub the pool seams a `pg_query` / `pg_readonly` call reaches: the checked-
 * out client (which records every statement) and the pool-level query the
 * pg_type lookup makes. `client` answers with `respond` for user statements,
 * and the transaction scaffolding / backend pid otherwise.
 */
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
      // Default to the DIRECT-exec path (DECLARE refuses with 42601, the
      // measured non-cursorable answer) so a plain statement's rows come from
      // the statement itself; a cursor test opts in by answering DECLARE.
      if (sql.startsWith("DECLARE"))
        return Promise.reject(Object.assign(new Error("syntax error at or near"), { code: "42601" }));
      if (sql.startsWith("FETCH")) return { rows: [{ n: 1 }], fields: [], command: "FETCH", rowCount: 1 };
      if (
        sql.startsWith("SAVEPOINT") ||
        sql.startsWith("RELEASE") ||
        sql.startsWith("CLOSE") ||
        sql.startsWith("ROLLBACK") ||
        sql.startsWith("SET ") ||
        sql === "BEGIN" ||
        sql === "BEGIN READ ONLY" ||
        sql === "COMMIT" ||
        sql === "DISCARD ALL"
      ) {
        return { rows: [], fields: [], command: sql.split(" ")[0], rowCount: 0 };
      }
      return { rows: [], fields: [], rowCount: 0 };
    }),
  );
  return seen;
}

describe("pg_query / pg_readonly per-call limits and dry_run (stubbed pool)", () => {
  useStubbedPool();
  const ENV_KEYS = ["ALLOW_WRITES", "POSTGRES_MAX_ROWS", "POSTGRES_STATEMENT_TIMEOUT_MS"] as const;
  const saved = new Map<string, string | undefined>();
  beforeEach(() => {
    for (const k of ENV_KEYS) saved.set(k, process.env[k]);
    process.env.POSTGRES_MAX_ROWS = "10";
    process.env.POSTGRES_STATEMENT_TIMEOUT_MS = "30000";
    delete process.env.ALLOW_WRITES;
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      const v = saved.get(k);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("pg_query applies a lower max_rows and reports truncated: true", async () => {
    installStubs((sql) => {
      if (sql.startsWith("DECLARE")) return { rows: [], fields: [], command: "DECLARE", rowCount: 0 };
      return sql.startsWith("FETCH")
        ? { rows: [{ n: 1 }, { n: 2 }, { n: 3 }], fields: [], command: "FETCH", rowCount: 3 }
        : undefined;
    });
    const res = (await pgQuery.handler({ sql: "SELECT generate_series(1, 100)", max_rows: 2 })) as {
      ok: boolean;
      data?: { rows: unknown[]; truncated?: boolean };
    };
    assert.equal(res.ok, true);
    assert.equal(res.data?.rows.length, 2);
    assert.equal(res.data?.truncated, true);
  });

  it("pg_query clamps max_rows above POSTGRES_MAX_ROWS and reports limits", async () => {
    installStubs((sql) => {
      if (sql.startsWith("DECLARE")) return { rows: [], fields: [], command: "DECLARE", rowCount: 0 };
      return sql.startsWith("FETCH") ? { rows: [], fields: [], command: "FETCH", rowCount: 0 } : undefined;
    });
    const res = (await pgQuery.handler({ sql: "SELECT 1", max_rows: 9999 })) as {
      ok: boolean;
      data?: { limits?: { max_rows?: number; requested_max_rows?: number } };
    };
    assert.equal(res.ok, true);
    assert.deepEqual(res.data?.limits, { max_rows: 10, requested_max_rows: 9999 });
  });

  it("pg_query applies timeout_ms as SET LOCAL statement_timeout", async () => {
    const seen = installStubs();
    const res = (await pgQuery.handler({ sql: "SELECT 1", timeout_ms: 300 })) as { ok: boolean };
    assert.equal(res.ok, true);
    assert.ok(seen.includes("SET LOCAL statement_timeout = 300"), JSON.stringify(seen));
  });

  it("pg_readonly applies max_rows and timeout_ms too", async () => {
    const seen = installStubs((sql) => {
      if (sql.startsWith("DECLARE")) return { rows: [], fields: [], command: "DECLARE", rowCount: 0 };
      return sql.startsWith("FETCH")
        ? { rows: [{ n: 1 }, { n: 2 }, { n: 3 }], fields: [], command: "FETCH", rowCount: 3 }
        : undefined;
    });
    const res = (await pgReadonly.handler({ sql: "SELECT generate_series(1, 100)", max_rows: 2, timeout_ms: 400 })) as {
      ok: boolean;
      data?: { rows: unknown[]; truncated?: boolean };
    };
    assert.equal(res.ok, true);
    assert.equal(res.data?.rows.length, 2);
    assert.equal(res.data?.truncated, true);
    assert.ok(seen.includes("SET LOCAL statement_timeout = 400"), JSON.stringify(seen));
  });

  it("pg_query dry_run is refused when ALLOW_WRITES is unset (same gate as the write path)", async () => {
    const seen = installStubs();
    const res = (await pgQuery.handler({ sql: "UPDATE t SET a = 1 RETURNING a", dry_run: true })) as {
      ok: boolean;
      error?: string;
    };
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /^Write blocked: ALLOW_WRITES is not set/);
    assert.equal(seen.length, 0, "no connection should have been checked out");
  });

  it("pg_query dry_run runs the statement, rolls back, and reports rolled_back: true with a note", async () => {
    process.env.ALLOW_WRITES = "1";
    const seen = installStubs((sql) =>
      sql === "UPDATE t SET a = 1 RETURNING a"
        ? { rows: [{ a: 1 }], fields: [{ name: "a", dataTypeID: 23 }], command: "UPDATE", rowCount: 1 }
        : undefined,
    );
    const res = (await pgQuery.handler({ sql: "UPDATE t SET a = 1 RETURNING a", dry_run: true })) as {
      ok: boolean;
      error?: string;
      data?: { rows: { a: number }[]; rowCount: number | null; rolled_back?: boolean; note?: string; command?: string };
    };
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(res.data?.rows, [{ a: 1 }]);
    assert.equal(res.data?.rowCount, 1, "the affected-row count is reported");
    assert.equal(res.data?.rolled_back, true);
    assert.match(res.data?.note ?? "", /rolled back; nothing was committed/);
    const t = seen;
    assert.ok(t.includes("ROLLBACK"), JSON.stringify(t));
    assert.ok(!t.includes("COMMIT"), JSON.stringify(t));
  });

  it("pg_query dry_run is allowed on a read-only statement and simply rolls back", async () => {
    process.env.ALLOW_WRITES = "1";
    const seen = installStubs((sql) =>
      sql === "SELECT 1 AS n"
        ? { rows: [{ n: 1 }], fields: [{ name: "n", dataTypeID: 23 }], command: "SELECT", rowCount: 1 }
        : undefined,
    );
    const res = (await pgQuery.handler({ sql: "SELECT 1 AS n", dry_run: true })) as {
      ok: boolean;
      error?: string;
      data?: { rows: unknown[]; rolled_back?: boolean };
    };
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(res.data?.rows, [{ n: 1 }]);
    assert.equal(res.data?.rolled_back, true);
    assert.ok(seen.includes("ROLLBACK"));
    assert.ok(!seen.includes("COMMIT"));
  });

  it("pg_query without dry_run still COMMITs a write when ALLOW_WRITES is set", async () => {
    process.env.ALLOW_WRITES = "1";
    const seen = installStubs((sql) =>
      sql === "UPDATE t SET a = 1" ? { rows: [], fields: [], command: "UPDATE", rowCount: 1 } : undefined,
    );
    const res = (await pgQuery.handler({ sql: "UPDATE t SET a = 1" })) as {
      ok: boolean;
      data?: { rolled_back?: boolean };
    };
    assert.equal(res.ok, true);
    assert.equal(res.data?.rolled_back, undefined);
    assert.ok(seen.includes("COMMIT"));
  });

  it("pg_query dry_run data passes the advertised outputSchema, rolled_back/note included", async () => {
    process.env.ALLOW_WRITES = "1";
    installStubs((sql) =>
      sql === "UPDATE t SET a = 1 RETURNING a"
        ? { rows: [{ a: 1 }], fields: [{ name: "a", dataTypeID: 23 }], command: "UPDATE", rowCount: 1 }
        : undefined,
    );
    const res = (await pgQuery.handler({ sql: "UPDATE t SET a = 1 RETURNING a", dry_run: true })) as {
      ok: boolean;
      data?: Record<string, unknown>;
    };
    assert.equal(res.ok, true);
    const parsed = pgQuery.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, `outputSchema rejected: ${JSON.stringify(parsed.error?.issues)}`);
    assert.equal(parsed.data?.rolled_back, true, "rolled_back must survive the schema, not be stripped");
    assert.match(parsed.data?.note ?? "", /rolled back; nothing was committed/);
    assert.deepEqual(parsed.data?.rows, [{ a: 1 }]);
  });

  it("pg_query normal result data passes the advertised outputSchema", async () => {
    installStubs((sql) =>
      sql === "SELECT 1 AS n"
        ? { rows: [{ n: 1 }], fields: [{ name: "n", dataTypeID: 23 }], command: "SELECT", rowCount: 1 }
        : undefined,
    );
    const res = (await pgQuery.handler({ sql: "SELECT 1 AS n" })) as { ok: boolean; data?: Record<string, unknown> };
    assert.equal(res.ok, true);
    const parsed = pgQuery.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, `outputSchema rejected: ${JSON.stringify(parsed.error?.issues)}`);
    assert.deepEqual(parsed.data?.rows, [{ n: 1 }]);
    assert.equal(parsed.data?.command, "SELECT");
    assert.equal(parsed.data?.rolled_back, undefined);
  });

  it("pg_query truncation data passes the advertised outputSchema, truncated surviving", async () => {
    installStubs((sql) => {
      if (sql.startsWith("DECLARE")) return { rows: [], fields: [], command: "DECLARE", rowCount: 0 };
      return sql.startsWith("FETCH")
        ? { rows: [{ n: 1 }, { n: 2 }, { n: 3 }], fields: [], command: "FETCH", rowCount: 3 }
        : undefined;
    });
    const res = (await pgQuery.handler({ sql: "SELECT generate_series(1, 100)", max_rows: 2 })) as {
      ok: boolean;
      data?: Record<string, unknown>;
    };
    assert.equal(res.ok, true);
    const parsed = pgQuery.outputSchema.safeParse(res.data);
    assert.equal(parsed.success, true, `outputSchema rejected: ${JSON.stringify(parsed.error?.issues)}`);
    assert.equal(parsed.data?.truncated, true, "truncated must survive the schema, not be stripped");
    assert.equal(parsed.data?.rows.length, 2);
  });

  it("pg_query dry_run when the statement itself errors returns ok:false with no rolled_back/note", async () => {
    process.env.ALLOW_WRITES = "1";
    installStubs((sql) =>
      sql === "UPDATE missing SET a = 1"
        ? Promise.reject(Object.assign(new Error('relation "missing" does not exist'), { code: "42P01" }))
        : undefined,
    );
    const res = (await pgQuery.handler({ sql: "UPDATE missing SET a = 1", dry_run: true })) as {
      ok: boolean;
      error?: string;
      data?: Record<string, unknown>;
    };
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /relation "missing" does not exist/);
    assert.match(res.error ?? "", /42P01/);
    assert.equal(res.data, undefined, "no data, so no rolled_back or note");
  });
});
