import { z } from "zod";
import { isWritesAllowed, runReadOnly, runReadWrite, runReadWriteRollback } from "../api.js";
import { warningsField } from "./output.js";
import { paramsArray } from "./params.js";

/**
 * Mirrors api.ts:QueryResult, the shape `toQueryResult` builds for every
 * user-SQL path (runReadOnly / runReadWrite / runReadWriteRollback). Both tools
 * in this file return it unchanged, so they share one schema -- two copies
 * would drift apart the first time a field is added to one of them.
 *
 * `command`, `truncated`, `rolled_back`, `note`, `limits` and `_warnings` are
 * optional because the runners SPREAD them in conditionally: `command` is
 * omitted on the cursor path (there the tag describes the FETCH, not the
 * user's statement), `truncated` appears only when the row cap actually bit,
 * `rolled_back`/`note` only on a dry run, `limits` only when a per-call limit
 * was clamped, and `_warnings` only when columns share a name. None is ever
 * null, so modelling them as nullable would advertise a value the code cannot
 * produce.
 */
const queryResultOutput = z.object({
  rows: z
    .array(z.record(z.string(), z.unknown()))
    .describe(
      "Result rows, capped at the effective max_rows (never above POSTGRES_MAX_ROWS). Values are whatever JSON " +
        "type pg parsed the column into; date and timestamp without time zone come back as postgres's raw text.",
    ),
  rowCount: z
    .number()
    .nullable()
    .describe(
      "Rows AFFECTED for DML -- not necessarily rows.length -- and rows returned on the cursor " +
        "path. Null when pg reported no count.",
    ),
  fields: z
    .array(
      z.object({
        name: z.string(),
        dataTypeID: z.number(),
        // Absent, not null, when the oid did not resolve to a typname:
        // safeResolveTypeNames drops unresolved oids instead of mapping them to
        // a placeholder, and toQueryResult then omits the key entirely.
        dataTypeName: z.string().optional(),
      }),
    )
    .describe("Result column descriptors, in select-list order."),
  command: z
    .string()
    .optional()
    .describe(
      "Postgres command tag (`INSERT`, `CREATE TABLE`, ...). Absent on the cursor path -- read " +
        "absence as 'row-returning statement, command unknown'.",
    ),
  truncated: z
    .boolean()
    .optional()
    .describe(
      "Present and true only when the result hit the row cap (POSTGRES_MAX_ROWS, or a lower per-call " +
        "max_rows) and rows were dropped.",
    ),
  rolled_back: z
    .boolean()
    .optional()
    .describe(
      "Present and true only for `pg_query` with `dry_run: true`: the statement ran inside a transaction " +
        "that was always rolled back, so nothing it changed was committed.",
    ),
  note: z
    .string()
    .optional()
    .describe("Present only alongside `rolled_back: true`, saying that nothing was committed."),
  limits: z
    .object({
      max_rows: z.number().optional(),
      requested_max_rows: z.number().optional(),
      timeout_ms: z.number().optional(),
      requested_timeout_ms: z.number().optional(),
    })
    .optional()
    .describe(
      "Present only when a per-call max_rows or timeout_ms was clamped to the server's configured cap. " +
        "`max_rows` / `timeout_ms` are the values applied; `requested_*` are what was asked for.",
    ),
  // Not the multi-query partial-failure channel warningsField documents, but
  // the same key and shape: present only when there is something to say.
  _warnings: warningsField.describe(
    "Present only when result columns share a name: each row then holds only the last column of " +
      "that name. Alias the columns and re-run.",
  ),
});

/**
 * The per-call limit fields both tools accept. They can only LOWER the
 * effective limit: a value above POSTGRES_MAX_ROWS / the configured statement
 * timeout is clamped to that cap (and reported in the result's `limits`).
 */
const limitInputs = {
  max_rows: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      "Per-call row cap. Only lowers POSTGRES_MAX_ROWS: a higher value is clamped to the env cap and " +
        "reported in `limits`. Result rows over the effective cap set `truncated: true`.",
    ),
  timeout_ms: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      "Per-call statement timeout in ms, applied with SET LOCAL statement_timeout inside the call's " +
        "transaction (autocommit batches set the session value and restore it). Only lowers " +
        "POSTGRES_STATEMENT_TIMEOUT_MS: a higher value is clamped and reported in `limits`. The " +
        "client-side POSTGRES_QUERY_DEADLINE_MS wall-clock deadline still applies.",
    ),
};

export const queryTools = [
  {
    name: "pg_readonly",
    description:
      "Run one SQL statement inside a `BEGIN READ ONLY` transaction that is always rolled back, " +
      "regardless of `ALLOW_WRITES`. Postgres rejects INSERT/UPDATE/DELETE/DDL there. Use this " +
      "to read: SELECT, WITH ... SELECT, VALUES, TABLE, SHOW, EXPLAIN. Statements that escape or " +
      "reshape the transaction are refused (SET, RESET, DO, CALL, PREPARE, EXECUTE, COPY, LOCK, " +
      "transaction control and similar), as are calls to known out-of-transaction functions " +
      "(`dblink*`, `set_config`, `pg_read_file`, `lo_export`, `pg_terminate_backend`, ...). " +
      "These checks are best-effort and are NOT a security boundary: a function wrapper gets " +
      "past them, and a function can write through its own connection. The `DATABASE_URL` role " +
      "is the boundary, so do not auto-allow this tool unless that role is least-privilege. " +
      "Use `params` for parameterized queries to avoid SQL injection. " +
      "Params can be strings, numbers, booleans, null, arrays (for postgres arrays / ANY), or " +
      "objects (for json/jsonb columns). Large result sets are truncated to the effective row " +
      "cap (POSTGRES_MAX_ROWS, default 1000, or a lower per-call `max_rows`) with a " +
      "`truncated: true` flag; a result over POSTGRES_MAX_RESULT_BYTES fails instead, and a " +
      "call past POSTGRES_QUERY_DEADLINE_MS has its backend terminated. Optional `max_rows` " +
      "and `timeout_ms` (both >= 1) only LOWER the configured limits -- a higher value is " +
      "clamped and reported in `limits`. `timeout_ms` is enforced as SET LOCAL " +
      "statement_timeout inside the transaction. `date` and `timestamp without time zone` " +
      'columns come back as postgres\'s raw text (e.g. "2026-03-01", not a UTC-shifted ISO ' +
      "instant).",
    // readOnlyHint states what this tool is FOR and what it enforces at the
    // transaction level. It is not a guarantee: with a privileged role a call
    // can still have effects outside the transaction (dblink, a SECURITY DEFINER
    // function). A host that auto-allows on this hint is safe only when the
    // DATABASE_URL role is least-privilege, which the description and README
    // say, and which the startup role check warns about. It stays true because
    // flipping it would misdescribe the tool under the role it is meant for.
    annotations: {
      title: "Run read-only SQL",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      sql: z.string().min(1).max(1_000_000).describe("The SQL statement to execute. Hard cap of 1 MB."),
      params: paramsArray.optional().describe("Positional parameters referenced as $1, $2, ... in the SQL."),
      ...limitInputs,
    }),
    outputSchema: queryResultOutput,
    handler: async (input: unknown) => {
      const { sql, params, max_rows, timeout_ms } = input as {
        sql: string;
        params?: unknown[];
        max_rows?: number;
        timeout_ms?: number;
      };
      return runReadOnly(sql, params ?? [], {}, { max_rows, timeout_ms });
    },
  },
  {
    name: "pg_query",
    description:
      "Run a SQL query against the configured PostgreSQL database. Postgres itself is the " +
      "primary safety gate: the role in `DATABASE_URL` enforces what queries can succeed. " +
      "The recommended posture is a least-privileged role (e.g. one granted " +
      "`pg_read_all_data`), which makes writes server-rejected regardless of any env var. " +
      "`ALLOW_WRITES=1` is a secondary belt-and-braces gate - it lifts the in-server " +
      "`BEGIN READ ONLY` wrapper, but it cannot grant privileges the role lacks. Useful for " +
      "managed databases where creating a second role is awkward. Without `ALLOW_WRITES` this " +
      "applies the same statement checks as `pg_readonly`, which stays read-only whatever the " +
      "flag says. Use `params` for " +
      "parameterized queries to avoid SQL injection. Params can be strings, numbers, booleans, " +
      "null, arrays (for postgres arrays / ANY), or objects (for json/jsonb columns). Dates and " +
      "UUIDs can be passed as ISO strings. Large result sets are truncated to the effective row " +
      "cap (POSTGRES_MAX_ROWS, default 1000, or a lower per-call `max_rows`) with a " +
      "`truncated: true` flag; a result over POSTGRES_MAX_RESULT_BYTES fails instead. With " +
      "`ALLOW_WRITES`, a truncated statement still " +
      "runs to completion before COMMIT (so a function it calls runs for every row), which makes " +
      "a large read cost the full scan: add a LIMIT. Session state does not carry over between calls. " +
      "Optional `max_rows` and `timeout_ms` (both >= 1) only LOWER the configured limits -- a " +
      "higher value is clamped and reported in `limits`. `timeout_ms` is enforced as SET LOCAL " +
      "statement_timeout inside the transaction. `dry_run: true` runs the statement inside a " +
      "transaction that is ALWAYS rolled back: the rows and rowCount come back with " +
      "`rolled_back: true` and a note, and nothing is committed. dry_run requires ALLOW_WRITES=1 " +
      "exactly like a normal write (it is the write path with the commit replaced by a " +
      "rollback); on a read-only statement it simply rolls back. `date` and `timestamp without " +
      'time zone` columns come back as postgres\'s raw text (e.g. "2026-03-01"). ' +
      "Every statement runs inside a transaction block, with or without `ALLOW_WRITES`, so " +
      "statements that refuse one (VACUUM, CREATE INDEX CONCURRENTLY, CREATE DATABASE, " +
      "ALTER SYSTEM) cannot be run through this tool; use `pg_batch` with mode `autocommit` " +
      "for those.",
    annotations: {
      title: "Run SQL query",
      readOnlyHint: false, // conditionally destructive based on role + ALLOW_WRITES
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: z.object({
      sql: z.string().min(1).max(1_000_000).describe("The SQL statement to execute. Hard cap of 1 MB."),
      params: paramsArray.optional().describe("Positional parameters referenced as $1, $2, ... in the SQL."),
      dry_run: z
        .boolean()
        .optional()
        .describe(
          "When true, run the statement inside a transaction that is ALWAYS rolled back: rows and " +
            "rowCount are returned with `rolled_back: true` and a note, and nothing is committed. " +
            "Requires ALLOW_WRITES=1 (same gating as a normal write). Allowed on a read-only " +
            "statement too -- it just rolls back.",
        ),
      ...limitInputs,
    }),
    outputSchema: queryResultOutput,
    handler: async (input: unknown) => {
      const { sql, params, dry_run, max_rows, timeout_ms } = input as {
        sql: string;
        params?: unknown[];
        dry_run?: boolean;
        max_rows?: number;
        timeout_ms?: number;
      };
      const options = { max_rows, timeout_ms };
      if (dry_run === true) {
        // Always the write path with a rollback: allowed on a read-only
        // statement too, and gated on ALLOW_WRITES exactly like runReadWrite.
        return runReadWriteRollback(sql, params ?? [], {}, { ...options, dryRunReport: true });
      }
      if (isWritesAllowed()) {
        return runReadWrite(sql, params ?? [], options);
      }
      return runReadOnly(sql, params ?? [], {}, options);
    },
  },
] as const;
