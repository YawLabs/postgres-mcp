# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed
- **Release tooling only: `release.sh`'s registry field-limit guard now also checks `server.json.name` against
  `package.json.mcpName`**, matching the guard rolled out to the other YawLabs MCP repos. The registry proves
  ownership by comparing the two, and a mismatch would otherwise surface at the publish step after the npm
  publish had already gone out. `src/release-metadata.test.ts` asserts the check is in the guard.

## [0.18.1] - 2027-01-01

### Fixed
- **The MCP Registry publish for 0.18.0 failed with HTTP 422 (`expected length <= 100`)** -- `server.json`'s
  description had grown to 140 code points when the 0.18.0 features were added to it. It is now 97 code
  points: "PostgreSQL MCP: query, batch scripts, schema introspection, TypeScript types, EXPLAIN, DBA
  health". No tool behavior changed. `release.sh` now checks `server.json` against the registry's field
  limits (description 1-100 code points, optional title 1-100, name length + pattern, `registryType` npm,
  npm identifier, stdio transport) in step 3 before anything is written -- so a violation stops the release
  with the tree still clean, instead of surfacing at step 7 after npm and GitHub have already shipped;
  `src/release-metadata.test.ts` asserts the same fields on every `npm test`.

## [0.18.0] - 2027-01-01

### Added
- **`pg_batch`** -- run a multi-statement SQL script statement by statement. Requires `ALLOW_WRITES=1` in
  every mode (a batch is a write tool even when every statement is a SELECT). `mode`: `commit` (one
  transaction, COMMIT; the first error rolls the whole script back), `rollback` (default; one transaction,
  always ROLLBACK, to preview a migration), `autocommit` (each statement outside a transaction block, so
  `VACUUM` / `CREATE INDEX CONCURRENTLY` / `REINDEX CONCURRENTLY` / `CREATE DATABASE` / `ALTER SYSTEM`
  work; stops on the first error and reports `committed`). `dry_run: true` is an alias for `rollback`
  (rejected with `mode: "commit"`). Optional `max_rows` / `timeout_ms` only lower the configured caps and
  are reported in `limits`. Returns `mode`, `rolled_back`, `note`, a per-statement `statements` array
  (`index`, `verb`, `command`, `rowCount`, `rows`, `fields`, `truncated`, `committed` in autocommit),
  `failed` (`index` / `sql` / `error`) on failure, and `committed` in autocommit. `commit` and `rollback`
  refuse statements that end the transaction (`COMMIT`, `ROLLBACK`, ...); `rollback` also refuses blocked
  functions (`dblink*`, `set_config`, ...). `readOnlyHint: false`, so it joins the "Always prompt" class
  and the `POSTGRES_REQUIRE_APPROVAL` set.
- **`pg_generate_types`** -- READ-ONLY TypeScript type generation from the live catalog, one catalog query
  per call. `schemas` (default `["public"]`, `["*"]` or `all` for every non-system schema), `tables`,
  `include_views` (default true), `enum_style` (`union` default, or `enum`). Emits one
  `export interface <Relation>Row` per relation plus a `Database` schema -> relation lookup interface.
  `int8` / `numeric` / `money`, text, temporal, network, bit and binary types map to `string`;
  `json` / `jsonb` to `unknown`; `interval` and `point` / `circle` to their parsed object shapes; arrays
  to `T[]` where node-pg has an array parser (and `string` where it does not); nullable columns (and
  every view column) to `T | null`. Capped at 500 relations with a `_warnings` entry when it truncated.
- **`pg_query` `dry_run`** -- runs the statement inside a transaction that is always rolled back and
  returns the rows / `rowCount` with `rolled_back: true` and a `note`. Requires `ALLOW_WRITES=1` like any
  write; allowed on a read-only statement too.
- **`pg_query` per-call `max_rows` and `timeout_ms`** -- both only lower `POSTGRES_MAX_ROWS` /
  `POSTGRES_STATEMENT_TIMEOUT_MS`; a higher request is clamped and reported in `limits`
  (`max_rows` / `requested_max_rows`, `timeout_ms` / `requested_timeout_ms`). `timeout_ms` is installed as
  `SET LOCAL statement_timeout` inside the call's transaction. `pg_readonly` accepts the same two.
- **`pg_list_tables` / `pg_list_views` / `pg_list_functions` gain a schema wildcard and a name filter** --
  `schema: "*"` (`"all"` is accepted as an alias) covers every non-system schema (`pg_catalog`,
  `information_schema`, `pg_toast*`, `pg_temp_*` excluded), and `pattern` is a case-insensitive ILIKE
  filter on the relation / view / routine name (`%` default; `_` is a LIKE wildcard). Rows carry `schema`
  so a multi-schema listing is unambiguous.
- **`pg_describe_table` now reports triggers, row-level security, index validity, row estimate and size** --
  `triggers` (non-internal, name / definition / `enabled`: origin | disabled | replica | always),
  `rls_enabled` / `rls_forced` plus `policies` (from `pg_policies`), index `valid` / `ready` with
  `invalid_indexes` and a `_warnings` entry when any index is invalid, `estimated_rows` (reltuples; null
  when never ANALYZEd) and `total_size_bytes` / `relation_size_bytes` (decimal strings, null for views and
  foreign tables).

### Changed
- **Breaking:** **`date` and `timestamp without time zone` values now come back as postgres's raw text**
  instead of a JS `Date` shifted by the process timezone. node-pg parsed OID 1082 / 1114 into `Date`
  objects, and `JSON.stringify` then rendered `DATE '2026-03-01'` as `"2026-03-01T00:00:00.000Z"` -- or the
  previous day under a non-UTC server timezone. The shared pg-types registry now installs a raw-text
  parser for those two OIDs and their array forms (`date[]`, `timestamp[]`); `timestamptz` still comes
  back as an ISO string. Any caller that parsed the JS Date must parse the text instead.
- **`pg_list_tables`, `pg_list_views` and `pg_list_functions` now return `{rows, truncated?}`** (the
  `rowsOutput` envelope the other capped tools use) instead of a bare array, and `truncated: true` is set
  when the `limit` cap cut rows. A caller that indexed the result directly must read `.rows`; the `rows`
  content and the `schema` / `pattern` parameters are unchanged.
- **`pg_inspect_locks`, `pg_list_roles`, `pg_table_privileges` and `pg_table_bloat` return an object
  `{rows, truncated?}` in the `content` text block** (their `structuredContent` already carried `rows`).
  A client that did `JSON.parse(content[0].text)` as an array for those four must read `.rows`.
- **The capped diagnostic tools report `truncated: true`.** `pg_inspect_locks`, `pg_list_roles`,
  `pg_table_privileges`, `pg_table_bloat`, `pg_replication_status` (`slots` / `replicas`), `pg_advisor`
  (any capped list), `pg_health` (`active_queries`), `pg_top_queries`, `pg_seq_scan_tables`,
  `pg_unused_indexes`, `pg_io_stats` (`io` / `in_flight`), `pg_activity` (`waits`), `pg_server_stats`
  (`autovacuum_scores`) and the three `pg_list_*` tools above now carry the `truncated` boolean
  `pg_show_settings` established: present and true only when the cap cut rows. Truncation is measured by
  fetching `limit + 1` rows, so a result ending exactly on the cap is not reported as truncated.
- **`pg_generate_types` type mapping follows what node-pg actually returns** (measured on PG 19):
  `interval` / `interval[]` map to the `postgres-interval` object shape, `point` / `circle` to their
  `{x, y}` objects, `oid` to `number`, `bit`/`varbit`/`tsvector`/`tsquery`/`bytea` to `string`,
  `numeric[]` to `number[]`, and an array with no pg-types parser (a user enum array, a domain's array,
  an `int4range[]`) to `string` -- those arrive as the raw `{a,b}` literal. A zero-column table now
  renders as an empty interface, a relation name containing `*/` can no longer break out of the doc
  comment, and the catalog query caps the relation set at 501 in SQL instead of shipping every column of
  a huge schema before slicing.
- **`pg_batch` `mode: "commit"` reports a rolled-back transaction honestly:** when a statement fails the
  response now sets `rolled_back: true` and the note says the transaction was rolled back, instead of
  `rolled_back: false` and a note claiming it committed. `BEGIN` / `START TRANSACTION` is refused in
  every mode. In `autocommit` it opened a transaction the batch did not own: the script reported
  every statement `committed: true` while the connection reset rolled its work back (measured on
  PG 19: the table did not exist afterwards). `ROLLBACK TRANSACTION TO SAVEPOINT` is now accepted
  like `ROLLBACK WORK TO SAVEPOINT`, and a comment before `ROLLBACK TO SAVEPOINT` no longer makes
  it read as a bare `ROLLBACK` and get refused; a `$` inside an identifier (`a$b$c`) no longer
  splits a `pg_batch` script wrongly.
- **`pg_describe_table` no longer lists a partitioned parent's trigger clones on each partition**
  (`tgparentid = 0`), and `pg_batch`'s description says blocked-function checks apply to `rollback`.
- README: `pg_batch` and `pg_generate_types` documented with the rest of the tools, `pg_batch` placed in
  the "Always prompt" gating list and `pg_generate_types` in "Auto-allow", and the per-tool `truncated`
  flag, schema wildcard / `pattern`, `dry_run` and raw temporal text noted where those tools are described.
  `server.json`'s `ALLOW_WRITES` and `POSTGRES_REQUIRE_APPROVAL` descriptions now name `pg_batch` too.

## [0.17.3] - 2026-12-23

### Changed
- **The oam floor is now 0.29.0** (`OAM_MIN` in `bin/postgres-mcp.mjs`), the latest
  oam release; README and the launcher tests follow. 0.29.0 changes no runtime
  behavior: the v0.28.0..v0.29.0 diff is conformance-harness only (`xtask/` -- the
  #546 watchdog-probe distinction and two HTTP/2 GOAWAY cases), with every
  `crates/` runtime file byte-identical between the tags (measured on the local
  oam checkout), so nothing in the launcher calls anything new. Verified on the
  installed oam 0.29.0 (`oam --version` -> "oam 0.29.0") hosted as
  `oam run dist/index.js`: a full MCP handshake listing all 26 tools, typecheck
  clean, suite green. 0.28.0 and older are now below the floor and passed over.
- **The Yaw MCP floor is now 1.2.13** (`YAW_MCP_MIN` in
  `scripts/check-yaw-mcp-floor.mjs`, and the README's "Tested with" line).
  1.2.13 still pins `@yawlabs/mcp-compliance` `0.21.5` exactly, so
  `YAW_MCP_COMPLIANCE_RANGE` is unchanged and this repo still has no such
  devDependency. 1.2.13's changes are the gateway's own oam floor moving to
  0.29.0 plus re-measured 0.29.0 notes: nothing in the server-repo contract
  changes. `src/yaw-mcp-floor.test.ts` reads the floor from the checker rather
  than hard-coding it, so its fixtures needed no edit.

## [0.17.2] - 2026-12-21

### Changed
- **The oam floor moves from 0.27.0 to 0.28.0, so the `postgres-mcp` launcher no longer runs the server on oam 0.27.0.**
  `OAM_MIN` in `bin/postgres-mcp.mjs` is `[0, 28, 0]`; README and the launcher tests follow. Verified on the installed oam
  0.28.0 (win32-arm64, Node 26.15.1, `oam --version` -> `oam 0.28.0`): `oam run dist/index.js` completed the MCP handshake
  listing all 26 tools (`pg_readonly`, `pg_query`, `pg_list_schemas`, `pg_list_tables`, `pg_describe_table`,
  `pg_list_views`, `pg_list_functions`, `pg_list_extensions`, `pg_search_columns`, `pg_explain`, `pg_index_advisor`,
  `pg_health`, `pg_top_queries`, `pg_seq_scan_tables`, `pg_unused_indexes`, `pg_io_stats`, `pg_inspect_locks`,
  `pg_list_roles`, `pg_table_privileges`, `pg_kill`, `pg_replication_status`, `pg_advisor`, `pg_table_bloat`,
  `pg_show_settings`, `pg_activity`, `pg_server_stats`), and `oam check` is clean (0 non-error diagnostics). 0.28.0 is a
  runtime and package-manager release: `process.execArgv` includes the eval flag and its source token, `process._eval`
  carries the eval source, and `child_process.fork()` strips the inherited eval pair; `Hash#update` on a detached or
  out-of-bounds view hashes empty; `child_process` reads `windowsVerbatimArguments` once; a writing `fs.open` /
  `fs.openSync` drops the resolver's layout memos; the code-cache sweep keeps the newest-written blob even when it alone
  exceeds the cap and removes the cap-evicted `.seedrej` tombstone; the HTTP pool's idle reaper checks live origins in
  O(1) (a `HashSet` instead of a `Vec` scan per proven origin -- the proven-origin `FRESH_GATE` rework landed in 0.27.0,
  not here); `oam update` skips a missing optional peer; `oam install` skips and prunes extraneous lockfile entries; an
  `OAM_TRUST_FILE` naming a missing file reports `OAM-PKG0007`; and `OAM_STRICT_SCRIPTS` no longer fails a completed
  `oam remove`. The hostable node-flag tables are byte-identical to 0.27.0. Nothing here uses those surfaces (`oam run`
  and the `--permission` grant flags this launcher rides on are unchanged), so no code change was needed beyond the floor,
  the messages and the fixtures: an at-floor host is 0.28.0, a just-below host is 0.27.x, and a newer release is 0.29.x.
- **The Yaw MCP floor moves from 1.2.11 to 1.2.12** (`YAW_MCP_MIN`, and README's "Tested with Yaw MCP 1.2.12 or newer").
  1.2.12 still pins `@yawlabs/mcp-compliance` 0.21.5 exactly (`YAW_MCP_COMPLIANCE_RANGE` unchanged; this repo still has
  no such devDependency). 1.2.12 is the `yaw-mcp logs --follow` rotation-gap fix plus yaw-mcp's own oam floor move to
  0.28.0: nothing server-side changes, so no server-side change was needed. `src/yaw-mcp-floor.test.ts` reads the floor
  from the checker rather than hard-coding it, so its fixtures needed no edit.
- **TypeScript is already `^7.1.2`** (7.1.2 installed; no `package.json` or `package-lock.json` change). Re-verified:
  `npx tsc --noEmit` clean, `npm run lint:fix` applies no fixes, both offline floor checkers exit 0 with no drift, and
  the full `npm test` suite passes (1255 tests, 208 suites, 0 failed, 0 skipped).

## [0.17.1] - 2026-12-21

### Changed
- **The oam floor moves from 0.25.0 to 0.27.0, so the `postgres-mcp` launcher no longer runs the server on an older oam.**
  `OAM_MIN` in `bin/postgres-mcp.mjs` is `[0, 27, 0]`; README and the launcher tests follow. Verified on the installed oam
  0.27.0 (aarch64-pc-windows-msvc): `oam run dist/index.js` completed the MCP handshake (26 tools) and `oam check` left the
  working directory clean. 0.27.0's changes are outside the launcher's path (`oam install` lifecycle-script trust,
  `--enable-source-maps`/`--process-timeout`/`--pending-deprecation` hostable flags, `child.unref()`/`ref()`, POSIX
  `detached` setsid, `windowsVerbatimArguments` on non-shell Windows spawns, a capped bytecode cache, cheaper
  `Hash#update` / `new URL()` / resolver lookups); `oam run` and the `--permission` grant flags this launcher rides on
  are unchanged.
- **The Yaw MCP floor moves from 1.2.10 to 1.2.11** (`YAW_MCP_MIN`, and README's "Tested with Yaw MCP 1.2.11 or newer").
  1.2.11 still pins `@yawlabs/mcp-compliance` 0.21.5 exactly (`YAW_MCP_COMPLIANCE_RANGE` unchanged). 1.2.11's changes are
  the gateway's own oam launch surface (its oam floor to 0.27.0, `--pending-deprecation` / `--process-timeout` hostable
  flags, the Windows `npx` rewrite gated on the host oam version): nothing server-side changes. Tool annotations
  (`readOnlyHint` / `destructiveHint`) and `isError: true` results as recorded at 1.2.10.
- **TypeScript 7.1.2** (devDependency `^7.0.2` -> `^7.1.2`): `tsc --noEmit` clean and the full suite passes unchanged.

## [0.17.0] - 2026-12-16

### Added
- **`POSTGRES_LOCK_TIMEOUT_MS` and `POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS`** -- optional startup GUCs
  (`lock_timeout`, `idle_in_transaction_session_timeout`), an integer from 0 (disabled) to 2147483647. Unset leaves
  the server default; a set-but-unusable value warns on stderr and also leaves the server default. Passed to pg as
  strings so `=0` is actually sent (pg treats a numeric 0 as falsy and would drop the GUC). Both are passed through
  the sandbox's `--allow-env` allowlist.
- **Request cancellation**: when an MCP client cancels a `tools/call`, the server cancels the running backend
  (`pg_cancel_backend`) instead of letting the statement hold its pooled connection until `statement_timeout`. A
  request already cancelled before anything was sent is refused without checking out a connection.
- **The read-only statement guard refuses a session whose `standard_conforming_strings` is not `on` on every
  user-SQL path that trusts its scan** -- not just `pg_readonly`/`pg_query` read-only, also `pg_explain` with
  `analyze: true` + `ALLOW_WRITES=1` and `pg_index_advisor` -- since with it off a backslash in a string literal
  parses differently on the server than in the scanner.
- **Audit trail for refused calls**: `pg_explain` refusals after the version probe or HypoPG check, and
  `pg_index_advisor`'s refused statements, now leave one `user` `ok: false` audit line (the version-probe failure
  still writes only the probe's own `internal` line, not two).

### Changed
- **`POSTGRES_STATEMENT_TIMEOUT_MS` now accepts only an integer from 1 to 2147483647.** A fractional value (pg's
  `parseInt` read `0.5` as 0: no timeout at all) or one above 2147483647 (which makes every connect fail) now warns
  and falls back to the default instead of being accepted.
- **`POSTGRES_SSL_REJECT_UNAUTHORIZED` overrides every SSL query parameter in `DATABASE_URL`**, not just
  `sslmode`/`ssl`: `sslrootcert`, `sslcert`, `sslkey`, `sslnegotiation` and `uselibpqcompat` are stripped too, and the
  warning names them. Before, a DSN carrying `sslrootcert` re-overlaid `ssl` and silently undid the env setting.
- **`formatPgError` drops a Postgres `detail` that quotes row values by SQLSTATE as well as by text**, so a
  constraint-failure detail is suppressed under any `lc_messages`, not only when it starts with `Key (` or
  `Failing row contains`.
- **The oam floor moves from 0.24.0 to 0.25.0, so the `postgres-mcp` launcher no longer runs the server on an older
  oam.** Verified on oam 0.25.0 with the local PostgreSQL 19.0: an MCP handshake (26 tools) and a `pg_readonly` query
  answered identically in four modes -- `node dist/index.js`, `POSTGRES_MCP_RUNTIME=oam` through the launcher,
  `POSTGRES_MCP_SANDBOX=1` through the launcher, and the launcher hosted by `oam run` -- and the real-oam sandbox
  integration lane passes (handshake + `select 1` under `--permission`, the pinned port admitted, the adjacent port
  refused with `ERR_ACCESS_DENIED`). The `NODE_OPTIONS` permission-flag, DNS, IPv6 grant and `--allow-env` measurements
  behind the launcher were re-run on 0.25.0 and still hold. oam 0.25.0 is a package-manager release (`oam add` /
  `install` / `update` / `remove`, `.npmrc` handling, the registry client) and touches nothing on the launcher's
  `oam run` / `--permission` path.
- **The Yaw MCP floor moves from 1.1.18 to 1.2.10.** Re-tested with `@yawlabs/mcp-compliance` 0.21.5 -- the grader
  `@yawlabs/mcp@1.2.10` pins exactly (it pinned `^0.20.4` at 1.1.18) -- against this tree over stdio: grade **A**
  (score 99), 59/60 with all 21 required tests passing, spec 2026-07-28; the one failure is still the optional
  `security-tool-cross-reference`. `scripts/check-yaw-mcp-floor.mjs` records the grader pin as `0.21.5`. Nothing in
  Yaw MCP 1.2.0-1.2.10 required a code change here: every tool already carries `readOnlyHint` and `destructiveHint`
  (the Yaw MCP 1.2.8 `readOnly` / `confirmDestructive` tool-policy tiers read them), invalid tool arguments already
  come back as an `isError: true` tool result rather than -32602 (measured over stdio), and no input schema uses
  composition keywords whose branch constraints the refreshed 2026-07-28 schema warns about.

## [0.16.0] - 2026-12-14

### Added
- **`pg_activity`** -- live progress of maintenance operations in flight, from every `pg_stat_progress_*` view
  (vacuum, analyze, create_index, cluster, copy, base_backup; `repack` on PostgreSQL 19+ only), with the
  version-gated columns selected only where they exist (PG15-16 `max_dead_tuples` / `num_dead_tuples` vs the
  PG17+ byte-based counters; PG18+ `delay_time`; PG19+ vacuum `mode` / `started_by`, analyze `started_by`,
  base-backup `backup_type`), plus a cluster-wide `waits` summary grouped by (`wait_event_type`, `wait_event`)
  with `pg_wait_events` descriptions on PG17+. Idle sessions (`state = 'idle'` and `state LIKE 'idle in
  transaction%'`, both waiting on `ClientRead`) and background workers (state NULL, e.g.
  `Activity/IoWorkerMain`) are excluded so the list is real waits, not the server's idle baseline.
- **`pg_server_stats`** -- cluster-wide statistics, PostgreSQL 17+: `pg_stat_checkpointer` (PG18+ adds
  `num_done` / `slru_written`), and on PG19+ `pg_stat_lock`, `pg_stat_recovery` (null on a primary) and
  `pg_stat_autovacuum_scores` (per-table autovacuum scores, ordered by score DESC, user schemas by default).
  The PG19-only keys are ABSENT below 19 rather than empty. Refuses below 17 with a message naming the server
  version, and reports a failed version probe as the connection problem instead of "too old".
- **`pg_show_settings`** -- `pg_settings` rows (value, unit, source, sourcefile / sourceline,
  `pending_restart`, context, bounds, enum values) matched by an ILIKE `pattern` on the GUC name, optionally
  only non-default, ordered by name and capped at `limit` (default 200). The query fetches `limit + 1` rows so
  the cap is measured, and `truncated: true` is set when it cut rows -- PG19 has ~420 settings, so the default
  alone silently dropped `work_mem` / `max_connections` / `shared_buffers` (caught in review). Plus
  `file_errors` (rejected lines from `pg_file_settings`) and `hba_errors` (rejected lines from
  `pg_hba_file_rules`) when non-empty. `hba_errors[].rule_number` / `file_name` are PG16+ only
  (pg_hba_file_rules gained them in PostgreSQL 16; naming them on PG15 is a 42703 that lost the whole
  hba section -- caught by the PG15 integration run and now version-gated, absent below 16).
- **`pg_describe_table` reports table and column comments** -- `comment` (top-level, from `obj_description`)
  and a per-column `comment` (from `col_description`); null when none. No version gate: both exist on every
  supported server.
- **`POSTGRES_REQUIRE_APPROVAL=1`** (opt-in) marks the tools whose `readOnlyHint` is false -- currently
  `pg_query`, `pg_explain` and `pg_kill` -- with `_meta["anthropic/requiresUserInteraction"] = true` in
  `tools/list`, so a client that honors the key prompts even when an allow-rule matches. The set is derived
  from the annotation, not a name list, so a new non-read-only tool joins it automatically. `1` / `true`
  (trimmed, any case) enable it; any other value leaves it off with one warning on stderr. Passed through the
  sandbox `--allow-env` list.
- README: a **"Connecting over Tailscale"** section (MagicDNS / `100.x` host, subnet router for private VPCs,
  ACL snippet, never Funnel a database port, sandbox-pin note), a **Trust signals** section, and the
  `POSTGRES_REQUIRE_APPROVAL` / `pg_activity` / `pg_server_stats` / `pg_show_settings` documentation.
- `server.json` declares `environmentVariables` (`DATABASE_URL` required + secret, `ALLOW_WRITES`,
  `POSTGRES_REQUIRE_APPROVAL`), so a registry-driven install knows the connection string is required.

### Fixed
- **`pg_index_advisor` schema-qualifies `pg_stat_statements`.** It read the view bare while `pg_top_queries`
  already resolved `extnamespace`; on a server where the extension lives off the role's `search_path`
  (`CREATE EXTENSION pg_stat_statements SCHEMA monitoring;`) the advisor failed with 42P01.
- **`pg_inspect_locks` and `pg_replication_status` no longer overflow on long durations.** Their
  `EXTRACT(EPOCH FROM ...)::numeric(10, 2)` casts raise 22003 at 10^8 seconds (~3.2 years), failing the whole
  call; they now `round(EXTRACT(EPOCH FROM ...)::numeric, 2)::float8`, the same fix `pg_health` already had.

### Changed
- **The oam floor moves from 0.23.1 to 0.24.0, so the `postgres-mcp` launcher no longer runs the server on an older
  oam.** Verified on oam 0.24.0 with the local PostgreSQL 19.0: an MCP handshake (26 tools) and a `pg_readonly` query
  answered identically in four modes -- `node dist/index.js`, `POSTGRES_MCP_RUNTIME=oam` through the launcher,
  `POSTGRES_MCP_SANDBOX=1` through the launcher, and the launcher hosted by `oam run` -- and the real-oam sandbox
  integration lane passes (handshake + `select 1` under `--permission`, the pinned port admitted, the adjacent port
  refused with `ERR_ACCESS_DENIED`). An `OAM_BIN` on 0.23.1 is named and passed over for the installed 0.24.0, and
  refused (`RUNTIME=oam`, nothing else available) with the `oam self-update` remedy. The `NODE_OPTIONS`
  permission-flag, DNS, IPv6 grant and `--allow-env` measurements behind the launcher were re-run on 0.24.0 and still
  hold. oam 0.24.0's package-manager commands (`oam add`/`remove`/`update`/`install`) and its 8 GiB default heap cap
  do not touch the launcher's `oam run` / `--permission` path.
- **`release.sh` lets only a classic PAT (`ghp_`) through the MCP Registry pre-flight**, as every YawLabs release script
  now does: a fine-grained `github_pat_` logs in but cannot be relied on to read the org roles the
  `io.github.YawLabs/*` grant needs. A classic `ghp_` with `read:org` published 0.15.1.
- **The registry-token pre-flight is an anchored match, not a `ghp_*` glob.** The glob let a bare `ghp_` through, and a
  token with a trailing CR (a CRLF line in a shell profile), and both would fail at the step-7 login after npm and
  GitHub had shipped.
- **`release.sh` hands the registry token to `mcp-publisher` in `MCP_GITHUB_TOKEN`, not on its command line**, where a
  local process listing could read it. `mcp-publisher` reads that variable when `-token` is empty (through 1.8.23).
- **The pinned `mcp-publisher` moves from 1.7.9 to 1.8.23**, the publisher verified against the registry's
  2026-12-06 GitHub-auth change, with the six sha256 sums from its `registry_1.8.23_checksums.txt`.

## [0.15.1] - 2026-12-09

### Fixed
- **`pg_explain` with `generic_plan`, and `pg_index_advisor`, plan statements whose placeholder has no inferable
  type.** A placeholder used only as `$2 IS NULL`, or a numbering gap (`WHERE oid = $2` with no `$1`), fails the
  extended protocol's parse analysis with 42P18 instead of the 08P01 bind-count error 0.15.0 handled, so it came back
  as a raw error. 42P18 is now taken as the same single-statement proof: postgres refuses a multi-command string with
  42601 before parse analysis runs (measured on 19.0), so a stacked payload is still refused.
- **`release.sh` tags exactly the commit it checked.** After the bump commit HEAD is read once, its parent checked
  against the tested commit, and that same value tagged; 0.15.0 read HEAD a second time for the tag.
- **`release.sh` checks the MCP Registry token in pre-flight.** The registry now accepts only personal access tokens
  (`ghp_` / `github_pat_`) and refuses the `gho_` token `gh auth login` stores, which step 7 fell back on -- so 0.15.0
  reached npm and GitHub and then stopped at the registry. A token of the wrong kind now stops the release before
  step 1.

## [0.15.0] - 2026-12-08

### Changed
- **The oam floor moves from 0.22.0 to 0.23.1, so the `postgres-mcp` launcher no longer runs the server on an older
  oam.** Verified on oam 0.23.1 with a local PostgreSQL 19.0: an MCP handshake (23 tools) and a `pg_readonly` query
  answered identically in four modes -- `node dist/index.js`, `POSTGRES_MCP_RUNTIME=oam` through the launcher,
  `POSTGRES_MCP_SANDBOX=1` through the launcher, and the launcher hosted by `oam run` -- and the real-oam sandbox
  integration lane passes (handshake + `select 1` under `--permission`, the pinned port admitted, the adjacent port
  refused with `ERR_ACCESS_DENIED`). A sandboxed `pg_readonly` over `postgres://[::1]:5432` still connects through the
  `::1:5432` grant. An `OAM_BIN` on 0.23.0 is named and passed over for the installed 0.23.1, and refused
  (`RUNTIME=oam`, nothing else available) with the `oam self-update` remedy. The `NODE_OPTIONS` permission-flag
  measurements behind the launcher's strip, the DNS measurement behind the sandbox docs, the IPv6 grant spelling, and
  oam dropping `POSTGRES_MCP_SANDBOX` outside `--allow-env` were re-run on 0.23.1 and still hold.

### Fixed
- **`pg_explain` with `generic_plan` works on statements that have `$n` placeholders, the only case it exists for.**
  The extended protocol refused them (`08P01 bind message supplies 0 parameters`). After the extended-protocol run
  proves the text is a single statement, the same text is now planned over the simple protocol inside the same
  `BEGIN READ ONLY`, with the deadline and byte cap still applied. A stacked payload is still refused before the
  simple-protocol run.
- **`pg_query` with `ALLOW_WRITES` no longer commits a partly run statement.** A row-returning statement goes through a
  cursor, and only the fetched rows were evaluated, so `SELECT my_write_fn(id) FROM big` ran the function for about
  `POSTGRES_MAX_ROWS` rows and then committed. A truncated result now runs `MOVE FORWARD ALL` before COMMIT, so the
  statement completes (and a large read costs the full scan: add a LIMIT). The read-only path is unchanged.
- **The read-only error no longer tells you to set `ALLOW_WRITES=1` when it is already set.** On a hot standby or a role
  with `default_transaction_read_only`, it now says the server or role forces read-only.
- **Shutdown waits for the pool to close when two exit triggers fire together** (for example SIGTERM plus stdin
  closing). The second trigger used to exit while the first was still in `pool.end()`.
- **`pg_list_roles` lists each `member_of` role once on PostgreSQL 16+**, where `pg_auth_members` keeps a row per
  grantor. Its description now says direct memberships, which is what it reads.
- **`pg_inspect_locks` returns one row per (blocked, blocking) pair**, as its description promises.
  `pg_blocking_pids` can repeat a PID under parallel query.
- **A `pg_stat_statements` row with lost query text no longer breaks `pg_top_queries` or `pg_index_advisor`.**
  `pg_top_queries` returns `query: null` for it. The advisor filters rows with NULL or `<insufficient privilege>` text
  in SQL, so they do not take top-N slots, and its empty-workload error names those cases.
- **`release.sh` refuses to tag commits it did not test, and the bump commit holds only the bump files.** HEAD is
  recorded before lint and tests and checked before the bump, the bump commit and the tag. The bump commit uses an
  explicit pathspec, so files another session staged stay out of it.

### Added
- **`pg_replication_status` reports this server's WAL receiver** (`wal_receiver`, from `pg_stat_wal_receiver`), so on a
  replica it shows the upstream connection. Null on a primary.

## [0.14.3] - 2026-11-29

### Security
- **The read-only guard refuses `REPACK`, new in PostgreSQL 19.** It absorbs `VACUUM FULL` and `CLUSTER`, and
  measured on 19.0 `BEGIN READ ONLY; REPACK t` rewrites the table under an ACCESS EXCLUSIVE lock instead of being
  refused, so it joins `CLUSTER` and `VACUUM` on the leading-keyword list.

### Changed
- **The oam floor moves from 0.21.1 to 0.22.0, so the `postgres-mcp` launcher no longer runs the server on an older
  oam.** Verified on oam 0.22.0 with a local PostgreSQL 19.0: an MCP handshake (23 tools) and a `pg_readonly` query
  answered identically in four modes -- `node dist/index.js`, `POSTGRES_MCP_RUNTIME=oam` through the launcher,
  `POSTGRES_MCP_SANDBOX=1` through the launcher, and the launcher hosted by `oam run` -- and the full suite with
  `POSTGRES_MCP_INTEGRATION=1`, including the real-oam sandbox lane (pinned port admitted, adjacent port refused with
  `ERR_ACCESS_DENIED`), passes. An `OAM_BIN` on 0.21.1 is named and passed over for the installed 0.22.0, and refused
  (`RUNTIME=oam`, nothing else available) with the `oam self-update` remedy. The `NODE_OPTIONS` permission-flag
  measurements behind the launcher's strip, the DNS measurement behind the sandbox docs, and oam dropping
  `POSTGRES_MCP_SANDBOX` outside `--allow-env` were re-run on 0.22.0 and still hold.
- **The bundled pg driver moves to 8.23.1, and the sandbox grant follows it for IPv6 hosts.** pg-connection-string
  2.14.1 drops the brackets of an IPv6 URL host, so `postgres://[::1]:5432/db` now dials `::1`, and oam matches the
  net grant against that literal (`--allow-net=[::1]:5432` refuses it). The launcher grants `::1:5432` for that DSN;
  a sandboxed `pg_readonly` over it was verified on oam 0.22.0. A `?host=[::1]` parameter is still passed through as
  written, as pg does.
- The Yaw MCP floor moves from 1.1.16 to 1.1.18. Re-tested with `@yawlabs/mcp-compliance` 0.20.4 -- the range
  `@yawlabs/mcp@1.1.18` pins (unchanged, `^0.20.4`) -- against this tree over stdio: grade **A**, 59/60 with all 21
  required tests passing, spec 2026-07-28; the one failure is still the optional `security-tool-cross-reference`.
- Dev dependencies: TypeScript 7 (`^7.0.2`), `@types/node` 26, `@biomejs/biome` 2.6.9 (config migrated to
  `"preset": "recommended"`), `@types/pg` 8.23.1, esbuild 0.28.2.

### Documentation
- "Supported Postgres versions" names PostgreSQL 19 (released 2026-11-19; the integration suite was run against
  19.0) and that upstream supports 15 through 19, and its table gains a PG19+ row.

## [0.14.2] - 2026-11-23

### Security
- **The read-only statement guard no longer misses three spellings of a blocked call:** `U&"name" UESCAPE '!' (...)`
  (a `U&"..."` identifier is now refused when it carries a `UESCAPE` clause, is called, or follows a dot), attribute
  notation with no parenthesis (`(arg).pg_cancel_backend`, which PostgreSQL runs as a call), and a call hidden behind
  an `E'...'` string continued on the next line, which the guard used to read in the wrong escape mode.
- **The read-only guard also refuses `pg_promote`, `pg_stat_reset*`, `pg_stat_statements_reset`, the replication-slot
  functions that create, copy, drop, advance, sync or consume a slot, and the SQL-from-text functions `crosstab`,
  `crosstab2`-`crosstab4`, `connectby` and `xpath_table`.** The `pg_replication_slots` view and the `peek` functions
  stay readable.
- **The read-only guard also refuses the backup functions `pg_backup_start` / `pg_backup_stop` (and the PostgreSQL 14
  names `pg_start_backup` / `pg_stop_backup`), `pg_log_standby_snapshot`, `pg_wal_replay_pause` /
  `pg_wal_replay_resume`, `pg_replication_origin_advance` and `pg_replication_origin_session_setup`,** whose effects a
  rollback does not undo: a backup stays open on the pooled connection, which `DISCARD ALL` does not end. Creating or
  dropping a replication origin is transactional, so `pg_replication_origin_create` / `_drop` stay callable.
- **The server refuses to start when `POSTGRES_MCP_SANDBOX` is on but it was started without its launcher**
  (`node dist/index.js`, `npm start`, an `oam compile` binary). It used to serve unsandboxed without a word. Only an
  absent variable or an explicit `0`, `false` or `off` lets it start.
- `pg_index_advisor`'s stacked-query check compares the structured SQLSTATE `08P01` instead of searching error text,
  which can echo the caller's own SQL.

### Changed
- **Breaking:** on read-only paths a qualified column whose name is on the guard's function list (`t.dblink_exec`) is
  refused, because PostgreSQL can run that spelling as a call. Write the column unqualified.
- **Breaking:** `pg_explain` refuses `hypothetical_indexes` together with `analyze: true`. HypoPG ignores hypothetical
  indexes under `EXPLAIN ANALYZE`, so the call used to return the real plan as if the index did not help;
  `costs: false` still works with them.
- **Breaking:** value types change in every tool result: `float4` / `float8` `NaN`, `Infinity` and `-Infinity` come
  back as the strings `"NaN"`, `"Infinity"` and `"-Infinity"` instead of `null`, and `bytea` values as PostgreSQL's
  `\x` hex string instead of `{"type":"Buffer","data":[...]}`, one array element per byte. A client that tested for
  `null` or read `data` gets a string.
- **Breaking:** with `POSTGRES_MCP_SANDBOX` on, starting the server without its launcher (`node dist/index.js`,
  `npm start`, an `oam compile` binary) exits with an error instead of serving unsandboxed (see Security).
- The startup role check warns when the connection has `standard_conforming_strings=off`, under which the statement
  guard misreads backslashes in string literals, for a superuser connection too. The fix is
  `ALTER ROLE ... SET standard_conforming_strings = on`.
- SQLSTATE 25001 errors (`VACUUM`, `CREATE INDEX CONCURRENTLY`, `CREATE DATABASE`, `ALTER SYSTEM`, ...) now add that
  this server runs every statement inside a transaction block, with or without `ALLOW_WRITES`, and to run them with
  psql or a migration tool; the `pg_query` description says the same. The read-only refusal of `VACUUM` no longer
  recommends `pg_query` with `ALLOW_WRITES=1`, which cannot run it either. In read-only mode, where PostgreSQL refuses
  `CREATE` / `DROP INDEX CONCURRENTLY`, `DETACH PARTITION CONCURRENTLY` and `CREATE` / `DROP DATABASE` or `TABLESPACE`
  as writes (25006) before reaching the transaction-block check, the error says `ALLOW_WRITES=1 would not help` and
  gives the same psql advice, instead of telling you to set `ALLOW_WRITES=1`.
- `pg_advisor` `sequence_exhaustion` measures each sequence against the bound it is heading for, `limit_value`:
  `max_value` when ascending, `min_value` when descending (descending sequences used to be left out), narrowed to the
  owning column's range when the sequence is `OWNED BY` (SERIAL, IDENTITY) a `smallint` or `integer` column. A
  pre-PG10 SERIAL feeding an `int4` column from a bigint sequence used to read as about 0% used until the column
  overflowed; `pct_used` is now `last_value / limit_value` and can exceed 1 for a sequence already past its column's
  range. Rows gain `increment_by`, `limit_value`, `limited_by` (`sequence` or `column`), `owned_by` and
  `owned_by_type`. Sequences the role cannot read are counted in a `_warnings` entry instead of being treated as
  healthy, and a sequence whose bound is 0 (a countdown to `MINVALUE 0`, an ascending one with `MAXVALUE 0`) is left
  out without failing the category.
- `POSTGRES_STATEMENT_TIMEOUT_MS`, `POSTGRES_CONNECTION_TIMEOUT_MS`, `POSTGRES_MAX_ROWS` and `POSTGRES_POOL_MAX` print
  one stderr warning when set to a value they cannot use (empty, non-numeric, 0, negative) and use the default, as
  they did silently before. The warning for an out-of-range `POSTGRES_MAX_RESULT_BYTES` /
  `POSTGRES_QUERY_DEADLINE_MS` names the 2147483647 maximum.
- When a release publishes but a post-publish check fails, `release.sh`'s FAILED banner says whether re-running
  `./release.sh <version>` will repeat the checks (only while `HEAD` is still the tagged commit) and prints the npm,
  GitHub, MCP Registry and smoke-test commands to run by hand.
- `pg_index_advisor`'s generated index names keep non-ASCII letters and digits instead of turning them into
  underscores.
- Tool descriptions corrected: `pg_top_queries` shows constants as `$1`, `$2`, ..., not `?`; `pg_index_advisor` says
  only `max_explains` sets `budget_exhausted` (a `max_candidates` cut goes to `_warnings`) and that candidates on a
  partitioned table name its leaf partitions; `pg_table_privileges` no longer claims `pg_read_all_data` gives a
  complete picture (only a superuser sees every grant); `pg_describe_table` says `validated` is reported on every
  version, `enforced` / `has_period` on PostgreSQL 18+.

### Fixed
- **The README's least-privilege role passes the startup role check cleanly.** The plain
  `GRANT pg_read_all_data TO mcp_reader` also grants `SET`, and the check warned `can SET ROLE to pg_read_all_data`.
  A predefined `pg_` role whose privileges the role already inherits is no longer named; one granted without
  inheritance, and any ordinary role, still is. For a superuser the check prints the SUPERUSER finding (plus the
  `standard_conforming_strings=off` one when that applies) instead of also listing role attributes, memberships and
  `SET ROLE` reach that `pg_has_role()` reports for every role.
- **With `POSTGRES_MCP_SANDBOX=1` the launcher passes `POSTGRES_MAX_RESULT_BYTES` and `POSTGRES_QUERY_DEADLINE_MS` to
  the sandboxed server.** oam dropped both, so the server silently ran on its defaults.
- **A `pg_query` write that fails at `COMMIT`** (a deferred constraint, a serialization failure) leaves an `ok: false`
  audit line with its SQLSTATE instead of an `ok: true` line for rows that never persisted.
- `postgres-mcp --help` and `-h` print usage and exit 0; they used to start the stdio server, which then waited on
  stdin. `version` and `--help` no longer validate the `POSTGRES_AUDIT_*` variables or create the audit file, so a
  bad audit setting no longer breaks a command that serves nothing.
- When `dist/index.js` is missing, the launcher says `could not start the server` in one line instead of an uncaught
  stack trace.
- A refused connection to a host name with several addresses (`localhost` on a dual-stack machine) reports the
  per-address failures (`connect ECONNREFUSED ::1:5432; connect ECONNREFUSED 127.0.0.1:5432`) instead of an empty
  `Error: `. The same goes for the stderr line when the server cannot connect to terminate a statement that ran past
  its deadline, which used to end in a blank reason.
- With `POSTGRES_STATEMENT_TIMEOUT_MS` near PostgreSQL's maximum and `POSTGRES_QUERY_DEADLINE_MS` unset, the derived
  client-side deadline overflowed Node's timer and failed every statement after 1 ms; it is now capped at 2147483647.
- `POSTGRES_CONNECTION_TIMEOUT_MS` above 2147483647 is capped at 2147483647 with a stderr warning. Node's timer turned
  it into 1 ms, so every connect failed with a connection-timeout error.
- `POSTGRES_MAX_ROWS` or `POSTGRES_POOL_MAX` values that floor to 0 (such as `0.5`) print a stderr warning and use the
  default (1000 rows, 5 connections). Every query used to come back empty and truncated, and the pool silently used
  pg's own default of 10.
- A result whose columns share a name carries a `_warnings` entry saying the earlier columns are missing from `rows`
  and to alias them.
- `pg_index_advisor`: existing indexes are recognised again (node-pg returned their key columns as an unparsed array
  string, so none ever suppressed a duplicate candidate), and a partial index, one with a different sort direction, or
  one with a non-default operator class or collation (`text_pattern_ops`, `COLLATE "C"`) no longer hides a candidate
  it cannot serve; multi-column `ORDER BY` candidates keep the query's sort order instead of being reordered by
  selectivity, and statements that sort the same table in different orders each get a candidate in their own order;
  an index made only of `ORDER BY` / `GROUP BY` columns is no longer pruned or flagged `requires_skip_scan`;
  `min_improvement: 0` no longer returns recommendations that lower no cost; reversed (`5 < col`) and cast-wrapped
  comparisons count as range predicates, while `ILIKE`, `NOT LIKE` and operators such as `<@`, `<<`, `@>` and `>>` no
  longer take the candidate's single range slot; a failed server-version probe no longer skips
  every parameterized statement and blames the server's age; and an inheritance parent's columns read one `pg_stats`
  row each, so candidate column order is stable between calls.
- `pg_advisor` `wraparound_risk` measures each table against the LOWER of its per-table
  `autovacuum_freeze_max_age` / `autovacuum_multixact_freeze_max_age` and the cluster setting, as autovacuum does, so a
  per-table value raised above the GUC no longer hides a table about to be force-vacuumed.
  `tables_without_primary_key` reports a PK-less partitioned table once, as the parent, instead of also listing every
  partition.
- `pg_replication_status` no longer fails the whole call when the role lacks `pg_read_all_stats`: replica `state` /
  `sync_state` come back `null` and a `_warnings` entry says why.
- `pg_describe_table` lists a foreign key that references a partitioned table once, as declared, instead of once more
  per partition; `referenced_by` on a partition shows the declared constraints, including foreign keys to its
  partitioned parent. An existing table with zero columns is described instead of reported as not found.
- `pg_seq_scan_tables` no longer fails with `numeric field overflow` when a table's seq_scan/idx_scan ratio reaches
  10^8, and `pg_health`'s `active_queries` ages no longer overflow for a backend older than about 3.2 years.
  `pg_health`'s `database`, `connections` and `table_count` read `null` instead of vanishing when a sub-query returns
  no rows.
- `pg_unused_indexes` no longer offers indexes that back an `EXCLUDE` constraint as drop candidates; unique indexes
  stay left out as before.
- `pg_top_queries` works when `pg_stat_statements` is installed in a schema outside the role's `search_path`, instead
  of failing with `relation "pg_stat_statements" does not exist` right after its install check passed.

### Documentation
- The README's "What's new" covers 0.14 and adds a "Coming from 0.13.x?" note naming the four 0.14.0 breaking
  changes. It also now lists every warning the startup role check can print and every function the read-only guard
  refuses, says that `pg_query` cannot run `VACUUM` / `CREATE INDEX CONCURRENTLY` / `CREATE DATABASE` /
  `ALTER SYSTEM`, gives the 2147483647 maximum of `POSTGRES_MAX_RESULT_BYTES` and `POSTGRES_QUERY_DEADLINE_MS`, says
  which `ALLOW_WRITES` values warn, and says that `POSTGRES_MCP_SANDBOX` only works through the launcher. Every
  install snippet and the Add to Yaw MCP button use `@yawlabs/postgres-mcp@latest`.

## [0.14.1] - 2026-11-21

### Changed
- The Yaw MCP floor moves from 1.1.13 to 1.1.16, so the README's "Tested with" claim names the release the suite was
  re-run on. Re-tested with `@yawlabs/mcp-compliance` 0.20.4 -- the range `@yawlabs/mcp@1.1.16` pins (unchanged from
  1.1.13, `^0.20.4`) -- against the published `0.14.0` over stdio: grade **A**, 59/60 with all 21 required tests
  passing, spec auto-detected as 2026-07-28. The one non-required failure is `security-tool-cross-reference` (tool
  descriptions naming each other, intentional here). Documentation and floor constants only; nothing runtime reads the
  floor.

## [0.14.0] - 2026-11-21

### Security
- **`pg_explain` no longer executes a statement when `analyze` is false.** `sql: "ANALYZE SELECT ..."` became
  `EXPLAIN ANALYZE SELECT ...` and ran. Such input is refused, and the statement is always sent after an option list
  (`EXPLAIN (COSTS ON) ...`), where the grammar accepts only a statement.
- **Note:** `pg_explain` with `analyze: true` and `ALLOW_WRITES=1` runs the statement without the read-only keyword
  guard, inside an always-rolled-back transaction (intentional; the writes do not persist).
- **Read-only paths refuse statements that step around `BEGIN READ ONLY`**, by leading keyword after skipping
  whitespace, nested comments and statement separators: `SET`, `RESET`, `DO`, `CALL`, `PREPARE`, `EXECUTE`,
  `DEALLOCATE`, `LOAD`, `DISCARD`, `COPY`, `LOCK`, `VACUUM`, `ANALYZE`, `CLUSTER`, `REINDEX`, `CHECKPOINT`, `LISTEN`,
  `UNLISTEN`, `NOTIFY`, cursor commands and transaction control. Direct calls to `dblink*`, `set_config`,
  `pg_terminate_backend`, `pg_cancel_backend`, server-file functions, `lo_import`/`lo_export`, `query_to_xml*`,
  `ts_stat` and `ts_rewrite` are refused too. A leading `;` used to end the scan with no keyword at all, so
  `; SET ROLE x` -- which postgres parses as one statement -- passed untouched. These checks are best-effort; the
  `DATABASE_URL` role remains the boundary.
- **`pg_index_advisor` runs the same read-only guard.** Its `EXPLAIN`s never rode the statement guard the query tools
  use, so a workload statement containing `set_config` or `dblink_exec` was planned anyway (planning runs
  session-state and file functions). Caller-supplied statements are checked once, up front, and refused before a
  connection is taken; rows read from `pg_stat_statements` are checked after loading, and a blocked row is dropped
  with a warning instead of refusing the whole call.
- **Results are bounded in bytes** by `POSTGRES_MAX_RESULT_BYTES` (default 16 MiB), counted on the socket so it covers
  wide rows and statements that cannot use the row-cap cursor.
- **A client-side deadline** (`POSTGRES_QUERY_DEADLINE_MS`, default statement timeout + 5 s) terminates a backend that
  outlives `statement_timeout`.
- **Session state no longer survives a call**: every user-SQL call ends with `DISCARD ALL` on its connection.
- **Startup role check**: the server reports superuser, risky attributes and memberships, `SET ROLE` reach, table write
  privileges and `dblink_connect_u`/server-file function access on stderr, and the banner no longer says "read-only". It warns
  and keeps running.
- The README and `pg_readonly` description no longer recommend auto-allowing without a least-privilege role, and add
  role setup guidance. The audit `sqlKeyword` skips comments and is documented as a label, not a classification.

### Changed
- **The oam floor moves from 0.20.2 to 0.21.1, so the `postgres-mcp` launcher no longer runs the server on an older
  oam.** Verified on oam 0.21.1 with a local PostgreSQL 18: an MCP handshake (23 tools) and a `pg_readonly` query
  answered identically in four modes -- `node dist/index.js`, `POSTGRES_MCP_RUNTIME=oam` through the launcher,
  `POSTGRES_MCP_SANDBOX=1` through the launcher, and the launcher hosted by `oam run` -- and the real-oam sandbox
  integration lane passes (handshake + `select 1` under `--permission`, the pinned port admitted, the adjacent port
  refused with `ERR_ACCESS_DENIED`). An `OAM_BIN` on 0.21.0 is named and passed over for the installed 0.21.1, and
  refused (`RUNTIME=oam`, nothing else available) with the `oam self-update` remedy.
- **Breaking:** on read-only paths the statements and functions listed above now fail instead of running.
- **Breaking:** a result over `POSTGRES_MAX_RESULT_BYTES` fails rather than returning; raise the variable if needed.
- **Breaking:** session state set by one call, including `SET` or temp tables committed with `ALLOW_WRITES=1`, is gone by
  the next call, even with `POSTGRES_POOL_MAX=1`.
- **Breaking:** the startup banner text changed, audit `sql` for a plain `pg_explain` now reads
  `EXPLAIN (COSTS ON) ...`, and redacted `sqlKeyword` reports the first word after a leading comment instead of
  `UNKNOWN`.
- The release pre-flight checks the Yaw MCP floor: `scripts/check-yaw-mcp-floor.mjs`
  (`npm run check:yaw-mcp-floor`) fails on drift between `YAW_MCP_MIN` 1.1.13 and
  the README's "Yaw MCP 1.1.13 or newer" (and, if one is ever added, a
  `@yawlabs/mcp-compliance` devDependency on a range other than `^0.20.4`, the one
  Yaw MCP 1.1.13 pins), and warns without failing when a newer @yawlabs/mcp is
  published. Release tooling and docs only.

## [0.13.13] - 2026-11-15

### Changed
- **The oam floor moves from 0.19.5 to 0.20.2, so the `postgres-mcp` launcher
  no longer runs the server on an older oam.** 0.20.2 is verified through the
  launcher with `OAM_BIN` pointing at it and a local PostgreSQL 18.3: an MCP
  handshake listing all 23 tools and a `pg_readonly` query, under
  `POSTGRES_MCP_RUNTIME=oam`, again under `POSTGRES_MCP_SANDBOX=1`, and with
  the launcher itself started by `oam run`, each answering with the same tool
  list and query result as a `POSTGRES_MCP_RUNTIME=node` run. The server
  process was confirmed as that binary (`oam run .../dist/index.js`, and
  `oam --permission --allow-net=localhost:5432 ... run` for the sandbox). An
  oam 0.20.1 set as `OAM_BIN` is now passed over for a 0.20.2 when one is
  installed, and otherwise refused (`RUNTIME=oam`, the sandbox) or replaced by
  Node (`auto`). The `NODE_OPTIONS` permission-flag measurements behind the
  launcher's strip, and the DNS measurement behind the sandbox docs, were
  re-run on 0.20.2 and still hold. Nothing else changes: the launcher already
  passed `windowsHide: true` on every spawn, which oam 0.20.2 now honours for
  GUI children as Node does.

## [0.13.12] - 2026-11-11

### Changed
- **The oam floor moves from 0.19.1 to 0.19.5, so the `postgres-mcp` launcher
  no longer runs the server on an older oam.** 0.19.5 is verified through the
  launcher with `OAM_BIN` pointing at it and a local PostgreSQL 18.3: an MCP
  handshake listing all 23 tools and a `pg_readonly` query, under
  `POSTGRES_MCP_RUNTIME=oam` and again under `POSTGRES_MCP_SANDBOX=1`, with
  the server process confirmed as that binary (`oam run .../dist/index.js`,
  and `oam --permission --allow-net=localhost:5432 ... run` for the sandbox).
  An oam 0.19.4 set as `OAM_BIN` is now passed over for a 0.19.5 when one is
  installed, and otherwise refused (`RUNTIME=oam`, the sandbox) or replaced by
  Node (`auto`). The `NODE_OPTIONS` permission-flag measurements behind the
  launcher's strip were re-run on 0.19.5 and still hold.

### Fixed
- **The sandbox docs no longer claim network access is limited to the database
  endpoint.** From oam 0.19.3, `dns.setServers()` works under `--permission`
  with no net check, so sandboxed code can send DNS queries to any server it
  names. Measured on 0.19.5 with no `--allow-net`: a query carrying a chosen
  name reached a listener on an arbitrary local port. The README now says TCP
  connections are pinned to the one host and port, and that the sandbox is not
  an exfiltration boundary. Two launcher comments that described oam
  behavior that has since changed are corrected too: a permission flag written
  after `run` has been lifted and applied since oam 0.19.4 instead of rejected,
  and a repeated list flag has added to the earlier grant since 0.19.1 instead
  of replacing it.

## [0.13.11] - 2026-11-11

### Security
- **The bundled MCP server SDK moves from 2.0.0 to 2.4.0, and zod from 4.4.3
  to 4.6.7.** This clears GHSA advisories for `@modelcontextprotocol/server`
  < 2.3.0 (cross-client message delivery on shared HTTP transports; bearer
  tokens issued for another service accepted) and zod < 4.6.6 (memory
  exhaustion validating oversized constrained collections). postgres-mcp
  serves over stdio only and does no bearer auth, so neither SDK issue was
  reachable here; both packages are bundled into `dist/`, so the fix ships
  with the next release.

## [0.13.10] - 2026-10-30

### Changed
- **The oam floor moves from 0.18.0 to 0.19.1, so the `postgres-mcp` launcher
  no longer runs the server on an older oam.** 0.19.1 is verified through the
  launcher with `OAM_BIN` pointing at it and a local PostgreSQL 18.3: an MCP
  handshake listing all 23 tools and a `pg_readonly` query, under
  `POSTGRES_MCP_RUNTIME=oam` and again under `POSTGRES_MCP_SANDBOX=1`, with
  the server process confirmed as that binary (`oam run .../dist/index.js`,
  and `oam --permission --allow-net=localhost:5432 ... run` for the sandbox).
  0.19.0 and its -dev builds now sit below the floor.
- **`ALLOW_WRITES` and `POSTGRES_SSL_REJECT_UNAUTHORIZED` are trimmed and
  case-insensitive.** `ALLOW_WRITES=TRUE` or `"1 "` now allows writes, where it
  used to stay read-only without a word. Any value other than `1`, `true` or
  an off value (`0`, `false`, `off`, empty) still stays read-only, and now
  says so once on stderr.

### Security
- **The sandbox's `NODE_OPTIONS` strip is now the only thing keeping an
  inherited grant out.** From oam 0.19.1 (#363) a `--allow-fs-read`,
  `--allow-fs-write`, `--allow-net` or `--allow-env` in `NODE_OPTIONS` adds
  its entries to the command line's instead of yielding to them: re-measured,
  `NODE_OPTIONS=--allow-fs-read=<file>` beside the launcher's own
  `--allow-fs-read` list reads that file too. The launcher already removed
  every such token from the sandboxed oam's environment; the comments and
  README now say why that is load-bearing, and a unit test pins the strip for
  each list flag.

### Fixed
- **`scripts/check-oam-floor.mjs` runs from a junctioned or symlinked
  checkout.** It decided whether it was the main module by comparing
  `resolve(process.argv[1])` with its own path, but Node realpaths the main
  module and not `argv[1]`, so through a link the check was skipped and the
  script exited 0 with no output -- including from `release.sh`. Both sides
  are now realpath'd.

## [0.13.9] - 2026-10-11

### Security
- **`POSTGRES_MCP_SANDBOX=1` no longer lets an inherited `NODE_OPTIONS` widen
  the sandbox.** oam 0.18.0 reads `--permission` and `--allow-*` flags from
  `NODE_OPTIONS` as well as from its command line, and takes every one the
  command line leaves out from there: measured,
  `NODE_OPTIONS=--allow-fs-read=*` beside the launcher's
  `oam --permission ... run` let the server read any file. The launcher now
  removes those flags from the sandboxed oam's copy of `NODE_OPTIONS` -- judged
  on the value oam reads, so a quoted `"--allow-fs-read=*"` goes too -- and
  keeps every other token.

### Fixed
- **A Node handoff from an oam 0.18.0 host running under `--permission` now
  says why it cannot work, instead of Node exiting 9.** oam 0.18.0 hands its
  `--permission` and `--allow-*` flags to every child in `NODE_OPTIONS`, after
  any environment the launcher passes, and Node rejects the oam-only ones
  (`--allow-net= is not allowed in NODE_OPTIONS`). With
  `POSTGRES_MCP_RUNTIME=node` on such a host the launcher now exits with a
  message naming the fix. Every other Node handoff gets a `NODE_OPTIONS` with
  oam's permission flags removed, so one inherited from an oam further up the
  tree does not stop Node either.
- **"No usable oam" now names the fix that fits what was found.** An oam that
  is too old gets "Run `oam self-update` to get oam 0.18.0 or newer", one that
  would not run gets a check of the binary, and a missing `OAM_BIN` gets a
  pointer to fix it. Only when no oam was found at all does the message say to
  install from oamjs.org -- and on Linux off x64, where oam publishes no
  build, it says so instead. Both messages changed: `POSTGRES_MCP_RUNTIME=oam`
  and `POSTGRES_MCP_SANDBOX=1`. They used to say "Install or update oam from
  https://oamjs.org" in every case.
- **The Unix-socket sandbox refusal no longer says oam cannot connect to a
  socket.** oam has dialled Unix sockets since 0.18.0; what the sandbox cannot
  do is pin one, because the launcher only grants a TCP host and port. The
  refusal now says that, and its remedy is "connect over TCP, or unset
  `POSTGRES_MCP_SANDBOX`" -- it no longer sends you to
  `POSTGRES_MCP_RUNTIME=node`, which the socket does not need.
- **The launcher finds an oam installed to `OAM_INSTALL_DIR`.** That variable
  is where oam's installers and `oam self-update` put the binary, but discovery
  only checked the default directories and `PATH`, so an oam installed
  somewhere custom and not on `PATH` was never found. `$OAM_INSTALL_DIR` is now
  checked first.

### Added
- **An integration test runs the sandbox against a real oam and database.**
  With `OAM_BIN` and `DATABASE_URL` both set, it completes an MCP handshake and
  a `select 1` through the launcher with `POSTGRES_MCP_SANDBOX=1
  POSTGRES_MCP_RUNTIME=oam`, then checks under the launcher's own flags that
  the pinned port connects and the port next to it is refused with
  `ERR_ACCESS_DENIED`. The grant semantics oam 0.18.0 changed were measured by
  hand until now.
- **`scripts/check-oam-floor.mjs`, ported from aws-mcp.** It checks that every
  floor claim in the launcher, the README and the suite names the same version
  as `OAM_MIN` (on every `npm test`, through `src/oam-floor.test.ts`), and,
  from `release.sh`, that the floor is not behind the latest oam release.
  `POSTGRES_MCP_ALLOW_STALE_OAM=1` releases on an old floor deliberately; no
  network is not a failure.

## [0.13.8] - 2026-10-06

### Changed
- **The oam floor moves from 0.15.2 to 0.18.0, so the `postgres-mcp` launcher
  no longer runs the server on an older oam.** This server is verified on one
  oam release at a time, and the floor keeps the launcher off anything older
  than that release. 0.18.0 is verified on the published
  aarch64-pc-windows-msvc binary, checksum matched against the release
  SHA256SUMS, through the launcher with `OAM_BIN` pointing at it and a local
  PostgreSQL 18.3: a full MCP handshake listing all 23 tools (the same 23 as on
  Node), a `pg_readonly` query answering byte-for-byte as it does on Node (same
  rows, same `dataTypeName` values), and the server process confirmed as that
  binary (`oam run .../dist/index.js` as the launcher's child). The sandbox the
  README documents was re-measured on it: with `POSTGRES_MCP_SANDBOX=1
  POSTGRES_MCP_RUNTIME=oam` the launcher spawns `oam --permission
  --allow-net=localhost:5432 --allow-env=... run`, the same query answers as it
  does on Node, and under the same flags a connect to port 5433 and a file read
  are refused with `ERR_ACCESS_DENIED`. **If the launcher finds only an oam from
  0.15.2 to 0.17.x, it now falls back to Node under the default
  `POSTGRES_MCP_RUNTIME=auto`, and exits with an error under
  `POSTGRES_MCP_RUNTIME=oam` or `POSTGRES_MCP_SANDBOX=1`** -- it says so on
  stderr, naming the version it found and the floor (measured with oam 0.17.0:
  `is oam 0.17.0, older than 0.18.0; using Node instead.`). On Node every tool
  answers the same; what is lost is the sandbox, which needs a fresh oam at the
  floor and refuses to start without one. A host that launches the command with
  `oam run` on 0.15.2 to 0.17.x now hands off to a newer oam or to Node instead
  of serving in-process. A client that runs `oam run
  /path/to/postgres-mcp/dist/index.js` directly bypasses the launcher and keeps
  the oam it names. Run `oam self-update`, or set `POSTGRES_MCP_RUNTIME=node` to
  make the choice explicit.

### Fixed
- `release.sh` waits up to 600 s, not 300, for npm to serve a new version before
  the MCP Registry step, and polls npm up to 120 times 5 s apart in its final
  check, not five times. `scripts/post-publish-smoke.sh` tries its `npm install`
  of the new version up to 60 times, 10 s apart, instead of once. On 2026-09-29
  the @yawlabs/fetch-mcp 0.8.2 release spent 295 s of its 300 s gate waiting for
  npm to serve the new version, and `npx` needed 313 s, 24 of its 30 attempts,
  to install @yawlabs/lemonsqueezy-mcp 1.0.1. Release tooling only; the server
  itself is unchanged.
- `release.sh` runs every mcp-publisher call to the MCP Registry, each login and
  each publish attempt, under coreutils `timeout` (`MCP_PUBLISH_TIMEOUT_S`,
  default 90 s) where one (or Homebrew's `gtimeout`) is on PATH -- without one
  the call runs unbounded, and a warning says so -- because mcp-publisher waits
  for the registry's answer with no limit of its own and a registry that never
  answered would have hung the release. A publish attempt that gets no answer is
  retried on the same 30, 60 and 90 s clock as the registry's own 429-504: one
  the limit stopped, which used to hang the step, and one whose connection
  failed or dropped (the client's `error sending request` or
  `error reading response`), which used to fail it at once. A login the limit
  stopped says the registry did not answer; one that failed any other way says
  how to read mcp-publisher's output (a 401 is the registry refusing the token
  exchange; a 429, a 5xx or a connection error is the registry or the network)
  instead of naming token scopes, which never fail a login: the registry reads
  the org role at login and refuses only at publish. A publish refused with a
  403 says what the io.github.YawLabs namespace takes: a YawLabs org Owner whose
  token can read org roles. Release tooling only; the server itself is
  unchanged.
- `scripts/update-manifests.mjs` escapes every value it writes into a Ruby
  string in the Homebrew formula (CodeQL js/incomplete-sanitization). The
  description was escaped for `"` only, so a `\"` in it came out as `\\"`, an
  escaped backslash and then a closing quote, and a `#{...}` in it would have
  run as Ruby when brew loaded the formula. A new `rubyString()` escapes the
  backslash first, then `"`, a `#` that starts interpolation, CR and LF, and is
  applied to desc, homepage, version, license, the asset URLs and hashes and
  the command name. The script only runs its release steps when executed
  directly (comparing real paths, so a junction or symlink still counts), so
  `src/update-manifests.test.ts` can import it. For the real package.json the
  generated formula and Scoop manifest are byte-identical to before. Release
  tooling only; the server itself is unchanged.

## [0.13.7] - 2026-09-29

### Fixed

- **`release.sh` reads npm's per-version document and retries the MCP Registry
  publish.** Every "is x.y.z on npm?" check -- the step-5 skip, the CI hand-off
  poll, the npm propagation wait and the step-8 verify -- now goes through one
  helper that reads the per-version document the MCP Registry's validator
  fetches, not `npm view`'s whole packument, which Cloudflare's edge can serve
  up to 5 minutes stale after a publish. A re-run whose `npm publish` still
  gets npm's E403 "cannot publish over the previously published versions"
  treats the version as published instead of failing with the token-error
  message. The MCP Registry publish is attempted up to four times, 30/60/90 s
  apart, but only on the answers waiting cures -- the version not found yet,
  "Likely transient, retry later", a failed npm metadata fetch, or the
  registry's own HTTP 429, 502, 503 or 504 -- with a fresh registry login
  before each retry; any other error still fails at once, and a
  duplicate-version answer counts as done.

### Documentation
- **The README's Add to Yaw MCP button now sits directly under the title, and
  the follow badge links to @YawLabs.** The one-click install button and its
  one-line caption moved up from further down the page, so they are the first
  thing under the name on npm and GitHub, and the X badge at the bottom points
  at [@YawLabs](https://x.com/YawLabs) instead of @TokenLimitNews. npm shows the
  README from the published package, which is why it takes a release to carry
  this there; the package's code is unchanged from 0.13.6.

## [0.13.6] - 2026-09-23

### Fixed
- **A `POSTGRES_AUDIT_LOG_FILE` that names a directory stops the server at startup on Windows too (#61).** There,
  opening a directory for append succeeds, and the `EISDIR` only surfaced on the first write: one warning, then every
  audit line lost. The server now checks the opened handle and refuses to start with `audit log path "..." is a
  directory, not a file`, as it already did on Linux, where the open itself fails.

## [0.13.5] - 2026-09-23

### Fixed

- **Agent SQL that never ran now leaves an audit line (#42).** Whether a call
  that failed before its statement was sent wrote a line depended on which
  helper it went through. `runInternal` connects inside its audited step, so
  a refused connection wrote an `internal` line with `ok: false` and
  `sqlstate: "ECONNREFUSED"` for every tool that starts with a catalog query.
  The three runners behind agent SQL checked the connection out, opened the
  transaction and ran any hooks BEFORE the audited step, so `pg_query`,
  `pg_readonly` and `pg_explain` -- the tools the trail exists for -- wrote
  nothing, and so did `pg_kill`, whose checkout sat before its audit too.
  Measured by calling all 23 tools over stdio against
  `postgres://u:p@127.0.0.1:1/x` with `POSTGRES_AUDIT_LOG=stderr` (24 calls;
  `pg_explain` once plain and once with `hypothetical_indexes`): 13 lines,
  none of them `user`, and 11 calls with no line at all. An operator asking
  "what did the agent try to run during the outage" found nothing for
  exactly the tools that carry agent SQL. The same shape hid a failed
  `BEGIN` and a hook setup that threw: a `pg_explain` whose hypothetical
  index could not be created never ran its statement, and its only line was
  the HypoPG-installed check, with `ok: true`. The checkout, the `BEGIN`, the
  hook savepoint and the hypothetical-index setup now sit inside the
  statement's audited span, so whichever of them fails writes the
  statement's one `user` line: `ok: false`, the agent's `sql` (its keyword
  and hash under `POSTGRES_AUDIT_REDACT`), `params` as a count, the `tool`,
  and the code where there is one -- the Node code for a refused or
  unresolvable connection, none for a connect timeout or a missing
  `DATABASE_URL`, the SQLSTATE for a `BEGIN` or a setup the server refused
  (`42P01` for a hypothetical index on a table that does not exist). Never
  two: the span is one wrapper and nothing inside it audits on its own, so a
  statement that is sent and fails writes exactly the line it always did.
  `pg_kill`'s signal statement gets the same treatment. Review of the fix
  found two more silent paths with the same shape. `pg_explain` with a
  version-floored option (`settings`, `wal`, `generic_plan`, `memory`,
  `serialize`, `buffers` without `analyze`) probes `server_version_num`
  before composing its statement, the probe swallowed every failure into its
  "assume oldest" sentinel, and the gate then answered "the server version
  could not be determined ... drop the option and re-run" with no line
  written -- the wrong remediation for an outage, and the same unaudited
  probe is what six other tools ran first. The probe is now an `internal`
  line like the catalog SQL `runInternal` sends: once per successful
  reading, which is then cached for the life of the process (calls that
  race the first reading share one probe and one line), and on every probing
  call while the server is unreachable, since a failure is not cached. And
  the two gates that turn the sentinel into an error, `pg_explain`'s and
  `pg_io_stats`'s, now report the probe's own failure when it threw (`connect
  ECONNREFUSED ...`, `DATABASE_URL is not set`), keeping "could not be
  determined" for a server that answered something unparsable. The second
  path: the seven tools that run several catalog queries on one shared
  connection (`pg_describe_table`, `pg_health`, `pg_advisor`,
  `pg_replication_status`, `pg_seq_scan_tables`, `pg_unused_indexes`,
  `pg_io_stats`) checked that connection out before composing their first
  statement, so once the version was cached -- an outage that begins
  mid-session, the case the trail exists for -- a refused connection wrote
  nothing for any of them. `withSharedClient` now checks the connection out
  inside its first statement's audited step, so the refusal is that
  statement's `ok: false` line; statements waiting on the same checkout, or
  issued after it failed, fail with the same error and write nothing, and
  the failure still propagates as the exception every caller handles. The
  same 24 calls now write 30 lines (a tool that probes and then queries logs
  a failed probe and then its failed first statement), three of them `user`,
  and no call is silent; with the version cached beforehand, each of the
  seven writes its first statement's line. The README's "Audit logging"
  section says which line each tool writes for a refused connection -- for
  `pg_explain` that is the `EXPLAIN` itself unless a version-floored option
  or `hypothetical_indexes` was passed, when the probe's or the HypoPG
  check's line is the record and the `EXPLAIN` text is not on it. Two things
  follow for readers of the trail. `ms` on a `user` line (and on `pg_kill`'s)
  now runs from the checkout to the statement's completion, so it includes
  waiting for a pooled connection and the transaction setup, as `internal`
  lines already could. And a refused connection comes back from
  `runReadOnly`, `runReadWrite`, `runReadWriteRollback` and `pg_kill`'s
  handler as `{ok: false}` like every other failure, where it used to
  propagate as an exception; over MCP that is the same `isError` envelope,
  its message now ending in the code, `(code: ECONNREFUSED)`. Tests drive
  each of the three runners against a pool whose `connect()` rejects and
  against a client whose `BEGIN` is refused, `runReadOnly` against a connect
  timeout, a missing `DATABASE_URL` and a hook setup that throws, `pg_query`
  and `pg_readonly` through the MCP wrapper for the `tool` tag, `pg_kill`
  against a rejecting `connect()`, `pg_explain` against a stubbed server that
  refuses `hypopg_create_index` and against a probe that fails, the probe
  itself for its shared, once-per-reading line, `withSharedClient` for the
  first statement's line under a fan-out, and each of the seven
  shared-connection tools with the version cached and the connection then
  refused; every fake client also records when it was released, so the
  restructured release paths are checked against their last statement.

## [0.13.4] - 2026-09-18

### Security

- **`POSTGRES_MCP_SANDBOX` no longer turns itself off without a word; when
  the sandbox cannot be applied, the launcher refuses to start (#41).** Four
  paths left an operator believing they were sandboxed when they were not, and
  none of them printed anything.
  - **The value.** Only the exact value `1` enabled the sandbox, so `true`,
    ` 1` and `TRUE` ran unsandboxed. It now reads like the audit variables:
    `1` or `true` on, `0`, `false` or `off` off, trimmed and case-insensitive.
    Any other value (`yes`, `on`) stops the launcher with a message naming the
    accepted ones. So does a value that is set but empty or only whitespace,
    as the audit variables have done since 0.13.3: that is what
    `"POSTGRES_MCP_SANDBOX": "${SANDBOX}"` becomes when the variable is unset
    where the MCP client runs, and reading it as unset ran the server
    unsandboxed for an operator who had asked for the sandbox. Only a variable
    that is not set at all counts as unset.
  - **The runtime.** `POSTGRES_MCP_RUNTIME=node`, no usable oam under `auto`,
    and an oam that failed to spawn all served without `--permission` -- in
    the launcher's own process, or handed off to Node -- with no message at all
    when no oam existed. Each now refuses, in every mode and on every host,
    with the fix named.
  - **The network grant.** An unset `DATABASE_URL`, a URL with no host
    (`postgres:///db` leaning on `PGHOST`, `postgres://u@/db`), a host list
    with ports, or anything `new URL()` rejected produced a bare `--allow-net`:
    every host on the internet. `postgres://h1,h2/db` produced
    `--allow-net=h1,h2:5432`, which oam reads as `h1` on every port plus
    `h2:5432`. And `?host=`, `?port=`, `PGPORT` and percent-encoded hosts were
    ignored, which denied working setups their own database. The grant is now
    the one `host:port` the pg driver dials, resolved the driver's way --
    `?host=`/`?port=`, then the URL, then `PGHOST`/`PGPORT`, then
    `localhost:5432` -- and the suite checks it against the bundled pg on
    thousands of generated connection strings. With `DATABASE_URL` unset no
    `--allow-net` is passed at all, so every connection is denied and the
    server reports the missing variable as it does unsandboxed. A Unix socket,
    a host list, a port outside 1-65535, a host an exact grant cannot match, or
    an unreadable or non-`postgres://` URL now refuses; `DATABASE_URL` is never
    printed.
  - **Windows.** An allowlisted variable spelled in another case (`pghost`,
    `postgres_audit_log`) reached the launcher, because Node reads names
    case-insensitively there, and was then stripped from the sandboxed server,
    because oam matches them exactly -- so a lower-case audit variable silently
    switched the audit trail off. Each is now passed in its exact spelling.

  **Upgrading:** this stops setups that only appeared to be sandboxed: the
  sandbox set with no usable oam under `auto`, with
  `POSTGRES_MCP_RUNTIME=node`, to a value such as `yes`, or to an empty value.
  Each now gets a message naming the fix; remove `POSTGRES_MCP_SANDBOX` or set
  it to `0` to keep running without it.

## [0.13.3] - 2026-09-18

### Fixed

- **`pg_kill` now writes an audit line.** The other tools audit their SQL
  through `runUserQueryAudited`, `runInternal` or `withSharedClient`.
  `pg_kill` uses none of them -- it needs the raw client, to capture the NOTICE
  that explains a `false` answer -- and queried that client directly, so with
  `POSTGRES_AUDIT_LOG` on, cancelling a query or terminating a backend left no
  line at all. Measured on PostgreSQL 17: one statement sent, zero lines
  written, and the cancelled statement's own `57014` line tied to nothing. It
  was the one tool whose whole purpose is to affect sessions other than its
  own. The signal call is now wrapped in place, on the same client, so NOTICE
  capture is unchanged. The line carries `tool: "pg_kill"` and
  `source: "internal"` (the server composes the statement; the agent supplies
  only the pid), and `params: 1` -- the pid is a bound parameter, and the
  trail logs parameter counts, never values, with no exception carved out for
  a harmless one. `ok` reports whether the statement ran, so a
  `signaled: false` answer still reads `ok: true`. Checked on PostgreSQL 15,
  17 and 18: exactly one line for each cancel, terminate and unknown-pid call,
  with the NOTICE still in the tool's `note` and absent from the log. The
  README's "What the trail does not show" list is updated to match (#39).
  It also says what `ok` cannot tell you, and how to find the target's own
  line, the latter from 600 cancel and terminate calls measured over loopback
  TCP on PostgreSQL 15, 17 and 18. With the pid unlogged, `ts` is all that
  pairs the two lines: 81% of target lines carried the `pg_kill` line's
  millisecond or the next, but terminating a CPU-bound target took up to
  271 ms, and a statement timeout writes the same `57014` a cancel does.
  `ok: true` does not show that the target stopped: postgres answers `true`
  once the signal is sent, and on all three versions a session idle in a
  transaction ignored the cancel and carried on. And when the pid names the
  connection `pg_kill` itself runs on, its own line reads `ok: false` with
  `57014` or `57P01` -- after a terminate, with that backend gone.
- **A cancel or a statement timeout that lands inside the row-cap `DECLARE` is
  no longer swallowed.** Agent SQL runs through a cursor so the row cap is
  enforced by postgres, and a statement that cannot be a cursor (DDL, DML)
  fails at `DECLARE` and is run directly instead. That fallback fired on ANY
  `DECLARE` failure. `DECLARE` plans the query and locks every relation it
  reads, so a statement blocked on a table lock -- the "app is frozen" case
  `pg_inspect_locks` and `pg_kill` exist for -- is blocked inside it. Measured
  on PostgreSQL 15, 17 and 18, identically: cancelling such a `pg_readonly`
  call answered `signaled: true`, the backend went from `DECLARE ...` straight
  to the bare statement and blocked again, and when the lock was released the
  call returned **rows**, with `ok: true` in the audit log. A 3000 ms
  statement timeout fired, was swallowed, and the statement waited another
  3000 (6003 ms measured), holding its pooled connection for both. The
  second attempt ran outside the row cap, on the unbounded path the cursor
  exists to avoid. And a terminate had its `57P01` replaced by the error of a
  `ROLLBACK TO` sent down the dead socket, so the agent read "Connection
  terminated unexpectedly" and the audit line carried no `sqlstate`. The
  fallback now runs only for the two SQLSTATEs with which postgres says a
  statement cannot be a cursor: `42601` and `0A000`. That set was measured,
  not assumed: 69 statement classes on each of the three versions, and every
  `DECLARE` failure outside it (`42P01`, `42703`, `42883`, `22012`, `42P18`,
  `08P01`) failed the same way on a direct run, so surfacing it at once
  changes no outcome. After the fix the cancel returns `57014` in under
  200 ms, the timeout fires once (3009 to 3027 ms), and the terminate reports
  `57P01`. Affects `pg_readonly`, `pg_query` and `pg_explain`.
- **`pg_kill` no longer takes the server down when its connection drops
  mid-call.** 0.13.2 gave every checked-out connection an `error` listener,
  because pg-pool removes its own while a client is out and node-pg's emit
  with no listener is an uncaught exception. "Every" missed one: `pg_kill`
  needs the raw client for its NOTICE listener and called
  `getPool().connect()` itself. With a connection dropped while its query was
  in flight the process exited, 7 of 7, and the tool call was never answered;
  the same drop under `pg_readonly` returned an error and kept serving.
  `pg_kill` now checks out through `acquireClient()` like everything else
  (7 of 7 survive, the error is returned, the next call succeeds), and a test
  fails if any source file checks a client out of the pool on its own (#57).
- **`pg_kill` says what a permission denial looks like.** Its description,
  which is what an agent plans from, said a denied signal comes back as
  `signaled: false` with postgres's NOTICE in `note`. Postgres raises instead
  -- `42501`, in every branch of `signalfuncs.c` on 15 through 18, and
  measured on 18 -- so the call returns an error and the target keeps
  running. The string the code quoted as that NOTICE was PostgreSQL 15's
  ERROR message. The description, the schema comments and the handler comment
  now say so, and say that `signaled: true` means the signal was sent, not
  that the target stopped. The fallback `note` for a bare `false` no longer
  lists a missing permission as a cause, which could send an agent looking
  for a grant that was never the problem (#56).
- **An empty `POSTGRES_AUDIT_LOG` or `POSTGRES_AUDIT_REDACT` stops the server
  at startup instead of counting as unset.** An MCP client config entry such
  as `"POSTGRES_AUDIT_REDACT": "${AUDIT_REDACT}"`, whose variable is unset
  where the client runs, can reach the server as present and empty -- and with
  auditing on, that logged full SQL for an operator who had asked for hashes,
  with no warning. An empty `POSTGRES_AUDIT_LOG` was read as unset too:
  auditing silently stayed off, or -- next to a `POSTGRES_AUDIT_LOG_FILE` --
  stayed on through the file, a guess either way. Both now refuse to start,
  whitespace-only values included, as `POSTGRES_AUDIT_LOG_FILE` already did;
  only a variable that is not set at all counts as unset. **Upgrading:** a
  config that sets either flag to an empty value started on 0.13.2 and will
  not start now. Remove the variable, or set it to `0` or `1` -- and next to a
  `POSTGRES_AUDIT_LOG_FILE`, remove it or set `1`, since `0` with a file set
  is refused as before. The error for an unrecognized
  `POSTGRES_AUDIT_REDACT` now names the real risk, unredacted SQL, instead of
  a silently disabled audit trail (#40).

## [0.13.2] - 2026-09-14

### Fixed

- **The server no longer exits when a connection it has checked out dies.**
  pg-pool listens for `error` on idle connections but removes that listener
  while a connection is checked out, and node-pg emits `error` on the client
  when its socket dies. With no listener, that emit is an uncaught exception,
  and the process ended -- so a `pg_terminate_backend` aimed at the server's
  connection, an `idle_in_transaction_session_timeout`, or a network drop
  during any tool call took the whole MCP server down. Measured on PostgreSQL
  15: two uncaught exceptions with a checked-out client, none once a listener
  is attached, and the query in flight is rejected either way. Every checkout
  now carries a listener for as long as it is out; a death is logged to stderr,
  the call returns its error, and the dead connection is dropped from the pool.
  One contract change rides along: when the user's statement succeeded and
  only the closing `ROLLBACK` failed, `pg_readonly`, `pg_query` and
  `pg_explain` now return the rows (`ok: true`) and discard the connection,
  where before they returned `ok: false` and pooled a connection whose
  transaction state was unknown. Nothing persists either way -- the
  transaction was read-only or always-rollback -- so the rows are real.
- **`pg_explain` runs its HypoPG cleanup inside the transaction, and drops the
  connection if that cleanup fails.** `hypopg_reset()` ran after the ROLLBACK,
  in autocommit. Behind a transaction-mode pooler (PgBouncer, which the README
  lists as supported) a backend is pinned to the connection only until the
  transaction ends, so the reset could reach a different backend than the one
  holding the hypothetical indexes -- and report success, leaving them to skew
  the next plan on that backend. The cleanup now runs after a `ROLLBACK TO` a
  savepoint taken before the indexes are created, so it works whether or not
  the user's statement aborted the transaction, and before the final
  `ROLLBACK`. A cleanup that still fails is handled as described in the next
  entry; the plan itself is always returned.
- **A HypoPG cleanup that fails is retried, and if it fails again the
  session's own backend is terminated -- so the failure cannot reach the next
  client even through a connection pooler.** Discarding the connection after
  a failed cleanup was the previous answer, and it is only half of one: behind
  a transaction-mode pooler such as PgBouncer that closes the link to the
  pooler, while the server backend goes back into the pooler's pool with the
  hypothetical indexes still on it, and the pooler's next client plans against
  them. Nothing sent after the transaction ends can help, because the pooler
  may route it to a different backend. Now, when a live server refuses the
  cleanup (a cancel or statement timeout landing on `hypopg_reset()`), it is
  retried once inside the same transaction, after a `ROLLBACK TO` clears the
  abort; a retry that succeeds keeps the connection. If the retry fails too,
  `pg_terminate_backend(pg_backend_pid())` is sent while the transaction still
  pins the backend -- any role may end its own session, verified as a
  non-superuser on PostgreSQL 15 and 18 -- and the connection is discarded.
  A cleanup that failed because the socket died is neither retried nor
  "terminated": there is no backend left to reach. A socket error is
  recognised by its shape -- a SQLSTATE is five characters from `[0-9A-Z]`,
  while node-pg passes a reset connection through with an errno code such as
  `ECONNRESET` -- so a reset is not mistaken for a server's refusal. Nothing
  escalates when nothing was created: HypoPG present in `pg_extension` but not
  callable by the role fails the first create, and the cleanup is skipped
  rather than turned into a terminate on every call. A terminate the server
  refuses (42501, or a transaction that could not be cleared to send it) is
  reported as "not terminated", the transaction is ended, and the connection
  is discarded. After a terminate, the result's column type names are resolved
  through the pool instead of the dead connection. Applies to `pg_explain`
  with `hypothetical_indexes` and to `pg_index_advisor`, and stderr reports
  each step -- including, as that, the socket closing after a terminate this
  process asked for.
- **`pg_index_advisor` no longer strands hypothetical indexes on a pooled
  connection when its transaction aborts.** The teardown ran `hypopg_reset()`
  before `ROLLBACK`. Two statements run outside a savepoint while hypothetical
  indexes are live -- dropping a costed candidate and sizing the accepted ones --
  and when either failed (a statement timeout, a cancel), the transaction was
  already aborted, so Postgres refused the reset with SQLSTATE 25P02 and the
  indexes outlived the call. HypoPG indexes are session-scoped, so the
  connection went back to the pool still carrying them, and the next
  `pg_explain` or `pg_readonly` call to borrow it planned against indexes that
  do not exist, until the next advisor call or the 60-second idle timeout
  cleared them. No data was written. The teardown now rolls back to a savepoint
  taken at the start of the call, which clears the aborted state while keeping
  the transaction open -- and, behind a transaction-mode pooler such as
  PgBouncer, keeps the same backend -- so the reset reaches the indexes on every
  path. If cleanup still fails, the retry-then-terminate sequence in the
  `pg_explain` entry above applies.
- **`pg_index_advisor` reports a search it could not finish instead of
  returning a partial result as complete.** Once its transaction was lost --
  a failed `hypopg_drop_index`, a socket death, a statement timeout landing on
  one of its own savepoint statements -- every later candidate failed to
  create, each failure read as "HypoPG declined this shape", and the call
  returned `ok` with whatever had been accepted so far, or with an empty list
  and no warning at all. A lost transaction is now recognised the moment a
  savepoint statement is refused, the search stops sending, and the call
  returns an error naming the first cause. A loss during the final sizing pass
  keeps the recommendations (the search was complete) and says which sizes are
  missing. The existing-index read and the sizing query are isolated behind
  savepoints, so their soft failures (a warning, a null size) no longer take
  the rest of the call down with them.
- **`pg_index_advisor` says which candidates HypoPG refused to create, and
  why.** A candidate whose `hypopg_create_index` failed was skipped without a
  trace, indistinguishable from one that did not help. They are now listed in
  one warning with the server's reason (capped at five, with a count).
- **`pg_index_advisor` error messages say what failed.** The `hypopg_reset()`
  on entry is checked: a HypoPG installed in a schema off the `search_path`
  passes the extension probe and failed here with a cascade of "current
  transaction is aborted"; it now fails with its own error and a hint about
  `search_path` and EXECUTE. A failed column read names itself instead of
  returning the bare Postgres error.
- **`npm test` fails when a test suite throws while being collected.**
  `node --test` prints such a suite as `not ok` but exits 0 with `# fail 0`
  (measured on Node 22.22), so a `describe` whose body threw -- a bad import, a
  fixture that could not be read -- left every test in that file silently
  unrun and the run green. The runner now also writes TAP to a file and fails
  on a top-level `not ok`.

### Added

- A unit test reads the README's Auto-allow and Always prompt lists back and
  checks them against every registered tool's `readOnlyHint`: each tool must
  appear in exactly one list, and in the one its annotation says. It is what
  would have caught #34.

### Changed

- **`release.sh` finds the integration matrix from any checkout path.** It
  converted the repo path for WSL by rewriting a `/<drive>/` prefix, but Git
  Bash mounts more than drive letters -- `/tmp` is `%LOCALAPPDATA%\Temp` -- so
  a release run from a checkout there aborted at step 2 with "No such file or
  directory". It now asks MSYS for the Windows path (`pwd -W`) and converts
  that. The failure message no longer claims the matrix covers only PG17 and
  PG18; it runs every cluster WSL Ubuntu has.

### Documentation

- The `pg_explain` tool description -- the text an agent actually reads -- now
  says what an `EXPLAIN ANALYZE` rollback does not undo: a sequence the
  statement advanced stays advanced, and a side effect of a function the
  statement called (`pg_terminate_backend`, an advisory lock) persists.

## [0.13.1] - 2026-09-14

### Changed

- npm and MCP Registry listing metadata: bugs URL, core keywords, and
  server.json title/repository/websiteUrl.
- `release.sh` writes a `## [x.y.z]` changelog entry for every release --
  promoting `[Unreleased]` when it has content, otherwise generating one from
  the commit subjects since the previous tag -- keeps Keep-a-Changelog link
  references current when a file has them, and takes the GitHub release notes
  from that entry instead of from `git log` subjects. Before this, a release
  with nothing under `[Unreleased]` got no entry at all, and every GitHub
  release page showed raw commit subjects.

## [0.13.0] - 2026-09-13

No runtime changes.

### Changed

- **`release.sh` waits for npm to serve the version before publishing to the
  MCP Registry.** `npm publish` returns when the registry accepts the tarball,
  but the version is not yet readable from npm's CDN-backed read path, and the
  MCP Registry validates by reading it -- so the registry step could fail with
  `version 'x.y.z' was not found (status: 404)` and need a re-run. The wait
  polls the exact URL the registry's validator fetches with `curl` (not
  `npm view`, whose metadata cache can outlast the condition), warns rather
  than fails on timeout so `mcp-publisher` still reports its own error, and
  can be skipped with `SKIP_NPM_WAIT=1` or retuned with `NPM_WAIT_TIMEOUT_S`
  (#45).
- README: the X follow badge moved from the top of the page to the bottom, so
  the description leads on npm and GitHub (#46).

### Documentation

- **The README's per-tool gating list covers every tool.** `pg_io_stats`,
  `pg_seq_scan_tables` and `pg_index_advisor` were in neither authority class;
  all three are annotated read-only and join Auto-allow. `pg_explain` moves to
  Always prompt, where its `destructiveHint: true` annotation already put it:
  the old "without ANALYZE-of-write" condition depended on a call argument that
  no per-tool toggle can see. The `pg_query` entry now says writes also need
  `ALLOW_WRITES=1`, the duplicate `pg_list_roles` entry is gone, and the
  `ALLOW_WRITES` configuration row names `pg_kill`, which it also gates (#34).
- The `EXPLAIN ANALYZE` rollback is described precisely: the written rows do
  not persist, but a sequence the statement advanced stays advanced.

## [0.12.4] - 2026-09-13

### Fixed

- **The launcher always uses the newest oam, and the minimum is now the latest
  release, 0.15.2.** It used to take the FIRST oam binary it found and only
  then check its version, so a stale copy hid a current one. Every oam binary
  it can see -- the installed locations, then `PATH` -- is now asked for its
  version, and the newest at or above 0.15.2 wins; a tie keeps the installed
  copy.
- **An oam host older than the floor no longer serves the server itself.**
  When a client ran `oam run bin/postgres-mcp.mjs` with an old oam and no
  usable one was found, the server ran on that old oam. It now hands off to
  the newest usable oam, or to Node on `PATH`, or exits with an error when
  there is neither -- with or without `POSTGRES_MCP_SANDBOX=1`. Any spawn from
  an oam host pipes stdio, because an oam before 0.9.0 treats `inherit` as
  `pipe` and the MCP handshake never answers.
- **A chosen oam that fails to spawn still falls back.** When the oam passed
  its version check but could not be started (deleted or replaced in between),
  the failed child still emits `close`, and an oam host waits for `close` --
  so without a guard the launcher would exit in the middle of the fallback and
  serve nothing. The exit mirror, the stdio pipes and signal forwarding now
  all wait for the child's `spawn` event, which also keeps an in-process
  fallback from inheriting signal handlers meant for a child that never ran.
- **A bad `OAM_BIN` is reported instead of silently ignored.** A path that does
  not exist, an oam below the floor, or a binary that will not run is named on
  stderr, and discovery carries on instead of dropping straight to Node.
- **`POSTGRES_MCP_RUNTIME=node` now always means Node.** Launched under
  `oam run`, it hands off to Node on `PATH` rather than staying on oam.
- Each `oam --version` probe is bounded at 5s, so a wedged binary on `PATH`
  cannot hang the launch.

`POSTGRES_MCP_SANDBOX=1` still forces a freshly launched oam on a supported oam
host, and when none is usable under `POSTGRES_MCP_RUNTIME=auto` the server
still runs without the sandbox, in the host oam itself, as before.

## [0.12.3] - 2026-09-12

### Fixed

- **The launcher no longer starts a second, nested oam when a host already runs
  it on oam.** A host that resolves the package's `bin` and launches
  `oam run bin/postgres-mcp.mjs` -- Yaw MCP does -- paid for two runtime boots
  per server: the launcher discovered an oam binary and spawned it without
  checking what it was already running on, measured on Windows as `oam.exe`
  with a nested `oam.exe` + `conhost.exe` underneath. When `process.versions.oam`
  clears the same 0.9.0 floor a discovered binary must, the server is now
  imported into the running process, with no discovery, no `oam --version`
  probe, and `OAM_BIN` not consulted. `POSTGRES_MCP_SANDBOX=1` still goes
  through discovery, because `--permission` only applies to a freshly launched
  oam -- but, as before, if discovery fails under the default
  `POSTGRES_MCP_RUNTIME=auto`, the fallback serves in-process without the
  sandbox. A host oam below the floor takes the discovery path as it always did.

### Documentation

- **Audit logging is documented in the README.** `POSTGRES_AUDIT_LOG`,
  `POSTGRES_AUDIT_LOG_FILE` and `POSTGRES_AUDIT_REDACT` shipped in 0.12.0 with
  no user-facing documentation outside this file. The Configuration table now
  lists them, and a new section covers the line format, what is never logged,
  the strict value parsing, the file sink, the sandbox caveat, and which
  statements the trail does not show -- notably `pg_kill`, which writes no
  line. Every field and edge case was checked against a running server,
  including PostgreSQL 17.
- **`POSTGRES_MCP_SANDBOX` is documented**, with its sharp edges: only the
  exact value `1` enables it, it does nothing unless the server really runs
  under oam, and the network grant is left open when `DATABASE_URL` names no
  single host.
- The "What's new" section describes 0.12 instead of 0.11.0, the Runtime
  section counts 23 tools rather than 22, and the two links to
  "Per-tool gating in the host" resolve again.

## [0.12.2] - 2026-09-12

No runtime changes.

### Changed

- The npm package description, keywords and homepage are sharper, lint runs
  biome through the version the lockfile installs, and the README has an X
  follow badge.

## [0.12.1] - 2026-08-31

### Security

- **`pg_index_advisor` ran caller-supplied SQL on a protocol that accepts
  MULTIPLE statements.** Every other tool sends user SQL through
  `runReadOnly`, which pins `queryMode: 'extended'` precisely because the
  extended protocol refuses to parse a multi-command string. The advisor
  instead reached the server through `withSharedClient`, which called
  `client.query(sql, [])` -- and pg picks its protocol from the values array,
  where an EMPTY one selects the SIMPLE protocol. So a workload entry like
  `SELECT 1; COMMIT; DROP SCHEMA public CASCADE;` ended the enclosing
  `BEGIN READ ONLY` transaction mid-string and ran the rest in the autocommit
  that followed. This is the same stacked-query class that defeated the
  archived reference server. The reachable vector is the `statements` argument:
  `pg_stat_statements` records a multi-command string one statement at a time,
  so a stacked payload cannot arrive through the tool's other input. The tool is
  annotated `readOnlyHint: true`, so hosts routinely auto-allow it.

  Forcing the extended protocol everywhere is NOT the fix, and the reason is
  worth recording: that protocol requires the bind parameter COUNT to match the
  statement's placeholders, while this tool exists to plan normalized
  `pg_stat_statements` text whose `$n` are deliberately unbound
  (`EXPLAIN GENERIC_PLAN`). Binding NULLs to satisfy it was measured and
  rejected -- `col = NULL` is provably false, so the planner collapses to a
  zero-cost `Result` node (a real 917.54-cost plan became 0), which would have
  left `min_improvement` unsatisfiable and the advisor silently recommending
  nothing.

  Each statement is now validated ONCE on the extended protocol and routed by
  SQLSTATE: success means a single command with no placeholders, and its plan is
  reused rather than re-planned; `08P01` (bind-count mismatch) means a single
  command whose placeholders are unbound, since BIND is only reachable once
  PARSE has already succeeded; anything else is refused, which catches `42601`
  without matching on message text postgres localizes. Pinned by unit tests and
  by an integration test per major that fires the payload at a canary table and
  asserts it survives.

### Fixed

- **The advisor's greedy search was not greedy.** Its contract is that each
  accepted index stays in place while the remaining candidates are re-costed on
  top of it -- that interaction is the whole reason to run a search rather than
  rank candidates independently. But the per-candidate evaluation dropped the
  hypothetical index it created, and nothing recreated the winner, so every
  round re-measured against the bare baseline. Two candidates that fixed the
  same statement were therefore both credited in full for it. Accepted
  candidates now persist across rounds. Two related corrections came out of the
  same pass: a statement is never recorded as more expensive than it already was
  (an index only ever ADDS a path, so a higher reading is estimate wobble, and
  storing it let the reported total climb between rounds), and the EXPLAIN
  budget is refunded when HypoPG declines a candidate outright, since no EXPLAIN
  was ever issued for it.

- **Audit lines never carried the `tool` field they advertise.** The
  `AsyncLocalStorage` that tags a statement with the tool that issued it shipped
  in 0.12.0 with no caller outside its own test, so every real audit line was
  missing the one field that tells an operator which tool ran a statement.
  `wrapToolHandler` now takes the tool name as a required argument, so a future
  refactor that drops it fails to compile rather than silently emptying the
  field.

- **`pg_inspect_locks` could name the wrong table entirely.** `pg_locks` is
  cluster-wide, but the relation lookup resolved its `pg_class` OID against the
  CURRENT database's catalog with no database predicate -- and OIDs are not
  unique across a cluster. `CREATE DATABASE staging TEMPLATE prod` preserves
  them verbatim, so a lock held in `staging` rendered to a session connected to
  `prod` as `prod`'s table, indistinguishable from real local contention. An
  agent could then kill a backend or roll back a migration against the wrong
  database. Resolution is now scoped to the current database plus
  cluster-shared catalogs (`pg_locks.database = 0`, which legitimately resolve
  from anywhere); a lock in another database reports `relation: null`.

- **`POSTGRES_MCP_SANDBOX=1` stripped ten connection variables.** The oam
  allowlist was derived by scanning the bundle for literal `process.env.X`
  reads, but pg builds most of its names at runtime as
  `process.env['PG' + key.toUpperCase()]`, so `PGHOST`, `PGUSER`, `PGPASSWORD`,
  `PGPORT`, `PGDATABASE` and friends were invisible to that scan. A denied
  variable is ABSENT rather than an error, so pg fell back to its own defaults
  and the connection failed with something that named neither the sandbox nor
  the variable. Only bites when `DATABASE_URL` is not self-contained, which is
  why it survived this long.

- **Half the tools silently ignored schemas whose names merely start with
  "pg".** Two spellings of the system-schema filter had drifted apart, and `_`
  is a single-character WILDCARD in SQL `LIKE`: `NOT LIKE 'pg_%'` therefore
  excluded `pgagent`, `pgboss`, `pgbouncer` and `pglogical` -- schemas real
  extensions create. `pg_list_schemas` used the other, precise spelling, so it
  ADVERTISED such a schema while `pg_search_columns`, the stats tools and the
  advisor all returned nothing for it, with no reason given. Both spellings are
  now one shared predicate that excludes only `pg_catalog`,
  `information_schema`, `pg_toast*` and `pg_temp_*`.

- **`shutdown()` held the event loop open for five seconds.** It races
  `pool.end()` against a timeout so a wedged query cannot stall exit forever,
  but never cleared the timer when the pool won. Invisible under the server
  itself, where a `process.exit` follows immediately, and a five-second stall
  for any in-process embedder or test teardown that calls it and keeps running.

## [0.12.0] - 2026-08-23

### Added

- **`pg_index_advisor`, an index RECOMMENDATION tool.** The server already had
  every input -- HypoPG for hypothetical indexes, `pg_stat_statements` via
  `pg_top_queries`, and `pg_seq_scan_tables` -- and lacked only the search layer.
  Candidates are costed by creating hypothetical indexes, re-running EXPLAIN, and
  keeping what actually lowers cost, under a caller-set bound on candidates and
  EXPLAIN round trips. Hypothetical indexes are session-scoped, so `hypopg_reset()`
  runs in a teardown that fires even on error; leaking them would poison every
  later plan in the session.

  Encoded correctness note: PostgreSQL 18's skip scan means a multi-column btree
  with an unconstrained LEADING column can now be used, so the classic "leading
  column never filtered = dead index" heuristic is wrong on PG18+. That reasoning
  is version-gated.

- **Structured tool output.** Every tool now declares an `outputSchema` and
  returns `structuredContent` alongside the existing serialized text block.
  Tools that return a bare array wrap it as `{ rows: [...] }`, because
  `structuredContent` must be a JSON object; the `content` block is unchanged, so
  nothing that reads it today breaks. Version-gated fields are modelled as
  OPTIONAL rather than nullable -- absence is a deliberate signal in this codebase
  and a nullable schema would erase the distinction.

- **Opt-in audit logging of agent SQL** via `POSTGRES_AUDIT_LOG` /
  `POSTGRES_AUDIT_LOG_FILE` / `POSTGRES_AUDIT_REDACT`, off by default. One JSON
  line per statement: timestamp, tool, SQL, parameter COUNT, duration, rows, and
  ok/SQLSTATE. Parameter VALUES are never logged -- they routinely carry PII and
  credentials. A redacting mode logs only the leading keyword plus a hash for
  operators who want the trail without the content. An unopenable sink fails
  LOUDLY at startup rather than degrading to no trail, since an audit control that
  quietly disables itself is worse than none.

- **PostgreSQL 19 forward-compatibility.** PG19 renames
  `pg_stat_subscription_stats.sync_error_count` to `sync_table_error_count` and
  wait event type `BUFFERPIN` to `BUFFER`. Wait-event values are asserted to pass
  through untouched, so a future filter on the old literal -- which would silently
  match nothing on PG19 -- cannot be added without failing a test.

### Changed

- **Dual-era MCP protocol support.** The server was legacy-only: it pinned SDK
  v1, which tops out at protocol revision 2025-11-25, and the current revision's
  compatibility matrix states that a modern client talking to a legacy server
  FAILS. It now serves both eras via SDK v2's `serveStdio`. The existing
  process-level tests still drive a real `initialize` handshake against the
  emitted bundle, which is what proves the legacy path still works.

### Fixed

- **`release.sh` could report a failed release as a success.** The status lived
  in a value a caller could easily discard, and a pipeline returns its LAST
  command's status -- so a release that died at the push step read as exit 0. The
  failure banner is now the final thing written, on both streams, naming the step
  and its remedy. Re-entry is also guarded: a local tag that does not match the
  commit being released now fails loudly instead of building a GitHub release
  from an orphaned tag.

- **`wsl-test-matrix.sh` tested against stale dependencies.** It ran `npm ci`
  only when `node_modules` was ABSENT, so a branch that changed a dependency was
  silently tested against the previous branch's tree. It reinstalls on a
  lockfile-hash change, and a failing install aborts instead of proceeding. This
  produced a red matrix on all three majors during this very change set.

- **The oam sandbox allowlist dropped the new audit variables.** oam removes an
  undeclared variable rather than denying it, so `POSTGRES_MCP_SANDBOX=1` would
  have silently disabled the audit trail. Caught by the bundle-scanning test
  added in 0.11.0. Also documented that the sandbox denies the filesystem, so a
  FILE audit sink cannot open under it -- use the stderr sink there.

- **Integration tests called handlers with arguments no MCP client could send.**
  Several call sites passed a `limit` above the declared schema maximum; direct
  handler calls bypass Zod, so they silently worked and a cap regression would
  not have been caught. Bounds are now respected, and a schema-level test pins
  the cap.


## [0.11.2] - 2026-08-23

### Fixed
- **The launcher no longer dies with a raw stack trace when `spawn` fails.** Node throws synchronously rather than emitting `error` for some unexecutable targets — notably a `.cmd`/`.bat` on Windows — and the `error` listener is registered *after* the `spawn` call, so it could never observe that throw. Both failure modes now route through one handler.
- **Windows `PATH` discovery accepts `oam.exe` only**, instead of walking every `PATHEXT` entry and returning an `oam.cmd` Node cannot execute. A skipped shim is still **named** in the diagnostic, so an npm-style install no longer reports as "no oam binary was found".
- **A failing in-process fallback no longer escapes as an unhandled rejection.** `void runInProcess()` discarded the promise, replacing the launcher's own diagnostic with a raw stack trace.
- **Diagnostics that precede `process.exit` are written synchronously.** stderr is async for TTYs and pipes on Windows, so the exit could truncate them. They route through one helper that also handles short writes and macOS `EAGAIN` on a non-blocking piped stderr.
- Removed a literal backspace byte (`U+0008`) from the runtime-discovery comment, which made git treat the file as binary so its diff could not be reviewed.
- **An oam that cannot be *run* is no longer reported as an *outdated* one.** The version probe returns null for several distinct causes — not executable, wrong architecture, a shim Node refuses, deleted since the stat, unparseable `--version` output — and every one produced "older than oam 0.9.0 … run `oam self-update`", pointing at the single cause it definitely was not. The two cases now carry separate wording and remedies, and the outdated message reports the version actually detected.

## [0.11.1] - 2026-08-23

### Fixed
- **Windows: the launcher no longer hard-kills the server on the first Ctrl-C.** There are no POSIX signals on Windows — `child.kill(sig)` ignores the name and calls `TerminateProcess`, an immediate hard kill (verified: a child with a `SIGTERM` handler never runs it and dies with `code=null`). The launcher forwarded anyway, on the stated assumption that this was a "no-op on Windows", so it aborted the graceful shutdown the console's own Ctrl-C had just started and skipped the server's `process.on("exit")` cleanup. The console already delivers the event to the whole process group, so on Windows the launcher now forwards nothing.
- **A wedged server no longer leaves the launcher hanging.** Forwarding was gated on `child.killed`, which records only that `kill()` was *called* — never that the child is gone — so every signal after the first was swallowed and there was no escape hatch. Escalation is now armed by a timer on the first signal: one press is enough, and a child still alive after a 2s grace window is killed. Using a timer rather than counting signals also stops the ordinary supervisor sequence (`SIGINT` then `SIGTERM` milliseconds apart) from being misread as impatience.

### Documentation

- **The README now carries a "What's new in 0.11.0" section.** The three
  breaking changes lived only in this file, where someone upgrading from
  0.10.x is unlikely to look before their first failing call -- and the
  stats-envelope change fails at the call site rather than at install time,
  since `data` becomes an object where it used to be an array.
- **Both WSL scripts and the README document the `MSYS_NO_PATHCONV=1` prefix
  they require when invoked from Git Bash on Windows.** Without it, Git Bash
  rewrites the `/mnt/c/...` argument into the Git install prefix before
  `wsl.exe` sees it, and the script exits "No such file or directory" having
  run no tests at all. Piping either script into `tail`/`head` is also called
  out, because the pipeline's exit status is the last command's -- so a red
  matrix reports success.

## [0.11.0] - 2026-08-23

### Added

- **`pg_io_stats`, a new tool for I/O observability.** `pg_stat_io` read /
  write / extend / fsync counts, bytes and times per backend type and context
  (PG16+), plus in-flight async I/O handles from `pg_aios` and the active
  `io_method` (PG18+). Byte accounting differs by server: PG16-17 expose
  `op_bytes` to multiply against operation counts, and PG18 removed it in favour
  of direct `read_bytes` / `write_bytes` / `extend_bytes`. Both branches are
  normalized to one figure, and neither ever names the other's column.

- **Server-version gating.** `getServerVersionNum()` in `api.ts` caches
  `server_version_num` per process and every version-dependent column now routes
  through it. A failed probe returns 0, the "assume oldest" sentinel, so an
  unknown server falls through to the conservative query rather than emitting
  SQL referencing a column it may not have. Probe failures are deliberately not
  cached: one transient blip during the first tool call would otherwise pin the
  process to degraded output for its whole lifetime.

- **`pg_describe_table` flags generated and identity columns.** `pg_attrdef`
  stores generation expressions alongside plain defaults, so a generated
  column's expression was surfacing as `default_value` with nothing marking it
  -- an agent read that as "optional column, has a default" and wrote an INSERT
  postgres rejects. Identity columns failed the other way: no `pg_attrdef` row
  at all, so they reported `default_value: null, nullable: false` and the agent
  supplied a value into `GENERATED ALWAYS AS IDENTITY`. Columns now carry
  `generated`, `identity`, and `generation_expression`.

- **PG18 constraint metadata in `pg_describe_table`.** Constraints carry
  `validated` on every version, plus `enforced` and `has_period` on PG18+. A
  `NOT ENFORCED` foreign key looks present but validates nothing, and a temporal
  `WITHOUT OVERLAPS` primary key previously rendered as an ordinary one. PG18
  also made NOT NULL a real `pg_constraint` row that can be `NOT VALID` -- its
  `attnotnull` docs now read "possibly invalid" -- so `not_null_validated` is
  reported on PG18+, where the question can arise.

- **`pg_explain` gained the planner options that actually diagnose a slow
  query**: `buffers`, `settings`, `verbose`, `wal`, `costs`, `timing`, plus
  `generic_plan` (PG16+) for planning a parameterized query with no values, and
  `memory` / `serialize` (PG17+). Options below the server's version are
  rejected up front by name and required major, rather than as a parse error
  from the server.

- **`pg_health` reports what a health check needs.** `max_connections` and a
  used-fraction (so a connection count is readable), `wait_event_type` /
  `wait_event` / `backend_type` / transaction age on active queries, and a
  `pg_stat_database` rollup: deadlocks, temp files and bytes, conflicts, cache
  hit ratio, `stats_reset`.

- **`pg_advisor` checks wraparound risk**, the classic pageable incident:
  per-database and per-table `age(relfrozenxid)` measured against
  `autovacuum_freeze_max_age`, with a `wraparoundThreshold` parameter mirroring
  the existing sequence-exhaustion one. Freeze coverage via `relallfrozen` on
  PG18+.

  Multixact wraparound is checked alongside it, on the same rows and with no
  extra round trip: `mxid_age(relminmxid)` against
  `autovacuum_multixact_freeze_max_age`. Multixacts are consumed by row-level
  locking (`SELECT ... FOR SHARE/UPDATE`, foreign-key checks), so a lock-heavy
  workload can exhaust them while `relfrozenxid` still looks perfectly healthy
  -- checking only xids reports such a cluster as clean. A row is flagged when
  EITHER counter crosses the threshold, and `triggered_by` (`xid` /
  `multixact` / `both`) says which, because the remediation differs.

- **`pg_health` connection buckets now reconcile against `total`.** Two
  separate ways the old breakdown lied. First, `pg_stat_activity` does not hide
  other users' sessions from an unprivileged role -- it returns the rows with
  `state` NULL -- so `total` was complete while `active` / `idle` counted only
  the caller's own sessions, and an operator could read `active: 0` on a busy
  database. A `state_unavailable` counter now makes that shortfall visible.
  Second, `idle in transaction (aborted)`, `starting`, `fastpath function
  call`, and `disabled` matched no filter and vanished from the breakdown; the
  aborted state is the one that holds locks and blocks vacuum, so it gets its
  own field, and an `other` catch-all absorbs the rest (a `NOT IN` list, so a
  future major's new state cannot silently disappear again).

- **`POSTGRES_APPLICATION_NAME`** (default `postgres-mcp`), so agent traffic is
  identifiable in `pg_stat_activity` instead of anonymous -- while `pg_health`
  itself reports `application_name` for every other session. An
  `application_name` in `DATABASE_URL` still wins.

### Changed

- **BREAKING: `pg_seq_scan_tables` and `pg_unused_indexes` return an envelope,
  not a bare row array.** `data` is now
  `{rows, stats_reset, stats_reset_age_seconds}`; callers read `data.rows`.
  The reason is `pg_unused_indexes` could tell an agent to drop a load-bearing
  index: a scan count is meaningless without knowing when the counters were
  reset, and if that happened an hour ago every index looks unused. Both tools
  also report `last_idx_scan` / `last_seq_scan` on PG16+, where "not scanned
  since March" beats a bare counter.

- **BREAKING: `pg_top_queries` returns the same envelope**, for the same
  reason -- it ranks cumulative `total_exec_time` / `calls`. Its clock is NOT
  `pg_stat_database.stats_reset` but `pg_stat_statements_info.stats_reset`, a
  genuinely independent reset point; using the wrong one would have been worse
  than omitting it. The same view supplies `dealloc`, which is the subtler
  trap: it counts how often entries for the least-executed statements were
  evicted for exceeding `pg_stat_statements.max`, so a non-zero value means
  the "top queries" ranking is drawn from an incomplete population. Both
  require extension 1.9 (PostgreSQL 14) and are omitted below it rather than
  returned as nulls that would read as "never reset".

- **BREAKING: `pg_explain` with `analyze: true` now emits `BUFFERS`.** PG18
  turns it on by default server-side; on PG15-17 it had to be requested and was
  absent. Plans gain buffer lines, so text plans roughly double in length and
  `POSTGRES_MAX_ROWS` truncation can fire where it previously did not. Pass
  `buffers: false` for the old output.

- **BREAKING: the Node floor is now 22.** Node 20 reached end of life; the
  supported lines are 22, 24 and 26. The esbuild target deliberately stays at
  `node20` -- it only controls syntax downleveling, so a lower floor keeps the
  bundle runnable under alternate runtimes.

- **Tools register through `registerTool` instead of `server.tool`.** All six
  `server.tool` overloads are deprecated as of SDK 1.30 and are gone in the v2
  packages. `registerTool` is also the only form that can carry `outputSchema`,
  so this is what makes structured tool output reachable later. Tools now
  advertise a top-level `title` as well as `annotations.title`; both are emitted,
  since dropping either regresses hosts that read only one.

- **`@modelcontextprotocol/sdk` 1.29.0 -> 1.30.0** (the final v1.x release) and
  **`pg` ^8.14.0 -> ^8.23.0**. The pg bump makes `sslnegotiation=direct`
  available in `DATABASE_URL`, which skips a round trip against PG17+ servers;
  it stays opt-in because a PG16-or-older server rejects the connection.

- **Documented where PostgreSQL support actually sits.** PG13 reached end of
  life on 2025-11-13 and PG14 does so on 2026-11-12. The integration matrix
  remains 15 / 17 / 18.

### Fixed

- **`POSTGRES_APPLICATION_NAME` was missing from the oam sandbox allowlist.**
  Under `POSTGRES_MCP_SANDBOX=1`, oam removes an undeclared variable from
  `process.env` rather than denying access, so the operator's configured name
  would have silently vanished and the server would have reported the default
  -- precisely the silent-misbehaviour failure the launcher's own comment warns
  about. `PGAPPNAME` is now granted too, since the pg driver reads it as its
  own fallback for the same setting. A new test scans the shipped bundle for
  literal `process.env` reads and fails if any config variable is absent from
  the allowlist, so the next one cannot ship silently.

- **`pg_io_stats` had no test coverage at all.** `tools.test.ts` builds its own
  `allTools` array separate from `index.ts`, and the new tool was added to one
  and not the other -- exempting it from every structural check, including the
  duplicate-name guard. Both arrays now agree, and the tool has a unit suite
  covering its version branches.

- **A version probe suspended across `shutdown()` could republish a stale
  server version.** `shutdown()` clears the cache, but a probe already awaiting
  its query would resolve afterwards and write the OLD server's version into
  the cache the NEW pool uses -- gating catalog queries against the wrong
  server, the exact failure the reset exists to prevent. A generation counter
  now invalidates in-flight probes, matching the guard `resolveTypeNames`
  already had.

- **Four `pg_explain` tests asserted the wrong thing whenever `DATABASE_URL`
  was set.** Their helper cleared the env var to force the version probe's
  "unknown" sentinel, but the pool and the version cache are module-scoped and
  survive that, so on any machine with `DATABASE_URL` exported the probe never
  re-ran. The suite passed or failed depending on the developer's environment.
  The helper now calls `shutdown()` on both edges.

### Security

- **`fast-uri` bumped past the host-confusion advisory (GHSA, high).** It
  reaches the published artifact rather than staying a build-time concern: the
  MCP SDK depends on `ajv`, which depends on `fast-uri`, and esbuild bundles the
  whole graph into `dist/index.js`. "It is only a devDependency" is not the
  right test for this package -- the bundle is what ships, and the dependency
  tree is flattened into it. `npm audit` now reports zero vulnerabilities.

## [0.10.0] - 2026-08-08

### Added

- **An opt-in `--permission` sandbox under oam**, via `POSTGRES_MCP_SANDBOX=1`.
  The network grant is derived from `DATABASE_URL` at launch rather than
  hardcoded, so the one endpoint the server may reach is the one it was
  configured to reach. Host and port are both pinned, because oam matches grants
  by prefix and a bare host would also admit every other port on it. Filesystem
  and child-process are denied outright.

  Opt-in rather than default because a wrong grant does not fail loudly: oam
  denies a non-granted environment variable by making it **absent** from
  `process.env` rather than throwing, so an under-granted `DATABASE_URL` would
  read as "not configured" instead of "denied". The environment allow-list is
  derived from what the shipped bundle actually reads, which is why it includes
  the pg driver's own lookups (`PGSSLMODE`, `PGCONNECT_TIMEOUT` and friends) that
  a hand-written list would have missed.

### Changed

- **oam 0.9.0 is now the minimum**, enforced in `bin/postgres-mcp.mjs`. Older
  releases ran `child_process.execFile` arguments through a shell, accepted
  `exec`'s `timeout` and ignored it, truncated `spawnSync` at `maxBuffer` while
  reporting success, and treated `stdio: 'inherit'` as `'pipe'`. This server
  spawns nothing, so the floor is enforced for consistency across
  `@yawlabs/*-mcp` rather than because this launcher was exposed. An older oam is
  not an error: the launcher falls back to Node and says so on stderr, and
  `POSTGRES_MCP_RUNTIME=oam` turns that into a hard error.

### Fixed

- **`release.sh` aborted instead of releasing when `[Unreleased]` was empty.**
  The body extraction pipes through `grep -v` to drop blank lines, and `grep`
  exits non-zero when it matches nothing — so under `set -e` an empty section
  killed the script at that line, and the `warn` branch written to handle
  exactly that case could never run.

## [0.9.1] - 2026-08-07

### Fixed

- **Corrected the runtime startup figures published in 0.9.0.** They were wrong
  in both magnitude and direction, and the README used them to advise opting
  out of the faster runtime.

  The 0.9.0 numbers (Node ~650-900ms, oam ~980-1290ms, launcher-to-oam ~1.8s)
  were measured against cold, freshly-built binaries. On Windows a binary that
  is not in the on-access scanner's cache is rescanned on every exec, while
  `node` resolved from PATH was cached long ago -- so the comparison measured
  the scanner and put the entire penalty on the binary under test.

  Re-measured on the same hardware with every binary warmed first, mean of 12
  runs, `postgres-mcp version` (full module init):

  | path | startup |
  |---|---|
  | standalone binary (`oam compile`) | 298ms |
  | `oam run dist/index.js` | 306ms |
  | `node dist/index.js` | 358ms |
  | launcher -> Node (in-process) | 370ms |
  | launcher -> oam (spawn) | 409ms |

  oam starts faster than Node. What the launcher costs is the spawn: reaching
  oam means Node has already booted, and that ~100ms hop outweighs oam's ~52ms
  advantage, so the two land within ~40ms of each other through the npm `bin`.
  `POSTGRES_MCP_RUNTIME=node` remains available but is now a marginal
  difference, not the meaningful one 0.9.0 described.

  No behavior changed -- `auto` (prefer oam) was and remains the default, and
  it was the right default for the wrong stated reason. README, CHANGELOG, and
  the launcher's header comment are corrected; the launcher comment also
  records the measurement trap so the mistake is not repeated.

## [0.9.0] - 2026-08-07

### Added

- The `postgres-mcp` command is now a runtime launcher (`bin/postgres-mcp.mjs`)
  that prefers the [oam](https://oamjs.org) runtime and falls back to Node.
  Selection is via `POSTGRES_MCP_RUNTIME` (`auto` | `oam` | `node`, default
  `auto`) and `OAM_BIN`.

  The fallback costs nothing: npm already started Node to run the launcher, so
  falling back is an `import()` into that same process -- no second spawn, no
  extra startup, behavior identical to running `dist/index.js` directly. Users
  without oam see no change and no stderr noise.

  Equivalence on the oam path is verified end to end, not assumed: all 21 tools
  register, a live query returns identical rows and `dataTypeName` values, and
  the error paths match. oam provides every `node:` builtin the pg driver needs
  (`net`, `tls`, `crypto`, `dns`), so SCRAM auth and the extended query protocol
  both work.

  **Latency, stated plainly:** taking the oam path means Node has booted first,
  so both startups are paid. On windows-arm64 against the 1.4 MB bundle, Node
  alone is ~650-900ms, oam alone ~980-1290ms, and launcher-to-oam ~1.8s. That is
  a one-time cost per MCP session rather than per tool call, but it is a real
  regression against plain Node -- `POSTGRES_MCP_RUNTIME=node` opts out.

  > **These figures are wrong. See 0.9.1.** They were measured against cold,
  > freshly-built binaries and reflect the Windows on-access virus scanner, not
  > either runtime. oam is in fact faster than Node here. Left in place rather
  > than rewritten so the correction has something to point at.

## [0.8.0] - 2026-08-07

### Changed (breaking)

- `QueryResult.command` is now OPTIONAL, and is omitted entirely for statements
  that run on the cursor path (every SELECT and other row-returning statement).
  Previously it reported `"FETCH"` for all of them -- the command tag of the
  internal `FETCH`, not of the user's statement. Postgres does not surface the
  inner tag through a cursor and there is no source of truth to substitute, so
  the field is absent rather than wrong. It is still present and correct on the
  direct-exec path (DDL and DML without `RETURNING`), where node-pg reports the
  first word of the real tag: `CREATE`, `INSERT`, etc.
- `rowCount` no longer exceeds `rows.length` on a truncated cursor-path result.
  The bounded fetch deliberately reads `POSTGRES_MAX_ROWS + 1` rows to detect
  truncation, and that extra probe row was leaking into `rowCount` -- callers
  saw `rowCount: 1001` next to 1000 rows. The direct-exec path is unchanged and
  still reports the AFFECTED-row count, which is independent of how many rows
  come back: a truncated `INSERT ... RETURNING` of 10 rows correctly reports
  `rowCount: 10`, `rows.length: 3`, `truncated: true`.
- `pg_top_queries` is now scoped to the database in `DATABASE_URL`.
  `pg_stat_statements` is cluster-wide, so on a shared cluster the tool
  previously returned normalized query text from unrelated databases. Results
  are filtered by `dbid`, matching every other tool in this server. Callers who
  relied on the cluster-wide view will see fewer rows.
- The CLI now exits 1 with a usage message on an unrecognized bare argument
  instead of silently starting the stdio server. `postgres-mcp doctor` used to
  print nothing and appear to hang while the server waited for MCP framing on
  stdin. Arguments beginning with `-` are still passed through untouched so
  host-supplied flags keep working, and a positionally-passed connection string
  gets a targeted message pointing at the `DATABASE_URL` env block.

### Fixed

- `pg_describe_table` no longer reports `INCLUDE` (covering) columns as part of
  `primary_key`. PostgreSQL 11+ allows `PRIMARY KEY (id) INCLUDE (label)`, and
  the covering column sits in `pg_index.indkey` next to the key column; the
  query matched the whole vector. An agent reading that would build an invalid
  `ON CONFLICT (id, label)` target. The key columns are now bounded by
  `indnkeyatts`.
- `resolveTypeNames` no longer throws when `shutdown()` lands mid-flight. The
  module-scoped type cache is nulled by `shutdown()`, and dereferencing it after
  an await (SIGTERM during a tool call, or a test calling `shutdown()` between
  calls) raised on null -- silently costing the response its `dataTypeName`
  fields. The cache is now bound to a local before the first await.
- Zod schema defaults are re-applied consistently by every tool handler for
  direct (non-MCP) callers, which bypass schema parsing. Previously only
  `pg_explain` and `pg_table_bloat` did this; `pg_advisor` in particular bound
  `undefined` into `n.nspname = ANY($1)` and errored at bind time. `pg_kill`
  defaults to the safer `cancel` mode, so an omitted `mode` can never escalate
  to `terminate`.

### Documentation

- `pg_readonly`'s description and the README now state the actual scope of
  `BEGIN READ ONLY`: it bounds writes to the DATABASE, not every side effect.
  Functions whose effect lands outside the table data -- `pg_terminate_backend`,
  `pg_cancel_backend`, `pg_read_file`, `lo_export`, `COPY ... TO PROGRAM` -- are
  not blocked by it and are not behind the `ALLOW_WRITES` gate that `pg_kill`
  sits behind. All of them still require privileges the `DATABASE_URL` role must
  hold, so the ROLE is what actually bounds this tool. Auto-allow `pg_readonly`
  with a least-privileged role.
- `release.sh` no longer suggests `npm login --auth-type=web` on an E401/E404.
  That command overwrites the automation token in `~/.npmrc` with a
  WebAuthn-bound session, and the next publish then fails on a challenge no
  script can answer. It now points at restoring the automation token.
- Removed stale references to a CI pipeline this repo does not have: there is no
  `.github/`, the binary build and the lint gate are both local.

### Testing

- `src/index.test.ts`: the CLI entrypoint had no automated coverage at all (it
  cannot be imported -- it calls `server.connect` at the top level), including
  the argv handling that runs before server startup. Now driven as a child
  process: both version flags, the argv guard's three branches, and a full MCP
  `initialize` + `tools/list` handshake that covers the tool-registration wiring.
- Coverage for the `DECLARE`-succeeded / `FETCH`-failed branch of
  `runUserQueryBounded`, which prevents re-executing a statement whose side
  effects already landed. Engineered with a short `statement_timeout`; a
  sequence acts as the double-execution detector, since `nextval` is
  non-transactional and survives the rollback.
- Coverage for `dbid` scoping (with a positive control proving the assertion is
  not vacuous), the truncated `INSERT ... RETURNING` row count, `command`
  presence on both paths, `PRIMARY KEY ... INCLUDE`, composite-PK ordering,
  `shutdown()` mid-bootstrap, and `getPool()` without `DATABASE_URL` including
  the win32-only hint branch.
- `scripts/wsl-pg-setup.sh` now provisions PostgreSQL 15 alongside 17 and 18,
  adds `pg_stat_statements` to `shared_preload_libraries`, and creates
  `pg_stat_statements` + `pgstattuple`. Without those extensions present, every
  `pg_top_queries` test and both `pg_table_bloat` `approx`/`exact` tests took
  their "extension not installed" early return and proved nothing about the
  tool's SQL. PG15 is there for column coverage, not recency:
  `pg_stat_statements` renamed `blk_read_time` to `shared_blk_read_time` in 1.11
  (PG17), and with only 17/18 in the matrix the pre-1.11 branch was never
  selected.

## [0.7.0] - 2026-07-21

Backfilled from `git log v0.6.20..v0.7.0` -- this release shipped without a
CHANGELOG entry. Summarized from commit subjects rather than re-derived from
the diff, so it is less detailed than the entries around it.

### Added

- `pg_table_bloat`: `approx` and `exact` methods via `pgstattuple` (#19).
- `pg_top_queries`: `io_read_time_ms` / `io_write_time_ms` on
  `pg_stat_statements` >= 1.10 (#16).
- Cross-platform single-binary release pipeline (Scoop + Homebrew), released
  as 0.6.21.

### Fixed

- `pg_list_tables`: cast `reltuples` to `float8` so `estimated_rows` is a
  number rather than a string (#17).
- 10 confirmed findings from a review of `f7b7cb3..a736200` (#21).

### Removed

- GitHub Actions workflows and the dependabot config (#24). This is why the
  repo has no `.github/` directory and why `release.sh` is the only release
  path; several stale comments referring to CI survived until 0.8.0.

## [0.6.21] - 2026-06-11

Tagged but never published to npm: this release shipped only as the
single-file binaries attached to the GitHub release (its `release.yml` built
and uploaded them and had no npm publish step), so npm went from 0.6.20
straight to 0.7.0.

### Added

- **A single-file binary for every supported platform, attached to the
  GitHub release.** A new `release.yml` builds a Node SEA binary on each of
  five runners -- linux-x64, win32-x64, win32-arm64, darwin-arm64 and
  darwin-x64 -- because SEA cannot cross-compile (the carrier is the host
  `node`). Each binary is smoke-tested with `--version` so a broken artifact
  never ships, then uploaded with a `.sha256` sidecar to the release for the
  tag. Distribution is through the Scoop bucket and the Homebrew tap, whose
  package-manager fetch sets no quarantine or mark-of-the-web, so the
  unsigned (on macOS, ad-hoc signed) binaries run without Gatekeeper or
  SmartScreen friction. The build, staging and manifest-bump scripts
  (`scripts/build-binary.mjs`, `scripts/stage-release-asset.mjs`,
  `scripts/update-manifests.mjs`) and `sea-config.json` are the shared
  `@yawlabs/mcp` pipeline, with everything derived from `package.json`;
  `postject` joins the devDependencies. The workflow was removed again in
  0.7.0 (#24).

### Changed

- The entrypoint no longer awaits `server.connect()` at the top level. The
  binary build bundles it as CJS through esbuild, which cannot emit
  top-level await, so the connect is a promise chain instead: the startup
  banner still fires only once the transport is live, and a failed connect
  is reported on stderr as a one-line message and exits 1. Behaviour is
  otherwise unchanged.

## [0.6.20] - 2026-06-04

### Fixed
- `wrapToolHandler` now distinguishes a handler that returned a non-`ApiResponse`
  value (null, a primitive, a raw object) from a handler that returned
  `{ok: false}`. The former surfaces `"Error: tool handler returned a malformed
  result (missing ok)"`; the latter still surfaces `"Error: <error>"`. A
  misbehaving handler no longer collapses into the generic `Unknown error` path.
  `wrapToolHandler` is also now exported from `mcp-wrapper.ts` and covered by
  a dedicated unit test (`mcp-wrapper.test.ts`), so the production mapping is
  exercised without standing up `index.ts` and the stdio transport.
- `index.ts` resolves `package.json` by walking up from the emitted module path
  rather than via a hard-coded `"../package.json"`. A non-trivial `tsc` emit
  layout (e.g. `dist/src/index.js`) used to crash startup with an unresolvable
  require. Verified against the current `outDir: "dist"` layout; future layout
  changes don't need an `index.ts` patch.
- Shutdown is now idempotent. SIGINT, SIGTERM, and `stdin.end` can all fire
  near-simultaneously when a client closes the connection while the shell also
  sends a signal. An `exiting` flag short-circuits the second and third so
  `shutdown()` and `process.exit()` don't race.
- `index.ts` no longer fakes a `version` string when `__VERSION__` is unset
  (which only happens on a plain `tsc` build, not the esbuild bundled output).
  The new `readPackageVersion()` throws a clear error if it can't find
  `package.json` rather than silently emitting a malformed banner.

### Security
- `paramValue` (used by `pg_query`, `pg_readonly`, `pg_explain` for positional
  parameters) now uses `.finite()` on the number member, so `NaN`, `Infinity`,
  and `-Infinity` are rejected at the MCP boundary. Without `.finite()`, pg
  serializes the JS number to the literal string `'NaN'` / `'Infinity'`, which
  the server happily accepts on a text column and rejects opaquely on a numeric
  one. Now the request is rejected before it ever hits the database.
- `identSchema` dropped its redundant `.max(63)` so the byte-length `.refine`
  is the sole length guard. A 64-ASCII-char string now surfaces the tailored
  "exceeds PostgreSQL's 63-byte NAMEDATALEN limit" message instead of Zod's
  generic "at most 63 character(s)" -- agents that read the message act on it
  correctly.

### Added
- `pg_explain` rejects pre-wrapped `EXPLAIN ...` SQL with a clear hint. An LLM
  that calls the tool with `sql: "EXPLAIN ANALYZE SELECT ..."` no longer
  becomes the double-`EXPLAIN` syntax error from the server; the handler
  short-circuits with "the `sql` parameter should be the query to explain, not
  an EXPLAIN statement." Also re-applies Zod defaults (`analyze`, `format`,
  `using`) on the direct-call path so unit tests that bypass Zod still hit
  the documented behavior.
- `pg_explain` hypothetical_indexes pre-flight rejects over-qualified
  `schema.table.extra` table names, not just pre-quoted / over-63-byte ones.
  An `a.b.c` form previously rendered as `"a"."b"."c"` and surfaced a
  confusing planner error; now it's rejected with a clear message.
- `pg_describe_table` populates `_warnings` even when the `kind` sub-query
  returned zero rows (not just when it errored). The `?? "table"` default
  would otherwise silently mislabel a relation that was dropped between the
  `columns` and `kind` fetches.
- `pg_health` warns when the version sub-query returned zero rows (rather
  than silently emitting `version: undefined`). Symmetric with the other
  four sub-queries.
- Per-tool `inputSchema parses a type-correct sample input` test in
  `tools.test.ts`. Catches drift between the schema's declared shape and
  the keys the handler destructures at runtime. Uses public Zod 4
  constructors (`instanceof z.ZodString`, etc.) -- the `_def` introspection
  path is brittle across Zod majors.

### Docs
- `pg_query` description now leads with "Postgres itself is the primary
  safety gate" and presents `ALLOW_WRITES=1` as a secondary belt-and-braces.
  Pre-0.6.20 the order implied `ALLOW_WRITES` was the primary control, which
  is the opposite of the recommended posture (a least-privileged role in
  `DATABASE_URL`).
- `getPool()` env-var snapshot comment now leads with which two values
  (`getMaxRows`, `isWritesAllowed`) are intentionally re-read per request,
  with rationale, instead of burying the re-read list at the end of a
  paragraph about the snapshot.

### Infrastructure
- `release.sh` accepts `REQUIRE_MATRIX=1`. When set, the existing "WSL Ubuntu
  not detected" warning becomes a hard `fail`; default behavior is unchanged
  (warn-only so contributors without WSL can still tag). The matrix remains
  a local-only pre-tag gate; this is just an opt-in fail-fast.
- `package.json` `package-lock.json` and `server.json` all bumped to 0.6.20.

## [0.6.19] - 2026-06-02

Release-flow hardening; no library behavior changes shipped in this version.

### Fixed
- `release.sh` refuses to push when origin already has `v<version>` pointing
  at a different commit (rewound tag elsewhere, parallel release race) --
  previously `git push --follow-tags` silently skipped the stale tag and the
  GitHub release linked the wrong commit. Compares tag-object SHAs so resume
  runs don't false-abort.
- README "Add to Yaw MCP" badge points at the https forwarder so it renders
  as a link on github.com (raw `yaw://` hrefs are stripped).

### Added
- `SKIP_LINT=1` escape hatch in `release.sh` for hosts where the npm
  run-script wrapper segfaults on exit-cleanup (MINGW64-ARM64).
- `wrapToolHandler` extracted from `index.ts` for testability, with unit
  coverage of the MCP result wrapper and the connect-failure path (expanded
  further in 0.6.20).

## [0.6.18] - 2026-05-28

### Changed
- Release publishing consolidated into `release.sh`: the MCP Registry publish
  moved into the script and `release.yml` (plus the non-release CI workflows)
  was dropped. The script hands off to CI when a CI publish path exists and
  publishes from the workstation otherwise.

### Fixed
- `release.sh` syncs `server.json` unconditionally, not only inside the bump
  branch, so a resume run no longer asks mcp-publisher to re-publish the
  previous version (400 duplicate-version).
- `release.sh` falls back to the gh CLI session token when
  `MCP_REGISTRY_TOKEN` is unset.
- The release confirmation prompt is tty-gated so non-interactive runs don't
  hang on `read`.

### Docs
- README install badge swapped to the "Add to Yaw MCP" deep link; `npx`
  spawn examples pinned to `@latest` for auto-update.

## [0.6.17] - 2026-05-19

### Added
- `release.sh` accepts an optional pre-release commit message as a second
  argument: runs the pre-commit checklist, commits tracked changes, then
  proceeds with the release.
- Post-publish smoke script (`scripts/post-publish-smoke.sh`) wired into the
  release flow -- exercises the published tarball via a real `npx` install
  instead of trusting `npm view` registry metadata.

## [0.6.16] - 2026-05-18

### Tests
- The `pg_replication_status` `_warnings` integration test (which
  `REVOKE`s `EXECUTE ON pg_current_wal_lsn()` from `PUBLIC` to force a
  permission-denied path) now scopes the REVOKE/GRANT pair to a nested
  describe's `before` / `after` hooks instead of an inline try/catch.
  The previous shape left the cluster's `pg_current_wal_lsn()`
  ungrantable to `PUBLIC` if cleanup itself raised (e.g. a
  `shutdown()` throw between the URL restore and the GRANT), which
  would degrade unrelated tests on the same cluster. node:test runs
  `after()` whenever the matching `before()` ran -- assertion failure,
  body throw, or future second `it()` in the block. No production
  code change. Verified against PG17 and PG18 via the WSL integration
  matrix.

## [0.6.15] - 2026-05-16

### Docs
- `RunHooks` interface in `api.ts` now documents that `__pgmcp_sp` is a
  reserved savepoint name. `runUserQueryBounded` opens and releases that
  savepoint around the user SQL; a hook that opens a savepoint with the
  same name would be unwound by the inner `RELEASE`. Today no hook collides
  -- this is a contract note for future hook authors. Closes #8.

## [0.6.14] - 2026-05-16

### Security
- `paramValue` (used by `pg_query`, `pg_readonly`, `pg_explain` for positional
  parameters) was unbounded recursive via `z.lazy`. A pathologically nested
  request body could surface a `Maximum call stack size exceeded` RangeError
  out of the request path instead of a clear validation error. The new
  `paramsArray` schema wraps the top-level params array with an iterative
  depth check capped at 32 levels (arrays and objects each count as one
  level). Closes #7.

## [0.6.13] - 2026-05-16

### Fixed
- `pg_kill` now captures postgres's NOTICE channel during
  `pg_cancel_backend` / `pg_terminate_backend` and surfaces the message in
  the `note` field when `signaled=false`. Postgres distinguishes "PID N
  is not a PostgreSQL backend process" from "must be a member of the role
  whose query is being canceled or member of pg_signal_backend" via
  NOTICE, but the boolean return collapses both to `false`. Pre-0.6.13
  the handler returned a generic three-way list and the agent had to
  guess; now the cause is in the response. Closes #6.

### Docs
- `pg_kill` description now documents the NOTICE-derived `note` field.

### Internal
- `formatPgError` is now exported from `api.ts` so handlers that bypass
  `runInternal` / `withSharedClient` (currently only `pg_kill`) can format
  errors consistently with the rest of the codebase.

## [0.6.12] - 2026-05-16

### Fixed
- `pg_inspect_locks` now resolves `relation` for the common case of row-level
  contention. Previously, `SELECT FOR UPDATE` + `UPDATE` row-level waits
  queued on a `transactionid` lock with `pg_locks.relation = NULL`, so the
  handler returned `relation: null` and gave the agent no hint as to which
  table was contested. A fallback subquery now resolves the contested table
  from the blocker's held write-intent relation locks (RowShareLock,
  RowExclusiveLock, etc.), filtering out plain SELECT's AccessShareLock so
  unrelated tables the blocker only read from don't show up. Closes #5.

## [0.6.11] - 2026-05-16

### Infrastructure
- Tightened the `pg_inspect_locks` real-contention test: replaced the
  500ms hardcoded sleep with a 5s polling loop on `pg_blocking_pids()`
  (avoids flakes on slow CI hosts and wasted time on fast ones), and
  moved the `waiterPromise` await into the `finally` block so an
  assertion failure mid-test still drains the queued waiter query
  rather than leaving a floating promise.

## [0.6.10] - 2026-05-16

### Infrastructure
- Closed six coverage gaps surfaced by a coverage audit. No behavior
  changes; each test pins a branch the existing suite exercised on only
  one side, or a structural property a regression could silently violate:
  - `pg_inspect_locks` real ACCESS EXCLUSIVE contention with two side
    clients. Covers the LATERAL `unnest(pg_blocking_pids(...))` and the
    per-(blocked, blocker) row shape the v0.6.6 description claims.
  - `pg_table_bloat` `minDeadRatio` threshold filter, as a relative
    property (filtered rows are at or above the threshold; baseline rows
    below the threshold are absent from filtered). Order-independent.
  - `pg_table_bloat` with-schema filter -- no cross-schema leakage when
    scoped.
  - `pg_seq_scan_tables` and `pg_unused_indexes` no-schema branch --
    spans user schemas and excludes `pg_*` / `information_schema`.
  - `pg_describe_table` on a materialized view -- `kind='materialized_view'`
    branch of the relkind CASE.

## [0.6.9] - 2026-05-16

Tagged but never published to npm: the `pg_top_queries` ordering test still
failed in CI. The test was removed in 0.6.10, which is the release that
shipped the other six coverage additions from 0.6.7.

### Tests
- The `pg_top_queries` `orderBy: 'calls'` test stages its marker queries
  through `runInternal` as plain SELECTs instead of through the `pg_query`
  handler. The handler wraps user SQL in `DECLARE ... CURSOR FOR ...`, which
  made the test depend on `pg_stat_statements.track_utility=on` so the
  DECLARE itself would be tracked -- a default the CI postgres image does not
  guarantee, so the markers were tracked locally and invisible in CI. Plain
  SELECTs are tracked regardless of that setting. The failure message now
  dumps the tracked queries, so a future local-vs-CI divergence is
  diagnosable from the assertion error.

## [0.6.8] - 2026-05-16

Tagged but never published to npm: the `pg_top_queries` ordering test still
failed in CI after the change below. The next attempt is 0.6.9.

### Tests
- The `pg_top_queries` `orderBy: 'calls'` test calls
  `pg_stat_statements_reset()` before staging its 12-call and 2-call
  markers. CI starts with a fresh `pg_stat_statements` that accumulates 100+
  distinct normalized queries from fixture setup and earlier integration
  tests, which pushed the 2-call marker out of the handler's top-100 window
  before the assertion could fire; the long-lived stats on a local WSL
  cluster happened to keep it visible. When reset is unavailable (no
  superuser, or no extension) the assertion is skipped rather than failed.

## [0.6.7] - 2026-05-16

Tagged but never published to npm: the integration matrix failed on the
`pg_top_queries` ordering test added below, a test-stability problem rather
than a code one. The other six tests shipped in 0.6.10.

### Tests
- Seven integration tests for branches the suite had exercised on only one
  side. No behaviour changes.
  - `pg_inspect_locks` under real ACCESS EXCLUSIVE contention with two side
    clients, covering the LATERAL `unnest(pg_blocking_pids(...))` and the
    per-(blocked, blocker) row shape the 0.6.6 description promises.
  - `pg_top_queries` `orderBy: 'calls'` orders numerically, not lexically:
    a 12-call query must rank above a 2-call one. Pins the alias-shadowing
    fix from 0.4.1, where an unqualified `calls` resolved to the text output
    alias and `"2"` beat `"12"`.
  - `pg_table_bloat` `minDeadRatio`, as a relative property after ANALYZE
    (filtered rows are at or above the threshold; baseline rows below it are
    absent from the filtered set), because other tests mutate tuple counts
    as a side effect and an absolute ratio cannot be hard-coded. Plus a
    with-schema filter test for cross-schema leakage.
  - `pg_seq_scan_tables` and `pg_unused_indexes` with no schema argument:
    spans user schemas and excludes `pg_*` / `information_schema`.
  - `pg_describe_table` on a materialized view, the
    `kind='materialized_view'` branch of the relkind CASE.

## [0.6.6] - 2026-05-16

### Docs
- `pg_table_privileges` description now flags the visibility caveat:
  `information_schema.table_privileges` is filtered by what the calling role
  can see, so a least-privileged role may miss grants involving unrelated
  third-party roles. Recommends superuser or `pg_read_all_data` for a
  complete picture.
- `pg_inspect_locks` description now documents the row shape: one row per
  (blocked_pid, blocking_pid) pair, so a session waiting on multiple
  blockers appears on multiple rows. Suggests grouping by `blocked_pid`
  for a per-blocked-session count.

## [0.6.5] - 2026-05-15

### Fixed
- `pg_explain` now returns an explicit error if EXPLAIN comes back with zero
  rows instead of a misleading `{plan: ""}` (text) or `{plan: undefined}`
  (json) payload. Pathological in practice -- EXPLAIN always returns at least
  one row -- but the response shape is now tight either way.

### Docs
- `pg_kill` description clarifies that `pg_signal_backend` does NOT authorize
  signalling a superuser-owned backend; only a superuser can signal another
  superuser's session. The `note` field already disambiguated post-hoc; the
  description now matches.

## [0.6.4] - 2026-05-15

No runtime changes.

### Infrastructure
- Every release is also published to the Official MCP Registry
  (registry.modelcontextprotocol.io), so the server is discoverable by
  registry-aware hosts. A new `server.json` describes it as
  `io.github.YawLabs/postgres-mcp` with its npm package and stdio
  transport, `package.json` carries the matching `mcpName`, and
  `release.yml` gained four steps: download `mcp-publisher`, sync
  `server.json`'s version to the pushed tag, authenticate with GitHub OIDC
  -- the `id-token: write` permission already granted for npm provenance
  covers it, so no registry secret is needed -- and publish.

### Docs
- Backfilled the `[0.6.3]` heading. `release.sh` bumps `package.json` only;
  changelog headings moved by hand.

## [0.6.3] - 2026-05-15

### Infrastructure
- Closed the partial-failure coverage gap deferred in 0.6.2:
  `pg_replication_status` `_warnings`-populated path is now exercised
  by an integration test that REVOKEs `EXECUTE` on
  `pg_current_wal_lsn()` from PUBLIC, swaps `DATABASE_URL` to a
  fixture LOGIN role (`mcp_test_restricted`, CONNECT-only), rebuilds
  the pool, and asserts `ok=true` with `_warnings` populated,
  `is_replica: null` (not `false`), `wal_position: null`, and a
  42501-tagged `wal_position fetch failed` entry. The grant is
  restored unconditionally outside `finally` so the primary assertion
  error (if any) isn't shadowed by a cleanup throw.
- `pg_health`, `pg_describe_table`, and `pg_advisor` share the same
  partial-failure pattern but query catalogs PUBLIC can read;
  engineering a realistic partial failure for them would require
  revoking grants on catalog views, which would break the rest of the
  suite. The success-case shape assertions already in their tests
  protect the construction code from regression.
- No behavior changes for tool consumers.

## [0.6.2] - 2026-05-15

### Infrastructure
- Closed integration / unit coverage gaps surfaced by the coverage audit:
  `pg_kill` positive paths (cancel + terminate against an out-of-band
  `pg.Client` backend) and `signaled=false` on a non-postgres PID;
  `pg_advisor.public_tables_without_rls` and `sequence_exhaustion`
  positive cases (the latter pins the post-0.5.2 numeric-precision
  formula via a fixture sequence at 80%); `pg_unused_indexes` excluding
  unique + primary indexes (data-integrity hazard if regressed);
  `pg_search_columns` case-insensitive ILIKE; `pg_list_views` with
  `includeMaterialized=false`; `pg_list_roles.member_of` as a real
  JS `string[]` (0.3.1 regression guard via grouped fixture roles);
  `typeNameCache` miss-fill on a CREATE TYPE issued mid-session;
  `safeResolveTypeNames` fallback contract via a stub `PoolClient`
  whose `.query` rejects (helper exported with an
  `@internal -- for testing` note). Fixtures grew a materialized view,
  a `near_full_seq` sequence, and two cluster-scoped roles; teardown
  drops the roles in member-before-group order.
- No behavior changes for tool consumers.

## [0.6.1] - 2026-05-15

### Fixed
- `pg_advisor` `tables_without_primary_key` now includes partitioned-table
  parents (`relkind='p'`) alongside plain heap tables. A partitioned table
  with no PK is a real design-drift signal -- and the neighboring
  `public_tables_without_rls` check already covered both relkinds, so the
  inconsistency was an oversight. Partition children still inherit the
  parent's PK as an `indisprimary` index, so they remain filtered out by
  the existing `NOT EXISTS` clause.
- `pg_replication_status` now surfaces partial failures via a top-level
  `_warnings` array instead of short-circuiting on the first sub-query
  failure. Matches the convention already used by `pg_health`,
  `pg_describe_table`, and `pg_advisor`. When the WAL position lookup
  fails, `is_replica` is now `null` rather than `false` so a permission
  error can't be mistaken for "this is a primary."
- `identSchema` (shared schema/table/column-name validator) now enforces
  postgres's 63-byte `NAMEDATALEN` limit on byte length, not JS char
  length. A multi-byte identifier like 32x `é` (64 UTF-8 bytes) used to
  pass validation but postgres would silently truncate it; now it fails
  at the call boundary with a clear message. Centralized in `params.ts`
  so `schemas.ts`, `stats.ts`, `admin.ts`, and `explain.ts` share one
  definition. `pg_explain.hypothetical_indexes` validates the same byte
  limit per-piece on the `schema.table` form and per-column inside
  `validateHypoIndex`, so direct handler calls that bypass Zod still
  get the protection.
- `getSslConfig` now logs a one-shot stderr warning when
  `POSTGRES_SSL_REJECT_UNAUTHORIZED` is set to an unrecognized value
  (typo, empty string, ...). Previously the typo silently fell through
  to pg's default, indistinguishable from "env var unset" -- a connection
  with unintended TLS posture could land without any signal.

### Changed
- `pg_top_queries` extension-presence and version probes consolidated
  into a single catalog round-trip (was two). The actual stats query
  remains a second round-trip since the column names are version-dynamic.

## [0.6.0] - 2026-05-14

### Added
- New `pg_readonly` tool. Always runs inside `BEGIN READ ONLY` regardless of
  `ALLOW_WRITES`, so postgres itself rejects any write attempt. The point is
  to give hosts that gate tools individually (Claude Code permissions,
  mcp.hosting per-tool toggles) a stable always-safe target to auto-allow,
  independent of how the server is configured. Same input shape as `pg_query`
  (`sql` + `params`).
- New "Configuring access" README section walking through the recommended
  least-privileged-role posture: `CREATE ROLE mcp_reader ... GRANT
  pg_read_all_data` for read-only agents, and a `mcp_writer` example with
  table-level grants for scoped writes. The role is the primary access
  control; `ALLOW_WRITES` is positioned as secondary belt-and-braces.

### Changed
- `pg_query` description leads with role-based access control. `ALLOW_WRITES`
  is now framed as a secondary gate, with the role in `DATABASE_URL` as the
  authoritative one. No behavior change.
- README "Why this one?" read-only bullet expanded: `pg_query` continues to
  default to read-only via `BEGIN READ ONLY`, and `pg_readonly` is the new
  unconditional read tool. Configuration table and troubleshooting entry
  for `ALLOW_WRITES` updated to point at the Configuring access section.

## [0.5.4] - 2026-05-13

No runtime changes.

### Infrastructure
- `deprecate.yml`, a `workflow_dispatch` workflow that runs `npm deprecate`
  from CI with the org `NPM_TOKEN`, so deprecating a version range no longer
  needs a local WebAuthn session. It mirrors `release.yml` -- inputs passed
  as env vars, the shared `release-npm` concurrency group -- takes a
  `versionRange` and a `message`, and its verify step retries the
  public-registry view to outlast CDN propagation lag (10-30s is typical)
  so the run log reflects the registry's real state.
- That verify step checks whether ANY version carries the message as its
  `deprecated` field, not just the highest one. Sampling the highest
  non-current version was only right when the range covered it; a narrow
  range such as `0.5.x` never touches the highest published version, so the
  sampler timed out and warned "did not propagate" on a deprecate that had
  landed. The package document is now fetched once per iteration with
  `npm view --json` and counted locally with `jq`, which also drops the N+1
  follow-up calls from the per-version state dump.

### Docs
- `docs/deprecated-postgres-mcp-sqli.md`: a self-contained writeup of the
  stacked-query injection Datadog documented in the archived
  `@modelcontextprotocol/server-postgres`, the structural fix here (the
  extended query protocol, shipped in 0.3.3), a migration diff, and a short
  tour of what else changes on a swap. A draft, not yet published.

### Changed
- Every em-dash (U+2014) across source, docs, README, this file, the
  workflows and `release.sh` is now an ASCII hyphen. Mechanical; no logic
  changes.

## [0.5.3] - 2026-05-13

### Security
- Transitive deps patched via `npm audit fix`: in-range bumps to `hono`,
  `fast-uri`, `express-rate-limit`, and `ip-address`. All four reach us
  only through `@modelcontextprotocol/sdk`'s HTTP-transport path, which
  this server doesn't use (stdio only) and which esbuild tree-shakes out
  of `dist/index.js`. Practical exposure was already nil; this clears the
  audit noise on future `npm install` runs.

### Infrastructure
- `release.yml` smoke test now retries the `npx -y --version` call itself
  (6 x 10s) instead of probing `npm view` once and trusting the result.
  Registry propagation has two desynchronized CDN cache layers --
  `npm view` (metadata) and `npx -y` (tarball) can land on different
  edges and return inconsistent results. Observed on the v0.5.2 publish
  (2026-05-14): `npm view` returned 0.5.2 immediately but the subsequent
  `npx -y` got `ETARGET` and turned the Release workflow red despite a
  successful publish. The retry now covers both layers.

### Changed
- Dev dependencies bumped via Dependabot (`@biomejs/biome`, `zod`, plus
  transitives) -- in-range, dev-only.

## [0.5.2] - 2026-05-13

### Fixed
- `pg_describe_table` now emits a `kind fetch failed, reported as "table"`
  warning instead of silently defaulting to `"table"` when the kind query
  fails. The other partial-failure fields already followed this pattern; the
  `kind` field is reported at the top level so a silent default could
  mislabel a view or materialized view as a regular table.
- `pg_advisor` `sequence_exhaustion` divides `last_value / max_value` in
  `numeric` rather than `float8`. BIGINT sequences past 2^53 lose precision
  in `float8`, and the danger zone (>= threshold) is exactly where the
  reported `pct_used` needs to stay accurate. The WHERE filter and the
  reported value both switched.
- `pg_explain` `hypothetical_indexes` handler defaults `using` to `"btree"`
  defensively. The Zod schema already applies this default on the protocol
  path, but a unit-test-style direct handler call bypasses Zod -- so a
  missing `using` would render as `USING undefined` in the generated SQL and
  hypopg_create_index would surface a confusing syntax error. New
  integration regression test covers the omitted-`using` path against a real
  HypoPG-installed database.

### Changed
- `api.ts` `getPool()` docstring spells out the env-var snapshot semantics --
  which vars are bake-on-first-call (`DATABASE_URL`,
  `POSTGRES_STATEMENT_TIMEOUT_MS`, `POSTGRES_CONNECTION_TIMEOUT_MS`,
  `POSTGRES_POOL_MAX`, `POSTGRES_SSL_REJECT_UNAUTHORIZED`) and which are
  read per-request (`POSTGRES_MAX_ROWS`, `ALLOW_WRITES`). Previously a
  hidden assumption.
- `api.ts` `typeNameCache` comment now explains the OID-wraparound staleness
  bound: a `DROP TYPE` / `CREATE TYPE` in-session gets a new OID and the
  miss-fill path picks it up; the dead entry under the old OID is wasted
  memory, not a correctness bug.
- `scripts/wsl-pg-setup.sh` now carries DEV/CI ONLY warnings on the PG16
  purge and on the `0.0.0.0/0 md5` pg_hba stanza. Both are safe inside WSL
  but lethal as a production template -- the warnings prevent silent
  copy-paste into a real host config.
- `release.sh` Verify step uses the same 5x5s retry loop as the CI
  smoke test, instead of a one-shot `sleep 3 && npm view` that flaked on a
  slow registry.

### Infrastructure
- `release.yml` concurrency group locked to the literal string
  `release-npm` instead of an interpolated `${{ github.workflow }}` /
  `${{ github.ref }}`. The interpolated form fragmented across different
  tags (each ref-name got its own queue, defeating the serialization the
  group was meant to provide) and could silently re-fragment on a workflow
  rename. The literal key serializes all release runs into one queue.
- `release.yml` integration build step de-duplicated -- the redundant
  pre-publish `npm run build` was rebuilding the same artifact the
  `prepublishOnly` hook would build moments later. Removed.
- `release.sh` now creates annotated tags (`git tag -a`) and the workflow
  uses `git push --follow-tags`; lightweight tags are silently skipped by
  `--follow-tags`, which previously left `release.yml` un-triggered on
  manual tags.

## [0.5.1] - 2026-05-05

### Fixed
- Type-name lookup failures no longer drop the user's successful query
  rows. `runReadOnly` / `runReadWrite` / `runReadWriteRollback` now route
  catalog lookups through a `safeResolveTypeNames` wrapper that logs to
  stderr and falls back to `{}` on a transient `pg_type` error, instead
  of letting the catalog failure throw past the user's already-successful
  result.
- `release.sh` WSL matrix step uses a sed regex to translate Git Bash
  drive prefixes (`/c/`, `/d/`, ...) into the WSL form (`/mnt/c/`,
  `/mnt/d/`, ...). The previous hardcoded `/c/` broke contributors
  working from any other drive.

## [0.5.0] - 2026-05-04

### Changed
- **BREAKING:** `engines.node` raised from `>=18` to `>=20`. The CI matrix
  has been on `[20, 22]` since 0.4.1 and the integration + release jobs
  ran exclusively on Node 20+, so Node 18 was effectively unsupported in
  practice; this release makes the declared support match. esbuild
  `target` and `release.sh` prerequisite comment updated to match.

## [0.4.1] - 2026-05-04

### Changed
- Multi-query handlers (`pg_describe_table`, `pg_health`, `pg_advisor`,
  `pg_replication_status`) now share a single connection across their
  internal catalog fan-out via a new `withSharedClient` helper, so one
  tool call's 3-9 query fan-out can no longer saturate the pool (default
  max 5) and starve concurrent calls. Previously, a single
  `pg_describe_table` issued 9 parallel `Promise.all` queries against the
  pool; under concurrent load this could block other tool calls until
  the describe drained.
- `pg_top_queries` now returns `calls` and `rows` as text strings,
  matching the bigint serialization of `pg_seq_scan_tables`,
  `pg_unused_indexes`, and `pg_table_bloat`. Timing fields stay as JSON
  numbers since they are inherently fractional milliseconds.

### Fixed
- `runUserQueryBounded` now distinguishes "DECLARE failed" (re-running
  on the direct-exec path is safe -- the user SQL never executed) from
  "FETCH/CLOSE/RELEASE failed" (re-running could double-execute side
  effects). Previously, a transient FETCH-time failure on a
  RETURNING-DML statement would silently re-run the mutation.
- `pg_top_queries` `orderBy: "calls"` now sorts numerically rather than
  lexically. The 0.4.1 change to return `calls` as `text` shadowed the
  source bigint column with a text output alias in the ORDER BY, so
  "9" beat "10". The fix qualifies the ORDER BY expression with the
  source table. Caught in the post-implementation review before tagging.
- `pg_describe_table` "not found" error message now escapes user-supplied
  schema/table names via `JSON.stringify`, so a name containing `"` no
  longer renders as broken-looking nested quotes.
- `pg_explain` `hypothetical_indexes` now pre-flight rejects pre-quoted
  identifiers (`"odd.name"`, `weird"col`) with a clear validation error
  before opening a database connection, instead of producing a confusing
  planner error after the fact.

### Added
- New CI release plumbing mirroring `@yawlabs/tailscale-mcp`:
  `.github/workflows/ci.yml` (lint + build + test on push/PR across
  Node 18/20/22), `.github/workflows/integration.yml` (PG17 + PG18
  service-container matrix, scheduled nightly + on-demand), and
  `.github/workflows/release.yml` (tag-pushes-trigger-publish gated
  on integration). `npm publish` now runs in CI with `--provenance`
  via the org-level `NPM_TOKEN`; `release.sh` retains a local-dev
  path that runs the WSL integration matrix as a pre-flight when
  cutting a release from a workstation.
- New regression tests:
  - `compareVersions` unit tests covering pre-release tags,
    missing/longer segments, and the actual `1.8` boundary used by
    `pg_top_queries`.
  - Integration guard that partition children inheriting a parent's
    primary key are correctly excluded from `pg_advisor`'s
    `tables_without_primary_key` list.
  - Integration coverage for the cursor-fallback path on both DDL
    (`CREATE TABLE`) and DML-without-RETURNING (`INSERT`).

## [0.4.0] - 2026-04-25

### Security
- User SQL fetches are now memory-bounded by Postgres, not by Node. The
  prior flow had node-pg materialize the entire result set into memory and
  then sliced down to `POSTGRES_MAX_ROWS` for output -- so a payload like
  `SELECT * FROM big1 CROSS JOIN big2` could OOM the MCP process before
  the 30 s `statement_timeout` fired. User SQL now runs through a
  server-side `DECLARE ... NO SCROLL CURSOR FOR ...` + `FETCH MAX_ROWS+1`
  pattern; only the response-sized batch is ever materialized in Node.
  Non-cursorable statements (DDL, DML without RETURNING, utility commands)
  fall back to a direct execute via `SAVEPOINT` so the outer transaction
  stays alive -- those statements never produce a runaway result set
  anyway.
- User SQL is now sent with `queryMode: 'extended'`, forcing pg to use the
  extended query protocol regardless of whether `params` is empty. The
  extended protocol restricts each request to a single statement, closing
  the stacked-query injection pattern documented by
  [Datadog Security Labs](https://securitylabs.datadoghq.com/articles/mcp-vulnerability-case-study-SQL-injection-in-the-postgresql-mcp-server/)
  against the now-archived `@modelcontextprotocol/server-postgres`. Without
  this fix, a payload like `SELECT 1; COMMIT; DROP SCHEMA x CASCADE;` passed
  to `pg_query` would escape the `BEGIN READ ONLY` wrapper and run DDL in
  autocommit. Added an integration regression test that asserts the
  multi-statement request is rejected by Postgres.
- `pg` minimum bumped from `^8.13.0` to `^8.14.0`. The `queryMode: 'extended'`
  option that backs the stacked-query guard above is silently ignored on pg
  8.13.x -- a fresh `npm install` resolving to that range would have regressed
  the security guard with no visible signal. Today's lockfile pins 8.20.0;
  the range bump prevents future installs from sliding back.
- `@types/pg` bumped from `^8.11.10` to `^8.20.0` to track pg 8.20.0 runtime.

### Added
- New `pg_advisor` tool: rolled-up DBA lints in one call. Returns three
  categories of findings -- `sequence_exhaustion` (sequences whose
  last_value is past `seqExhaustionThreshold` of max_value, default 50%;
  the classic "BIGINT, eventually" incident class), `tables_without_primary_key`
  (bloat candidates and a sign of design drift), and
  `public_tables_without_rls` (default `public`; configurable via
  `rlsSchemas`). Use as the "what should I be looking at?" starting
  point and drill into `pg_unused_indexes` / `pg_table_bloat` /
  `pg_seq_scan_tables` for the perf side.
- `pg_explain` accepts a `hypothetical_indexes` parameter -- list of
  `{table, columns, using?}` -- which asks the planner "what would the
  plan be if these indexes existed?". Requires the
  [HypoPG](https://github.com/HypoPG/hypopg) extension
  (`CREATE EXTENSION hypopg;`); the tool returns a friendly hint pointing
  at that command if HypoPG isn't installed. Indexes are session-scoped
  and torn down at the end of the call via `hypopg_reset()`, so they
  never persist across MCP requests and never touch real disk. Closes
  the biggest competitive gap vs. Crystal DBA's Postgres MCP Pro per
  the comp-landscape audit. WSL setup script now installs the
  `postgresql-${V}-hypopg` package opportunistically; the matrix test
  runs against PG17 and PG18 and verifies the planner switches a Seq
  Scan to an Index/Bitmap scan when a hypothetical index is supplied.
- `pg_describe_table` now returns four new fields:
  - `referenced_by` -- incoming FKs (other tables whose foreign keys point at
    this one). Answers "what depends on this table?" before a destructive
    change. None of the surveyed competing Postgres MCP servers expose this;
    in psql you'd run `\d+` on every candidate table and squint.
  - `constraints` -- CHECK / UNIQUE non-PK / EXCLUDE constraints with each
    constraint's full definition string from `pg_get_constraintdef()`. PK and
    FK still live in their dedicated fields, so no double-listing.
  - `partition_of` -- when the relation is a partition, the parent
    schema / table.
  - `partitions` -- when the relation is a `partitioned_table`, the list of
    children with their `pg_get_expr()` partition bounds.
- `pg_query` result `fields` now include `dataTypeName` (e.g. `int4`, `text`,
  `jsonb`) alongside `dataTypeID`. Previously LLMs saw only the OID and had
  to map it themselves. Resolution is process-cached against `pg_type`, with
  a single miss-fill query for any OID introduced by `CREATE TYPE` mid-session.
- npm tarball now ships `LICENSE`, `README.md`, and `CHANGELOG.md` alongside
  the bundle. Previously the `files` allowlist was `["dist/index.js"]` only,
  so `npm pack` produced a tarball with no docs and no license file -- bad
  for downstream consumers and registry surfaces that read README from the
  tarball rather than the repo.
- README workflow examples now show three multi-tool sequences (unstick a
  hung app via `pg_inspect_locks` -> `pg_kill`, chase a slow page via
  `pg_top_queries` -> `pg_explain` -> `pg_unused_indexes`, oncall triage via
  `pg_health` -> `pg_inspect_locks` -> `pg_replication_status`). The previous
  example list was single-tool only.
- New `pg_table_bloat` integration test asserts every returned `dead_ratio`
  is a finite number in `[0, 1]`. Locks down the invariant that the recent
  `dead / (live + dead)` formula change was meant to enforce.
- New `pg_query` integration tests for the `$1`-without-params error path
  and the result-count-equals-`POSTGRES_MAX_ROWS` boundary (must NOT flag
  `truncated: true`).
- New `pg_explain` integration tests for `analyze: true` on a SELECT in
  read-only mode (works) and on an INSERT in read-only mode (errors with
  the ALLOW_WRITES hint).
- npm `keywords` expanded with `agent`, `claude`, `claude-code`, `cursor`,
  `llm` so registry / search engine queries for "postgres mcp claude code"
  surface this package.
- `POSTGRES_CONNECTION_TIMEOUT_MS` env var (default `10000`). Without it, a
  dead host hangs the first connection attempt until the OS times out
  (~2 minutes on most platforms), and the agent waits the whole time before
  surfacing an error.
- `pg_describe_table` now returns a `kind` field (`table` / `view` /
  `materialized_view` / `partitioned_table` / `foreign_table`). Previously
  the tool silently accepted views and matviews and returned columns with
  empty `primary_key` / `foreign_keys` / `indexes` -- correct, but an LLM
  couldn't tell whether the relation was writable.

### Changed
- README now states the supported Postgres versions: tested on 17 and 18,
  expected to work on 13+.

### Changed
- `pg_top_queries` now returns `calls` and `rows` as JS numbers (cast to
  `float8` in SQL) instead of strings. The previous `::text` cast forced
  consumers to parse `"42"` to use it; the timing fields next to them were
  already numbers, so the response shape was inconsistent. float8 is fine
  -- 2^53 is well above any realistic per-query call/row count.
- `pg_health` partial-failure shape: failed sub-queries now contribute to a
  top-level `_warnings: string[]` array, and the affected fields stay null
  instead of becoming `{error: "..."}`. Previously a failure of the size
  query made `data.database.size_bytes` resolve to `undefined` with no
  signal -- LLMs couldn't tell "missing" from "errored". This matches the
  `_warnings` convention `pg_describe_table` already uses.
- `shutdown()` now races `pool.end()` against a 5 s timer. `pool.end()`
  waits for in-flight queries with no upper bound, so a wedged query
  (frozen NFS, network hang) could leave the MCP server appearing stuck on
  exit until the OS reaped the TCP sockets.
- `pg_table_privileges` description tightened to spell out that omitting
  `table` returns privileges for every table in the schema.
- README now lists supported PG versions explicitly and groups workflow
  examples by single-tool / multi-tool intent.

### Fixed
- `pg_table_bloat` now uses `dead / (live + dead)` for `dead_ratio` instead of
  `dead / live`. The previous formula reported `0` for tables with `live = 0`
  even when `dead > 0`, hiding the most-bloated tables (an empty-shell table
  full of dead tuples is the textbook VACUUM target). The new formula is
  bounded `[0, 1]`, behaves correctly at edges, and the `WHERE` filter now
  excludes tables with both counters at 0 entirely. The `minDeadRatio`
  parameter description was updated to match.
- `npm test` now serializes test files with `--test-concurrency=1`. Unit tests
  in `api.test.ts` and `tools/admin.test.ts` both mutate `process.env`
  (`ALLOW_WRITES`, `POSTGRES_MAX_ROWS`, etc.); under Node's default parallel
  test-file scheduling these races could flap on CI.
- README integration-suite paragraph corrected: the schema is named
  `test_fixture`, not `postgres_mcp_integration`.
- `scripts/wsl-test-matrix.sh` derives `REPO_SRC` from its own location instead
  of a hardcoded `/mnt/c/Users/jeff/...` path. Anyone other than the original
  author can now run the matrix from their own clone.
- `release.sh` creates annotated tags (`git tag -a`) and pushes with
  `--follow-tags` instead of `--tags`. The previous `--tags` form pushed every
  local tag, including any unrelated experimental ones lying around;
  `--follow-tags` only pushes the tag(s) reachable from the commits being
  pushed -- but it ignores lightweight tags, so the tag-creation step had to
  switch to annotated to keep working.

## [0.3.3] - 2026-04-24

### Security
- **User SQL is sent on the extended query protocol, closing a stacked-query
  injection.** `client.query(sql, params)` with an empty `params` array fell
  back to the simple protocol (pg's `requiresPreparation()` is
  `values.length > 0`), and the simple protocol accepts several statements
  in one request -- so `SELECT 1; COMMIT; DROP SCHEMA x CASCADE;` passed to
  `pg_query` ended the `BEGIN READ ONLY` transaction mid-string and ran the
  DDL in autocommit before the closing `ROLLBACK`. This is the class Datadog
  Security Labs documented against the archived
  `@modelcontextprotocol/server-postgres`. `runReadOnly`, `runReadWrite` and
  `runReadWriteRollback` now send `{ text, values, queryMode: 'extended' }`,
  and the extended protocol restricts each request to a single statement.
  The trusted `runInternal` path is unchanged, so multi-statement fixture
  setup still works. Two integration tests fire the payload at `pg_query`,
  under the read-only default and with `ALLOW_WRITES=1`, and assert the
  fixture schema survives. The README's "Why this one?" section states the
  mechanism and links the writeup, and `@types/pg` is bumped `^8.11.10` ->
  `^8.20.0` to track the runtime (#1). This entry sat under `[Unreleased]`
  when the tag was cut and was later filed under the 0.4.0 heading above;
  it shipped here.

### Removed
- The GitHub Actions workflows (`ci.yml`, `release.yml`) and Dependabot's
  `github-actions` block. Releases are cut locally with `release.sh`, which
  already runs lint, build, test, the version bump, commit, tag, push,
  `npm publish` and `gh release create` in one idempotent pass. The README
  drops its CI and Release badges and the "tested against real Postgres in
  CI" line; the integration suite still runs locally with
  `npm run test:integration`. 0.4.1 brought CI back.

## [0.3.2] - 2026-04-24

### Fixed
- `pg_explain` with `analyze: true` and `ALLOW_WRITES=1` no longer persists
  writes executed by `EXPLAIN ANALYZE`. Previously the write ran inside a
  `BEGIN; ... COMMIT` transaction, so `pg_explain { analyze: true, sql:
  "INSERT ..." }` would actually insert the row. Now writes run inside a
  `BEGIN; ... ROLLBACK` transaction - the plan (with real row counts and
  timing) comes back but the mutation is rolled back. This matches the user
  expectation when asking for a plan, and the tool description has been
  updated to reflect it.
- `pg_health` `table_count` now excludes `pg_temp_%` schemas, matching the
  filter in `pg_list_schemas`. The `relkind` filter already masked most
  divergence, but the two queries are now consistent.
- `pg_seq_scan_tables` ratio column simplified. The previous CASE had a
  branch that only fired when `idx_scan = 0 AND seq_scan = 0` (practically
  unreachable given the table was ordered by `seq_scan DESC`), returning
  `0` and implying a distinction that didn't exist. Now returns `NULL`
  whenever `idx_scan = 0`, which is the meaningful ratio-undefined case.

### Added
- `process.stdin` `end` handler cleans up the pg pool when the MCP client
  disconnects. Previously the server kept running for up to 60 seconds
  (the pool's idle timeout) after the parent closed the pipe.
- Shared `src/tools/params.ts` for the `paramValue` zod schema, previously
  duplicated verbatim in `query.ts` and `explain.ts`.

### Infrastructure
- Integration test suites now share one `before(setupFixtures)` /
  `after(teardownFixtures)` per file via an outer `describe`, instead of
  running DROP/CREATE per inner `describe`. Each file previously reset
  the fixture schema 3-4 times; now it resets once.

## [0.3.1] - 2026-04-22

### Fixed
- `pg_list_roles` with `includeSystem: false` (the default) now actually
  excludes built-in `pg_*` roles. The previous `LIKE 'pg\_%' ESCAPE '\\'`
  filter ended up as SQL `ESCAPE '\\'` (two backslashes), which Postgres
  rejects since `ESCAPE` requires a single character - so the whole filter
  was silently being dropped. Replaced with `starts_with(rolname, 'pg_')`.
- `pg_describe_table` foreign-key `columns` and `foreign_columns` are now
  proper JSON arrays. They were previously returned as the raw postgres
  text form (e.g. `"{user_id}"`) because `array_agg(name)` returns `name[]`,
  which node-pg doesn't auto-parse. Cast to `text[]` so the driver parses.

### Infrastructure (main branch CI hygiene; no user-facing changes)
- `.gitattributes` forces LF line endings in the working tree on every OS,
  so biome's formatter doesn't reject every file on Windows runners after
  git's auto-CRLF conversion.
- The integration CI job now starts postgres via `docker run` with
  `-c shared_preload_libraries=pg_stat_statements` instead of the `services:`
  block (which passes options to `docker create`, where `-c` means
  --cpu-shares and collided with the postmaster flag).
- Cross-platform test discovery via `scripts/run-tests.mjs`. `node --test dist`
  hangs on Windows; `dist/**/*.test.js` globs only expand in bash with
  globstar. The wrapper uses `fs.readdirSync({ recursive: true })` (stdlib)
  and passes explicit paths, plus `--test-concurrency=1` for the integration
  suite so fixture-schema setup doesn't race.

## [0.3.0] - 2026-04-22

### Added
- `pg_list_views` - list views and materialized views with SQL definitions.
- `pg_list_functions` - list functions, procedures, and aggregates with signatures.
- `pg_list_extensions` - list installed extensions (pgvector, postgis, etc.) with versions.
- `pg_search_columns` - find columns by name pattern across all user schemas.
- `pg_top_queries` - top N queries by total/mean execution time from
  `pg_stat_statements`. Detects extension version and picks the right column
  names (v1.8+ uses `total_exec_time`, older uses `total_time`). Returns clear
  setup instructions if the extension is not installed.
- `pg_list_tables` now accepts `limit` / `offset` for pagination on large schemas.
- `pg_health` now accepts `activeQueryLimit` (1–100) to override the default of 10.
- `pg_query` / `pg_explain` `params` now accept arrays and objects (for
  postgres arrays, `ANY`, and json/jsonb columns) in addition to scalars.
- `POSTGRES_SSL_REJECT_UNAUTHORIZED` env var to disable TLS cert verification for
  managed databases using private-CA certs (Supabase, Neon, RDS). Documented in
  a new "Connecting to managed Postgres" README section.
- `pg_describe_table` now surfaces partial failures via a `_warnings` array
  instead of silently collapsing FK/index fetch errors into empty lists.
- Troubleshooting section in README covering common failure modes (env vars,
  auth, timeouts, write-blocked, pool exhaustion, cold-start latency).
- CHANGELOG.md.
- Dependabot config for npm + github-actions (weekly, grouped dev deps).
- Windows CI matrix (ubuntu + windows × Node 18/20/22).
- Integration test suite (`npm run test:integration`) that exercises every
  tool against a real Postgres instance. Gated on `POSTGRES_MCP_INTEGRATION=1`
  so local `npm test` stays fast with no DB required. CI runs it on Linux via
  a `postgres:16` service container with `pg_stat_statements` preloaded.
- `pg_inspect_locks` - show current blocking locks (blocked PID, blocker PID,
  relation, lock type, both queries). First tool to reach for when a session
  hangs or the app feels stuck.
- `pg_list_roles` - database roles with login/superuser/createdb/createrole
  flags and inherited group memberships.
- `pg_table_privileges` - who has SELECT/INSERT/UPDATE/DELETE/etc. on a table,
  or on all tables in a schema. Useful for pre-migration audits.
- `pg_seq_scan_tables` - tables with heavy sequential scans relative to index
  scans. Missing-index candidates.
- `pg_unused_indexes` - non-unique, non-primary indexes with low/zero scan
  counts. Drop candidates (each unused index costs write amplification).
- `pg_kill` - cancel a running query or terminate a backend by PID. Requires
  `ALLOW_WRITES=1` since it changes session state. Distinguishes `cancel`
  (SIGINT-equivalent, graceful) from `terminate` (SIGTERM, forceful).
- `pg_table_bloat` - estimate dead tuples and vacuum-candidate tables from
  `pg_stat_user_tables`. No extensions required.
- `pg_replication_status` - replication slots, connected replicas with lag,
  and current WAL position. Returns empty arrays on a standalone DB rather
  than erroring, so it's safe to call unconditionally.
- New "What can an agent do with this?" README section with concrete example
  conversations mapped to tool calls.

### Changed
- Loosened identifier validation on `pg_list_tables` and `pg_describe_table`.
  Quoted identifiers (e.g. `"My Table"`) now work. Length capped at 63 bytes
  (the postgres limit) via zod schema; the previous regex-based whitelist
  blocked legitimate identifiers.
- Pool `idleTimeoutMillis` widened 10s → 60s. MCP sessions routinely have
  minute-long gaps; the short timeout was forcing a reconnect on every tool
  call.
- `pg_query` / `pg_explain` `sql` inputs now hard-capped at 1 MB.

### Fixed
- `pg_explain` now rejects pre-wrapped SQL (e.g. `"EXPLAIN SELECT 1"`) with a
  clear error instead of producing a `EXPLAIN (...) EXPLAIN SELECT 1` syntax
  error. LLMs frequently make this mistake.

## [0.1.1] - 2026-04-21

### Changed
- Release workflow: widened npm registry propagation wait from 1 min to 10 min
  to handle occasional stalls observed on initial publish.

## [0.1.0] - 2026-04-21

Initial release.

### Added
- `pg_query` - run SQL with read-only-by-default safety. Writes opt in via `ALLOW_WRITES=1`.
- `pg_list_schemas` - list non-system schemas.
- `pg_list_tables` - list tables (and optionally views) with estimated row counts.
- `pg_describe_table` - columns, PK, FKs, indexes.
- `pg_explain` - `EXPLAIN` / `EXPLAIN ANALYZE` with text or JSON output.
- `pg_health` - server version, db size, connections, active queries, table count.
- Single-file bundled distribution (zero runtime deps) for fast `npx` cold starts.
- Result row truncation at `POSTGRES_MAX_ROWS` (default 1000).
- Parameterized queries via `params` on `pg_query` and `pg_explain`.
