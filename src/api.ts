/**
 * PostgreSQL connection pool with read-only enforcement.
 *
 * Config:
 *   - DATABASE_URL                         - postgres connection string (required)
 *   - ALLOW_WRITES                         - set to "1" or "true" (any case) to allow DML/DDL (default:
 *                                            read-only). Anything else stays read-only.
 *   - POSTGRES_STATEMENT_TIMEOUT_MS        - per-statement timeout in ms, an integer from 1
 *                                            to 2147483647 (default: 30000). Passed to pg as a
 *                                            startup GUC; a fractional or out-of-range value
 *                                            is rejected on stderr and the default is used.
 *   - POSTGRES_CONNECTION_TIMEOUT_MS       - TCP connect timeout (default: 10000). Without
 *                                            this, a dead host hangs until the OS gives up
 *                                            (~2 minutes on most platforms).
 *   - POSTGRES_LOCK_TIMEOUT_MS             - optional startup GUC lock_timeout in ms, an
 *                                            integer from 0 to 2147483647. Unset leaves the
 *                                            server default; 0 disables the timeout.
 *   - POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS
 *                                          - optional startup GUC
 *                                            idle_in_transaction_session_timeout in ms, an
 *                                            integer from 0 to 2147483647. Unset leaves the
 *                                            server default; 0 disables the timeout.
 *   - POSTGRES_MAX_ROWS                    - max rows returned by pg_query (default: 1000)
 *   - POSTGRES_MAX_RESULT_BYTES            - cap on bytes received for one user statement's result
 *                                            (default: 16 MiB). Over it the call fails and the
 *                                            connection is closed.
 *   - POSTGRES_QUERY_DEADLINE_MS           - client-side limit on one user-SQL call (default:
 *                                            statement timeout + 5000). Over it the backend is
 *                                            terminated and the connection closed.
 *   - POSTGRES_POOL_MAX                    - max pool connections (default: 5). Set to 1 for
 *                                            single-threaded backends (pglite-socket, PgBouncer
 *                                            transaction mode) that can't handle concurrent queries.
 *   - POSTGRES_SSL_REJECT_UNAUTHORIZED     - "false" to disable TLS cert verification (for managed
 *                                            databases using private-CA certs: Supabase, Neon,
 *                                            RDS with a custom CA). Connection is still encrypted.
 *                                            When recognized ("0"/"false"/"1"/"true") it takes
 *                                            precedence over any `sslmode` or `ssl` query
 *                                            parameter in DATABASE_URL: those parameters are
 *                                            stripped from the URL passed to pg and the
 *                                            override is warned about once on stderr. Unset or
 *                                            unrecognized leaves DATABASE_URL untouched.
 *   - POSTGRES_APPLICATION_NAME            - value reported in pg_stat_activity.application_name
 *                                            (default: "postgres-mcp"). An `application_name` in
 *                                            DATABASE_URL wins over this: pg's ConnectionParameters
 *                                            does `Object.assign({}, config, parse(connectionString))`,
 *                                            so parsed DSN keys override explicit config. A DSN with
 *                                            no application_name emits no such key, so it cannot
 *                                            clobber this default with undefined.
 *   - POSTGRES_AUDIT_LOG                   - "1", "true", or "stderr" to write one JSON line per
 *                                            statement to stderr (default: off). Bound parameter
 *                                            VALUES are never logged in any mode -- only their
 *                                            count. The server refuses to start on an empty or
 *                                            unrecognized value rather than read it as off.
 *                                            See audit.ts.
 *   - POSTGRES_AUDIT_LOG_FILE              - append the audit lines to this path instead of stderr.
 *                                            Setting it alone turns auditing on. The server refuses
 *                                            to start when the file cannot be opened, rather than
 *                                            run with the trail silently disabled.
 *   - POSTGRES_AUDIT_REDACT                - "1" or "true" to log each statement's first keyword
 *                                            plus a sha256 of its text instead of the SQL, for
 *                                            operators who want the trail without the literals.
 *                                            An empty or unrecognized value stops the server too,
 *                                            even with auditing off: read as off, it would log
 *                                            full SQL.
 *
 * Safety model:
 *   User-provided SQL runs in a `BEGIN READ ONLY` transaction by default, so
 *   postgres itself rejects any write. Enable writes via ALLOW_WRITES=1 - the
 *   tool handlers also surface this hint in their descriptions/errors so an
 *   LLM doesn't blindly retry a blocked write. Read-only paths also refuse
 *   statements that would step around that transaction (sql-guard.ts). None of
 *   this contains a privileged role: the DATABASE_URL role is the real boundary.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";
import { auditQuery } from "./audit.js";
import {
  assertReadOnlyStatement,
  BLOCKED_CODE,
  findBlockedFunction,
  GuardError,
  leadingKeyword,
  leadingWords,
} from "./sql-guard.js";

/**
 * Temporal type OIDs whose RAW postgres text is handed back to the caller
 * instead of a JS `Date`.
 *
 * node-pg parses `date` (1082) and `timestamp without time zone` (1114) into
 * JS Date objects, and JSON.stringify then renders them as UTC instants: a
 * `DATE '2026-03-01'` came back as `"2026-03-01T00:00:00.000Z"` -- or, with a
 * non-UTC server timezone, shifted to the previous day (`2026-02-28T22:00:00Z`
 * under +02:00). A calendar date has no time zone and a `timestamp` has no
 * zone by definition, so converting either through the process's local zone
 * is a corruption. Their array forms (1182 date[], 1115 timestamp[]) were
 * parsed element-by-element the same way and need the same treatment.
 *
 * `timestamptz` (1184) IS an instant, so it is deliberately left alone.
 *
 * Installed on the shared pg-types registry at module load: every connection
 * this server opens -- pooled clients, the out-of-band terminate connection,
 * anything through `getPool()` -- resolves its parsers from that one module,
 * so no per-connection `types` option is needed.
 */
export const RAW_TEMPORAL_TYPE_OIDS = {
  date: 1082,
  timestamp: 1114,
  dateArray: 1182,
  timestampArray: 1115,
} as const;

/** `pg-types` exposes its array parser as `{ create(source, transform) }`; @types/pg-types types it as a bare function. */
interface ArrayParserFactory {
  create(source: string, transform?: (entry: string) => unknown): { parse(): unknown[] };
}

function installRawTemporalParsers(): void {
  const raw = (value: string): string => value;
  // setTypeParser's TypeId is the named-types union, which predates the array
  // OIDs; the argument is just an OID at runtime.
  const setParser = (oid: number, parseFn: (value: string) => unknown): void =>
    (pg.types.setTypeParser as (id: number, fn: (value: string) => unknown) => void)(oid, parseFn);
  setParser(RAW_TEMPORAL_TYPE_OIDS.date, raw);
  setParser(RAW_TEMPORAL_TYPE_OIDS.timestamp, raw);
  const arrayParser = pg.types.arrayParser as unknown as ArrayParserFactory;
  // postgres-array already turns the unquoted `NULL` element into null before
  // calling the transform, and a NULL array itself never reaches a parser.
  const rawArray = (value: string): unknown[] | null =>
    value === null ? null : arrayParser.create(value, raw).parse();
  setParser(RAW_TEMPORAL_TYPE_OIDS.dateArray, rawArray);
  setParser(RAW_TEMPORAL_TYPE_OIDS.timestampArray, rawArray);
}

installRawTemporalParsers();

// The audit sink is NOT opened here. index.ts calls initAudit() on its
// server-start path, after the `version` / usage subcommands have exited:
// opening it at this module's load made `postgres-mcp version` validate the
// audit env and create the audit file, so a bad audit variable broke a command
// that serves nothing. Until initAudit() runs, auditQuery is a pass-through.

// pg 8.14+ supports `queryMode: 'extended'` on QueryConfig to force the
// extended query protocol even when `values` is empty. @types/pg has not yet
// exposed this field, so we widen the type locally. Remove once DefinitelyTyped
// catches up.
type UserQueryConfig = pg.QueryConfig & { queryMode?: "extended" | "simple" };

let pool: pg.Pool | null = null;

function getDatabaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url || url.trim() === "") {
    const hint =
      process.platform === "win32"
        ? " On Windows, env vars set in bash/WSL profiles are not visible to MCP servers launched via cmd." +
          ' Add "env": {"DATABASE_URL": "postgres://..."} to your .mcp.json.'
        : "";
    throw new Error(`DATABASE_URL is not set. Provide a PostgreSQL connection string.${hint}`);
  }
  return url;
}

/** Raw values of the limits below already warned about, so a per-call read warns once. */
const warnedLimitValues = new Set<string>();

/**
 * One stderr line per distinct `name=raw`: a limit that is re-read per call must
 * not flood. `used` is the value the setting falls back to.
 */
function warnLimitOnce(name: string, raw: string, problem: string, used: string): void {
  const key = `${name}=${raw}`;
  if (warnedLimitValues.has(key)) return;
  warnedLimitValues.add(key);
  console.error(`[postgres-mcp] ${name}=${JSON.stringify(raw)} ${problem}; using ${used}.`);
}

/**
 * A positive number from the environment, unfloored, with no upper bound: the
 * older settings' accepted values, kept as they were (a fractional timeout is
 * valid). Any set value outside that -- empty, `30s`, `10k`, 0, a negative --
 * keeps the default as before, and now says so on stderr like positiveIntEnv.
 * 0 in particular does NOT mean "no timeout" here, as it would to PostgreSQL;
 * it means the default. Still used for the connection timeout; the settings
 * that become PostgreSQL startup GUCs use the integer parsers below, because
 * pg floors/truncates or rejects a non-integer GUC.
 */
function positiveNumberEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (raw.trim() !== "" && Number.isFinite(parsed) && parsed > 0) return parsed;
  warnLimitOnce(name, raw, "is not a positive number", `the default of ${fallback}`);
  return fallback;
}

/**
 * A count (rows, connections): positiveNumberEnv floored, as before, so 99.9
 * still means 99. A value under 1 floored to 0 and passed unwarned -- every
 * query then came back empty and truncated, and a pool max of 0 fell through
 * to pg's own default of 10 -- so it now keeps the default and says so.
 */
function positiveCountEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  const count = Math.floor(positiveNumberEnv(name, fallback));
  if (count >= 1 || raw === undefined) return count;
  warnLimitOnce(name, raw, "is below 1", `the default of ${fallback}`);
  return fallback;
}

/**
 * An integer from the environment within [min, max]. None of the coercions the
 * other parsers do are safe for a startup GUC: pg sends it through `parseInt`,
 * so `0.5` becomes 0 (for statement_timeout: no timeout at all) and a value
 * above PostgreSQL's GUC maximum makes every connect fail. A fractional value
 * is therefore REJECTED, not floored, and anything outside the range keeps the
 * default and says so once on stderr.
 */
function intInRangeEnv(name: string, min: number, max: number, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (raw.trim() !== "" && Number.isInteger(parsed) && parsed >= min && parsed <= max) return parsed;
  warnLimitOnce(name, raw, `is not an integer from ${min} to ${max}`, `the default of ${fallback}`);
  return fallback;
}

/**
 * `statement_timeout` is sent in the startup packet, so pg passes it as a
 * startup GUC. PostgreSQL accepts only an integer up to 2^31-1 ms there:
 * `3000000000` makes every connect fail with `invalid value for parameter
 * "statement_timeout"`, and pg's `parseInt` turns `0.5` into 0, which means no
 * timeout at all. A fractional or out-of-range value keeps the default and
 * warns on stderr.
 */
export function getStatementTimeoutMs(): number {
  return intInRangeEnv("POSTGRES_STATEMENT_TIMEOUT_MS", 1, MAX_LIMIT_VALUE, 30_000);
}

/**
 * Optional startup GUC `lock_timeout`, in ms: an integer from 0 (disabled) to
 * 2^31-1. Returns undefined when the variable is unset so the server's own
 * default stands; a set-but-unusable value also leaves the server default, with
 * a warning, rather than silently dropping the operator's request.
 */
export function getLockTimeoutMs(): number | undefined {
  return optionalGucTimeoutEnv("POSTGRES_LOCK_TIMEOUT_MS");
}

/** Optional startup GUC `idle_in_transaction_session_timeout`, same rules. */
export function getIdleInTransactionTimeoutMs(): number | undefined {
  return optionalGucTimeoutEnv("POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS");
}

function optionalGucTimeoutEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (raw.trim() !== "" && Number.isInteger(parsed) && parsed >= 0 && parsed <= MAX_LIMIT_VALUE) return parsed;
  warnLimitOnce(
    name,
    raw,
    `is not an integer from 0 to ${MAX_LIMIT_VALUE}`,
    "the server default (leave the variable unset to keep it)",
  );
  return undefined;
}

/**
 * Capped, not defaulted, above 2^31-1: pg hands this to setTimeout, which
 * coerces a longer delay to 1 ms, so a large "effectively unlimited" value made
 * every connect fail at once with a connection-timeout error. The cap is the
 * longest wait setTimeout can give, the nearest thing to what was asked for.
 */
export function getConnectionTimeoutMs(): number {
  const timeout = positiveNumberEnv("POSTGRES_CONNECTION_TIMEOUT_MS", 10_000);
  if (timeout <= MAX_LIMIT_VALUE) return timeout;
  warnLimitOnce(
    "POSTGRES_CONNECTION_TIMEOUT_MS",
    process.env.POSTGRES_CONNECTION_TIMEOUT_MS ?? "",
    `is above ${MAX_LIMIT_VALUE}, the longest delay setTimeout can wait`,
    String(MAX_LIMIT_VALUE),
  );
  return MAX_LIMIT_VALUE;
}

export function getMaxRows(): number {
  return positiveCountEnv("POSTGRES_MAX_ROWS", 1000);
}

export function getPoolMax(): number {
  return positiveCountEnv("POSTGRES_POOL_MAX", 5);
}

/** 2^31 - 1: the largest delay setTimeout fires at instead of coercing to 1 ms. */
const MAX_LIMIT_VALUE = 2_147_483_647;

/**
 * A positive integer from the environment. An unusable value keeps the default
 * and says so on stderr: these are safety limits, so a typo must neither remove
 * one nor pass unnoticed. The upper bound matters for the deadline: setTimeout
 * coerces a delay over 2^31-1 to 1 ms (after a TimeoutOverflowWarning), so a
 * large POSTGRES_QUERY_DEADLINE_MS would kill every statement instantly
 * instead of never firing.
 */
function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (raw.trim() !== "" && Number.isFinite(parsed) && parsed >= 1 && parsed <= MAX_LIMIT_VALUE) {
    return Math.floor(parsed);
  }
  warnLimitOnce(name, raw, `is not a positive integer up to ${MAX_LIMIT_VALUE}`, `the default of ${fallback}`);
  return fallback;
}

export const DEFAULT_MAX_RESULT_BYTES = 16 * 1024 * 1024;

/** Most bytes one user statement's result may put on the wire to this process. */
export function getMaxResultBytes(): number {
  return positiveIntEnv("POSTGRES_MAX_RESULT_BYTES", DEFAULT_MAX_RESULT_BYTES);
}

/**
 * Client-side limit on one user-SQL call. It sits past the statement timeout so
 * the server's own, gentler timeout normally fires first; this one is for a
 * statement that outlives it, such as a function catching `query_canceled`.
 *
 * The derived default is clamped like the env value: the statement timeout is
 * itself capped at 2^31-1 (its GUC maximum, a natural "unlimited"), and adding
 * the 5 s cushion to that would otherwise hand setTimeout a delay it coerces to
 * 1 ms.
 */
export function getQueryDeadlineMs(): number {
  return positiveIntEnv("POSTGRES_QUERY_DEADLINE_MS", Math.min(getStatementTimeoutMs() + 5_000, MAX_LIMIT_VALUE));
}

/** Raw ALLOW_WRITES values already warned about, so a per-request read warns once. */
const warnedWritesValues = new Set<string>();

/**
 * Fail-closed: only "1" or "true" (trimmed, any case) lift the read-only
 * wrapper. Any other non-empty value that is not a recognised "off" reads as
 * read-only and gets one stderr line, so a typo such as `ALLOW_WRITES=ture`
 * does not just look like a server that ignores its config. Not
 * parseStrictFlag: that one throws, and this is re-read per request.
 */
export function isWritesAllowed(): boolean {
  const raw = process.env.ALLOW_WRITES;
  if (raw === undefined) return false;
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true") return true;
  if (v !== "" && v !== "0" && v !== "false" && v !== "off" && !warnedWritesValues.has(raw)) {
    warnedWritesValues.add(raw);
    console.error(
      `[postgres-mcp] ALLOW_WRITES=${JSON.stringify(raw)} not recognized; expected "1" or "true" to allow writes. Staying read-only.`,
    );
  }
  return false;
}

export function getApplicationName(): string {
  const raw = process.env.POSTGRES_APPLICATION_NAME;
  return raw && raw.trim() !== "" ? raw : "postgres-mcp";
}

/**
 * `server_version_num` cut points, as postgres reports them: major * 10000.
 * Used to gate catalog columns that do not exist on older servers. Naming a
 * constant beats an inline 160000 -- the number alone reads as a row count.
 */
export const PG12 = 120_000;
export const PG13 = 130_000;
export const PG16 = 160_000;
export const PG17 = 170_000;
export const PG18 = 180_000;
export const PG19 = 190_000;

/**
 * SQL predicate excluding PostgreSQL's own schemas from a user-facing listing.
 *
 * ONE definition because there used to be two, and they disagreed. Some queries
 * wrote `NOT LIKE 'pg_%'` while others wrote `NOT LIKE 'pg_toast%' AND NOT LIKE
 * 'pg_temp_%'`. The gap between them is far wider than the literal reading
 * suggests: in SQL LIKE, `_` is a single-character WILDCARD, so `pg_%` matches
 * "pg" followed by ANY character -- it swallows `pgagent`, `pgboss`,
 * `pgbouncer`, `pglogical`, `pganalyze`, every user schema whose name merely
 * starts with "pg". The literal reading -- a genuinely `pg_`-prefixed schema
 * that is neither toast nor temp -- describes a case that cannot occur:
 * postgres rejects `CREATE SCHEMA pg_anything` with `unacceptable schema name
 * ... The prefix "pg_" is reserved for system schemas`, so the only real
 * `pg_`-prefixed schemas are the server's own pg_toast / pg_temp_N. That split
 * let `pg_list_schemas` (the permissive form) advertise a schema like `pgagent`
 * that `pg_search_columns` and the stats tools (the broad form) then silently
 * returned nothing for -- a user sees the schema, asks about it, and gets an
 * empty result with no reason given.
 *
 * The permissive spelling is the one kept: it names exactly what it excludes,
 * and a discovery tool must never surface a schema the analysis tools refuse to
 * answer about. `pg_catalog` and `information_schema` are matched by identity;
 * `pg_toast*` and `pg_temp_*` by prefix because their names carry a numeric
 * suffix per backend.
 *
 * `column` is interpolated into SQL and MUST be a literal from this codebase
 * (`n.nspname`, `schemaname`, `s.schemaname`) -- never a caller-supplied value.
 */
export function userSchemaFilter(column: string): string {
  return (
    `${column} NOT IN ('pg_catalog', 'information_schema') ` +
    `AND ${column} NOT LIKE 'pg_toast%' ` +
    `AND ${column} NOT LIKE 'pg_temp_%'`
  );
}

/**
 * Minimal structural type satisfied by both `pg.Pool` and `pg.PoolClient`, so
 * the version probe can run on a shared client (inside `withSharedClient`)
 * or on the pool directly.
 */
interface VersionProbeRunner {
  query<R extends pg.QueryResultRow>(sql: string): Promise<pg.QueryResult<R>>;
}

// Cached server_version_num. Only a successful, positive read is cached --
// see getServerVersionNum for why failures deliberately are not.
let serverVersionNum: number | null = null;

// Bumped by shutdown(). A probe suspended on its await when shutdown lands
// would otherwise republish the OLD server's version into the cache the NEW
// pool uses -- gating catalog queries against the wrong server, which is the
// exact failure the reset in shutdown() exists to prevent. Same hazard
// resolveTypeNames guards by binding a local before its first await; this
// counter is the equivalent for a scalar.
let poolGeneration = 0;

/** The probe's statement, named so the audit line and the query cannot drift apart. */
const VERSION_PROBE_SQL = "SELECT current_setting('server_version_num') AS v";

/**
 * Returns `server_version_num` (e.g. 180000 for PG 18), or 0 when it cannot
 * be determined.
 *
 * 0 is the "assume oldest" sentinel: every caller gates with `>= PGxx`, so an
 * unknown version falls through to the conservative pre-feature query rather
 * than emitting SQL that references a column the server does not have. That
 * fails to a slightly poorer answer, never to a broken one.
 *
 * Failures are NOT cached. Caching 0 would pin the process to degraded output
 * for its whole lifetime after one transient hiccup (a pool blip during the
 * very first tool call), and the probe is a single cheap GUC read -- retrying
 * on the next call costs far less than being permanently wrong.
 *
 * Concurrency: callers racing before the cache is populated share one probe,
 * and so one audit line (`versionProbe` below). A probe on a caller-supplied
 * runner is never shared: it belongs to that connection.
 *
 * Audited as an `internal` line, like the catalog SQL runInternal sends, and
 * for the same reason (#42): the callers that gate on the version run this
 * probe BEFORE anything else reaches the database, and a failure here comes
 * back as the 0 sentinel with no error attached. Unaudited, a refused
 * connection under pg_explain with a version-floored option, or under any of
 * the tools that probe before checking out their shared connection, wrote no
 * line at all -- the call answered "the server version could not be
 * determined" and the trail showed nothing was attempted. The line appears
 * once per successful reading, which the cache then serves for the life of
 * the process; while the server is unreachable it appears on every probing
 * call, since a failure is not cached. `getPool()` sits inside the audited
 * step so a missing DATABASE_URL is recorded too, as runInternal records it.
 *
 * A probe that threw is remembered (`versionProbeFailure`), so a caller that
 * turns the 0 sentinel into an error -- pg_explain's version gate,
 * pg_io_stats -- can report the cause, a refused connection or a timeout,
 * instead of telling the agent to drop an option the server never got to
 * judge. See {@link getVersionProbeFailure}.
 */
export async function getServerVersionNum(client?: VersionProbeRunner): Promise<number> {
  if (serverVersionNum !== null) return serverVersionNum;
  if (client !== undefined) return probeServerVersion(client);
  if (versionProbe === null) {
    const probe = probeServerVersion(undefined);
    versionProbe = probe;
    // Cleared once it settles: a success is served from the cache from then
    // on, and a failure is deliberately not cached, so the next caller probes
    // again. probeServerVersion never rejects.
    void probe.finally(() => {
      if (versionProbe === probe) versionProbe = null;
    });
  }
  return versionProbe;
}

// The pool probe in flight, shared by every caller that arrives before it
// settles. Reset by shutdown() with the rest of the version state.
let versionProbe: Promise<number> | null = null;
// What the last probe threw; undefined once a probe answers (parsable or not).
let versionProbeFailure: unknown;

/**
 * The error the last server-version probe threw, or undefined when the last
 * probe got an answer from the server, or none has run yet. A 0 from
 * {@link getServerVersionNum} with a failure here means the server was never
 * asked -- the connection was refused, timed out, or DATABASE_URL is unset --
 * and a caller about to say "this server is too old" or "the version could
 * not be determined" should say that instead.
 */
export function getVersionProbeFailure(): unknown {
  return versionProbeFailure;
}

async function probeServerVersion(client: VersionProbeRunner | undefined): Promise<number> {
  // Snapshot BEFORE the await -- see poolGeneration.
  const generation = poolGeneration;
  try {
    const res = await auditQuery(
      { source: "internal", sql: VERSION_PROBE_SQL, paramCount: 0 },
      async () => {
        const runner: VersionProbeRunner = client ?? getPool();
        return runner.query<{ v: string }>(VERSION_PROBE_SQL);
      },
      (r) => r.rowCount ?? r.rows.length,
    );
    versionProbeFailure = undefined;
    const parsed = Number.parseInt(res.rows[0]?.v ?? "", 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      // Only publish if no shutdown() landed while we were suspended. If one
      // did, this reading describes a pool that no longer exists; return it to
      // THIS caller (it was true when asked) but do not cache it for the next.
      if (generation === poolGeneration) serverVersionNum = parsed;
      return parsed;
    }
    return 0;
  } catch (err) {
    versionProbeFailure = err;
    return 0;
  }
}

/** One stderr line when the env var overrode a DSN sslmode/ssl parameter. */
let sslOverrideWarned = false;

/**
 * Query parameter names that set SSL behavior (see pg-connection-string). Any
 * of them makes `parse(connectionString)` emit an `ssl` key (or `ssl: false`),
 * which pg's ConnectionParameters `Object.assign`s over the explicit config, so
 * the env override only wins when every one of them is stripped -- not just
 * `sslmode`/`ssl`.
 */
const SSL_DSN_PARAMS = [
  "sslmode",
  "ssl",
  "sslrootcert",
  "sslcert",
  "sslkey",
  "sslnegotiation",
  "uselibpqcompat",
] as const;

function warnSslOverrideOnce(): void {
  if (sslOverrideWarned) return;
  sslOverrideWarned = true;
  console.error(
    "[postgres-mcp] POSTGRES_SSL_REJECT_UNAUTHORIZED overrides the ssl parameters in DATABASE_URL " +
      `(${SSL_DSN_PARAMS.join(", ")}); those parameters were ignored. Remove one or the other to silence this warning.`,
  );
}

/**
 * `POSTGRES_SSL_REJECT_UNAUTHORIZED` when it is set to a recognized value, else
 * undefined (an unrecognized value warns and defers to the driver / DSN, same
 * as leaving it unset).
 */
export function getSslConfig(): { rejectUnauthorized: boolean } | undefined {
  const raw = process.env.POSTGRES_SSL_REJECT_UNAUTHORIZED;
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "0" || v === "false") return { rejectUnauthorized: false };
  if (v === "1" || v === "true") return { rejectUnauthorized: true };
  // Env var IS set but doesn't match a recognized form (e.g. `Flase`, `yes`,
  // empty string). Returning undefined here would silently fall through to
  // pg's default behavior, which is indistinguishable from "env var unset"
  // and lets a typo connect with unintended TLS posture. Surface the
  // misconfiguration on stderr (stdio MCP uses stdout for protocol, so
  // stderr is safe for logs).
  console.error(
    `[postgres-mcp] POSTGRES_SSL_REJECT_UNAUTHORIZED=${JSON.stringify(raw)} not recognized; expected "0", "false", "1", or "true". Deferring to the pg driver / connection-string default.`,
  );
  return undefined;
}

/**
 * Remove the SSL query parameters from a postgres connection string, so an
 * explicit `POSTGRES_SSL_REJECT_UNAUTHORIZED` can win: pg's ConnectionParameters
 * does `Object.assign({}, config, parse(connectionString))`, so without this the
 * DSN's parsed `ssl` object silently overrides the explicit `ssl` config key.
 * Everything else in the URL is left as it was. Parsing is looser than `new
 * URL()`: pg accepts hostless forms like `postgres://u@/db` (which `new URL()`
 * rejects), so a fixed base is substituted first the way pg-connection-string
 * does. A string that cannot be parsed at all is returned unchanged.
 */
export function stripSslDsnParams(connectionString: string): { connectionString: string; removed: string[] } {
  let url: URL;
  let dummyHost = false;
  try {
    url = new URL(connectionString);
  } catch {
    try {
      // A hostless DSN (`postgres://u@/db`) is rejected by `new URL()`, so the
      // same placeholder pg-connection-string uses is substituted to parse it.
      // It MUST be undone below: leaving `___DUMMY___` in the returned string
      // would make pg dial that host instead of the default socket.
      url = new URL(connectionString.replace("@/", "@___DUMMY___/"), "postgres://base");
      dummyHost = true;
    } catch {
      return { connectionString, removed: [] };
    }
  }
  const removed: string[] = [];
  for (const name of SSL_DSN_PARAMS) {
    if (url.searchParams.has(name)) {
      url.searchParams.delete(name);
      removed.push(name);
    }
  }
  if (removed.length === 0) return { connectionString, removed };
  // `new URL()` re-encodes and normalizes; only the removed params change,
  // which is what pg-connection-string reads back.
  let stripped = url.toString();
  if (dummyHost) stripped = stripped.replace("___DUMMY___", "");
  return { connectionString: stripped, removed };
}

/**
 * Connection settings shared by the pool and the out-of-band terminate
 * connection. Exported for unit tests; the pool is the only production caller
 * of the pool-level settings.
 */
export function connectionConfig(): pg.ClientConfig {
  const ssl = getSslConfig();
  let connectionString = getDatabaseUrl();
  if (ssl) {
    const parsed = stripSslDsnParams(connectionString);
    if (parsed.removed.length > 0) {
      connectionString = parsed.connectionString;
      warnSslOverrideOnce();
    }
  }
  const lockTimeout = getLockTimeoutMs();
  const idleInTransactionTimeout = getIdleInTransactionTimeoutMs();
  // The two optional GUCs are passed as STRINGS, which @types/pg does not
  // declare (it types them `number`, and the cast below bridges that): pg's
  // ConnectionParameters.val() treats a numeric 0 as falsy and falls back to
  // undefined, and getStartupConf() only emits truthy values -- so
  // `POSTGRES_LOCK_TIMEOUT_MS=0` (documented as "disabled") would silently leave
  // a server-side non-zero default in force. `"0"` is truthy and pg sends
  // `lock_timeout=0`.
  const config = {
    connectionString,
    // Identify this server in pg_stat_activity. Without it, agent traffic is
    // anonymous to whoever is watching the database -- while pg_health itself
    // reports application_name for every OTHER session. See getApplicationName
    // for why a DSN-supplied application_name still wins.
    application_name: getApplicationName(),
    statement_timeout: getStatementTimeoutMs(),
    // Optional startup GUCs, only sent when set so the server default holds
    // otherwise.
    ...(lockTimeout !== undefined ? { lock_timeout: String(lockTimeout) } : {}),
    ...(idleInTransactionTimeout !== undefined
      ? { idle_in_transaction_session_timeout: String(idleInTransactionTimeout) }
      : {}),
    connectionTimeoutMillis: getConnectionTimeoutMs(),
    ...(ssl ? { ssl } : {}),
  };
  return config as pg.ClientConfig;
}

/**
 * Returns the singleton pool, creating it on first call.
 *
 * Env-var snapshot semantics: every option below is read ONCE, when the pool
 * is constructed. Changing `DATABASE_URL`, `POSTGRES_STATEMENT_TIMEOUT_MS`,
 * `POSTGRES_LOCK_TIMEOUT_MS`, `POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS`,
 * `POSTGRES_CONNECTION_TIMEOUT_MS`, `POSTGRES_POOL_MAX`, or
 * `POSTGRES_SSL_REJECT_UNAUTHORIZED` after the first tool call has no effect
 * until `shutdown()` runs and a subsequent call rebuilds the pool.
 *
 * Two values are intentionally re-read on every request and are NOT snapshotted
 * here: `getMaxRows()` and `isWritesAllowed()`. The per-request re-read matters
 * for in-process callers (tests set `process.env.ALLOW_WRITES` between calls)
 * and keeps the flag out of the pool snapshot above. It does NOT give an
 * operator a live toggle: a stdio MCP server's environment is fixed at spawn
 * by the host's config, so changing `ALLOW_WRITES` (or `POSTGRES_MAX_ROWS`)
 * on a running server requires the MCP host to restart it.
 */
export function getPool(): pg.Pool {
  if (pool) return pool;
  pool = new pg.Pool({
    ...connectionConfig(),
    max: getPoolMax(),
    // MCP sessions can have minutes-long gaps between tool calls. A short
    // idleTimeout forces a reconnect on every tool call. 60s keeps the pool
    // warm without holding connections indefinitely.
    idleTimeoutMillis: 60_000,
  });
  // pg's Pool emits 'error' for idle client failures. Log to stderr so the
  // stdio MCP protocol channel (stdout) stays clean.
  pool.on("error", (err) => {
    console.error(`[postgres-mcp] pool error: ${errorMessage(err)}`);
  });
  return pool;
}

export interface QueryResult {
  rows: Record<string, unknown>[];
  /**
   * For DML, the number of rows AFFECTED -- which is not necessarily
   * `rows.length`. An `INSERT ... RETURNING` of 10 rows truncated to 3 reports
   * `rowCount: 10`, `rows.length: 3`, `truncated: true`.
   *
   * For a truncated row-returning statement (the cursor path) the true total
   * is unknowable by design -- the whole point of the bounded fetch is not to
   * materialize it -- so `rowCount` matches `rows.length` there.
   */
  rowCount: number | null;
  fields: { name: string; dataTypeID: number; dataTypeName?: string }[];
  /**
   * Postgres command tag, present ONLY when the statement ran on the direct
   * exec path (DDL, DML without RETURNING) -- there it is the real tag
   * (`CREATE TABLE`, `INSERT`, ...).
   *
   * Omitted on the cursor path. A statement wrapped in `DECLARE ... CURSOR
   * FOR` reports the tag of the `FETCH`, not of the user's statement, and
   * postgres does not surface the inner tag through a cursor. Reporting
   * `"FETCH"` for every SELECT was actively misleading, and there is no
   * source of truth to substitute -- so the field is absent rather than
   * wrong. Treat absent as "row-returning statement, command unknown".
   */
  command?: string;
  truncated?: boolean;
  /**
   * True when the call ran inside a transaction that was rolled back rather
   * than committed: `pg_query` with `dry_run: true` and the `rollback` /
   * `dry_run` modes of `pg_batch`. Absent on every normal call.
   */
  rolled_back?: boolean;
  /** Human-readable note, present only alongside `rolled_back: true`. */
  note?: string;
  /**
   * Present only when the caller asked for a lower `max_rows` or `timeout_ms`
   * than the server allows, and the request was clamped to the configured cap.
   * `max_rows` / `timeout_ms` are the values ACTUALLY applied; `requested_*`
   * are what the caller asked for.
   */
  limits?: QueryLimits;
  /**
   * Present only when two or more result columns share a name. `rows` are
   * objects keyed by column name, so each row then holds only the LAST such
   * column while `fields` still lists them all; see {@link toQueryResult}.
   */
  _warnings?: string[];
}

/** What {@link QueryResult.limits} carries when a per-call limit was clamped. */
export interface QueryLimits {
  max_rows?: number;
  requested_max_rows?: number;
  timeout_ms?: number;
  requested_timeout_ms?: number;
}

// pg_type oid -> typname. Bootstrapped on first user query, then miss-filled
// for any new oid (e.g. a CREATE TYPE during the session). Cleared on
// shutdown(). The cache is small (a few hundred rows on a stock cluster).
//
// Staleness: postgres only reuses a pg_type oid after the cluster-wide 32-bit
// OID counter wraps -- billions of catalog inserts. A DROP TYPE / CREATE TYPE
// with the same name within a session gets a NEW oid, which the miss-fill path
// picks up. The stale entry under the old oid stays in the map until shutdown
// but is never read back (no result row references the dead oid), so it's
// wasted memory, not a correctness bug.
//
// Concurrency: the null check and the `new Map()` assignment in
// resolveTypeNames are synchronous (no await between them), so the bootstrap
// SELECT runs at most once per cache lifetime. The actual race with
// POSTGRES_POOL_MAX>1: a second concurrent caller sees an empty-but-non-null
// map, skips the bootstrap, and runs the targeted `WHERE oid = ANY($1)`
// miss-fill for its oids -- harmless duplicate targeted work; both callers
// merge entries into the same shared Map.
let typeNameCache: Map<number, string> | null = null;

/**
 * Anything that can run the two catalog reads below: a checked-out client, or
 * the pool itself when the checkout's connection is already gone.
 */
interface TypeNameRunner {
  query<R extends pg.QueryResultRow>(sql: string, params?: unknown[]): Promise<pg.QueryResult<R>>;
}

async function resolveTypeNames(client: TypeNameRunner, oids: number[]): Promise<Record<number, string>> {
  if (oids.length === 0) return {};
  // Bind the map to a local BEFORE the first await. `shutdown()` sets the
  // module-scoped `typeNameCache` back to null, and it can land while we're
  // suspended on one of the queries below (SIGTERM, or a test calling
  // shutdown() between tool calls) -- dereferencing the module variable after
  // an await would then throw on null. The local keeps this call's writes
  // going somewhere valid; a post-shutdown cache is simply garbage-collected
  // instead of being re-published.
  let cache = typeNameCache;
  if (!cache) {
    cache = new Map();
    typeNameCache = cache;
    const res = await client.query<{ oid: number; typname: string }>("SELECT oid, typname FROM pg_catalog.pg_type");
    for (const row of res.rows) cache.set(row.oid, row.typname);
  }
  const missing = oids.filter((o) => !cache.has(o));
  if (missing.length > 0) {
    const res = await client.query<{ oid: number; typname: string }>(
      "SELECT oid, typname FROM pg_catalog.pg_type WHERE oid = ANY($1)",
      [missing],
    );
    for (const row of res.rows) cache.set(row.oid, row.typname);
  }
  const out: Record<number, string> = {};
  for (const oid of oids) {
    const n = cache.get(oid);
    if (n !== undefined) out[oid] = n;
  }
  return out;
}

export interface ApiResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}

/**
 * The text of a thrown value. `err.message` alone is not it: Node rejects a
 * connect to a name with several addresses (`localhost` on a dual-stack host)
 * with an AggregateError whose own message is EMPTY and whose per-address
 * failures sit in `errors`, and node-pg hands that through unchanged -- so a
 * refused connection read as "Error: " with nothing after it.
 */
export function errorMessage(err: unknown): string {
  const text = ownOrNestedMessage(err);
  if (text !== "" || !(err instanceof Error)) return text;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && code !== "" ? code : err.name;
}

/** An error's message, else its nested errors' distinct messages; "" when none says anything. */
function ownOrNestedMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (err.message !== "") return err.message;
  const nested = (err as { errors?: unknown }).errors;
  if (!Array.isArray(nested)) return "";
  return [...new Set(nested.map(ownOrNestedMessage).filter((m) => m !== ""))].join("; ");
}

const NO_TRANSACTION_BLOCK_HINT =
  "this server runs every statement inside a transaction block, with or without ALLOW_WRITES, " +
  "so it cannot run this one. Run it outside this server (psql, a migration tool).";

/**
 * Postgres `detail` strings that quote row values: unique/exclusion violations
 * (`Key (email)=(a@b.com) already exists.`) and check-constraint failures
 * (`Failing row contains (1, secret, ...)`). Those are the same values the
 * audit log keeps out, so formatPgError drops them rather than echo them into
 * a tool response.
 *
 * Suppressed BY SQLSTATE (integrity-constraint class 23) as well as by the
 * English text shapes: postgres translates its messages under a non-English
 * `lc_messages`, and a PL/pgSQL `RAISE ... USING DETAIL` can quote row values
 * with no recognizable prefix -- the state still says the detail came from a
 * constraint failure. `23` covers 23502 not-null, 23503 foreign key, 23505
 * unique, 23514 check, 23P01 exclusion.
 */
const ROW_VALUE_DETAIL = /^Key \(|Failing row contains/;

function detailQuotesRowValues(detail: string, code: string | undefined): boolean {
  if (ROW_VALUE_DETAIL.test(detail)) return true;
  return code?.startsWith("23") === true;
}

/**
 * Whether a 25006 (read-only) failure is for a statement that also refuses a
 * transaction block, so ALLOW_WRITES=1 would only trade it for a 25001.
 * PostgreSQL checks read-only first for these (measured on PG18 under BEGIN
 * READ ONLY); VACUUM, ALTER SYSTEM, CLUSTER and REINDEX CONCURRENTLY report
 * 25001 straight away and need nothing here.
 *
 * The command tag in "cannot execute <TAG> in a read-only transaction" is not
 * translated, so it is read from the message. A database or tablespace is
 * never created or dropped in a transaction block. For an index or a partition
 * detach only the CONCURRENTLY form refuses one, and the tag does not show it,
 * so that needs the SQL; the pattern wants the keyword where the grammar puts
 * it, and a comment in between just keeps the ALLOW_WRITES advice.
 */
function refusesTransactionBlock(message: string, sql: string | undefined): boolean {
  const tag = /\b(CREATE|DROP|ALTER) (DATABASE|TABLESPACE|INDEX|TABLE)\b/.exec(message);
  if (tag === null) return false;
  const [, verb, object] = tag;
  if (object === "DATABASE" || object === "TABLESPACE") return verb !== "ALTER";
  if (sql === undefined) return false;
  if (object === "INDEX") return verb !== "ALTER" && /\bindex\s+concurrently\b/i.test(sql);
  return verb === "ALTER" && /\bdetach\s+partition\s+\S+\s+concurrently\b/i.test(sql);
}

/**
 * `sql`, when given, is the statement that failed: it lets a read-only refusal
 * of CREATE INDEX CONCURRENTLY get the transaction-block explanation instead of
 * advice to set ALLOW_WRITES that cannot work.
 *
 * `readOnlyTransaction` is true when the failing statement ran inside this
 * server's own `BEGIN READ ONLY` (runReadOnly). With ALLOW_WRITES set it
 * decides what a 25006 means: there, the tool itself is read-only (pg_readonly
 * stays so whatever the flag says); anywhere else, the read-only came from the
 * server (a hot standby) or the role (default_transaction_read_only = on), and
 * ALLOW_WRITES cannot lift either.
 */
export function formatPgError(err: unknown, sql?: string, readOnlyTransaction = false): string {
  if (!(err instanceof Error)) return String(err);
  // This server's own refusals are already complete sentences.
  if (err instanceof GuardError) return err.message;

  const errObj = err as Error & { code?: string; detail?: string; hint?: string };
  const parts: string[] = [errorMessage(err)];
  if (errObj.code) parts.push(`(code: ${errObj.code})`);
  // Postgres detail strings quote row values (`Key (email)=(a@b.com) already
  // exists.`, `Failing row contains (...)`), which the audit log deliberately
  // keeps out (see audit.ts). A unique-violation or check-constraint detail is
  // exactly that leak, so suppress the detail when it has those shapes (or
  // carries a constraint-failure SQLSTATE, whatever the server's locale); keep
  // detail and hint for errors that do not echo row data.
  if (errObj.detail && !detailQuotesRowValues(errObj.detail, errObj.code)) parts.push(`detail: ${errObj.detail}`);
  if (errObj.hint) parts.push(`hint: ${errObj.hint}`);

  // SQLSTATE 25001: the statement refuses to run inside a transaction block
  // (VACUUM, CREATE INDEX CONCURRENTLY, CREATE DATABASE, ALTER SYSTEM, ...).
  // The single-statement runners always open one, ALLOW_WRITES or not. The
  // hint closes with the one route that CAN run such a statement: pg_batch's
  // autocommit mode, under ALLOW_WRITES.
  if (errObj.code === "25001") {
    parts.push(
      `-- ${NO_TRANSACTION_BLOCK_HINT} To run it through this server, use \`pg_batch\` with mode autocommit (requires ALLOW_WRITES=1).`,
    );
  }

  // Read-only enforcement: postgres returns SQLSTATE 25006 for writes inside
  // a READ ONLY transaction. Rewrite that to something the LLM can act on --
  // unless the statement is one ALLOW_WRITES would not let through either.
  if (errObj.code === "25006") {
    if (refusesTransactionBlock(err.message, sql)) {
      return `Blocked by read-only mode, but ALLOW_WRITES=1 would not help: ${NO_TRANSACTION_BLOCK_HINT} Original error: ${err.message}`;
    }
    if (isWritesAllowed()) {
      // Advice to set a flag that is already set sends the agent in a loop.
      if (readOnlyTransaction) {
        return `Write blocked: this call runs in a READ ONLY transaction whatever ALLOW_WRITES says (pg_readonly always does). Run the write through pg_query. Original error: ${err.message}`;
      }
      return `Write blocked: the server or the role forces read-only (a hot standby, or default_transaction_read_only = on for this role or database), so ALLOW_WRITES=1, which is already set, cannot help. Connect to the primary or use a role that may write. Original error: ${err.message}`;
    }
    return `Write blocked: this server is in read-only mode. Set ALLOW_WRITES=1 in the MCP server env to enable DML/DDL. Original error: ${err.message}`;
  }

  return parts.join(" ");
}

/**
 * The SQLSTATEs with which postgres says "this statement cannot be a cursor",
 * and so the only DECLARE failures that may fall back to a direct run.
 *
 * Measured on PostgreSQL 15, 17 and 18 over 69 statement classes, identical on
 * all three: `42601` for everything the DECLARE grammar rejects (DDL, DML with
 * or without RETURNING, MERGE, EXPLAIN, SHOW, SET, utility commands, a
 * multi-statement string, an empty one), and `0A000` for a data-modifying CTE.
 * Every other DECLARE failure in that set -- 42P01, 42703, 42883, 22012, 42P18,
 * 08P01 -- failed the same way on a direct run, so rethrowing it changes no
 * outcome.
 *
 * It used to be "any DECLARE failure", which also caught the failures that are
 * about the ATTEMPT and not the statement. DECLARE plans the query and locks
 * every relation it reads, so a statement blocked on a table lock is blocked
 * inside DECLARE -- and a cancel (57014) landing there was swallowed: the SQL
 * was sent again, outside the row cap, and the caller later got rows back from
 * a query that had been cancelled. A statement timeout got a second full
 * timeout the same way (3000 ms configured, 6003 ms measured), and a terminate
 * had its 57P01 replaced by the error of a ROLLBACK TO sent down the dead
 * socket, leaving the audit line with no SQLSTATE.
 */
const NOT_CURSORABLE_SQLSTATES: ReadonlySet<string> = new Set(["42601", "0A000"]);

function isNotCursorable(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && NOT_CURSORABLE_SQLSTATES.has(code);
}

/**
 * Run user SQL with a memory-bounded fetch.
 *
 * Without this wrapper, node-pg materializes the entire result set into
 * Node memory before our `MAX_ROWS` slice runs -- so a payload like
 * `SELECT * FROM big1 CROSS JOIN big2` could OOM the MCP process before
 * the `statement_timeout` fired. Truncation was output-only, not
 * fetch-bounded.
 *
 * The fix: wrap the user SQL in a server-side `DECLARE ... CURSOR FOR`,
 * fetch only `maxRows + 1` rows, close the cursor. Postgres now does the
 * heavy lifting and we never hold more than the response size in Node.
 *
 * Not every statement is cursorable -- DECLARE only takes a SELECT-shaped
 * statement. We wrap the attempt in a SAVEPOINT so a DECLARE failure doesn't
 * abort the outer transaction; on the fallback path we execute the SQL
 * directly. Those statements are not row-bounded (`... RETURNING` can return
 * any number of rows), so {@link StatementGuard}'s byte limit is what bounds
 * them, and it also covers a few very wide rows on the cursor path.
 *
 * A cursor only evaluates the rows it is asked for. That is the point on a
 * read-only path, but a COMMITting caller must not commit a statement that ran
 * part way (`SELECT my_write_fn(id) FROM big` would call the function for
 * maxRows + 1 rows and commit those). `completeStatement` makes a truncated
 * FETCH finish the statement server-side with `MOVE FORWARD ALL`, which
 * evaluates every remaining row and ships none of them (measured: a nextval()
 * over 5000 rows, FETCH 11 then MOVE, leaves last_value at 5000). The deadline
 * covers it like any other statement in the guarded body.
 *
 * `planUnboundPlaceholders` is for EXPLAIN (GENERIC_PLAN) with no params: see
 * {@link RunUserSqlOptions}.
 */
async function runUserQueryBounded(
  client: pg.PoolClient,
  sql: string,
  params: unknown[],
  maxRows: number,
  options: { completeStatement?: boolean; planUnboundPlaceholders?: boolean } = {},
): Promise<{ result: pg.QueryResult; viaCursor: boolean }> {
  await client.query("SAVEPOINT __pgmcp_sp");
  // Track where in the pipeline we are. If DECLARE itself fails the user SQL
  // has not executed yet, so a direct exec cannot double-execute anything --
  // but it is only RIGHT when postgres said the statement cannot be a cursor
  // (see NOT_CURSORABLE_SQLSTATES). If DECLARE succeeded and a later step
  // (FETCH / CLOSE / RELEASE) threw, the user SQL already ran; re-running it
  // could double-execute side effects.
  let declareSucceeded = false;
  try {
    await client.query({
      text: `DECLARE __pgmcp_cur NO SCROLL CURSOR FOR ${sql}`,
      values: params,
      queryMode: "extended",
    } as UserQueryConfig);
    declareSucceeded = true;
    const fetched = await client.query(`FETCH ${maxRows + 1} FROM __pgmcp_cur`);
    // A short FETCH already ran the statement to its end; only a full one
    // leaves rows unevaluated. Not inside the CLOSE try below: a failure here
    // is the statement's own failure and must abort the commit.
    if (options.completeStatement && fetched.rows.length > maxRows) {
      await client.query("MOVE FORWARD ALL IN __pgmcp_cur");
    }
    try {
      await client.query("CLOSE __pgmcp_cur");
    } catch {
      // CLOSE on a still-open cursor should not fail in normal flow;
      // a stale-cursor edge here doesn't change correctness because the
      // outer txn rollback below releases the cursor too.
    }
    await client.query("RELEASE SAVEPOINT __pgmcp_sp");
    // viaCursor: `fetched.command` is the FETCH tag, not the user statement's.
    // Callers use this to omit `command` rather than report a wrong one.
    return { result: fetched, viaCursor: true };
  } catch (err) {
    if (declareSucceeded) {
      // FETCH / CLOSE / RELEASE failed -- the user SQL already executed
      // inside the cursor. Re-throw so the outer transaction rolls back
      // instead of silently re-executing the statement.
      throw err;
    }
    if (!isNotCursorable(err)) {
      // DECLARE failed for a reason that is not about cursorability: a cancel
      // or timeout, a terminate, a deadlock, a dead socket, or a statement that
      // is simply wrong. Surface THAT error, once. Sending the SQL again would
      // swallow the interrupt, and nothing more may be sent on this connection
      // if it is gone -- the caller's transaction cleanup handles both.
      throw err;
    }
    // Not cursorable, and no user SQL has run. Roll back the savepoint and
    // retry on the direct-exec path.
    await client.query("ROLLBACK TO SAVEPOINT __pgmcp_sp");
    const unbound = options.planUnboundPlaceholders === true && params.length === 0;
    // The savepoint is kept across the direct run only when a bind-count
    // failure there is the expected answer (see below): it is what clears it.
    if (!unbound) await client.query("RELEASE SAVEPOINT __pgmcp_sp");
    // Direct exec: the command tag postgres returns here IS the user's
    // statement tag (CREATE TABLE, INSERT, ...), so it's safe to surface.
    let direct: pg.QueryResult;
    try {
      direct = await client.query({
        text: sql,
        values: params,
        queryMode: "extended",
      } as UserQueryConfig);
    } catch (directErr) {
      if (!unbound || !UNBOUND_PLACEHOLDER_PROOF.has(sqlState(directErr) ?? "")) throw directErr;
      // Either code proves the text is ONE statement whose `$n` placeholders
      // have no values (see UNBOUND_PLACEHOLDER_PROOF). That proof is what makes the simple
      // protocol safe here -- it would otherwise run stacked statements, and a
      // `COMMIT` among them would end the READ ONLY transaction. The text sent
      // below is the identical string the proof was made on, and it is never
      // given values: a bound NULL makes `col = $1` provably false and
      // collapses the plan to a zero-cost Result.
      await client.query("ROLLBACK TO SAVEPOINT __pgmcp_sp");
      await client.query("RELEASE SAVEPOINT __pgmcp_sp");
      // No values and no queryMode: pg sends a zero-value query on the simple
      // protocol, the only one on which GENERIC_PLAN can leave `$n` unbound.
      const simple = (await client.query({ text: sql })) as pg.QueryResult | pg.QueryResult[];
      // A single statement yields one result; an array would mean the proof
      // above did not hold, and nothing of it is returned.
      if (Array.isArray(simple)) throw new Error("expected one statement, the server returned several results");
      return { result: simple, viaCursor: false };
    }
    if (unbound) await client.query("RELEASE SAVEPOINT __pgmcp_sp");
    return { result: direct, viaCursor: false };
  }
}

/**
 * The SQLSTATEs that prove an extended-protocol run with no values failed on a
 * SINGLE statement whose `$n` placeholders are unbound. postgres checks for a
 * multi-command string (42601, "cannot insert multiple commands into a prepared
 * statement") in exec_parse_message right after parsing, before anything below
 * can be raised, so reaching either one means that check passed:
 *
 * - 08P01 (protocol_violation) comes from BIND, the last step -- "bind message
 *   supplies 0 parameters, but prepared statement requires 1".
 * - 42P18 (indeterminate_datatype) comes from parse analysis, when a placeholder
 *   has no type to infer: `$2 IS NULL`, or a numbering gap (`oid = $2` with no
 *   `$1`). The simple protocol plans such text under GENERIC_PLAN (measured on
 *   PostgreSQL 19.0), so it needs the same path.
 *
 * Compared against the structured `code`, never the message text, which echoes
 * identifiers out of the statement. tools/index-advisor.ts:assertSingleStatement
 * relies on the same proof.
 */
export const UNBOUND_PLACEHOLDER_PROOF: ReadonlySet<string> = new Set(["08P01", "42P18"]);

/**
 * One audit line for one agent statement (no-op unless POSTGRES_AUDIT_LOG /
 * POSTGRES_AUDIT_LOG_FILE is set). It exists as its own wrapper so all three
 * user-SQL paths record the statement identically -- one path quietly missing
 * the audit is the failure an inline call at each site invites, and a partial
 * trail is the kind an operator only discovers during an incident.
 *
 * `run` is EVERYTHING the statement needs in order to execute -- checking the
 * connection out of the pool, `BEGIN`, the hook savepoint and `setup`, and
 * only then the statement itself through runUserQueryBounded -- not just that
 * last step. The line is written whichever of them fails, so a call that got
 * no connection, or whose `BEGIN` or hypothetical-index setup was refused,
 * still records the SQL the agent asked to run: `ok: false`, with the code of
 * the failure where there is one. Auditing only the statement left exactly
 * those calls silent, and only them: runInternal connects inside its audited
 * step, so against a refused connection every tool that starts with a catalog
 * query wrote its `ok: false` line while pg_query, pg_readonly and pg_explain
 * -- the tools the trail exists for -- wrote nothing (#42). A pg_explain whose
 * hypothetical index could not be created was the same shape: five statements
 * sent, an error returned, and one line, the `ok: true` HypoPG check.
 *
 * Because the span is a single wrapper, a failure is logged once: nothing
 * inside it audits on its own (hooks query the client directly). The cost is
 * that `ms` on a `user` line runs from the checkout to the statement's
 * completion, so it includes waiting for a pooled connection and the
 * transaction setup, as `internal` lines already could.
 *
 * `source: "user"` separates agent-supplied SQL from the internal catalog
 * queries runInternal / withSharedClient record.
 */
async function auditUserStatement<T extends { result: pg.QueryResult }>(
  sql: string,
  params: unknown[],
  run: () => Promise<T>,
  rowCountOf: (outcome: T) => number | null = ({ result }) => result.rowCount ?? result.rows.length,
): Promise<T> {
  return auditQuery(
    { source: "user", sql, paramCount: params.length },
    run,
    // Default: rows as postgres reported them: the affected-row count on the
    // direct-exec path, and on the cursor path the bounded FETCH count
    // (maxRows + 1 at most) -- the true total is unknowable there by design,
    // exactly as QueryResult.rowCount documents. A dry run passes its own
    // accessor: its transaction is rolled back, so the rows it reports are
    // not rows postgres wrote.
    rowCountOf,
  );
}

// Type-name resolution is decorative: a failure here must not lose the user's
// successful query result. Fall back to an empty map so fields still carry
// dataTypeID, just without the human-readable dataTypeName.
//
// Exported only for unit-test access -- the failure mode (pg_type query
// throws) is hard to engineer against a real database without
// permission-restricted roles, so a unit test passes a stub client that
// rejects. Not part of the public API; do not rely on this from outside
// the package.
export async function safeResolveTypeNames(
  client: TypeNameRunner,
  fields: { dataTypeID: number }[],
): Promise<Record<number, string>> {
  try {
    return await resolveTypeNames(client, [...new Set(fields.map((f) => f.dataTypeID))]);
  } catch (err) {
    console.error(`[postgres-mcp] type-name resolution failed: ${errorMessage(err)}`);
    return {};
  }
}

// `viaCursor` is REQUIRED, deliberately: defaulting it would make "surface the
// FETCH tag / rewrite rowCount" the silent fallback for any future call site
// that forgets to pass it, which is exactly the bug this parameter exists to
// prevent.
//
// Columns sharing a name (`SELECT a.id, b.id ...`, two unaliased `count(*)`)
// get a `_warnings` entry: node-pg builds each row as an object keyed by column
// name, so the later column has already overwritten the earlier one by the time
// the rows reach this function, and `fields` listing both is the only trace.
// The values are gone, so the honest answer is to say so and how to get them.
//
// Exported only for unit-test access, like safeResolveTypeNames.
export function toQueryResult(
  result: pg.QueryResult,
  maxRows: number,
  typeNames: Record<number, string>,
  viaCursor: boolean,
): QueryResult {
  const truncated = result.rows.length > maxRows;
  const rows = truncated ? result.rows.slice(0, maxRows) : result.rows;
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const f of result.fields) (seen.has(f.name) ? repeated : seen).add(f.name);
  return {
    rows,
    // Cursor path only: we deliberately FETCH maxRows + 1 to detect
    // truncation, so `result.rowCount` is one MORE than what we return --
    // consumers saw rowCount=1001 next to 1000 rows. Report what's in `rows`.
    //
    // The direct-exec path must NOT be rewritten. There `rowCount` is the
    // affected-row count, which is independent of how many rows came back:
    // `INSERT ... RETURNING` is non-cursorable (DECLARE rejects it with
    // 42601), so a 10-row insert truncated to 3 must still report 10 rows
    // affected. Collapsing it to rows.length told the caller 3 rows were
    // written when 10 were committed.
    rowCount: truncated && viaCursor ? rows.length : result.rowCount,
    fields: result.fields.map((f) => {
      const name = typeNames[f.dataTypeID];
      return name !== undefined
        ? { name: f.name, dataTypeID: f.dataTypeID, dataTypeName: name }
        : { name: f.name, dataTypeID: f.dataTypeID };
    }),
    // See QueryResult.command -- omitted on the cursor path because the tag
    // there describes the FETCH, not the user's statement.
    ...(viaCursor ? {} : { command: result.command }),
    ...(truncated ? { truncated: true } : {}),
    ...(repeated.size > 0
      ? {
          _warnings: [
            `Result columns share a name (${[...repeated].map((n) => JSON.stringify(n)).join(", ")}), so each row ` +
              "holds only the LAST column of that name; the earlier ones are missing from `rows` although " +
              "`fields` lists them. Give each column a distinct alias (AS ...) and re-run to get every value.",
          ],
        }
      : {}),
  };
}

/**
 * Optional in-transaction hooks. `setup` runs after BEGIN, before user SQL.
 * `teardown` runs in `finally` (always executed) so it can clean up
 * session-scoped state (e.g. HypoPG hypothetical indexes) even on error.
 *
 * **teardown runs INSIDE the transaction, after a `ROLLBACK TO` the savepoint
 * taken before `setup`.** The path is BEGIN -> SAVEPOINT -> setup -> user SQL
 * -> (`finally`) ROLLBACK TO -> teardown -> ROLLBACK. The ROLLBACK TO is what
 * lets teardown run whatever the user's SQL did to the transaction: a failed
 * statement leaves it aborted, and an aborted transaction refuses everything
 * but ROLLBACK / ROLLBACK TO with SQLSTATE 25P02. Inside matters for
 * session-scoped state behind a transaction-mode pooler (PgBouncer, which the
 * README lists as supported): a backend is pinned to this connection only
 * until the transaction ends, so a `hypopg_reset()` sent after the ROLLBACK
 * could reach a different backend than the one holding the indexes, and
 * report success. Anything `setup` did that IS transactional is undone by
 * the ROLLBACK TO before teardown sees it.
 *
 * A teardown that fails leaves the session in a state the next borrower of
 * this pooled connection would inherit. It is retried once (a cancel or a
 * statement timeout landing on a trivially fast cleanup is the realistic
 * transient), after another `ROLLBACK TO` the hook savepoint -- which survives
 * a ROLLBACK TO, and clears the abort the failure caused. If the retry fails
 * too, the session's own backend is terminated from inside the transaction
 * and the connection is destroyed instead of reused; stderr says so at every
 * step. The call's own result is never replaced by a teardown failure. See
 * {@link terminateOwnBackend} for why the backend itself is ended.
 *
 * **Reserved savepoint names:** `runUserQueryBounded` opens
 * `SAVEPOINT __pgmcp_sp` around the user SQL and `RELEASE`s it at the end,
 * and the hook savepoint above is `__pgmcp_hooks`. Hooks MUST NOT create a
 * savepoint with either name -- the inner `RELEASE` would unwind hook-owned
 * state too. If you need a savepoint inside a hook, pick any other name.
 */
export interface RunHooks {
  setup?: (client: pg.PoolClient) => Promise<void>;
  teardown?: (client: pg.PoolClient) => Promise<void>;
  /**
   * Whether `setup` left session state that `teardown` has to remove. Read
   * when the transaction is finished: `false` skips the teardown -- there is
   * nothing to undo, and a cleanup that cannot run (HypoPG present but not
   * callable by this role) must not escalate to terminating a backend that
   * holds nothing. Absent means "assume it did".
   */
  sessionStateCreated?: () => boolean;
}

/** See {@link RunHooks}: taken before `setup`, rolled back to before `teardown`. */
const HOOK_SAVEPOINT = "__pgmcp_hooks";

/**
 * Check a client out of the pool with an `error` listener attached for as long
 * as it is checked out.
 *
 * pg-pool listens for `error` on IDLE clients (and forwards it to the pool's
 * own `error` event, logged in getPool), but it removes that listener when a
 * client is checked out and only re-adds it on release. node-pg emits `error`
 * on the client when its socket dies -- a backend terminated by a DBA, an
 * `idle_in_transaction_session_timeout`, a network drop -- and an
 * EventEmitter with no `error` listener THROWS from the emit, out of the
 * socket callback, as an uncaught exception that ends this process. Measured
 * on PostgreSQL 15: `pg_terminate_backend` on a checked-out client raised two
 * uncaught exceptions with no listener and none with one, and the query in
 * flight was rejected either way.
 *
 * The listener only logs. pg has already rejected the query in flight and
 * marked the client unqueryable, and pg-pool destroys an unqueryable client on
 * release, so there is nothing else for it to do. `release(err)` destroys the
 * client instead of pooling it, for a caller that left session state behind.
 *
 * This is the ONLY place a client may be checked out. It is exported for the
 * one tool that needs the raw client rather than a runner -- pg_kill, whose
 * NOTICE listener has to sit on the connection the signal runs on. pg_kill
 * used to call `getPool().connect()` itself and so had no listener: a
 * connection that dropped during its round trip ended the process (7 of 7),
 * where the same drop under pg_readonly returned an error and kept serving. A
 * test pins `getPool().connect()` to this function.
 */
export interface Checkout {
  client: pg.PoolClient;
  /** Hand the connection back, or destroy it when a reason is given. */
  release: (discard?: Error) => void;
  /**
   * Tell the listener this process is about to end the connection itself, so
   * the socket closing afterwards is reported as that and not as a surprise.
   * `action` finishes "connection closed after this process ...".
   */
  expectClose: (action?: string) => void;
}

export async function acquireClient(): Promise<Checkout> {
  const client = await getPool().connect();
  let closeAction: string | undefined;
  const onError = (err: Error): void => {
    if (closeAction !== undefined) {
      console.error(`[postgres-mcp] connection closed after this process ${closeAction}: ${errorMessage(err)}`);
      return;
    }
    console.error(`[postgres-mcp] connection error on a checked-out client: ${errorMessage(err)}`);
  };
  client.on("error", onError);
  return {
    client,
    expectClose: (action = "terminated its own backend") => {
      closeAction = action;
    },
    release: (discard) => {
      if (discard) console.error(`[postgres-mcp] discarding pooled connection: ${discard.message}`);
      // Removed after release. pg-pool re-attaches its own idle listener as
      // the first thing release() does, so the order is not load-bearing; it
      // just keeps the checkout's listener on for the whole checkout.
      client.release(discard);
      client.removeListener("error", onError);
    },
  };
}

/**
 * The statement that makes a discard reach the backend through any pooler.
 *
 * `release(err)` ends this process's socket. Connected straight to Postgres
 * that is the backend, and session state dies with it. Behind a
 * transaction-mode pooler (PgBouncer, which the README lists as supported) it
 * is only the link to the pooler: the backend goes back into the pooler's
 * pool with whatever a failed cleanup left on it -- HypoPG hypothetical
 * indexes, for the callers here -- and hands it to its next client, which
 * plans against indexes that do not exist. Nothing sent AFTER the transaction
 * ends can fix that, because the pooler may route it to a different backend.
 *
 * Terminating the session's own backend from INSIDE the transaction is pinned
 * to the right one, needs no privilege (any role may end its own session --
 * measured as a non-superuser on PostgreSQL 15 and 18, inside `BEGIN READ
 * ONLY`, after a `ROLLBACK TO` had cleared an aborted state), and the pooler
 * sees the server connection close and drops it. The caller's statement is
 * refused with SQLSTATE 57P01 and the socket closes, which is the point.
 * Reserved for a cleanup that already failed twice on a live connection: the
 * backend is otherwise worth keeping, and on a dead socket there is no
 * backend left to reach.
 */
export const TERMINATE_OWN_BACKEND_SQL = "SELECT pg_terminate_backend(pg_backend_pid())";

/**
 * Whether an error came back from a live server -- a SQLSTATE means Postgres
 * answered -- rather than from a socket that is gone. A SQLSTATE is exactly
 * five characters from `[0-9A-Z]`. That shape matters: node-pg hands a socket
 * failure to the query in flight as the raw Node error, whose `code` is a
 * string too (`ECONNRESET`, `EPIPE`, `ETIMEDOUT`), and a plain "Connection
 * terminated unexpectedly" or "not queryable" error carries no code at all.
 */
export function isServerError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code);
}

/** SQLSTATE of a server error, or undefined for anything else. */
export function sqlState(err: unknown): string | undefined {
  return isServerError(err) ? (err as { code: string }).code : undefined;
}

/**
 * Send {@link TERMINATE_OWN_BACKEND_SQL} and say whether the backend is gone.
 *
 * The server's answer to it IS a rejection -- SQLSTATE 57P01 "terminating
 * connection due to administrator command", then the socket closes -- so that
 * means it worked. A connection error in its place means the socket closed
 * after the statement went out, which is also the backend ending. Any other
 * SQLSTATE is a refusal: the statement was refused (an aborted transaction,
 * 25P02) or the role may not (42501), and the backend is still there.
 */
async function terminateOwnBackend(
  client: pg.PoolClient,
): Promise<{ terminated: true } | { terminated: false; error: string }> {
  try {
    await client.query(TERMINATE_OWN_BACKEND_SQL);
    return { terminated: true };
  } catch (err) {
    const code = sqlState(err);
    if (code === "57P01" || code === undefined) return { terminated: true };
    return { terminated: false, error: errorMessage(err) };
  }
}

/**
 * Clears what a ROLLBACK leaves on a session: prepared statements, session
 * advisory locks, LISTEN registrations, temp tables, and committed SET / SET
 * ROLE from a write call. The next call must not inherit any of it from a pooled
 * connection. Settings from the startup packet (statement_timeout,
 * application_name) are the session defaults, so they survive.
 *
 * It cannot run inside a transaction, so behind a transaction-mode pooler it may
 * reach a different backend from the one just used. That is harmless, but it
 * does not clean the original: configure `server_reset_query_always = 1` there
 * (see the README). PgBouncer behaviour here is reasoned from its documentation
 * and has not been tested.
 */
export const SESSION_RESET_SQL = "DISCARD ALL";

/** Why the connection must be destroyed, when the reset failed. */
async function resetSession(client: pg.PoolClient): Promise<Error | undefined> {
  try {
    await client.query(SESSION_RESET_SQL);
    return undefined;
  } catch (err) {
    return new Error(`session reset failed: ${errorMessage(err)}`);
  }
}

const RESULT_TOO_LARGE_CODE = "PGMCP_RESULT_TOO_LARGE";
const DEADLINE_CODE = "PGMCP_DEADLINE";
const CANCELLED_CODE = "PGMCP_CANCELLED";

/** Upper bound on each step of the out-of-band terminate. */
const TERMINATE_TIMEOUT_MS = 5_000;

/** The guard gave up on this statement and the connection is gone. */
class StatementAbortError extends GuardError {
  /**
   * True when the request was already cancelled before anything was sent for
   * this call. The checkout was never touched (or BEGIN was never sent), so it
   * is released back to the pool without a discard reason instead of being
   * destroyed.
   */
  neverSent = false;
}

/** The pre-send refusal for a request the client cancelled before it ran. */
function preSendCancelError(): StatementAbortError {
  const err = new StatementAbortError(
    "Request was cancelled by the client before the statement was sent.",
    CANCELLED_CODE,
  );
  err.neverSent = true;
  return err;
}

/**
 * End a backend from a separate connection. Not from the pool: when a deadline
 * fires the pool may be exhausted by exactly the statements being timed out.
 * The pid comes from inside the transaction, so behind a pooler it names the
 * real backend; `client.processID` would be the pooler's. A role may always
 * terminate its own sessions.
 *
 * `stillWanted` is checked after the connect: by then the guarded statement
 * may have settled, put the connection back in the pool and been borrowed by
 * a concurrent call -- sending the terminate then would kill an innocent
 * query. It returns false when the terminate was skipped for that reason.
 */
async function terminateBackend(pid: number, stillWanted: () => boolean = () => true): Promise<boolean> {
  const sql = "SELECT pg_terminate_backend($1) AS terminated";
  let client: pg.Client | undefined;
  try {
    client = new pg.Client({
      ...connectionConfig(),
      connectionTimeoutMillis: Math.min(getConnectionTimeoutMs(), TERMINATE_TIMEOUT_MS),
      query_timeout: TERMINATE_TIMEOUT_MS,
    });
    // A socket error here must not become an uncaught 'error' event.
    client.on("error", () => {});
    const connected = client;
    await connected.connect();
    if (!stillWanted()) return false;
    const res = await auditQuery(
      { source: "internal", sql, paramCount: 1 },
      () => connected.query<{ terminated: boolean }>(sql, [pid]),
      (r) => r.rowCount ?? r.rows.length,
    );
    return res.rows[0]?.terminated === true;
  } catch (err) {
    console.error(
      // errorMessage: this connect is a fresh one, and a refused connect to a
      // dual-stack `localhost` is an AggregateError with an empty message.
      `[postgres-mcp] could not terminate backend ${pid}: ${errorMessage(err)}`,
    );
    return false;
  } finally {
    client?.end().catch(() => {});
  }
}

/**
 * Request cancellation: the MCP request's AbortSignal reaches a tool handler as
 * `ctx.mcpReq.signal`. mcp-wrapper.ts establishes it in this AsyncLocalStorage
 * for the duration of the handler call, and the guards below read it via
 * {@link currentRequestSignal}. Undefined outside a wrapped MCP tool call
 * (direct handler tests, internal callers), which means cancellation is inert.
 */
const requestSignalContext = new AsyncLocalStorage<AbortSignal | undefined>();

/** Run `fn` with `signal` as the current request's AbortSignal (if any). */
export function runWithRequestSignal<T>(signal: AbortSignal | undefined, fn: () => T): T {
  if (signal === undefined) return fn();
  return requestSignalContext.run(signal, fn);
}

/** The AbortSignal of the MCP request currently being handled, if any. */
export function currentRequestSignal(): AbortSignal | undefined {
  return requestSignalContext.getStore();
}

/**
 * Cancel a backend from a separate connection with `pg_cancel_backend($1)`
 * instead of terminating it: the statement in flight stops with SQLSTATE 57014
 * ("canceling statement due to user request") and the session itself survives.
 * Used for MCP request cancellation, where the client gave up but nothing is
 * wrong with the connection. Same out-of-band connection as terminateBackend
 * (not from the pool).
 */
async function cancelBackend(pid: number, stillWanted: () => boolean = () => true): Promise<boolean> {
  const sql = "SELECT pg_cancel_backend($1) AS cancelled";
  let client: pg.Client | undefined;
  try {
    client = new pg.Client({
      ...connectionConfig(),
      connectionTimeoutMillis: Math.min(getConnectionTimeoutMs(), TERMINATE_TIMEOUT_MS),
      query_timeout: TERMINATE_TIMEOUT_MS,
    });
    client.on("error", () => {});
    const connected = client;
    await connected.connect();
    if (!stillWanted()) return false;
    const res = await auditQuery(
      { source: "internal", sql, paramCount: 1 },
      () => connected.query<{ cancelled: boolean }>(sql, [pid]),
      (r) => r.rowCount ?? r.rows.length,
    );
    return res.rows[0]?.cancelled === true;
  } catch (err) {
    console.error(`[postgres-mcp] could not cancel backend ${pid}: ${errorMessage(err)}`);
    return false;
  } finally {
    client?.end().catch(() => {});
  }
}

/**
 * Backend pid plus the session's `standard_conforming_strings`, in ONE round
 * trip (both are session-level and stable inside the transaction). See
 * {@link StatementGuard.identifyBackend}.
 */
const BACKEND_SESSION_SQL =
  "SELECT pg_backend_pid() AS pid, current_setting('standard_conforming_strings') AS standard_conforming_strings";

/**
 * Whether the read-only statement scanner has to agree with the server parser
 * about this text. sql-guard.ts reads string literals assuming
 * `standard_conforming_strings=on`; with it off a backslash escapes the next
 * character instead of standing for itself. Every other quoting form (`E'...'`,
 * dollar quotes, `U&"..."` identifiers) behaves the same under both settings,
 * so a statement with no backslash in it is parsed identically either way; this
 * is the exact condition under which the session setting must be checked.
 */
function needsStringSettingCheck(sql: string): boolean {
  return sql.includes("\\");
}

/** The socket under a pg client; absent on test doubles. */
interface ClientSocket {
  on(event: "data", fn: (chunk: Buffer) => void): unknown;
  removeListener(event: "data", fn: (chunk: Buffer) => void): unknown;
  destroy(): unknown;
}

/**
 * Limits on one user-SQL call that hold whatever the statement does:
 *
 *   - a deadline, because `statement_timeout` is a server setting that a
 *     function catching `query_canceled` can outlive. It terminates the backend,
 *     since closing the socket alone leaves a busy backend running.
 *   - a byte limit counted on the socket, because node-pg assembles a whole row
 *     in memory before anything above it sees the row: only the raw stream can
 *     stop a result that is still arriving, on the cursor path and the direct
 *     one alike.
 *   - the MCP request's AbortSignal (see {@link currentRequestSignal}), which
 *     reuses the deadline's abort shape but cancels the backend with
 *     `pg_cancel_backend` so only the statement stops, not the session.
 *
 * Each one ends with the socket destroyed, which also rolls the transaction
 * back server-side.
 */
class StatementGuard {
  abortError: StatementAbortError | undefined;
  readonly aborted: Promise<never>;
  private rejectAborted: (err: Error) => void = () => {};
  private backendPid: number | undefined;
  private stopped = false;
  private deadlineFired = false;
  private readonly timer: ReturnType<typeof setTimeout>;
  private dataListener: ((chunk: Buffer) => void) | undefined;
  private cancelListener: (() => void) | undefined;
  private cancelSignal: AbortSignal | undefined;
  /**
   * Resolves once an out-of-band report (deadline or cancellation) has
   * finished saying what happened to the backend. Always resolved for aborts
   * that need no such report (byte limit, or no deadline/cancel fired), so
   * awaiting it is a no-op there.
   */
  private outcomeDone: Promise<void> = Promise.resolve();
  private finishOutcome: () => void = () => {};

  constructor(
    private readonly checkout: Checkout,
    private readonly deadlineMs: number,
    signal: AbortSignal | undefined = currentRequestSignal(),
  ) {
    this.aborted = new Promise<never>((_, reject) => {
      this.rejectAborted = reject;
    });
    this.aborted.catch(() => {});
    // Deliberately NOT unref'd: an unref'd deadline never fires when nothing
    // else holds the event loop, and the guard would then never abort. Holding
    // the loop open past shutdown is not a risk in practice -- index.ts exits
    // via process.exit right after shutdown() -- so a pending timer cannot keep
    // the process alive.
    this.timer = setTimeout(() => void this.onDeadline(), deadlineMs);
    // Removed in stop(), which runGuarded calls in its finally, so a completed
    // request leaves no listener on the client's signal.
    if (signal !== undefined) {
      this.cancelSignal = signal;
      this.cancelListener = () => void this.onCancel();
      signal.addEventListener("abort", this.cancelListener, { once: true });
    }
  }

  private socket(): ClientSocket | undefined {
    return (this.checkout.client as unknown as { connection?: { stream?: ClientSocket } }).connection?.stream;
  }

  /**
   * Must run inside the transaction, where a pooler keeps the backend pinned.
   *
   * With `checkStrings` (any user-SQL path when the statement contains a
   * backslash -- the only case where the setting can change how postgres parses
   * it, see {@link needsStringSettingCheck}), the same round trip also reads
   * `current_setting('standard_conforming_strings')`, and a session that is
   * not `on` is REFUSED here: sql-guard.ts assumes `on`, so with it off a
   * backslash in a string literal parses differently on the server than in the
   * scanner. Without `checkStrings` the pid-only query is sent unchanged, so
   * existing statement-sequence assertions and stubs are unaffected. A stub
   * that answers without the column is read as "on": only an explicit value
   * other than the server's `on` refuses.
   */
  async identifyBackend(checkStrings = false): Promise<void> {
    if (!checkStrings) {
      const res = await this.checkout.client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const pid = Number(res?.rows?.[0]?.pid);
      this.backendPid = Number.isInteger(pid) && pid > 0 ? pid : undefined;
      return;
    }
    const res = await this.checkout.client.query<{ pid: number; standard_conforming_strings?: string }>(
      BACKEND_SESSION_SQL,
    );
    const row = res?.rows?.[0];
    const pid = Number(row?.pid);
    this.backendPid = Number.isInteger(pid) && pid > 0 ? pid : undefined;
    if (row?.standard_conforming_strings !== undefined && row.standard_conforming_strings !== "on") {
      throw new GuardError(
        `Refused: this session has standard_conforming_strings="${row.standard_conforming_strings}", and the ` +
          "read-only statement checks assume it is on, so a backslash in a string literal could hide a blocked " +
          "statement. Fix it on the role or database (`ALTER ROLE <role> SET standard_conforming_strings = on`) " +
          "or remove it from DATABASE_URL (`options=-c standard_conforming_strings=off`).",
        BLOCKED_CODE,
      );
    }
  }

  limitResultBytes(maxBytes: number): void {
    const socket = this.socket();
    if (!socket) return;
    let received = 0;
    this.dataListener = (chunk) => {
      received += chunk.length;
      if (received > maxBytes) {
        this.abort(
          new StatementAbortError(
            `Result exceeded POSTGRES_MAX_RESULT_BYTES (${maxBytes} bytes), so the statement was stopped, its ` +
              "transaction rolled back and the connection closed. Select fewer or narrower columns, or add a " +
              "LIMIT. If you need more, raise POSTGRES_MAX_RESULT_BYTES in the MCP server env.",
            RESULT_TOO_LARGE_CODE,
          ),
        );
      }
    };
    socket.on("data", this.dataListener);
  }

  private async onDeadline(): Promise<void> {
    if (this.stopped || this.deadlineFired || this.abortError) return;
    this.deadlineFired = true;
    // Assigned before abort() below, so runGuarded's catch -- which can only
    // observe abortError from this point on -- always awaits the real one.
    this.outcomeDone = new Promise<void>((resolve) => {
      this.finishOutcome = resolve;
    });
    // Close the socket BEFORE waiting on the out-of-band terminate: the
    // destroy is what stops an oversized result from buffering here and the
    // statement from working server-side, and the terminate round trip can
    // take seconds. Only the reporting of the outcome waits for it, which is
    // why the rejection is deferred to the end -- runGuarded's catch awaits
    // outcomeDone first, so the message is final before anyone reads it.
    // A local, not this.abortError: the top-of-function guard narrows the
    // field to undefined for the rest of this method.
    const deadlineError = new StatementAbortError(
      `Query exceeded the ${this.deadlineMs} ms client-side deadline, and the connection was closed. ` +
        "Narrow the query, or raise POSTGRES_STATEMENT_TIMEOUT_MS and POSTGRES_QUERY_DEADLINE_MS in the MCP server env.",
      DEADLINE_CODE,
    );
    this.abort(deadlineError, false);
    const pid = this.backendPid;
    try {
      // Still-wanted check: `stopped` means runGuarded already finished and
      // released the checkout, so this pid's backend is back in circulation
      // and a terminate could land on an innocent query. Today the deferred
      // rejection below keeps runGuarded blocked for exactly this round trip,
      // so the check cannot fire -- it is the invariant that lets the order
      // above (destroy first, report later) survive a future refactor.
      const terminated = pid !== undefined && (await terminateBackend(pid, () => !this.stopped));
      const outcome = terminated
        ? `backend ${pid} was terminated`
        : pid === undefined
          ? "its backend could not be identified and may keep running until the server stops it"
          : `backend ${pid} could NOT be terminated and may keep running until the server stops it`;
      deadlineError.message =
        `Query exceeded the ${this.deadlineMs} ms client-side deadline: ${outcome}, and the connection was closed. ` +
        "Narrow the query, or raise POSTGRES_STATEMENT_TIMEOUT_MS and POSTGRES_QUERY_DEADLINE_MS in the MCP server env.";
    } finally {
      if (!this.stopped) this.rejectAborted(deadlineError);
      this.finishOutcome();
    }
  }

  /**
   * The client cancelled its MCP request while the statement was running.
   * Same shape as onDeadline -- close the socket first so the driver stops
   * buffering, report the backend's fate out of band, hold the checkout until
   * that report is done -- but the backend is CANCELLED rather than
   * terminated: a client giving up is not a reason to end a session. Cleanup
   * treats it like any other StatementAbortError (connection discarded, audit
   * line ok:false with PGMCP_CANCELLED).
   */
  private async onCancel(): Promise<void> {
    if (this.stopped || this.abortError) return;
    this.outcomeDone = new Promise<void>((resolve) => {
      this.finishOutcome = resolve;
    });
    const cancelError = new StatementAbortError(
      "Request was cancelled by the client, and the connection was closed.",
      CANCELLED_CODE,
    );
    this.abort(cancelError, false, "cancelled a statement for the client");
    const pid = this.backendPid;
    try {
      const cancelled = pid !== undefined && (await cancelBackend(pid, () => !this.stopped));
      const outcome = cancelled
        ? `backend ${pid} was cancelled`
        : pid === undefined
          ? "its backend could not be identified and may keep running until the server stops it"
          : `backend ${pid} could NOT be cancelled and may keep running until the server stops it`;
      cancelError.message = `Request was cancelled by the client: ${outcome}, and the connection was closed.`;
    } finally {
      if (!this.stopped) this.rejectAborted(cancelError);
      this.finishOutcome();
    }
  }

  private abort(err: StatementAbortError, reject = true, action = "stopped a statement over its limit"): void {
    if (this.stopped || this.abortError) return;
    this.abortError = err;
    this.checkout.expectClose(action);
    this.socket()?.destroy();
    if (reject) this.rejectAborted(err);
  }

  /** Wait for a deadline's out-of-band report before its error is handed on. */
  async outcomeReported(): Promise<void> {
    await this.outcomeDone;
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    if (this.dataListener) this.socket()?.removeListener("data", this.dataListener);
    this.dataListener = undefined;
    // removeEventListener, not the signal's removeListener: AbortSignal is an
    // EventTarget and only guarantees the standard method.
    if (this.cancelListener !== undefined) {
      this.cancelSignal?.removeEventListener("abort", this.cancelListener);
      this.cancelListener = undefined;
    }
  }
}

/**
 * Run `body` under a {@link StatementGuard}. An abort wins the race even if the
 * driver never settles the query in flight, and is what the caller sees in
 * place of the connection error that the abort itself causes.
 */
async function runGuarded<T>(checkout: Checkout, body: (guard: StatementGuard) => Promise<T>): Promise<T> {
  const signal = currentRequestSignal();
  // Already cancelled before anything was sent: refuse here rather than
  // opening the transaction and racing the cancel wipeout. Marked neverSent so
  // the caller releases the untouched checkout instead of discarding it.
  if (signal?.aborted === true) {
    throw preSendCancelError();
  }
  const guard = new StatementGuard(checkout, getQueryDeadlineMs(), signal);
  const work = body(guard);
  // After an abort nobody is left to observe the rejection this will produce.
  work.catch(() => {});
  try {
    return await Promise.race([work, guard.aborted]);
  } catch (err) {
    // The socket error the abort itself causes usually settles `work` first,
    // so branch on the abort, not on which promise won. A deadline defers its
    // rejection until the out-of-band terminate has reported (onDeadline);
    // only then is the message final. No abort: the caller's own error.
    if (guard.abortError !== undefined) await guard.outcomeReported();
    throw guard.abortError ?? err;
  } finally {
    guard.stop();
  }
}

/** What {@link finishTransaction} leaves the checkout in. */
interface FinishOutcome {
  /** Why the connection must be destroyed rather than pooled, if it must. */
  discard?: Error;
  /**
   * The connection can no longer run anything: the backend was terminated, or
   * the socket died during cleanup. Whatever still has to run after this
   * (type-name resolution) goes through the pool instead.
   */
  connectionEnded: boolean;
}

/**
 * End a transaction one of the user-SQL runners opened: ROLLBACK TO the hook
 * savepoint, run `teardown` inside the still-open transaction, then ROLLBACK.
 * See {@link RunHooks} for why this order and what happens when teardown fails.
 */
async function finishTransaction(
  checkout: Checkout,
  state: { began: boolean; hookSavepoint: boolean },
  hooks: RunHooks,
): Promise<FinishOutcome> {
  const { client } = checkout;
  if (!state.began) return { connectionEnded: false };
  let failure: Error | undefined;
  let lastError: unknown;
  const attempt = async (what: string, fn: () => Promise<unknown>): Promise<boolean> => {
    try {
      await fn();
      return true;
    } catch (err) {
      lastError = err;
      const message = `${what} failed: ${errorMessage(err)}`;
      // Every failure is logged; the first one is the discard reason.
      if (failure) console.error(`[postgres-mcp] ${message}`);
      failure ??= new Error(message);
      return false;
    }
  };
  const rollbackTo = (what: string) => attempt(what, () => client.query(`ROLLBACK TO SAVEPOINT ${HOOK_SAVEPOINT}`));
  // A dead socket answers nothing; the failure's shape says which it was.
  const connectionEnded = () => failure !== undefined && !isServerError(lastError);

  // The hook savepoint is taken before setup, so without it setup never ran.
  // And setup may have run and created nothing -- HypoPG present but not
  // callable by this role fails the first create with 42883. In both cases
  // there is nothing for teardown to undo; sending it anyway would only fail
  // (25P02, or the same 42883) and, worse, escalate over a clean backend.
  const teardown = hooks.teardown;
  const dirty = teardown !== undefined && state.hookSavepoint && (hooks.sessionStateCreated?.() ?? true);
  if (teardown && dirty) {
    const cleaned =
      (await rollbackTo("hook savepoint rollback")) && (await attempt("teardown", () => teardown(client)));
    if (!cleaned && isServerError(lastError)) {
      // A live server refused the cleanup. The failure aborted the
      // transaction; the hook savepoint survived the earlier ROLLBACK TO, so
      // it can clear the abort again for one retry.
      const firstFailure = failure?.message ?? "unknown";
      const retried =
        (await rollbackTo("hook savepoint rollback (retry)")) &&
        (await attempt("teardown (retry)", () => teardown(client)));
      if (retried) {
        console.error(
          `[postgres-mcp] teardown failed (${firstFailure}) and succeeded on retry; the connection is kept`,
        );
        failure = undefined;
      } else if (isServerError(lastError)) {
        // Refused twice by a live server. Discarding the connection is not
        // enough behind a pooler (see TERMINATE_OWN_BACKEND_SQL), so the
        // backend itself is ended -- from inside the transaction, which the
        // retry's failure aborted again, so one more ROLLBACK TO first.
        checkout.expectClose();
        let refusal: string | undefined;
        if (await rollbackTo("hook savepoint rollback (before terminate)")) {
          const outcome = await terminateOwnBackend(client);
          if (outcome.terminated) {
            console.error("[postgres-mcp] terminated own backend after a cleanup that failed twice");
            // No ROLLBACK: the backend, and with it the transaction, is gone.
            return {
              discard: new Error(`teardown failed twice, backend terminated: ${firstFailure}`),
              connectionEnded: true,
            };
          }
          refusal = outcome.error;
        } else {
          refusal = `the transaction could not be cleared first: ${errorMessage(lastError)}`;
        }
        console.error(`[postgres-mcp] own backend NOT terminated -- ${refusal}`);
        await attempt("ROLLBACK", () => client.query("ROLLBACK"));
        return {
          discard: new Error(
            `teardown failed twice and the backend could not be terminated (${refusal}); connection discarded: ${firstFailure}`,
          ),
          connectionEnded: connectionEnded(),
        };
      }
    }
  }
  await attempt("ROLLBACK", () => client.query("ROLLBACK"));
  // Only on a clean finish: any failure above already destroys the connection.
  if (failure === undefined) await attempt("session reset", () => client.query(SESSION_RESET_SQL));
  return { discard: failure, connectionEnded: connectionEnded() };
}

/**
 * The effective limits one user-SQL call runs under, after applying the
 * per-call `max_rows` / `timeout_ms` requests on top of the environment caps.
 * `limits` is the `QueryResult.limits` payload: present only when a request
 * was CLAMPED, so a caller that got what it asked for sees no extra field.
 */
interface EffectiveLimits {
  maxRows: number;
  /** Per-call statement_timeout to install in the transaction, or undefined to leave the env setting. */
  localStatementTimeoutMs: number | undefined;
  limits: QueryLimits | undefined;
}

/**
 * Resolve one call's `max_rows` / `timeout_ms` against the configured caps.
 * Both may only LOWER the effective limit: a request above `POSTGRES_MAX_ROWS`
 * or the configured statement timeout is clamped to the cap and reported in
 * `limits`, never rejected and never able to raise the server's own ceiling.
 */
function effectiveLimits(requested: { max_rows?: number; timeout_ms?: number } | undefined): EffectiveLimits {
  const envMaxRows = getMaxRows();
  const envTimeoutMs = getStatementTimeoutMs();
  const limits: QueryLimits = {};
  // The Zod schemas already reject a non-positive or fractional value; a
  // direct caller (tests, library use) bypasses them, and `timeout_ms: 0`
  // would mean NO timeout in postgres while `max_rows: 0` would truncate
  // every result to nothing. Only a positive integer request is honoured.
  const positiveInt = (value: number | undefined): number | undefined =>
    value !== undefined && Number.isInteger(value) && value >= 1 ? value : undefined;
  const reqMax = positiveInt(requested?.max_rows);
  const maxRows = reqMax !== undefined && reqMax < envMaxRows ? reqMax : envMaxRows;
  if (reqMax !== undefined && reqMax > envMaxRows) {
    limits.max_rows = maxRows;
    limits.requested_max_rows = reqMax;
  }
  const reqTimeout = positiveInt(requested?.timeout_ms);
  // GUC ceiling (2^31-1 ms) as well as the env value: anything above either
  // would make SET LOCAL raise out_of_range (22023) instead of running.
  const timeoutCap = Math.min(envTimeoutMs, MAX_LIMIT_VALUE);
  let localStatementTimeoutMs: number | undefined;
  if (reqTimeout !== undefined) {
    if (reqTimeout > timeoutCap) {
      limits.timeout_ms = timeoutCap;
      limits.requested_timeout_ms = reqTimeout;
    } else {
      localStatementTimeoutMs = reqTimeout;
    }
  }
  return {
    maxRows,
    localStatementTimeoutMs,
    limits: Object.keys(limits).length > 0 ? limits : undefined,
  };
}

/**
 * The shared body of {@link runReadOnly} and {@link runReadWriteRollback}:
 * open the transaction, run the hooks and the user SQL inside it, end it, and
 * only THEN resolve type names -- the pg_type read is a catalog query that
 * needs no transaction, and running it before the ROLLBACK would hold the
 * user statement's locks (row locks, for an EXPLAIN ANALYZE of DML) across an
 * extra round trip on a cold cache.
 *
 * On the read-only branch, the session's `standard_conforming_strings` is
 * checked in the same round trip as the backend pid (see
 * {@link assertStandardConformingStrings}). A role-level `ALTER ROLE ... SET
 * standard_conforming_strings = off` would otherwise make sql-guard's literal
 * scanner disagree with the server's parser, so a statement it approves could
 * mean something else to postgres.
 */
async function runUserSqlInTransaction(
  begin: string,
  sql: string,
  params: unknown[],
  hooks: RunHooks,
  readOnly: boolean,
  options: RunUserSqlOptions = {},
): Promise<ApiResponse<QueryResult>> {
  const { maxRows, localStatementTimeoutMs, limits } = effectiveLimits(options);
  const maxBytes = getMaxResultBytes();
  const state = { began: false, hookSavepoint: false };
  // Assigned inside the audited span, so it is still undefined when the pool
  // refused a connection: nothing to finish or release then.
  let checkout: Checkout | undefined;
  let outcome: { result: pg.QueryResult; viaCursor: boolean } | undefined;
  let failed: ApiResponse<QueryResult> | undefined;
  let aborted: StatementAbortError | undefined;
  try {
    // The checkout and the transaction setup sit INSIDE the audited span; see
    // auditUserStatement for why. Whatever fails in here is the statement's
    // one `ok: false` line.
    outcome = await auditUserStatement(sql, params, async () => {
      // Already cancelled by the client before anything was sent: refuse here
      // (inside the audited span, so the refusal still gets its audit line)
      // without checking out a connection that would only be thrown away.
      if (currentRequestSignal()?.aborted === true) throw preSendCancelError();
      // Inside the audited span, so a refused statement leaves its line too.
      if (readOnly) assertReadOnlyStatement(sql);
      checkout = await acquireClient();
      const { client } = checkout;
      return runGuarded(checkout, async (guard) => {
        await client.query(begin);
        state.began = true;
        // Per-call timeout: SET LOCAL is transaction-scoped, so it dies with
        // the ROLLBACK this path always ends with and never reaches the pool's
        // next borrower. Applied before any user SQL is sent.
        if (localStatementTimeoutMs !== undefined) {
          await client.query(`SET LOCAL statement_timeout = ${localStatementTimeoutMs}`);
        }
        // When the statement contains a backslash, the same round trip also
        // returns the session's standard_conforming_strings, and a session with
        // it off is refused before the user's SQL is sent -- on EVERY path, not
        // just read-only: EXPLAIN ANALYZE with ALLOW_WRITES=1 scans the caller's
        // SQL with the same scanner before this run, and the rollback path is
        // no weaker than pg_readonly.
        await guard.identifyBackend(needsStringSettingCheck(sql));
        if (hooks.teardown) {
          await client.query(`SAVEPOINT ${HOOK_SAVEPOINT}`);
          state.hookSavepoint = true;
        }
        if (hooks.setup) await hooks.setup(client);
        guard.limitResultBytes(maxBytes);
        return runUserQueryBounded(client, sql, params, maxRows, {
          planUnboundPlaceholders: options.planUnboundPlaceholders,
        });
      });
    });
  } catch (err) {
    failed = { ok: false, error: formatPgError(err, sql, readOnly) };
    aborted = err instanceof StatementAbortError ? err : undefined;
  }
  // No connection: the pool refused one, or DATABASE_URL is unset. Returned
  // like every other failure, as runInternal returns its own. It propagated
  // as an exception while the checkout sat before the try; the MCP wrapper
  // shaped both into the same error envelope.
  if (checkout === undefined) return failed ?? { ok: false, error: "no connection" };
  const { client, release } = checkout;
  // The guard already closed this connection; there is nothing to finish on it.
  // Unless the request was cancelled before anything was sent: a healthy,
  // untouched checkout goes back to the pool, not into the discard log.
  if (aborted) {
    release(aborted.neverSent ? undefined : aborted);
    return failed ?? { ok: false, error: aborted.message };
  }
  const finished = await finishTransaction(checkout, state, hooks);
  try {
    if (failed || !outcome) return failed ?? { ok: false, error: "no result" };
    // A checkout whose connection is gone cannot answer the catalog read; any
    // pooled connection can.
    const typeNames = await safeResolveTypeNames(finished.connectionEnded ? getPool() : client, outcome.result.fields);
    return {
      ok: true,
      data: { ...toQueryResult(outcome.result, maxRows, typeNames, outcome.viaCursor), ...(limits ? { limits } : {}) },
    };
  } finally {
    release(finished.discard);
  }
}

/** Per-call options for {@link runReadOnly}. */
export interface RunUserSqlOptions {
  /**
   * The SQL is an `EXPLAIN (GENERIC_PLAN)` whose `$n` placeholders are left
   * unbound on purpose. The extended protocol cannot run that (BIND refuses a
   * parameter-count mismatch, 08P01; parse analysis refuses a placeholder with
   * no inferable type, 42P18) and binding dummy values would change the plan.
   * With this set and no params, either failure from the usual extended-protocol
   * run is taken as proof the text is a single statement (see
   * UNBOUND_PLACEHOLDER_PROOF),
   * and the identical text is then run on the simple protocol in the same
   * READ ONLY transaction, under the same statement checks, deadline and
   * byte cap. Any other failure is returned as it is.
   */
  planUnboundPlaceholders?: boolean;
  /** Per-call row cap. Only lowers POSTGRES_MAX_ROWS; a higher value is clamped and reported in `limits`. */
  max_rows?: number;
  /**
   * Per-call statement timeout in ms, installed with `SET LOCAL statement_timeout`.
   * Only lowers POSTGRES_STATEMENT_TIMEOUT_MS; a higher value is clamped and
   * reported in `limits`. The client-side wall-clock deadline still applies.
   */
  timeout_ms?: number;
}

/**
 * Run user-provided SQL in a READ ONLY transaction. Always rolls back.
 *
 * The user SQL is sent with `queryMode: 'extended'` so pg uses the extended
 * query protocol unconditionally (even when `params` is an empty array).
 * The extended protocol limits a request to a single statement, which blocks
 * the stacked-query injection pattern that defeated the archived reference
 * server -- payloads like `COMMIT; DROP SCHEMA x CASCADE;` would otherwise
 * end the READ ONLY transaction mid-stream and run DDL in autocommit.
 * See: https://securitylabs.datadoghq.com/articles/mcp-vulnerability-case-study-SQL-injection-in-the-postgresql-mcp-server/
 *
 * The one exception is {@link RunUserSqlOptions.planUnboundPlaceholders}, which
 * reaches the simple protocol only after the extended protocol has proved the
 * identical text is a single statement.
 */
export async function runReadOnly(
  sql: string,
  params: unknown[] = [],
  hooks: RunHooks = {},
  options: RunUserSqlOptions = {},
): Promise<ApiResponse<QueryResult>> {
  return runUserSqlInTransaction("BEGIN READ ONLY", sql, params, hooks, true, options);
}

/** The refusal every write-gated runner returns when ALLOW_WRITES is off. */
const WRITES_DISABLED_ERROR =
  "Write blocked: ALLOW_WRITES is not set. Set ALLOW_WRITES=1 in the MCP server env to enable DML/DDL.";

/** Per-call options shared by {@link runReadWrite} and {@link runReadWriteRollback}. */
export interface RunWriteOptions {
  /** Per-call row cap. Only lowers POSTGRES_MAX_ROWS; a higher value is clamped and reported in `limits`. */
  max_rows?: number;
  /** Per-call statement timeout in ms (SET LOCAL). Only lowers POSTGRES_STATEMENT_TIMEOUT_MS. */
  timeout_ms?: number;
}

/**
 * Run user-provided SQL in a read-write transaction. Requires ALLOW_WRITES=1.
 *
 * There is no autocommit path: the statement always runs after `BEGIN` and a
 * savepoint, so one that refuses a transaction block (VACUUM, CREATE INDEX
 * CONCURRENTLY, CREATE DATABASE, ALTER SYSTEM) fails with 25001 here too.
 * formatPgError says so.
 *
 * The COMMIT is inside the audited span: it is what decides whether the write
 * happened, and a failure there (a deferred constraint's 23503, a 40001) has
 * to be the statement's `ok: false` line, not follow an `ok: true` one.
 */
export async function runReadWrite(
  sql: string,
  params: unknown[] = [],
  options: RunWriteOptions = {},
): Promise<ApiResponse<QueryResult>> {
  if (!isWritesAllowed()) return { ok: false, error: WRITES_DISABLED_ERROR };
  const { maxRows, localStatementTimeoutMs, limits } = effectiveLimits(options);
  const maxBytes = getMaxResultBytes();
  // Assigned inside the audited span (see runUserSqlInTransaction), so a
  // refused connection leaves it undefined: nothing to roll back or release.
  let checkout: Checkout | undefined;
  // Set when this connection must not go back to the pool.
  let discard: Error | undefined;
  // A request cancelled before anything was sent: the checkout is untouched,
  // so it goes back to the pool rather than being discarded.
  let neverSent = false;
  try {
    const { client, result, viaCursor } = await auditUserStatement(sql, params, async () => {
      if (currentRequestSignal()?.aborted === true) throw preSendCancelError();
      checkout = await acquireClient();
      const { client } = checkout;
      const bounded = await runGuarded(checkout, async (guard) => {
        await client.query("BEGIN");
        if (localStatementTimeoutMs !== undefined) {
          await client.query(`SET LOCAL statement_timeout = ${localStatementTimeoutMs}`);
        }
        // No statement scan runs on this path (ALLOW_WRITES), so there is no
        // scanner-vs-server disagreement to guard against here.
        await guard.identifyBackend();
        guard.limitResultBytes(maxBytes);
        // completeStatement: this transaction COMMITs, so a truncated result
        // must not leave the statement part-way evaluated.
        return runUserQueryBounded(client, sql, params, maxRows, { completeStatement: true });
      });
      await client.query("COMMIT");
      return { client, ...bounded };
    });
    const typeNames = await safeResolveTypeNames(client, result.fields);
    return {
      ok: true,
      data: { ...toQueryResult(result, maxRows, typeNames, viaCursor), ...(limits ? { limits } : {}) },
    };
  } catch (err) {
    if (err instanceof StatementAbortError) {
      if (err.neverSent) neverSent = true;
      else discard = err;
    } else if (checkout !== undefined) {
      try {
        await checkout.client.query("ROLLBACK");
      } catch {
        // Ignore - best effort.
      }
    }
    return { ok: false, error: formatPgError(err, sql) };
  } finally {
    if (checkout !== undefined) {
      // A committed SET ROLE would otherwise reach the next call on this
      // connection, read-only ones included. A cancellation before anything
      // was sent left nothing to reset.
      if (!neverSent) discard ??= await resetSession(checkout.client);
      checkout.release(discard);
    }
  }
}

/**
 * Run SQL in a read-write transaction that always rolls back. Used by
 * EXPLAIN ANALYZE on write statements AND by `pg_query` with `dry_run: true`:
 * postgres needs the write to execute so ANALYZE can report actual row counts
 * and timing (or so the dry run can return the rows / affected count), but
 * nothing may be committed. Requires ALLOW_WRITES=1 because we still need to
 * lift the READ ONLY guard to let the write run at all.
 *
 * `dryRunReport` attaches `rolled_back: true` and a `note` saying nothing was
 * committed. EXPLAIN ANALYZE does not set it: its result is a plan, not the
 * statement's own outcome.
 */
export async function runReadWriteRollback(
  sql: string,
  params: unknown[] = [],
  hooks: RunHooks = {},
  options: RunWriteOptions & { dryRunReport?: boolean } = {},
): Promise<ApiResponse<QueryResult>> {
  if (!isWritesAllowed()) return { ok: false, error: WRITES_DISABLED_ERROR };
  const res = await runUserSqlInTransaction("BEGIN", sql, params, hooks, false, options);
  if (!options.dryRunReport || !res.ok || !res.data) return res;
  return {
    ...res,
    data: {
      ...res.data,
      rolled_back: true,
      note: "dry_run: the statement ran inside a transaction that was always rolled back; nothing was committed.",
    },
  };
}

/**
 * Run an internal, trusted read-only query (used by introspection tools).
 * Does not wrap in a READ ONLY transaction because the SQL is fixed and
 * parameterized by us, not the caller.
 */
export async function runInternal<T extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<ApiResponse<T[]>> {
  try {
    // source: "internal" -- catalog SQL this server composes, not agent SQL.
    // Without the distinction one pg_schemas call reads in the audit log like
    // a dozen statements the agent issued.
    const result = await auditQuery(
      { source: "internal", sql, paramCount: params.length },
      () => getPool().query<T>(sql, params),
      (r) => r.rowCount ?? r.rows.length,
    );
    return { ok: true, data: result.rows };
  } catch (err) {
    return { ok: false, error: formatPgError(err) };
  }
}

// ─── pg_batch: multi-statement scripts ───────────────────────────────────

/** How {@link runBatch} treats the script it was given. */
export type BatchMode = "commit" | "rollback" | "autocommit";

/** One statement's outcome inside a `pg_batch` call. */
export interface BatchStatementResult {
  /** 0-based position of the statement in the script. */
  index: number;
  /** The statement's first keyword, uppercased (`SELECT`, `CREATE`, ...); `UNKNOWN` when it starts with something else. */
  verb: string;
  /**
   * Postgres command tag, present only on the direct-exec path. Absent when
   * the statement ran on the cursor path: there the driver's tag is the FETCH,
   * the same reason QueryResult.command is omitted there.
   */
  command?: string;
  /** Rows AFFECTED for DML (never rewritten for truncation), rows returned on the cursor path. */
  rowCount: number | null;
  /** Returned rows, capped at the effective max_rows. Empty for non-row statements. */
  rows: Record<string, unknown>[];
  fields: { name: string; dataTypeID: number; dataTypeName?: string }[];
  /** Present and true only when the statement's rows hit the effective max_rows cap. */
  truncated?: boolean;
  /** Present only for an autocommit statement that was committed: the statement ran outside a transaction. */
  committed?: boolean;
  _warnings?: string[];
}

// ─── splitter / runner ───────────────────────────────────────────────────

/** What one statement in a batch came out as: the result, or postgres's refusal. */
interface BatchOutcome {
  result?: pg.QueryResult;
  viaCursor?: boolean;
  error?: string;
}

/** The `pg_batch` response payload. */
export interface BatchResult {
  mode: BatchMode;
  /** True for the rollback mode: the transaction was rolled back, nothing committed. */
  rolled_back: boolean;
  note: string;
  /** Statements the splitter found in the script, IN ORDER. */
  statements: BatchStatementResult[];
  /** Position, text and error of the first statement that failed. Present only on failure (never null/absent-as-success). */
  failed?: { index: number; sql: string; error: string };
  /** Autocommit only: indices of statements that already committed. Present in autocommit mode even on success. */
  committed?: number[];
  /** Present only when a per-call limit was clamped to the configured cap. */
  limits?: QueryLimits;
}

/**
 * Split a SQL script into its top-level statements, on the same lexical rules
 * PostgreSQL uses. NOT a parser: it only needs to find the semicolons that
 * end a statement, so it must skip over everything that can CONTAIN one:
 *
 *   - `'...'` string literals (with `''` escapes), `E'...'` (with `\'`),
 *     `U&'...'`, `B'...'`, `X'...'`, `N'...'`
 *   - `"..."` quoted identifiers (with `""` escapes) and `U&"..."` identifiers
 *   - `$$...$$` and `$tag$...$tag$` dollar-quoted bodies -- the shape PL/pgSQL
 *     function bodies use; `$1` is a parameter, not a tag
 *   - `-- ...` line comments and slash-star ... star-slash block comments,
 *     which NEST in PostgreSQL
 *   - parentheses, so a `;` inside `CREATE RULE ... DO (a; b)` is not a split
 *
 * Entries that are empty after trimming (a trailing `;`, repeated `;`, a
 * script that is only comments) are dropped. Returned text is trimmed.
 */
export function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let start = 0;
  let depth = 0;
  let i = 0;
  const push = (end: number): void => {
    const text = sql.slice(start, end).trim();
    // A slice that is only whitespace or comments is not a statement (postgres
    // reads it as an empty query), so drop it.
    if (text !== "" && hasSqlContent(text)) out.push(text);
  };
  const isIdentStart = (ch: string | undefined): boolean =>
    ch !== undefined && ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch >= "\u0080");
  const isIdentPart = (ch: string | undefined): boolean =>
    isIdentStart(ch) || (ch !== undefined && ch >= "0" && ch <= "9") || ch === "$";
  const skipQuoted = (from: number, quote: string, backslash: boolean): number => {
    let j = from;
    while (j < sql.length) {
      if (backslash && sql[j] === "\\") {
        j += 2;
      } else if (sql[j] === quote) {
        if (sql[j + 1] === quote) j += 2;
        else return j + 1;
      } else {
        j++;
      }
    }
    return j;
  };
  const dollarTag = (at: number): string | null => {
    let j = at + 1;
    const first = sql[j];
    if (first !== "$") {
      if (!isIdentStart(first)) return null;
      while (j < sql.length && sql[j] !== "$" && isIdentPart(sql[j])) j++;
      if (sql[j] !== "$") return null;
    }
    return sql.slice(at, j + 1);
  };
  while (i < sql.length) {
    const ch = sql[i] as string;
    if (ch === "'") {
      i = skipQuoted(i + 1, "'", false);
    } else if (ch === '"') {
      i = skipQuoted(i + 1, '"', false);
    } else if (ch === "$") {
      // A `$` after an identifier character is part of the identifier (`a$b$c`
      // is a legal postgres name), not a dollar-quote opener: the tag form is
      // only legal where a token can start.
      const tag = isIdentPart(sql[i - 1]) ? null : dollarTag(i);
      if (tag === null) {
        i++; // a $1 parameter, a $ in an identifier, or a stray dollar
      } else {
        const close = sql.indexOf(tag, i + tag.length);
        i = close === -1 ? sql.length : close + tag.length;
      }
    } else if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n" && sql[i] !== "\r") i++;
    } else if (ch === "/" && sql[i + 1] === "*") {
      let nest = 1;
      i += 2;
      while (i < sql.length && nest > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          nest++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          nest--;
          i += 2;
        } else {
          i++;
        }
      }
    } else if (
      ch === "e" ||
      ch === "E" ||
      ch === "b" ||
      ch === "B" ||
      ch === "x" ||
      ch === "X" ||
      ch === "n" ||
      ch === "N"
    ) {
      // Prefix forms: E'...' (backslash escapes), B'...' / X'...' / N'...'
      // (plain quotes). Only when the prefix is a whole token.
      if (sql[i + 1] === "'" && !isIdentPart(sql[i - 1])) {
        i = skipQuoted(i + 2, "'", ch === "e" || ch === "E");
      } else {
        i++;
      }
    } else if ((ch === "u" || ch === "U") && sql[i + 1] === "&" && !isIdentPart(sql[i - 1])) {
      // U&'...' (string) and U&"..." (identifier): backslash escapes inside.
      if (sql[i + 2] === "'") {
        i = skipQuoted(i + 3, "'", true);
      } else if (sql[i + 2] === '"') {
        i = skipQuoted(i + 3, '"', true);
      } else {
        i++;
      }
    } else {
      if (ch === "(") depth++;
      else if (ch === ")") depth = Math.max(0, depth - 1);
      else if (ch === ";" && depth === 0) {
        push(i);
        start = i + 1;
      }
      i++;
    }
  }
  push(sql.length);
  return out;
}

/** True when a trimmed statement slice has anything besides whitespace and comments. */
function hasSqlContent(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      i++;
    } else if (ch === "-" && text[i + 1] === "-") {
      i += 2;
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
    } else if (ch === "/" && text[i + 1] === "*") {
      let nest = 1;
      i += 2;
      while (i < text.length && nest > 0) {
        if (text[i] === "/" && text[i + 1] === "*") {
          nest++;
          i += 2;
        } else if (text[i] === "*" && text[i + 1] === "/") {
          nest--;
          i += 2;
        } else {
          i++;
        }
      }
    } else {
      return true;
    }
  }
  return false;
}

/**
 * True for `ROLLBACK [WORK|TRANSACTION] TO [SAVEPOINT] name` -- the only
 * spellings postgres accepts (measured on PG 19: `ROLLBACK AND CHAIN TO s1` is
 * a syntax error, so the `AND CHAIN` form is NOT listed here). These do not
 * end the transaction, so `pg_batch` allows them; a bare `ROLLBACK` is refused.
 * Tokenized through the guard's trivia skipper, not a regex on raw text: a
 * regex anchored `^ROLLBACK` refused `/* c *\/ ROLLBACK TO SAVEPOINT s1`, which
 * postgres accepts.
 */
function isRollbackToSavepoint(stmt: string): boolean {
  const w = leadingWords(stmt, 3);
  return w[0] === "ROLLBACK" && (w[1] === "TO" || ((w[1] === "WORK" || w[1] === "TRANSACTION") && w[2] === "TO"));
}

/**
 * Run a multi-statement script. `pg_batch`'s backend.
 *
 * Gating: a batch is a write tool even when every statement happens to be a
 * SELECT -- it opens a write transaction or runs statements outside one -- so
 * ALLOW_WRITES is required and the refusal is the same one `pg_query`'s write
 * path returns (`WRITES_DISABLED_ERROR`). With writes enabled the single
 * `pg_query` write path applies no statement scan, and neither do `commit`
 * and `autocommit` here: the splitter sends each entry as ONE statement on the
 * extended protocol, so a stacked `COMMIT; DROP ...` cannot hide inside one.
 * `rollback` is the preview mode and gets the same extra guard `pg_explain`
 * applies to EXPLAIN ANALYZE with writes enabled: `findBlockedFunction` per
 * statement, so a function whose effect lands outside the transaction
 * (`dblink*`, `pg_terminate_backend`, `set_config`, ...) is refused before it
 * runs rather than merely uncommitted.
 *
 * Modes:
 *   - `commit`: one explicit BEGIN ... COMMIT. The first error rolls the whole
 *     script back. Statements that already ran keep their results in
 *     `statements`; the failure's index + text + error go in `failed`.
 *   - `rollback`: the same, but ends in ROLLBACK instead of COMMIT. Nothing is
 *     committed; rows come back so a migration can be previewed.
 *   - `autocommit`: each statement runs on its own, outside any transaction
 *     block, so VACUUM / CREATE INDEX CONCURRENTLY work. On the first failure
 *     nothing after it runs; `committed` lists the indices that already ran
 *     and cannot be undone.
 *
 * Limits: the whole call runs under ONE StatementGuard (the wall-clock deadline
 * and the socket byte cap cover the script in total), the effective max_rows
 * caps each statement's returned rows, and `timeout_ms` is applied per
 * statement: `SET LOCAL statement_timeout` inside the transaction for
 * commit/rollback, and a session `SET statement_timeout` (restored afterwards,
 * and again by the closing DISCARD ALL) for autocommit, which has no
 * transaction to scope it to.
 */
export async function runBatch(
  sql: string,
  mode: BatchMode,
  options: RunWriteOptions = {},
): Promise<ApiResponse<BatchResult>> {
  if (!isWritesAllowed()) return { ok: false, error: WRITES_DISABLED_ERROR };
  const statements = splitSqlStatements(sql);
  if (statements.length === 0) {
    return {
      ok: false,
      error: "No SQL statements found: the script is empty or contains only whitespace, semicolons and comments.",
    };
  }
  if (mode === "rollback") {
    for (const stmt of statements) {
      const fn = findBlockedFunction(stmt);
      if (fn !== null) {
        return {
          ok: false,
          error: formatPgError(
            new GuardError(
              `Blocked in rollback mode: \`${fn}\` acts outside the transaction or runs SQL from text, so a ` +
                "rollback would not undo it. Remove the call, or run the script in commit mode if you really " +
                "need it (the ALLOW_WRITES role is the real boundary).",
              BLOCKED_CODE,
            ),
          ),
        };
      }
    }
  }
  // BEGIN / START TRANSACTION is refused in EVERY mode. In autocommit it
  // opens a transaction the batch does not own: the statements after it ran
  // inside that transaction, the pooled connection was then discarded (DISCARD
  // ALL cannot run inside a transaction block) and its work rolled back --
  // measured on PG 19: `BEGIN; CREATE TABLE t ...; INSERT ...` reported
  // ok:true with every statement `committed: true` while `t` did not exist.
  // commit/rollback already own the transaction, so an inner BEGIN there is
  // incoherent with the COMMIT refusal below.
  for (const stmt of statements) {
    const keyword = leadingKeyword(stmt);
    const beginsTransaction =
      keyword === "BEGIN" || (keyword === "START" && leadingWords(stmt, 2)[1] === "TRANSACTION");
    if (!beginsTransaction) continue;
    const label = keyword === "START" ? "START TRANSACTION" : "BEGIN";
    return {
      ok: false,
      error: formatPgError(
        new GuardError(
          mode === "autocommit"
            ? '`pg_batch` mode "autocommit" runs each statement outside a transaction block, so a script ' +
                `containing \`${label}\` is refused: it would open a transaction the batch does not own, ` +
                "and its work is rolled back when the connection resets -- the script would report success " +
                'for rows that never persisted. Remove it, or use mode "commit" to run the whole script ' +
                "in one transaction."
            : `\`pg_batch\` mode "${mode}" owns the transaction, so a script containing \`${label}\` is ` +
                "refused: the whole script already runs inside one transaction. Remove it (the mode commits " +
                "or rolls back for you).",
          BLOCKED_CODE,
        ),
      ),
    };
  }
  // commit / rollback modes own the transaction: a statement that ENDS it
  // would let everything after it run in autocommit (or in a new, unmanaged
  // transaction), so rollback-on-error could no longer be promised. `ROLLBACK
  // TO SAVEPOINT` is fine -- postgres keeps the transaction open -- so only a
  // bare ROLLBACK (no `TO`) is refused.
  if (mode !== "autocommit") {
    for (const stmt of statements) {
      const keyword = leadingKeyword(stmt);
      const endsTransaction =
        keyword === "COMMIT" || keyword === "END" || keyword === "ABORT" || keyword === "ROLLBACK";
      if (endsTransaction && !isRollbackToSavepoint(stmt)) {
        return {
          ok: false,
          error: formatPgError(
            new GuardError(
              `\`pg_batch\` mode "${mode}" owns the transaction, so a script containing \`${keyword}\` is refused: ` +
                "it would end the batch's transaction mid-script. Remove it (the mode commits or rolls back for " +
                "you), or use mode autocommit, which runs each statement on its own.",
              BLOCKED_CODE,
            ),
          ),
        };
      }
    }
  }
  const { maxRows, localStatementTimeoutMs, limits } = effectiveLimits(options);
  const maxBytes = getMaxResultBytes();
  const inTransaction = mode !== "autocommit";
  const rolledBack = mode === "rollback";
  const restoreTimeout = !inTransaction && localStatementTimeoutMs !== undefined;

  // One audit line for the whole script. `rows` reports the number of
  // statements that completed, since a batch has no single result row count.
  return auditQuery(
    { source: "user", sql, paramCount: 0 },
    async (): Promise<ApiResponse<BatchResult>> => {
      // Assigned inside the span so a refused connection leaves it undefined.
      let checkout: Checkout | undefined;
      let discard: Error | undefined;
      let neverSent = false;
      const outcomes: BatchOutcome[] = statements.map(() => ({}));
      let failure: { index: number; error: string } | undefined;
      let typeNames: Record<string, string> = {};
      let aborted: StatementAbortError | undefined;
      try {
        if (currentRequestSignal()?.aborted === true) throw preSendCancelError();
        checkout = await acquireClient();
        const { client } = checkout;
        await runGuarded(checkout, async (guard) => {
          await guard.identifyBackend(rolledBack && needsStringSettingCheck(sql));
          guard.limitResultBytes(maxBytes);
          if (restoreTimeout) await client.query(`SET statement_timeout = ${localStatementTimeoutMs}`);
          try {
            if (inTransaction) {
              await client.query("BEGIN");
              if (localStatementTimeoutMs !== undefined) {
                await client.query(`SET LOCAL statement_timeout = ${localStatementTimeoutMs}`);
              }
              for (let i = 0; i < statements.length; i++) {
                try {
                  const bounded = await runUserQueryBounded(client, statements[i] as string, [], maxRows, {
                    // A committing statement runs to completion before COMMIT,
                    // so a truncated cursor result must finish it server-side.
                    completeStatement: !rolledBack,
                  });
                  outcomes[i] = { result: bounded.result, viaCursor: bounded.viaCursor };
                } catch (err) {
                  const error = formatPgError(err, statements[i]);
                  outcomes[i] = { error };
                  failure = { index: i, error };
                  break; // the transaction is aborted; ROLLBACK ends it below
                }
              }
              await client.query(failure === undefined && !rolledBack ? "COMMIT" : "ROLLBACK");
              return;
            }
            // autocommit: no transaction block, so each statement commits (or
            // fails) on its own and the connection stays usable after a
            // statement-level error.
            for (let i = 0; i < statements.length; i++) {
              try {
                const direct = await client.query({
                  text: statements[i] as string,
                  values: [],
                  queryMode: "extended",
                } as UserQueryConfig);
                outcomes[i] = { result: direct, viaCursor: false };
              } catch (err) {
                const error = formatPgError(err, statements[i]);
                outcomes[i] = { error };
                failure = { index: i, error };
                break;
              }
            }
          } finally {
            if (restoreTimeout) {
              try {
                await client.query(`SET statement_timeout = ${getStatementTimeoutMs()}`);
              } catch {
                // Dead socket or aborted session: the discard in the outer
                // finally (and the pool's discard) is what matters then.
              }
            }
          }
        });
      } catch (err) {
        aborted = err instanceof StatementAbortError ? err : undefined;
        if (aborted) {
          if (aborted.neverSent) neverSent = true;
          else discard = aborted;
        } else if (checkout !== undefined) {
          try {
            await checkout.client.query("ROLLBACK");
          } catch {
            // Best effort: no open transaction in autocommit mode.
          }
        }
        const base = formatPgError(err, failure !== undefined ? statements[failure.index] : sql);
        const committedPrefix = !inTransaction ? completedIndices(outcomes) : [];
        const error =
          committedPrefix.length > 0
            ? `${base} (autocommit: statements ${committedPrefix.join(", ")} had already committed and are not rolled back)`
            : base;
        if (checkout !== undefined) {
          if (!neverSent) discard ??= await resetSession(checkout.client);
          checkout.release(discard);
        }
        return { ok: false, error };
      }
      if (checkout === undefined) return { ok: false, error: "no connection" };
      const { client, release } = checkout;
      discard ??= await resetSession(client);
      try {
        const allFields = outcomes.flatMap((o) => o.result?.fields ?? []);
        if (allFields.length > 0) typeNames = await safeResolveTypeNames(client, allFields);
      } finally {
        release(discard);
      }
      const results: BatchStatementResult[] = [];
      for (let i = 0; i < statements.length; i++) {
        const o = outcomes[i] as BatchOutcome;
        if (o.result === undefined) continue;
        const q = toQueryResult(o.result, maxRows, typeNames, o.viaCursor ?? false);
        results.push({
          index: i,
          verb: leadingKeyword(statements[i] as string) ?? "UNKNOWN",
          ...(q.command !== undefined ? { command: q.command } : {}),
          rowCount: q.rowCount,
          rows: q.rows,
          fields: q.fields,
          ...(q.truncated ? { truncated: true } : {}),
          ...(!inTransaction ? { committed: true } : {}),
          ...(q._warnings ? { _warnings: q._warnings } : {}),
        });
      }
      const committed = !inTransaction ? results.map((r) => r.index) : undefined;
      // commit mode rolls the transaction back when a statement fails, so the
      // report must say so: `rolled_back` is true and the note names the
      // failure rather than claiming the script committed.
      const failedIndex = failure?.index;
      const rolledBackBecauseFailure = !rolledBack && inTransaction && failedIndex !== undefined;
      const didRollBack = rolledBack || rolledBackBecauseFailure;
      return {
        ok: true,
        data: {
          mode,
          rolled_back: didRollBack,
          note: rolledBack
            ? "rollback: every statement ran inside one transaction that was rolled back; nothing was committed."
            : rolledBackBecauseFailure
              ? `commit: statement ${failedIndex} failed, so the transaction was rolled back; nothing was committed.`
              : inTransaction
                ? "commit: every statement ran inside one transaction that was committed."
                : "autocommit: each statement ran on its own, outside any transaction block, and committed as it went.",
          statements: results,
          ...(failure !== undefined
            ? { failed: { index: failure.index, sql: statements[failure.index] as string, error: failure.error } }
            : {}),
          ...(committed !== undefined ? { committed } : {}),
          ...(limits ? { limits } : {}),
        },
      };
    },
    (res) => (res.ok && res.data ? res.data.statements.length : null),
  );
}

/** Indices of outcomes that completed (a result, no error) -- autocommit's committed list. */
function completedIndices(outcomes: BatchOutcome[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < outcomes.length; i++) if (outcomes[i]?.result !== undefined) out.push(i);
  return out;
}

/**
 * Per-call options for {@link withSharedClient}'s runner.
 *
 * `extended` forces the EXTENDED query protocol even when `params` is empty.
 * pg otherwise picks the protocol from the values array -- `requiresPreparation()`
 * ends in `values.length > 0` -- so a zero-parameter call goes out on the SIMPLE
 * protocol, which accepts MULTIPLE statements in one message. That is the
 * stacked-query hole runReadOnly closes for user SQL (see its doc comment); any
 * caller on this helper that interpolates non-catalog SQL into its statement
 * needs the same guard and must pass this flag.
 *
 * Note the extended protocol also requires the bind parameter COUNT to match the
 * statement's placeholders, so it cannot be used to run a statement whose `$n`
 * placeholders are deliberately left unbound (EXPLAIN GENERIC_PLAN). Callers in
 * that position use it as a single-statement VALIDATOR and then run the
 * validated text normally -- see tools/index-advisor.ts:assertSingleStatement.
 */
export interface RunOnClientOptions {
  extended?: boolean;
}

/** Second argument to a {@link withSharedClient} callback. */
export interface SharedClientControls {
  /**
   * Destroy the connection when the callback returns instead of handing it back
   * to the pool. For a caller that created session state a ROLLBACK does not
   * undo (HypoPG hypothetical indexes are the case in this codebase) and then
   * failed to clean it up: a pooled connection would pass that state on to
   * whichever call borrows it next. The first reason wins; later calls are
   * no-ops, and the reason is logged to stderr when the connection is dropped.
   *
   * What it isolates is THIS process's connection. Behind a transaction-mode
   * pooler (PgBouncer) that connection ends at the pooler, and the server
   * backend behind it lives on with whatever state was left there. A caller
   * that could not clean the backend up from inside its transaction should
   * send {@link TERMINATE_OWN_BACKEND_SQL} there, before the transaction ends,
   * and then discard.
   */
  discard(reason: Error): void;
  /**
   * Say that this process is about to end its own backend, so the socket
   * closing afterwards is logged as that and not as a connection error.
   */
  expectClose(): void;
}

/**
 * A failed statement on the shared runner carries the SQLSTATE a live server
 * answered with (`code`, and `serverError: true`), or neither when the socket
 * is gone. A caller deciding whether a cleanup is worth retrying, whether
 * there is a backend left to terminate, or whether a terminate worked (57P01
 * is the server's answer to one) needs the difference; see {@link isServerError}.
 */
export type SharedRunnerResult<R> = ApiResponse<R[]> & { serverError?: boolean; code?: string };

/**
 * Run multiple internal queries on a single shared connection. Use this in
 * place of `Promise.all([runInternal(...), runInternal(...), ...])` whenever
 * a handler issues 3+ catalog queries -- otherwise one tool call's fan-out
 * can saturate the pool (default max 5) and starve concurrent calls. The
 * client is shared, so queries inside the callback serialize naturally even
 * when called via `Promise.all`.
 *
 * Behavior note: connect failures (pool exhausted, bad DATABASE_URL) propagate
 * as exceptions out of the runner and out of this helper, whereas
 * `runInternal` and the user-SQL runners catch the same failures and return
 * `{ok: false}`. The MCP wrapper (mcp-wrapper.ts) handles both shapes, but don't
 * assume drop-in equivalence between the two. The exception is what keeps a
 * caller's per-statement `{ok: false}` handling -- pg_health's independent
 * checks, "never an early return" -- from reporting an outage as a degraded
 * answer.
 *
 * Audit note (#42): the connection is checked out by the FIRST statement the
 * callback runs, inside that statement's audited step, not on entry. A pool
 * that refuses it then leaves that statement's `ok: false` line, as
 * runInternal leaves one for the statement it was about to run. Checked out
 * on entry, a refused connection wrote nothing, for the seven tools whose
 * first database access is this helper -- or whose first is the version
 * probe, which the cache skips once it has answered, so an outage that began
 * mid-session left no trace of pg_describe_table, pg_health, pg_advisor,
 * pg_replication_status, pg_seq_scan_tables, pg_unused_indexes or
 * pg_io_stats being called. One refused connection is one line: statements
 * waiting on the same checkout (a `Promise.all` fan-out), or issued after it
 * failed, fail with the same error and write nothing. The callback itself
 * now starts before a connection exists; every caller composes SQL there
 * and nothing else.
 */
export async function withSharedClient<T>(
  fn: (
    runOnClient: <R extends pg.QueryResultRow = pg.QueryResultRow>(
      sql: string,
      params?: unknown[],
      options?: RunOnClientOptions,
    ) => Promise<SharedRunnerResult<R>>,
    controls: SharedClientControls,
  ) => Promise<T>,
): Promise<T> {
  let checkout: Checkout | undefined;
  let acquiring: Promise<Checkout> | undefined;
  // Wrapped so that a thrown `undefined` could not read as "no failure". Read
  // through `connectFailed` below: it is assigned inside the checkout's
  // rejection handler, which TypeScript's narrowing cannot see, so a direct
  // read after the early throw in the runner would be typed `never`.
  let connectFailure: { error: unknown } | undefined;
  const connectFailed = (): { error: unknown } | undefined => connectFailure;
  let discardReason: Error | undefined;
  let closeExpected = false;
  const controls: SharedClientControls = {
    discard(reason) {
      discardReason ??= reason;
    },
    // Before the checkout exists the intent is kept and applied to it; after,
    // forwarded.
    expectClose() {
      closeExpected = true;
      checkout?.expectClose();
    },
  };
  // One checkout per call, started by the first statement that asks (see the
  // audit note above) and awaited by every statement that asks while it is in
  // flight.
  const acquire = (): Promise<Checkout> => {
    acquiring ??= acquireClient().then(
      (acquired) => {
        checkout = acquired;
        if (closeExpected) acquired.expectClose();
        return acquired;
      },
      (err: unknown) => {
        connectFailure = { error: err };
        throw err;
      },
    );
    return acquiring;
  };
  try {
    const runOnClient = async <R extends pg.QueryResultRow = pg.QueryResultRow>(
      sql: string,
      params: unknown[] = [],
      options: RunOnClientOptions = {},
    ): Promise<SharedRunnerResult<R>> => {
      const alreadyFailed = connectFailed();
      if (alreadyFailed !== undefined) throw alreadyFailed.error;
      // The first statement checks the connection out INSIDE its audited step,
      // so a refusal is its line. Later ones wait for that checkout outside
      // theirs: a refusal is thrown to them unlogged, so a fan-out on one
      // refused connection is one line, not one per statement.
      const first = acquiring === undefined;
      if (!first) await acquire();
      try {
        // Same "internal" tagging as runInternal -- these run on a shared
        // client but are the same class of server-composed catalog SQL.
        const result = await auditQuery(
          { source: "internal", sql, paramCount: params.length },
          async () => {
            const { client } = await acquire();
            return options.extended
              ? client.query<R>({ text: sql, values: params, queryMode: "extended" } as UserQueryConfig)
              : client.query<R>(sql, params);
          },
          (r) => r.rowCount ?? r.rows.length,
        );
        return { ok: true, data: result.rows };
      } catch (err) {
        // The connection, not the statement, failed: the documented contract
        // is an exception, out of the runner and out of this helper.
        const failed = connectFailed();
        if (failed !== undefined && err === failed.error) throw err;
        const code = sqlState(err);
        return { ok: false, error: formatPgError(err, sql), serverError: code !== undefined, code };
      }
    };
    return await fn(runOnClient, controls);
  } finally {
    // Awaited rather than read: a callback that returned without awaiting a
    // statement could leave the checkout still in flight, and a connection
    // handed out after this ran would never go back.
    if (acquiring !== undefined) {
      try {
        (await acquiring).release(discardReason);
      } catch {
        // Never checked out; nothing to hand back.
      }
    }
  }
}

export async function shutdown(): Promise<void> {
  typeNameCache = null;
  // Reset alongside the pool: a rebuilt pool may point at a different
  // DATABASE_URL (tests do exactly this), and a stale version would then gate
  // catalog queries against the wrong server.
  serverVersionNum = null;
  versionProbe = null;
  versionProbeFailure = undefined;
  // Invalidate any probe still in flight so it cannot republish the version of
  // the pool being torn down here.
  poolGeneration++;
  if (!pool) return;
  // pool.end() waits for in-flight queries with no upper bound. If a query is
  // wedged below the statement_timeout (network hang, frozen NFS, etc.), the
  // process appears stuck on exit. Cap the wait so cleanup is bounded and the
  // signal handler can still call process.exit().
  const ending = pool;
  pool = null;
  // The loser of this race has to be cleaned up explicitly. An un-cleared
  // setTimeout holds the event loop open for its full 5s, so a process that
  // has nothing left to do still waits -- invisible under index.ts (a
  // process.exit follows immediately) but a 5s hang for any in-process
  // embedder or test teardown that calls shutdown() and expects to continue.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      ending.end(),
      new Promise<void>((_, reject) => {
        timer = setTimeout(() => reject(new Error("pool shutdown timed out after 5s")), 5_000);
      }),
    ]);
  } catch {
    // Best-effort -- if pool.end() lost the race, the underlying TCP sockets
    // get reaped when the process exits.
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Wrap a shutdown so every caller awaits the SAME run. index.ts hands this to
 * SIGINT, SIGTERM and stdin 'end', which can fire together: with a plain
 * "already exiting" flag the second trigger returned at once and its
 * process.exit() ran while the first trigger's pool.end() was still in flight.
 * Failures are swallowed -- the process is exiting either way.
 */
export function shareShutdown(run: () => Promise<void> = shutdown): () => Promise<void> {
  let running: Promise<void> | undefined;
  return () => {
    running ??= run().catch(() => {});
    return running;
  };
}
