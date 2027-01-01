import { z } from "zod";
import { getServerVersionNum, PG17, PG18, PG19, withSharedClient } from "../api.js";
import { capRows, truncatedField, warningsField } from "./output.js";

/**
 * Live activity for maintenance operations in progress: one section per
 * `pg_stat_progress_*` view, plus a summary of what sessions are waiting on
 * right now (with the wait-event description from `pg_wait_events`, PG17+).
 *
 * Every bigint counter is selected as `::text` for the reason every other tool
 * here does (health.ts, stats.ts, io.ts): the explicit cast pins the wire type
 * so a long-running operation's counters stay lossless past 2^53.
 *
 * Version-gated columns are OPTIONAL in the schema and ABSENT from the SQL on
 * older servers -- naming a column a server does not have is a 42703 that
 * fails the whole section, and returning null would read as "measured, no
 * value" rather than "this server cannot report it". When the version probe
 * itself failed (server_version_num = 0), the handler selects only the
 * columns present on every supported server (the "assume oldest" contract).
 */

const nullableText = z.string().nullable();

const vacuumRowOutput = z.object({
  pid: z.number().describe("Backend PID running the VACUUM (autovacuum workers included)."),
  datname: nullableText.describe("Database the VACUUM runs in."),
  relid: nullableText.describe("OID of the relation being vacuumed, as text."),
  phase: nullableText.describe("Current vacuum phase, e.g. 'scanning heap' / 'vacuuming indexes'."),
  heap_blks_total: nullableText.describe("Total heap blocks in the relation (bigint as text)."),
  heap_blks_scanned: nullableText.describe("Heap blocks scanned so far (bigint as text)."),
  heap_blks_vacuumed: nullableText.describe("Heap blocks vacuumed so far (bigint as text)."),
  index_vacuum_count: nullableText.describe("Completed index vacuum cycles (bigint as text)."),
  max_dead_tuples: nullableText
    .optional()
    .describe("PostgreSQL 15-16 only, absent on 17+ (replaced by the byte counters below)."),
  num_dead_tuples: nullableText.optional().describe("PostgreSQL 15-16 only, absent on 17+."),
  max_dead_tuple_bytes: nullableText.optional().describe("PostgreSQL 17+ only, absent below that."),
  dead_tuple_bytes: nullableText.optional().describe("PostgreSQL 17+ only, absent below that."),
  num_dead_item_ids: nullableText.optional().describe("PostgreSQL 17+ only, absent below that."),
  indexes_total: nullableText.optional().describe("PostgreSQL 17+ only, absent below that."),
  indexes_processed: nullableText.optional().describe("PostgreSQL 17+ only, absent below that."),
  delay_time: z
    .number()
    .nullable()
    .optional()
    .describe("PostgreSQL 18+ only, absent below that. Milliseconds spent sleeping for cost-based vacuum delay."),
  mode: nullableText.optional().describe("PostgreSQL 19+ only, absent below that. Vacuum mode."),
  started_by: nullableText
    .optional()
    .describe("PostgreSQL 19+ only, absent below that. What started the vacuum (autovacuum / manual)."),
});

const analyzeRowOutput = z.object({
  pid: z.number().describe("Backend PID running the ANALYZE."),
  datname: nullableText,
  relid: nullableText.describe("OID of the relation being analyzed, as text."),
  phase: nullableText,
  sample_blks_total: nullableText.describe("Heap blocks to sample (bigint as text)."),
  sample_blks_scanned: nullableText.describe("Heap blocks sampled so far (bigint as text)."),
  ext_stats_total: nullableText.describe("Extended statistics objects to compute (bigint as text)."),
  ext_stats_computed: nullableText.describe("Extended statistics objects computed so far (bigint as text)."),
  child_tables_total: nullableText.describe("Child tables to process (bigint as text)."),
  child_tables_done: nullableText.describe("Child tables processed so far (bigint as text)."),
  current_child_table_relid: nullableText.describe("OID of the child table being processed now, as text."),
  delay_time: z.number().nullable().optional().describe("PostgreSQL 18+ only, absent below that."),
  started_by: nullableText.optional().describe("PostgreSQL 19+ only, absent below that."),
});

const createIndexRowOutput = z.object({
  pid: z.number().describe("Backend PID running CREATE INDEX / REINDEX."),
  datname: nullableText,
  relid: nullableText.describe("OID of the table the index is built on, as text."),
  index_relid: nullableText.describe("OID of the index being built (0 for a partition's own index), as text."),
  command: nullableText.describe("CREATE INDEX | REINDEX, or the raw command."),
  phase: nullableText,
  lockers_total: nullableText.describe("Lockers to wait for (bigint as text)."),
  lockers_done: nullableText.describe("Lockers already waited for (bigint as text)."),
  current_locker_pid: nullableText.describe("PID of the locker currently waited for (bigint as text)."),
  blocks_total: nullableText.describe("Total blocks to scan (bigint as text)."),
  blocks_done: nullableText.describe("Blocks scanned so far (bigint as text)."),
  tuples_total: nullableText.describe("Total tuples to index (bigint as text)."),
  tuples_done: nullableText.describe("Tuples indexed so far (bigint as text)."),
  partitions_total: nullableText.describe("Partitions to process (bigint as text)."),
  partitions_done: nullableText.describe("Partitions processed so far (bigint as text)."),
});

const clusterRowOutput = z.object({
  pid: z.number().describe("Backend PID running CLUSTER / REPACK / VACUUM FULL."),
  datname: nullableText,
  relid: nullableText.describe("OID of the relation being rewritten, as text."),
  command: nullableText.describe("CLUSTER | REPACK | VACUUM FULL."),
  phase: nullableText,
  cluster_index_relid: nullableText.describe("OID of the index being used, or 0, as text."),
  heap_tuples_scanned: nullableText,
  heap_tuples_written: nullableText,
  heap_blks_total: nullableText,
  heap_blks_scanned: nullableText,
  index_rebuild_count: nullableText,
});

const repackRowOutput = z.object({
  pid: z.number().describe("Backend PID running REPACK / CLUSTER / VACUUM FULL."),
  datname: nullableText,
  relid: nullableText.describe("OID of the relation being rewritten, as text."),
  command: nullableText.describe("CLUSTER | REPACK | VACUUM FULL."),
  phase: nullableText,
  repack_index_relid: nullableText.describe("OID of the index being rebuilt, as text."),
  heap_tuples_scanned: nullableText,
  heap_tuples_inserted: nullableText,
  heap_tuples_updated: nullableText,
  heap_tuples_deleted: nullableText,
  heap_blks_total: nullableText,
  heap_blks_scanned: nullableText,
  index_rebuild_count: nullableText,
});

const copyRowOutput = z.object({
  pid: z.number().describe("Backend PID running COPY."),
  datname: nullableText,
  relid: nullableText.describe("OID of the table being copied, or 0, as text."),
  command: nullableText.describe("COPY FROM | COPY TO."),
  type: nullableText.describe("file | program | pipe | callback."),
  bytes_processed: nullableText.describe("Bytes processed so far (bigint as text)."),
  bytes_total: nullableText.describe("Total bytes, when known (bigint as text)."),
  tuples_processed: nullableText.describe("Tuples processed so far (bigint as text)."),
  tuples_excluded: nullableText.describe("Tuples excluded by a WHERE clause (bigint as text)."),
  tuples_skipped: nullableText.optional().describe("PostgreSQL 17+ only, absent below that."),
});

const baseBackupRowOutput = z.object({
  pid: z.number().describe("WAL sender PID streaming the base backup."),
  phase: nullableText,
  backup_total: nullableText.describe("Total backup bytes, when known (bigint as text)."),
  backup_streamed: nullableText.describe("Backup bytes streamed so far (bigint as text)."),
  tablespaces_total: nullableText,
  tablespaces_streamed: nullableText,
  backup_type: nullableText.optional().describe("PostgreSQL 19+ only, absent below that."),
});

const waitRowOutput = z.object({
  wait_event_type: z.string().describe("Wait event type, verbatim as the server spells it (e.g. Lock, IO, LWLock)."),
  wait_event: z.string().describe("Wait event name, verbatim."),
  description: nullableText
    .optional()
    .describe(
      "PostgreSQL 17+ only, absent below that. Human-readable description from `pg_wait_events`; null " +
        "when the pair is not in that catalog (e.g. a name this server version does not describe).",
    ),
  sessions: z.string().describe("Sessions currently waiting on this event (bigint as text)."),
});

export const activityTools = [
  {
    name: "pg_activity",
    description:
      "What the server is doing right now: live progress of maintenance operations in flight, plus a " +
      "summary of what sessions are waiting on. Reads every `pg_stat_progress_*` view:\n" +
      "- progress.vacuum: VACUUM (autovacuum workers included) -- phase, heap blocks total / scanned / " +
      "vacuumed, index vacuum count, and the version-specific counters (PG15-16 `max_dead_tuples` / " +
      "`num_dead_tuples`; PG17+ `max_dead_tuple_bytes` / `dead_tuple_bytes` / `num_dead_item_ids` / " +
      "`indexes_total` / `indexes_processed`; PG18+ `delay_time`; PG19+ `mode` / `started_by`).\n" +
      "- progress.analyze: ANALYZE -- phase, sample blocks, extended statistics, child tables " +
      "(PG18+ `delay_time`, PG19+ `started_by`).\n" +
      "- progress.create_index: CREATE INDEX / REINDEX -- phase, lockers, blocks, tuples, partitions.\n" +
      "- progress.cluster: CLUSTER / REPACK / VACUUM FULL -- phase, command, tuples scanned/written, blocks.\n" +
      "- progress.repack: PostgreSQL 19+ ONLY, absent on older servers -- the PG19 REPACK progress view " +
      "(`pg_stat_progress_repack`) with inserted/updated/deleted tuple counts.\n" +
      "- progress.copy: COPY FROM / TO -- command, type, bytes and tuples processed, tuples excluded " +
      "(PG17+ `tuples_skipped`).\n" +
      "- progress.base_backup: base backup streaming -- phase, bytes streamed, tablespaces " +
      "(PG19+ `backup_type`).\n" +
      "Each progress section is one row per backend running that command RIGHT NOW, so an empty array " +
      "means nothing of that kind is running. All bigint counters are decimal strings. Version-gated " +
      "columns are ABSENT below the version that has them, never null.\n" +
      "- waits: sessions currently waiting, grouped by (`wait_event_type`, `wait_event`) with a `sessions` " +
      "count, busiest first, limited by `limit`. Idle sessions (`state = 'idle'` and `state LIKE " +
      "'idle in transaction%'`, which sit on Client/ClientRead) and background workers (state NULL, " +
      "e.g. Activity/IoWorkerMain) are excluded so the list is real waits, not the server's idle " +
      "baseline. Cluster-wide (like lock inspection: " +
      "a wait can belong to a session in another database). `wait_event_type` / `wait_event` are " +
      "passed through verbatim -- postgres renames some between majors (a buffer-pin wait is " +
      "'BufferPin' through PG18 and 'Buffer' from 19 on) -- and `description` comes from " +
      "`pg_wait_events` on PostgreSQL 17+ (the key is absent below 17). `waits` is capped at " +
      "`limit` (default 20, max 200); when the cap cut rows, `truncated: true` is set -- raise " +
      "`limit` to see the rest.\n" +
      "A sub-query that fails (progress views are public, but a hardened deployment can still refuse " +
      "one) appends to `_warnings` and leaves that section empty; the rest of the response still returns.",
    annotations: {
      title: "In-flight maintenance activity and wait summary",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .default(20)
        .describe("Max rows in the `waits` summary (default 20, max 200). Progress sections are not limited."),
    }),
    outputSchema: z.object({
      server_version_num: z
        .number()
        .describe("Echoed so a caller can tell WHY version-gated keys/columns are absent without another round-trip."),
      progress: z.object({
        vacuum: z.array(vacuumRowOutput).describe("Backends running VACUUM now; [] when none (or the fetch failed)."),
        analyze: z.array(analyzeRowOutput).describe("Backends running ANALYZE now; [] when none."),
        create_index: z
          .array(createIndexRowOutput)
          .describe("Backends running CREATE INDEX / REINDEX now; [] when none."),
        cluster: z
          .array(clusterRowOutput)
          .describe("Backends running CLUSTER / REPACK / VACUUM FULL now; [] when none."),
        repack: z
          .array(repackRowOutput)
          .optional()
          .describe("PostgreSQL 19+ only, absent below that. Backends in the PG19 REPACK progress view."),
        copy: z.array(copyRowOutput).describe("Backends running COPY now; [] when none."),
        base_backup: z.array(baseBackupRowOutput).describe("WAL senders streaming a base backup now; [] when none."),
      }),
      waits: z
        .array(waitRowOutput)
        .describe(
          "Sessions waiting right now, grouped by wait event and ordered by session count DESC. Idle " +
            "sessions (state 'idle' or 'idle in transaction...', waiting on ClientRead) and background " +
            "workers (state NULL) are excluded.",
        ),
      truncated: truncatedField("`waits`"),
      _warnings: warningsField,
    }),
    handler: async (input: unknown) => {
      // Zod default re-applied for direct (non-MCP) callers, which bypass the
      // schema -- an omitted limit would bind undefined into LIMIT $1.
      const { limit = 20 } = input as { limit?: number };

      // Probed BEFORE withSharedClient for the reason pg_io_stats / pg_advisor
      // give: the probe runs on its own pooled connection, so holding the
      // shared client across it would put this call at two concurrent
      // connections. 0 = unknown, which selects only the columns every
      // supported server has.
      const serverVersion = await getServerVersionNum();
      const known = serverVersion > 0;
      const isPg17 = serverVersion >= PG17;
      const isPg18 = serverVersion >= PG18;
      const isPg19 = serverVersion >= PG19;

      // vacuum: the dead-tuple counters were REPLACED in PG17 (tuples ->
      // bytes/items), so the two branches name disjoint columns. An unknown
      // version (0) picks neither: assuming the old names would 42703 on every
      // PG17+ server whose probe failed.
      const vacuumExtra = [
        known && !isPg17
          ? `max_dead_tuples::text AS max_dead_tuples,
             num_dead_tuples::text AS num_dead_tuples`
          : null,
        isPg17
          ? `max_dead_tuple_bytes::text AS max_dead_tuple_bytes,
             dead_tuple_bytes::text AS dead_tuple_bytes,
             num_dead_item_ids::text AS num_dead_item_ids,
             indexes_total::text AS indexes_total,
             indexes_processed::text AS indexes_processed`
          : null,
        isPg18 ? `round(delay_time::numeric, 2)::float8 AS delay_time` : null,
        isPg19 ? `mode, started_by` : null,
      ]
        .filter((frag): frag is string => frag !== null)
        .join(",\n");

      const analyzeExtra = [
        isPg18 ? `round(delay_time::numeric, 2)::float8 AS delay_time` : null,
        isPg19 ? `started_by` : null,
      ]
        .filter((frag): frag is string => frag !== null)
        .join(",\n");

      const copyExtra = isPg17 ? `,\n  tuples_skipped::text AS tuples_skipped` : "";
      const baseBackupExtra = isPg19 ? `,\n  backup_type` : "";

      // wait-event descriptions live in pg_wait_events (PG17+). Below 17 (or
      // when the version is unknown) there is no catalog to join, so the
      // description key is omitted from every row instead of returned as null.
      const waitsDescriptionCol = isPg17 ? `,\n  w.description AS description` : "";
      const waitsJoin = isPg17
        ? `\nFROM pg_catalog.pg_stat_activity a
LEFT JOIN pg_catalog.pg_wait_events w
  ON w.type = a.wait_event_type AND w.name = a.wait_event`
        : `\nFROM pg_catalog.pg_stat_activity a`;
      const waitsGroupBy = isPg17
        ? `a.wait_event_type, a.wait_event, w.description`
        : `a.wait_event_type, a.wait_event`;

      // Up to 8 queries on one connection -- see api.ts:withSharedClient.
      return withSharedClient(async (run) => {
        const [vacRes, anaRes, idxRes, cluRes, repRes, copyRes, bbRes, waitsRes] = await Promise.all([
          run<Record<string, unknown>>(
            `SELECT
               pid,
               datname,
               relid::text AS relid,
               phase,
               heap_blks_total::text AS heap_blks_total,
               heap_blks_scanned::text AS heap_blks_scanned,
               heap_blks_vacuumed::text AS heap_blks_vacuumed,
               index_vacuum_count::text AS index_vacuum_count${vacuumExtra ? `,\n${vacuumExtra}` : ""}
             FROM pg_catalog.pg_stat_progress_vacuum
             ORDER BY pid`,
          ),
          run<Record<string, unknown>>(
            `SELECT
               pid,
               datname,
               relid::text AS relid,
               phase,
               sample_blks_total::text AS sample_blks_total,
               sample_blks_scanned::text AS sample_blks_scanned,
               ext_stats_total::text AS ext_stats_total,
               ext_stats_computed::text AS ext_stats_computed,
               child_tables_total::text AS child_tables_total,
               child_tables_done::text AS child_tables_done,
               current_child_table_relid::text AS current_child_table_relid${analyzeExtra ? `,\n${analyzeExtra}` : ""}
             FROM pg_catalog.pg_stat_progress_analyze
             ORDER BY pid`,
          ),
          run<Record<string, unknown>>(
            `SELECT
               pid,
               datname,
               relid::text AS relid,
               index_relid::text AS index_relid,
               command,
               phase,
               lockers_total::text AS lockers_total,
               lockers_done::text AS lockers_done,
               current_locker_pid::text AS current_locker_pid,
               blocks_total::text AS blocks_total,
               blocks_done::text AS blocks_done,
               tuples_total::text AS tuples_total,
               tuples_done::text AS tuples_done,
               partitions_total::text AS partitions_total,
               partitions_done::text AS partitions_done
             FROM pg_catalog.pg_stat_progress_create_index
             ORDER BY pid`,
          ),
          run<Record<string, unknown>>(
            `SELECT
               pid,
               datname,
               relid::text AS relid,
               command,
               phase,
               cluster_index_relid::text AS cluster_index_relid,
               heap_tuples_scanned::text AS heap_tuples_scanned,
               heap_tuples_written::text AS heap_tuples_written,
               heap_blks_total::text AS heap_blks_total,
               heap_blks_scanned::text AS heap_blks_scanned,
               index_rebuild_count::text AS index_rebuild_count
             FROM pg_catalog.pg_stat_progress_cluster
             ORDER BY pid`,
          ),
          // pg_stat_progress_repack is PG19-only. Not issued below 19 rather
          // than issued-and-caught: naming it there is a 42P01, and the key is
          // absent from the response instead of [] so a caller cannot read an
          // old server as "nothing is repacking".
          isPg19
            ? run<Record<string, unknown>>(
                `SELECT
                   pid,
                   datname,
                   relid::text AS relid,
                   command,
                   phase,
                   repack_index_relid::text AS repack_index_relid,
                   heap_tuples_scanned::text AS heap_tuples_scanned,
                   heap_tuples_inserted::text AS heap_tuples_inserted,
                   heap_tuples_updated::text AS heap_tuples_updated,
                   heap_tuples_deleted::text AS heap_tuples_deleted,
                   heap_blks_total::text AS heap_blks_total,
                   heap_blks_scanned::text AS heap_blks_scanned,
                   index_rebuild_count::text AS index_rebuild_count
                 FROM pg_catalog.pg_stat_progress_repack
                 ORDER BY pid`,
              )
            : Promise.resolve(null),
          run<Record<string, unknown>>(
            `SELECT
               pid,
               datname,
               relid::text AS relid,
               command,
               type,
               bytes_processed::text AS bytes_processed,
               bytes_total::text AS bytes_total,
               tuples_processed::text AS tuples_processed,
               tuples_excluded::text AS tuples_excluded${copyExtra}
             FROM pg_catalog.pg_stat_progress_copy
             ORDER BY pid`,
          ),
          run<Record<string, unknown>>(
            `SELECT
               pid,
               phase,
               backup_total::text AS backup_total,
               backup_streamed::text AS backup_streamed,
               tablespaces_total::text AS tablespaces_total,
               tablespaces_streamed::text AS tablespaces_streamed${baseBackupExtra}
             FROM pg_catalog.pg_stat_progress_basebackup
             ORDER BY pid`,
          ),
          run<Record<string, unknown>>(
            `SELECT
               a.wait_event_type AS wait_event_type,
               a.wait_event AS wait_event,
               count(*)::text AS sessions${waitsDescriptionCol}${waitsJoin}
             WHERE a.wait_event_type IS NOT NULL
               AND a.wait_event IS NOT NULL
               AND a.state <> 'idle'
               AND a.state NOT LIKE 'idle in transaction%'
             GROUP BY ${waitsGroupBy}
             ORDER BY count(*) DESC, a.wait_event_type, a.wait_event
             LIMIT $1`,
            // limit + 1 so truncation is MEASURED, not guessed from the row count.
            [limit + 1],
          ),
        ]);

        // Independent checks, never an early return: losing one section must
        // not cost the caller the others.
        const warnings: string[] = [];
        const section = (res: { ok: boolean; data?: Record<string, unknown>[]; error?: string }, name: string) => {
          if (!res.ok) {
            warnings.push(`${name} fetch failed: ${res.error}`);
            return [];
          }
          return res.data ?? [];
        };
        const vacuum = section(vacRes, "vacuum");
        const analyze = section(anaRes, "analyze");
        const createIndex = section(idxRes, "create_index");
        const cluster = section(cluRes, "cluster");
        const copy = section(copyRes, "copy");
        const baseBackup = section(bbRes, "base_backup");
        // The waits query asked for limit + 1 rows; a longer answer (from a
        // SUCCESSFUL fetch) means the cap bit. section() always runs so a
        // FAILED fetch still records its warning.
        const waitsFetched = section(waitsRes, "waits");
        const cappedWaits = capRows(waitsFetched, limit);
        const waitsTruncated = cappedWaits.truncated;
        const waits = cappedWaits.rows;
        // The gated repack section is only reported when it was issued.
        let repack: Record<string, unknown>[] | undefined;
        if (repRes !== null) {
          repack = section(repRes, "repack");
        }

        return {
          ok: true,
          data: {
            server_version_num: serverVersion,
            progress: {
              vacuum,
              analyze,
              create_index: createIndex,
              cluster,
              // Absent below PG19 (see the comment at the query above).
              ...(repack !== undefined ? { repack } : {}),
              copy,
              base_backup: baseBackup,
            },
            waits,
            ...(waitsTruncated ? { truncated: true } : {}),
            ...(warnings.length > 0 ? { _warnings: warnings } : {}),
          },
        };
      });
    },
  },
] as const;
