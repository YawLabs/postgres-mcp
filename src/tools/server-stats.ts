import { z } from "zod";
import {
  formatPgError,
  getServerVersionNum,
  getVersionProbeFailure,
  PG17,
  PG18,
  PG19,
  userSchemaFilter,
  withSharedClient,
} from "../api.js";
import { capRows, truncatedField, warningsField } from "./output.js";

/**
 * Cluster-wide cumulative statistics from PostgreSQL's newer stats views:
 * `pg_stat_checkpointer` (PG17+), and on PG19+ `pg_stat_lock`,
 * `pg_stat_recovery`, and `pg_stat_autovacuum_scores`.
 *
 * Same conventions as pg_io_stats: bigint counters as `::text`, float times
 * round()ed to 2 decimals (never numeric(p, s) casts, which raise 22003 on a
 * long-lived counter), PG19-only sections ABSENT rather than [] below 19 so an
 * old server cannot be misread as "no waits / no recovery", and independent
 * `_warnings` per sub-query.
 */

const checkpointerOutput = z.object({
  num_timed: z.string().describe("Scheduled checkpoints due to timeout (bigint as text)."),
  num_requested: z.string().describe("Requested checkpoints (bigint as text)."),
  num_done: z
    .string()
    .optional()
    .describe("PostgreSQL 18+ only, absent below that. Checkpoints actually performed (bigint as text)."),
  restartpoints_timed: z.string(),
  restartpoints_req: z.string(),
  restartpoints_done: z.string(),
  write_time: z.number().nullable().describe("Milliseconds spent writing checkpoint/restartpoint files."),
  sync_time: z.number().nullable().describe("Milliseconds spent syncing checkpoint/restartpoint files."),
  buffers_written: z.string().describe("Shared buffers written during checkpoints and restartpoints (bigint as text)."),
  slru_written: z
    .string()
    .optional()
    .describe("PostgreSQL 18+ only, absent below that. SLRU buffers written (bigint as text)."),
  stats_reset: z.string().nullable().describe("When these counters were last reset. Null = never reset."),
});

const lockOutput = z.object({
  locktype: z.string().describe("Lockable object type (relation, tuple, transactionid, ...)."),
  waits: z.string().describe("Times a lock of this type waited on a conflict (bigint as text)."),
  wait_time: z.number().nullable().describe("Total wait time for this lock type, in milliseconds."),
  fastpath_exceeded: z.string().describe("Times this lock type could not take a fast-path slot (bigint as text)."),
  stats_reset: z.string().nullable().describe("When these counters were last reset. Null = never reset."),
});

const recoveryOutput = z.object({
  promote_triggered: z.boolean().nullable(),
  last_replayed_read_lsn: z.string().nullable().describe("Start LSN of the last replayed WAL record."),
  last_replayed_end_lsn: z.string().nullable().describe("End LSN (plus one) of the last replayed WAL record."),
  last_replayed_tli: z.number().nullable().describe("Timeline of the last replayed WAL record."),
  replay_end_lsn: z.string().nullable().describe("LSN of the record being replayed now, or the last one."),
  replay_end_tli: z.number().nullable(),
  recovery_last_xact_time: z
    .string()
    .nullable()
    .describe("Commit/abort time (on the primary) of the last replayed xact."),
  current_chunk_start_time: z
    .string()
    .nullable()
    .describe("When replay last caught up with the latest WAL chunk; null when not streaming."),
  pause_state: z.string().nullable().describe("'not paused' | 'pause requested' | 'paused'."),
});

const autovacuumScoreOutput = z.object({
  schema: z.string().nullable().describe("Schema of the table."),
  table: z.string().describe("Table name."),
  score: z.number().describe("Maximum of all component scores -- the order autovacuum sorts by."),
  xid_score: z.number().describe("Transaction-ID wraparound component score."),
  mxid_score: z.number().describe("Multixact-ID wraparound component score."),
  vacuum_score: z.number().describe("Dead-tuple vacuum component score."),
  vacuum_insert_score: z.number().describe("Insert-triggered vacuum component score."),
  analyze_score: z.number().describe("Analyze component score."),
  do_vacuum: z.boolean().describe("Whether autovacuum would vacuum the table now."),
  do_analyze: z.boolean().describe("Whether autovacuum would analyze the table now."),
  for_wraparound: z.boolean().describe("Whether a vacuum would be for wraparound prevention."),
});

export const serverStatsTools = [
  {
    name: "pg_server_stats",
    description:
      "Cluster-wide cumulative statistics from PostgreSQL's newer statistics views. Requires PostgreSQL 17 " +
      "or newer.\n" +
      "- checkpointer (PG17+): `pg_stat_checkpointer` -- scheduled vs requested vs completed checkpoints and " +
      "restartpoints, write/sync milliseconds, buffers written, stats_reset (PG18+ adds `num_done` and " +
      "`slru_written`). Checkpoint counters moved out of pg_stat_bgwriter in PG17.\n" +
      "- lock (PG19+ ONLY, absent below 19): `pg_stat_lock` -- per lock type, how many times a lock waited on " +
      "a conflict, total wait milliseconds, and how often the fast-path slot limit was exceeded.\n" +
      "- recovery (PG19+ ONLY, absent below 19): `pg_stat_recovery` -- the recovery state row (null on a " +
      "primary, where the view has no rows): last replayed LSN/timeline, the record being replayed now, the " +
      "last replayed xact time, and pause_state.\n" +
      "- autovacuum_scores (PG19+ ONLY, absent below 19): `pg_stat_autovacuum_scores` -- per table, the " +
      "autovacuum score and its components (xid, mxid, vacuum, vacuum_insert, analyze), plus do_vacuum / " +
      "do_analyze / for_wraparound. Ordered by score DESC, limited by `autovacuumLimit`; system schemas are " +
      "excluded unless `includeSystem` is true.\n" +
      "`autovacuum_scores` is capped at `autovacuumLimit` (default 25, max 200); when the cap cut " +
      "rows, `truncated: true` is set -- raise `autovacuumLimit` to see the rest. " +
      "All bigint counters are decimal strings; times are milliseconds rounded to 2 decimals. A sub-query " +
      "that fails appends to `_warnings` and leaves its field null (checkpointer / recovery) or empty " +
      "(lock / autovacuum_scores).",
    annotations: {
      title: "Cluster statistics (checkpointer, locks, recovery, autovacuum scores)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      autovacuumLimit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .default(25)
        .describe("Max rows of autovacuum_scores (default 25, max 200). Ignored below PG19."),
      includeSystem: z
        .boolean()
        .default(false)
        .describe("If true, include pg_catalog / pg_toast tables in autovacuum_scores. Default false."),
    }),
    outputSchema: z.object({
      server_version_num: z
        .number()
        .describe("Echoed so a caller can tell WHY PG19-only keys are absent without another round-trip."),
      checkpointer: checkpointerOutput
        .nullable()
        .describe("pg_stat_checkpointer row. Null when the fetch failed -- check `_warnings`."),
      lock: z
        .array(lockOutput)
        .optional()
        .describe("PostgreSQL 19+ only, absent below that. pg_stat_lock rows, one per lock type."),
      recovery: recoveryOutput
        .nullable()
        .optional()
        .describe(
          "PostgreSQL 19+ only, absent below that. pg_stat_recovery row; null on a primary (the view has " +
            "no rows) or when the fetch failed -- check `_warnings`.",
        ),
      autovacuum_scores: z
        .array(autovacuumScoreOutput)
        .optional()
        .describe(
          "PostgreSQL 19+ only, absent below that. Tables ordered by autovacuum score DESC. Empty on a " +
            "failed fetch -- check `_warnings`.",
        ),
      truncated: truncatedField("`autovacuum_scores`", "`autovacuumLimit`"),
      _warnings: warningsField,
    }),
    handler: async (input: unknown) => {
      // Zod defaults re-applied for direct (non-MCP) callers, which bypass the
      // schema -- an omitted autovacuumLimit would bind undefined into LIMIT $1.
      const { autovacuumLimit = 25, includeSystem = false } = input as {
        autovacuumLimit?: number;
        includeSystem?: boolean;
      };

      const serverVersion = await getServerVersionNum();
      if (serverVersion < PG17) {
        // Same "too old" vs "could not tell" split as pg_io_stats: the probe
        // returns 0 on failure, and an agent needs to know whether to upgrade
        // or retry.
        const probeFailure = serverVersion === 0 ? getVersionProbeFailure() : undefined;
        if (probeFailure !== undefined) return { ok: false, error: formatPgError(probeFailure) };
        const detected =
          serverVersion > 0
            ? `this server reports server_version_num=${serverVersion}`
            : "this server's version could not be determined (the `server_version_num` probe " +
              "failed, so the oldest supported behaviour is assumed) -- retry once before " +
              "concluding the server is too old";
        return {
          ok: false,
          error:
            `pg_server_stats requires PostgreSQL 17 or newer: ${detected}. pg_stat_checkpointer was ` +
            "added in PostgreSQL 17; there is nothing to install. Use the checkpointer columns still in " +
            "pg_stat_bgwriter on older servers.",
        };
      }

      const isPg18 = serverVersion >= PG18;
      const isPg19 = serverVersion >= PG19;

      // num_done / slru_written are PG18 columns on pg_stat_checkpointer.
      const checkpointerExtra = isPg18
        ? `,
             num_done::text AS num_done,
             slru_written::text AS slru_written`
        : "";

      const avFilter = includeSystem ? "" : `WHERE ${userSchemaFilter("schemaname")}`;

      // Up to 4 queries on one connection -- see api.ts:withSharedClient.
      return withSharedClient(async (run) => {
        const [chkRes, lockRes, recRes, avRes] = await Promise.all([
          run<Record<string, unknown>>(
            `SELECT
               num_timed::text AS num_timed,
               num_requested::text AS num_requested,
               restartpoints_timed::text AS restartpoints_timed,
               restartpoints_req::text AS restartpoints_req,
               restartpoints_done::text AS restartpoints_done,
               round(write_time::numeric, 2)::float8 AS write_time,
               round(sync_time::numeric, 2)::float8 AS sync_time,
               buffers_written::text AS buffers_written,
               stats_reset::text AS stats_reset${checkpointerExtra}
             FROM pg_catalog.pg_stat_checkpointer`,
          ),
          // PG19-only views: not issued below 19 (42P01), and the key is
          // absent from the response rather than [] / null.
          isPg19
            ? run<Record<string, unknown>>(
                `SELECT
                   locktype,
                   waits::text AS waits,
                   round(wait_time::numeric, 2)::float8 AS wait_time,
                   fastpath_exceeded::text AS fastpath_exceeded,
                   stats_reset::text AS stats_reset
                 FROM pg_catalog.pg_stat_lock
                 ORDER BY locktype`,
              )
            : Promise.resolve(null),
          isPg19
            ? run<Record<string, unknown>>(
                `SELECT
                   promote_triggered,
                   last_replayed_read_lsn::text AS last_replayed_read_lsn,
                   last_replayed_end_lsn::text AS last_replayed_end_lsn,
                   last_replayed_tli,
                   replay_end_lsn::text AS replay_end_lsn,
                   replay_end_tli,
                   recovery_last_xact_time::text AS recovery_last_xact_time,
                   current_chunk_start_time::text AS current_chunk_start_time,
                   pause_state
                 FROM pg_catalog.pg_stat_recovery`,
              )
            : Promise.resolve(null),
          isPg19
            ? run<Record<string, unknown>>(
                `SELECT
                   schemaname AS schema,
                   relname AS "table",
                   score,
                   xid_score,
                   mxid_score,
                   vacuum_score,
                   vacuum_insert_score,
                   analyze_score,
                   do_vacuum,
                   do_analyze,
                   for_wraparound
                 FROM pg_catalog.pg_stat_autovacuum_scores
                 ${avFilter}
                 ORDER BY score DESC
                 LIMIT $1`,
                // limit + 1 so truncation is MEASURED, not guessed from the row count.
                [autovacuumLimit + 1],
              )
            : Promise.resolve(null),
        ]);

        const warnings: string[] = [];
        if (!chkRes.ok) warnings.push(`checkpointer fetch failed: ${chkRes.error}`);
        if (lockRes !== null && !lockRes.ok) warnings.push(`lock fetch failed: ${lockRes.error}`);
        if (recRes !== null && !recRes.ok) warnings.push(`recovery fetch failed: ${recRes.error}`);
        if (avRes !== null && !avRes.ok) warnings.push(`autovacuum_scores fetch failed: ${avRes.error}`);
        // autovacuum_scores was asked for autovacuumLimit + 1 rows; a longer
        // answer from a SUCCESSFUL fetch means the cap bit.
        const capped = capRows(avRes?.ok ? (avRes.data ?? []) : [], autovacuumLimit);
        const truncated = capped.truncated;
        const autovacuumScores = capped.rows;

        return {
          ok: true,
          data: {
            server_version_num: serverVersion,
            checkpointer: chkRes.ok ? (chkRes.data?.[0] ?? null) : null,
            // PG19-only keys spread in so they are ABSENT below 19 rather than
            // [] / null, which would read as "no waits / not in recovery".
            ...(isPg19
              ? {
                  lock: lockRes?.ok ? (lockRes.data ?? []) : [],
                  recovery: recRes?.ok ? (recRes.data?.[0] ?? null) : null,
                  autovacuum_scores: autovacuumScores,
                }
              : {}),
            ...(truncated ? { truncated: true } : {}),
            ...(warnings.length > 0 ? { _warnings: warnings } : {}),
          },
        };
      });
    },
  },
] as const;
