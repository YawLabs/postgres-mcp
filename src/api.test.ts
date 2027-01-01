import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import pg from "pg";
import {
  connectionConfig,
  errorMessage,
  formatPgError,
  getApplicationName,
  getConnectionTimeoutMs,
  getIdleInTransactionTimeoutMs,
  getLockTimeoutMs,
  getMaxRows,
  getPool,
  getPoolMax,
  getQueryDeadlineMs,
  getServerVersionNum,
  getSslConfig,
  getStatementTimeoutMs,
  isWritesAllowed,
  RAW_TEMPORAL_TYPE_OIDS,
  runBatch,
  runReadOnly,
  runReadWrite,
  runReadWriteRollback,
  runWithRequestSignal,
  safeResolveTypeNames,
  shareShutdown,
  shutdown,
  splitSqlStatements,
  stripSslDsnParams,
  toQueryResult,
} from "./api.js";

/** Runs `fn` with console.error captured, and returns what it was called with. */
function captureWarnings(fn: () => void): string[] {
  const originalErr = console.error;
  const calls: string[] = [];
  console.error = (msg?: unknown) => {
    calls.push(String(msg));
  };
  try {
    fn();
  } finally {
    console.error = originalErr;
  }
  return calls;
}

describe("isWritesAllowed", () => {
  const original = process.env.ALLOW_WRITES;
  afterEach(() => {
    if (original === undefined) delete process.env.ALLOW_WRITES;
    else process.env.ALLOW_WRITES = original;
  });

  it("defaults to false when unset", () => {
    delete process.env.ALLOW_WRITES;
    assert.equal(isWritesAllowed(), false);
  });

  it("is true for '1'", () => {
    process.env.ALLOW_WRITES = "1";
    assert.equal(isWritesAllowed(), true);
  });

  it("is true for 'true'", () => {
    process.env.ALLOW_WRITES = "true";
    assert.equal(isWritesAllowed(), true);
  });

  it("trims and ignores case on the two on-values", () => {
    for (const v of ["1 ", " 1", "TRUE", "True", " true\t"]) {
      process.env.ALLOW_WRITES = v;
      assert.equal(isWritesAllowed(), true, `ALLOW_WRITES=${JSON.stringify(v)} should be true`);
    }
  });

  it("is false for other truthy-looking strings (strict opt-in)", () => {
    const originalErr = console.error;
    console.error = () => {};
    try {
      for (const v of ["yes", "y", "on", "node ", "0", "false", ""]) {
        process.env.ALLOW_WRITES = v;
        assert.equal(isWritesAllowed(), false, `ALLOW_WRITES=${JSON.stringify(v)} should be false`);
      }
    } finally {
      console.error = originalErr;
    }
  });

  it("warns once on stderr for an unrecognized value, and not for an off one", () => {
    const originalErr = console.error;
    const calls: string[] = [];
    console.error = (msg?: unknown) => {
      calls.push(String(msg));
    };
    try {
      for (const v of ["0", "false", "OFF", " ", ""]) {
        process.env.ALLOW_WRITES = v;
        isWritesAllowed();
      }
      assert.deepEqual(calls, []);
      // A value no other test uses: the warning is once per distinct value.
      process.env.ALLOW_WRITES = "ture-once";
      isWritesAllowed();
      isWritesAllowed();
      assert.equal(calls.length, 1, JSON.stringify(calls));
      assert.match(calls[0]!, /ALLOW_WRITES="ture-once" not recognized/);
      assert.match(calls[0]!, /read-only/);
    } finally {
      console.error = originalErr;
    }
  });
});

describe("getMaxRows", () => {
  const original = process.env.POSTGRES_MAX_ROWS;
  afterEach(() => {
    if (original === undefined) delete process.env.POSTGRES_MAX_ROWS;
    else process.env.POSTGRES_MAX_ROWS = original;
  });

  it("defaults to 1000", () => {
    delete process.env.POSTGRES_MAX_ROWS;
    assert.equal(getMaxRows(), 1000);
  });

  it("accepts positive integers", () => {
    process.env.POSTGRES_MAX_ROWS = "50";
    assert.equal(getMaxRows(), 50);
  });

  it("floors fractional values", () => {
    process.env.POSTGRES_MAX_ROWS = "99.9";
    assert.equal(getMaxRows(), 99);
  });

  it("falls back to 1000 for invalid values, warning once per value", () => {
    const warnings = captureWarnings(() => {
      for (const v of ["abc", "-5", "0", "", "30s", "10k", "Infinity"]) {
        process.env.POSTGRES_MAX_ROWS = v;
        assert.equal(getMaxRows(), 1000, `POSTGRES_MAX_ROWS=${JSON.stringify(v)} should default`);
        getMaxRows();
      }
    });
    assert.deepEqual(
      warnings,
      ["abc", "-5", "0", "", "30s", "10k", "Infinity"].map(
        (v) =>
          `[postgres-mcp] POSTGRES_MAX_ROWS=${JSON.stringify(v)} is not a positive number; using the default of 1000.`,
      ),
    );
  });

  it("does not warn for an unset or accepted value", () => {
    const warnings = captureWarnings(() => {
      delete process.env.POSTGRES_MAX_ROWS;
      getMaxRows();
      process.env.POSTGRES_MAX_ROWS = "2.5";
      getMaxRows();
      process.env.POSTGRES_MAX_ROWS = "1.5";
      assert.equal(getMaxRows(), 1);
    });
    assert.deepEqual(warnings, []);
  });

  // 0.5 is a positive number, so it passed the check and floored to 0: every
  // query came back with no rows and truncated: true, and nothing said why.
  it("falls back to 1000 for a value that floors to 0, warning once", () => {
    const warnings = captureWarnings(() => {
      process.env.POSTGRES_MAX_ROWS = "0.5";
      assert.equal(getMaxRows(), 1000);
      getMaxRows();
    });
    assert.deepEqual(warnings, ['[postgres-mcp] POSTGRES_MAX_ROWS="0.5" is below 1; using the default of 1000.']);
  });
});

describe("getPoolMax", () => {
  const original = process.env.POSTGRES_POOL_MAX;
  afterEach(() => {
    if (original === undefined) delete process.env.POSTGRES_POOL_MAX;
    else process.env.POSTGRES_POOL_MAX = original;
  });

  it("defaults to 5", () => {
    delete process.env.POSTGRES_POOL_MAX;
    assert.equal(getPoolMax(), 5);
  });

  it("accepts positive integers", () => {
    process.env.POSTGRES_POOL_MAX = "1";
    assert.equal(getPoolMax(), 1);
  });

  it("floors fractional values", () => {
    process.env.POSTGRES_POOL_MAX = "3.7";
    assert.equal(getPoolMax(), 3);
  });

  it("falls back to 5 for invalid values, warning once per value", () => {
    const warnings = captureWarnings(() => {
      for (const v of ["abc", "-5", "0", "", "30s", "10k", "Infinity"]) {
        process.env.POSTGRES_POOL_MAX = v;
        assert.equal(getPoolMax(), 5, `POSTGRES_POOL_MAX=${JSON.stringify(v)} should default`);
        getPoolMax();
      }
    });
    assert.deepEqual(
      warnings,
      ["abc", "-5", "0", "", "30s", "10k", "Infinity"].map(
        (v) =>
          `[postgres-mcp] POSTGRES_POOL_MAX=${JSON.stringify(v)} is not a positive number; using the default of 5.`,
      ),
    );
  });

  it("does not warn for an unset or accepted value", () => {
    const warnings = captureWarnings(() => {
      delete process.env.POSTGRES_POOL_MAX;
      getPoolMax();
      process.env.POSTGRES_POOL_MAX = "2.5";
      getPoolMax();
    });
    assert.deepEqual(warnings, []);
  });

  // Floored to 0, which pg-pool reads as unset and replaces with its own 10.
  it("falls back to 5 for a value that floors to 0, warning once", () => {
    const warnings = captureWarnings(() => {
      process.env.POSTGRES_POOL_MAX = "0.99";
      assert.equal(getPoolMax(), 5);
      getPoolMax();
    });
    assert.deepEqual(warnings, ['[postgres-mcp] POSTGRES_POOL_MAX="0.99" is below 1; using the default of 5.']);
  });
});

describe("getConnectionTimeoutMs", () => {
  const original = process.env.POSTGRES_CONNECTION_TIMEOUT_MS;
  afterEach(() => {
    if (original === undefined) delete process.env.POSTGRES_CONNECTION_TIMEOUT_MS;
    else process.env.POSTGRES_CONNECTION_TIMEOUT_MS = original;
  });

  it("defaults to 10000", () => {
    delete process.env.POSTGRES_CONNECTION_TIMEOUT_MS;
    assert.equal(getConnectionTimeoutMs(), 10_000);
  });

  it("accepts positive numbers", () => {
    process.env.POSTGRES_CONNECTION_TIMEOUT_MS = "2500";
    assert.equal(getConnectionTimeoutMs(), 2500);
  });

  // Unlike getMaxRows / getPoolMax (which floor fractional values because row
  // counts and pool sizes must be integers), getConnectionTimeoutMs preserves
  // fractional input -- pg's connectionTimeoutMillis takes a float. Pinning
  // the design difference so a future "consistency" pass doesn't quietly
  // wrap this in Math.floor and shave sub-ms off configured timeouts.
  it("preserves fractional values (timeouts can be sub-ms)", () => {
    process.env.POSTGRES_CONNECTION_TIMEOUT_MS = "2500.5";
    assert.equal(getConnectionTimeoutMs(), 2500.5);
  });

  it("falls back to 10000 for invalid values, warning once per value", () => {
    const warnings = captureWarnings(() => {
      for (const v of ["abc", "-5", "0", "", "30s", "10k", "Infinity"]) {
        process.env.POSTGRES_CONNECTION_TIMEOUT_MS = v;
        assert.equal(
          getConnectionTimeoutMs(),
          10_000,
          `POSTGRES_CONNECTION_TIMEOUT_MS=${JSON.stringify(v)} should default`,
        );
        getConnectionTimeoutMs();
      }
    });
    assert.deepEqual(
      warnings,
      ["abc", "-5", "0", "", "30s", "10k", "Infinity"].map(
        (v) =>
          `[postgres-mcp] POSTGRES_CONNECTION_TIMEOUT_MS=${JSON.stringify(v)} is not a positive number; using the default of 10000.`,
      ),
    );
  });

  it("does not warn for an unset or accepted value", () => {
    const warnings = captureWarnings(() => {
      delete process.env.POSTGRES_CONNECTION_TIMEOUT_MS;
      getConnectionTimeoutMs();
      process.env.POSTGRES_CONNECTION_TIMEOUT_MS = "2.5";
      getConnectionTimeoutMs();
      process.env.POSTGRES_CONNECTION_TIMEOUT_MS = "2147483647";
      assert.equal(getConnectionTimeoutMs(), 2_147_483_647);
    });
    assert.deepEqual(warnings, []);
  });

  // pg passes this to setTimeout, which coerces a delay over 2^31-1 to 1 ms:
  // a large "effectively unlimited" value made every connect time out at once.
  it("caps a value above 2^31-1 at 2^31-1, warning once", () => {
    const warnings = captureWarnings(() => {
      process.env.POSTGRES_CONNECTION_TIMEOUT_MS = "3000000000";
      assert.equal(getConnectionTimeoutMs(), 2_147_483_647);
      getConnectionTimeoutMs();
      process.env.POSTGRES_CONNECTION_TIMEOUT_MS = "2147483647.5";
      assert.equal(getConnectionTimeoutMs(), 2_147_483_647);
    });
    assert.deepEqual(warnings, [
      '[postgres-mcp] POSTGRES_CONNECTION_TIMEOUT_MS="3000000000" is above 2147483647, the longest delay setTimeout can wait; using 2147483647.',
      '[postgres-mcp] POSTGRES_CONNECTION_TIMEOUT_MS="2147483647.5" is above 2147483647, the longest delay setTimeout can wait; using 2147483647.',
    ]);
  });
});

describe("getStatementTimeoutMs", () => {
  const original = process.env.POSTGRES_STATEMENT_TIMEOUT_MS;
  afterEach(() => {
    if (original === undefined) delete process.env.POSTGRES_STATEMENT_TIMEOUT_MS;
    else process.env.POSTGRES_STATEMENT_TIMEOUT_MS = original;
  });

  it("defaults to 30000", () => {
    delete process.env.POSTGRES_STATEMENT_TIMEOUT_MS;
    assert.equal(getStatementTimeoutMs(), 30_000);
  });

  it("accepts positive integers in range", () => {
    process.env.POSTGRES_STATEMENT_TIMEOUT_MS = "5000";
    assert.equal(getStatementTimeoutMs(), 5000);
    process.env.POSTGRES_STATEMENT_TIMEOUT_MS = "2147483647";
    assert.equal(getStatementTimeoutMs(), 2_147_483_647);
  });

  it("falls back to 30000 for invalid values, warning once per value", () => {
    // statement_timeout is a startup GUC: a fraction is rejected (pg's parseInt
    // read 0.5 as 0, i.e. no timeout at all) and a value past 2^31-1 makes
    // every connect fail, so both keep the default rather than being floored.
    const warnings = captureWarnings(() => {
      for (const v of ["abc", "-5", "0", "", "30s", "10k", "Infinity", "2.5", "9999999999"]) {
        process.env.POSTGRES_STATEMENT_TIMEOUT_MS = v;
        assert.equal(
          getStatementTimeoutMs(),
          30_000,
          `POSTGRES_STATEMENT_TIMEOUT_MS=${JSON.stringify(v)} should default`,
        );
        getStatementTimeoutMs();
      }
    });
    assert.deepEqual(
      warnings,
      ["abc", "-5", "0", "", "30s", "10k", "Infinity", "2.5", "9999999999"].map(
        (v) =>
          `[postgres-mcp] POSTGRES_STATEMENT_TIMEOUT_MS=${JSON.stringify(v)} is not an integer from 1 to 2147483647; using the default of 30000.`,
      ),
    );
  });

  it("does not warn for an unset or accepted value", () => {
    const warnings = captureWarnings(() => {
      delete process.env.POSTGRES_STATEMENT_TIMEOUT_MS;
      getStatementTimeoutMs();
      process.env.POSTGRES_STATEMENT_TIMEOUT_MS = "2";
      getStatementTimeoutMs();
    });
    assert.deepEqual(warnings, []);
  });
});

// The deadline's default is derived from the statement timeout. The timeout
// parser now caps that at 2^31-1 (intInRangeEnv), and the deadline itself is
// still clamped so a POSTGRES_QUERY_DEADLINE_MS cannot put it past what
// setTimeout can wait for.
describe("getQueryDeadlineMs default", () => {
  const originalTimeout = process.env.POSTGRES_STATEMENT_TIMEOUT_MS;
  const originalDeadline = process.env.POSTGRES_QUERY_DEADLINE_MS;
  afterEach(() => {
    if (originalTimeout === undefined) delete process.env.POSTGRES_STATEMENT_TIMEOUT_MS;
    else process.env.POSTGRES_STATEMENT_TIMEOUT_MS = originalTimeout;
    if (originalDeadline === undefined) delete process.env.POSTGRES_QUERY_DEADLINE_MS;
    else process.env.POSTGRES_QUERY_DEADLINE_MS = originalDeadline;
  });

  it("sits 5 s past the statement timeout", () => {
    delete process.env.POSTGRES_QUERY_DEADLINE_MS;
    process.env.POSTGRES_STATEMENT_TIMEOUT_MS = "1000";
    assert.equal(getQueryDeadlineMs(), 6_000);
  });

  it("never exceeds what setTimeout can wait for, even at PostgreSQL's maximum statement timeout", () => {
    delete process.env.POSTGRES_QUERY_DEADLINE_MS;
    // 2147483647 is the largest statement timeout the parser accepts (and the
    // deadline's +5 s over it clamps). 9999999999 is rejected outright and
    // falls back to the 30000 default, i.e. a 35000 deadline.
    process.env.POSTGRES_STATEMENT_TIMEOUT_MS = "2147483647";
    assert.equal(getQueryDeadlineMs(), 2_147_483_647);
    process.env.POSTGRES_STATEMENT_TIMEOUT_MS = "9999999999";
    assert.equal(getQueryDeadlineMs(), 35_000, "out-of-range statement timeout falls back to 30000");
    // A fractional statement timeout is rejected as invalid (pg's parseInt would
    // read 0.5 as 0, no timeout at all), so the default 30000 + 5 s applies.
    process.env.POSTGRES_STATEMENT_TIMEOUT_MS = "0.5";
    assert.equal(getQueryDeadlineMs(), 35_000, "fractional statement timeout falls back to 30000");
    // The last value that needs no clamp.
    process.env.POSTGRES_STATEMENT_TIMEOUT_MS = "2147478647";
    assert.equal(getQueryDeadlineMs(), 2_147_483_647);
    process.env.POSTGRES_STATEMENT_TIMEOUT_MS = "2147478646";
    assert.equal(getQueryDeadlineMs(), 2_147_483_646);
  });
});

// Node rejects a connect to a name with several addresses with an
// AggregateError whose message is "", and node-pg passes it through. The shape
// below is what `new pg.Pool({ connectionString: "postgres://u:p@localhost:9/db" })
// .connect()` rejected with when it was measured (pg 8.23, Node 26).
describe("errorMessage / formatPgError on an error with an empty message", () => {
  function refusedOnBothAddresses(): Error {
    return Object.assign(
      new AggregateError(
        [new Error("connect ECONNREFUSED ::1:5432"), new Error("connect ECONNREFUSED 127.0.0.1:5432")],
        "",
      ),
      { code: "ECONNREFUSED" },
    );
  }

  it("uses the per-address failures of an AggregateError", () => {
    assert.equal(
      errorMessage(refusedOnBothAddresses()),
      "connect ECONNREFUSED ::1:5432; connect ECONNREFUSED 127.0.0.1:5432",
    );
    assert.equal(
      formatPgError(refusedOnBothAddresses()),
      "connect ECONNREFUSED ::1:5432; connect ECONNREFUSED 127.0.0.1:5432 (code: ECONNREFUSED)",
    );
  });

  it("falls back to the code, then the name, and never returns an empty string", () => {
    assert.equal(errorMessage(Object.assign(new AggregateError([], ""), { code: "ECONNREFUSED" })), "ECONNREFUSED");
    assert.equal(errorMessage(new AggregateError([], "")), "AggregateError");
    assert.equal(errorMessage(new TypeError("")), "TypeError");
    // Nested failures that say the same thing are said once.
    assert.equal(errorMessage(new AggregateError([new Error("down"), new Error("down"), new Error("")], "")), "down");
  });

  it("leaves an ordinary error and a non-Error throw as they were", () => {
    assert.equal(errorMessage(new Error("relation does not exist")), "relation does not exist");
    assert.equal(errorMessage("a bare string"), "a bare string");
    // A non-empty message wins over nested errors.
    assert.equal(errorMessage(new AggregateError([new Error("inner")], "outer")), "outer");
  });
});

// Every user-SQL runner opens a transaction, so a statement PostgreSQL refuses
// to run inside one can never succeed here. The message is the server's own
// (measured on PostgreSQL 18: `BEGIN; SAVEPOINT s; VACUUM;` -> 25001).
describe("formatPgError on SQLSTATE 25001", () => {
  it("says the statement cannot run through this server, and keeps the original error", () => {
    const err = Object.assign(new Error("VACUUM cannot run inside a transaction block"), { code: "25001" });
    const text = formatPgError(err);
    assert.match(text, /^VACUUM cannot run inside a transaction block \(code: 25001\)/);
    assert.match(text, /runs every statement inside a transaction block, with or without ALLOW_WRITES/);
    assert.match(text, /psql/);
  });

  it("adds nothing to other errors", () => {
    const err = Object.assign(new Error('relation "t" does not exist'), { code: "42P01" });
    assert.equal(formatPgError(err), 'relation "t" does not exist (code: 42P01)');
  });
});

// PostgreSQL checks read-only BEFORE the transaction block for these, so under
// BEGIN READ ONLY they fail 25006, not 25001 (measured on PostgreSQL 18; the
// messages are its own). Setting ALLOW_WRITES only trades that for a 25001.
describe("formatPgError on SQLSTATE 25006", () => {
  const readOnly = (tag: string) =>
    Object.assign(new Error(`cannot execute ${tag} in a read-only transaction`), { code: "25006" });
  const NO_HELP =
    /^Blocked by read-only mode, but ALLOW_WRITES=1 would not help: .*psql.*Original error: cannot execute/;
  const SET_IT = /^Write blocked: this server is in read-only mode\. Set ALLOW_WRITES=1/;

  it("does not send a statement that refuses a transaction block to ALLOW_WRITES", () => {
    for (const [tag, sql] of [
      ["CREATE INDEX", "CREATE INDEX CONCURRENTLY i ON t (a)"],
      ["CREATE INDEX", "create unique index\n  concurrently if not exists i on t (a)"],
      ["DROP INDEX", "DROP INDEX CONCURRENTLY i"],
      ["ALTER TABLE", "ALTER TABLE p DETACH PARTITION p1 CONCURRENTLY"],
      ["CREATE DATABASE", "CREATE DATABASE d"],
      ["DROP DATABASE", "DROP DATABASE IF EXISTS d"],
      ["CREATE TABLESPACE", "CREATE TABLESPACE s LOCATION '/x'"],
      ["DROP TABLESPACE", "DROP TABLESPACE s"],
    ] as const) {
      assert.match(formatPgError(readOnly(tag), sql), NO_HELP, sql);
    }
    // The tag alone settles a database: no SQL needed.
    assert.match(formatPgError(readOnly("CREATE DATABASE")), NO_HELP);
  });

  it("keeps the ALLOW_WRITES advice for a write that it would let through", () => {
    for (const [tag, sql] of [
      ["CREATE INDEX", "CREATE INDEX i ON t (a)"],
      ["DROP INDEX", "DROP INDEX i"],
      ["ALTER TABLE", "ALTER TABLE p DETACH PARTITION p1"],
      ["ALTER DATABASE", "ALTER DATABASE d SET work_mem = '4MB'"],
      ["INSERT", "INSERT INTO t VALUES ('concurrently')"],
    ] as const) {
      assert.match(formatPgError(readOnly(tag), sql), SET_IT, sql);
    }
    // Without the SQL an index error cannot show CONCURRENTLY; the old advice stays.
    assert.match(formatPgError(readOnly("CREATE INDEX")), SET_IT);
  });
});

// The read-only runner against a fake pool client, so the SQL reaches
// formatPgError and a failed out-of-band terminate is logged with its reason.
describe("runReadOnly error text (fake client)", () => {
  const ENV_KEYS = ["DATABASE_URL", "POSTGRES_QUERY_DEADLINE_MS"] as const;
  const savedEnv = new Map<string, string | undefined>();
  const originalPoolConnect = pg.Pool.prototype.connect;
  const originalClient = { connect: pg.Client.prototype.connect, end: pg.Client.prototype.end };
  const originalErr = console.error;
  let stderr: string[] = [];

  /** A pooled client that answers `respond`, else an empty result; the backend pid is 4242. */
  function usePooledClient(respond: (sql: string) => Promise<unknown> | undefined): void {
    const client = {
      connection: { stream: { on() {}, removeListener() {}, destroy() {} } },
      async query(config: unknown) {
        const sql = typeof config === "string" ? config : ((config as { text?: string }).text ?? "");
        const answer = respond(sql);
        if (answer !== undefined) return answer;
        if (sql.startsWith("SELECT pg_backend_pid")) return { rows: [{ pid: 4242 }], fields: [], rowCount: 1 };
        return { rows: [], fields: [], command: "", rowCount: 0 };
      },
      release() {},
      on() {
        return this;
      },
      removeListener() {
        return this;
      },
    };
    pg.Pool.prototype.connect = (() => Promise.resolve(client)) as unknown as typeof pg.Pool.prototype.connect;
  }

  beforeEach(async () => {
    for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
    process.env.DATABASE_URL = "postgres://stub-host/stubdb";
    delete process.env.POSTGRES_QUERY_DEADLINE_MS;
    stderr = [];
    console.error = (msg?: unknown) => {
      stderr.push(String(msg));
    };
    await shutdown();
  });

  afterEach(async () => {
    pg.Pool.prototype.connect = originalPoolConnect;
    Object.assign(pg.Client.prototype, originalClient);
    console.error = originalErr;
    await shutdown();
    for (const key of ENV_KEYS) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("passes the statement to formatPgError, so CREATE INDEX CONCURRENTLY is not sent to ALLOW_WRITES", async () => {
    const pgError = (message: string, code: string) => Object.assign(new Error(message), { code });
    usePooledClient((sql) => {
      if (!sql.includes("CONCURRENTLY")) return undefined;
      // What PostgreSQL 18 answers under BEGIN READ ONLY: DECLARE rejects the
      // DDL (42601), and the direct run is refused as a write (25006).
      if (sql.startsWith("DECLARE")) return Promise.reject(pgError('syntax error at or near "CREATE"', "42601"));
      return Promise.reject(pgError("cannot execute CREATE INDEX in a read-only transaction", "25006"));
    });
    const res = await runReadOnly("CREATE INDEX CONCURRENTLY i ON t (a)");
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /^Blocked by read-only mode, but ALLOW_WRITES=1 would not help/);
  });

  it("logs why the out-of-band terminate failed when its connect is an empty-message AggregateError", async () => {
    process.env.POSTGRES_QUERY_DEADLINE_MS = "20";
    usePooledClient((sql) => (sql.startsWith("DECLARE") ? new Promise(() => {}) : undefined));
    const refused = Object.assign(
      new AggregateError(
        [new Error("connect ECONNREFUSED ::1:5432"), new Error("connect ECONNREFUSED 127.0.0.1:5432")],
        "",
      ),
      { code: "ECONNREFUSED" },
    );
    pg.Client.prototype.connect = (() => Promise.reject(refused)) as unknown as typeof pg.Client.prototype.connect;
    pg.Client.prototype.end = (() => Promise.resolve()) as typeof pg.Client.prototype.end;
    const res = await runReadOnly("SELECT stubborn()");
    assert.match(res.error ?? "", /could NOT be terminated/);
    assert.ok(
      stderr.includes(
        "[postgres-mcp] could not terminate backend 4242: connect ECONNREFUSED ::1:5432; connect ECONNREFUSED 127.0.0.1:5432",
      ),
      JSON.stringify(stderr),
    );
  });
});

// node-pg builds each row as an object keyed by column name, so two columns
// with one name leave one key. Verified against pg's own Result class: fields
// [id, id] and parseRow(["1", "2"]) give { id: "2" }.
describe("toQueryResult flags result columns that share a name", () => {
  const field = (name: string) => ({ name, dataTypeID: 23 }) as pg.FieldDef;
  const result = (fields: pg.FieldDef[], rows: Record<string, unknown>[]) =>
    ({ rows, fields, command: "SELECT", rowCount: rows.length }) as unknown as pg.QueryResult;

  it("warns, naming each repeated column once, while fields still lists every column", () => {
    const out = toQueryResult(
      result(
        [field("id"), field("name"), field("id"), field("id"), field("n"), field("n")],
        [{ id: 3, name: "a", n: 9 }],
      ),
      10,
      {},
      true,
    );
    assert.equal(out.fields.length, 6);
    assert.deepEqual(out.rows, [{ id: 3, name: "a", n: 9 }]);
    assert.equal(out._warnings?.length, 1);
    assert.match(out._warnings![0]!, /share a name \("id", "n"\)/);
    assert.match(out._warnings![0]!, /alias/i);
  });

  it("adds no _warnings key when every column name is distinct", () => {
    const out = toQueryResult(result([field("id"), field("name")], [{ id: 1, name: "a" }]), 10, {}, true);
    assert.equal("_warnings" in out, false);
  });
});

describe("getSslConfig", () => {
  const original = process.env.POSTGRES_SSL_REJECT_UNAUTHORIZED;
  afterEach(() => {
    if (original === undefined) delete process.env.POSTGRES_SSL_REJECT_UNAUTHORIZED;
    else process.env.POSTGRES_SSL_REJECT_UNAUTHORIZED = original;
  });

  it("returns undefined when unset (let pg driver handle URL)", () => {
    delete process.env.POSTGRES_SSL_REJECT_UNAUTHORIZED;
    assert.equal(getSslConfig(), undefined);
  });

  it("returns rejectUnauthorized=false for 'false'", () => {
    process.env.POSTGRES_SSL_REJECT_UNAUTHORIZED = "false";
    assert.deepEqual(getSslConfig(), { rejectUnauthorized: false });
  });

  it("returns rejectUnauthorized=false for '0'", () => {
    process.env.POSTGRES_SSL_REJECT_UNAUTHORIZED = "0";
    assert.deepEqual(getSslConfig(), { rejectUnauthorized: false });
  });

  it("returns rejectUnauthorized=true for 'true'", () => {
    process.env.POSTGRES_SSL_REJECT_UNAUTHORIZED = "true";
    assert.deepEqual(getSslConfig(), { rejectUnauthorized: true });
  });

  it("returns rejectUnauthorized=true for '1'", () => {
    process.env.POSTGRES_SSL_REJECT_UNAUTHORIZED = "1";
    assert.deepEqual(getSslConfig(), { rejectUnauthorized: true });
  });

  it("trims and ignores case", () => {
    for (const [v, want] of [
      ["1 ", true],
      ["TRUE", true],
      [" False", false],
      ["0\t", false],
    ] as const) {
      process.env.POSTGRES_SSL_REJECT_UNAUTHORIZED = v;
      assert.deepEqual(getSslConfig(), { rejectUnauthorized: want }, JSON.stringify(v));
    }
  });

  it("returns undefined for unrecognized values (defers to pg driver)", () => {
    // Stub console.error so the warning written by the unrecognized-value
    // path doesn't fill the test output. The warning itself is asserted in
    // the dedicated describe below.
    const originalErr = console.error;
    console.error = () => {};
    try {
      for (const v of ["yes", "no", "node ", "", "maybe"]) {
        process.env.POSTGRES_SSL_REJECT_UNAUTHORIZED = v;
        assert.equal(
          getSslConfig(),
          undefined,
          `POSTGRES_SSL_REJECT_UNAUTHORIZED=${JSON.stringify(v)} should return undefined`,
        );
      }
    } finally {
      console.error = originalErr;
    }
  });
});

describe("getSslConfig stderr warning on unrecognized values", () => {
  const original = process.env.POSTGRES_SSL_REJECT_UNAUTHORIZED;
  const originalErr = console.error;
  let stderrCalls: string[] = [];

  beforeEach(() => {
    stderrCalls = [];
    console.error = (msg?: unknown) => {
      stderrCalls.push(String(msg));
    };
  });
  afterEach(() => {
    console.error = originalErr;
    if (original === undefined) delete process.env.POSTGRES_SSL_REJECT_UNAUTHORIZED;
    else process.env.POSTGRES_SSL_REJECT_UNAUTHORIZED = original;
  });

  it("warns once on an unrecognized value (typo, e.g. 'Flase')", () => {
    process.env.POSTGRES_SSL_REJECT_UNAUTHORIZED = "Flase";
    getSslConfig();
    assert.equal(stderrCalls.length, 1, `expected one stderr line, got ${JSON.stringify(stderrCalls)}`);
    assert.match(stderrCalls[0]!, /POSTGRES_SSL_REJECT_UNAUTHORIZED/);
    assert.match(stderrCalls[0]!, /not recognized/i);
    // Echoes the offending value so the user can find the typo quickly.
    assert.match(stderrCalls[0]!, /Flase/);
  });

  it("warns on an empty string (assignment without value is still a misconfiguration)", () => {
    process.env.POSTGRES_SSL_REJECT_UNAUTHORIZED = "";
    getSslConfig();
    assert.equal(stderrCalls.length, 1);
    assert.match(stderrCalls[0]!, /not recognized/i);
  });

  it("does NOT warn for the recognized values 'true', 'false', '0', '1'", () => {
    for (const v of ["true", "false", "0", "1"]) {
      stderrCalls = [];
      process.env.POSTGRES_SSL_REJECT_UNAUTHORIZED = v;
      getSslConfig();
      assert.equal(stderrCalls.length, 0, `unexpected warning for recognized value ${JSON.stringify(v)}`);
    }
  });

  it("does NOT warn when the env var is unset", () => {
    delete process.env.POSTGRES_SSL_REJECT_UNAUTHORIZED;
    getSslConfig();
    assert.equal(stderrCalls.length, 0);
  });
});

describe("getApplicationName", () => {
  const original = process.env.POSTGRES_APPLICATION_NAME;
  afterEach(() => {
    if (original === undefined) delete process.env.POSTGRES_APPLICATION_NAME;
    else process.env.POSTGRES_APPLICATION_NAME = original;
  });

  it("defaults to 'postgres-mcp' when unset", () => {
    delete process.env.POSTGRES_APPLICATION_NAME;
    assert.equal(getApplicationName(), "postgres-mcp");
  });

  it("accepts a configured value", () => {
    process.env.POSTGRES_APPLICATION_NAME = "my-agent";
    assert.equal(getApplicationName(), "my-agent");
  });

  // An empty or whitespace-only assignment is the shape you get from
  // `POSTGRES_APPLICATION_NAME=` in a shell profile, or an MCP host env block
  // whose value was left blank. Passing that through would make the server
  // anonymous in pg_stat_activity -- the exact thing this var exists to
  // prevent -- so blank falls back to the default rather than to "".
  it("falls back to the default for blank values", () => {
    for (const v of ["", " ", "   ", "\t", "\n"]) {
      process.env.POSTGRES_APPLICATION_NAME = v;
      assert.equal(
        getApplicationName(),
        "postgres-mcp",
        `POSTGRES_APPLICATION_NAME=${JSON.stringify(v)} should default`,
      );
    }
  });

  // trim() is used only as a blankness TEST, not as a normalizer: a non-blank
  // value reaches pg verbatim, padding included. Pinned because the obvious
  // "consistency" refactor (`raw.trim() || "postgres-mcp"`) silently rewrites
  // an operator's configured name, and the only place that difference shows
  // up is a remote server's pg_stat_activity.
  it("returns a non-blank value verbatim, without trimming", () => {
    process.env.POSTGRES_APPLICATION_NAME = "  padded-name  ";
    assert.equal(getApplicationName(), "  padded-name  ");
  });
});

// safeResolveTypeNames is the wrapper around resolveTypeNames whose entire
// reason for existing is: a pg_type lookup failure must not lose the user's
// successful query rows. Engineering that failure against a real DB
// requires a permission-restricted role; a stub client whose .query rejects
// is the cleaner path here. The helper is exported from api.ts solely for
// this test.
describe("safeResolveTypeNames fallback on pg_type failure", () => {
  it("returns {} without throwing when the bootstrap pg_type query rejects", async () => {
    // Reset typeNameCache (held inside api.ts as module-scoped state) so
    // the bootstrap branch is forced. Otherwise a prior test in this
    // process may have populated the cache and resolveTypeNames would
    // short-circuit out before reaching the throwing query.
    await shutdown();

    const stubClient = {
      query: () => Promise.reject(new Error("simulated pg_type failure")),
    } as unknown as pg.PoolClient;

    const originalErr = console.error;
    const stderrCalls: string[] = [];
    console.error = (msg?: unknown) => {
      stderrCalls.push(String(msg));
    };
    try {
      // dataTypeID=23 is the int4 oid; the value doesn't matter for this
      // test, only that the field list is non-empty so the wrapper actually
      // attempts a lookup instead of short-circuiting on the empty-input
      // fast path.
      const result = await safeResolveTypeNames(stubClient, [{ dataTypeID: 23 }]);
      assert.deepEqual(result, {}, "wrapper must swallow the error and return an empty map");
      assert.ok(stderrCalls.length > 0, "expected a stderr warning on lookup failure");
      assert.match(stderrCalls[0]!, /type-name resolution failed/i);
      assert.match(stderrCalls[0]!, /simulated pg_type failure/);
    } finally {
      console.error = originalErr;
    }
  });

  it("returns {} (no work, no throw) when called with an empty field list", async () => {
    // No client interaction expected -- helper must short-circuit. Stub
    // throws if anyone touches it, which would surface as a rejection.
    const stubClient = {
      query: () => {
        throw new Error("safeResolveTypeNames should not have called .query on empty input");
      },
    } as unknown as pg.PoolClient;
    const result = await safeResolveTypeNames(stubClient, []);
    assert.deepEqual(result, {});
  });

  // shutdown() nulls the module-scoped typeNameCache, and it can land while
  // resolveTypeNames is suspended on the bootstrap query -- SIGTERM during a
  // tool call, or a test calling shutdown() between calls. Dereferencing the
  // module variable after the await then throws on null; the type names are
  // lost (swallowed by the wrapper) even though the query succeeded.
  //
  // The stub calls shutdown() DURING the bootstrap query, reproducing exactly
  // that interleaving without timing luck. Correct behavior: the resolved
  // names still come back, and no failure warning is written.
  it("still resolves type names when shutdown() lands mid-bootstrap", async () => {
    await shutdown();

    let queries = 0;
    const stubClient = {
      query: async () => {
        queries++;
        // Null the cache the way a signal handler would, mid-flight.
        await shutdown();
        return { rows: [{ oid: 23, typname: "int4" }] };
      },
    } as unknown as pg.PoolClient;

    const originalErr = console.error;
    const stderrCalls: string[] = [];
    console.error = (msg?: unknown) => {
      stderrCalls.push(String(msg));
    };
    try {
      const result = await safeResolveTypeNames(stubClient, [{ dataTypeID: 23 }]);
      assert.deepEqual(result, { 23: "int4" }, "a concurrent shutdown() must not lose the resolved type names");
      assert.equal(
        stderrCalls.length,
        0,
        `no failure warning expected, got ${JSON.stringify(stderrCalls)} -- the null-cache dereference is back`,
      );
      // One bootstrap only: the oid resolved from it, so no miss-fill round trip.
      assert.equal(queries, 1);
    } finally {
      console.error = originalErr;
    }
  });
});

describe("getPool without DATABASE_URL", () => {
  const original = process.env.DATABASE_URL;
  const originalPlatform = process.platform;

  function setPlatform(value: string) {
    Object.defineProperty(process, "platform", { value, configurable: true });
  }

  afterEach(async () => {
    setPlatform(originalPlatform);
    if (original === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = original;
    await shutdown();
  });

  // This is the first error a misconfigured user ever sees, and nothing
  // covered it -- the individual env getters are well tested but the
  // missing-DSN path was not.
  it("throws a clear error naming DATABASE_URL", async () => {
    await shutdown();
    delete process.env.DATABASE_URL;
    assert.throws(() => getPool(), /DATABASE_URL is not set/);
  });

  it("treats a whitespace-only DATABASE_URL as unset", async () => {
    await shutdown();
    process.env.DATABASE_URL = "   ";
    assert.throws(() => getPool(), /DATABASE_URL is not set/);
  });

  // The Windows-specific hint exists because env vars set in a bash/WSL
  // profile are invisible to an MCP server launched via cmd -- a real support
  // case. It is platform-gated, so it never runs on a Linux CI box unless the
  // platform is faked.
  it("appends the .mcp.json hint on win32 and omits it elsewhere", async () => {
    await shutdown();
    delete process.env.DATABASE_URL;

    setPlatform("win32");
    assert.throws(() => getPool(), /\.mcp\.json/, "win32 must surface the env-block hint");

    setPlatform("linux");
    assert.throws(
      () => getPool(),
      (err: unknown) =>
        err instanceof Error && /DATABASE_URL is not set/.test(err.message) && !/\.mcp\.json/.test(err.message),
      "non-win32 must not carry the Windows hint",
    );
  });
});

// shutdown() races `pool.end()` against a 5s timeout so a wedged query cannot
// stall process exit forever, and the LOSER of that race has to be cleaned up:
// an un-cleared setTimeout holds the event loop open for its full 5 seconds, so
// a process with nothing left to do still waits. Invisible under index.ts (a
// process.exit follows immediately) but a 5s stall for any in-process embedder
// -- or a test file -- that calls shutdown() and expects to carry on.
//
// process.getActiveResourcesInfo() names every handle currently keeping the
// loop alive, one "Timeout" entry per live timer. The assertion is a DELTA, not
// a count of zero: the test runner owns timers of its own, and only the ones
// this shutdown() adds are ours to answer for. Confirmed to distinguish the two
// shapes rather than pass vacuously -- with the clearTimeout removed the delta
// is 1 and the test process lingers ~5s at exit.
describe("shutdown timer cleanup", () => {
  const original = process.env.DATABASE_URL;
  afterEach(async () => {
    if (original === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = original;
    await shutdown();
  });

  function liveTimers(): number {
    return process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
  }

  it("clears the 5s race timer instead of leaving a live handle behind", async () => {
    await shutdown();
    // A parseable DSN that nothing ever dials. getPool() only CONSTRUCTS the
    // pool -- pg connects lazily, on the first connect()/query() -- and end()
    // on a pool with no clients resolves immediately, so shutdown() gets a real
    // pool to race against without this becoming an integration test. The
    // non-null pool is load-bearing: with `pool === null` shutdown() returns
    // before the timer is ever created and the assertion below proves nothing.
    process.env.DATABASE_URL = "postgres://u:p@127.0.0.1:1/postgres_mcp_never_dialed";
    assert.ok(getPool(), "sanity: shutdown() needs a real pool for the race to run at all");

    const before = liveTimers();
    await shutdown();
    assert.equal(
      liveTimers(),
      before,
      "shutdown() left its 5s race timer live -- the event loop stays open for the full timeout",
    );
  });
});

// getServerVersionNum gates nearly every version-dependent catalog query in
// the codebase, and its whole contract lives in module-scoped cache state:
// what is cached, what deliberately is not, and what a concurrent shutdown()
// is allowed to publish. Same stub-client approach as the safeResolveTypeNames
// tests above -- the probe is a single GUC read, so a stub whose .query
// resolves or rejects on demand reaches every branch without a live server.
describe("getServerVersionNum", () => {
  const original = process.env.DATABASE_URL;

  // Every test here starts from a cleared cache and leaves one behind, so a
  // stubbed version can never leak into another suite in this file.
  beforeEach(async () => {
    await shutdown();
  });
  afterEach(async () => {
    if (original === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = original;
    await shutdown();
  });

  /** Stub probe that resolves `server_version_num` and counts its calls. */
  function countingProbe(value: string) {
    const state = { queries: 0 };
    const client = {
      query: async () => {
        state.queries++;
        return { rows: [{ v: value }] };
      },
    } as unknown as pg.PoolClient;
    return { client, state };
  }

  it("returns the parsed server_version_num from a successful probe", async () => {
    const { client } = countingProbe("180000");
    assert.equal(await getServerVersionNum(client), 180_000);
  });

  it("caches a successful read -- a second call does not re-probe", async () => {
    const { client, state } = countingProbe("160000");
    assert.equal(await getServerVersionNum(client), 160_000);
    assert.equal(await getServerVersionNum(client), 160_000);
    assert.equal(state.queries, 1, "second call re-queried; the version cache is not being consulted");
  });

  // Failures are deliberately NOT cached. Caching the 0 sentinel would pin the
  // process to degraded (pre-feature) output for its whole lifetime after one
  // transient blip on the very first tool call -- the probe is a single cheap
  // GUC read, so retrying costs far less than being permanently wrong.
  it("does not cache a failed probe -- a later call still gets the real version", async () => {
    const failing = {
      query: () => Promise.reject(new Error("simulated probe failure")),
    } as unknown as pg.PoolClient;
    assert.equal(await getServerVersionNum(failing), 0, "a throwing probe must report the assume-oldest sentinel");

    const { client, state } = countingProbe("170000");
    assert.equal(await getServerVersionNum(client), 170_000, "0 was cached; the process is stuck on degraded output");
    assert.equal(state.queries, 1);
  });

  // Same reasoning as the throwing probe, one branch over: a probe that
  // RESOLVES but with something unusable (empty result set, non-numeric GUC,
  // a non-positive number) also reports 0, and must not be cached either.
  it("does not cache an unparseable or non-positive reading", async () => {
    for (const bad of ["", "not-a-number", "0", "-1"]) {
      const stub = {
        query: async () => ({ rows: [{ v: bad }] }),
      } as unknown as pg.PoolClient;
      assert.equal(await getServerVersionNum(stub), 0, `v=${JSON.stringify(bad)} should report the 0 sentinel`);
    }

    const empty = { query: async () => ({ rows: [] }) } as unknown as pg.PoolClient;
    assert.equal(await getServerVersionNum(empty), 0, "an empty result set should report the 0 sentinel");

    const { client, state } = countingProbe("180000");
    assert.equal(await getServerVersionNum(client), 180_000, "a bad reading was cached and now serves 0 forever");
    assert.equal(state.queries, 1);
  });

  // getPool() throws when DATABASE_URL is missing, and that throw happens
  // INSIDE the try -- so a misconfigured server degrades to pre-feature
  // queries instead of every version-gated tool call blowing up.
  it("returns 0 rather than throwing when DATABASE_URL is unset", async () => {
    delete process.env.DATABASE_URL;
    assert.equal(await getServerVersionNum(), 0);
  });

  // The explicit-client overload is what lets the probe ride along on the
  // shared client inside withSharedClient instead of checking out a second
  // connection. Deleting DATABASE_URL first makes the assertion load-bearing:
  // if the argument were ignored, getPool() would throw and this would be 0.
  it("uses an explicitly passed client instead of the pool", async () => {
    delete process.env.DATABASE_URL;
    const { client, state } = countingProbe("180000");
    assert.equal(await getServerVersionNum(client), 180_000);
    assert.equal(state.queries, 1, "the explicit client was never queried");
  });

  // A rebuilt pool may point at a different DATABASE_URL (tests in this file
  // do exactly that), so a version surviving shutdown() would gate catalog
  // queries against the wrong server.
  it("shutdown() clears the cached version", async () => {
    const first = countingProbe("160000");
    assert.equal(await getServerVersionNum(first.client), 160_000);
    assert.equal(await getServerVersionNum(first.client), 160_000);
    assert.equal(first.state.queries, 1);

    await shutdown();

    const second = countingProbe("180000");
    assert.equal(await getServerVersionNum(second.client), 180_000, "the pre-shutdown version survived the reset");
    assert.equal(second.state.queries, 1);
  });

  // Generation-counter race, the scalar twin of the "shutdown() lands
  // mid-bootstrap" case in safeResolveTypeNames above. A probe suspended on
  // its await when shutdown() lands describes a pool that no longer exists;
  // publishing that reading hands the NEW pool the OLD server's version. The
  // gate releases the probe only AFTER shutdown() has run, so the interleaving
  // is reproduced exactly rather than by timing luck.
  //
  // Correct behavior is split: the caller that asked still gets the reading
  // (it was true when it asked), but the cache stays empty so the next caller
  // re-probes the new pool.
  it("does not publish a version read across a shutdown() that landed mid-probe", async () => {
    let releaseProbe: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const stale = {
      query: async () => {
        await gate;
        return { rows: [{ v: "160000" }] };
      },
    } as unknown as pg.PoolClient;

    const inFlight = getServerVersionNum(stale);
    // Lands while the probe is parked on `gate` -- SIGTERM mid-tool-call, or
    // a test tearing the pool down between calls.
    await shutdown();
    releaseProbe();
    assert.equal(await inFlight, 160_000, "the caller that asked must still get its own reading");

    const fresh = countingProbe("180000");
    assert.equal(
      await getServerVersionNum(fresh.client),
      180_000,
      "the pre-shutdown version was republished into the new pool's cache",
    );
    assert.equal(fresh.state.queries, 1, "the stale reading short-circuited the fresh probe");
  });
});

// With ALLOW_WRITES already set, "Set ALLOW_WRITES=1" sends the agent in a loop.
describe("formatPgError on SQLSTATE 25006 with ALLOW_WRITES set", () => {
  const saved = process.env.ALLOW_WRITES;
  beforeEach(() => {
    process.env.ALLOW_WRITES = "1";
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.ALLOW_WRITES;
    else process.env.ALLOW_WRITES = saved;
  });
  const readOnly = () =>
    Object.assign(new Error("cannot execute INSERT in a read-only transaction"), { code: "25006" });

  it("blames the server or role outside this server's own READ ONLY transaction", () => {
    const text = formatPgError(readOnly(), "INSERT INTO t VALUES (1)");
    assert.match(text, /^Write blocked: the server or the role forces read-only/);
    assert.match(text, /hot standby/);
    assert.match(text, /default_transaction_read_only/);
    assert.doesNotMatch(text, /Set ALLOW_WRITES=1/);
    assert.match(text, /Original error: cannot execute INSERT/);
  });

  it("says the call itself is read-only inside this server's READ ONLY transaction", () => {
    const text = formatPgError(readOnly(), "INSERT INTO t VALUES (1)", true);
    assert.match(text, /^Write blocked: this call runs in a READ ONLY transaction whatever ALLOW_WRITES says/);
    assert.match(text, /pg_query/);
    assert.doesNotMatch(text, /Set ALLOW_WRITES=1/);
  });

  it("still gives the transaction-block explanation where that is the real reason", () => {
    assert.match(
      formatPgError(
        Object.assign(new Error("cannot execute CREATE INDEX in a read-only transaction"), { code: "25006" }),
        "CREATE INDEX CONCURRENTLY i ON t (a)",
      ),
      /^Blocked by read-only mode, but ALLOW_WRITES=1 would not help/,
    );
  });
});

/** One statement a recording fake client saw. */
interface SeenStatement {
  text: string;
  values: unknown[] | undefined;
  queryMode: string | undefined;
}

// The user-SQL runners against a fake client that records the protocol each
// statement went out on, so the cursor / MOVE / simple-protocol choices are
// visible.
describe("user-SQL runners statement sequence (recording fake client)", () => {
  const ENV_KEYS = ["DATABASE_URL", "POSTGRES_QUERY_DEADLINE_MS", "POSTGRES_MAX_ROWS", "ALLOW_WRITES"] as const;
  const savedEnv = new Map<string, string | undefined>();
  const originalPoolConnect = pg.Pool.prototype.connect;
  const originalPoolQuery = pg.Pool.prototype.query;
  let seen: SeenStatement[] = [];

  const pgError = (message: string, code: string) => Object.assign(new Error(message), { code });

  /** A pooled client that answers `respond`, else an empty result. */
  function useRecordingClient(respond: (s: SeenStatement) => Promise<unknown> | undefined): void {
    const client = {
      connection: { stream: { on() {}, removeListener() {}, destroy() {} } },
      async query(config: unknown) {
        const s: SeenStatement =
          typeof config === "string"
            ? { text: config, values: undefined, queryMode: undefined }
            : {
                text: (config as { text: string }).text,
                values: (config as { values?: unknown[] }).values,
                queryMode: (config as { queryMode?: string }).queryMode,
              };
        seen.push(s);
        const answer = respond(s);
        if (answer !== undefined) return answer;
        if (s.text.startsWith("SELECT pg_backend_pid")) return { rows: [{ pid: 4242 }], fields: [], rowCount: 1 };
        return { rows: [], fields: [], command: "", rowCount: 0 };
      },
      release() {},
      on() {
        return this;
      },
      removeListener() {
        return this;
      },
    };
    pg.Pool.prototype.connect = (() => Promise.resolve(client)) as unknown as typeof pg.Pool.prototype.connect;
    // Type-name resolution is the only pool-level read these runs can make.
    pg.Pool.prototype.query = (() =>
      Promise.resolve({ rows: [], fields: [], rowCount: 0 })) as unknown as typeof pg.Pool.prototype.query;
  }

  const fetchRows = (n: number) => ({
    rows: Array.from({ length: n }, (_, i) => ({ n: i })),
    fields: [],
    command: "FETCH",
    rowCount: n,
  });

  beforeEach(async () => {
    for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
    process.env.DATABASE_URL = "postgres://stub-host/stubdb";
    delete process.env.POSTGRES_QUERY_DEADLINE_MS;
    process.env.POSTGRES_MAX_ROWS = "2";
    delete process.env.ALLOW_WRITES;
    seen = [];
    await shutdown();
  });

  afterEach(async () => {
    pg.Pool.prototype.connect = originalPoolConnect;
    pg.Pool.prototype.query = originalPoolQuery;
    await shutdown();
    for (const key of ENV_KEYS) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const texts = () => seen.map((s) => s.text);

  it("runReadWrite finishes a truncated cursor with MOVE FORWARD ALL before CLOSE and COMMIT", async () => {
    process.env.ALLOW_WRITES = "1";
    useRecordingClient((s) => (s.text.startsWith("FETCH") ? Promise.resolve(fetchRows(3)) : undefined));
    const res = await runReadWrite("SELECT my_write_fn(id) FROM big");
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data?.truncated, true);
    const t = texts();
    const move = t.indexOf("MOVE FORWARD ALL IN __pgmcp_cur");
    assert.ok(move > t.indexOf("FETCH 3 FROM __pgmcp_cur"), JSON.stringify(t));
    assert.ok(move < t.indexOf("CLOSE __pgmcp_cur"), JSON.stringify(t));
    assert.ok(move < t.indexOf("COMMIT"), JSON.stringify(t));
  });

  it("runReadWrite sends no MOVE when the FETCH came back short (the statement already ran to its end)", async () => {
    process.env.ALLOW_WRITES = "1";
    useRecordingClient((s) => (s.text.startsWith("FETCH") ? Promise.resolve(fetchRows(2)) : undefined));
    const res = await runReadWrite("SELECT 1");
    assert.equal(res.ok, true, res.error);
    assert.notEqual(res.data?.truncated, true);
    assert.ok(!texts().some((t) => t.startsWith("MOVE")), JSON.stringify(texts()));
    assert.ok(texts().includes("COMMIT"));
  });

  it("runReadWrite does not COMMIT when the MOVE fails", async () => {
    process.env.ALLOW_WRITES = "1";
    useRecordingClient((s) => {
      if (s.text.startsWith("FETCH")) return Promise.resolve(fetchRows(3));
      if (s.text.startsWith("MOVE")) return Promise.reject(pgError("division by zero", "22012"));
      return undefined;
    });
    const res = await runReadWrite("SELECT 1 / (n - 5) FROM generate_series(1, 10) n");
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /division by zero \(code: 22012\)/);
    assert.ok(!texts().includes("COMMIT"), JSON.stringify(texts()));
    assert.ok(texts().includes("ROLLBACK"));
  });

  it("runReadOnly never sends MOVE, even for a truncated result", async () => {
    useRecordingClient((s) => (s.text.startsWith("FETCH") ? Promise.resolve(fetchRows(3)) : undefined));
    const res = await runReadOnly("SELECT generate_series(1, 10)");
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data?.truncated, true);
    assert.ok(!texts().some((t) => t.startsWith("MOVE")), JSON.stringify(texts()));
  });

  it("runReadWrite passes the statement to formatPgError", async () => {
    process.env.ALLOW_WRITES = "1";
    useRecordingClient((s) => {
      if (s.text.startsWith("DECLARE")) return Promise.reject(pgError('syntax error at or near "CREATE"', "42601"));
      if (s.text.startsWith("CREATE INDEX")) {
        return Promise.reject(pgError("cannot execute CREATE INDEX in a read-only transaction", "25006"));
      }
      return undefined;
    });
    const res = await runReadWrite("CREATE INDEX CONCURRENTLY i ON t (a)");
    assert.equal(res.ok, false);
    // Without the SQL the CONCURRENTLY form is invisible, and the server/role
    // message would be given instead.
    assert.match(res.error ?? "", /^Blocked by read-only mode, but ALLOW_WRITES=1 would not help/);
  });

  it("runReadOnly with ALLOW_WRITES set says the call itself is read-only on a 25006", async () => {
    process.env.ALLOW_WRITES = "1";
    useRecordingClient((s) => {
      if (s.text.startsWith("DECLARE")) return Promise.reject(pgError('syntax error at or near "INSERT"', "42601"));
      if (s.text.startsWith("INSERT")) {
        return Promise.reject(pgError("cannot execute INSERT in a read-only transaction", "25006"));
      }
      return undefined;
    });
    const res = await runReadOnly("INSERT INTO t VALUES (1)");
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /^Write blocked: this call runs in a READ ONLY transaction/);
  });

  describe("planUnboundPlaceholders", () => {
    const SQL = "EXPLAIN (GENERIC_PLAN) SELECT * FROM t WHERE id = $1";
    const plan = { rows: [{ "QUERY PLAN": "Index Scan" }], fields: [], command: "EXPLAIN", rowCount: 1 };

    /** DECLARE refuses an EXPLAIN; the extended run fails `extendedCode`, the simple one plans. */
    function useGenericPlanServer(extendedCode: string | undefined): void {
      useRecordingClient((s) => {
        if (s.text.startsWith("DECLARE")) return Promise.reject(pgError('syntax error at or near "EXPLAIN"', "42601"));
        if (s.text === SQL && s.queryMode === "extended") {
          if (extendedCode === undefined) return Promise.resolve(plan);
          return Promise.reject(pgError("bind message supplies 0 parameters", extendedCode));
        }
        if (s.text === SQL) return Promise.resolve(plan);
        return undefined;
      });
    }

    it("after the 08P01 single-statement proof, runs the identical text on the simple protocol, READ ONLY", async () => {
      useGenericPlanServer("08P01");
      const res = await runReadOnly(SQL, [], {}, { planUnboundPlaceholders: true });
      assert.equal(res.ok, true, res.error);
      assert.deepEqual(res.data?.rows, [{ "QUERY PLAN": "Index Scan" }]);
      assert.equal(seen[0]?.text, "BEGIN READ ONLY");
      const runs = seen.filter((s) => s.text === SQL);
      assert.equal(runs.length, 2);
      // Proof first, on the extended protocol with nothing bound...
      assert.equal(runs[0]?.queryMode, "extended");
      assert.deepEqual(runs[0]?.values, []);
      // ...then the same string with no values and no forced protocol: simple.
      assert.equal(runs[1]?.queryMode, undefined);
      assert.equal(runs[1]?.values, undefined);
      // The aborted savepoint is cleared between the two, and the transaction
      // is rolled back, never committed.
      const t = texts();
      const between = t.slice(seen.indexOf(runs[0] as SeenStatement) + 1, seen.indexOf(runs[1] as SeenStatement));
      assert.deepEqual(between, ["ROLLBACK TO SAVEPOINT __pgmcp_sp", "RELEASE SAVEPOINT __pgmcp_sp"]);
      assert.ok(t.includes("ROLLBACK"));
      assert.ok(!t.includes("COMMIT"));
    });

    it("takes a 42P18 (a placeholder with no inferable type) as the same proof", async () => {
      useGenericPlanServer("42P18");
      const res = await runReadOnly(SQL, [], {}, { planUnboundPlaceholders: true });
      assert.equal(res.ok, true, res.error);
      const runs = seen.filter((s) => s.text === SQL);
      assert.equal(runs.length, 2);
      assert.equal(runs[0]?.queryMode, "extended");
      assert.equal(runs[1]?.queryMode, undefined);
      assert.ok(!texts().includes("COMMIT"));
    });

    it("does not reach the simple protocol on any other failure (a multi-statement 42601)", async () => {
      useGenericPlanServer("42601");
      const res = await runReadOnly(SQL, [], {}, { planUnboundPlaceholders: true });
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /\(code: 42601\)/);
      assert.equal(seen.filter((s) => s.text === SQL).length, 1);
    });

    it("returns the extended-protocol result when it plans (no placeholders), with no second run", async () => {
      useGenericPlanServer(undefined);
      const res = await runReadOnly(SQL, [], {}, { planUnboundPlaceholders: true });
      assert.equal(res.ok, true, res.error);
      assert.equal(seen.filter((s) => s.text === SQL).length, 1);
      assert.ok(texts().includes("RELEASE SAVEPOINT __pgmcp_sp"));
    });

    it("is off by default: the 08P01 is the answer", async () => {
      useGenericPlanServer("08P01");
      const res = await runReadOnly(SQL);
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /\(code: 08P01\)/);
      assert.equal(seen.filter((s) => s.text === SQL).length, 1);
    });

    it("never applies when params are bound: a count mismatch there is the caller's", async () => {
      useGenericPlanServer("08P01");
      const res = await runReadOnly(SQL, [1, 2], {}, { planUnboundPlaceholders: true });
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /\(code: 08P01\)/);
      assert.equal(seen.filter((s) => s.text === SQL).length, 1);
    });

    it("still refuses a write statement before connecting", async () => {
      useGenericPlanServer("08P01");
      const res = await runReadOnly("COMMIT", [], {}, { planUnboundPlaceholders: true });
      assert.equal(res.ok, false);
      assert.equal(seen.length, 0);
    });
  });
});

describe("shareShutdown", () => {
  it("runs once, and every caller waits for that run to finish", async () => {
    let runs = 0;
    let finished = false;
    const cleanup = shareShutdown(async () => {
      runs++;
      await new Promise((r) => setTimeout(r, 50));
      finished = true;
    });
    // First trigger (SIGTERM), then a second (stdin 'end') while it is in flight.
    const first = cleanup();
    const second = cleanup();
    await second;
    assert.equal(finished, true, "the second trigger resolved before the shutdown finished");
    await first;
    await cleanup();
    assert.equal(runs, 1);
  });

  it("swallows a failing shutdown so the exit still happens", async () => {
    const cleanup = shareShutdown(async () => {
      throw new Error("pool.end failed");
    });
    await cleanup();
    await cleanup();
  });
});

// `POSTGRES_LOCK_TIMEOUT_MS` / `POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS`:
// optional startup GUCs, an integer from 0 (disabled) to 2^31-1.
describe("optional startup GUC timeouts (lock_timeout, idle_in_transaction_session_timeout)", () => {
  const KEYS = ["POSTGRES_LOCK_TIMEOUT_MS", "POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS"] as const;
  const saved = new Map<string, string | undefined>();
  beforeEach(() => {
    for (const k of KEYS) {
      saved.set(k, process.env[k]);
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of KEYS) {
      const v = saved.get(k);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("is undefined when unset, so the server default stands", () => {
    assert.equal(getLockTimeoutMs(), undefined);
    assert.equal(getIdleInTransactionTimeoutMs(), undefined);
  });

  it("accepts 0 (disabled) and the 2^31-1 ceiling", () => {
    process.env.POSTGRES_LOCK_TIMEOUT_MS = "0";
    assert.equal(getLockTimeoutMs(), 0);
    process.env.POSTGRES_LOCK_TIMEOUT_MS = "5000";
    assert.equal(getLockTimeoutMs(), 5000);
    process.env.POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS = "2147483647";
    assert.equal(getIdleInTransactionTimeoutMs(), 2_147_483_647);
  });

  it("rejects a fraction, a negative, and an out-of-range value with one warning each", () => {
    const warnings = captureWarnings(() => {
      for (const v of ["-1", "2.5", "abc", "", "9999999999"]) {
        process.env.POSTGRES_LOCK_TIMEOUT_MS = v;
        assert.equal(getLockTimeoutMs(), undefined, JSON.stringify(v));
        getLockTimeoutMs();
      }
    });
    assert.equal(warnings.length, 5, JSON.stringify(warnings));
    for (const w of warnings) assert.match(w, /POSTGRES_LOCK_TIMEOUT_MS=.* is not an integer from 0 to 2147483647/);
  });

  it("is passed to pg as a STRING so 0 is actually sent (numeric 0 is falsy to pg)", () => {
    process.env.DATABASE_URL = "postgres://u@localhost/db";
    try {
      process.env.POSTGRES_LOCK_TIMEOUT_MS = "0";
      process.env.POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS = "0";
      const cfg = connectionConfig() as Record<string, unknown>;
      assert.equal(cfg.lock_timeout, "0");
      assert.equal(cfg.idle_in_transaction_session_timeout, "0");
    } finally {
      delete process.env.DATABASE_URL;
    }
  });

  it("is omitted when unset", () => {
    process.env.DATABASE_URL = "postgres://u@localhost/db";
    try {
      const cfg = connectionConfig() as Record<string, unknown>;
      assert.equal("lock_timeout" in cfg, false);
      assert.equal("idle_in_transaction_session_timeout" in cfg, false);
    } finally {
      delete process.env.DATABASE_URL;
    }
  });
});

describe("connectionConfig: POSTGRES_SSL_REJECT_UNAUTHORIZED overrides DSN ssl params", () => {
  const saved = new Map<string, string | undefined>();
  const KEYS = ["DATABASE_URL", "POSTGRES_SSL_REJECT_UNAUTHORIZED"] as const;
  beforeEach(() => {
    for (const k of KEYS) {
      saved.set(k, process.env[k]);
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of KEYS) {
      const v = saved.get(k);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("strips sslmode/sslrootcert from the DSN, attaches the env ssl object, and warns once", () => {
    process.env.DATABASE_URL = "postgres://u@h/db?sslmode=no-verify&sslrootcert=/ca.pem&application_name=keep";
    process.env.POSTGRES_SSL_REJECT_UNAUTHORIZED = "true";
    const warnings = captureWarnings(() => {
      // Repeated calls: the override is announced once per process, not once
      // per connection config build.
      for (let i = 0; i < 3; i++) {
        const cfg = connectionConfig() as { connectionString?: string; ssl?: { rejectUnauthorized?: boolean } };
        assert.equal(cfg.connectionString!.includes("sslmode="), false);
        assert.equal(cfg.connectionString!.includes("sslrootcert="), false);
        assert.match(cfg.connectionString!, /application_name=keep/);
        assert.deepEqual(cfg.ssl, { rejectUnauthorized: true });
      }
    });
    assert.equal(warnings.length, 1, JSON.stringify(warnings));
    assert.match(warnings[0]!, /overrides the ssl parameters in DATABASE_URL/);
  });

  it("leaves the DSN untouched when the env var is unset", () => {
    const dsn = "postgres://u@h/db?sslmode=require";
    process.env.DATABASE_URL = dsn;
    delete process.env.POSTGRES_SSL_REJECT_UNAUTHORIZED;
    const cfg = connectionConfig() as { connectionString?: string };
    assert.equal(cfg.connectionString, dsn);
  });
});

describe("stripSslDsnParams", () => {
  it("removes every SSL query parameter that would override the env ssl object", () => {
    for (const name of ["sslmode", "ssl", "sslrootcert", "sslcert", "sslkey", "sslnegotiation", "uselibpqcompat"]) {
      const { connectionString, removed } = stripSslDsnParams(`postgres://u@h/db?keep=1&${name}=x&also=2`);
      assert.deepEqual(removed, [name], name);
      assert.match(connectionString, /keep=1/);
      assert.match(connectionString, /also=2/);
      assert.equal(connectionString.includes(`${name}=`), false, name);
    }
  });

  it("leaves a DSN without SSL params untouched", () => {
    const dsn = "postgres://u@h/db?application_name=x";
    const r = stripSslDsnParams(dsn);
    assert.equal(r.connectionString, dsn);
    assert.deepEqual(r.removed, []);
  });

  it("still strips a hostless DSN that new URL() rejects, without leaking the placeholder host", () => {
    const { connectionString, removed } = stripSslDsnParams("postgres://u@/db?sslmode=require");
    assert.deepEqual(removed, ["sslmode"]);
    assert.equal(connectionString.includes("sslmode"), false);
    // The parser's dummy host must be undone: left in, pg would dial
    // ___DUMMY___ instead of the default host.
    assert.equal(connectionString.includes("___DUMMY___"), false, connectionString);
    assert.equal(connectionString, "postgres://u@/db");
  });

  it("returns a string it cannot parse unchanged", () => {
    const r = stripSslDsnParams("not a url at all::");
    assert.equal(r.connectionString, "not a url at all::");
    assert.deepEqual(r.removed, []);
  });
});

describe("formatPgError drops a row-value detail by SQLSTATE, whatever the locale", () => {
  it("suppresses detail on constraint-failure SQLSTATEs even without the English prefix", () => {
    for (const code of ["23505", "23514", "23502", "23503", "23P01"]) {
      const err = Object.assign(new Error("constraint failed"), {
        code,
        detail: "Schlüssel (email)=(a@b.com) existiert bereits.",
      });
      const text = formatPgError(err);
      assert.equal(text.includes("a@b.com"), false, code);
    }
  });

  it("still suppresses the English row-value prefixes when no SQLSTATE is present", () => {
    for (const detail of ["Key (email)=(a@b.com) already exists.", 'Failing row contains (1, "secret", true).']) {
      const err = Object.assign(new Error("constraint failed"), { detail });
      const text = formatPgError(err);
      assert.equal(text.includes("a@b.com"), false, detail);
      assert.equal(text.includes("secret"), false, detail);
    }
  });

  it("keeps a detail that quotes no row values and carries another SQLSTATE", () => {
    const err = Object.assign(new Error("syntax error"), { code: "42601", detail: 'at or near "1"' });
    assert.match(formatPgError(err), /detail: at or near/);
  });
});

describe("standard_conforming_strings refusal", () => {
  const originalConnect = pg.Pool.prototype.connect;
  const originalError = console.error;
  beforeEach(async () => {
    process.env.DATABASE_URL = "postgres://stub-host/stubdb";
    console.error = () => {};
    await shutdown();
  });
  afterEach(async () => {
    pg.Pool.prototype.connect = originalConnect;
    console.error = originalError;
    await shutdown();
    delete process.env.DATABASE_URL;
  });

  function useClient(scs: string) {
    const client = {
      connection: { stream: { on() {}, removeListener() {}, destroy() {} } },
      async query(config: unknown) {
        const sql = typeof config === "string" ? config : ((config as { text?: string }).text ?? "");
        if (sql.includes("pg_backend_pid")) {
          return {
            rows: [{ pid: 4242, standard_conforming_strings: scs }],
            fields: [],
            rowCount: 1,
          };
        }
        if (sql.startsWith("FETCH")) return { rows: [], fields: [], command: "FETCH", rowCount: 0 };
        return { rows: [], fields: [], command: "", rowCount: 0 };
      },
      release() {},
      on() {
        return this;
      },
      removeListener() {
        return this;
      },
    };
    pg.Pool.prototype.connect = (() => Promise.resolve(client)) as unknown as typeof pg.Pool.prototype.connect;
  }

  it("refuses a backslash statement on a session with standard_conforming_strings=off", async () => {
    useClient("off");
    const res = await runReadOnly("SELECT 'a\\'b'");
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /standard_conforming_strings="off"/);
  });

  it("does not check the setting for a statement with no backslash", async () => {
    useClient("off");
    const res = await runReadOnly("SELECT 1");
    assert.equal(res.ok, true, res.error);
  });

  it("a backslash statement on a session with standard_conforming_strings=on succeeds", async () => {
    useClient("on");
    const res = await runReadOnly("SELECT 'a\\'b'");
    assert.equal(res.ok, true, res.error);
  });

  it("treats a session answer without the standard_conforming_strings column as on", async () => {
    // Only the pid arrives (an older/partial stub, or a pooler that refused the
    // setting read): must not refuse a statement it can otherwise judge.
    const client = {
      connection: { stream: { on() {}, removeListener() {}, destroy() {} } },
      async query(config: unknown) {
        const sql = typeof config === "string" ? config : ((config as { text?: string }).text ?? "");
        if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 4242 }], fields: [], rowCount: 1 };
        if (sql.startsWith("FETCH")) return { rows: [], fields: [], command: "FETCH", rowCount: 0 };
        return { rows: [], fields: [], command: "", rowCount: 0 };
      },
      release() {},
      on() {
        return this;
      },
      removeListener() {
        return this;
      },
    };
    pg.Pool.prototype.connect = (() => Promise.resolve(client)) as unknown as typeof pg.Pool.prototype.connect;
    const res = await runReadOnly("SELECT 'a\\'b'");
    assert.equal(res.ok, true, res.error);
  });

  it("writes one user audit line with PGMCP_BLOCKED for the scc refusal", async () => {
    const { initAudit, resetAuditForTests, setAuditSinkForTests } = await import("./audit.js");
    resetAuditForTests();
    process.env.POSTGRES_AUDIT_LOG = "1";
    initAudit();
    const lines: string[] = [];
    setAuditSinkForTests((line) => lines.push(line));
    try {
      useClient("off");
      const sql = "SELECT 'a\\'b'";
      const res = await runReadOnly(sql);
      assert.equal(res.ok, false);
      const entries = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.source === "user");
      assert.equal(entries.length, 1, JSON.stringify(lines));
      assert.equal(entries[0]!.sql, sql);
      assert.equal(entries[0]!.ok, false);
      assert.equal(entries[0]!.sqlstate, "PGMCP_BLOCKED");
    } finally {
      resetAuditForTests();
      delete process.env.POSTGRES_AUDIT_LOG;
    }
  });

  it("also applies on the rollback path (pg_explain analyze + ALLOW_WRITES)", async () => {
    useClient("off");
    const originalWrites = process.env.ALLOW_WRITES;
    process.env.ALLOW_WRITES = "1";
    try {
      const res = await runReadWriteRollback("SELECT 'a\\'b'");
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /standard_conforming_strings="off"/);
    } finally {
      if (originalWrites === undefined) delete process.env.ALLOW_WRITES;
      else process.env.ALLOW_WRITES = originalWrites;
    }
  });
});

describe("request cancellation", () => {
  const originalConnect = pg.Pool.prototype.connect;
  const originalClient = {
    connect: pg.Client.prototype.connect,
    query: pg.Client.prototype.query,
    end: pg.Client.prototype.end,
  };
  const originalError = console.error;
  beforeEach(async () => {
    process.env.DATABASE_URL = "postgres://stub-host/stubdb";
    delete process.env.ALLOW_WRITES;
    delete process.env.POSTGRES_QUERY_DEADLINE_MS;
    console.error = () => {};
    await shutdown();
  });
  afterEach(async () => {
    pg.Pool.prototype.connect = originalConnect;
    Object.assign(pg.Client.prototype, originalClient);
    console.error = originalError;
    await shutdown();
    delete process.env.DATABASE_URL;
  });

  it("cancels the backend and fails the call when the request signal aborts mid-statement", async () => {
    const controller = new AbortController();
    const cancelCalls: { sql: string; params: unknown[] }[] = [];
    let queryStarted = false;
    const client = {
      connection: { stream: { on() {}, removeListener() {}, destroy() {} } },
      async query(config: unknown) {
        const sql = typeof config === "string" ? config : ((config as { text?: string }).text ?? "");
        if (sql.startsWith("DECLARE")) {
          queryStarted = true;
          controller.abort();
          return new Promise(() => {});
        }
        if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 4242 }], fields: [], rowCount: 1 };
        return { rows: [], fields: [], command: "", rowCount: 0 };
      },
      release() {},
      on() {
        return this;
      },
      removeListener() {
        return this;
      },
    };
    pg.Pool.prototype.connect = (() => Promise.resolve(client)) as unknown as typeof pg.Pool.prototype.connect;
    pg.Client.prototype.connect = (() => Promise.resolve()) as unknown as typeof pg.Client.prototype.connect;
    pg.Client.prototype.query = ((sql: string, params: unknown[]) => {
      cancelCalls.push({ sql, params });
      return Promise.resolve({ rows: [{ cancelled: true }], rowCount: 1 });
    }) as unknown as typeof pg.Client.prototype.query;
    pg.Client.prototype.end = (() => Promise.resolve()) as typeof pg.Client.prototype.end;
    const res = await runWithRequestSignal(controller.signal, () => runReadOnly("SELECT stuck()"));
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /cancelled/i);
    assert.ok(queryStarted, "the statement was actually in flight");
    assert.deepEqual(cancelCalls, [{ sql: "SELECT pg_cancel_backend($1) AS cancelled", params: [4242] }]);
  });

  it("runReadWrite refuses a pre-aborted request without taking a connection, and its write path is untouched", async () => {
    const controller = new AbortController();
    controller.abort();
    let connects = 0;
    pg.Pool.prototype.connect = (() => {
      connects++;
      return Promise.reject(new Error("should not be called"));
    }) as unknown as typeof pg.Pool.prototype.connect;
    const res = await runWithRequestSignal(controller.signal, () => {
      process.env.ALLOW_WRITES = "1";
      return runReadWrite("UPDATE t SET a = 1").finally(() => {
        delete process.env.ALLOW_WRITES;
      });
    });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /cancelled by the client before the statement was sent/);
    assert.equal(connects, 0, "no connection should have been checked out");
  });

  it("a late abort after the call completed does not cancel a backend", async () => {
    const controller = new AbortController();
    const cancelCalls: unknown[] = [];
    const client = {
      connection: { stream: { on() {}, removeListener() {}, destroy() {} } },
      async query(config: unknown) {
        const sql = typeof config === "string" ? config : ((config as { text?: string }).text ?? "");
        if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 4242 }], fields: [], rowCount: 1 };
        if (sql.startsWith("FETCH")) return { rows: [], fields: [], command: "FETCH", rowCount: 0 };
        return { rows: [], fields: [], command: "", rowCount: 0 };
      },
      release() {},
      on() {
        return this;
      },
      removeListener() {
        return this;
      },
    };
    pg.Pool.prototype.connect = (() => Promise.resolve(client)) as unknown as typeof pg.Pool.prototype.connect;
    pg.Client.prototype.query = ((sql: string) => {
      cancelCalls.push(sql);
      return Promise.resolve({ rows: [{ cancelled: true }], rowCount: 1 });
    }) as unknown as typeof pg.Client.prototype.query;
    const res = await runWithRequestSignal(controller.signal, () => runReadOnly("SELECT 1"));
    assert.equal(res.ok, true, res.error);
    // The request completed; a cancel signal arriving now must not reach any backend.
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(cancelCalls, []);
  });

  it("removes the abort listener once the statement finishes", async () => {
    const controller = new AbortController();
    const added: { type: string; fn: () => void }[] = [];
    const removed: { type: string; fn: () => void }[] = [];
    const realAdd = controller.signal.addEventListener.bind(controller.signal);
    const realRemove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.addEventListener = ((type: string, fn: () => void, opts?: unknown) => {
      added.push({ type, fn });
      return realAdd(type, fn, opts as never);
    }) as typeof controller.signal.addEventListener;
    controller.signal.removeEventListener = ((type: string, fn: () => void) => {
      removed.push({ type, fn });
      return realRemove(type, fn);
    }) as typeof controller.signal.removeEventListener;
    const client = {
      connection: { stream: { on() {}, removeListener() {}, destroy() {} } },
      async query(config: unknown) {
        const sql = typeof config === "string" ? config : ((config as { text?: string }).text ?? "");
        if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 4242 }], fields: [], rowCount: 1 };
        if (sql.startsWith("FETCH")) return { rows: [], fields: [], command: "FETCH", rowCount: 0 };
        return { rows: [], fields: [], command: "", rowCount: 0 };
      },
      release() {},
      on() {
        return this;
      },
      removeListener() {
        return this;
      },
    };
    pg.Pool.prototype.connect = (() => Promise.resolve(client)) as unknown as typeof pg.Pool.prototype.connect;
    const res = await runWithRequestSignal(controller.signal, () => runReadOnly("SELECT 1"));
    assert.equal(res.ok, true, res.error);
    assert.equal(added.length, 1, "the guard must register exactly one abort listener");
    assert.equal(removed.length, 1, "the guard must remove it on stop()");
    assert.equal(removed[0]!.fn, added[0]!.fn);
  });

  it("a cancel before the poll is refused when runReadWrite reaches the guard, and the checkout is not discarded", async () => {
    // The pre-acquire check catches the common case; this is the window where
    // the abort lands after checkout but before runGuarded registers:
    // runGuarded's own signal.aborted check throws preSendCancelError and the
    // finally block must release the healthy checkout WITHOUT a discard reason.
    const controller = new AbortController();
    let connects = 0;
    const releases: unknown[] = [];
    const client = {
      connection: { stream: { on() {}, removeListener() {}, destroy() {} } },
      async query() {
        return { rows: [], fields: [], command: "", rowCount: 0 };
      },
      release(err?: unknown) {
        releases.push(err);
      },
      on() {
        return this;
      },
      removeListener() {
        return this;
      },
    };
    pg.Pool.prototype.connect = (() => {
      connects++;
      // Abort lands during the checkout await, i.e. after the pre-acquire
      // check passed but before runGuarded's check.
      controller.abort();
      return Promise.resolve(client);
    }) as unknown as typeof pg.Pool.prototype.connect;
    const res = await runWithRequestSignal(controller.signal, () => {
      process.env.ALLOW_WRITES = "1";
      return runReadWrite("UPDATE t SET a = 1").finally(() => {
        delete process.env.ALLOW_WRITES;
      });
    });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /cancelled by the client before the statement was sent/);
    assert.equal(connects, 1);
    assert.equal(releases.length, 1);
    assert.equal(releases[0], undefined, "a never-sent checkout goes back to the pool without a discard reason");
  });

  it("refuses a request that is already cancelled before taking a connection, and releases the checkout cleanly", async () => {
    const controller = new AbortController();
    controller.abort();
    let connects = 0;
    const releases: unknown[] = [];
    pg.Pool.prototype.connect = (() => {
      connects++;
      return Promise.resolve({
        query: async () => ({ rows: [{ pid: 4242 }], fields: [], rowCount: 1 }),
        release(err?: unknown) {
          releases.push(err);
        },
        on() {
          return this;
        },
        removeListener() {
          return this;
        },
      });
    }) as unknown as typeof pg.Pool.prototype.connect;
    const res = await runWithRequestSignal(controller.signal, () => runReadOnly("SELECT 1"));
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /cancelled by the client before the statement was sent/);
    assert.equal(connects, 0, "no connection should have been checked out");
  });
});

describe("raw text for date and timestamp without time zone (pg-types parsers)", () => {
  // pg keeps ONE process-wide pg-types registry, so these pin exactly what a
  // result column of each OID comes back as, through the same getTypeParser
  // node-pg calls per value.
  const parse = (oid: number, value: string | null): unknown =>
    (pg.types.getTypeParser as unknown as (id: number, format?: string) => (v: string | null) => unknown)(
      oid,
      "text",
    )(value);

  it("installs the raw parsers for the scalar and array temporal OIDs", () => {
    assert.deepEqual(RAW_TEMPORAL_TYPE_OIDS, { date: 1082, timestamp: 1114, dateArray: 1182, timestampArray: 1115 });
    for (const oid of Object.values(RAW_TEMPORAL_TYPE_OIDS)) {
      const parser = (pg.types.getTypeParser as unknown as (id: number, format?: string) => (v: string) => unknown)(
        oid,
        "text",
      );
      assert.equal(typeof parser, "function");
      // not a plain text pass-through: the array parsers split the literal.
      if (oid === 1182 || oid === 1115) assert.deepEqual(parser("{x}"), ["x"]);
    }
  });

  it("DATE (1082) comes back as the exact string postgres printed, not a Date", () => {
    assert.equal(parse(1082, "2026-03-01"), "2026-03-01");
    assert.equal(typeof parse(1082, "2026-03-01"), "string");
    assert.equal(parse(1082, null), null);
  });

  it("TIMESTAMP WITHOUT TIME ZONE (1114) keeps the raw text, including fractional seconds", () => {
    assert.equal(parse(1114, "2026-03-01 12:34:56.789"), "2026-03-01 12:34:56.789");
    assert.equal(typeof parse(1114, "2026-03-01 12:34:56.789"), "string");
    assert.equal(parse(1114, "2026-03-01 00:00:00"), "2026-03-01 00:00:00");
    assert.equal(parse(1114, null), null);
  });

  it("DATE[] (1182) comes back as an array of raw text, preserving NULL elements", () => {
    assert.deepEqual(parse(1182, '{2026-03-01,"2026-03-02",NULL}'), ["2026-03-01", "2026-03-02", null]);
    assert.deepEqual(parse(1182, "{}"), []);
    assert.equal(parse(1182, null), null);
  });

  it("TIMESTAMP[] (1115) comes back as an array of raw text", () => {
    assert.deepEqual(parse(1115, '{"2026-03-01 12:34:56.789","2026-03-02 00:00:00"}'), [
      "2026-03-01 12:34:56.789",
      "2026-03-02 00:00:00",
    ]);
    assert.equal(parse(1115, null), null);
  });

  it("leaves timestamptz (1184) as the driver's Date -- it IS an instant", () => {
    assert.ok(parse(1184, "2026-03-01 12:34:56+02") instanceof Date);
  });
});

describe("toQueryResult truncation flag", () => {
  const field = (name: string) => ({ name, dataTypeID: 23 }) as pg.FieldDef;
  const make = (rows: Record<string, unknown>[], rowCount: number | null = rows.length) =>
    ({ rows, fields: [field("n")], command: "SELECT", rowCount }) as unknown as pg.QueryResult;

  it("sets truncated: true and slices to the cap when the cursor fetched cap+1 rows", () => {
    const out = toQueryResult(make([{ n: 1 }, { n: 2 }, { n: 3 }], 3), 2, {}, true);
    assert.deepEqual(out.rows, [{ n: 1 }, { n: 2 }]);
    assert.equal(out.truncated, true);
    assert.equal(out.rowCount, 2, "the cursor path reports the rows it returned, not the probe row");
  });

  it("omits truncated at the exact boundary (rows == cap)", () => {
    const out = toQueryResult(make([{ n: 1 }, { n: 2 }]), 2, {}, true);
    assert.equal(out.rows.length, 2);
    assert.equal("truncated" in out, false);
    assert.equal(out.truncated, undefined);
  });

  it("keeps the affected-row count on the direct path even when the rows were truncated", () => {
    const out = toQueryResult(make([{ n: 1 }], 10), 1, {}, false);
    assert.equal(out.truncated, undefined, "one row against a cap of one is not truncated");
    const out2 = toQueryResult(make([{ n: 1 }, { n: 2 }], 10), 1, {}, false);
    assert.equal(out2.truncated, true);
    assert.equal(out2.rowCount, 10, "affected rows are not rewritten on the direct-exec path");
  });
});

describe("per-call limits: clamp and SET LOCAL statement_timeout (fake client)", () => {
  const ENV_KEYS = ["DATABASE_URL", "POSTGRES_MAX_ROWS", "POSTGRES_STATEMENT_TIMEOUT_MS", "ALLOW_WRITES"] as const;
  const savedEnv = new Map<string, string | undefined>();
  const originalPoolConnect = pg.Pool.prototype.connect;
  const originalPoolQuery = pg.Pool.prototype.query;
  let seen: SeenStatement[] = [];

  function useClient(respond: (s: SeenStatement) => unknown = () => undefined): void {
    const client = {
      connection: { stream: { on() {}, removeListener() {}, destroy() {} } },
      async query(config: unknown) {
        const s: SeenStatement =
          typeof config === "string"
            ? { text: config, values: undefined, queryMode: undefined }
            : {
                text: (config as { text: string }).text,
                values: (config as { values?: unknown[] }).values,
                queryMode: (config as { queryMode?: string }).queryMode,
              };
        seen.push(s);
        const answer = respond(s);
        if (answer !== undefined) return answer;
        if (s.text.startsWith("SELECT pg_backend_pid")) return { rows: [{ pid: 4242 }], fields: [], rowCount: 1 };
        if (s.text.startsWith("FETCH")) return { rows: [{ n: 1 }], fields: [], command: "FETCH", rowCount: 1 };
        if (s.text.startsWith("SET statement_timeout") || s.text.startsWith("SET LOCAL statement_timeout")) {
          return { rows: [], fields: [], command: "SET", rowCount: 0 };
        }
        return { rows: [], fields: [], command: "", rowCount: 0 };
      },
      release() {},
      on() {
        return this;
      },
      removeListener() {
        return this;
      },
    };
    pg.Pool.prototype.connect = (() => Promise.resolve(client)) as unknown as typeof pg.Pool.prototype.connect;
    pg.Pool.prototype.query = (() =>
      Promise.resolve({ rows: [], fields: [], rowCount: 0 })) as unknown as typeof pg.Pool.prototype.query;
  }

  beforeEach(async () => {
    for (const k of ENV_KEYS) savedEnv.set(k, process.env[k]);
    process.env.DATABASE_URL = "postgres://stub-host/stubdb";
    process.env.POSTGRES_MAX_ROWS = "10";
    process.env.POSTGRES_STATEMENT_TIMEOUT_MS = "30000";
    delete process.env.ALLOW_WRITES;
    seen = [];
    await shutdown();
  });
  afterEach(async () => {
    pg.Pool.prototype.connect = originalPoolConnect;
    pg.Pool.prototype.query = originalPoolQuery;
    await shutdown();
    for (const k of ENV_KEYS) {
      const v = savedEnv.get(k);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const texts = () => seen.map((s) => s.text);

  it("uses a lower max_rows as the row cap", async () => {
    useClient((s) =>
      s.text.startsWith("FETCH")
        ? { rows: [{ n: 1 }, { n: 2 }, { n: 3 }], fields: [], command: "FETCH", rowCount: 3 }
        : undefined,
    );
    const res = await runReadOnly("SELECT generate_series(1, 100)", [], {}, { max_rows: 2 });
    assert.equal(res.ok, true, res.error);
    assert.ok(texts().includes("FETCH 3 FROM __pgmcp_cur"), JSON.stringify(texts()));
    assert.equal(res.data?.rows.length, 2);
    assert.equal(res.data?.truncated, true);
    assert.equal(res.data?.limits, undefined, "no clamp, so no limits field");
  });

  it("clamps max_rows above POSTGRES_MAX_ROWS to the env cap and reports it in limits", async () => {
    process.env.POSTGRES_MAX_ROWS = "5";
    useClient((s) =>
      s.text.startsWith("FETCH") ? { rows: [], fields: [], command: "FETCH", rowCount: 0 } : undefined,
    );
    const res = await runReadOnly("SELECT 1", [], {}, { max_rows: 500 });
    assert.equal(res.ok, true, res.error);
    assert.ok(texts().includes("FETCH 6 FROM __pgmcp_cur"), JSON.stringify(texts()));
    assert.deepEqual(res.data?.limits, { max_rows: 5, requested_max_rows: 500 });
  });

  it("installs a lower timeout_ms with SET LOCAL statement_timeout inside the transaction", async () => {
    useClient();
    const res = await runReadOnly("SELECT 1", [], {}, { timeout_ms: 250 });
    assert.equal(res.ok, true, res.error);
    const t = texts();
    assert.ok(t.includes("SET LOCAL statement_timeout = 250"), JSON.stringify(t));
    assert.ok(t.indexOf("BEGIN READ ONLY") < t.indexOf("SET LOCAL statement_timeout = 250"));
    assert.equal(res.data?.limits, undefined);
  });

  it("clamps timeout_ms above POSTGRES_STATEMENT_TIMEOUT_MS and installs no SET LOCAL", async () => {
    process.env.POSTGRES_STATEMENT_TIMEOUT_MS = "5000";
    useClient();
    const res = await runReadOnly("SELECT 1", [], {}, { timeout_ms: 999999 });
    assert.equal(res.ok, true, res.error);
    assert.ok(!texts().some((s) => s.startsWith("SET LOCAL statement_timeout")), JSON.stringify(texts()));
    assert.deepEqual(res.data?.limits, { timeout_ms: 5000, requested_timeout_ms: 999999 });
  });

  it("ignores a non-positive or fractional per-call request from a direct caller (Zod would reject it)", async () => {
    useClient();
    const res = await runReadOnly("SELECT 1", [], {}, { timeout_ms: 0, max_rows: 0 });
    assert.equal(res.ok, true, res.error);
    assert.ok(!texts().some((s) => s.startsWith("SET LOCAL statement_timeout")), JSON.stringify(texts()));
    assert.equal(res.data?.limits, undefined, "an ignored request is not a clamp");
  });

  it("ignores a FRACTIONAL max_rows from a direct caller and keeps the env cap as the FETCH bound", async () => {
    useClient((s) =>
      s.text.startsWith("DECLARE")
        ? { rows: [], fields: [], command: "DECLARE", rowCount: 0 }
        : s.text.startsWith("FETCH")
          ? { rows: [{ n: 1 }], fields: [], command: "FETCH", rowCount: 1 }
          : undefined,
    );
    const res = await runReadOnly("SELECT generate_series(1, 100)", [], {}, { max_rows: 2.5 });
    assert.equal(res.ok, true, res.error);
    // env cap is 10, so the bound is maxRows + 1 = 11. A fractional 2.5 honoured
    // would have produced FETCH 3.5 (a server error), and a floored 2 would have
    // produced FETCH 3.
    assert.ok(texts().includes("FETCH 11 FROM __pgmcp_cur"), JSON.stringify(texts()));
    assert.equal(res.data?.limits, undefined, "an ignored request is not a clamp");
    assert.equal(res.data?.truncated, undefined, "one row against the env cap of 10 is not truncated");
  });

  it("ignores max_rows: 0 from a direct caller and keeps the env cap as the FETCH bound", async () => {
    useClient((s) =>
      s.text.startsWith("DECLARE")
        ? { rows: [], fields: [], command: "DECLARE", rowCount: 0 }
        : s.text.startsWith("FETCH")
          ? { rows: [{ n: 1 }], fields: [], command: "FETCH", rowCount: 1 }
          : undefined,
    );
    const res = await runReadOnly("SELECT generate_series(1, 100)", [], {}, { max_rows: 0 });
    assert.equal(res.ok, true, res.error);
    // max_rows: 0, if honoured, would have bounded the cursor at FETCH 1 and
    // truncated every result to nothing.
    assert.ok(texts().includes("FETCH 11 FROM __pgmcp_cur"), JSON.stringify(texts()));
    assert.equal(res.data?.limits, undefined, "an ignored request is not a clamp");
    assert.equal(res.data?.rows.length, 1);
    assert.equal(res.data?.truncated, undefined);
  });

  it("applies timeout_ms and max_rows on the write path too", async () => {
    process.env.ALLOW_WRITES = "1";
    useClient();
    const res = await runReadWrite("UPDATE t SET a = 1", [], { timeout_ms: 100, max_rows: 1 });
    assert.equal(res.ok, true, res.error);
    const t = texts();
    assert.ok(t.indexOf("BEGIN") < t.indexOf("SET LOCAL statement_timeout = 100"));
    assert.ok(t.includes("FETCH 2 FROM __pgmcp_cur"));
  });
});

describe("splitSqlStatements", () => {
  it("splits on top-level semicolons and trims", () => {
    assert.deepEqual(splitSqlStatements("SELECT 1; SELECT 2;"), ["SELECT 1", "SELECT 2"]);
    assert.deepEqual(splitSqlStatements("  SELECT 1  ;\n  SELECT 2  "), ["SELECT 1", "SELECT 2"]);
  });

  it("drops empty statements and a trailing semicolon", () => {
    assert.deepEqual(splitSqlStatements("SELECT 1;;; ;"), ["SELECT 1"]);
    assert.deepEqual(splitSqlStatements("; SELECT 1 ; "), ["SELECT 1"]);
    assert.deepEqual(splitSqlStatements("   "), []);
    assert.deepEqual(splitSqlStatements("-- just a comment"), []);
  });

  it("does not split on semicolons inside single-quoted strings (including '' escapes)", () => {
    assert.deepEqual(splitSqlStatements("SELECT 'a;b'; SELECT 'it''s; fine'"), [
      "SELECT 'a;b'",
      "SELECT 'it''s; fine'",
    ]);
  });

  it("does not split on semicolons inside E'' strings with backslash escapes", () => {
    assert.deepEqual(splitSqlStatements("SELECT E'a\\';b'; SELECT 2"), ["SELECT E'a\\';b'", "SELECT 2"]);
    assert.deepEqual(splitSqlStatements("SELECT E'\\' ; still string'; SELECT 2"), [
      "SELECT E'\\' ; still string'",
      "SELECT 2",
    ]);
  });

  it("does not split on semicolons inside quoted identifiers, including embedded double quotes", () => {
    assert.deepEqual(splitSqlStatements('SELECT "a;b" FROM t; SELECT "weird"";col" FROM u'), [
      'SELECT "a;b" FROM t',
      'SELECT "weird"";col" FROM u',
    ]);
  });

  it("keeps a dollar-quoted function body intact ($$ and $tag$)", () => {
    const body = `CREATE FUNCTION f() RETURNS int AS $$
BEGIN
  RETURN 1;
END;
$$ LANGUAGE plpgsql; SELECT f()`;
    assert.deepEqual(splitSqlStatements(body), [
      `CREATE FUNCTION f() RETURNS int AS $$
BEGIN
  RETURN 1;
END;
$$ LANGUAGE plpgsql`,
      "SELECT f()",
    ]);
    const tagged = "CREATE FUNCTION g() RETURNS int AS $body$ BEGIN RETURN 1; END; $body$ LANGUAGE plpgsql; SELECT 2";
    assert.equal(splitSqlStatements(tagged).length, 2);
    assert.match(splitSqlStatements(tagged)[0] ?? "", /\$body\$ BEGIN RETURN 1; END; \$body\$/);
  });

  it("does not treat $1 parameters as dollar-quote tags", () => {
    assert.deepEqual(splitSqlStatements("SELECT $1; SELECT $2"), ["SELECT $1", "SELECT $2"]);
  });

  it("ignores semicolons inside line comments", () => {
    assert.deepEqual(splitSqlStatements("SELECT 1 -- ; not a split\n; SELECT 2"), [
      "SELECT 1 -- ; not a split",
      "SELECT 2",
    ]);
  });

  it("ignores semicolons inside block comments, including nested ones", () => {
    assert.deepEqual(splitSqlStatements("SELECT 1 /* ; */; SELECT 2"), ["SELECT 1 /* ; */", "SELECT 2"]);
    assert.deepEqual(splitSqlStatements("SELECT 1 /* outer /* inner ; */ still ; */ ; SELECT 2"), [
      "SELECT 1 /* outer /* inner ; */ still ; */",
      "SELECT 2",
    ]);
  });

  it("does not split on a semicolon inside parentheses", () => {
    assert.deepEqual(splitSqlStatements("CREATE RULE r AS ON INSERT TO t DO (a; b); SELECT 1"), [
      "CREATE RULE r AS ON INSERT TO t DO (a; b)",
      "SELECT 1",
    ]);
  });

  it("leaves an unterminated dollar quote as one statement to the end", () => {
    assert.deepEqual(splitSqlStatements("SELECT $$a; b"), ["SELECT $$a; b"]);
  });

  it("does not read a $ inside an identifier as a dollar-quote opener", () => {
    // `a$b$c` is a legal postgres identifier: the `$` follows an identifier
    // character, so it cannot open a dollar quote and the `;` still splits.
    assert.deepEqual(splitSqlStatements("SELECT a$b$c FROM t; SELECT 2"), ["SELECT a$b$c FROM t", "SELECT 2"]);
  });

  it("does not split on semicolons inside X'', U&'', B'' and N'' literals", () => {
    for (const literal of ["X'dead;beef'", "U&'a;b'", "B'01;01'", "N'a;b'"]) {
      const script = `SELECT ${literal}; SELECT 2`;
      assert.deepEqual(splitSqlStatements(script), [`SELECT ${literal}`, "SELECT 2"], script);
    }
  });

  it("leaves an unterminated single-quoted string as one statement to the end", () => {
    assert.deepEqual(splitSqlStatements("SELECT 'a; SELECT 2"), ["SELECT 'a; SELECT 2"]);
  });

  it("yields no statements for a script that is only a nested block comment", () => {
    assert.deepEqual(splitSqlStatements("/* outer /* inner ; */ still ; */"), []);
  });
});

describe("runBatch (recording fake client)", () => {
  const ENV_KEYS = ["DATABASE_URL", "POSTGRES_MAX_ROWS", "POSTGRES_STATEMENT_TIMEOUT_MS", "ALLOW_WRITES"] as const;
  const savedEnv = new Map<string, string | undefined>();
  const originalPoolConnect = pg.Pool.prototype.connect;
  const originalPoolQuery = pg.Pool.prototype.query;
  let seen: SeenStatement[] = [];

  const pgError = (message: string, code: string) => Object.assign(new Error(message), { code });

  function useClient(respond: (s: SeenStatement) => unknown = () => undefined): void {
    const client = {
      connection: { stream: { on() {}, removeListener() {}, destroy() {} } },
      async query(config: unknown) {
        const s: SeenStatement =
          typeof config === "string"
            ? { text: config, values: undefined, queryMode: undefined }
            : {
                text: (config as { text: string }).text,
                values: (config as { values?: unknown[] }).values,
                queryMode: (config as { queryMode?: string }).queryMode,
              };
        seen.push(s);
        const answer = respond(s);
        if (answer !== undefined) return answer;
        if (s.text.startsWith("SELECT pg_backend_pid")) return { rows: [{ pid: 4242 }], fields: [], rowCount: 1 };
        if (s.text.startsWith("DECLARE")) return Promise.reject(pgError("syntax error at or near", "42601"));
        if (s.text.startsWith("FETCH")) {
          return { rows: [{ n: 1 }], fields: [{ name: "n", dataTypeID: 23 }], command: "FETCH", rowCount: 1 };
        }
        if (
          s.text.startsWith("SAVEPOINT") ||
          s.text.startsWith("RELEASE") ||
          s.text.startsWith("CLOSE") ||
          s.text.startsWith("ROLLBACK TO") ||
          s.text === "BEGIN" ||
          s.text === "COMMIT" ||
          s.text === "ROLLBACK" ||
          s.text === "DISCARD ALL"
        ) {
          return { rows: [], fields: [], command: s.text.split(" ")[0], rowCount: 0 };
        }
        return { rows: [], fields: [], command: "", rowCount: 0 };
      },
      release() {},
      on() {
        return this;
      },
      removeListener() {
        return this;
      },
    };
    pg.Pool.prototype.connect = (() => Promise.resolve(client)) as unknown as typeof pg.Pool.prototype.connect;
    pg.Pool.prototype.query = (() =>
      Promise.resolve({ rows: [], fields: [], rowCount: 0 })) as unknown as typeof pg.Pool.prototype.query;
  }
  const texts = () => seen.map((s) => s.text);

  beforeEach(async () => {
    for (const k of ENV_KEYS) savedEnv.set(k, process.env[k]);
    process.env.DATABASE_URL = "postgres://stub-host/stubdb";
    process.env.POSTGRES_MAX_ROWS = "10";
    process.env.POSTGRES_STATEMENT_TIMEOUT_MS = "30000";
    process.env.ALLOW_WRITES = "1";
    seen = [];
    await shutdown();
  });
  afterEach(async () => {
    pg.Pool.prototype.connect = originalPoolConnect;
    pg.Pool.prototype.query = originalPoolQuery;
    await shutdown();
    for (const k of ENV_KEYS) {
      const v = savedEnv.get(k);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("refuses when ALLOW_WRITES is off, exactly like the pg_query write path, before taking a connection", async () => {
    delete process.env.ALLOW_WRITES;
    useClient();
    const res = await runBatch("SELECT 1; SELECT 2", "commit");
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /^Write blocked: ALLOW_WRITES is not set/);
    assert.equal(seen.length, 0);
  });

  it("refuses an empty script", async () => {
    useClient();
    const res = await runBatch("  -- just a comment\n ; ", "commit");
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /No SQL statements found/);
    assert.equal(seen.length, 0);
  });

  it("commit mode opens ONE transaction, runs each statement, and COMMITs", async () => {
    useClient((s) =>
      s.text === "SELECT 1"
        ? { rows: [{ a: 1 }], fields: [{ name: "a", dataTypeID: 23 }], command: "SELECT", rowCount: 1 }
        : undefined,
    );
    const res = await runBatch("SELECT 1; SELECT 2;", "commit");
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data?.rolled_back, false);
    const t = texts();
    assert.ok(t.includes("BEGIN"));
    assert.ok(t.includes("COMMIT"));
    assert.ok(!t.includes("ROLLBACK"));
    assert.ok(t.indexOf("BEGIN") < t.indexOf("COMMIT"));
    assert.ok(t.filter((x) => x === "BEGIN").length === 1, "one transaction");
  });

  it("rollback mode ends in ROLLBACK, never COMMIT", async () => {
    useClient();
    const res = await runBatch("SELECT 1; SELECT 2", "rollback");
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data?.rolled_back, true);
    assert.match(res.data?.note ?? "", /rolled back; nothing was committed/);
    const t = texts();
    assert.ok(t.includes("ROLLBACK"));
    assert.ok(!t.includes("COMMIT"));
  });

  it("refuses a script that ends the batch's own transaction in commit mode", async () => {
    useClient();
    for (const bad of ["SELECT 1; COMMIT; SELECT 2", "ROLLBACK; SELECT 1", "END", "ABORT"]) {
      const res = await runBatch(bad, "commit");
      assert.equal(res.ok, false, bad);
      assert.match(res.error ?? "", /owns the transaction/, bad);
    }
    assert.equal(seen.length, 0, "none of those reached the server");
  });

  it("allows ROLLBACK TO SAVEPOINT inside a transaction-owning mode", async () => {
    useClient();
    const res = await runBatch("SAVEPOINT s1; ROLLBACK TO SAVEPOINT s1; SELECT 1", "commit");
    assert.equal(res.ok, true, res.error);
    assert.ok(texts().includes("SAVEPOINT s1"));
  });

  it("allows the accepted ROLLBACK TO SAVEPOINT spellings and a leading comment in both transaction modes", async () => {
    // Measured on PG 19: the leading block comment is accepted, as are the
    // WORK / TRANSACTION spellings; `ROLLBACK AND CHAIN TO s1` is a syntax
    // error and stays refused (next test).
    for (const mode of ["commit", "rollback"] as const) {
      for (const rollback of [
        "/* c */ ROLLBACK TO SAVEPOINT s1",
        "ROLLBACK TRANSACTION TO s1",
        "ROLLBACK WORK TO s1",
      ]) {
        useClient();
        const res = await runBatch(`SAVEPOINT s1; ${rollback}; SELECT 1`, mode);
        assert.equal(res.ok, true, `${mode}: ${rollback}: ${res.error}`);
        assert.ok(texts().includes(rollback), `${mode}: ${JSON.stringify(texts())}`);
      }
    }
  });

  it("refuses ROLLBACK AND CHAIN TO s1, which postgres parses as a syntax error", async () => {
    for (const mode of ["commit", "rollback"] as const) {
      useClient();
      const res = await runBatch("SAVEPOINT s1; ROLLBACK AND CHAIN TO s1", mode);
      assert.equal(res.ok, false, `${mode}: AND CHAIN must be refused`);
      assert.match(res.error ?? "", /owns the transaction/, mode);
    }
    assert.equal(seen.length, 0, "none of those reached the server");
  });

  it("refuses a script that ends the batch's own transaction in rollback mode too", async () => {
    useClient();
    for (const bad of ["SELECT 1; COMMIT; SELECT 2", "ROLLBACK; SELECT 1", "END", "ABORT"]) {
      const res = await runBatch(bad, "rollback");
      assert.equal(res.ok, false, bad);
      assert.match(res.error ?? "", /owns the transaction/, bad);
    }
    assert.equal(seen.length, 0, "none of those reached the server");
  });

  it("autocommit mode allows COMMIT in a script (each statement is its own)", async () => {
    useClient();
    const res = await runBatch("SELECT 1; COMMIT", "autocommit");
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(
      res.data?.statements.map((s) => s.index),
      [0, 1],
    );
  });

  it("refuses BEGIN / START TRANSACTION in every mode before sending anything", async () => {
    // Measured on PG 19: in autocommit, `BEGIN; CREATE TABLE t ...; INSERT ...`
    // reported ok:true with every statement `committed: true` while the table
    // did not exist afterwards (the connection reset rolled the open
    // transaction back). The whole script is refused up front.
    for (const mode of ["autocommit", "commit", "rollback"] as const) {
      for (const stmt of ["BEGIN", "BEGIN; SELECT 1", "START TRANSACTION", "/* c */ BEGIN WORK"]) {
        useClient();
        const res = await runBatch(stmt, mode);
        assert.equal(res.ok, false, `${mode}: ${stmt} must be refused`);
        assert.match(res.error ?? "", /owns the transaction|does not own/, `${mode}: ${stmt}`);
      }
    }
    assert.equal(seen.length, 0, "none of those reached the server");
  });

  it("does not refuse a statement that merely starts with the word BEGIN's letters or a BEGIN inside a function body", async () => {
    useClient();
    // A dollar-quoted function body containing BEGIN/END is not transaction
    // control, and an identifier like `beginning` is not the keyword.
    const res = await runBatch(
      "CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $body$ BEGIN RETURN 1; END; $body$; SELECT beginning FROM t",
      "commit",
    );
    assert.equal(res.ok, true, res.error);
  });

  it("rollback mode refuses a blocked function before sending anything", async () => {
    useClient();
    const res = await runBatch("SELECT 1; SELECT dblink_exec('a', 'b')", "rollback");
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /Blocked in rollback mode: `dblink_exec`/);
    assert.equal(seen.length, 0);
  });

  it("commit mode reports which statement failed with the postgres error and rolls back", async () => {
    useClient((s) => {
      if (s.text === "SELECT 1 / 0") return Promise.reject(pgError("division by zero", "22012"));
      return undefined;
    });
    const res = await runBatch("SELECT 1; SELECT 1 / 0; SELECT 3", "commit");
    assert.equal(res.ok, true, res.error);
    const data = res.data!;
    assert.equal(data.failed?.index, 1);
    assert.equal(data.failed?.sql, "SELECT 1 / 0");
    assert.match(data.failed?.error ?? "", /division by zero \(code: 22012\)/);
    assert.deepEqual(
      data.statements.map((s) => s.index),
      [0],
      "statements after the failure did not run",
    );
    const t = texts();
    assert.ok(t.includes("ROLLBACK"));
    assert.ok(!t.includes("COMMIT"));
  });

  it("rollback mode reports a mid-script failure with the rollback note and keeps earlier statements", async () => {
    useClient((s) => {
      if (s.text === "SELECT 1 / 0") return Promise.reject(pgError("division by zero", "22012"));
      if (s.text === "SELECT 1")
        return { rows: [{ a: 1 }], fields: [{ name: "a", dataTypeID: 23 }], command: "SELECT", rowCount: 1 };
      return undefined;
    });
    const res = await runBatch("SELECT 1; SELECT 1 / 0; SELECT 3", "rollback");
    assert.equal(res.ok, true, res.error);
    const data = res.data!;
    assert.equal(data.failed?.index, 1);
    assert.equal(data.failed?.sql, "SELECT 1 / 0");
    assert.match(data.failed?.error ?? "", /division by zero/);
    assert.equal(data.rolled_back, true);
    assert.match(data.note, /^rollback:/);
    assert.match(data.note, /rolled back; nothing was committed/);
    assert.doesNotMatch(data.note, /statement 1 failed/, "not the commit-failure note");
    assert.deepEqual(
      data.statements.map((s) => s.index),
      [0],
      "the statement before the failure is kept, the one after did not run",
    );
    assert.deepEqual(data.statements[0]?.rows, [{ a: 1 }]);
    const t = texts();
    assert.ok(t.includes("ROLLBACK"));
    assert.ok(!t.includes("COMMIT"));
    assert.ok(!t.includes("SELECT 3"), JSON.stringify(t));
  });

  it("writes ONE user audit line for a whole batch script with paramCount 0", async () => {
    const { initAudit, resetAuditForTests, setAuditSinkForTests } = await import("./audit.js");
    const originalAudit = process.env.POSTGRES_AUDIT_LOG;
    delete process.env.POSTGRES_AUDIT_LOG_FILE;
    process.env.POSTGRES_AUDIT_LOG = "1";
    resetAuditForTests();
    initAudit();
    const lines: string[] = [];
    setAuditSinkForTests((line) => lines.push(line));
    try {
      useClient();
      const script = "SELECT 1; SELECT 2; SELECT 3";
      const res = await runBatch(script, "commit");
      assert.equal(res.ok, true, res.error);
      const entries = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.source === "user");
      assert.equal(entries.length, 1, JSON.stringify(lines));
      assert.equal(entries[0]!.sql, script, "the whole script is one line, not one per statement");
      assert.equal(entries[0]!.params, 0);
      assert.equal(entries[0]!.ok, true);
      assert.equal(entries[0]!.rows, 3, "rowCountOf reports the statements that completed");
    } finally {
      resetAuditForTests();
      if (originalAudit === undefined) delete process.env.POSTGRES_AUDIT_LOG;
      else process.env.POSTGRES_AUDIT_LOG = originalAudit;
    }
  });

  it("writes no audit line for a refused batch (empty script or writes disabled)", async () => {
    const { initAudit, resetAuditForTests, setAuditSinkForTests } = await import("./audit.js");
    const originalAudit = process.env.POSTGRES_AUDIT_LOG;
    delete process.env.POSTGRES_AUDIT_LOG_FILE;
    process.env.POSTGRES_AUDIT_LOG = "1";
    resetAuditForTests();
    initAudit();
    const lines: string[] = [];
    setAuditSinkForTests((line) => lines.push(line));
    try {
      useClient();
      const empty = await runBatch("  -- only a comment\n ; ", "commit");
      assert.equal(empty.ok, false);
      assert.equal(lines.length, 0, `empty script: ${JSON.stringify(lines)}`);

      delete process.env.ALLOW_WRITES;
      const blocked = await runBatch("SELECT 1", "commit");
      assert.equal(blocked.ok, false);
      assert.match(blocked.error ?? "", /ALLOW_WRITES/);
      assert.equal(lines.length, 0, `writes off: ${JSON.stringify(lines)}`);
    } finally {
      resetAuditForTests();
      if (originalAudit === undefined) delete process.env.POSTGRES_AUDIT_LOG;
      else process.env.POSTGRES_AUDIT_LOG = originalAudit;
    }
  });

  it("autocommit mode runs statements with no transaction control and reports committed indices", async () => {
    useClient((s) => (s.text === "VACUUM t" ? { rows: [], fields: [], command: "VACUUM", rowCount: 0 } : undefined));
    const res = await runBatch("VACUUM t; CREATE INDEX CONCURRENTLY i ON t (a)", "autocommit");
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data?.rolled_back, false);
    const t = texts();
    assert.ok(!t.includes("BEGIN"), "autocommit must not open a transaction");
    assert.ok(t.includes("VACUUM t"));
    assert.ok(t.includes("CREATE INDEX CONCURRENTLY i ON t (a)"));
    // Both ran on the extended protocol, one statement per round trip.
    for (const s of seen.filter((x) => x.text === "VACUUM t" || x.text.startsWith("CREATE INDEX"))) {
      assert.equal(s.queryMode, "extended", JSON.stringify(s));
    }
    assert.deepEqual(
      res.data?.statements.map((s) => s.index),
      [0, 1],
    );
    assert.deepEqual(res.data?.committed, [0, 1]);
    assert.equal(res.data?.statements[0]?.committed, true);
  });

  it("autocommit stops on the first error and reports which committed", async () => {
    useClient((s) => (s.text === "SELECT 1 / 0" ? Promise.reject(pgError("division by zero", "22012")) : undefined));
    const res = await runBatch("CREATE TABLE t (a int); SELECT 1 / 0; SELECT 3", "autocommit");
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data?.failed?.index, 1);
    assert.deepEqual(res.data?.committed, [0]);
    assert.deepEqual(
      res.data?.statements.map((s) => s.index),
      [0],
    );
    assert.ok(!texts().includes("SELECT 3"), "a statement after the failure must not run");
  });

  it("applies timeout_ms with SET LOCAL in a transaction mode and restores a session SET in autocommit", async () => {
    useClient();
    const inTx = await runBatch("SELECT 1", "commit", { timeout_ms: 250 });
    assert.equal(inTx.ok, true, inTx.error);
    const t = texts();
    assert.ok(t.includes("SET LOCAL statement_timeout = 250"));
    assert.ok(t.indexOf("BEGIN") < t.indexOf("SET LOCAL statement_timeout = 250"));

    seen = [];
    const auto = await runBatch("SELECT 1", "autocommit", { timeout_ms: 250 });
    assert.equal(auto.ok, true, auto.error);
    const t2 = texts();
    assert.ok(t2.includes("SET statement_timeout = 250"), JSON.stringify(t2));
    assert.ok(t2.includes("SET statement_timeout = 30000"), "restored after the script");
  });

  it("clamps max_rows above the env cap and reports limits", async () => {
    process.env.POSTGRES_MAX_ROWS = "3";
    useClient((s) => {
      if (s.text.startsWith("DECLARE")) return { rows: [], fields: [], command: "DECLARE", rowCount: 0 };
      return s.text.startsWith("FETCH")
        ? { rows: [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }], fields: [], command: "FETCH", rowCount: 4 }
        : undefined;
    });
    const res = await runBatch("SELECT generate_series(1, 100)", "commit", { max_rows: 500 });
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(res.data?.limits, { max_rows: 3, requested_max_rows: 500 });
    assert.ok(texts().includes("FETCH 4 FROM __pgmcp_cur"));
    assert.equal(res.data?.statements[0]?.rows.length, 3);
    assert.equal(res.data?.statements[0]?.truncated, true);
  });
});
