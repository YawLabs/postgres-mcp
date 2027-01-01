import { z } from "zod";
import { type BatchMode, runBatch } from "../api.js";

/**
 * Output for one statement in a `pg_batch` script: the same shape `pg_query`
 * returns for a single statement (rows, rowCount, fields, optional command /
 * truncated / _warnings), plus the statement's index and verb, and `committed`
 * in autocommit mode.
 */
const batchStatementOutput = z.object({
  index: z.number().describe("0-based position of the statement in the script."),
  verb: z.string().describe("The statement's first keyword, uppercased (SELECT, CREATE, ...)."),
  command: z
    .string()
    .optional()
    .describe("Postgres command tag. Absent when the statement ran on the cursor path (tag would be FETCH)."),
  rowCount: z
    .number()
    .nullable()
    .describe("Rows AFFECTED for DML (never rewritten for truncation), or rows returned on the cursor path."),
  rows: z.array(z.record(z.string(), z.unknown())).describe("Returned rows, capped at the effective max_rows."),
  fields: z
    .array(z.object({ name: z.string(), dataTypeID: z.number(), dataTypeName: z.string().optional() }))
    .describe("Result column descriptors, in select-list order."),
  truncated: z.boolean().optional().describe("Present and true only when the statement's rows hit the row cap."),
  committed: z
    .boolean()
    .optional()
    .describe("Present and true only in autocommit mode: this statement ran outside a transaction and committed."),
  _warnings: z
    .array(z.string())
    .optional()
    .describe("Present only when result columns share a name; see pg_query's _warnings."),
});

const batchOutput = z.object({
  mode: z.enum(["commit", "rollback", "autocommit"]).describe("The mode the script ran under."),
  rolled_back: z
    .boolean()
    .describe(
      "True when the transaction was rolled back and nothing committed: rollback mode, or commit mode whose " +
        "statement failed.",
    ),
  note: z.string().describe("Plain-language summary of what was committed (or rolled back)."),
  statements: z
    .array(batchStatementOutput)
    .describe("Per-statement results, in script order, for statements that ran."),
  failed: z
    .object({
      index: z.number(),
      sql: z.string(),
      error: z.string(),
    })
    .optional()
    .describe("Present only when a statement failed: its position, text and the formatted Postgres error."),
  committed: z
    .array(z.number())
    .optional()
    .describe("Autocommit mode only: indices of statements that already committed (cannot be undone)."),
  limits: z
    .object({
      max_rows: z.number().optional(),
      requested_max_rows: z.number().optional(),
      timeout_ms: z.number().optional(),
      requested_timeout_ms: z.number().optional(),
    })
    .optional()
    .describe("Present only when a per-call max_rows or timeout_ms was clamped to the server's configured cap."),
});

export const batchTools = [
  {
    name: "pg_batch",
    description:
      "Run a multi-statement SQL script (a migration, a DDL batch) against the configured PostgreSQL " +
      "database, statement by statement. Requires ALLOW_WRITES=1: a batch is a write tool even when " +
      "every statement is a SELECT, and is refused exactly like a `pg_query` write when writes are " +
      "disabled. `mode` picks how the script runs: " +
      "`commit` (DESTRUCTIVE -- it commits, and requires writes enabled) splits the script into its " +
      "statements and runs ALL of them inside ONE transaction (BEGIN ... COMMIT), rolling the whole " +
      "script back on the first error and reporting which statement failed with the Postgres error; " +
      "`rollback` does the same but ALWAYS rolls back at the end, to preview a migration; " +
      "`autocommit` runs each statement on its own outside any transaction block, so `VACUUM`, " +
      "`CREATE INDEX CONCURRENTLY`, `REINDEX CONCURRENTLY`, `CREATE DATABASE` and `ALTER SYSTEM` " +
      "work -- on the first error it stops and reports which statements already committed " +
      "(`committed`) and which did not run. `dry_run: true` is an alias for `mode: rollback` (it " +
      'is rejected with `mode: "commit"`, and with `mode: "autocommit"` rollback wins). Each ' +
      "statement is sent as one statement on the extended protocol; `rollback` additionally " +
      "refuses blocked functions (`dblink*`, `set_config`, ...) that act outside the transaction. " +
      "`BEGIN` / `START TRANSACTION` is refused in EVERY mode (autocommit would open a transaction " +
      "the batch does not own and report rows as committed that the connection reset rolls back; " +
      "commit/rollback already own the transaction), and `commit` / `rollback` refuse statements " +
      "that end the transaction; ALLOW_WRITES gates all modes. Returns a per-statement result array: " +
      "index, verb, command, rowCount, " +
      "rows (capped at the effective max_rows), fields, and on failure which statement failed " +
      "with the full error, plus for autocommit which statements committed. Optional `max_rows` " +
      "and `timeout_ms` (both >= 1) only lower the configured limits -- a higher value is clamped " +
      "and reported in `limits`; `timeout_ms` is applied per statement (SET LOCAL inside the " +
      "transaction, or a restored session SET statement_timeout in autocommit). A single script " +
      "may use multiple statements and dollar-quoted function bodies.",
    annotations: {
      title: "Run a multi-statement SQL script",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: z.object({
      sql: z
        .string()
        .min(1)
        .max(1_000_000)
        .describe(
          "The SQL script to execute: one or more statements separated by `;`. Single/double quotes, " +
            "dollar-quoting (`$$...$$` / `$tag$...$tag$`) and comments are respected when splitting. " +
            "Hard cap of 1 MB.",
        ),
      mode: z
        .enum(["commit", "rollback", "autocommit"])
        .default("rollback")
        .describe(
          "`commit`: run every statement in ONE transaction and COMMIT (destructive; requires " +
            "ALLOW_WRITES=1). `rollback`: the same but always ROLLBACK (preview a migration). " +
            "`autocommit`: run each statement outside a transaction so VACUUM / CREATE INDEX " +
            "CONCURRENTLY work; stops on the first error.",
        ),
      dry_run: z
        .boolean()
        .optional()
        .describe(
          "When true, behaves like `mode: rollback` (always rolls back). Rejected with `mode: commit`; " +
            "with `mode: autocommit` the rollback preview wins.",
        ),
      max_rows: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("Per-call row cap for each statement's returned rows. Only lowers POSTGRES_MAX_ROWS."),
      timeout_ms: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          "Per-statement timeout in ms. Only lowers POSTGRES_STATEMENT_TIMEOUT_MS; applied per statement " +
            "and restored afterwards. The client-side wall-clock deadline still applies.",
        ),
    }),
    outputSchema: batchOutput,
    handler: async (input: unknown) => {
      const { sql, mode, dry_run, max_rows, timeout_ms } = input as {
        sql: string;
        mode?: BatchMode;
        dry_run?: boolean;
        max_rows?: number;
        timeout_ms?: number;
      };
      const resolvedMode: BatchMode = dry_run === true ? "rollback" : (mode ?? "rollback");
      if (dry_run === true && (mode ?? "rollback") === "commit") {
        return {
          ok: false,
          error:
            '`dry_run: true` conflicts with `mode: "commit"`: dry_run always rolls back. Drop dry_run to ' +
            "commit, or use mode rollback to preview.",
        };
      }
      return runBatch(sql, resolvedMode, { max_rows, timeout_ms });
    },
  },
] as const;
