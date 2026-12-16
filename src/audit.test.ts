import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import pg from "pg";
import {
  getServerVersionNum,
  runReadOnly,
  runReadWrite,
  runReadWriteRollback,
  runWithRequestSignal,
  shutdown,
  withSharedClient,
} from "./api.js";
import {
  auditQuery,
  auditRefusal,
  getAuditConfig,
  initAudit,
  isAuditEnabled,
  resetAuditForTests,
  runWithAuditTool,
  setAuditSinkForTests,
} from "./audit.js";
import { wrapToolHandler } from "./mcp-wrapper.js";
import { activityTools } from "./tools/activity.js";
import { adminTools } from "./tools/admin.js";
import { explainTools } from "./tools/explain.js";
import { healthTools } from "./tools/health.js";
import { indexAdvisorTools } from "./tools/index-advisor.js";
import { ioTools } from "./tools/io.js";
import { queryTools } from "./tools/query.js";
import { schemaTools } from "./tools/schemas.js";
import { serverStatsTools } from "./tools/server-stats.js";
import { settingsTools } from "./tools/settings.js";
import { statsTools } from "./tools/stats.js";

const AUDIT_ENV = ["POSTGRES_AUDIT_LOG", "POSTGRES_AUDIT_LOG_FILE", "POSTGRES_AUDIT_REDACT"] as const;

let envSnapshot: Record<string, string | undefined> = {};

beforeEach(() => {
  envSnapshot = {};
  for (const name of AUDIT_ENV) {
    envSnapshot[name] = process.env[name];
    delete process.env[name];
  }
  // Every test starts from the shipped posture: nothing configured, nothing
  // logged. A test that leaked an open sink into the next one would make the
  // off-by-default assertions pass for the wrong reason.
  resetAuditForTests();
});

afterEach(() => {
  resetAuditForTests();
  for (const name of AUDIT_ENV) {
    const original = envSnapshot[name];
    if (original === undefined) delete process.env[name];
    else process.env[name] = original;
  }
});

/** Turns auditing on with the given env and captures the emitted lines. */
function captureAudit(env: Record<string, string> = { POSTGRES_AUDIT_LOG: "1" }): string[] {
  for (const [name, value] of Object.entries(env)) process.env[name] = value;
  initAudit();
  const lines: string[] = [];
  setAuditSinkForTests((line) => {
    lines.push(line);
  });
  return lines;
}

function parseOnly(lines: string[]): Record<string, unknown> {
  assert.equal(lines.length, 1, `expected exactly one audit line, got ${JSON.stringify(lines)}`);
  const line = lines[0]!;
  assert.ok(
    line.endsWith("\n"),
    "each record must be a complete JSON line so a tail-reader never splices two together",
  );
  return JSON.parse(line) as Record<string, unknown>;
}

describe("audit is off by default", () => {
  it("reports disabled with no POSTGRES_AUDIT_* env set", () => {
    assert.equal(getAuditConfig().enabled, false);
    initAudit();
    assert.equal(isAuditEnabled(), false);
  });

  it("writes nothing to stderr for a query when unconfigured", async () => {
    initAudit();
    const originalWrite = process.stderr.write.bind(process.stderr);
    const writes: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      const result = await auditQuery(
        { source: "user", sql: "SELECT 1", paramCount: 0 },
        () => Promise.resolve({ rows: [{ n: 1 }], rowCount: 1 }),
        (r) => r.rowCount,
      );
      assert.deepEqual(result, { rows: [{ n: 1 }], rowCount: 1 }, "the wrapper must be transparent when disabled");
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.deepEqual(writes, [], "silence is the default posture -- an unconfigured server must log no SQL at all");
  });

  it("stays off for the explicit off values", () => {
    for (const value of ["0", "false", "off", "OFF"]) {
      process.env.POSTGRES_AUDIT_LOG = value;
      assert.equal(getAuditConfig().enabled, false, `POSTGRES_AUDIT_LOG=${value} should be off`);
    }
  });

  it("turns on for 1 / true / stderr", () => {
    for (const value of ["1", "true", "stderr", "TRUE", " stderr "]) {
      process.env.POSTGRES_AUDIT_LOG = value;
      const config = getAuditConfig();
      assert.equal(config.enabled, true, `POSTGRES_AUDIT_LOG=${value} should be on`);
      assert.equal(config.file, null, "no file configured means the stderr sink");
    }
  });

  it("turns on when only POSTGRES_AUDIT_LOG_FILE is set", () => {
    process.env.POSTGRES_AUDIT_LOG_FILE = "/var/log/pgmcp-audit.log";
    const config = getAuditConfig();
    assert.equal(config.enabled, true);
    assert.equal(config.file, "/var/log/pgmcp-audit.log");
  });
});

/** Sets the var, or deletes it for `undefined` -- the absent case, not an empty one. */
function setEnv(name: (typeof AUDIT_ENV)[number], value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/** The message getAuditConfig() refuses the current env with; fails the test when it does not refuse. */
function refusal(label: string): string {
  try {
    getAuditConfig();
  } catch (err) {
    assert.ok(err instanceof Error, label);
    return err.message;
  }
  assert.fail(`${label}: expected getAuditConfig() to refuse this config`);
}

describe("audit config rejects ambiguity loudly", () => {
  it("throws on an unrecognized POSTGRES_AUDIT_LOG value", () => {
    process.env.POSTGRES_AUDIT_LOG = "yes";
    assert.throws(() => getAuditConfig(), /POSTGRES_AUDIT_LOG="yes" is not a recognized value/);
  });

  it("throws on an unrecognized POSTGRES_AUDIT_REDACT value", () => {
    // The dangerous direction: a typo here would otherwise write full SQL to
    // disk for an operator who asked for hashes.
    process.env.POSTGRES_AUDIT_LOG = "1";
    process.env.POSTGRES_AUDIT_REDACT = "hash";
    assert.throws(() => getAuditConfig(), /POSTGRES_AUDIT_REDACT="hash" is not a recognized value/);
  });

  it("names unredacted SQL, not a silently-off trail, as the risk of a bad POSTGRES_AUDIT_REDACT", () => {
    // Reading REDACT as off never empties the trail -- it fills it with SQL. And
    // the refusal fires with auditing off too, so the risk it names must hold then.
    for (const log of ["1", undefined]) {
      setEnv("POSTGRES_AUDIT_LOG", log);
      process.env.POSTGRES_AUDIT_REDACT = "hash";
      const label = `POSTGRES_AUDIT_LOG=${log}`;
      const message = refusal(label);
      assert.match(message, /unredacted SQL whenever auditing is on/, label);
      assert.doesNotMatch(message, /silently off/, label);
    }
  });

  // An env entry whose variable did not expand where the MCP client runs
  // reaches the server as present and empty. POSTGRES_AUDIT_LOG_FILE refuses
  // that below; reading it as unset on the two flags would leave the trail off,
  // or -- on POSTGRES_AUDIT_REDACT -- log full SQL for an operator who asked
  // for hashes.
  it("throws when POSTGRES_AUDIT_LOG is set but empty or whitespace-only", () => {
    // With a file configured too, empty-as-unset turned auditing on through the
    // file -- still a guess about what the empty value was meant to say.
    for (const file of [undefined, "/tmp/pgmcp-audit.log"]) {
      setEnv("POSTGRES_AUDIT_LOG_FILE", file);
      for (const value of ["", "   ", "\t"]) {
        process.env.POSTGRES_AUDIT_LOG = value;
        const label = `POSTGRES_AUDIT_LOG=${JSON.stringify(value)}, POSTGRES_AUDIT_LOG_FILE=${file}`;
        const message = refusal(label);
        assert.match(message, /POSTGRES_AUDIT_LOG is set but empty/, label);
        assert.match(message, /unexpanded variable/, label);
        assert.match(message, /Remove the variable, or set it to 1/, label);
      }
    }
  });

  it("throws when POSTGRES_AUDIT_REDACT is set but empty or whitespace-only, with auditing on", () => {
    process.env.POSTGRES_AUDIT_LOG = "1";
    for (const value of ["", "   ", "\t"]) {
      process.env.POSTGRES_AUDIT_REDACT = value;
      const label = `POSTGRES_AUDIT_REDACT=${JSON.stringify(value)}`;
      const message = refusal(label);
      assert.match(message, /POSTGRES_AUDIT_REDACT is set but empty/, label);
      assert.match(message, /unexpanded variable/, label);
      assert.match(message, /unredacted SQL/, label);
      assert.match(message, /Remove the variable/, label);
    }
  });

  it("throws when POSTGRES_AUDIT_REDACT is set but empty or whitespace-only, with auditing off", () => {
    // Same rule as an unrecognized value: refused while nothing is logged, so the
    // mistake surfaces now rather than on the day someone turns auditing on.
    for (const log of [undefined, "0"]) {
      setEnv("POSTGRES_AUDIT_LOG", log);
      for (const value of ["", "   "]) {
        process.env.POSTGRES_AUDIT_REDACT = value;
        const label = `POSTGRES_AUDIT_LOG=${log}, POSTGRES_AUDIT_REDACT=${JSON.stringify(value)}`;
        const message = refusal(label);
        assert.match(message, /POSTGRES_AUDIT_REDACT is set but empty/, label);
        assert.match(message, /unredacted SQL whenever auditing is on/, label);
      }
    }
  });

  it("throws when POSTGRES_AUDIT_LOG_FILE is set but empty", () => {
    process.env.POSTGRES_AUDIT_LOG_FILE = "";
    assert.throws(() => getAuditConfig(), /POSTGRES_AUDIT_LOG_FILE is set but empty/);
  });

  it("throws when a file is configured while the log is explicitly off", () => {
    process.env.POSTGRES_AUDIT_LOG = "off";
    process.env.POSTGRES_AUDIT_LOG_FILE = "/tmp/pgmcp-audit.log";
    assert.throws(() => getAuditConfig(), /Refusing to guess which one you meant/);
  });
});

describe("audit record shape", () => {
  it("emits one JSON line per statement with the documented fields", async () => {
    const lines = captureAudit();
    await auditQuery(
      { source: "user", sql: "SELECT * FROM users WHERE id = $1", paramCount: 1 },
      () => Promise.resolve({ rows: [{ id: 7 }], rowCount: 1 }),
      (r) => r.rowCount,
    );
    const entry = parseOnly(lines);
    assert.equal(entry.source, "user");
    assert.equal(entry.sql, "SELECT * FROM users WHERE id = $1");
    assert.equal(entry.params, 1);
    assert.equal(entry.rows, 1);
    assert.equal(entry.ok, true);
    assert.equal(entry.sqlstate, undefined, "SQLSTATE belongs only on the failure path");
    assert.equal(typeof entry.ms, "number");
    assert.ok((entry.ms as number) >= 0, `duration must never be negative, got ${entry.ms}`);
    assert.equal(typeof entry.ts, "string");
    assert.equal(new Date(entry.ts as string).toISOString(), entry.ts, "ts must be a round-trippable ISO timestamp");
  });

  it("keeps internal catalog SQL distinguishable from agent SQL", async () => {
    const lines = captureAudit();
    await auditQuery(
      { source: "internal", sql: "SELECT oid, typname FROM pg_catalog.pg_type", paramCount: 0 },
      () => Promise.resolve({ rows: [], rowCount: 0 }),
      (r) => r.rowCount,
    );
    assert.equal(parseOnly(lines).source, "internal");
  });

  it("records the tool name when the caller established one", async () => {
    const lines = captureAudit();
    await runWithAuditTool("pg_query", () =>
      auditQuery(
        { source: "user", sql: "SELECT 1", paramCount: 0 },
        () => Promise.resolve({ rows: [], rowCount: 0 }),
        (r) => r.rowCount,
      ),
    );
    assert.equal(parseOnly(lines).tool, "pg_query");
  });

  // The test above proves the MECHANISM works when something calls it. This one
  // proves the production path actually does: runWithAuditTool and the
  // AsyncLocalStorage behind it shipped with no caller outside this file, so
  // every real audit line came out missing the one field that says which tool
  // issued the statement. Asserting through wrapToolHandler -- the exact
  // function index.ts registers -- is what keeps the wiring from being dropped
  // again, since a unit test of audit.ts alone cannot observe its absence.
  it("tags lines through wrapToolHandler, the wiring index.ts actually uses", async () => {
    const lines = captureAudit();
    const wrapped = wrapToolHandler(
      () =>
        auditQuery(
          { source: "user", sql: "SELECT 1", paramCount: 0 },
          () => Promise.resolve({ rows: [], rowCount: 0 }),
          (r) => r.rowCount,
        ).then(() => ({ ok: true })),
      "pg_describe_table",
    );
    await wrapped({});
    assert.equal(parseOnly(lines).tool, "pg_describe_table");
  });

  it("omits the tool field entirely when no tool context is active", async () => {
    const lines = captureAudit();
    await auditQuery(
      { source: "internal", sql: "SELECT 1", paramCount: 0 },
      () => Promise.resolve({ rows: [], rowCount: 0 }),
      (r) => r.rowCount,
    );
    assert.equal("tool" in parseOnly(lines), false, "an absent tool must not show up as null/empty");
  });

  it("records ok:false with the SQLSTATE and rethrows the original error", async () => {
    const lines = captureAudit();
    const pgError = Object.assign(new Error("duplicate key violates unique constraint; Key (email)=(a@b.com)"), {
      code: "23505",
    });
    await assert.rejects(
      () =>
        auditQuery(
          { source: "user", sql: "INSERT INTO users (email) VALUES ($1)", paramCount: 1 },
          () => Promise.reject(pgError),
          () => 0,
        ),
      (err: unknown) => err === pgError,
    );
    const raw = lines[0]!;
    const entry = parseOnly(lines);
    assert.equal(entry.ok, false);
    assert.equal(entry.sqlstate, "23505");
    assert.equal(entry.rows, null, "rows stays present as null so consumers can project a fixed schema");
    // postgres quotes the offending value back in the message; logging it would
    // put the PII the parameter rule keeps out back into the trail.
    assert.equal(raw.includes("a@b.com"), false, "the pg error message must not be logged");
    assert.equal("error" in entry, false);
  });

  it("writes to stderr when no file is configured", async () => {
    process.env.POSTGRES_AUDIT_LOG = "stderr";
    initAudit();
    const originalWrite = process.stderr.write.bind(process.stderr);
    const writes: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      await auditQuery(
        { source: "user", sql: "SELECT 1", paramCount: 0 },
        () => Promise.resolve({ rows: [], rowCount: 0 }),
        (r) => r.rowCount,
      );
    } finally {
      process.stderr.write = originalWrite;
    }
    // stdout is the MCP protocol channel -- an audit line there would corrupt
    // the JSON-RPC framing and kill the session, so stderr is the only safe
    // default destination.
    assert.equal(parseOnly(writes).sql, "SELECT 1");
  });
});

describe("audit never records parameter values", () => {
  it("logs the count only, even though the caller holds the values", async () => {
    const lines = captureAudit();
    // The shape api.ts builds: paramCount: params.length, values left behind.
    const params = ["hunter2", "user@example.com"];
    await auditQuery(
      { source: "user", sql: "SELECT * FROM users WHERE pw = $1 AND email = $2", paramCount: params.length },
      () => Promise.resolve({ rows: [], rowCount: 0 }),
      (r) => r.rowCount,
    );
    const raw = lines[0]!;
    for (const value of params) {
      assert.equal(raw.includes(value), false, `bound value ${JSON.stringify(value)} leaked into the audit line`);
    }
    const entry = JSON.parse(raw) as Record<string, unknown>;
    assert.equal(entry.params, 2);
    assert.equal(
      entry.sql,
      "SELECT * FROM users WHERE pw = $1 AND email = $2",
      "placeholders stay, values never arrive",
    );
  });
});

describe("audit redaction (hash-only mode)", () => {
  const sql = "SELECT ssn FROM people WHERE email = 'user@example.com'";

  it("logs the first keyword and a sha256 instead of the statement text", async () => {
    const lines = captureAudit({ POSTGRES_AUDIT_LOG: "1", POSTGRES_AUDIT_REDACT: "1" });
    await auditQuery(
      { source: "user", sql, paramCount: 0 },
      () => Promise.resolve({ rows: [], rowCount: 0 }),
      (r) => r.rowCount,
    );
    const raw = lines[0]!;
    const entry = JSON.parse(raw) as Record<string, unknown>;
    assert.equal("sql" in entry, false, "redacted mode must not carry the statement text under any key");
    assert.equal(entry.sqlKeyword, "SELECT");
    assert.equal(entry.sqlSha256, createHash("sha256").update(sql).digest("hex"));
    // The inline literal is the whole reason this mode exists.
    assert.equal(raw.includes("user@example.com"), false);
    assert.equal(raw.includes("ssn"), false);
  });

  it("hashes identical statements identically so operators can still correlate", async () => {
    const lines = captureAudit({ POSTGRES_AUDIT_LOG: "1", POSTGRES_AUDIT_REDACT: "true" });
    for (let i = 0; i < 2; i++) {
      await auditQuery(
        { source: "user", sql, paramCount: 0 },
        () => Promise.resolve({ rows: [], rowCount: 0 }),
        (r) => r.rowCount,
      );
    }
    const [first, second] = lines.map((l) => JSON.parse(l) as { sqlSha256: string });
    assert.equal(first!.sqlSha256, second!.sqlSha256);
  });

  it("reports UNKNOWN rather than a value-bearing prefix for a statement that does not start with a word", async () => {
    const lines = captureAudit({ POSTGRES_AUDIT_LOG: "1", POSTGRES_AUDIT_REDACT: "1" });
    await auditQuery(
      { source: "user", sql: "'SECRET-42' || x", paramCount: 0 },
      () => Promise.resolve({ rows: [], rowCount: 0 }),
      (r) => r.rowCount,
    );
    const raw = lines[0]!;
    assert.equal((JSON.parse(raw) as { sqlKeyword: string }).sqlKeyword, "UNKNOWN");
    assert.equal(raw.includes("SECRET-42"), false, "the keyword field must not become a leak channel");
  });

  it("skips comments, including nested ones, without logging them", async () => {
    const lines = captureAudit({ POSTGRES_AUDIT_LOG: "1", POSTGRES_AUDIT_REDACT: "1" });
    await auditQuery(
      { source: "user", sql: "/* a /* ticket=SECRET-42 */ b */ -- x\n DELETE FROM t", paramCount: 0 },
      () => Promise.resolve({ rows: [], rowCount: 0 }),
      (r) => r.rowCount,
    );
    const raw = lines[0]!;
    assert.equal((JSON.parse(raw) as { sqlKeyword: string }).sqlKeyword, "DELETE");
    assert.equal(raw.includes("SECRET-42"), false, "a comment must not reach the log");
  });
});

describe("a failing audit sink degrades the log, never the query", () => {
  it("returns the query result when the sink throws", async () => {
    captureAudit();
    setAuditSinkForTests(() => {
      throw new Error("sink exploded");
    });
    const originalErr = console.error;
    const warnings: string[] = [];
    console.error = (msg?: unknown) => {
      warnings.push(String(msg));
    };
    try {
      const result = await auditQuery(
        { source: "user", sql: "SELECT 1", paramCount: 0 },
        () => Promise.resolve({ rows: [{ n: 1 }], rowCount: 1 }),
        (r) => r.rowCount,
      );
      assert.deepEqual(result, { rows: [{ n: 1 }], rowCount: 1 });
      // Second statement: the warning is suppressed so a permanently broken
      // sink cannot flood stderr, but the query still succeeds.
      await auditQuery(
        { source: "user", sql: "SELECT 2", paramCount: 0 },
        () => Promise.resolve({ rows: [], rowCount: 0 }),
        (r) => r.rowCount,
      );
    } finally {
      console.error = originalErr;
    }
    assert.equal(warnings.length, 1, `expected exactly one warning, got ${JSON.stringify(warnings)}`);
    assert.match(warnings[0]!, /audit log write failed/);
    assert.match(warnings[0]!, /sink exploded/);
  });

  it("still surfaces the query's own error when the sink throws on the failure path", async () => {
    captureAudit();
    setAuditSinkForTests(() => {
      throw new Error("sink exploded");
    });
    const originalErr = console.error;
    console.error = () => {};
    const queryError = Object.assign(new Error("relation does not exist"), { code: "42P01" });
    try {
      await assert.rejects(
        () =>
          auditQuery(
            { source: "user", sql: "SELECT * FROM nope", paramCount: 0 },
            () => Promise.reject(queryError),
            () => 0,
          ),
        (err: unknown) => err === queryError,
      );
    } finally {
      console.error = originalErr;
    }
  });

  it("does not let a throwing row-count accessor lose the statement", async () => {
    const lines = captureAudit();
    const result = await auditQuery(
      { source: "user", sql: "SELECT 1", paramCount: 0 },
      () => Promise.resolve({ rows: [] }),
      () => {
        throw new Error("unexpected result shape");
      },
    );
    assert.deepEqual(result, { rows: [] }, "the accessor's failure must not reach the caller");
    assert.equal(parseOnly(lines).rows, null, "the line is still written, just without a count");
  });
});

describe("audit file sink", () => {
  it("appends JSON lines to the configured path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pgmcp-audit-"));
    const file = join(dir, "audit.log");
    try {
      process.env.POSTGRES_AUDIT_LOG_FILE = file;
      initAudit();
      await auditQuery(
        { source: "user", sql: "SELECT 1", paramCount: 0 },
        () => Promise.resolve({ rows: [{ n: 1 }], rowCount: 1 }),
        (r) => r.rowCount,
      );
      await auditQuery(
        { source: "internal", sql: "SELECT 2", paramCount: 0 },
        () => Promise.resolve({ rows: [], rowCount: 0 }),
        (r) => r.rowCount,
      );
      const written = readFileSync(file, "utf-8").trimEnd().split("\n");
      assert.equal(written.length, 2);
      assert.equal((JSON.parse(written[0]!) as { sql: string }).sql, "SELECT 1");
      assert.equal((JSON.parse(written[1]!) as { source: string }).source, "internal");
    } finally {
      // Close the descriptor before removing the directory -- Windows refuses
      // to unlink a file that still has an open handle.
      resetAuditForTests();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws at startup when the file cannot be opened", () => {
    const missing = join(tmpdir(), `pgmcp-audit-missing-${process.pid}`, "audit.log");
    process.env.POSTGRES_AUDIT_LOG_FILE = missing;
    // Loud beats silent: a server that started anyway would leave the operator
    // believing a trail exists.
    assert.throws(() => initAudit(), /could not be opened for append/);
    assert.equal(isAuditEnabled(), false);
  });

  // On Windows, openSync(dir, "a") succeeds and the error only surfaces on the
  // first writeSync as EISDIR -- every audit line is silently lost after one
  // warning. This test goes red on Windows without the fstat guard in
  // initAudit(); on Linux it passes either way because openSync already rejects
  // directories.
  it("throws at startup when the path is a directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "pgmcp-audit-dir-"));
    try {
      process.env.POSTGRES_AUDIT_LOG_FILE = dir;
      assert.throws(() => initAudit(), /is a directory, not a file/);
      assert.equal(isAuditEnabled(), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("initAudit is idempotent", () => {
  it("ignores a second call, so a repeated init cannot reopen the sink", async () => {
    const lines = captureAudit();
    process.env.POSTGRES_AUDIT_REDACT = "1";
    initAudit();
    await auditQuery(
      { source: "user", sql: "SELECT 1", paramCount: 0 },
      () => Promise.resolve({ rows: [], rowCount: 0 }),
      (r) => r.rowCount,
    );
    const entry = parseOnly(lines);
    assert.equal(entry.sql, "SELECT 1", "the second init must not have swapped in the redacted mode");
  });
});

describe("importing api.ts does not initialize auditing", () => {
  it("leaves an invalid audit env unread until initAudit() is called", async () => {
    // api.ts used to call initAudit() at module load, so `postgres-mcp
    // version` -- which imports it through index.ts -- refused to print a
    // version over a bad audit variable. The query string forces a fresh
    // evaluation of api.ts; audit.js stays the one shared instance.
    process.env.POSTGRES_AUDIT_LOG = "bogus";
    await import(`./api.js?fresh-${process.pid}`);
    assert.equal(isAuditEnabled(), false);
    // The refusal itself is intact; it just waits for the explicit call.
    assert.throws(() => initAudit(), /POSTGRES_AUDIT_LOG="bogus" is not a recognized value/);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// A statement that never ran still gets its line (#42).
//
// The three user-SQL runners used to check the connection out, BEGIN, and run
// any hooks BEFORE the audited step, so a refused connection, a BEGIN the
// server refused, or a hook setup that threw skipped auditQuery entirely.
// Against a pool that refused connections, every tool that starts with a
// catalog query wrote its ok:false line and pg_query / pg_readonly / pg_explain
// -- the tools the trail exists for -- wrote nothing. The checkout and the
// transaction setup now sit inside the statement's audited span.
//
// These cases drive the REAL runners against `pg.Pool.prototype.connect`
// stubs, the same boundary mcp-wrapper.test.ts and admin.test.ts stub: no
// network, no live server. Move the checkout back out of the span in api.ts
// and every "one line" assertion below goes red on the count.
// ─────────────────────────────────────────────────────────────────────────

/** A failure shaped the way pg reports one: a `code` when the server (or Node) supplied one. */
function pgError(message: string, code?: string): Error {
  return code === undefined ? new Error(message) : Object.assign(new Error(message), { code });
}

/**
 * A checked-out client that answers every statement with an empty result,
 * except the ones `refuse` names. It records what was sent, so a test can
 * prove the agent's SQL never went out.
 */
function makeFakeClient(refuse: (sql: string) => Error | undefined = () => undefined) {
  const statements: string[] = [];
  // Each client.release() call: its argument, and how many statements had
  // been sent by then. The runners' release paths were restructured around
  // the audited span, so each case below checks the checkout went back
  // exactly once, after the last statement (a release before the ROLLBACK or
  // COMMIT would hand the pool a connection mid-transaction), and with no
  // discard reason -- an Error there makes pg-pool destroy the connection.
  const releases: { discard: unknown; after: number }[] = [];
  return {
    statements,
    releases,
    async query(config: unknown) {
      const sql = typeof config === "string" ? config : ((config as { text?: string }).text ?? "");
      statements.push(sql);
      const err = refuse(sql);
      if (err) throw err;
      // `fields: []` keeps safeResolveTypeNames from asking for pg_type.
      return { rows: [], fields: [], command: "", rowCount: 0 };
    },
    release(discard?: unknown) {
      releases.push({ discard, after: statements.length });
    },
    // acquireClient() attaches an 'error' listener for the checked-out
    // lifetime through `on` and removes it here.
    on() {
      return this;
    },
    removeListener() {
      return this;
    },
  };
}

describe("a statement that never ran still gets its audit line (#42)", () => {
  const originalConnect = pg.Pool.prototype.connect;
  const originalAllowWrites = process.env.ALLOW_WRITES;
  const originalDbUrl = process.env.DATABASE_URL;
  let lines: string[] = [];
  const sql = "SELECT * FROM orders WHERE customer = $1";
  // Seven digits on purpose: no `ts` or `ms` value can contain the run by
  // accident, so its absence from the raw line says something about the
  // parameter and not about luck.
  const params = ["cust-4191234"];
  const refused = () => pgError("connect ECONNREFUSED 127.0.0.1:1", "ECONNREFUSED");

  /** `pool.connect()` rejects with `err`; nothing is ever checked out. */
  function refuseConnections(err: Error): void {
    pg.Pool.prototype.connect = function connectStub(this: pg.Pool) {
      return Promise.reject(err);
    } as typeof pg.Pool.prototype.connect;
  }

  /** `pool.connect()` hands out `client`. */
  function connectTo(client: ReturnType<typeof makeFakeClient>): void {
    pg.Pool.prototype.connect = function connectStub(this: pg.Pool) {
      return Promise.resolve(client);
    } as unknown as typeof pg.Pool.prototype.connect;
  }

  function onlyLine(): { raw: string; entry: Record<string, unknown> } {
    assert.equal(lines.length, 1, `expected exactly one audit line, got ${JSON.stringify(lines)}`);
    const raw = lines[0]!;
    return { raw, entry: JSON.parse(raw) as Record<string, unknown> };
  }

  beforeEach(async () => {
    // Rebuild the pool against the stub. A DATABASE_URL must be present or
    // getPool() throws on construction, before connect() is ever reached --
    // a different failure path (covered by index.test.ts) than the one here.
    await shutdown();
    process.env.DATABASE_URL = "postgres://stub-host/stubdb";
    process.env.ALLOW_WRITES = "1";
    lines = captureAudit();
  });

  afterEach(async () => {
    pg.Pool.prototype.connect = originalConnect;
    await shutdown();
    if (originalAllowWrites === undefined) delete process.env.ALLOW_WRITES;
    else process.env.ALLOW_WRITES = originalAllowWrites;
    if (originalDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDbUrl;
  });

  const runners = [
    { name: "runReadOnly", begin: "BEGIN READ ONLY", run: () => runReadOnly(sql, params) },
    { name: "runReadWrite", begin: "BEGIN", run: () => runReadWrite(sql, params) },
    { name: "runReadWriteRollback", begin: "BEGIN", run: () => runReadWriteRollback(sql, params) },
  ] as const;

  for (const { name, run } of runners) {
    it(`${name}: a refused connection writes the statement's ok:false line and returns the error`, async () => {
      refuseConnections(refused());
      const res = await run();
      assert.equal(res.ok, false, "a refused connection is the call's failure, returned like any other");
      assert.match(res.error ?? "", /ECONNREFUSED/);

      const { raw, entry } = onlyLine();
      assert.equal(entry.source, "user");
      assert.equal(entry.sql, sql);
      assert.equal(entry.params, 1, "the count, never the values");
      assert.equal(raw.includes("cust-4191234"), false, `a parameter value reached the audit line: ${raw}`);
      assert.equal(entry.ok, false);
      assert.equal(entry.rows, null);
      assert.equal(entry.sqlstate, "ECONNREFUSED", "the Node code stands in for the SQLSTATE a server never sent");
    });
  }

  for (const { name, begin, run } of runners) {
    it(`${name}: a BEGIN the server refuses writes the line with its SQLSTATE, and the statement is never sent`, async () => {
      // 57014, a cancel landing on the BEGIN: the server refuses the statement
      // and keeps the socket, so the connection is still one to hand back. (A
      // 57P01 would be followed by the socket closing, and pg-pool destroys an
      // unqueryable client on release whatever the runner asks.)
      const client = makeFakeClient((s) =>
        s === begin ? pgError("canceling statement due to user request", "57014") : undefined,
      );
      connectTo(client);
      const res = await run();
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /57014/);

      const { entry } = onlyLine();
      assert.equal(entry.source, "user");
      assert.equal(entry.sql, sql);
      assert.equal(entry.ok, false);
      assert.equal(entry.sqlstate, "57014");
      assert.equal(client.statements[0], begin, "sanity: the transaction was opened first");
      assert.ok(
        client.statements.every((s) => !s.includes(sql)),
        `the agent's SQL went out after a failed BEGIN: ${JSON.stringify(client.statements)}`,
      );
      assert.deepEqual(
        client.releases,
        [{ discard: undefined, after: client.statements.length }],
        "released once, after the last statement, with no discard reason: a refused BEGIN is not escalated",
      );
    });
  }

  it("a connect timeout, which carries no code, writes the line without a sqlstate", async () => {
    refuseConnections(pgError("timeout exceeded when trying to connect"));
    const res = await runReadOnly(sql, params);
    assert.equal(res.ok, false);
    const { entry } = onlyLine();
    assert.equal(entry.ok, false);
    assert.equal("sqlstate" in entry, false, "no code was supplied, so none may be invented");
  });

  it("a missing DATABASE_URL writes the line with no sqlstate, and the error names the variable", async () => {
    // getPool() throws before the pool exists, from inside the audited span.
    // index.test.ts pins the same for the catalog tools over the wire; this is
    // the agent-SQL path, in process.
    delete process.env.DATABASE_URL;
    await shutdown();
    const res = await runReadOnly(sql, params);
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /DATABASE_URL is not set/);
    const { entry } = onlyLine();
    assert.equal(entry.source, "user");
    assert.equal(entry.sql, sql);
    assert.equal(entry.ok, false);
    assert.equal("sqlstate" in entry, false);
  });

  it("a statement the read-only guard refuses writes its ok:false line, with no connection taken", async () => {
    // The guard runs inside the audited span on purpose, so refused agent SQL
    // is in the trail too; hoisting it above the span would drop the line.
    let connects = 0;
    pg.Pool.prototype.connect = function connectStub(this: pg.Pool) {
      connects++;
      return Promise.reject(refused());
    } as typeof pg.Pool.prototype.connect;
    const blocked = "SET ROLE postgres";
    const res = await runReadOnly(blocked);
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /Blocked in read-only mode/);
    const { entry } = onlyLine();
    assert.equal(entry.source, "user");
    assert.equal(entry.sql, blocked);
    assert.equal(entry.ok, false);
    assert.equal(entry.rows, null);
    assert.equal(entry.sqlstate, "PGMCP_BLOCKED");
    assert.equal(connects, 0, "refused before a connection was asked for");
  });

  it("a hook setup that throws writes the line for the statement it was preparing", async () => {
    // pg_explain's hypothetical_indexes: setup creates the indexes inside the
    // transaction, before the EXPLAIN. When it throws, the EXPLAIN never runs
    // -- and used to leave no trace of having been asked for.
    const client = makeFakeClient();
    connectTo(client);
    let teardownRan = false;
    const explainSql = "EXPLAIN SELECT * FROM orders";
    const res = await runReadOnly(explainSql, [], {
      setup: async () => {
        throw pgError('relation "orders" does not exist', "42P01");
      },
      teardown: async () => {
        teardownRan = true;
      },
      sessionStateCreated: () => false,
    });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /42P01/);

    const { entry } = onlyLine();
    assert.equal(entry.source, "user");
    assert.equal(entry.sql, explainSql);
    assert.equal(entry.params, 0);
    assert.equal(entry.ok, false);
    assert.equal(entry.sqlstate, "42P01", "the setup failure's code, on the line of the statement it stopped");
    // What went out: the transaction and the hook savepoint, then the
    // rollback -- never the EXPLAIN, and never a teardown for state that was
    // not created.
    assert.deepEqual(client.statements, [
      "BEGIN READ ONLY",
      "SELECT pg_backend_pid() AS pid",
      "SAVEPOINT __pgmcp_hooks",
      "ROLLBACK",
      "DISCARD ALL",
    ]);
    assert.equal(teardownRan, false);
    assert.deepEqual(
      client.releases,
      [{ discard: undefined, after: 5 }],
      "released once, after the ROLLBACK and session reset, kept: nothing is left behind",
    );
  });

  it("is one line, not two, when the statement itself is what fails", async () => {
    // The span around the checkout must not add a line to the one the
    // statement's own failure already wrote.
    const client = makeFakeClient((s) =>
      s.startsWith("DECLARE") ? pgError('relation "orders" does not exist', "42P01") : undefined,
    );
    connectTo(client);
    const res = await runReadOnly(sql, params);
    assert.equal(res.ok, false);
    const { entry } = onlyLine();
    assert.equal(entry.ok, false);
    assert.equal(entry.sqlstate, "42P01");
    assert.ok(
      client.statements.some((s) => s.includes(sql)),
      "sanity: this time the statement was sent",
    );
    assert.deepEqual(client.statements.slice(-2), ["ROLLBACK", "DISCARD ALL"]);
    assert.deepEqual(client.releases, [{ discard: undefined, after: client.statements.length }]);
  });

  it("is one ok:true line when everything works", async () => {
    const client = makeFakeClient();
    connectTo(client);
    const res = await runReadOnly(sql, params);
    assert.equal(res.ok, true, res.error);
    const { entry } = onlyLine();
    assert.equal(entry.ok, true);
    assert.equal(entry.rows, 0);
    assert.equal(entry.sql, sql);
    assert.deepEqual(client.statements.slice(-2), ["ROLLBACK", "DISCARD ALL"]);
    assert.deepEqual(client.releases, [{ discard: undefined, after: client.statements.length }]);
  });

  it("runReadWrite: one ok:true line, and the checkout is released once after COMMIT", async () => {
    const client = makeFakeClient();
    connectTo(client);
    const res = await runReadWrite(sql, params);
    assert.equal(res.ok, true, res.error);
    const { entry } = onlyLine();
    assert.equal(entry.ok, true);
    assert.equal(client.statements[0], "BEGIN");
    assert.deepEqual(client.statements.slice(-2), ["COMMIT", "DISCARD ALL"]);
    // `after` equal to the statement count is what ties the release to a
    // point past the COMMIT; a release moved inside the audited span would
    // record a smaller number.
    assert.deepEqual(client.releases, [{ discard: undefined, after: client.statements.length }]);
  });

  it("runReadWrite: a COMMIT the server refuses is the statement's one ok:false line, not an ok:true one", async () => {
    // 23503 at COMMIT is a DEFERRABLE INITIALLY DEFERRED foreign key; a 40001
    // lands there too. The statement itself succeeded, so with the COMMIT
    // outside the audited span the trail recorded a write that never persisted.
    const client = makeFakeClient((s) =>
      s === "COMMIT"
        ? pgError('insert or update on table "orders" violates foreign key constraint', "23503")
        : undefined,
    );
    connectTo(client);
    const res = await runReadWrite(sql, params);
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /violates foreign key constraint \(code: 23503\)/);
    const { entry } = onlyLine();
    assert.equal(entry.source, "user");
    assert.equal(entry.sql, sql);
    assert.equal(entry.ok, false);
    assert.equal(entry.rows, null);
    assert.equal(entry.sqlstate, "23503");
    // Unchanged by the move: the failed transaction is rolled back, and the
    // checkout goes back once, after the last statement.
    assert.deepEqual(client.statements.slice(-3), ["COMMIT", "ROLLBACK", "DISCARD ALL"]);
    assert.deepEqual(client.releases, [{ discard: undefined, after: client.statements.length }]);
  });

  for (const toolName of ["pg_readonly", "pg_query"] as const) {
    it(`${toolName}: the line carries the tool when driven through the MCP wrapper`, async () => {
      // pg_readonly runs through runReadOnly and pg_query, with ALLOW_WRITES
      // set, through runReadWrite: both runners, under the names index.ts
      // registers.
      refuseConnections(refused());
      const tool = queryTools.find((t) => t.name === toolName)!;
      const wrapped = wrapToolHandler(tool.handler as (input: unknown) => Promise<unknown>, tool.name);
      const res = await wrapped({ sql, params });
      assert.equal(res.isError, true);
      assert.match(res.content[0]!.text, /ECONNREFUSED/);

      const { entry } = onlyLine();
      assert.equal(entry.tool, toolName);
      assert.equal(entry.source, "user");
      assert.equal(entry.sql, sql);
      assert.equal(entry.ok, false);
    });
  }

  it("under POSTGRES_AUDIT_REDACT the never-sent statement is still only a keyword and a hash", async () => {
    resetAuditForTests();
    lines = captureAudit({ POSTGRES_AUDIT_LOG: "1", POSTGRES_AUDIT_REDACT: "1" });
    refuseConnections(refused());
    await runReadOnly(sql, params);
    const { raw, entry } = onlyLine();
    assert.equal("sql" in entry, false, "redaction must drop the statement text on this path too");
    assert.equal(entry.sqlKeyword, "SELECT");
    assert.equal(entry.sqlSha256, createHash("sha256").update(sql).digest("hex"));
    assert.equal(raw.includes("orders"), false);
    assert.equal(entry.sqlstate, "ECONNREFUSED");
  });

  it("withSharedClient: a refused connection is the first statement's line, and still throws", async () => {
    // The connection is checked out by the first statement, inside its
    // audited step (see the audit note at withSharedClient). The failure
    // keeps propagating as an exception -- the contract every caller and the
    // MCP wrapper handle -- so nothing after the first statement runs.
    refuseConnections(refused());
    let afterFirst = false;
    await assert.rejects(
      withSharedClient(async (run) => {
        await run("SELECT 1");
        afterFirst = true;
        return run("SELECT 2");
      }),
      /ECONNREFUSED/,
    );
    assert.equal(afterFirst, false, "the connect failure must leave the callback at its first statement");
    const { entry } = onlyLine();
    assert.equal(entry.source, "internal");
    assert.equal(entry.sql, "SELECT 1");
    assert.equal(entry.params, 0);
    assert.equal(entry.ok, false);
    assert.equal(entry.sqlstate, "ECONNREFUSED");
  });

  it("withSharedClient: a fan-out waiting on one refused checkout is one line, not one per statement", async () => {
    refuseConnections(refused());
    await assert.rejects(
      withSharedClient(async (run) => Promise.all([run("SELECT 1"), run("SELECT 2"), run("SELECT 3")])),
      /ECONNREFUSED/,
    );
    const { entry } = onlyLine();
    assert.equal(entry.sql, "SELECT 1", "the statement that asked for the connection is the one recorded");
  });

  it("withSharedClient: on a live connection nothing changed -- one line per statement, released once after the last", async () => {
    const client = makeFakeClient();
    connectTo(client);
    const results = await withSharedClient(async (run) => Promise.all([run("SELECT 1"), run("SELECT 2")]));
    assert.deepEqual(
      results.map((r) => r.ok),
      [true, true],
    );
    assert.equal(lines.length, 2, JSON.stringify(lines));
    assert.deepEqual(client.statements, ["SELECT 1", "SELECT 2"]);
    assert.deepEqual(client.releases, [{ discard: undefined, after: 2 }]);
  });

  it("withSharedClient: a callback that never runs a statement checks nothing out", async () => {
    refuseConnections(refused());
    assert.equal(await withSharedClient(async () => "composed nothing"), "composed nothing");
    assert.deepEqual(lines, []);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// The server-version probe is an internal line (#42, found in review).
//
// pg_explain with a version-floored option, and the tools that probe before
// checking out their shared connection (pg_describe_table, pg_advisor,
// pg_table_bloat, pg_seq_scan_tables, pg_unused_indexes, pg_io_stats,
// pg_show_settings, pg_activity, pg_server_stats, pg_index_advisor), run
// getServerVersionNum() before anything else reaches
// the database, and it swallows every failure into the 0 sentinel. Unaudited,
// a refused connection under any of them wrote no line: the fix above moved
// the checkout into the agent statement's span, and this path never reached
// that span. The probe's own query is now audited like runInternal's.
// ─────────────────────────────────────────────────────────────────────────
describe("the server-version probe writes an internal line (#42)", () => {
  const originalQuery = pg.Pool.prototype.query;
  const originalDbUrl = process.env.DATABASE_URL;
  let lines: string[] = [];
  const probeSql = "SELECT current_setting('server_version_num') AS v";

  /** The pool answers the probe with `version`, or rejects with `err`. */
  function probeAnswers(version: string | undefined, err?: Error): void {
    pg.Pool.prototype.query = function queryStub(this: pg.Pool) {
      if (err) return Promise.reject(err);
      return Promise.resolve({ rows: [{ v: version }], fields: [], command: "SELECT", rowCount: 1 });
    } as unknown as typeof pg.Pool.prototype.query;
  }

  beforeEach(async () => {
    await shutdown();
    process.env.DATABASE_URL = "postgres://stub-host/stubdb";
    lines = captureAudit();
  });

  afterEach(async () => {
    pg.Pool.prototype.query = originalQuery;
    await shutdown();
    if (originalDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDbUrl;
  });

  it("logs a successful probe once per process: the second call is served from the cache", async () => {
    probeAnswers("170000");
    assert.equal(await getServerVersionNum(), 170_000);
    assert.equal(await getServerVersionNum(), 170_000);
    assert.equal(lines.length, 1, `expected one line for two calls, got ${JSON.stringify(lines)}`);
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(entry.source, "internal");
    assert.equal(entry.sql, probeSql);
    assert.equal(entry.params, 0);
    assert.equal(entry.ok, true);
    assert.equal(entry.rows, 1);
  });

  it("logs a failed probe on every call, with the code, and still returns the 0 sentinel", async () => {
    probeAnswers(undefined, pgError("connect ECONNREFUSED 127.0.0.1:1", "ECONNREFUSED"));
    assert.equal(await getServerVersionNum(), 0, "the probe's contract: never throw, report 0");
    assert.equal(await getServerVersionNum(), 0);
    assert.equal(lines.length, 2, "a failure is not cached, so each call probes and each probe is logged");
    for (const raw of lines) {
      const entry = JSON.parse(raw) as Record<string, unknown>;
      assert.equal(entry.source, "internal");
      assert.equal(entry.sql, probeSql);
      assert.equal(entry.ok, false);
      assert.equal(entry.rows, null);
      assert.equal(entry.sqlstate, "ECONNREFUSED");
    }
  });

  it("logs a probe that cannot start because DATABASE_URL is unset, with no sqlstate", async () => {
    delete process.env.DATABASE_URL;
    await shutdown();
    assert.equal(await getServerVersionNum(), 0);
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(entry.ok, false);
    assert.equal("sqlstate" in entry, false);
  });

  it("pg_explain with a version-floored option on a refused connection: the probe's line, and the probe's error", async () => {
    // The case review found: the gate answered "the server version could not
    // be determined ... drop the option and re-run" from the 0 sentinel and
    // returned before any audited span, so the call left no trace, and the
    // agent was sent to re-run into the same outage with one option fewer.
    // Now the probe's own ok:false line records the call, tagged pg_explain,
    // and the gate reports what the probe hit. The EXPLAIN text itself is not
    // on the line, because the statement is composed only after the gate.
    probeAnswers(undefined, pgError("connect ECONNREFUSED 127.0.0.1:1", "ECONNREFUSED"));
    const pgExplain = explainTools.find((t) => t.name === "pg_explain")!;
    const wrapped = wrapToolHandler(pgExplain.handler as (input: unknown) => Promise<unknown>, pgExplain.name);
    const res = await wrapped({ sql: "SELECT * FROM orders", settings: true });
    assert.equal(res.isError, true);
    assert.match(res.content[0]!.text, /ECONNREFUSED/);
    assert.doesNotMatch(res.content[0]!.text, /could not be determined|Drop the option/);
    assert.equal(lines.length, 1, `expected the probe's line, got ${JSON.stringify(lines)}`);
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(entry.tool, "pg_explain");
    assert.equal(entry.source, "internal");
    assert.equal(entry.sql, probeSql);
    assert.equal(entry.ok, false);
    assert.equal(entry.sqlstate, "ECONNREFUSED");
  });

  it("callers racing the first reading share one probe and one line", async () => {
    let probes = 0;
    pg.Pool.prototype.query = function queryStub(this: pg.Pool) {
      probes += 1;
      return new Promise((resolve) => {
        setTimeout(() => resolve({ rows: [{ v: "170000" }], fields: [], command: "SELECT", rowCount: 1 }), 20);
      });
    } as unknown as typeof pg.Pool.prototype.query;
    const readings = await Promise.all([getServerVersionNum(), getServerVersionNum(), getServerVersionNum()]);
    assert.deepEqual(readings, [170_000, 170_000, 170_000]);
    assert.equal(probes, 1, "three callers, one round trip");
    assert.equal(lines.length, 1, `three callers, one line: ${JSON.stringify(lines)}`);
  });

  it("with the version cached, a tool that then checks out a shared connection still writes one line", async () => {
    // The gap review found: a cached probe writes no line, and these seven
    // tools' next database access is the shared checkout, which was silent
    // -- so an outage that began after the first successful call left no
    // trace of any of them. withSharedClient now attributes a refused
    // connection to the first statement its callback runs. pg_index_advisor
    // also probes first, but it is not in the set: its next access is an
    // audited runInternal, which already logged a refused connection.
    probeAnswers("170000");
    assert.equal(await getServerVersionNum(), 170_000);
    const originalConnect = pg.Pool.prototype.connect;
    pg.Pool.prototype.connect = function connectStub(this: pg.Pool) {
      return Promise.reject(pgError("connect ECONNREFUSED 127.0.0.1:1", "ECONNREFUSED"));
    } as typeof pg.Pool.prototype.connect;
    try {
      const shared = new Set([
        "pg_describe_table",
        "pg_health",
        "pg_advisor",
        "pg_replication_status",
        "pg_seq_scan_tables",
        "pg_unused_indexes",
        "pg_io_stats",
        "pg_show_settings",
        "pg_activity",
        "pg_server_stats",
      ]);
      const tools = [
        ...schemaTools,
        ...healthTools,
        ...adminTools,
        ...statsTools,
        ...ioTools,
        ...settingsTools,
        ...activityTools,
        ...serverStatsTools,
      ].filter((t) => shared.has(t.name));
      assert.equal(tools.length, shared.size, "sanity: every shared-connection tool was found");
      for (const tool of tools) {
        lines.length = 0;
        const wrapped = wrapToolHandler(tool.handler as (input: unknown) => Promise<unknown>, tool.name);
        const res = await wrapped(tool.name === "pg_describe_table" ? { table: "public.orders" } : {});
        assert.equal(res.isError, true, `${tool.name}: ${JSON.stringify(res)}`);
        assert.match(res.content[0]!.text, /ECONNREFUSED/, tool.name);
        assert.equal(lines.length, 1, `${tool.name}: expected one line, got ${JSON.stringify(lines)}`);
        const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
        assert.equal(entry.tool, tool.name);
        assert.equal(entry.source, "internal");
        assert.equal(entry.ok, false);
        assert.equal(entry.sqlstate, "ECONNREFUSED");
        assert.notEqual(entry.sql, probeSql, `${tool.name}: the cached probe must not have run again`);
      }
    } finally {
      pg.Pool.prototype.connect = originalConnect;
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────
// A call refused BEFORE a runner is reached still gets its audit line.
//
// api.ts audits a guard refusal because assertReadOnlyStatement runs inside
// the statement's audited span, so runReadOnly's refusal is already on the
// trail. pg_explain's early refusals (an EXPLAIN-prefixed statement, a bad
// option combination, a malformed hypothetical_indexes entry, a blocked
// function on the analyze+ALLOW_WRITES path) and pg_index_advisor's
// refuseBlocked all return before any runner exists -- so without
// auditRefusal they left no line at all, and an operator reading the trail
// could not tell "the agent asked and was refused" from "the agent asked
// nothing". auditRefusal writes the one `user` `ok: false` line, carrying the
// tool name from the AsyncLocalStorage context.
// ─────────────────────────────────────────────────────────────────────────
describe("auditRefusal: the line for a call refused before it ran", () => {
  it("writes one ok:false user line with the sql, param count, and tool", () => {
    const lines = captureAudit();
    return runWithAuditTool("pg_explain", () => {
      auditRefusal("SELECT dblink_exec('x','y')", 2, "PGMCP_BLOCKED");
      return Promise.resolve();
    }).then(() => {
      const entry = parseOnly(lines);
      assert.equal(entry.source, "user");
      assert.equal(entry.sql, "SELECT dblink_exec('x','y')");
      assert.equal(entry.params, 2);
      assert.equal(entry.rows, null);
      assert.equal(entry.ok, false);
      assert.equal(entry.sqlstate, "PGMCP_BLOCKED");
      assert.equal(entry.tool, "pg_explain");
      assert.equal(typeof entry.ms, "number");
    });
  });

  it("omits sqlstate when no code was supplied, the way a timeout carries none", () => {
    const lines = captureAudit();
    auditRefusal("SELECT 1", 0);
    const entry = parseOnly(lines);
    assert.equal(entry.ok, false);
    assert.equal("sqlstate" in entry, false, "no code was supplied, so none may be invented");
  });

  it("never logs the refusal message (only the code) -- the message quotes caller input", () => {
    const lines = captureAudit();
    // The refusal message from a handler names the offending identifier or
    // option value; passing it to auditRefusal would put that material on the
    // trail, which the parameter-count rule exists to prevent.
    auditRefusal("SELECT 1", 0, "PGMCP_BLOCKED");
    const raw = lines[0]!;
    assert.equal(raw.includes("Unsupported"), false);
    assert.equal(raw.includes("Blocked"), false);
  });

  it("is a no-op when auditing is disabled", () => {
    // Auditing was never initialized here (beforeEach cleared the env and
    // reset the module), and no sink is installed -- a call must not throw and
    // must write nothing.
    assert.equal(isAuditEnabled(), false);
    assert.doesNotThrow(() => auditRefusal("SELECT 1", 0, "PGMCP_BLOCKED"));
  });

  it("redacts under POSTGRES_AUDIT_REDACT, like every other line", () => {
    const lines = captureAudit({ POSTGRES_AUDIT_LOG: "1", POSTGRES_AUDIT_REDACT: "1" });
    const sql = "SELECT * FROM t WHERE email = 'user@example.com'";
    auditRefusal(sql, 0, "PGMCP_BLOCKED");
    const raw = lines[0]!;
    const entry = JSON.parse(raw) as Record<string, unknown>;
    assert.equal("sql" in entry, false);
    assert.equal(entry.sqlKeyword, "SELECT");
    assert.equal(entry.sqlSha256, createHash("sha256").update(sql).digest("hex"));
    assert.equal(raw.includes("user@example.com"), false);
  });

  it("swallows a sink failure, so the refusal the caller gets back is unchanged", () => {
    captureAudit();
    setAuditSinkForTests(() => {
      throw new Error("sink exploded");
    });
    const originalErr = console.error;
    const warnings: string[] = [];
    console.error = (msg?: unknown) => {
      warnings.push(String(msg));
    };
    try {
      assert.doesNotThrow(() => auditRefusal("SELECT 1", 0, "PGMCP_BLOCKED"));
    } finally {
      console.error = originalErr;
    }
    assert.equal(warnings.length, 1, JSON.stringify(warnings));
    assert.match(warnings[0]!, /audit log write failed/);
  });
});

describe("refused pg_explain and pg_index_advisor calls each write one audit line", () => {
  const pgExplain = explainTools.find((t) => t.name === "pg_explain")!;
  const pgIndexAdvisor = indexAdvisorTools.find((t) => t.name === "pg_index_advisor")!;
  const originalUrl = process.env.DATABASE_URL;

  beforeEach(async () => {
    await shutdown();
    process.env.DATABASE_URL = "postgres://stub-host/stubdb";
  });

  afterEach(async () => {
    await shutdown();
    if (originalUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalUrl;
  });

  it("pg_explain: the leading EXPLAIN refusal writes one line tagged with the tool", async () => {
    const lines = captureAudit();
    const wrapped = wrapToolHandler(pgExplain.handler as (input: unknown) => Promise<unknown>, pgExplain.name);
    const res = await wrapped({ sql: "EXPLAIN SELECT 1", params: [1, 2] });
    assert.equal(res.isError, true);
    const entry = parseOnly(lines);
    assert.equal(entry.tool, "pg_explain");
    assert.equal(entry.source, "user");
    assert.equal(entry.sql, "EXPLAIN SELECT 1");
    assert.equal(entry.params, 2, "the param COUNT, as on every user line");
    assert.equal(entry.rows, null);
    assert.equal(entry.ok, false);
  });

  it("pg_explain: bad option combinations and malformed hypothetical_indexes each write one line", async () => {
    // Every early refusal in the handler -- each one used to return with no
    // audit record. One call, one line, asserted per refusal shape.
    const shapes: Record<string, unknown>[] = [
      { sql: "ANALYZE SELECT 1" },
      { sql: "SELECT 1", serialize: "nope" },
      { sql: "SELECT 1", wal: true },
      { sql: "SELECT 1", analyze: true, generic_plan: true },
      { sql: "SELECT 1", generic_plan: true, params: [1] },
      { sql: "SELECT 1", hypothetical_indexes: [{ table: "a.b.c", columns: ["x"] }] },
      { sql: "SELECT 1", analyze: true, hypothetical_indexes: [{ table: "t", columns: ["a"] }] },
    ];
    for (const input of shapes) {
      resetAuditForTests();
      const lines = captureAudit();
      const wrapped = wrapToolHandler(pgExplain.handler as (input: unknown) => Promise<unknown>, pgExplain.name);
      const res = await wrapped(input);
      assert.equal(res.isError, true, JSON.stringify(input));
      const entry = parseOnly(lines);
      assert.equal(entry.tool, "pg_explain", JSON.stringify(input));
      assert.equal(entry.source, "user", JSON.stringify(input));
      assert.equal(entry.sql, input.sql, JSON.stringify(input));
      assert.equal(entry.ok, false, JSON.stringify(input));
      assert.equal(entry.rows, null, JSON.stringify(input));
    }
  });

  it("pg_explain: the blocked function on the analyze + ALLOW_WRITES path writes one line with PGMCP_BLOCKED", async () => {
    const originalAllowWrites = process.env.ALLOW_WRITES;
    process.env.ALLOW_WRITES = "1";
    resetAuditForTests();
    const lines = captureAudit();
    try {
      const wrapped = wrapToolHandler(pgExplain.handler as (input: unknown) => Promise<unknown>, pgExplain.name);
      const res = await wrapped({ sql: "SELECT dblink_exec('x', 'y')", analyze: true });
      assert.equal(res.isError, true);
      assert.match(res.content[0]!.text, /Blocked: .*dblink_exec/);
      const entry = parseOnly(lines);
      assert.equal(entry.tool, "pg_explain");
      assert.equal(entry.sql, "SELECT dblink_exec('x', 'y')");
      assert.equal(entry.ok, false);
      assert.equal(entry.sqlstate, "PGMCP_BLOCKED");
    } finally {
      if (originalAllowWrites === undefined) delete process.env.ALLOW_WRITES;
      else process.env.ALLOW_WRITES = originalAllowWrites;
    }
  });

  it("pg_index_advisor: a refused caller-supplied statement writes one line with PGMCP_BLOCKED", async () => {
    // The refusal happens before ANY statement is sent, so there is no runner
    // to log it -- refuseBlocked used to return with nothing on the trail.
    const lines = captureAudit();
    const wrapped = wrapToolHandler(
      pgIndexAdvisor.handler as (input: unknown) => Promise<unknown>,
      pgIndexAdvisor.name,
    );
    const res = await wrapped({ statements: ["SELECT set_config('role', 'postgres', false)"] });
    assert.equal(res.isError, true);
    assert.match(res.content[0]!.text, /only plans read-only statements/);
    const entry = parseOnly(lines);
    assert.equal(entry.tool, "pg_index_advisor");
    assert.equal(entry.source, "user");
    assert.equal(entry.sql, "SELECT set_config('role', 'postgres', false)");
    assert.equal(entry.params, 0);
    assert.equal(entry.rows, null);
    assert.equal(entry.ok, false);
    assert.equal(entry.sqlstate, "PGMCP_BLOCKED");
  });

  it("pg_explain: an unsupported version-gated option refuses after the probe and writes one user line", async () => {
    // The version-gated option branch runs after getServerVersionNum(); the
    // probe succeeded (its own internal line), then the refusal used to leave
    // nothing on the trail for the call itself.
    const originalQuery = pg.Pool.prototype.query;
    pg.Pool.prototype.query = function queryStub(this: pg.Pool) {
      return Promise.resolve({ rows: [{ v: "120000" }], fields: [], command: "SELECT", rowCount: 1 });
    } as unknown as typeof pg.Pool.prototype.query;
    try {
      const lines = captureAudit();
      const wrapped = wrapToolHandler(pgExplain.handler as (input: unknown) => Promise<unknown>, pgExplain.name);
      const res = await wrapped({ sql: "SELECT 1", memory: true });
      assert.equal(res.isError, true);
      assert.match(res.content[0]!.text, /requires PostgreSQL 17\+/);
      const userLines = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.source === "user");
      assert.equal(userLines.length, 1, JSON.stringify(lines));
      assert.equal(userLines[0]!.tool, "pg_explain");
      assert.equal(userLines[0]!.sql, "SELECT 1");
      assert.equal(userLines[0]!.ok, false);
    } finally {
      pg.Pool.prototype.query = originalQuery;
    }
  });

  it("pg_explain: a refused HypoPG probe (runInternal fails) writes one user line", async () => {
    // The runInternal("... pg_extension WHERE extname = 'hypopg'") probe fails
    // before anything is sent on the session. The refusal still has to leave
    // its user line -- the hypothesis check is a refusal the caller saw.
    const originalQuery = pg.Pool.prototype.query;
    pg.Pool.prototype.query = function queryStub(this: pg.Pool, sql: string) {
      if (/SELECT EXISTS[\s\S]*extname = 'hypopg'/.test(String(sql))) {
        return Promise.reject(Object.assign(new Error("connection lost"), { code: "08006" }));
      }
      return Promise.resolve({ rows: [{ v: "180000" }], fields: [], command: "SELECT", rowCount: 1 });
    } as unknown as typeof pg.Pool.prototype.query;
    try {
      process.env.ALLOW_WRITES = "0";
      const lines = captureAudit();
      const wrapped = wrapToolHandler(pgExplain.handler as (input: unknown) => Promise<unknown>, pgExplain.name);
      const res = await wrapped({ sql: "SELECT 1", hypothetical_indexes: [{ table: "t", columns: ["a"] }] });
      assert.equal(res.isError, true);
      const userLines = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.source === "user");
      assert.equal(userLines.length, 1, JSON.stringify(lines));
      assert.equal(userLines[0]!.tool, "pg_explain");
      assert.equal(userLines[0]!.sql, "SELECT 1");
      assert.equal(userLines[0]!.ok, false);
    } finally {
      pg.Pool.prototype.query = originalQuery;
    }
  });

  it("pg_explain: hypothetical_indexes on a server without HypoPG writes one user line", async () => {
    const originalQuery = pg.Pool.prototype.query;
    pg.Pool.prototype.query = function queryStub(this: pg.Pool, sql: string) {
      if (/SELECT EXISTS[\s\S]*extname = 'hypopg'/.test(String(sql))) {
        return Promise.resolve({ rows: [{ installed: false }], fields: [], command: "SELECT", rowCount: 1 });
      }
      return Promise.resolve({ rows: [{ v: "180000" }], fields: [], command: "SELECT", rowCount: 1 });
    } as unknown as typeof pg.Pool.prototype.query;
    try {
      const lines = captureAudit();
      const wrapped = wrapToolHandler(pgExplain.handler as (input: unknown) => Promise<unknown>, pgExplain.name);
      const res = await wrapped({ sql: "SELECT 1", hypothetical_indexes: [{ table: "t", columns: ["a"] }] });
      assert.equal(res.isError, true);
      assert.match(res.content[0]!.text, /requires the HypoPG extension/);
      const userLines = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.source === "user");
      assert.equal(userLines.length, 1, JSON.stringify(lines));
      assert.equal(userLines[0]!.tool, "pg_explain");
      assert.equal(userLines[0]!.sql, "SELECT 1");
      assert.equal(userLines[0]!.ok, false);
    } finally {
      pg.Pool.prototype.query = originalQuery;
    }
  });

  it("a client-cancelled statement writes one ok:false user line with PGMCP_CANCELLED", async () => {
    // The audit trail has to tell a client-cancelled statement apart from a
    // deadline or a normal failure; StatementAbortError's code lands as the
    // line's sqlstate, the way PGMCP_DEADLINE does for a deadline.
    const originalPoolConnect = pg.Pool.prototype.connect;
    const originalClientQuery = pg.Client.prototype.query;
    const originalClientConnect = pg.Client.prototype.connect;
    const originalClientEnd = pg.Client.prototype.end;
    const originalError = console.error;
    console.error = () => {};
    const controller = new AbortController();
    const client = {
      connection: {
        stream: {
          on() {},
          removeListener() {},
          destroy() {},
        },
      },
      async query(config: unknown) {
        const sql = typeof config === "string" ? config : ((config as { text?: string }).text ?? "");
        if (sql.startsWith("DECLARE")) {
          setTimeout(() => controller.abort(), 10);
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
    pg.Client.prototype.query = ((sql: string) =>
      Promise.resolve({
        rows: [{ cancelled: String(sql).includes("pg_cancel_backend") }],
        rowCount: 1,
      })) as unknown as typeof pg.Client.prototype.query;
    pg.Client.prototype.end = (() => Promise.resolve()) as typeof pg.Client.prototype.end;
    try {
      const lines = captureAudit();
      const res = await runWithRequestSignal(controller.signal, () => runReadOnly("SELECT stuck()"));
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /cancelled by the client/i);
      const userLines = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.source === "user");
      assert.equal(userLines.length, 1, JSON.stringify(lines));
      assert.equal(userLines[0]!.sql, "SELECT stuck()");
      assert.equal(userLines[0]!.ok, false);
      assert.equal(userLines[0]!.sqlstate, "PGMCP_CANCELLED");
    } finally {
      pg.Pool.prototype.connect = originalPoolConnect;
      pg.Client.prototype.query = originalClientQuery;
      pg.Client.prototype.connect = originalClientConnect;
      pg.Client.prototype.end = originalClientEnd;
      console.error = originalError;
    }
  });

  it("writes no line at all when auditing is off", async () => {
    // resetAuditForTests in beforeEach leaves auditing off with no sink; a
    // refused call must stay silent, the default posture.
    const wrappedExplain = wrapToolHandler(pgExplain.handler as (input: unknown) => Promise<unknown>, pgExplain.name);
    const wrappedAdvisor = wrapToolHandler(
      pgIndexAdvisor.handler as (input: unknown) => Promise<unknown>,
      pgIndexAdvisor.name,
    );
    const written: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      assert.equal((await wrappedExplain({ sql: "EXPLAIN SELECT 1" })).isError, true);
      assert.equal((await wrappedAdvisor({ statements: ["SET ROLE postgres"] })).isError, true);
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.equal(isAuditEnabled(), false);
    assert.equal(
      written.some((l) => l.trimStart().startsWith("{")),
      false,
      `audit lines leaked: ${JSON.stringify(written)}`,
    );
  });

  it("does not double-log: a statement that fails inside runReadOnly is one line, not two", async () => {
    // pg_explain's analyze path without ALLOW_WRITES runs runReadOnly, whose
    // guard refusal is audited by api.ts inside the statement's span. The
    // handler must NOT add its own line there.
    const lines = captureAudit();
    const originalConnect = pg.Pool.prototype.connect;
    let connects = 0;
    pg.Pool.prototype.connect = function connectStub(this: pg.Pool) {
      connects++;
      return Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:1"));
    } as typeof pg.Pool.prototype.connect;
    try {
      const wrapped = wrapToolHandler(pgExplain.handler as (input: unknown) => Promise<unknown>, pgExplain.name);
      const res = await wrapped({ sql: "SELECT dblink_exec('x', 'y')" });
      assert.equal(res.isError, true);
      assert.match(res.content[0]!.text, /Blocked in read-only mode/);
      const entry = parseOnly(lines);
      assert.equal(entry.tool, "pg_explain");
      assert.equal(entry.ok, false);
      assert.equal(entry.sqlstate, "PGMCP_BLOCKED");
      // The composed EXPLAIN is the statement api.ts audited, not a second
      // line from the handler's early-refusal helper.
      assert.match(String(entry.sql), /^EXPLAIN/, `unexpected line: ${String(entry.sql)}`);
      assert.equal(connects, 0, "refused before a connection was asked for");
    } finally {
      pg.Pool.prototype.connect = originalConnect;
    }
  });
});
