import { z } from "zod";
import {
  acquireClient,
  type Checkout,
  formatPgError,
  getServerVersionNum,
  isWritesAllowed,
  PG18,
  PG19,
  runInternal,
  userSchemaFilter,
  withSharedClient,
} from "../api.js";
import { auditQuery } from "../audit.js";
import { capRows, rowsOutput, truncatedField, warningsField } from "./output.js";
import { identSchema } from "./params.js";

/**
 * Which of the two independent counters put a pg_advisor wraparound row over
 * the threshold. Non-optional on every wraparound row: a table listed purely
 * for multixact pressure needs a completely different remediation (find the
 * row-locking workload) than one listed for xid age (get a freeze VACUUM
 * through), and without this the operator cannot tell them apart from the
 * numbers alone.
 */
type WraparoundTrigger = "xid" | "multixact" | "both";
const wraparoundTriggerOutput = z
  .enum(["xid", "multixact", "both"])
  .describe("'xid' -> chase freezing/autovacuum; 'multixact' -> chase the lock-heavy workload burning members.");

/**
 * mxid_age / pct_of_multixact_freeze_max_age are nullable, unlike their xid
 * twins: rows whose minmxid is InvalidMultiXactId are excluded from the
 * multixact evaluation (see the guard in the query below) but still returned
 * when the xid side is dangerous. Null here means "no multixact horizon
 * recorded", and triggered_by will never be 'multixact'/'both' on such a row.
 *
 * pages / all_frozen_pages / frozen_page_fraction are PG18+ only, and OPTIONAL
 * rather than `number | null`: the columns are ABSENT from the row on older
 * servers, not null -- a caller seeing `frozen_page_fraction: null` would read
 * it as "no pages frozen" (an alarming, actionable value) rather than "this
 * server cannot report freeze coverage".
 */
type WraparoundTableRow = {
  schema: string;
  table: string;
  relkind: string;
  xid_age: number;
  freeze_max_age: number;
  pct_of_freeze_max_age: number | null;
  mxid_age: number | null;
  multixact_freeze_max_age: number;
  pct_of_multixact_freeze_max_age: number | null;
  triggered_by: WraparoundTrigger;
  pages?: number;
  all_frozen_pages?: number;
  frozen_page_fraction?: number | null;
};

/** Schema counterpart of {@link WraparoundTableRow}. */
const wraparoundTableRowOutput = z.object({
  schema: z.string(),
  table: z.string(),
  relkind: z.string().describe("Raw relkind: 'r' heap, 'm' materialized view, 't' TOAST -- the only three checked."),
  xid_age: z.number().describe("age(relfrozenxid)."),
  freeze_max_age: z
    .number()
    .describe("EFFECTIVE limit: the LOWER of the per-table storage parameter and the cluster GUC, as autovacuum uses."),
  pct_of_freeze_max_age: z.number().nullable().describe("At 1.0 autovacuum forces an anti-wraparound VACUUM."),
  mxid_age: z.number().nullable().describe("mxid_age(relminmxid). Null when no multixact was ever recorded."),
  multixact_freeze_max_age: z.number().describe("EFFECTIVE limit, resolved the same way as freeze_max_age."),
  pct_of_multixact_freeze_max_age: z.number().nullable(),
  triggered_by: wraparoundTriggerOutput,
  pages: z.number().optional().describe("PostgreSQL 18+ only, absent below that. relpages."),
  all_frozen_pages: z.number().optional().describe("PostgreSQL 18+ only, absent below that. relallfrozen."),
  frozen_page_fraction: z
    .number()
    .nullable()
    .optional()
    .describe("PostgreSQL 18+ only, absent below that. Null when relpages is 0, not when coverage is 0."),
});

type WraparoundDatabaseRow = {
  database: string;
  xid_age: number;
  mxid_age: number | null;
  pct_of_freeze_max_age: number | null;
  pct_of_multixact_freeze_max_age: number | null;
  triggered_by: WraparoundTrigger;
};

/** Schema counterpart of {@link WraparoundDatabaseRow}. */
const wraparoundDatabaseRowOutput = z.object({
  database: z.string().describe("Template databases included -- template0 ages like any other."),
  xid_age: z.number().describe("age(datfrozenxid)."),
  mxid_age: z.number().nullable().describe("mxid_age(datminmxid). Null when no multixact was ever recorded."),
  pct_of_freeze_max_age: z.number().nullable(),
  pct_of_multixact_freeze_max_age: z.number().nullable(),
  triggered_by: wraparoundTriggerOutput,
});

/**
 * One pg_advisor sequence_exhaustion finding. The fields after max_value are
 * optional in the schema only so the declared shape stays a superset of the
 * pre-0.15 one; the query always returns them, `owned_by` / `owned_by_type`
 * as null for a sequence no column owns.
 */
type SequenceExhaustionRow = {
  schema: string;
  sequence: string;
  last_value: string;
  max_value: string;
  increment_by?: string;
  limit_value?: string;
  limited_by?: "sequence" | "column";
  owned_by?: string | null;
  owned_by_type?: string | null;
  pct_used: number;
};

/**
 * What the sequence_exhaustion statement returns: the findings, plus exactly
 * one trailing `row_kind = 'skipped'` row whose only non-null column is
 * `skipped_unreadable`. Both discriminator columns are optional so a row
 * without them is still read as a finding.
 */
type SequenceQueryRow = SequenceExhaustionRow & {
  row_kind?: "finding" | "skipped";
  skipped_unreadable?: number | null;
};

/** Schema counterpart of {@link SequenceExhaustionRow}. */
const sequenceExhaustionRowOutput = z.object({
  schema: z.string(),
  sequence: z.string(),
  last_value: z.string().describe("Bigint as a decimal string."),
  max_value: z.string().describe("The sequence's own max_value. Bigint as a decimal string."),
  increment_by: z.string().optional().describe("Negative for a descending sequence. Bigint as a decimal string."),
  limit_value: z
    .string()
    .optional()
    .describe(
      "The bound pct_used is measured against: max_value (ascending) or min_value (descending), " +
        "narrowed to the owning column's type range when that is tighter.",
    ),
  limited_by: z
    .enum(["sequence", "column"])
    .optional()
    .describe("'column' when the owning column's type is the tighter bound."),
  owned_by: z
    .string()
    .nullable()
    .optional()
    .describe("schema.table.column the sequence is OWNED BY (SERIAL or IDENTITY), null if none."),
  owned_by_type: z.string().nullable().optional().describe("That column's type, e.g. 'integer'."),
  pct_used: z
    .number()
    .describe(
      "last_value / limit_value, rounded for display. The FILTER runs at full precision, so a " +
        "displayed 0.5000 can sit just above the threshold. Can exceed 1 when a bigint sequence " +
        "has already run past its integer column's range.",
    ),
});

/**
 * Splits the sequence_exhaustion statement's rows into the findings and the
 * unreadable-sequence count carried by its trailing summary row. A missing
 * summary row reads as 0 -- it is only absent when the statement did not run
 * as written, and the caller already warns on a failed fetch.
 */
function splitSequenceRows(rows: SequenceQueryRow[]): { findings: SequenceExhaustionRow[]; skipped: number } {
  const findings: SequenceExhaustionRow[] = [];
  let skipped = 0;
  for (const { row_kind, skipped_unreadable, ...row } of rows) {
    if (row_kind === "skipped") skipped = Number(skipped_unreadable ?? 0);
    else findings.push(row);
  }
  return { findings, skipped };
}

/**
 * Row shape shared by all three pg_table_bloat methods. `stats_reset` is PG19+
 * only and ABSENT rather than null below that: a caller seeing
 * `stats_reset: null` on a PG17 server would read it as "these counters have
 * never been reset" (a real and reassuring fact) when the truth is that the
 * server cannot say.
 */
type BloatRow = {
  schema: string;
  table: string;
  live_tuples: string;
  dead_tuples: string;
  dead_ratio: number;
  size_pretty: string;
  size_bytes: string;
  last_vacuum: string | null;
  last_autovacuum: string | null;
  last_analyze: string | null;
  stats_reset?: string | null;
};

/** Schema counterpart of {@link BloatRow}. */
const bloatRowOutput = z.object({
  schema: z.string(),
  table: z.string(),
  live_tuples: z.string().describe("Bigint as a decimal string."),
  dead_tuples: z.string().describe("Bigint as a decimal string."),
  dead_ratio: z.number().describe("dead / (live + dead), bounded [0, 1]. Rows with both counters at 0 are filtered."),
  size_pretty: z.string(),
  size_bytes: z.string(),
  last_vacuum: z.string().nullable(),
  last_autovacuum: z.string().nullable(),
  last_analyze: z.string().nullable(),
  stats_reset: z
    .string()
    .nullable()
    .optional()
    .describe(
      "PostgreSQL 19+ only, absent below that. When THIS relation's counters were last reset by " +
        "pg_stat_reset_single_table_counters() -- which zeroes the tuple counts AND clears every " +
        "last_* timestamp together. Null on PG19+ means never reset.",
    ),
});

export const adminTools = [
  {
    name: "pg_inspect_locks",
    description:
      "Show current lock contention: which sessions are blocked and who is blocking them. " +
      "Returns blocked PID, blocking PID, lock types, relation being contested, and the queries " +
      "involved. Use this first when a tool call hangs or the app feels stuck - it's the fastest " +
      "way to identify a long-held transaction holding a lock. " +
      "Row shape: one row per (blocked_pid, blocking_pid) pair. A session waiting on multiple " +
      "blockers appears on multiple rows -- group/deduplicate by `blocked_pid` if you want a " +
      "per-blocked-session count. " +
      "Scope: CLUSTER-WIDE, unlike `pg_health` active_queries, which is filtered to the database " +
      "in DATABASE_URL. Lock waits cross databases (a shared catalog, a long transaction in a " +
      "sibling database), so the blocker is not always somewhere this connection could see -- but " +
      "it does mean a row here may name a pid in another database entirely. `relation` is only " +
      "resolved for locks in the CURRENT database or on a cluster-shared catalog (pg_authid, " +
      "pg_database, ...); it is NULL for a lock held in another database, because a pg_class OID " +
      "is only meaningful within its own database. " +
      "A NULL `relation` has TWO unrelated causes, and `lock_type` is what tells them apart. " +
      "When the wait is ON a relation (`lock_type` relation / extend / page / tuple), NULL means " +
      "the lock is held in another database and cannot be named from here. When the wait is on " +
      "something else (`transactionid` / `virtualxid` / `advisory`), `relation` was only ever a " +
      "best-effort hint -- an alphabetical guess among the blocker's held write-intent locks, not " +
      "authoritative -- so NULL there means the guess found no candidate, and the blocker is very " +
      "likely LOCAL. Do not read that second case as 'somewhere else': use `blocking_pid` and " +
      "`blocking_query`, which are populated either way. Note also that pg_cancel_backend / " +
      "pg_terminate_backend signal by PID across the whole cluster, so even a genuinely " +
      "cross-database blocker is actionable via `pg_kill`. " +
      "Use the blocked/blocking query text to disambiguate which table is actually contested. " +
      "Results are capped at `limit` (default 50); when the cap cut rows, `truncated: true` is set -- " +
      "raise `limit` to see the rest. Returns `{rows, truncated?}` (`truncated` only when the cap cut rows).",
    annotations: {
      title: "Inspect blocking locks",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      limit: z.number().int().min(1).max(100).default(50).describe("Max blocked/blocker pairs (default 50)."),
    }),
    // The user / query / state columns are NULLABLE, unlike the equivalents in
    // pg_health.active_queries. Both read pg_stat_activity, but pg_health
    // filters on `state IS NOT NULL`, which drops exactly the rows postgres
    // withholds; this query has no such filter -- it must show every blocker,
    // including ones the calling role can neither own nor read. postgres
    // withholds those columns from a role lacking pg_read_all_stats / pg_monitor
    // membership, and leaves usename NULL for a background process such as an
    // autovacuum worker (a classic blocker). The recommended posture for this
    // server is a least-privileged role, so declaring these non-null would fail
    // the tool at the exact moment of contention it exists to diagnose.
    outputSchema: rowsOutput(
      z.object({
        blocked_pid: z.number(),
        blocked_user: z.string().nullable(),
        blocked_query: z.string().nullable(),
        blocked_duration_seconds: z.number().nullable().describe("Since query_start."),
        blocking_pid: z.number(),
        blocking_user: z.string().nullable(),
        blocking_query: z.string().nullable(),
        blocking_state: z.string().nullable(),
        blocking_duration_seconds: z.number().nullable(),
        relation: z
          .string()
          .nullable()
          .describe(
            "schema.table. NULL has two causes, told apart by `lock_type`: on a relation wait " +
              "(relation / extend / page / tuple) NULL means the lock is held in ANOTHER database and " +
              "cannot be named from here; on a transactionid / virtualxid / advisory wait this field " +
              "was only ever a best-effort GUESS among the blocker's held write-intent locks, so NULL " +
              "means the guess found nothing and the blocker is very likely LOCAL. Never authoritative " +
              "on the guess path -- disambiguate with the query text.",
          ),
        lock_type: z.string().describe("pg_locks.locktype: relation, transactionid, virtualxid, tuple, ..."),
      }),
    ).extend({ truncated: truncatedField("`rows`") }),
    handler: async (input: unknown) => {
      // Zod default re-applied for direct (non-MCP) callers, which bypass the
      // schema -- matches the precedent in pg_explain / pg_table_bloat.
      const { limit = 50 } = input as { limit?: number };
      // The user / query / state columns are `string | null`: see the note on
      // outputSchema above for why this query, unlike pg_health, can surface a
      // pg_stat_activity row whose restricted columns postgres withheld.
      const res = await runInternal<{
        blocked_pid: number;
        blocked_user: string | null;
        blocked_query: string | null;
        blocked_duration_seconds: number | null;
        blocking_pid: number;
        blocking_user: string | null;
        blocking_query: string | null;
        blocking_state: string | null;
        blocking_duration_seconds: number | null;
        relation: string | null;
        lock_type: string;
      }>(
        // Both durations are round()ed rather than cast to numeric(10, 2):
        // that cast raises 22003 at 10^8 seconds (3.2 years), and one such
        // blocker would cost the whole locks list (same fix as pg_health).
        `SELECT
           blocked.pid AS blocked_pid,
           blocked.usename AS blocked_user,
           blocked.query AS blocked_query,
           round(EXTRACT(EPOCH FROM (now() - blocked.query_start))::numeric, 2)::float8 AS blocked_duration_seconds,
           blocking.pid AS blocking_pid,
           blocking.usename AS blocking_user,
           blocking.query AS blocking_query,
           blocking.state AS blocking_state,
           round(EXTRACT(EPOCH FROM (now() - blocking.query_start))::numeric, 2)::float8 AS blocking_duration_seconds,
           -- Both branches below resolve a pg_class OID against the CURRENT
           -- database's catalog, but pg_locks is CLUSTER-WIDE: bl.relation can
           -- be an OID from a database this connection is not attached to, and
           -- pg_class OIDs are NOT unique across a cluster. CREATE DATABASE x
           -- TEMPLATE y is a physical copy that preserves them verbatim, and
           -- every database shares the initdb-created catalog OIDs -- so an
           -- unqualified lookup silently renders a lock held on ANOTHER
           -- database's public.orders as this database's public.orders. That is
           -- worse than no answer: it is indistinguishable from a real local
           -- lock, and an agent may then kill a backend or roll back a
           -- migration against the wrong database.
           --
           -- The 0 is required, not defensive. Locks on cluster-shared
           -- catalogs (pg_authid, pg_database, ...) report database = 0, and
           -- those OIDs DO resolve correctly from any database -- filtering
           -- them out would replace a correct name with NULL.
           CASE
             WHEN bl.relation IS NOT NULL
               THEN (SELECT n.nspname || '.' || c.relname
                     FROM pg_catalog.pg_class c
                     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                     WHERE c.oid = bl.relation
                       AND bl.database IN (0, (SELECT oid FROM pg_catalog.pg_database
                                                WHERE datname = current_database())))
             ELSE (
               -- transactionid / virtualxid waits have bl.relation = NULL
               -- because the wait is on the blocker's xid, not on a relation.
               -- The contested table is usually identifiable from the
               -- blocker's held write-intent locks: SELECT FOR UPDATE takes
               -- RowShareLock, UPDATE/INSERT/DELETE take RowExclusiveLock,
               -- migrations take stronger modes. Filter out the AccessShare
               -- locks (plain SELECT) the blocker also holds on every table
               -- they read from -- those aren't the contention source. If
               -- the blocker has touched multiple write-intent tables in
               -- their transaction, this is a best-effort hint, not a
               -- definitive answer; the blocked/blocking queries above let
               -- the caller disambiguate.
               SELECT n.nspname || '.' || c.relname
               FROM pg_catalog.pg_locks blocker_locks
               JOIN pg_catalog.pg_class c ON c.oid = blocker_locks.relation
               JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
               WHERE blocker_locks.pid = blocking.pid
                 AND blocker_locks.locktype = 'relation'
                 AND blocker_locks.granted
                 AND blocker_locks.database IN (0, (SELECT oid FROM pg_catalog.pg_database
                                                     WHERE datname = current_database()))
                 AND blocker_locks.mode IN (
                   'RowShareLock', 'RowExclusiveLock', 'ShareLock',
                   'ShareRowExclusiveLock', 'ShareUpdateExclusiveLock',
                   'ExclusiveLock', 'AccessExclusiveLock'
                 )
                 AND n.nspname NOT IN ('pg_catalog', 'information_schema')
               ORDER BY n.nspname, c.relname
               LIMIT 1
             )
           END AS relation,
           bl.locktype AS lock_type
         FROM pg_catalog.pg_locks bl
         JOIN pg_catalog.pg_stat_activity blocked ON blocked.pid = bl.pid
         -- DISTINCT, not a bare unnest: pg_blocking_pids() can repeat a PID
         -- (the PG docs say so for parallel query, where the leader and its
         -- workers' locks are reported under one PID), and the description
         -- promises one row per (blocked_pid, blocking_pid) pair.
         JOIN LATERAL (SELECT DISTINCT unnest(pg_blocking_pids(bl.pid))) AS bpid(pid) ON TRUE
         JOIN pg_catalog.pg_stat_activity blocking ON blocking.pid = bpid.pid
         WHERE NOT bl.granted
         ORDER BY blocked.query_start NULLS LAST
         LIMIT $1`,
        // limit + 1 so truncation is MEASURED, not guessed from the row count.
        [limit + 1],
      );
      if (!res.ok) return res;
      const capped = capRows(res.data ?? [], limit);
      return {
        ok: true,
        data: {
          rows: capped.rows,
          ...(capped.truncated ? { truncated: true } : {}),
        },
      };
    },
  },

  {
    name: "pg_list_roles",
    description:
      "List database roles (users and groups) with their login/superuser/createdb/createrole " +
      "attributes and DIRECT role memberships (`member_of`: the roles granted straight to it, " +
      "not memberships reached through those roles). Use this to answer 'who has access to " +
      "this database?' without needing to read `pg_authid` directly. " +
      "Results are capped at `limit` (default 200, max 1000), ordered by role name; when the cap " +
      "cut rows, `truncated: true` is set -- raise `limit` to see the rest. Returns `{rows, truncated?}` (`truncated` only when the cap cut rows).",
    annotations: {
      title: "List roles",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      includeSystem: z
        .boolean()
        .default(false)
        .describe("If true, include built-in `pg_*` roles (pg_read_all_data, pg_monitor, etc.)."),
      limit: z.number().int().min(1).max(1000).default(200).describe("Max roles to return (default 200, max 1000)."),
    }),
    outputSchema: rowsOutput(
      z.object({
        name: z.string(),
        can_login: z.boolean().describe("False for a group role."),
        superuser: z.boolean(),
        createdb: z.boolean(),
        createrole: z.boolean(),
        replication: z.boolean(),
        bypass_rls: z.boolean(),
        // COALESCEd to an empty array in SQL, so never null.
        member_of: z.array(z.string()).describe("Roles this one is a direct member of; empty when none."),
      }),
    ).extend({ truncated: truncatedField("`rows`") }),
    handler: async (input: unknown) => {
      // Zod defaults re-applied for direct callers -- see pg_inspect_locks above.
      const { includeSystem = false, limit = 200 } = input as { includeSystem?: boolean; limit?: number };
      // `starts_with` (pg 11+) is cleaner than LIKE for a literal-underscore
      // prefix match - LIKE requires escaping _ and the escape clause itself
      // needs careful backslash handling through JS -> SQL.
      const filter = includeSystem ? "" : "WHERE NOT starts_with(r.rolname, 'pg_')";
      const res = await runInternal<{
        name: string;
        can_login: boolean;
        superuser: boolean;
        createdb: boolean;
        createrole: boolean;
        replication: boolean;
        bypass_rls: boolean;
        member_of: string[];
      }>(
        // Cast member_of to text[] so node-pg parses it into a JS array.
        // Without the cast, it comes back as the postgres text form `{a,b}`.
        //
        // DISTINCT because PG16+ keeps one pg_auth_members row per GRANTOR
        // for a (roleid, member) pair: a role granted the same group by two
        // different grantors would otherwise list that group twice. The
        // ORDER BY has to repeat the DISTINCT expression exactly (the cast
        // included) or postgres rejects the aggregate.
        `SELECT
           r.rolname AS name,
           r.rolcanlogin AS can_login,
           r.rolsuper AS superuser,
           r.rolcreatedb AS createdb,
           r.rolcreaterole AS createrole,
           r.rolreplication AS replication,
           r.rolbypassrls AS bypass_rls,
           COALESCE(
             (SELECT array_agg(DISTINCT g.rolname::text ORDER BY g.rolname::text)
              FROM pg_catalog.pg_auth_members m
              JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
              WHERE m.member = r.oid),
             ARRAY[]::text[]
           ) AS member_of
         FROM pg_catalog.pg_roles r
         ${filter}
         ORDER BY r.rolname
         LIMIT $1`,
        // limit + 1 so truncation is MEASURED, not guessed from the row count.
        [limit + 1],
      );
      if (!res.ok) return res;
      const capped = capRows(res.data ?? [], limit);
      return {
        ok: true,
        data: {
          rows: capped.rows,
          ...(capped.truncated ? { truncated: true } : {}),
        },
      };
    },
  },

  {
    name: "pg_table_privileges",
    description:
      "Show which roles have which privileges (SELECT, INSERT, UPDATE, DELETE, TRUNCATE, " +
      "REFERENCES, TRIGGER) on a table or on every table in a schema. If `table` is omitted, " +
      "the result spans every table in `schema`, ordered by table then grantee. Use this to " +
      "answer 'who can write to this table?' or to audit schema-wide access before a migration. " +
      "Visibility caveat: backed by `information_schema.table_privileges`, which postgres filters " +
      "by what the calling role can see. A least-privileged role may not see grants involving " +
      "unrelated third-party roles. For a complete picture, run as a superuser -- membership of " +
      "`pg_read_all_data` does NOT widen this view. " +
      "Results are capped at `limit` (default 200, max 1000), ordered by table, grantee, then " +
      "privilege; when the cap cut rows, `truncated: true` is set -- raise `limit` to see the " +
      "rest. Returns `{rows, truncated?}` (`truncated` only when the cap cut rows).",
    annotations: {
      title: "Show table privileges",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      schema: identSchema.default("public").describe("Schema name (defaults to 'public')."),
      table: identSchema.optional().describe("Table name. Omit to list privileges for all tables in the schema."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .default(200)
        .describe("Max privilege rows to return (default 200, max 1000)."),
    }),
    outputSchema: rowsOutput(
      z.object({
        table: z.string(),
        grantee: z.string().describe("Role name, or PUBLIC."),
        privilege_type: z.string().describe("SELECT | INSERT | UPDATE | DELETE | TRUNCATE | REFERENCES | TRIGGER."),
        is_grantable: z.boolean().describe("True when the grantee may pass this privilege on (WITH GRANT OPTION)."),
      }),
    ).extend({ truncated: truncatedField("`rows`") }),
    handler: async (input: unknown) => {
      // Zod defaults re-applied for direct callers -- see pg_inspect_locks above.
      const { schema = "public", table, limit = 200 } = input as { schema?: string; table?: string; limit?: number };
      const tableFilter = table ? "AND table_name = $2" : "";
      // `limit` binds after the optional `table` placeholder: $2 when `table`
      // is omitted, $3 when it is supplied. Built from the params length so the
      // numbering always matches what is actually pushed below.
      const params: unknown[] = [schema];
      if (table) params.push(table);
      // limit + 1 so truncation is MEASURED, not guessed from the row count.
      params.push(limit + 1);
      const limitPlaceholder = `$${params.length}`;
      const res = await runInternal<{
        table: string;
        grantee: string;
        privilege_type: string;
        is_grantable: boolean;
      }>(
        `SELECT
           table_name AS "table",
           grantee,
           privilege_type,
           (is_grantable = 'YES') AS is_grantable
         FROM information_schema.table_privileges
         WHERE table_schema = $1
           ${tableFilter}
         ORDER BY table_name, grantee, privilege_type
         LIMIT ${limitPlaceholder}`,
        params,
      );
      if (!res.ok) return res;
      const capped = capRows(res.data ?? [], limit);
      return {
        ok: true,
        data: {
          rows: capped.rows,
          ...(capped.truncated ? { truncated: true } : {}),
        },
      };
    },
  },

  {
    name: "pg_kill",
    description:
      "Cancel a running query (SIGINT-equivalent) or terminate a backend connection (SIGTERM-" +
      "equivalent) by PID. Find the PID via `pg_health` active_queries or `pg_inspect_locks`. " +
      "Requires ALLOW_WRITES=1 since this changes database session state. The role in " +
      "DATABASE_URL must have permission - cancelling another user's query needs the " +
      "`pg_signal_backend` role or superuser. Note: `pg_signal_backend` does NOT cover " +
      "superuser-owned backends - only a superuser can signal another superuser's session. " +
      "Cancel is graceful; terminate is forceful. `signaled=true` means postgres SENT the " +
      "signal, not that the target stopped: a session that is idle (or idle in a transaction) " +
      "ignores a cancel, so re-check with `pg_health` and use `terminate` for an idle session. " +
      "`signaled=false` means postgres found no backend with that PID; the `note` field carries " +
      "its own warning (e.g. 'PID 123 is not a PostgreSQL backend process'). A permission " +
      "denial is NOT a `false`: postgres raises, so the call returns an error with SQLSTATE " +
      "42501 that says what the role lacks.",
    annotations: {
      title: "Cancel or terminate a backend",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: z.object({
      pid: z.number().int().min(1).describe("Backend PID to signal."),
      mode: z
        .enum(["cancel", "terminate"])
        .default("cancel")
        .describe("`cancel` aborts the current query; `terminate` closes the connection entirely."),
    }),
    // `signaled: false` is a SUCCESS response, not an error -- postgres returned
    // false rather than raising -- so this schema has to cover it. `note` is the
    // field that makes it actionable, carrying the WARNING postgres emitted
    // ("PID N is not a PostgreSQL backend process", or "could not send signal to
    // process N"). A permission denial never reaches this schema: postgres
    // raises 42501, and an error response carries no structured content.
    outputSchema: z.object({
      pid: z.number().describe("Echoed back from the request."),
      mode: z.enum(["cancel", "terminate"]).describe("Echoed back, after the safer 'cancel' default is applied."),
      signaled: z
        .boolean()
        .describe(
          "What pg_cancel_backend / pg_terminate_backend returned: true once the signal is SENT, not once it has taken effect.",
        ),
      note: z
        .string()
        .describe("On `signaled: false`, postgres's own warning explaining why -- act on this, not on the boolean."),
    }),
    handler: async (input: unknown) => {
      // Zod default re-applied for direct callers -- see pg_inspect_locks above.
      // Defaulting to the SAFER of the two modes ("cancel") is deliberate: an
      // omitted `mode` must never escalate to terminate.
      const { pid, mode = "cancel" } = input as { pid: number; mode?: "cancel" | "terminate" };
      if (!isWritesAllowed()) {
        return {
          ok: false,
          error:
            "pg_kill requires ALLOW_WRITES=1 because cancelling or terminating a backend changes " +
            "session state. Set ALLOW_WRITES=1 in the MCP server env.",
        };
      }
      const fn = mode === "terminate" ? "pg_terminate_backend" : "pg_cancel_backend";

      // pg_cancel_backend / pg_terminate_backend return false when there is no
      // such backend ("PID N is not a PostgreSQL backend process") or the
      // signal could not be delivered ("could not send signal to process N"),
      // and say which in a WARNING. node-pg delivers a WARNING on the same
      // `notice` event as a NOTICE, so listening there captures it for the
      // `note` field -- the boolean alone is not actionable for a confused
      // agent.
      //
      // A permission denial is NOT one of those cases. Postgres raises 42501
      // (signalfuncs.c, PostgreSQL 15 through 18; measured on 18), so it lands
      // in the catch below and the agent gets the message and the code. What
      // the role lacks is named in the errmsg on 15 and in an errdetail on 17
      // and 18; formatPgError passes on whichever is there. This comment and the tool
      // description said otherwise until #56: the string they quoted as a
      // NOTICE, "must be a member of the role whose query is being canceled
      // ...", is PostgreSQL 15's ERROR message.
      //
      // acquireClient(), not getPool().connect(): the raw client is needed for
      // the listener below, but a checked-out client with no `error` listener
      // ends the process if its socket dies mid-query (#57).
      //
      // The checkout sits INSIDE the audited call, as it does for agent SQL in
      // api.ts (#42): the statement is known before the connection is asked
      // for, so a pool that refuses one still leaves this statement's
      // `ok: false` line. With the checkout before the audit, a pg_kill
      // against an unreachable server wrote nothing.
      const sql = `SELECT ${fn}($1) AS signaled`;
      const params = [pid];
      const notices: string[] = [];
      const onNotice = (n: { message?: string }) => {
        if (n.message) notices.push(n.message);
      };
      let checkout: Checkout | undefined;
      try {
        // Audited in place, not through runInternal / withSharedClient: neither
        // hands back the client, and the NOTICE listener below has to sit on
        // the connection the signal runs on. Without this the one tool whose
        // whole purpose is to affect OTHER sessions left no line at all.
        //
        // source: "internal", deliberately. The field keeps one promise and it
        // runs one way: a `user` line is SQL an agent passed to pg_query /
        // pg_readonly / pg_explain. This text is composed here -- the agent
        // supplies only the pid, as a bound parameter -- so "user" would break
        // it. The converse was never promised: `internal` is neither "no agent
        // input" nor a severity grade -- the workload SQL an agent hands
        // pg_index_advisor is "internal" too. An operator looking for pg_kill
        // calls filters on `tool: "pg_kill"`, which is exact for this tool; a
        // kill an agent wrote as SQL is a `user` line under the tool it went
        // through. The pid goes in as a COUNT like every other parameter --
        // the trail logs no values, and a harmless one is not a reason to
        // start.
        const result = await auditQuery(
          { source: "internal", sql, paramCount: params.length },
          async () => {
            checkout = await acquireClient();
            checkout.client.on("notice", onNotice);
            return checkout.client.query<{ signaled: boolean }>(sql, params);
          },
          (r) => r.rowCount ?? r.rows.length,
        );
        const signaled = result.rows[0]?.signaled === true;
        const noticeText = notices.join(" ").trim();
        return {
          ok: true,
          data: {
            pid,
            mode,
            signaled,
            note: signaled
              ? `Sent ${mode === "terminate" ? "SIGTERM" : "SIGINT"} to backend ${pid}.`
              : noticeText
                ? `${noticeText} (Signal returned false for PID ${pid}.)`
                : `Signal returned false - postgres found no backend with PID ${pid} (it may already be gone).`,
          },
        };
      } catch (err) {
        return { ok: false, error: formatPgError(err) };
      } finally {
        if (checkout !== undefined) {
          checkout.client.off("notice", onNotice);
          checkout.release();
        }
      }
    },
  },

  {
    name: "pg_replication_status",
    description:
      "Replication overview: configured replication slots, connected replicas (from " +
      "`pg_stat_replication`), this server's own WAL receiver (from `pg_stat_wal_receiver`), and " +
      "current WAL position. Use on a primary to spot lagging or disconnected replicas; on a " +
      "streaming replica, `wal_receiver` shows the upstream connection (status, sender host/port, " +
      "last LSN the upstream reported, and how long since its last message). Returns empty arrays " +
      "and `wal_receiver: null` on a standalone (non-replicated) database rather than erroring. " +
      "`wal_receiver` is also null on a replica whose receiver is not running (e.g. one restoring " +
      "from a WAL archive only, or between reconnect attempts). " +
      "The `slots` and `replicas` lists are each capped at `limit` (default 200, max 1000); " +
      "when the cap cut rows from either list, `truncated: true` is set -- raise `limit` to see " +
      "the rest.",
    annotations: {
      title: "Replication status",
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
        .max(1000)
        .default(200)
        .describe("Max rows in each of the `slots` and `replicas` lists (default 200, max 1000)."),
    }),
    // `slots` and `replicas` stay non-nullable arrays because a failed
    // sub-query degrades to [] plus a `_warnings` entry, but `is_replica` goes
    // NULL rather than false when its probe fails -- `false` would claim "this
    // is a primary" on a question that was never answered.
    //
    // `state` / `sync_state` are nullable because pg_stat_replication hides
    // every walsender column but the pid from a role that neither owns the
    // walsender nor holds pg_read_all_stats. Declared non-null, one such row
    // failed output validation and cost the caller the slots and wal_position
    // that had been read fine.
    outputSchema: z.object({
      is_replica: z.boolean().nullable().describe("pg_is_in_recovery(). Null means the probe failed, NOT 'primary'."),
      wal_position: z
        .string()
        .nullable()
        .describe("Last received LSN on a replica, current LSN on a primary. Null when the probe failed."),
      slots: z
        .array(
          z.object({
            slot_name: z.string(),
            slot_type: z.string().describe("physical | logical."),
            active: z.boolean().describe("False means nothing is consuming the slot -- WAL piles up behind it."),
            restart_lsn: z.string().nullable(),
            confirmed_flush_lsn: z.string().nullable().describe("Logical slots only; null on a physical slot."),
            wal_status: z.string().nullable().describe("reserved | extended | unreserved | lost."),
            database: z.string().nullable().describe("Logical slots only; null on a physical slot."),
            plugin: z.string().nullable().describe("Logical slots only; null on a physical slot."),
          }),
        )
        .describe("Empty both on a standalone database and when the fetch failed -- check `_warnings`."),
      replicas: z.array(
        z.object({
          application_name: z.string(),
          client_addr: z.string().nullable().describe("Null for a replica connected over a unix socket."),
          state: z
            .string()
            .nullable()
            .describe("startup | catchup | streaming | backup | stopping. Null when the role lacks pg_read_all_stats."),
          sync_state: z
            .string()
            .nullable()
            .describe("async | potential | sync | quorum. Null when the role lacks pg_read_all_stats."),
          write_lag_seconds: z.number().nullable().describe("Null until the primary has measured a round trip."),
          flush_lag_seconds: z.number().nullable(),
          replay_lag_seconds: z.number().nullable(),
        }),
      ),
      // Every column but `pid` is nullable: pg_stat_wal_receiver shows a role
      // without pg_read_all_stats the pid and nothing else (walreceiver.c), and
      // the same declared-non-null trap as `replicas` above would then fail the
      // whole call. `conninfo` is deliberately not read -- it is the upstream
      // connection string, and only the password in it is obfuscated.
      wal_receiver: z
        .object({
          pid: z.number(),
          status: z
            .string()
            .nullable()
            .describe(
              "stopped | starting | streaming | waiting | restarting | stopping. Null when the role lacks pg_read_all_stats.",
            ),
          sender_host: z.string().nullable().describe("Upstream host (or socket directory) this replica streams from."),
          sender_port: z.number().nullable(),
          slot_name: z.string().nullable().describe("Replication slot on the upstream; null when none is used."),
          receive_start_lsn: z.string().nullable().describe("LSN the receiver started streaming at."),
          written_lsn: z.string().nullable().describe("Last LSN received and written to disk (not yet flushed)."),
          flushed_lsn: z.string().nullable().describe("Last LSN received and flushed to disk."),
          latest_end_lsn: z.string().nullable().describe("Last WAL position the upstream reported to this receiver."),
          latest_end_time: z.string().nullable().describe("When latest_end_lsn was reported."),
          last_msg_send_time: z.string().nullable().describe("Send time of the last message from the upstream."),
          last_msg_receipt_time: z.string().nullable().describe("Receipt time of the last message from the upstream."),
          last_msg_receipt_age_seconds: z
            .number()
            .nullable()
            .describe(
              "Seconds since the last message from the upstream arrived; a growing value means a stalled link.",
            ),
        })
        .nullable()
        .describe(
          "This server's WAL receiver (pg_stat_wal_receiver). Null on a primary or standalone server, on a replica " +
            "whose receiver is not running, and when the fetch failed -- check `_warnings`.",
        ),
      truncated: truncatedField("`slots` and/or `replicas`"),
      _warnings: warningsField,
    }),
    handler: async (input?: unknown) => {
      // Zod default re-applied for direct callers -- see pg_inspect_locks above.
      // `input` is optional and `?? {}` because this handler used to take no
      // arguments and existing callers still invoke it bare.
      const { limit = 200 } = (input ?? {}) as { limit?: number };
      // 4-way fanout sharing one connection -- see api.ts:withSharedClient.
      return withSharedClient(async (run) => {
        const [slotsRes, replicasRes, walRes, receiverRes] = await Promise.all([
          run<{
            slot_name: string;
            slot_type: string;
            active: boolean;
            restart_lsn: string | null;
            confirmed_flush_lsn: string | null;
            wal_status: string | null;
            database: string | null;
            plugin: string | null;
          }>(
            `SELECT
               slot_name, slot_type, active,
               restart_lsn::text AS restart_lsn,
               confirmed_flush_lsn::text AS confirmed_flush_lsn,
               wal_status, database, plugin
             FROM pg_catalog.pg_replication_slots
             ORDER BY slot_name
             LIMIT $1`,
            // limit + 1 so truncation is MEASURED, not guessed from the row count.
            [limit + 1],
          ),
          run<{
            application_name: string;
            client_addr: string | null;
            state: string | null;
            sync_state: string | null;
            write_lag_seconds: number | null;
            flush_lag_seconds: number | null;
            replay_lag_seconds: number | null;
          }>(
            // Lag columns are round()ed rather than cast to numeric(10, 2):
            // that cast raises 22003 at 10^8 seconds (3.2 years), and a single
            // stale standby would cost the whole replicas list.
            `SELECT
               application_name,
               client_addr::text AS client_addr,
               state,
               sync_state,
               round(EXTRACT(EPOCH FROM write_lag)::numeric, 2)::float8 AS write_lag_seconds,
               round(EXTRACT(EPOCH FROM flush_lag)::numeric, 2)::float8 AS flush_lag_seconds,
               round(EXTRACT(EPOCH FROM replay_lag)::numeric, 2)::float8 AS replay_lag_seconds
             FROM pg_catalog.pg_stat_replication
             ORDER BY application_name
             LIMIT $1`,
            // limit + 1 so truncation is MEASURED, not guessed from the row count.
            [limit + 1],
          ),
          run<{ is_in_recovery: boolean; wal_position: string | null }>(
            `SELECT
               pg_is_in_recovery() AS is_in_recovery,
               CASE
                 WHEN pg_is_in_recovery() THEN pg_last_wal_receive_lsn()::text
                 ELSE pg_current_wal_lsn()::text
               END AS wal_position`,
          ),
          // The view has zero rows unless a WAL receiver process is running,
          // so a primary or standalone server needs no version or recovery
          // gate here. Its column set has been stable since PG13 (which
          // split received_lsn into written_lsn / flushed_lsn), the floor
          // this server supports; measured unchanged on 19.0.
          run<{
            pid: number;
            status: string | null;
            sender_host: string | null;
            sender_port: number | null;
            slot_name: string | null;
            receive_start_lsn: string | null;
            written_lsn: string | null;
            flushed_lsn: string | null;
            latest_end_lsn: string | null;
            latest_end_time: string | null;
            last_msg_send_time: string | null;
            last_msg_receipt_time: string | null;
            last_msg_receipt_age_seconds: number | null;
          }>(
            `SELECT
               pid,
               status,
               sender_host,
               sender_port,
               slot_name,
               receive_start_lsn::text AS receive_start_lsn,
               written_lsn::text AS written_lsn,
               flushed_lsn::text AS flushed_lsn,
               latest_end_lsn::text AS latest_end_lsn,
               latest_end_time::text AS latest_end_time,
               last_msg_send_time::text AS last_msg_send_time,
               last_msg_receipt_time::text AS last_msg_receipt_time,
               round(EXTRACT(EPOCH FROM (now() - last_msg_receipt_time))::numeric, 2)::float8 AS last_msg_receipt_age_seconds
             FROM pg_catalog.pg_stat_wal_receiver`,
          ),
        ]);

        // Partial-failure surfacing matches pg_health / pg_describe_table /
        // pg_advisor: collect failed sub-queries in a top-level _warnings array
        // and return the readable portion of the response. Previously we
        // short-circuited on the first failure, which meant a permission-
        // restricted view (e.g. pg_replication_slots is superuser-only on some
        // managed providers) hid the still-readable parts.
        //
        // is_replica / wal_position go null (not false / null) when walRes
        // fails. `false` would falsely claim "this is a primary" when we
        // couldn't actually check.
        const warnings: string[] = [];
        if (!slotsRes.ok) warnings.push(`slots fetch failed: ${slotsRes.error}`);
        if (!replicasRes.ok) warnings.push(`replicas fetch failed: ${replicasRes.error}`);
        if (!walRes.ok) warnings.push(`wal_position fetch failed: ${walRes.error}`);
        // Both lists were fetched with limit + 1 rows; a longer answer means
        // the cap bit. One flag covers the response -- either list cut sets it.
        const slotsCapped = capRows(slotsRes.ok ? (slotsRes.data ?? []) : [], limit);
        const replicasCapped = capRows(replicasRes.ok ? (replicasRes.data ?? []) : [], limit);
        const truncated = slotsCapped.truncated || replicasCapped.truncated;
        // A NULL state is postgres redacting the row, not a replica without a
        // state: say so, or the nulls read as "nothing to report".
        const replicas = replicasCapped.rows;
        const redacted = replicas.filter((r) => r.state === null).length;
        if (redacted > 0) {
          warnings.push(
            `${redacted} replica row(s) have null state / sync_state / lag: the connecting role lacks pg_read_all_stats`,
          );
        }
        if (!receiverRes.ok) warnings.push(`wal_receiver fetch failed: ${receiverRes.error}`);
        const walReceiver = receiverRes.ok ? (receiverRes.data?.[0] ?? null) : null;
        // Same redaction as pg_stat_replication: a running receiver shows only
        // its pid to a role without pg_read_all_stats.
        if (walReceiver !== null && walReceiver.status === null) {
          warnings.push("wal_receiver has null status / sender / LSNs: the connecting role lacks pg_read_all_stats");
        }

        return {
          ok: true,
          data: {
            is_replica: walRes.ok ? (walRes.data?.[0]?.is_in_recovery ?? false) : null,
            wal_position: walRes.ok ? (walRes.data?.[0]?.wal_position ?? null) : null,
            slots: slotsCapped.rows,
            replicas,
            wal_receiver: walReceiver,
            ...(truncated ? { truncated: true } : {}),
            ...(warnings.length > 0 ? { _warnings: warnings } : {}),
          },
        };
      });
    },
  },

  {
    name: "pg_advisor",
    description:
      "Rolled-up DBA lint pass. One call returns four categories of findings:\n" +
      "- sequence_exhaustion: SERIAL / BIGSERIAL / IDENTITY sequences whose `last_value` is " +
      "above `seqExhaustionThreshold` of `limit_value`. The classic incident class. `limit_value` " +
      "is the bound the sequence is heading for -- `max_value` when ascending, `min_value` when " +
      "descending -- narrowed to the owning column's type when the sequence is OWNED BY a smallint " +
      "or integer column (a pre-PG10 SERIAL feeds an int4 column from a bigint sequence, which " +
      "overflows the column long before the sequence); `limited_by` says which one won. " +
      "Sequences the role cannot read (no SELECT or USAGE) have no readable `last_value`, so they " +
      "are counted in `_warnings` rather than silently treated as healthy.\n" +
      "- wraparound_risk: transaction-ID AND multixact wraparound pressure, the classic pageable " +
      "incident. `{autovacuum_freeze_max_age, autovacuum_multixact_freeze_max_age, databases[], " +
      "tables[]}`. Those two cluster GUCs are the divisors both lists are measured against (null " +
      "if unreadable). Multixact IDs are a SEPARATE 32-bit counter, consumed by row-level locking " +
      "(`SELECT ... FOR SHARE/UPDATE`, FK checks), so a lock-heavy workload can exhaust them while " +
      "relfrozenxid stays perfectly healthy -- both counters are checked here. `databases` rows: " +
      "`{database, xid_age (age(datfrozenxid)), mxid_age (mxid_age(datminmxid)), " +
      "pct_of_freeze_max_age, pct_of_multixact_freeze_max_age, triggered_by}` -- template databases " +
      "included, since template0 ages like any other and the cluster horizon is the minimum " +
      "across all of them. `tables` rows: `{schema, table, relkind, xid_age " +
      "(age(relfrozenxid)), freeze_max_age, pct_of_freeze_max_age, mxid_age (mxid_age(relminmxid)), " +
      "multixact_freeze_max_age, pct_of_multixact_freeze_max_age, triggered_by}`, where " +
      "`freeze_max_age` / `multixact_freeze_max_age` are the EFFECTIVE limits -- the LOWER of the " +
      "per-table `autovacuum_freeze_max_age` / `autovacuum_multixact_freeze_max_age` storage " +
      "parameter and the GUC, because autovacuum ignores a per-table value raised above the " +
      "cluster setting. A row is returned when EITHER ratio is at or above `wraparoundThreshold`, and " +
      "`triggered_by` ('xid' | 'multixact' | 'both') says which one did it: 'xid' means chase " +
      "freezing/autovacuum, 'multixact' means chase the lock-heavy workload burning members. " +
      "`mxid_age` and `pct_of_multixact_freeze_max_age` are null on rows whose minmxid is " +
      "InvalidMultiXactId (no multixact ever recorded); such rows can only be xid-triggered. At " +
      "pct_of_freeze_max_age 1.0 autovacuum forces an anti-wraparound VACUUM, and near 2.1 " +
      "billion xids (or 4.2 billion multixacts) the server stops accepting writes. " +
      "`tables` deliberately includes " +
      "pg_catalog and pg_toast relations -- the culprit is more often a TOAST table or a system " +
      "catalog than a user table. On PG18+ table rows also carry `pages` / `all_frozen_pages` / " +
      "`frozen_page_fraction` from `pg_class.relallfrozen` (visibility-map freeze coverage); " +
      "those three keys are ABSENT on older servers rather than null.\n" +
      "- tables_without_primary_key: user tables (plain and partitioned) with no PK defined. Bloat " +
      "candidates and a sign of design drift; some replication setups also need PKs. " +
      "Partitions are not listed separately -- a partitioned table is reported once, as the parent. " +
      "Foreign tables are excluded -- PostgreSQL forbids declaring PKs on foreign tables.\n" +
      "- public_tables_without_rls: tables in `public` (or any schema in `rlsSchemas`) with " +
      "row-level security disabled. Useful as a security baseline check.\n" +
      "Every capped list (`sequence_exhaustion`, `wraparound_risk.databases`, " +
      "`wraparound_risk.tables`, `tables_without_primary_key`, `public_tables_without_rls`) is " +
      "capped at `limit` (default 50); when the cap cut rows from any of them, `truncated: true` " +
      "is set -- raise `limit` to see the rest.\n" +
      "Any category whose query fails (permission-gated catalogs on managed providers) appends to " +
      "`_warnings` and returns empty; the other categories still return.\n" +
      "Use this as the 'what should I be looking at?' starting point, then drill into " +
      "`pg_unused_indexes`, `pg_table_bloat`, `pg_seq_scan_tables` for the perf side.",
    annotations: {
      title: "Database advisor (DBA lints)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      seqExhaustionThreshold: z
        .number()
        .min(0)
        .max(1)
        .default(0.5)
        .describe("Minimum used-fraction (last_value / limit_value) to flag a sequence (default 0.5 = 50%)."),
      wraparoundThreshold: z
        .number()
        .min(0)
        .max(1)
        .default(0.5)
        .describe(
          "Minimum used-fraction to flag a database or table for wraparound risk (default 0.5 = " +
            "50%). Applied to BOTH ratios -- age(frozenxid) / autovacuum_freeze_max_age and " +
            "mxid_age(minmxid) / autovacuum_multixact_freeze_max_age -- and a row is flagged if " +
            "either one clears it. 1.0 is where autovacuum starts forcing anti-wraparound VACUUMs.",
        ),
      rlsSchemas: z
        .array(identSchema)
        .default(["public"])
        .describe("Schemas where RLS-missing should be flagged. Defaults to ['public']."),
      limit: z.number().int().min(1).max(500).default(50).describe("Max rows per category (default 50)."),
    }),
    // Every category stays a required array: a failed sub-query degrades to []
    // plus a `_warnings` entry rather than dropping the key. The two GUC
    // divisors are the exception -- they are `?? null` on purpose, because a
    // caller reading an empty `databases` list has no way to tell "nothing above
    // the threshold" from "the divisor was never readable" without them.
    outputSchema: z.object({
      sequence_exhaustion: z.array(sequenceExhaustionRowOutput),
      wraparound_risk: z.object({
        autovacuum_freeze_max_age: z.number().nullable().describe("Cluster GUC; the divisor for the xid ratios."),
        autovacuum_multixact_freeze_max_age: z
          .number()
          .nullable()
          .describe("Cluster GUC; the divisor for the multixact ratios."),
        databases: z.array(wraparoundDatabaseRowOutput),
        tables: z
          .array(wraparoundTableRowOutput)
          .describe("Deliberately includes pg_catalog and pg_toast -- the culprit is usually one of those."),
      }),
      tables_without_primary_key: z
        .array(z.object({ schema: z.string(), table: z.string() }))
        .describe(
          "Plain and partitioned tables only; foreign tables cannot have a PK and are excluded. " +
            "Partitions are reported through their parent, never as their own rows.",
        ),
      public_tables_without_rls: z.array(z.object({ schema: z.string(), table: z.string() })),
      truncated: truncatedField("any of the capped lists"),
      _warnings: warningsField,
    }),
    handler: async (input: unknown) => {
      // Zod defaults re-applied for direct callers -- see pg_inspect_locks
      // above. `rlsSchemas` is the load-bearing one: undefined bound into
      // `n.nspname = ANY($1)` errors at bind time rather than defaulting.
      const {
        seqExhaustionThreshold = 0.5,
        wraparoundThreshold = 0.5,
        rlsSchemas = ["public"],
        limit = 50,
      } = input as {
        seqExhaustionThreshold?: number;
        wraparoundThreshold?: number;
        rlsSchemas?: string[];
        limit?: number;
      };

      // `pg_class.relallfrozen` (visibility-map freeze coverage) was added in
      // PG18. Naming it on PG15-17 fails the whole wraparound_risk.tables
      // sub-query with 42703 undefined_column, losing the age() numbers that
      // DO exist there -- so the column list is built from the server version
      // rather than selected unconditionally. getServerVersionNum returns 0
      // when the probe fails, which falls through to the pre-PG18 shape: a
      // slightly poorer answer instead of a broken one.
      //
      // Probed BEFORE withSharedClient, not inside it: the probe runs on its
      // own pooled connection, so holding the shared client across it would
      // put this one tool call at two concurrent connections out of a default
      // pool of five. Sequentially it is one at a time, and the result is
      // process-cached after the first success.
      const versionNum = await getServerVersionNum();
      const frozenCoverageCols =
        versionNum >= PG18
          ? `,
               c.relpages AS pages,
               c.relallfrozen AS all_frozen_pages,
               (c.relallfrozen::numeric / NULLIF(c.relpages, 0))::numeric(6, 4)::float8 AS frozen_page_fraction`
          : "";

      // WraparoundTrigger / WraparoundTableRow / WraparoundDatabaseRow live at
      // module scope beside the Zod schemas that mirror them -- keeping the two
      // adjacent is what stops the row type and the declared outputSchema from
      // drifting apart.

      // 6-way fanout sharing one connection -- see api.ts:withSharedClient.
      return withSharedClient(async (run) => {
        const [seqRes, wrapGucRes, wrapDbRes, wrapTblRes, noPkRes, rlsRes] = await Promise.all([
          run<SequenceQueryRow>(
            // pg_sequences was added in PG10. Its last_value is NULL on a
            // never-touched sequence (nothing to report yet) AND on one the
            // role lacks SELECT/USAGE on -- the second is not "healthy", it is
            // "could not look", so those are counted (see the `skipped` row
            // below) rather than dropped in silence. A role scoped to specific
            // tables, which the README recommends, hits this on every sequence
            // it was not granted.
            //
            // limit_value is the bound the sequence is actually heading for:
            // max_value when ascending, min_value when descending (the default
            // descending sequence has max_value -1, which the old `max_value >
            // 0` filter dropped outright). When the sequence is OWNED BY a
            // column -- pg_depend deptype 'a' for SERIAL / OWNED BY, 'i' for
            // IDENTITY -- the column's int2/int4 range narrows it: a pre-PG10
            // SERIAL feeds an int4 column from a bigint sequence, and the
            // incident is the column overflowing at 2^31 while the sequence
            // reads as 0.0000% used. One level of domain is unwrapped through
            // typbasetype; int8 and non-integer owners leave the sequence bound
            // alone. The ratio's sign check keeps the measure meaningful: a
            // descending sequence bounded at a POSITIVE min_value (or an
            // ascending one at a negative max) has no last_value / bound
            // reading, and is left out as before. That check does NOT guard
            // the divisions -- PostgreSQL may evaluate the WHERE conjuncts in
            // any order -- so both divide by NULLIF(limit_value, 0): a bound of
            // 0 (MINVALUE 0 countdown, MAXVALUE 0 ascending) would otherwise
            // raise division by zero and fail the whole category.
            //
            // Divide in `numeric`, not `float8`: BIGINT sequences past 2^53 lose
            // precision in float8, and the danger zone (>= threshold) is exactly
            // where the reported pct_used must stay accurate.
            // Filter vs display precision differ on purpose: the WHERE clause
            // tests the full-precision ratio while the SELECT rounds pct_used
            // to 4 places for display. So a displayed 0.5000 may correspond
            // to a true ratio slightly above the threshold -- the filter is
            // correct, the display is rounded. round(), not numeric(6, 4): a
            // bigint sequence already past its smallint column's range reads
            // as a ratio in the hundreds of thousands, which would overflow a
            // 6-digit numeric and fail the whole category.
            //
            // The skipped count rides in the SAME statement as one trailing
            // `row_kind = 'skipped'` row (UNION ALL, so it is there even when
            // nothing is flagged -- the case it exists for) instead of costing
            // the fanout a seventh round trip on the shared connection.
            `WITH seq AS (
               SELECT
                 s.schemaname,
                 s.sequencename,
                 s.last_value,
                 s.max_value,
                 s.increment_by,
                 has_sequence_privilege(c.oid, 'SELECT,USAGE') AS readable,
                 CASE WHEN s.increment_by > 0
                   THEN LEAST(s.max_value,
                              CASE o.typ WHEN 'int2'::regtype THEN 32767 WHEN 'int4'::regtype THEN 2147483647 END)
                   ELSE GREATEST(s.min_value,
                                 CASE o.typ WHEN 'int2'::regtype THEN -32768 WHEN 'int4'::regtype THEN -2147483648 END)
                 END AS limit_value,
                 CASE WHEN s.increment_by > 0 THEN s.max_value ELSE s.min_value END AS seq_bound,
                 o.owned_by,
                 o.owned_by_type
               FROM pg_catalog.pg_sequences s
               JOIN pg_catalog.pg_namespace n ON n.nspname = s.schemaname
               JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = s.sequencename
               LEFT JOIN LATERAL (
                 SELECT
                   format('%I.%I.%I', rn.nspname, r.relname, a.attname) AS owned_by,
                   format_type(a.atttypid, a.atttypmod) AS owned_by_type,
                   CASE WHEN t.typtype = 'd' THEN t.typbasetype ELSE t.oid END AS typ
                 FROM pg_catalog.pg_depend d
                 JOIN pg_catalog.pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
                 JOIN pg_catalog.pg_class r ON r.oid = a.attrelid
                 JOIN pg_catalog.pg_namespace rn ON rn.oid = r.relnamespace
                 JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
                 WHERE d.classid = 'pg_catalog.pg_class'::regclass
                   AND d.objid = c.oid
                   AND d.refclassid = 'pg_catalog.pg_class'::regclass
                   AND d.refobjsubid > 0
                   AND d.deptype IN ('a', 'i')
                 LIMIT 1
               ) o ON true
             ),
             flagged AS (
               SELECT
                 schemaname AS schema,
                 sequencename AS sequence,
                 last_value::text AS last_value,
                 max_value::text AS max_value,
                 increment_by::text AS increment_by,
                 limit_value::text AS limit_value,
                 CASE WHEN limit_value = seq_bound THEN 'sequence' ELSE 'column' END AS limited_by,
                 owned_by,
                 owned_by_type,
                 round(last_value::numeric / NULLIF(limit_value, 0)::numeric, 4)::float8 AS pct_used
               FROM seq
               WHERE last_value IS NOT NULL
                 AND sign(limit_value) = sign(increment_by)
                 AND (last_value::numeric / NULLIF(limit_value, 0)::numeric) >= $1
               ORDER BY pct_used DESC NULLS LAST
               LIMIT $2
             )
             SELECT 'finding' AS row_kind, f.*, NULL::int AS skipped_unreadable FROM flagged f
             UNION ALL
             SELECT 'skipped', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
                    (SELECT count(*)::int FROM seq WHERE NOT readable)
             ORDER BY row_kind, pct_used DESC NULLS LAST`,
            // limit + 1 so truncation is MEASURED, not guessed from the row count.
            [seqExhaustionThreshold, limit + 1],
          ),
          run<{ autovacuum_freeze_max_age: number; autovacuum_multixact_freeze_max_age: number }>(
            // Fetched as its own row rather than repeated on every finding:
            // both wraparound lists are threshold-filtered, so on a healthy
            // cluster they are empty and a per-row copy of the GUC would leave
            // the category with no scale at all. The caller needs the divisor
            // to interpret an empty result as "nothing above the threshold"
            // rather than "could not measure".
            //
            // Both GUCs come back in ONE row, not two sub-queries: they are
            // the two divisors for the same category, and splitting them would
            // add a seventh round trip to the fanout for a second scalar that
            // fails or succeeds under exactly the same conditions as the first.
            // autovacuum_multixact_freeze_max_age exists as far back as PG9.3,
            // so unlike relallfrozen below it needs no version gate.
            `SELECT
               current_setting('autovacuum_freeze_max_age')::int AS autovacuum_freeze_max_age,
               current_setting('autovacuum_multixact_freeze_max_age')::int AS autovacuum_multixact_freeze_max_age`,
          ),
          run<WraparoundDatabaseRow>(
            // Template databases are deliberately NOT excluded. template0 has
            // datallowconn = false and so is never autovacuumed through the
            // normal path, but its datfrozenxid ages exactly like any other
            // database and the cluster-wide wraparound horizon is the MINIMUM
            // across all of pg_database. Filtering templates out is how a
            // wraparound incident hides from the check that was meant to catch
            // it.
            //
            // numeric(10, 4), not numeric(6, 4): this ratio is not bounded
            // by 1. age() tops out near 2.1e9 and
            // autovacuum_freeze_max_age can legally be set as low as 1e5, so a
            // ratio of ~21000 is reachable and would overflow a 6-digit
            // numeric -- turning a wraparound alarm into a numeric field
            // overflow error at the exact moment it matters. The multixact
            // ratio fits the same width: mxid_age tops out near 4.3e9 and the
            // GUC's floor is 10000, so ~430000 is the worst case.
            //
            // datminmxid is tracked SEPARATELY from datfrozenxid, and a
            // database can hit autovacuum_multixact_freeze_max_age with a
            // perfectly healthy relfrozenxid -- multixacts are burned by
            // row-level locking (SELECT ... FOR SHARE/UPDATE, FK checks), not
            // by transaction volume. Checking only the xid side reports a
            // lock-heavy cluster as clean right up to the multixact shutdown.
            //
            // The InvalidMultiXactId guard is `<> '0'::xid` because
            // pg_database.datminmxid is catalog-typed `xid` even though it
            // holds a MultiXactId -- there is no `mxid` type to cast to, and
            // mxid_age('0'::xid) would report a ~4.2-billion age for a
            // database that has simply never recorded a multixact. It yields
            // NULL rather than dropping the row: a NULL ratio can never
            // satisfy `>= $1`, so the row is still returned (and correctly
            // labelled 'xid') when its xid age is what is dangerous.
            //
            // ORDER BY is the GREATER of the two ratios, not age(datfrozenxid):
            // with the filter now an OR, ordering by the xid age alone would
            // sort a multixact-critical database near the bottom and let LIMIT
            // cut the only row that mattered. triggered_by is computed from
            // the same full-precision ratios the WHERE uses (not the rounded
            // pct_* columns), so the label can never disagree with the reason
            // the row came back.
            `SELECT
               d.datname AS database,
               age(d.datfrozenxid) AS xid_age,
               mx.mxid_age AS mxid_age,
               r.xid_ratio::numeric(10, 4)::float8 AS pct_of_freeze_max_age,
               r.mxid_ratio::numeric(10, 4)::float8 AS pct_of_multixact_freeze_max_age,
               CASE
                 WHEN r.xid_ratio >= $1 AND r.mxid_ratio >= $1 THEN 'both'
                 WHEN r.mxid_ratio >= $1 THEN 'multixact'
                 ELSE 'xid'
               END AS triggered_by
             FROM pg_catalog.pg_database d
             CROSS JOIN LATERAL (
               SELECT CASE WHEN d.datminmxid <> '0'::xid THEN mxid_age(d.datminmxid) END AS mxid_age
             ) mx
             CROSS JOIN LATERAL (
               SELECT
                 (age(d.datfrozenxid)::numeric
                    / NULLIF(current_setting('autovacuum_freeze_max_age')::numeric, 0)) AS xid_ratio,
                 (mx.mxid_age::numeric
                    / NULLIF(current_setting('autovacuum_multixact_freeze_max_age')::numeric, 0)) AS mxid_ratio
             ) r
             WHERE r.xid_ratio >= $1 OR r.mxid_ratio >= $1
             ORDER BY GREATEST(r.xid_ratio, r.mxid_ratio) DESC
             LIMIT $2`,
            // limit + 1 so truncation is MEASURED, not guessed from the row count.
            [wraparoundThreshold, limit + 1],
          ),
          run<WraparoundTableRow>(
            // Deliberately unfiltered by schema, unlike every other category
            // in this tool: an anti-wraparound emergency is usually driven by
            // a TOAST table (pg_toast.*) or a system catalog, and a check that
            // only looked at user tables would report "nothing wrong" while
            // the cluster approached a forced shutdown.
            //
            // relkind is restricted to relations that actually carry a
            // frozen-xid horizon: heap ('r'), materialized view ('m'), TOAST
            // ('t'). Everything else -- views, indexes, partitioned parents
            // ('p'), sequences -- stores InvalidTransactionId (0) in
            // relfrozenxid, and age('0'::xid) is a meaningless ~2.1-billion
            // number that would flood this list with false positives. The
            // explicit `relfrozenxid <> '0'::xid` guard catches the same case
            // for any relkind that stops carrying a horizon in a future major.
            //
            // freeze_max_age resolves the per-table storage parameter
            // (`ALTER TABLE ... SET (autovacuum_freeze_max_age = ...)`) and
            // takes the LOWER of it and the cluster GUC, which is what
            // autovacuum does: it computes Min(reloption, GUC), so a per-table
            // value can only bring the forced VACUUM forward. Without the
            // reloption, a table with a LOWERED override reads as safe when
            // autovacuum is already forcing freezes on it. Without the LEAST,
            // a RAISED override (the reloption accepts up to 2 billion)
            // divides the age by a limit autovacuum ignores, and a table about
            // to be force-vacuumed drops below the threshold.
            // pg_options_to_table is strict, so a NULL reloptions yields zero
            // rows and the scalar subquery returns NULL, which LEAST skips,
            // leaving the GUC. multixact_freeze_max_age resolves the same way from the
            // separate `autovacuum_multixact_freeze_max_age` storage parameter
            // -- a table with a lowered multixact override is already being
            // force-vacuumed while it still reads as safe against the cluster
            // default.
            //
            // relminmxid is the multixact twin of relfrozenxid and moves
            // independently of it: row-level locks (SELECT ... FOR
            // SHARE/UPDATE, FK checks) burn multixact IDs without consuming
            // xids, so a lock-heavy table can be at 90% of
            // autovacuum_multixact_freeze_max_age with an age(relfrozenxid) of
            // nearly zero. Filtering on the xid ratio alone reports that table
            // as clean.
            //
            // The InvalidMultiXactId guard mirrors the relfrozenxid one as
            // `<> '0'::xid` -- relminmxid is catalog-typed `xid` even though
            // it holds a MultiXactId, so there is no separate type to cast to,
            // and mxid_age('0'::xid) would return a meaningless ~4.2-billion
            // age for any relation that has never recorded a multixact. It is
            // expressed as a CASE yielding NULL, NOT as another AND in the
            // WHERE: dropping those rows outright would also drop rows whose
            // relfrozenxid IS dangerous. A NULL ratio cannot satisfy `>= $1`,
            // so such a row can only ever be xid-triggered.
            //
            // ORDER BY is the GREATER of the two ratios rather than
            // age(relfrozenxid): now that the filter is an OR, ordering on the
            // xid age would push a multixact-critical TOAST table below the
            // LIMIT cut and hide the exact row the operator was paged for.
            // triggered_by is computed from the same full-precision ratios as
            // the WHERE (not the rounded pct_* columns), so it can never
            // disagree with why the row was returned.
            `SELECT
               n.nspname AS schema,
               c.relname AS "table",
               c.relkind AS relkind,
               age(c.relfrozenxid) AS xid_age,
               fma.freeze_max_age AS freeze_max_age,
               r.xid_ratio::numeric(10, 4)::float8 AS pct_of_freeze_max_age,
               fma.mxid_age AS mxid_age,
               fma.multixact_freeze_max_age AS multixact_freeze_max_age,
               r.mxid_ratio::numeric(10, 4)::float8 AS pct_of_multixact_freeze_max_age,
               CASE
                 WHEN r.xid_ratio >= $1 AND r.mxid_ratio >= $1 THEN 'both'
                 WHEN r.mxid_ratio >= $1 THEN 'multixact'
                 ELSE 'xid'
               END AS triggered_by${frozenCoverageCols}
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             CROSS JOIN LATERAL (
               SELECT
                 LEAST(
                   (SELECT o.option_value::int
                    FROM pg_catalog.pg_options_to_table(c.reloptions) o
                    WHERE o.option_name = 'autovacuum_freeze_max_age'),
                   current_setting('autovacuum_freeze_max_age')::int
                 ) AS freeze_max_age,
                 LEAST(
                   (SELECT o.option_value::int
                    FROM pg_catalog.pg_options_to_table(c.reloptions) o
                    WHERE o.option_name = 'autovacuum_multixact_freeze_max_age'),
                   current_setting('autovacuum_multixact_freeze_max_age')::int
                 ) AS multixact_freeze_max_age,
                 CASE WHEN c.relminmxid <> '0'::xid THEN mxid_age(c.relminmxid) END AS mxid_age
             ) fma
             CROSS JOIN LATERAL (
               SELECT
                 (age(c.relfrozenxid)::numeric / NULLIF(fma.freeze_max_age, 0)::numeric) AS xid_ratio,
                 (fma.mxid_age::numeric / NULLIF(fma.multixact_freeze_max_age, 0)::numeric) AS mxid_ratio
             ) r
             WHERE c.relkind IN ('r', 'm', 't')
               AND c.relfrozenxid <> '0'::xid
               AND (r.xid_ratio >= $1 OR r.mxid_ratio >= $1)
             ORDER BY GREATEST(r.xid_ratio, r.mxid_ratio) DESC
             LIMIT $2`,
            // limit + 1 so truncation is MEASURED, not guessed from the row count.
            [wraparoundThreshold, limit + 1],
          ),
          run<{ schema: string; table: string }>(
            // Includes partitioned parents (relkind='p') alongside plain heap
            // tables ('r'). A partitioned table with no PK is a real design-
            // drift signal -- if a PK exists on a partitioned table it must
            // include the partition key columns, but having no PK at all is
            // legal and usually unintended. Matches the relkind filter used
            // by public_tables_without_rls below.
            //
            // Partitions are excluded outright (`NOT c.relispartition`). A
            // partition of a parent WITH a PK inherits it as an indisprimary
            // index and never matched anyway; a partition of a PK-less parent
            // did match, so one such parent with 60 daily partitions filled
            // the default LIMIT on its own and cut every later table off. The
            // parent row is the finding. Deliberately NOT applied to
            // public_tables_without_rls below: RLS is per relation and is not
            // inherited, so a partition without it is its own finding.
            //
            // Foreign tables (relkind='f') are excluded: PostgreSQL forbids
            // PRIMARY KEY (and UNIQUE) constraints on foreign tables entirely,
            // so they would always appear here with no possible remediation.
            `SELECT
               n.nspname AS schema,
               c.relname AS "table"
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind IN ('r', 'p')
               AND NOT c.relispartition
               AND ${userSchemaFilter("n.nspname")}
               AND NOT EXISTS (
                 SELECT 1 FROM pg_catalog.pg_index i
                 WHERE i.indrelid = c.oid AND i.indisprimary
               )
             ORDER BY n.nspname, c.relname
             LIMIT $1`,
            // limit + 1 so truncation is MEASURED, not guessed from the row count.
            [limit + 1],
          ),
          run<{ schema: string; table: string }>(
            `SELECT
               n.nspname AS schema,
               c.relname AS "table"
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind IN ('r', 'p')
               AND n.nspname = ANY($1)
               AND NOT c.relrowsecurity
             ORDER BY n.nspname, c.relname
             LIMIT $2`,
            // limit + 1 so truncation is MEASURED, not guessed from the row count.
            [rlsSchemas, limit + 1],
          ),
        ]);

        // One independent `if` per sub-query, never an early return: the
        // wraparound catalogs (pg_database.datfrozenxid, pg_class.relfrozenxid)
        // are permission-gated on several managed providers, so a partial
        // answer is the expected path here rather than an edge case. Losing
        // wraparound_risk must not also cost the caller the sequence and RLS
        // findings that came back fine.
        const warnings: string[] = [];
        const seq = seqRes.ok ? splitSequenceRows(seqRes.data ?? []) : { findings: [], skipped: 0 };
        if (!seqRes.ok) warnings.push(`sequence_exhaustion fetch failed: ${seqRes.error}`);
        if (seq.skipped > 0) {
          warnings.push(
            `sequence_exhaustion skipped ${seq.skipped} sequence(s) this role cannot read ` +
              "(no SELECT or USAGE, so last_value is NULL); they were not checked and may be near exhaustion",
          );
        }
        if (!wrapGucRes.ok) {
          warnings.push(`wraparound_risk.autovacuum_freeze_max_age fetch failed: ${wrapGucRes.error}`);
        }
        if (!wrapDbRes.ok) warnings.push(`wraparound_risk.databases fetch failed: ${wrapDbRes.error}`);
        if (!wrapTblRes.ok) warnings.push(`wraparound_risk.tables fetch failed: ${wrapTblRes.error}`);
        if (!noPkRes.ok) warnings.push(`tables_without_primary_key fetch failed: ${noPkRes.error}`);
        if (!rlsRes.ok) warnings.push(`public_tables_without_rls fetch failed: ${rlsRes.error}`);
        // Every capped sub-query was asked for limit + 1 rows; any list that
        // came back longer had rows cut by the cap. One flag covers the
        // response -- the description says so.
        const seqCapped = capRows(seq.findings, limit);
        const wrapDbCapped = capRows(wrapDbRes.ok ? (wrapDbRes.data ?? []) : [], limit);
        const wrapTblCapped = capRows(wrapTblRes.ok ? (wrapTblRes.data ?? []) : [], limit);
        const noPkCapped = capRows(noPkRes.ok ? (noPkRes.data ?? []) : [], limit);
        const rlsCapped = capRows(rlsRes.ok ? (rlsRes.data ?? []) : [], limit);
        const truncated =
          seqCapped.truncated ||
          wrapDbCapped.truncated ||
          wrapTblCapped.truncated ||
          noPkCapped.truncated ||
          rlsCapped.truncated;

        return {
          ok: true,
          data: {
            sequence_exhaustion: seqCapped.rows,
            wraparound_risk: {
              // `?? null` rather than leaving it undefined: an absent key
              // serializes away entirely, so a caller reading an empty
              // `databases` list would have no way to tell "nothing above the
              // threshold" from "the divisor was never readable".
              autovacuum_freeze_max_age: wrapGucRes.ok
                ? (wrapGucRes.data?.[0]?.autovacuum_freeze_max_age ?? null)
                : null,
              // Same `?? null` reasoning, and it is exposed even though the
              // two GUCs share a sub-query: a caller that only saw the xid
              // divisor would have no scale for pct_of_multixact_freeze_max_age
              // and no way to judge an empty `databases` list on the multixact
              // axis.
              autovacuum_multixact_freeze_max_age: wrapGucRes.ok
                ? (wrapGucRes.data?.[0]?.autovacuum_multixact_freeze_max_age ?? null)
                : null,
              databases: wrapDbCapped.rows,
              tables: wrapTblCapped.rows,
            },
            tables_without_primary_key: noPkCapped.rows,
            public_tables_without_rls: rlsCapped.rows,
            ...(truncated ? { truncated: true } : {}),
            ...(warnings.length > 0 ? { _warnings: warnings } : {}),
          },
        };
      });
    },
  },

  {
    name: "pg_table_bloat",
    description:
      "Estimate table bloat from dead tuples for tables in a schema. Returns live tuples, dead " +
      "tuples, dead-tuple ratio, last_vacuum / last_autovacuum timestamps, and total relation " +
      "size (pg_total_relation_size). Free space inside a relation is NOT reported -- the " +
      "estimate and pgstattuple branches both measure dead tuples and relation size only. A high " +
      "dead_ratio with a stale last_autovacuum is a sign a table needs VACUUM.\n" +
      "On PostgreSQL 19+ every row also carries `stats_reset`: the last time THAT relation's " +
      "counters were reset via `pg_stat_reset_single_table_counters()`. Read it before trusting " +
      "anything else in the row -- a reset zeroes live_tuples and dead_tuples AND clears " +
      "last_vacuum / last_autovacuum / last_analyze together, so a table reset a minute ago is " +
      "indistinguishable from a pristine one without it. The key is ABSENT on older servers " +
      "rather than null; null on PG19+ means this relation's counters have never been reset.\n\n" +
      "Three methods are available via the `method` parameter:\n" +
      "- `estimate` (default): reads pg_stat_user_tables -- fast, no extensions, ANALYZE-driven " +
      "approximations. Use this first.\n" +
      "- `approx`: uses pgstattuple_approx() -- fast sampling pass, more accurate than estimates, " +
      "requires the pgstattuple extension.\n" +
      "- `exact`: uses pgstattuple() -- full table scan, exact counts, slow on large tables, " +
      "requires the pgstattuple extension. Always pass `schema` with method='exact' -- scanning " +
      "all user tables in one statement will hit statement_timeout on non-trivial databases.\n" +
      "Install pgstattuple with `CREATE EXTENSION pgstattuple` (requires superuser).\n" +
      "Rows are capped at `limit` (default 50); when the cap cut rows, `truncated: true` is set -- " +
      "raise `limit` to see the rest. Returns `{rows, truncated?}` (`truncated` only when the cap cut rows).",
    annotations: {
      title: "Estimate table bloat",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      schema: identSchema.optional().describe("Limit to one schema. If omitted, all user schemas are included."),
      minDeadRatio: z
        .number()
        .min(0)
        .max(1)
        .default(0.1)
        .describe("Minimum dead-tuple fraction to include - dead / (live + dead). Default 0.1 = 10%."),
      limit: z.number().int().min(1).max(200).default(50).describe("Max rows to return (default 50)."),
      method: z
        .enum(["estimate", "approx", "exact"])
        .default("estimate")
        .describe(
          "Bloat measurement method. 'estimate' (default) uses pg_stat_user_tables (fast, no extensions). " +
            "'approx' uses pgstattuple_approx() (fast sampling, more accurate). " +
            "'exact' uses pgstattuple() (full scan, exact but slow). " +
            "Both 'approx' and 'exact' require the pgstattuple extension.",
        ),
    }),
    // One schema for all three methods on purpose: the estimate / approx / exact
    // queries are built to return the SAME row shape on the same server, so a
    // caller comparing two runs never watches a key appear and disappear.
    outputSchema: rowsOutput(bloatRowOutput).extend({ truncated: truncatedField("`rows`") }),
    handler: async (input: unknown) => {
      // Direct (non-MCP) callers bypass Zod, so its defaults never run for
      // them. Re-applied in the destructure -- matches the precedent in
      // pg_explain.
      const {
        schema,
        minDeadRatio = 0.1,
        limit = 50,
        method = "estimate",
      } = input as {
        schema?: string;
        minDeadRatio?: number;
        limit?: number;
        method?: "estimate" | "approx" | "exact";
      };
      const schemaFilter = schema ? "AND schemaname = $3" : `AND ${userSchemaFilter("schemaname")}`;
      // limit + 1 so truncation is MEASURED, not guessed from the row count.
      const params: unknown[] = [minDeadRatio, limit + 1];
      if (schema) params.push(schema);

      // `stats_reset` on pg_stat_user_tables was added in PG19. Naming it on an
      // older server is a 42703 undefined_column that fails the whole tool
      // instead of degrading it, so the column list is built from the server
      // version. getServerVersionNum returns 0 when the probe itself fails,
      // which falls through to the pre-PG19 shape -- a slightly poorer answer
      // instead of a broken one -- and api.ts caches the result process-wide.
      //
      // Worth a round trip because every freshness signal this tool reports is
      // per-relation state that `pg_stat_reset_single_table_counters()` zeroes
      // in one go: n_live_tup, n_dead_tup AND last_vacuum / last_autovacuum /
      // last_analyze all drop to 0 / NULL together. Without the reset
      // timestamp a table whose counters were just discarded is
      // indistinguishable from a pristine one: it reads as "no dead tuples,
      // and autovacuum has never had to touch this", which is the most
      // reassuring possible rendering of "the evidence was thrown away".
      // pg_stat_database.stats_reset cannot stand in for it -- that clock only
      // moves on a database-wide reset.
      const versionNum = await getServerVersionNum();
      // Two spellings of one fragment because the two query shapes below scan
      // the same view under different aliases. Both methods must return the
      // same row shape on the same server, or a caller comparing an `estimate`
      // run against an `exact` one watches the key appear and disappear.
      const statsResetCol =
        versionNum >= PG19
          ? `,
           stats_reset::text AS stats_reset`
          : "";
      const statsResetColAliased =
        versionNum >= PG19
          ? `,
             s.stats_reset::text AS stats_reset`
          : "";

      // BloatRow lives at module scope beside the Zod schema that mirrors it --
      // see the note on the wraparound row types above.

      if (method !== "estimate") {
        // Check extension presence before opening a second connection.
        const check = await runInternal<{ installed: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'pgstattuple'
           ) AS installed`,
        );
        if (!check.ok) return check;
        if (!check.data?.[0]?.installed) {
          return {
            ok: false,
            error:
              `pgstattuple extension is not installed. Install with ` +
              "`CREATE EXTENSION pgstattuple;` (requires superuser), then retry " +
              `with method='${method}'.`,
          };
        }

        // pgstattuple_approx uses approx_tuple_count; pgstattuple uses tuple_count.
        const fn = method === "approx" ? "pgstattuple_approx" : "pgstattuple";
        const liveTuplesCol = method === "approx" ? "approx_tuple_count" : "tuple_count";
        // Join pg_class to filter to heap relations only (relkind='r' or 'm').
        // pg_stat_user_tables includes partitioned parents (relkind='p'), and
        // both pgstattuple() and pgstattuple_approx() raise an error on them.
        // Materialized views ('m') are valid heap targets and included.
        const bloatRes = await runInternal<BloatRow>(
          `SELECT
             s.schemaname AS schema,
             s.relname AS "table",
             (p.${liveTuplesCol})::text AS live_tuples,
             p.dead_tuple_count::text AS dead_tuples,
             (p.dead_tuple_count::float8 / NULLIF(p.${liveTuplesCol} + p.dead_tuple_count, 0))::numeric(6, 3)::float8 AS dead_ratio,
             pg_size_pretty(pg_total_relation_size(s.relid)) AS size_pretty,
             pg_total_relation_size(s.relid)::text AS size_bytes,
             s.last_vacuum::text AS last_vacuum,
             s.last_autovacuum::text AS last_autovacuum,
             s.last_analyze::text AS last_analyze${statsResetColAliased}
           FROM pg_catalog.pg_stat_user_tables s
           JOIN pg_catalog.pg_class c ON c.oid = s.relid AND c.relkind IN ('r', 'm')
           CROSS JOIN LATERAL ${fn}(s.relid::regclass) p
           WHERE (p.${liveTuplesCol} + p.dead_tuple_count) > 0
             AND (p.dead_tuple_count::float8 / NULLIF(p.${liveTuplesCol} + p.dead_tuple_count, 0)) >= $1
             ${schemaFilter}
           ORDER BY p.dead_tuple_count DESC
           LIMIT $2`,
          params,
        );
        if (!bloatRes.ok) return bloatRes;
        const capped = capRows(bloatRes.data ?? [], limit);
        return {
          ok: true,
          data: {
            rows: capped.rows,
            ...(capped.truncated ? { truncated: true } : {}),
          },
        };
      }

      const estimateRes = await runInternal<BloatRow>(
        // dead_ratio = dead / (live + dead): bounded [0, 1]. A 100%-dead table
        // (live=0, dead>0) correctly reports 1.0 instead of 0. Tables with both
        // counters at 0 are filtered out -- nothing to report. The filter's own
        // division carries NULLIF like the pgstattuple branch above: postgres
        // does not promise to evaluate the `> 0` guard first.
        `SELECT
           schemaname AS schema,
           relname AS "table",
           n_live_tup::text AS live_tuples,
           n_dead_tup::text AS dead_tuples,
           (n_dead_tup::float8 / (n_live_tup + n_dead_tup))::numeric(6, 3)::float8 AS dead_ratio,
           pg_size_pretty(pg_total_relation_size(relid)) AS size_pretty,
           pg_total_relation_size(relid)::text AS size_bytes,
           last_vacuum::text AS last_vacuum,
           last_autovacuum::text AS last_autovacuum,
           last_analyze::text AS last_analyze${statsResetCol}
         FROM pg_catalog.pg_stat_user_tables
         WHERE (n_live_tup + n_dead_tup) > 0
           AND (n_dead_tup::float8 / NULLIF(n_live_tup + n_dead_tup, 0)) >= $1
           ${schemaFilter}
         ORDER BY n_dead_tup DESC
         LIMIT $2`,
        params,
      );
      if (!estimateRes.ok) return estimateRes;
      const capped = capRows(estimateRes.data ?? [], limit);
      return {
        ok: true,
        data: {
          rows: capped.rows,
          ...(capped.truncated ? { truncated: true } : {}),
        },
      };
    },
  },
] as const;
