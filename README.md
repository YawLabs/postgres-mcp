# @yawlabs/postgres-mcp

[![Add to Yaw MCP](https://yaw.sh/yaw-mcp-button.svg)](https://yaw.sh/mcp/install?name=Postgres&command=npx&args=-y%2C%40yawlabs%2Fpostgres-mcp%40latest&description=Query%20PostgreSQL%20-%20schema%20introspection%2C%20EXPLAIN%20plans%2C%20health%20diagnostics%2C%20read-only%20by%20default&source=https%3A%2F%2Fgithub.com%2FYawLabs%2Fpostgres-mcp)

One click adds this to your local Yaw MCP config so it's available in every Yaw Terminal session. Tested with Yaw MCP 1.2.13 or newer. Or install manually below.

[![npm version](https://img.shields.io/npm/v/@yawlabs/postgres-mcp)](https://www.npmjs.com/package/@yawlabs/postgres-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

**Query a PostgreSQL database from Claude Code, Cursor, and any MCP client.** SQL runs in read-only transactions by default, and writes opt in via a single env var. Connect with a least-privilege role: the role, not this server, is the security boundary.

Built and maintained by [Yaw Labs](https://yaw.sh).

## What's new in 0.18

Unreleased: run scripts statement by statement, preview a migration, generate TypeScript types, and read uncorrupted dates. Full detail in the [CHANGELOG](CHANGELOG.md).

- **`pg_batch`** -- run a multi-statement SQL script statement by statement. `mode`: `commit` (one transaction, rolled back on the first error), `rollback` (default; preview a migration), `autocommit` (each statement outside a transaction, so `VACUUM` and `CREATE INDEX CONCURRENTLY` work). Requires `ALLOW_WRITES=1` in every mode.
- **`pg_generate_types`** (read-only) -- TypeScript row interfaces from the live schema, with a `Database` lookup interface and enum unions.
- **`pg_query` `dry_run`** -- runs a statement in a transaction that is always rolled back, returning the rows with `rolled_back: true`. Per-call `max_rows` / `timeout_ms` (also on `pg_readonly`) only lower the configured caps.
- **Dates and timestamps** now come back as postgres's raw text (`"2026-03-01"`) instead of timezone-shifted JS dates.
- **`pg_list_tables` / `pg_list_views` / `pg_list_functions`** take a `schema` wildcard (`"*"`) and a case-insensitive `pattern`; **`pg_describe_table`** now reports triggers, row-level security, index validity, row estimate and size; the capped diagnostic tools report `truncated: true` when a limit cut rows.

## What's new in 0.16

0.16 adds the PostgreSQL 17-19 observability surface the server did not read yet, and closes three defects. Full detail in the [CHANGELOG](CHANGELOG.md).

- **`pg_activity`** -- live progress of maintenance operations in flight: every `pg_stat_progress_*` view (VACUUM, ANALYZE, CREATE INDEX, CLUSTER/REPACK, COPY, base backup, and PG19's `pg_stat_progress_repack`), plus a `waits` summary of what sessions are waiting on, with descriptions from `pg_wait_events` on PG17+.
- **`pg_server_stats`** -- cluster-wide statistics from `pg_stat_checkpointer` (PG17+), and on PG19+ `pg_stat_lock`, `pg_stat_recovery` and `pg_stat_autovacuum_scores` (per-table autovacuum scores, ordered). Requires PostgreSQL 17+.
- **`pg_show_settings`** -- `pg_settings` (value, unit, source, sourcefile/sourceline, pending_restart, context, bounds) plus rejected lines from `pg_file_settings` and `pg_hba_file_rules`.
- **`pg_describe_table` reports table and column comments** (`comment`, from `obj_description` / `col_description`), so the schema an agent sees carries the `COMMENT ON` semantics.
- **`POSTGRES_REQUIRE_APPROVAL=1`** (opt-in) marks `pg_query`, `pg_explain` and `pg_kill` with `_meta["anthropic/requiresUserInteraction"] = true` so clients that honor the key prompt even on an allow-rule.
- **Fixes:** `pg_index_advisor` schema-qualifies `pg_stat_statements` (it failed 42P01 when the extension lived off `search_path`); `pg_inspect_locks` / `pg_replication_status` round their duration and lag seconds instead of a `numeric(10, 2)` cast that overflowed at ~3.2 years; the README now has a [Tailscale](#connecting-over-tailscale) section and registry metadata declares `DATABASE_URL`.

## What was new in 0.14

0.14 is a hardening release: the read-only paths refuse more, results and run time are bounded, and the server checks the role it was given. Full detail in the [CHANGELOG](CHANGELOG.md).

- **Read-only paths refuse statements that step around `BEGIN READ ONLY`** -- `SET`, `DO`, `CALL`, `COPY`, `VACUUM` and more by leading keyword, plus direct calls to functions such as `set_config` and `dblink*` ([the full list](#per-tool-gating-in-the-host)). `pg_index_advisor` runs the same check on its workload.
- **Results are bounded in bytes, and calls in time.** A result over `POSTGRES_MAX_RESULT_BYTES` (default 16 MiB) fails, and a statement that outlives `statement_timeout` is terminated at `POSTGRES_QUERY_DEADLINE_MS`.
- **Session state does not survive a call.** The connection runs `DISCARD ALL` after every SQL call.
- **Startup role check.** The server prints a `WARNING` on stderr for each way the `DATABASE_URL` role reaches past read-only, and the banner no longer says "read-only". See [Configuring access](#configuring-access).
- **`pg_explain` with `analyze` off no longer executes anything.** `sql: "ANALYZE SELECT ..."` used to become `EXPLAIN ANALYZE SELECT ...` and run.

**Coming from 0.13.x?** 0.14.0 has four breaking changes. On read-only paths the statements and functions above now fail instead of running. A result over `POSTGRES_MAX_RESULT_BYTES` fails rather than returning (raise the variable if you need more). Session state set by one call -- a `SET search_path`, a temp table, a prepared statement -- is gone by the next, even with `POSTGRES_POOL_MAX=1`; put settings on the role or in `DATABASE_URL`. And text that scripts may match on changed: the startup banner, the audit `sql` of a plain `pg_explain` (now `EXPLAIN (COSTS ON) ...`), and the redacted `sqlKeyword` of a statement behind a leading comment (its first word, where it used to be `UNKNOWN`). Details in the [0.14.0 changelog entry](CHANGELOG.md#0140---2026-11-21).

**Still on 0.12.0? Upgrade.** 0.12.1 closes a stacked-query hole in `pg_index_advisor`: SQL in its `statements` argument could carry several commands, so `SELECT 1; COMMIT; DROP SCHEMA public CASCADE;` escaped the read-only transaction of a tool that hosts often run without a prompt.

**Added in 0.12 and still current:** `pg_index_advisor`, opt-in [audit logging](#audit-logging), an `outputSchema` and `structuredContent` on every tool (alongside the unchanged text block), and both MCP protocol eras (the legacy 2025 revisions and 2026-07-28).

**Coming from 0.10.x?** 0.11.0 has three breaking changes: `pg_seq_scan_tables`, `pg_unused_indexes` and `pg_top_queries` return an envelope (read `data.rows` where you used to read `data`), `pg_explain` with `analyze: true` emits `BUFFERS` (pass `buffers: false` for the old output), and Node 22 is the floor. Details in the [0.11.0 changelog entry](CHANGELOG.md#0110---2026-08-23).

## Backstory

Anthropic's reference Postgres MCP server, `@modelcontextprotocol/server-postgres`, was [archived in May 2025](https://github.com/modelcontextprotocol/servers-archived/tree/main/src/postgres) and [marked deprecated on npm](https://www.npmjs.com/package/@modelcontextprotocol/server-postgres) in July 2025. Anthropic has not shipped a replacement. Despite the deprecation, the last published version (v0.6.2) is still pulled more than 100,000 times per week (npm download counts, November 2026) - a lot of agents are pointed at an unmaintained package.

That unmaintained package also has a known, [publicly documented stacked-query SQL injection](https://securitylabs.datadoghq.com/articles/mcp-vulnerability-case-study-SQL-injection-in-the-postgresql-mcp-server/) (Datadog Security Labs) that bypasses its `BEGIN READ ONLY` wrapper with input like `COMMIT; DROP SCHEMA public CASCADE;`. It has never been patched at npm.

A handful of community forks have appeared, but each fills a narrow slice:

- [`@zeddotdev/postgres-context-server`](https://www.npmjs.com/package/@zeddotdev/postgres-context-server) - Zed's fork, primarily a security patch on the original shape.
- **Postgres MCP Pro** (Crystal DBA) - focused on index tuning and hypothetical-index / buffer-cache diagnostics.
- **AWS Labs Postgres MCP** - tied to Aurora / RDS Data API + Secrets Manager.

None of them position themselves as a general-purpose daily driver you'd hand to Claude Code or Cursor against an arbitrary Postgres: modern introspection, perf helpers, role/privilege awareness, and a write-safety posture out of the box. That's the gap `@yawlabs/postgres-mcp` fills.

## Why this one?

- **Read-only transactions by default, with an unconditional read-only tool too** - `pg_query` runs user SQL in a `BEGIN READ ONLY` transaction, so postgres itself blocks ordinary writes; opt in to writes with `ALLOW_WRITES=1`. `pg_readonly` stays in that transaction regardless of `ALLOW_WRITES`. Read-only paths also refuse statements that step around the transaction. None of this contains a privileged role, so hosts that gate tools individually should auto-allow `pg_readonly` only with a least-privilege role ([details](#per-tool-gating-in-the-host)).
- **Role-based access as the primary control** - the recommended posture is to use a least-privileged postgres role in `DATABASE_URL` (e.g. one with `GRANT pg_read_all_data`); postgres itself then enforces the boundary, no env var needed. See [Configuring access](#configuring-access).
- **Extended query protocol for all user SQL** - `pg_query` sends user input with `queryMode: 'extended'`, which restricts each request to a single statement. This closes the [stacked-query injection class](https://securitylabs.datadoghq.com/articles/mcp-vulnerability-case-study-SQL-injection-in-the-postgresql-mcp-server/) (`COMMIT; DROP SCHEMA x CASCADE;`) that defeated the reference server's `BEGIN READ ONLY` wrapper. Integration test asserts the rejection.
- **Parameterized queries** - `pg_query` takes a `params` array for `$1`, `$2`, etc. No string-interpolated SQL in our code path.
- **Written from scratch, actively maintained** - not a fork of the deprecated code. Unit + integration tests (`npm test`, `npm run test:integration`) run against a real Postgres; releases cut via `release.sh`.
- **Schema introspection built in** - `pg_list_schemas`, `pg_list_tables`, `pg_describe_table` return columns, primary keys, foreign keys, and indexes without the agent having to remember `pg_catalog` joins; `pg_generate_types` renders the same schema as TypeScript row interfaces.
- **`EXPLAIN` as a first-class tool** - text or JSON format, with optional `ANALYZE`. ANALYZE for non-SELECT statements requires `ALLOW_WRITES=1` and always rolls back, so the plan is real but the written rows don't persist. (What Postgres never rolls back still sticks: a sequence the statement advanced stays advanced.)
- **Perf diagnostics the deprecated server never had** - `pg_top_queries` (from `pg_stat_statements`), `pg_seq_scan_tables`, `pg_unused_indexes`, `pg_table_bloat`, `pg_inspect_locks`, `pg_replication_status`. Answer "why is this slow?" in one tool call.
- **Health snapshot** - `pg_health` returns version, db size, connection counts, and the 10 longest-running active queries in one call.
- **Role and privilege awareness** - `pg_list_roles` and `pg_table_privileges` for the common "who can touch what?" questions.
- **Instant startup** - ships as a single bundled file with zero runtime dependencies. No multi-minute `node_modules` install on every `npx` cold start.
- **Result truncation** - large result sets are capped at `POSTGRES_MAX_ROWS` (default 1000) with a `truncated: true` flag, so a stray `SELECT * FROM events` doesn't blow out the model context. The capped diagnostic tools (`pg_health`, `pg_activity`, `pg_io_stats`, `pg_show_settings`, `pg_server_stats`, `pg_advisor`, `pg_top_queries`, `pg_seq_scan_tables`, `pg_unused_indexes`, `pg_inspect_locks`, `pg_list_roles`, `pg_table_privileges`, `pg_table_bloat`, `pg_replication_status`, `pg_list_tables`, `pg_list_views`, `pg_list_functions`) use the same flag: present and true only when a `limit`-style cap actually cut rows.
- **PostgreSQL 17-19 observability** - `pg_activity` (live progress of VACUUM / ANALYZE / CREATE INDEX / CLUSTER / REPACK / COPY / base backup, plus a wait-event summary with `pg_wait_events` descriptions), `pg_server_stats` (checkpointer, `pg_stat_lock`, `pg_stat_recovery`, per-table autovacuum scores), `pg_show_settings` (GUCs and rejected `postgresql.conf` / `pg_hba.conf` lines), and table/column `COMMENT ON` text in `pg_describe_table`.

### Trust signals

- **Tests run locally, against real servers.** `npm test` is unit + stubbed-pool; `npm run test:integration` runs against PostgreSQL 15, 17, 18 and 19 with `POSTGRES_MCP_INTEGRATION=1` and a disposable `DATABASE_URL` (see [Development](#development)). The release script runs lint, typecheck, the full suite and the integration matrix before it tags.
- **No CI to fall behind.** Releases are cut from the workstation by `release.sh`: lint -> typecheck -> test -> bump -> commit -> tag -> push -> npm publish -> MCP Registry publish, with the registry token checked before anything ships. What you install is what that run tested.
- **The security boundary is named, not implied.** The README says [what this server cannot enforce](#what-this-server-cannot-enforce), the startup role check warns on stderr, and the read-only paths refuse the statement shapes that step around `BEGIN READ ONLY` rather than claiming to be a sandbox.
- **Every tool declares `outputSchema` + `structuredContent`, `readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint`, and a title.** The `tools/list` payload (outputSchema as a JSON Schema object, the four boolean hints, both title locations) is asserted over the wire by the suite for both eras -- the legacy 2024-11-05 handshake and 2026-07-28 `tools/list` -- not just in the source; `structuredContent` on results is covered by the handler tests and the live integration runs.

## Quick start

**1. Create `.mcp.json` in your project root**

macOS / Linux / WSL:

```json
{
  "mcpServers": {
    "postgres": {
      "command": "npx",
      "args": ["-y", "@yawlabs/postgres-mcp@latest"],
      "env": {
        "DATABASE_URL": "postgres://user:password@host:5432/dbname"
      }
    }
  }
}
```

Windows:

```json
{
  "mcpServers": {
    "postgres": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "@yawlabs/postgres-mcp@latest"],
      "env": {
        "DATABASE_URL": "postgres://user:password@host:5432/dbname"
      }
    }
  }
}
```

> **Why the extra step on Windows?** Since Node 20, `child_process.spawn` cannot directly execute `.cmd` files (that's what `npx` is on Windows). Wrapping with `cmd /c` is the standard workaround.

**2. Restart and approve**

Restart Claude Code (or your MCP client) and approve the postgres MCP server when prompted.

**3. (Optional) Enable writes**

Read-only is the default. If you want the agent to be able to `INSERT`, `UPDATE`, `DELETE`, or run DDL, add `ALLOW_WRITES=1` to the `env` block:

```json
"env": {
  "DATABASE_URL": "postgres://...",
  "ALLOW_WRITES": "1"
}
```

Prefer scoping this to dev/test databases - for production, leave writes off and use migration tools out-of-band.

## Configuring access

The role in `DATABASE_URL` is the primary access control. Postgres has had a battle-tested permission system for 30 years; lean on it instead of relying on `ALLOW_WRITES` alone. A least-privileged role makes writes server-rejected no matter what tools or env vars are configured.

**Read-only agent (recommended default):**

```sql
CREATE ROLE mcp_reader LOGIN PASSWORD 'change-me';
GRANT CONNECT ON DATABASE your_db TO mcp_reader;
GRANT USAGE ON SCHEMA public TO mcp_reader;
GRANT pg_read_all_data TO mcp_reader;
```

Point `DATABASE_URL` at `mcp_reader`. Postgres then rejects writes, DDL and privilege changes regardless of `ALLOW_WRITES`. `pg_read_all_data` reads **every** table, so grant `SELECT` on specific tables instead if some hold data the agent should not see.

Then check what else the role can reach. The server does this at startup and prints a `WARNING` on stderr for each problem it finds: superuser, `CREATEROLE`/`CREATEDB`/`REPLICATION`/`BYPASSRLS`, membership of `pg_execute_server_program`, `pg_read_server_files`, `pg_write_server_files`, `pg_write_all_data` or `pg_signal_backend`, roles it can `SET ROLE` to, table write privileges, `EXECUTE` on `dblink_connect_u` or server-file functions (plain `dblink` functions are not named: postgres grants them to PUBLIC by default, so every role would trip that warning; the statement checks refuse the calls anyway), and `standard_conforming_strings=off`, under which the statement checks misread a backslash in a string literal, so a blocked call can hide behind one. Among the `SET ROLE` targets, a predefined `pg_` role whose privileges the role already inherits is not named, since switching to it adds nothing: the plain `GRANT pg_read_all_data` above leaves the check clean. A predefined role granted with `INHERIT FALSE`, and any ordinary role, is named. It warns and keeps running, so local development against a superuser still works. Clear the warnings with:

```sql
ALTER ROLE mcp_reader NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE mcp_reader SET default_transaction_read_only = on;
ALTER ROLE mcp_reader SET statement_timeout = '30s';
ALTER ROLE mcp_reader SET standard_conforming_strings = on; -- if its warning fired
-- Remove anything the check named, for example:
REVOKE some_owner_role FROM mcp_reader;
REVOKE EXECUTE ON FUNCTION dblink_connect_u(text) FROM PUBLIC; -- if dblink is installed and its warning fired
```

<a id="what-this-server-cannot-enforce"></a>**What this server cannot enforce.** Its checks are guard rails for a well-meaning agent, not a sandbox:

- The statement checks read the SQL text. A function that wraps a blocked call, or a `SECURITY DEFINER` function, gets past them, and a function that opens its own connection is outside the transaction altogether.
- The checks read string literals assuming the server parses them the same way. A session with `standard_conforming_strings=off` (a role- or database-level setting, a pooler's default, or `options=-c ...` in `DATABASE_URL`) parses a backslash in a literal differently, so a blocked call could hide behind one. The server checks the setting on the session before running a statement that contains a backslash and **refuses** the statement when it is not `on` (on PostgreSQL 19+ the setting cannot be turned off at all). The startup check warns about the same condition; the runtime refusal is what makes it binding.
- A request the MCP client cancels stops its statement: the server calls `pg_cancel_backend` on the statement's backend, so the statement fails (`PGMCP_CANCELLED`) and the session survives. A request already cancelled before anything was sent is refused without checking a connection out.
- An agent that also has a shell, or can read the MCP config, can take the credential and connect directly. Then no control in this server applies, and only the role's privileges limit it.

**Scoped write agent (dev/test or narrow production use):**

```sql
CREATE ROLE mcp_writer LOGIN PASSWORD 'change-me';
GRANT CONNECT ON DATABASE your_db TO mcp_writer;
GRANT USAGE ON SCHEMA public TO mcp_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO mcp_writer;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO mcp_writer;
-- DDL not granted -- the agent can change data but not schema.
```

Set `ALLOW_WRITES=1` so `pg_query` will issue writes, and rely on the role to keep the agent away from DDL and other schemas.

<a id="per-tool-gating-in-the-host"></a>**Per-tool gating in the host:**

Tools split across two classes. **Treat the first list as auto-allowable only once `DATABASE_URL` is a least-privilege role with no warnings from the startup check.** Under a superuser or an over-granted role, prompt for these too, `pg_readonly` above all.

- **Auto-allow:** `pg_readonly` (`BEGIN READ ONLY` plus best-effort statement checks; its safety comes from the role), `pg_index_advisor` (only ever EXPLAINs the statements it is given, never with ANALYZE, inside `BEGIN READ ONLY`), plus the introspection and diagnostics tools (`pg_list_*`, `pg_describe_table`, `pg_generate_types`, `pg_search_columns`, `pg_health`, `pg_inspect_locks`, `pg_table_bloat`, `pg_unused_indexes`, `pg_seq_scan_tables`, `pg_top_queries`, `pg_io_stats`, `pg_replication_status`, `pg_advisor`, `pg_table_privileges`, `pg_show_settings`, `pg_activity`, `pg_server_stats`).
- **Always prompt:** `pg_query` (writes when `ALLOW_WRITES=1` is set and the role allows it), `pg_batch` (runs a multi-statement script; requires `ALLOW_WRITES=1` in every mode because it opens a write transaction or runs statements outside one -- `mode: "commit"` commits, `rollback` previews, `autocommit` runs each statement outside a transaction), `pg_explain` (`analyze: true` executes the statement; with `ALLOW_WRITES=1` that includes writes, which are rolled back, and without it the tool has the same reach as `pg_readonly`), `pg_kill` (changes session state; requires `ALLOW_WRITES=1`).

The split follows each tool's `readOnlyHint` annotation, and Claude Code's `permissions` block and mcp.hosting's per-tool toggle both honor it. The hint describes what a tool is meant to do; it cannot promise what the connected role is able to do.

**Forced approval (`POSTGRES_REQUIRE_APPROVAL=1`, opt-in).** Setting `POSTGRES_REQUIRE_APPROVAL=1` marks the four **Always prompt** tools (`pg_query`, `pg_batch`, `pg_explain`, `pg_kill`) with `_meta["anthropic/requiresUserInteraction"] = true` in `tools/list`, so a client that honors the key prompts even when an allow-rule matches (and denies in a never-prompt mode). It is off by default so unattended agents do not change behavior on upgrade; any value other than `1` / `true` leaves it off with one warning on stderr.

> **What `READ ONLY` does and does not cover.** A `BEGIN READ ONLY` transaction blocks writes through *this session* -- INSERT/UPDATE/DELETE, DDL, `nextval`/`setval`. It does not stop effects outside it. On read-only paths the server therefore refuses `SET`, `RESET`, `DO`, `CALL`, `PREPARE`, `EXECUTE`, `DEALLOCATE`, `LOAD`, `DISCARD`, `COPY`, `LOCK`, `VACUUM`, `ANALYZE`, `CLUSTER`, `REPACK` (PostgreSQL 19), `REINDEX`, `CHECKPOINT`, `LISTEN`, `UNLISTEN`, `NOTIFY`, cursor commands and transaction control by leading keyword, plus direct calls to `dblink*`, `set_config`, `pg_terminate_backend`, `pg_cancel_backend`, server-file and configuration functions (`pg_read_file`, `pg_read_binary_file`, `pg_ls_dir`, `pg_stat_file`, `pg_reload_conf`, `pg_rotate_logfile`), WAL functions (`pg_switch_wal`, `pg_create_restore_point`, `pg_logical_emit_message`, `pg_log_standby_snapshot`), the backup functions (`pg_backup_start`, `pg_backup_stop`, and the PostgreSQL 14 names `pg_start_backup`, `pg_stop_backup`: a backup stays open on the pooled connection), `pg_promote`, `pg_wal_replay_pause`/`pg_wal_replay_resume`, statistics resets (`pg_stat_reset*`, `pg_stat_statements_reset`), the replication-slot functions that create, copy, drop, advance, sync or consume a slot (`pg_create_*_replication_slot`, `pg_copy_*_replication_slot`, `pg_drop_replication_slot`, `pg_replication_slot_advance`, `pg_sync_replication_slots`, `pg_logical_slot_get_changes`, `pg_logical_slot_get_binary_changes`; the `pg_replication_slots` view and the `peek` functions stay readable), `pg_replication_origin_advance` and `pg_replication_origin_session_setup` (creating or dropping an origin is transactional, so those stay callable), `lo_import`/`lo_export`, and the functions that run SQL passed as text: `query_to_xml*`, `ts_stat`/`ts_rewrite`, `crosstab`/`crosstab2`-`crosstab4`, `connectby` and `xpath_table`. A name counts as a call when `(` follows it and also when it follows a dot, since PostgreSQL runs `(arg).fn` as `fn(arg)`: a qualified column that happens to carry one of these names (`t.dblink_exec`) is refused too; write it without the qualifier. A `U&"..."` identifier is refused when it is called that way or carries a `UESCAPE` clause, because its escapes can spell any name. Those checks are cheap and bypassable ([what they cannot do](#what-this-server-cannot-enforce)), and with `ALLOW_WRITES=1` `pg_query` skips them. **The role is the control that bounds this tool.**

**`ALLOW_WRITES` as defense-in-depth:**

`ALLOW_WRITES` is a secondary belt-and-braces gate. Useful when:
- You're on a managed database where creating a second role is awkward (some Supabase/Neon plans).
- You want a single role that can write, but want the MCP server to refuse writes anyway during normal operation.

Otherwise, configure the role and stop relying on `ALLOW_WRITES`.

## What can an agent do with this?

Once connected, the agent picks tools automatically based on what you ask. A few single-tool examples:

- **"Describe the users table"** -> `pg_describe_table` -> returns kind, columns, PK, FKs, indexes.
- **"Which tables have a `user_id` column?"** -> `pg_search_columns` with pattern `user_id` -> one call instead of iterating every table.
- **"This query is slow, why?"** -> `pg_explain` with `analyze: true` -> returns the plan with actual row counts and timing.
- **"What's the slowest query we run?"** -> `pg_top_queries` -> returns the top N from `pg_stat_statements` with mean/total/min/max times.
- **"Do we have any unused indexes?"** -> `pg_unused_indexes` -> returns non-unique indexes that back no PRIMARY KEY or EXCLUDE constraint, with zero or low scan counts + their size.
- **"Is `pgvector` installed?"** -> `pg_list_extensions` -> yes/no with version.
- **"Generate TypeScript types for these tables"** -> `pg_generate_types` with `schemas` / `tables` -> `export interface` row types plus a `Database` lookup interface.
- **"Preview this migration before I run it"** -> `pg_batch` with `mode: "rollback"` (or `dry_run: true`) -> every statement runs inside one transaction that is rolled back; `mode: "commit"` runs it for real.

The bigger leverage is multi-tool reasoning. A few real workflows:

- **Unstick a hung app.** `pg_inspect_locks` returns blocked PID + blocking PID + the offending query, then `pg_kill` (`ALLOW_WRITES=1` required) cancels the blocker. The agent can run both in one turn - it's the fastest path from "the app is frozen" to "back up."
- **Chase a slow page.** `pg_top_queries` ranks the worst queries, `pg_explain` with `analyze: true` shows the plan for the top hit, `pg_seq_scan_tables` and `pg_unused_indexes` say whether the answer is "add an index here" or "drop a dead one there."
- **Oncall triage.** `pg_health` checks connectivity + active-query count + database size; `pg_inspect_locks` and `pg_replication_status` confirm whether contention or replication lag is in play before paging the on-call DBA.

## Tools

| Tool | Description |
|------|-------------|
| `pg_readonly` | Run one SQL statement inside `BEGIN READ ONLY`, regardless of `ALLOW_WRITES`, refusing statements that step around the transaction. The recommended tool for read access. Auto-allow it only with a least-privilege role ([why](#per-tool-gating-in-the-host)). Accepts the same optional `max_rows` and `timeout_ms` as `pg_query` (only lower the configured caps; reported in `limits`), and `truncated: true` when the row cap cut rows. |
| `pg_query` | Run a SQL query. Writes gated by the role in `DATABASE_URL` first, `ALLOW_WRITES` second. Supports parameterized queries via `params`. Every call runs inside a transaction, so statements PostgreSQL refuses in a transaction block (`VACUUM`, `CREATE INDEX CONCURRENTLY`, `REINDEX CONCURRENTLY`, `CREATE DATABASE`, `ALTER SYSTEM`) cannot run through it even with `ALLOW_WRITES=1`; use `pg_batch` with `mode: "autocommit"` (or `psql`) for those. `dry_run: true` runs the statement in a transaction that is always rolled back (requires `ALLOW_WRITES=1` like any write) and returns the rows/`rowCount` with `rolled_back: true` and a `note`. Optional `max_rows` and `timeout_ms` only lower `POSTGRES_MAX_ROWS` / `POSTGRES_STATEMENT_TIMEOUT_MS`; a higher request is clamped and reported in `limits`. `truncated: true` when the row cap cut rows. `date` and `timestamp without time zone` columns come back as postgres's raw text (`"2026-03-01"`), not timezone-shifted JS Dates. Result fields include `dataTypeName` (e.g. `int4`, `jsonb`) alongside `dataTypeID`. |
| `pg_batch` | Run a multi-statement SQL script statement by statement. Requires `ALLOW_WRITES=1` in every mode. Parameters: `sql` (hard cap 1 MB), `mode` (`commit` -- one transaction, COMMIT, rolls the whole script back on the first error; `rollback` (default) -- one transaction, always ROLLBACK, to preview a migration; `autocommit` -- each statement outside a transaction, so `VACUUM` / `CREATE INDEX CONCURRENTLY` work, and `committed` lists which ran), `dry_run` (alias for `mode: "rollback"`; rejected with `mode: "commit"`, and with `mode: "autocommit"` rollback wins), plus `max_rows` and `timeout_ms` (only lower the configured caps, clamped and reported in `limits`; `timeout_ms` is per statement). Returns `mode`, `rolled_back` (true for rollback mode, or a commit mode whose statement failed -- the transaction was rolled back), `note`, a per-statement `statements` array (`index`, `verb`, `command`, `rowCount`, `rows`, `fields`, `truncated`, and in autocommit `committed: true`), `failed` (`index` / `sql` / `error`) on failure, and `committed` (indices already committed) in autocommit. `BEGIN` / `START TRANSACTION` is refused in every mode (autocommit would open a transaction the batch does not own), and `commit` / `rollback` refuse statements that end the transaction (`COMMIT`, `ROLLBACK`, ...); `rollback` also refuses blocked functions (`dblink*`, `set_config`, ...). |
| `pg_list_schemas` | List non-system schemas. |
| `pg_list_tables` | List tables (and optionally views) in a schema with estimated row counts. `schema` defaults to `public`; pass `*` (`all` is accepted) for every non-system schema. `pattern` is a case-insensitive ILIKE filter on the relation name (`%` default, `_` is a wildcard too). Paginated via `limit`/`offset`. Returns `{rows, truncated?}`: `truncated: true` when the `limit` cap cut rows. |
| `pg_describe_table` | Kind, table `comment` and column `comment` (from `obj_description` / `col_description`; null when none), columns, PK, outgoing FKs, incoming FKs (`referenced_by`), CHECK / UNIQUE / EXCLUDE constraints, indexes (each with `valid` / `ready`, plus `invalid_indexes` and a `_warnings` entry when any index is invalid), non-internal `triggers` (`name`, `definition`, `enabled`), row level security (`rls_enabled`, `rls_forced`, `policies`), `estimated_rows`, storage sizes (`total_size_bytes` / `relation_size_bytes`, null for views and foreign tables), and partition parent/children for a relation. Generated and identity columns are flagged (`generated`, `identity`, `generation_expression`) so an agent doesn't try to write to them. Constraints carry `validated`, plus `enforced` / `has_period` on PG18+. |
| `pg_list_views` | List views and materialized views in a schema, or across every non-system schema (`schema: "*"`, or `all`), including their SQL definitions. `pattern` filters by view name (case-insensitive ILIKE). Capped at `limit` (default 200); returns `{rows, truncated?}` (`truncated: true` when the cap cut rows). |
| `pg_list_functions` | List functions, procedures, and aggregates in a schema, or across every non-system schema (`schema: "*"`, or `all`), with signatures and return types. `pattern` filters by routine name (case-insensitive ILIKE). Capped at `limit` (default 200); returns `{rows, truncated?}` (`truncated: true` when the cap cut rows). |
| `pg_generate_types` | READ-ONLY: generate TypeScript row types from the live schema. Parameters: `schemas` (default `["public"]`; `["*"]` or `all` for every non-system schema), `tables` (name filter), `include_views` (default true), `enum_style` (`union` default, or `enum` for named `export enum` declarations). Returns `typescript` (one `export interface <Relation>Row` per relation, a `Database` lookup interface; `T \| null` for nullable and view columns; `int8`/`numeric`/text/temporal/bytea mapped to `string`, `interval` and `point`/`circle` to their parsed object shapes, `json`/`jsonb` to `unknown`, arrays to `T[]` where node-pg has an array parser and to `string` otherwise), `schema_count`, `relation_count`, and a `_warnings` entry when the 500-relation cap truncated the output. |
| `pg_list_extensions` | List installed extensions (pgvector, postgis, pg_stat_statements, etc.) with versions. |
| `pg_search_columns` | Find columns by name pattern across all user schemas. Case-insensitive, supports SQL LIKE wildcards. |
| `pg_explain` | `EXPLAIN` or `EXPLAIN ANALYZE` for a SQL statement. Text or JSON output. Planner options: `buffers` (on by default with `analyze`), `settings`, `verbose`, `wal`, `costs`, `timing`, plus `generic_plan` (PG16+, plan a parameterized query with no values) and `memory` / `serialize` (PG17+). Optional `hypothetical_indexes` (requires the [HypoPG](https://github.com/HypoPG/hypopg) extension) lets you ask "what would the plan be with these indexes?" without creating them on disk. HypoPG only affects a plain `EXPLAIN`: under `analyze: true` the plan would be the real one, so the tool rejects the combination; `costs: false` works with them. **Note:** with `ALLOW_WRITES=1`, `analyze: true` runs the statement without the read-only keyword guard, inside an always-rolled-back transaction. |
| `pg_index_advisor` | Recommend indexes for a workload and prove each one pays for itself first. Takes `statements` you pass or the top N from `pg_stat_statements`, harvests candidate columns from what the **planner** reports as filters / join keys / sort keys (no SQL parser - every token is intersected with the real `pg_attribute` column list), then costs each candidate with [HypoPG](https://github.com/HypoPG/hypopg) hypothetical indexes and keeps only what measurably lowers estimated cost. Greedy and bounded via `max_candidates` / `max_explains`, so a big workload cannot run away; `budget_exhausted` flags a truncated search. Returns the `CREATE INDEX` (plus a `CONCURRENTLY` form), cost before/after, which statements each index helps, and the estimated size. **PG18-aware:** PG18 added B-tree skip scan, so a multi-column index whose leading column is never filtered is no longer useless - that classic prune is gated on the server version rather than applied blindly. Requires HypoPG; indexes are session-scoped and reset on every exit path. |
| `pg_health` | Server version, database size, connections against `max_connections`, active queries with wait events and transaction age, `pg_stat_database` rollup (deadlocks, temp files, cache hit ratio), table count. `active_queries` is capped at `activeQueryLimit` (default 10, max 100); `truncated: true` when the cap cut rows. |
| `pg_top_queries` | Top N queries by total/mean execution time. Requires the `pg_stat_statements` extension, in any schema. Query text is normalized, with constants shown as `$1`, `$2`, .... Returns `stats_reset` (from `pg_stat_statements_info`, a different clock from the other stats tools) and `dealloc` on extension 1.9+ - a non-zero `dealloc` means entries were evicted past `pg_stat_statements.max`, so the ranking is drawn from an incomplete population. Capped at `limit` (default 20); `truncated: true` when the cap cut rows. |
| `pg_seq_scan_tables` | Tables with heavy sequential scans - missing-index candidates. Returns the `stats_reset` window alongside the rows, since the counters mean nothing without it. `last_seq_scan` / `last_idx_scan` on PG16+. Capped at `limit` (default 20); `truncated: true` when the cap cut rows. |
| `pg_unused_indexes` | Indexes with low scan counts - drop candidates. Every unique index (whether or not a PRIMARY KEY or UNIQUE constraint stands behind it, partial ones included) and every index that backs an EXCLUDE constraint is left out: they stay load-bearing at zero scans. Also returns `stats_reset`: a recently reset counter makes every index look unused, which is how a load-bearing index gets dropped. `last_idx_scan` on PG16+. Capped at `limit` (default 50); `truncated: true` when the cap cut rows. |
| `pg_io_stats` | I/O observability: `pg_stat_io` read/write/extend/fsync counts, bytes and times per backend type and context (PG16+), plus in-flight async I/O handles from `pg_aios` and the active `io_method` (PG18+). `io` and `in_flight` are each capped at `limit` (default 200); `truncated: true` when the cap cut rows from either. |
| `pg_inspect_locks` | Who is blocking whom right now (blocked PID, blocker PID, lock type, queries). Capped at `limit` (default 50); `truncated: true` when the cap cut rows. |
| `pg_list_roles` | Database roles with login/superuser/createdb flags and group memberships. Capped at `limit` (default 200); `truncated: true` when the cap cut rows. |
| `pg_table_privileges` | Who has SELECT/INSERT/UPDATE/DELETE/etc. on a table or whole schema. Capped at `limit` (default 200); `truncated: true` when the cap cut rows. |
| `pg_table_bloat` | Tables with high dead-tuple ratios - VACUUM candidates. Capped at `limit` (default 50); `truncated: true` when the cap cut rows. |
| `pg_replication_status` | Replication slots, connected replicas, current WAL position, and this server's WAL receiver (upstream status on a replica). `slots` and `replicas` are each capped at `limit` (default 200); `truncated: true` when the cap cut rows from either. |
| `pg_advisor` | Rolled-up DBA lints in one call: sequence-exhaustion candidates (each sequence, ascending or descending, against the bound it is heading for, narrowed to the owning column's range when a `smallint` or `integer` column owns it -- the pre-PG10 SERIAL case; sequences the role cannot read are counted in `_warnings`), wraparound risk for both counters (per-database and per-table `age(relfrozenxid)` against `autovacuum_freeze_max_age`, and `mxid_age(relminmxid)` against `autovacuum_multixact_freeze_max_age` -- a lock-heavy workload can exhaust multixacts while xids look healthy; `triggered_by` says which), tables without a primary key, and (configurable) public tables with RLS disabled. The "what should I be looking at?" starting point. Every capped list is capped at `limit` (default 50); `truncated: true` when the cap cut rows from any of them. |
| `pg_kill` | Cancel a running query or terminate a backend connection. Requires `ALLOW_WRITES=1`. |
| `pg_show_settings` | PostgreSQL configuration diagnostics: `pg_settings` rows (value, unit, source, sourcefile / sourceline, `pending_restart`, context, bounds, enum values), matched by an ILIKE `pattern` on the GUC name (optionally only non-default), ordered by name and capped at `limit` (default 200; `truncated: true` when the cap cut rows -- PG19 has ~420 settings, so the default alone does not show every GUC), plus `file_errors` (rejected lines from `pg_file_settings`) and `hba_errors` (rejected lines from `pg_hba_file_rules`) when non-empty. `hba_errors[].rule_number` / `file_name` are PG16+ only (absent below 16). |
| `pg_activity` | Live progress of maintenance in flight, from every `pg_stat_progress_*` view (vacuum, analyze, create_index, cluster, copy, base_backup, plus `repack` on PG19+ only -- absent below 19), with version-gated columns (`max_dead_tuple_bytes` etc. on PG17+, `delay_time` on PG18+, `mode` / `started_by` / `backup_type` on PG19+), plus a `waits` summary of sessions waiting grouped by wait event (idle and idle-in-transaction sessions, and background workers, excluded), with `pg_wait_events` descriptions on PG17+. `waits` is capped at `limit` (default 20, max 200); `truncated: true` when the cap cut rows. |
| `pg_server_stats` | Cluster-wide statistics, PG17+: `pg_stat_checkpointer` (PG18+ adds `num_done` / `slru_written`), and on PG19+ `pg_stat_lock`, `pg_stat_recovery` and `pg_stat_autovacuum_scores` (per-table autovacuum scores ordered by score, capped at `autovacuumLimit` default 25; `truncated: true` when the cap cut rows). The PG19-only keys are absent below 19 rather than empty. Requires PostgreSQL 17+. |

## Configuration

Run with no argument, the command serves MCP on stdio. `postgres-mcp --help` (or `-h`) prints usage and `postgres-mcp version` (or `--version`) prints the version; both exit without starting the server or reading the audit variables. All env vars are read from the MCP server's environment:

| Variable | Default | Purpose |
|----------|---------|---------|
| `DATABASE_URL` | (required) | PostgreSQL connection string. |
| `ALLOW_WRITES` | unset | Secondary write gate for `pg_query`, `pg_batch`, `pg_explain` ANALYZE-of-writes, and `pg_kill`. Set to `1` or `true` (case-insensitive) to lift the `BEGIN READ ONLY` wrapper on `pg_query` / `pg_explain`, let `pg_batch` run in any mode, and let `pg_kill` run. `0`, `false`, `off` or an empty value stay read-only quietly; anything else stays read-only with one warning on stderr. The role in `DATABASE_URL` is the primary control - see [Configuring access](#configuring-access). Does not affect `pg_readonly`, which is unconditional. |
| `POSTGRES_STATEMENT_TIMEOUT_MS` | `30000` | Per-statement timeout, sent as the startup GUC `statement_timeout`. An integer from 1 to 2147483647; a fractional value (pg's `parseInt` would read `0.5` as 0, no timeout at all), or one below 1 or above 2147483647 (which makes every connect fail), warns on stderr and falls back to the default. |
| `POSTGRES_LOCK_TIMEOUT_MS` | unset (server default) | Optional startup GUC `lock_timeout` in ms: an integer from 0 (disabled) to 2147483647. Unset leaves the server default; a set-but-unusable value warns on stderr and also leaves the server default. |
| `POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS` | unset (server default) | Optional startup GUC `idle_in_transaction_session_timeout` in ms: an integer from 0 (disabled) to 2147483647. Unset leaves the server default; a set-but-unusable value warns on stderr and also leaves the server default. |
| `POSTGRES_CONNECTION_TIMEOUT_MS` | `10000` | TCP connect timeout. Without this, a dead host hangs until the OS gives up (~2 minutes). An empty, non-numeric, zero or negative value warns and falls back to the default; a value above `2147483647`, the largest delay Node's timers accept, warns and is capped at `2147483647`. |
| `POSTGRES_MAX_ROWS` | `1000` | Cap on rows returned by `pg_query`, `pg_readonly` and each statement of `pg_batch` (a per-call `max_rows` may only lower it). A fraction is rounded down; a value that is empty, non-numeric or below 1 after rounding warns on stderr and falls back to the default. |
| `POSTGRES_MAX_RESULT_BYTES` | `16777216` (16 MiB) | Most bytes one statement's result may send to this process. Over it the call **fails** (it is not truncated), the transaction rolls back and the connection closes. Counted on the socket, so it also bounds `... RETURNING`, `EXPLAIN`, `SHOW` and very wide rows. The count includes the cursor wrapper's own protocol traffic (`SAVEPOINT`/`DECLARE`/`FETCH`/`CLOSE`), a few KB past the row bytes, so size a very tight cap with that allowance. At most `2147483647` (2 GiB); a larger value warns and falls back to the default. |
| `POSTGRES_QUERY_DEADLINE_MS` | statement timeout + `5000`, at most `2147483647` | Client-side limit on one SQL call. Backstop for a statement that outlives `statement_timeout`, such as a function catching `query_canceled`: the backend is terminated from a separate connection and the call fails. At most `2147483647`, the largest delay Node's timers accept; a larger value warns and falls back to the default. |
| `POSTGRES_POOL_MAX` | `5` | Max pool connections. Set to `1` for single-threaded backends (pglite-socket, PgBouncer transaction mode). A fraction is rounded down; a value that is empty, non-numeric or below 1 after rounding warns on stderr and falls back to the default. After every SQL call the connection runs `DISCARD ALL`, so prepared statements, advisory locks, temp tables and session settings do not carry over. Behind PgBouncer in transaction mode that can reach a different backend; set `server_reset_query = DISCARD ALL` and `server_reset_query_always = 1` there (reasoned from PgBouncer's documentation, not tested). |
| `POSTGRES_SSL_REJECT_UNAUTHORIZED` | unset | Set to `false` (or `0`; case-insensitive) to skip TLS cert verification (for managed DBs using private-CA certs). Connection is still encrypted. When set to a recognized value (`0`/`false`/`1`/`true`) it takes precedence over the SSL query parameters in `DATABASE_URL` (`sslmode`, `ssl`, `sslrootcert`, `sslcert`, `sslkey`, `sslnegotiation`, `uselibpqcompat`): those parameters are stripped from the URL passed to pg, and the override is warned about once on stderr. Unset or unrecognized leaves `DATABASE_URL` untouched. |
| `POSTGRES_APPLICATION_NAME` | `postgres-mcp` | Value reported in `pg_stat_activity.application_name`, so agent traffic is identifiable to whoever is watching the database. An `application_name` in `DATABASE_URL` takes precedence over this. |
| `POSTGRES_AUDIT_LOG` | unset (off) | `1`, `true` or `stderr` turns on the audit log, one JSON line per audited statement, written to stderr unless `POSTGRES_AUDIT_LOG_FILE` is also set. `0`, `false` or `off` is the explicit off. Case-insensitive. Any other value stops the server at startup, including an empty or whitespace-only one. See [Audit logging](#audit-logging). |
| `POSTGRES_AUDIT_LOG_FILE` | unset | Append the audit lines to this file instead of stderr. Setting it alone turns auditing on. The server refuses to start if the value is empty, if the file cannot be opened, or if `POSTGRES_AUDIT_LOG` is explicitly off. |
| `POSTGRES_AUDIT_REDACT` | unset (off) | `1` or `true` logs each statement's first keyword plus a SHA-256 of its text instead of the SQL. `0`, `false` or `off` is the explicit off: full SQL is logged. Does not turn auditing on by itself. Any other value stops the server at startup, including an empty or whitespace-only one, even with auditing off. |
| `POSTGRES_MCP_RUNTIME` | `auto` | Which JS runtime executes the server: `auto` (the newest [oam](https://oamjs.org) at 0.29.0 or newer, else Node), `oam` (the same, but exit with an error instead of falling back to Node), `node` (always Node -- launched with `oam run`, it hands off to Node on `PATH`; refused when `POSTGRES_MCP_SANDBOX` is on). Case-insensitive; any other value behaves like `auto`. See [Runtime](#runtime). |
| `OAM_BIN` | unset | Path to an `oam` binary to use in preference to discovery, when it is 0.29.0 or newer. If it does not exist, is older, or will not run, the launcher says so on stderr and carries on with discovery. |
| `POSTGRES_REQUIRE_APPROVAL` | unset (off) | `1` or `true` marks the four state-changing tools (`pg_query`, `pg_batch`, `pg_explain`, `pg_kill`) with `_meta["anthropic/requiresUserInteraction"] = true` in `tools/list`, so a client that honors the key prompts even when an allow-rule matches. `0`, `false`, `off` or an empty value leave it off quietly; any other value leaves it off with one warning on stderr. Case-insensitive. Passed through the sandbox. See [Per-tool gating in the host](#per-tool-gating-in-the-host). |
| `POSTGRES_MCP_SANDBOX` | unset (off) | `1` or `true` runs the server under oam's `--permission` sandbox: filesystem and child processes denied, and TCP connections limited to the one host and port the pg driver connects to -- from `DATABASE_URL` (its `host=` and `port=` parameters win), else `PGHOST`/`PGPORT`, else `localhost:5432`, the driver's own order. `0`, `false` or `off` is the explicit off. Case-insensitive. Any other value stops the launcher at startup, including an empty or whitespace-only one: that is usually an `env` entry such as `"POSTGRES_MCP_SANDBOX": "${SANDBOX}"` whose variable is unset where your MCP client runs, and reading it as unset would run the server without the sandbox. Only a variable that is not set at all counts as unset. The sandbox never turns itself off quietly: when it cannot be applied -- `POSTGRES_MCP_RUNTIME=node`, no usable oam 0.29.0 or newer, an oam that fails to launch, or a database endpoint it cannot pin to one TCP host and port (a Unix socket, several hosts, a port outside 1-65535, a host that is not a plain DNS name or IP address, a `DATABASE_URL` that is not a readable `postgres://` URL) -- the launcher exits with a message naming the fix. With `DATABASE_URL` unset the server gets no network access at all and its tools report the missing variable. Per oam's changelog, `--permission` did not cover all of `fs` and `child_process` until 0.9.1, and the port grant was not exact until 0.15.0. oam does not gate DNS: sandboxed code can send DNS queries to any server it names (`dns.setServers`), so the sandbox limits which database the server can reach but is not an exfiltration boundary. A `--permission` or `--allow-*` flag in an inherited `NODE_OPTIONS` is removed from the sandboxed oam's environment, and that removal is the only guard: oam's list flags there add their entries to the ones the launcher passes on the command line instead of yielding to them, so one left in place would widen the grant. The file audit sink cannot open under the sandbox; use the stderr sink. Only the launcher (the package's `postgres-mcp` bin) applies the sandbox: the server started any other way -- `node dist/index.js`, `npm start`, an `oam compile` binary -- refuses to start while the variable is set to anything but an explicit off. See [Troubleshooting](#troubleshooting). |

### Supported Postgres versions

Tested on **PostgreSQL 15, 17 and 18** in the integration matrix, and on **PostgreSQL 19** (released 2026-11-19) by running the integration suite against a local 19.0. Upstream supports 15 through 19.

Works on PG13+, but note where upstream support actually sits: **PG13 and PG14 are past end of life (2025-11-13 and 2026-11-12).** PG13/14 are not exercised here and are not a compatibility target going forward. PG12 and below are further out of support and some tools rely on columns that landed in PG13 (`pg_replication_status` reading `wal_status`, `pg_top_queries` reading `*_exec_time`).

Newer server versions unlock extra fields rather than being required. Every version-dependent column is gated on `server_version_num` and simply omitted on servers that predate it, so nothing errors -- you get a slightly thinner answer. The cut points that matter:

| Server | What it adds |
|--------|--------------|
| PG16+ | `last_idx_scan` / `last_seq_scan` in the stats tools (index/table staleness rather than a bare counter), `pg_explain` `generic_plan`, `pg_show_settings` `hba_errors[].rule_number` / `file_name` (from `pg_hba_file_rules`) |
| PG17+ | `pg_explain` `memory` and `serialize`; `pg_server_stats` (`pg_stat_checkpointer`); `pg_activity` wait-event `description` from `pg_wait_events`, and the byte-based `pg_stat_progress_vacuum` counters (`max_dead_tuple_bytes` / `dead_tuple_bytes` / `num_dead_item_ids` / `indexes_total` / `indexes_processed`) replace the PG15-16 tuple columns; `tuples_skipped` in `pg_stat_progress_copy` |
| PG18+ | Generated-column form (`stored` vs `virtual`), NOT NULL constraint validity, `conenforced` / `conperiod` constraint metadata in `pg_describe_table`, `relallfrozen` freeze coverage in `pg_advisor`. `BUFFERS` is on by default with `EXPLAIN ANALYZE` server-side; `pg_server_stats` checkpointer `num_done` / `slru_written`; `delay_time` in `pg_activity` vacuum / analyze |
| PG19+ | Per-relation `stats_reset` in `pg_table_bloat`; `pg_server_stats` sections `lock` / `recovery` / `autovacuum_scores`; `pg_activity` `progress.repack` (`pg_stat_progress_repack`), vacuum `mode` / `started_by`, analyze `started_by`, base-backup `backup_type`. On PG19 `standard_conforming_strings` is always on, so the startup check's warning about it cannot fire |

If the version probe fails, the server assumes the oldest supported shape rather than emitting SQL a server might reject.

### Runtime

The published `postgres-mcp` command is a small launcher that prefers the newest [oam](https://oamjs.org) runtime it can find and falls back to Node.

**If you do not have oam, nothing changes** -- unless `POSTGRES_MCP_SANDBOX` is on, which needs oam and stops the launcher with a message when there is none. The fallback is not a re-exec: npm already started Node to run the launcher, so falling back is a plain `import()` of the server into that same process. It costs a few `existsSync` calls and no subprocess, and behaves identically to running `dist/index.js` under Node directly.

**Which oam.** Only oam 0.29.0 or newer -- the latest release -- is used. The launcher looks in the installed locations (`$OAM_INSTALL_DIR` when it is set, then `%LOCALAPPDATA%\oam\bin` and `~/.oam/bin` on Windows, `~/.oam/bin` elsewhere) and on `PATH`, asks every `oam` it finds for its version, and runs the newest; on a tie the installed copy wins. An older oam is passed over. On Windows only `oam.exe` counts; an `oam.cmd` / `oam.bat` shim is never run. The passed-over binaries and any shim are named on stderr only when no usable oam is found -- when a newer oam runs, nothing is printed about them. The fix printed then fits what was found: `oam self-update` for an oam that is too old, a check of the binary for one that would not run, and an install from [oamjs.org](https://oamjs.org) only when there was no oam at all. An `OAM_BIN` that cannot be used is always named whenever the launcher looks for an oam, even when a newer one then runs. When a host launches the command with `oam run` on oam 0.29.0 or newer, the server runs inside that oam with no second one -- except when `POSTGRES_MCP_SANDBOX` is on, which needs a freshly launched oam and exits with an error when none can be launched. A host oam older than 0.29.0 never serves the server itself: it hands off to the newest usable oam, else (without the sandbox) to Node on `PATH`, else exits with an error.

**If you do have a usable oam,** the server runs under it. Verified equivalent on both runtimes: every tool registers, queries return identical rows and `dataTypeName` values, and the error paths match. oam supplies every `node:` builtin the driver needs, including `net`, `tls`, `crypto`, and `dns` (SCRAM auth and the extended query protocol both work).

**Startup cost, measured.** windows-arm64, 1.4 MB bundle, `postgres-mcp version` (full module init), every binary warmed first, mean of 12 runs:

| path | startup |
|---|---|
| standalone binary (`oam compile`) | 298ms |
| `oam run dist/index.js` | 306ms |
| `node dist/index.js` | 358ms |
| launcher -> Node (in-process) | 370ms |
| launcher -> oam (spawn) | 409ms |

oam starts **faster** than Node here. What the launcher costs is the *spawn*: reaching oam means Node has already booted, and that hop (~100ms) is larger than oam's ~52ms advantage. So through the npm `bin`, the two land within ~40ms of each other, and `POSTGRES_MCP_RUNTIME=node` is a marginal win rather than a meaningful one. Those figures were taken with one oam on the machine: the launcher now runs `--version` on every oam binary it finds, so each extra copy adds a probe.

Either way it is a **one-time cost per MCP session**, not per tool call -- hosts spawn the server once and hold it open. If startup genuinely matters, the standalone binary avoids the launcher entirely and is the fastest option. Releases do not ship one: build it from a clone with `npm run build:binary:oam` (needs oam), which writes the executable under `bin/<platform>-<arch>/`. The binary cannot apply `POSTGRES_MCP_SANDBOX` -- that is the launcher's job -- so it refuses to start while the variable is set to anything but an explicit off.

> Earlier releases of this README reported ~650-900ms for Node and ~980-1290ms for oam, and advised opting out of oam on that basis. Those figures were measured against cold, freshly-built binaries and reflected the Windows on-access virus scanner rather than either runtime. They were wrong in both magnitude and direction. Corrected in 0.9.1.

```jsonc
{
  "mcpServers": {
    "postgres": {
      "command": "npx",
      "args": ["-y", "@yawlabs/postgres-mcp@latest"],
      "env": {
        "DATABASE_URL": "postgres://...",
        "POSTGRES_MCP_RUNTIME": "node"  // opt out of oam
      }
    }
  }
}
```

### Connecting to managed Postgres (Supabase, Neon, RDS, etc.)

Most managed databases require TLS but serve certs signed by a private CA that Node's default trust store doesn't recognize. The symptom is one of:

- `self signed certificate in certificate chain`
- `unable to get local issuer certificate`
- `unable to verify the first certificate`

To allow the connection while keeping traffic encrypted, add `POSTGRES_SSL_REJECT_UNAUTHORIZED=false` to the `env` block:

```json
"env": {
  "DATABASE_URL": "postgres://user:pass@host:5432/db?sslmode=require",
  "POSTGRES_SSL_REJECT_UNAUTHORIZED": "false"
}
```

This disables certificate chain verification only -- the TCP connection is still TLS-encrypted end-to-end. For production setups where you can install the CA, prefer putting the cert in the Node trust store (`NODE_EXTRA_CA_CERTS`) over disabling verification globally.

**Shaving a round trip on PG17+.** Postgres 17 added direct TLS negotiation, which skips the plaintext `SSLRequest` handshake before the TLS one. The bundled driver supports it, so append `sslnegotiation=direct` to your `DATABASE_URL`:

```
postgres://user:pass@host:5432/db?sslmode=require&sslnegotiation=direct
```

It is opt-in rather than a default because a PG16-or-older server will reject the connection outright, and the saving is one round trip per pooled connection -- worth it on a distant managed database, invisible on a local one.

### Connecting over Tailscale

A database that is only reachable on your tailnet needs no special mode -- `DATABASE_URL` just names a tailnet address, and postgres-mcp runs on the machine where the MCP client runs. This is the common way to point an agent at a private Postgres (a laptop, a home server, an RDS/VPC instance fronted by a subnet router) without exposing port 5432 to the internet.

**1. Make the database reachable on the tailnet.**

- On the same tailnet node as the database: `tailscale up`, and connect to the node's MagicDNS name (`db.tailXXXX.ts.net`) or its `100.x.y.z` address.
- For a database in a private VPC (RDS, a cloud VM) that has no Tailscale of its own: run a **subnet router** on a node inside the VPC (`tailscale up --advertise-routes=10.0.0.0/16`), approve the route in the admin console, and use the database's private address as the host.
- Do **not** use Tailscale Funnel for a database port. Funnel publishes to the public internet; the tailnet is the boundary here.

**2. Point `DATABASE_URL` at the tailnet host.**

```json
"env": {
  "DATABASE_URL": "postgres://mcp_reader:password@db.tailXXXX.ts.net:5432/app?sslmode=require"
}
```

MagicDNS names (`*.ts.net`) are plain ASCII DNS names, so the [oam sandbox](#runtime) accepts them as-is when `POSTGRES_MCP_SANDBOX=1` pins the connection to one host and port. The sandbox does not gate DNS, so it limits which host the server can dial, not which names it can resolve.

**3. Gate it in the tailnet ACL.** Only the devices that should run the agent need port 5432 on the database:

```jsonc
{
  "acls": [
    { "action": "accept", "src": ["tag:laptop"], "dst": ["tag:db:5432"] }
  ],
  "tagOwners": {
    "tag:db": ["autogroup:admin"],
    "tag:laptop": ["autogroup:admin"]
  }
}
```

That ACL is the network half of the boundary; the role in `DATABASE_URL` ([Configuring access](#configuring-access)) is still the database half. For diagnosing the tailnet itself (devices, ACLs, DNS), the separate [`@yawlabs/tailscale-mcp`](https://www.npmjs.com/package/@yawlabs/tailscale-mcp) server exposes the Tailscale admin API.

### Audit logging

Off by default. Turn it on in the `env` block with `POSTGRES_AUDIT_LOG=stderr`, or with `POSTGRES_AUDIT_LOG_FILE` alone:

```json
"env": {
  "DATABASE_URL": "postgres://...",
  "POSTGRES_AUDIT_LOG_FILE": "/var/log/postgres-mcp/audit.jsonl"
}
```

The server then writes one JSON line per audited statement. Two captured from PostgreSQL 17 -- a parameterized query, then a failing one:

```json
{"ts":"2026-09-12T19:26:42.587Z","tool":"pg_query","source":"user","sql":"SELECT $1::int AS n","params":1,"ms":2.827,"rows":1,"ok":true}
{"ts":"2026-09-12T19:26:42.591Z","tool":"pg_readonly","source":"user","sql":"SELECT * FROM does_not_exist_xyz","params":0,"ms":2.217,"rows":null,"ok":false,"sqlstate":"42P01"}
```

| Field | Meaning |
|-------|---------|
| `ts` | ISO 8601 time the line was written, just after the statement finished. |
| `tool` | The MCP tool that issued the statement. Absent only when the server's query functions are called outside a tool handler, e.g. when embedding it in-process. |
| `source` | `user` for SQL passed to `pg_query`, `pg_readonly`, `pg_explain` or `pg_batch` (one line for the whole script, with `params` 0). `internal` for everything else: the server's own catalog queries (one `pg_describe_table` call writes several), `pg_kill`'s signal call (the server writes that statement; the agent supplies only the pid), and every statement `pg_index_advisor` runs -- including workload SQL passed in its `statements`. Filtering on `user` does not show all agent-supplied SQL, and it does not show `pg_kill` calls: filter on `tool` for those. A kill sent as SQL (`SELECT pg_terminate_backend(...)` through a tool that takes SQL) is an ordinary `user` line under that tool's name. |
| `sql` | The statement text as sent. For `pg_explain` that is the composed statement: `EXPLAIN (COSTS ON) SELECT ...`, or `EXPLAIN (ANALYZE, BUFFERS) SELECT ...` with options. |
| `sqlKeyword`, `sqlSha256` | Replace `sql` when `POSTGRES_AUDIT_REDACT` is on: the first run of letters after any leading whitespace, comments or `(`, uppercased (`UNKNOWN` when anything else comes first), and a hex SHA-256 of the full text. **The keyword is a grouping label, not a classification of what the statement did:** a CTE that deletes logs `WITH`, `SELECT some_function()` logs `SELECT` whatever the function changed, and every `pg_explain` line logs `EXPLAIN`. |
| `params` | How many bound parameters were passed. The count, never the values. |
| `ms` | Wall-clock milliseconds for the audited step, not server execution time. A `user` line runs from the connection checkout to the statement's completion, so it includes waiting for a pooled connection, the `BEGIN`, `pg_explain`'s hypothetical-index setup, and the row-cap cursor's round trips; `internal` lines can include waiting for a pool connection or behind the same call's other catalog queries. |
| `rows` | `null` on failure. Otherwise the count postgres reported, or the rows returned when it reports none (`SET` logs `0`). A capped `SELECT` reports at most `POSTGRES_MAX_ROWS` + 1, the extra row being how truncation is detected; statements that cannot use the cursor (`EXPLAIN`, `SHOW`, `... RETURNING`) report their full count even when the response is truncated. |
| `ok` | Whether the statement ran and succeeded. `false` also covers a statement that was never sent because the call failed first -- the connection was refused, `BEGIN` failed, or `pg_explain` could not create a hypothetical index -- and the line then carries that failure's code; PostgreSQL's own log has no record of such a statement. For a `pg_query` write under `ALLOW_WRITES=1` the `COMMIT` is part of the statement's step, so a write whose commit fails (a deferred constraint, a serialization failure) reads `false` with that error's code; read-only paths always roll back. `ok` also says nothing about side effects: it means the statement returned without error, not that it was harmless or read-only. |
| `sqlstate` | Only when `ok` is `false` and the error carries a code. Usually a five-character SQLSTATE such as `42P01`, but a failed connection records a Node error code instead (`ECONNREFUSED`, `ENOTFOUND`); a connect timeout records none, and neither does a missing `DATABASE_URL`. This server's own refusals use `PGMCP_BLOCKED` (a read-only statement check; the statement was never sent), `PGMCP_RESULT_TOO_LARGE`, `PGMCP_DEADLINE`, and `PGMCP_CANCELLED` (the MCP client cancelled the request while the statement was in flight). |

**Never logged, in any mode:** bound parameter values (only their count) and error messages (only the code), since postgres quotes offending values back in its messages. Statement text is logged as written, so pass sensitive literals as `params` to `pg_query`, `pg_readonly` or `pg_explain`. `pg_batch` has no `params` either: its whole script text is logged as written. `pg_index_advisor` takes no `params`; write `$1`-style placeholders in its `statements` instead (planned with `GENERIC_PLAN`, PostgreSQL 16+).

**Values are parsed strictly.** A value outside the accepted sets in the [Configuration](#configuration) table -- `yes`, `on`, `hash` -- stops the server at startup instead of reading as off, even for `POSTGRES_AUDIT_REDACT` with auditing off. An audit control that quietly disabled itself would be worse than none. Case and surrounding whitespace are ignored. A variable that is set but empty, or only whitespace, stops the server too: that is usually an `env` entry such as `"POSTGRES_AUDIT_REDACT": "${AUDIT_REDACT}"` whose variable is unset where your MCP client runs (on Windows, variables from a bash or WSL profile do not reach a server launched via `cmd`), and reading it as unset would log full SQL. Only a variable that is not set at all counts as unset, so to leave either flag off, remove it from the `env` block or set it to `0`.

**The file sink.** `POSTGRES_AUDIT_LOG_FILE` alone turns auditing on, and it wins over `POSTGRES_AUDIT_LOG=stderr` without a warning when both are set. As with the other two variables, an empty or whitespace-only value is an error, not unset. The path must name a file in an existing directory: the file is created if missing, opened for append at startup, and held open for the life of the process. Use an absolute path; a relative one resolves against whatever directory your MCP client launches the server from. A write that fails later (full disk) never fails the query: one warning goes to stderr and later lines keep trying.

**On stderr,** audit lines are mixed with the startup banner and warnings, so skip lines that are not JSON; the file sink holds only audit lines. stdout is never used -- it is the MCP protocol channel.

**Redaction hides text, not guesses.** Identical statements hash identically, so you can still count and correlate them -- and for the same reason, anyone holding the log can confirm a guessed statement, so a short literal inside a predictable query is recoverable. Bound parameters are the safe place for sensitive values.

**Under `POSTGRES_MCP_SANDBOX`** the sandbox denies the filesystem, so the file sink cannot open and the server exits at startup (`could not be opened for append: Access to this API has been restricted`). Use `POSTGRES_AUDIT_LOG=stderr` there; all three audit variables pass through the sandbox.

**What the trail does not show.**

- **Which backend `pg_kill` signalled.** Each signal writes one line -- `tool: "pg_kill"`, `source: "internal"`, `params: 1`, and `sql` either `SELECT pg_cancel_backend($1) AS signaled` or `SELECT pg_terminate_backend($1) AS signaled` -- but the pid is a bound parameter, so only its count is logged (PostgreSQL's own log can record the value; see the end of this section). If the target was one of this server's own statements and the signal took effect, that statement writes its own `ok: false` line (normally `sqlstate` `57014` for a cancel and `57P01` for a terminate), and `ts` is all that pairs the two. Measured against local servers over loopback TCP, the target's line usually carried the same millisecond as the `pg_kill` line or the next, and terminating a CPU-bound target took up to a few hundred milliseconds; a target that is slow to reach an interrupt check can take longer still. The target's line is normally the later of the two, occasionally the earlier. Treat closeness as evidence, not proof: a statement timeout writes `57014` too. Under `POSTGRES_AUDIT_REDACT` both modes read `sqlKeyword` `SELECT`, so tell a cancel from a terminate by hashing the two texts above -- the exact text with no trailing newline, single-quoted in a shell so that `$1` survives.
- **Whether a `pg_kill` signal took effect.** `ok` describes `pg_kill`'s own statement, and the `signaled` value it returned is not logged. `ok: true` covers a signal that landed, a pid that is not a backend (postgres answers `false`), and a cancel that changed nothing: postgres answers `true` once the signal is sent, not once it has taken effect, and a session that is idle in a transaction, for one, ignores it. `ok: false` with `42501` is a refusal: the role may not signal that backend. `ok: false` with `57014` or `57P01` on the `pg_kill` line itself means `pg_kill`'s own statement was cancelled or terminated, as happens when the pid names the connection `pg_kill` is running on; after such a terminate that backend is gone, even though the line reads `ok: false`. A call refused for want of `ALLOW_WRITES=1` sends nothing and writes nothing.
- The scaffolding around agent SQL (`BEGIN READ ONLY`, the `pg_backend_pid()` lookup, the row-cap savepoint and cursor, the closing `COMMIT` / `ROLLBACK`, the `DISCARD ALL` session reset), the `pg_type` lookup behind `dataTypeName`, and the `hypopg_create_index` / `hypopg_reset` calls behind `pg_explain`'s `hypothetical_indexes`. None of these gets a line of its own. A `BEGIN`, a savepoint or a `hypopg_create_index` that fails does show, on the statement's own `ok: false` line (see `ok` above), because the statement is never sent, and so does a `pg_query` write's failing `COMMIT`; a `pg_type` lookup that fails does not, because the statement already ran and the lookup only decorates its result. `pg_index_advisor` is the exception: everything it sends is logged, including its transaction control and the `EXPLAIN` of each workload statement. The server-version probe some tools run first, `SELECT current_setting('server_version_num') AS v`, is an ordinary `internal` line: once per successful reading, which is then cached for the life of the process (calls that race the first reading share it), and on every probing call while the server is unreachable, since a failure is not cached.
- The statement a call never got as far as composing. Every tool records a refused connection as the `ok: false` line of the first statement it was about to send, under its own `tool`, with `sqlstate` holding the Node error code or absent for a connect timeout: the agent's SQL for `pg_query` and `pg_readonly`; for `pg_explain` the `EXPLAIN` itself, unless a version-floored option (`settings`, `wal`, `generic_plan`, `memory`, `serialize`, `buffers` without `analyze`) or `hypothetical_indexes` was passed, when the line is the version probe's or the HypoPG check's and the `EXPLAIN`, composed only after them, is not on it; the signal statement for `pg_kill`; and the version probe or the first catalog query for the rest, including the tools that share one connection across several queries (`pg_describe_table`, `pg_health`, `pg_advisor`, `pg_replication_status`, `pg_seq_scan_tables`, `pg_unused_indexes`, `pg_io_stats`, `pg_show_settings`, `pg_activity`, `pg_server_stats`), whose first query is the one that checks the connection out.

PostgreSQL's own logging is the complete server-side record: `log_statement = 'all'` records every statement that reaches execution, and `log_min_error_statement`, at its default `error`, adds statements that fail earlier. It also records exactly what this trail keeps out -- bound parameter values and full error messages.

## Troubleshooting

**`DATABASE_URL is not set`** - Your MCP client is launching the server without the env var. On Windows especially, env vars set in bash / PowerShell profiles are not inherited by MCP servers launched via `cmd`. Put `DATABASE_URL` directly in the `env` block of `.mcp.json`.

**`password authentication failed`** - Check the username, password, and that the user has `CONNECT` privilege on the database. URL-encode special characters in the password (`@` → `%40`, `#` → `%23`, `/` → `%2F`).

**`SASL: SCRAM-SERVER-FIRST-MESSAGE: client password must be a string`** - The password in your connection string is empty or became `null` after URL decoding. Re-check your connection string.

**`canceling statement due to statement timeout`** - A single query exceeded `POSTGRES_STATEMENT_TIMEOUT_MS` (default 30s). Increase it, narrow the query with `WHERE`, or add an index. This is working as designed -- the timeout exists so a runaway query cannot hang the agent.

**`Blocked in read-only mode: ...`** - The statement or function is refused on read-only paths ([list](#per-tool-gating-in-the-host)). Rewrite it as a plain read; put settings on the role (`ALTER ROLE ... SET ...`) or in `DATABASE_URL`, since session state does not carry between calls. On `pg_index_advisor`, a blocked row read from `pg_stat_statements` is skipped with a `_warnings` entry and the call still succeeds -- you cannot rewrite a row the database recorded, so no action is needed.

**`Result exceeded POSTGRES_MAX_RESULT_BYTES`** - Select fewer or narrower columns, add a `LIMIT`, or raise the variable.

**`Query exceeded the ... client-side deadline`** - The statement outlived `POSTGRES_STATEMENT_TIMEOUT_MS` by the grace period. Narrow it, or raise that and `POSTGRES_QUERY_DEADLINE_MS`.

**`... cannot run inside a transaction block (code: 25001) -- this server runs every statement inside a transaction block ...`** - Every tool that runs one statement of your SQL, `pg_query` included, wraps it in a transaction, with or without `ALLOW_WRITES=1`, and PostgreSQL refuses `VACUUM`, `CREATE INDEX CONCURRENTLY`, `REINDEX CONCURRENTLY`, `CREATE DATABASE` and `ALTER SYSTEM` there (SQLSTATE 25001). `pg_batch` with `mode: "autocommit"` is the exception: it runs each statement outside a transaction block, so those statements work there (with `ALLOW_WRITES=1`). On read-only paths `VACUUM` is refused before it is sent, with a `Blocked in read-only mode` message that says the same, and PostgreSQL refuses `CREATE` / `DROP INDEX CONCURRENTLY`, `DETACH PARTITION CONCURRENTLY` and `CREATE` / `DROP DATABASE` or `TABLESPACE` as writes first, which the server reports as `Blocked by read-only mode, but ALLOW_WRITES=1 would not help` rather than `Write blocked`. Run those with `pg_batch` in `mode: "autocommit"` (which runs each statement outside a transaction block, with `ALLOW_WRITES=1`), or with `psql` or a migration tool -- including the `create_statement_concurrently` that `pg_index_advisor` returns.

**`Write blocked: this server is in read-only mode`** - You asked the agent to write via `pg_query` but `ALLOW_WRITES` is not set. Either add `ALLOW_WRITES=1` to the `env` block of `.mcp.json` and restart your MCP client (dev/test DBs), or - cleaner for production - use a role with `INSERT/UPDATE/DELETE` grants in `DATABASE_URL` and keep `ALLOW_WRITES` unset. See [Configuring access](#configuring-access). Note that `pg_readonly` always rejects writes; if you want writes, the call has to go through `pg_query` or `pg_batch`.

**`Error: [postgres-mcp] POSTGRES_AUDIT_...` or `Error: [postgres-mcp] audit log file ... could not be opened for append` at startup** - An audit variable is misconfigured, and the server exits with a stack trace rather than guess. The `Error:` line says which case you hit: an unrecognized value (it lists the accepted ones), a variable that is set but empty (usually an unexpanded variable in the MCP config -- remove it from the `env` block, or give it a real value: `0` or `1` for the two flags, a path for the file), a file set while `POSTGRES_AUDIT_LOG` is off, or the OS error from opening the file -- `ENOENT` usually means its directory does not exist, and `Access to this API has been restricted` means `POSTGRES_MCP_SANDBOX=1`. See [Audit logging](#audit-logging).

**`postgres-mcp: POSTGRES_MCP_SANDBOX=... refusing to start without the sandbox`** - The sandbox was requested but cannot be applied, so the launcher stops rather than run the server without it. The first line names the case and the last line the fix: `POSTGRES_MCP_RUNTIME=node` (Node has no `--permission`); no usable oam 0.29.0 or newer (the indented lines list what was found and why each was passed over); an oam that failed to launch; or a database endpoint that cannot be pinned -- a Unix socket (oam can dial one, but the sandbox only grants a TCP host and port; connect over TCP, or unset `POSTGRES_MCP_SANDBOX`), several hosts, a port outside 1-65535, a host with whitespace or non-ASCII characters (use its `xn--` form), or a `DATABASE_URL` that is not a readable `postgres://` URL. `DATABASE_URL` itself is never printed. **`postgres-mcp: POSTGRES_MCP_SANDBOX="..." is not a recognized value`** means the value is wrong: `1` or `true` turns the sandbox on, `0`, `false` or `off` turns it off. **`postgres-mcp: POSTGRES_MCP_SANDBOX=... is set, but the server was started without its launcher`** means `dist/index.js` (or a compiled binary) was run directly, with nothing in front of it to apply the sandbox: start it through the package's bin, or unset the variable to run unsandboxed.

**Connection pool exhaustion with PgBouncer transaction mode or pglite-socket** - These backends don't support concurrent queries on a single connection. Set `POSTGRES_POOL_MAX=1` in the env block.

**First query is slow, subsequent queries are fast** - Expected. The pg driver lazily establishes the first connection; subsequent queries reuse the pool.

**`pg_server_stats` says `requires PostgreSQL 17 or newer`** - `pg_stat_checkpointer` (and the PG19 views `pg_stat_lock`, `pg_stat_recovery`, `pg_stat_autovacuum_scores`) do not exist before 17; there is nothing to install. Use the checkpointer columns still in `pg_stat_bgwriter` on older servers, and `pg_activity` / `pg_health` for the rest. If the message says the version could not be determined, the probe failed -- retry once before concluding the server is too old.

**`pg_server_stats` / `pg_activity` return fewer keys than the docs list** - That is the version gate: `lock`, `recovery`, `autovacuum_scores` and `progress.repack` are ABSENT below PostgreSQL 19, `description` in `waits` and the byte-based vacuum counters below 17, `delay_time` below 18. Check `server_version_num` in the response to confirm.

**`POSTGRES_REQUIRE_APPROVAL=yes is not 1 or true, so it is NOT enabled`** - The forced-approval opt-in only turns on for `1` or `true` (trimmed, any case). `0`, `false`, `off` and empty stay off quietly; any other value leaves it off with this one line on stderr rather than reading as on.

## Development

Run the integration suite against a real Postgres (`npm test` runs the unit files, and the integration files too when `POSTGRES_MCP_INTEGRATION=1` and `DATABASE_URL` are set):

```bash
DATABASE_URL='postgres://user:pass@host:5432/db' POSTGRES_MCP_INTEGRATION=1 npm run test:integration
```

The integration suite assumes a disposable database -- it creates and drops a `test_fixture` schema. Don't point it at anything you care about. Connect as the `postgres` superuser, and run one suite at a time per cluster: the fixtures also create and drop roles, a foreign server and a `postgres_mcp_other` database under fixed names, so two overlapping runs destroy each other's objects.

To run the `POSTGRES_MCP_SANDBOX` path against a real oam as well -- a handshake and `select 1` through the launcher under `--permission`, then a dial to the port next to the pinned one, which must be refused with `ERR_ACCESS_DENIED` -- set `OAM_BIN` beside `DATABASE_URL`. That file is skipped unless both are set, and it never writes:

```bash
OAM_BIN=/path/to/oam DATABASE_URL='postgres://user:pass@host:5432/db' npm run test:integration
```

To also run the destructive tests (REVOKE / restricted-role path), add `POSTGRES_MCP_DESTRUCTIVE_TESTS=1`. Only safe on a disposable cluster:

```bash
DATABASE_URL='postgres://user:pass@host:5432/db' POSTGRES_MCP_INTEGRATION=1 POSTGRES_MCP_DESTRUCTIVE_TESTS=1 npm run test:integration
```

### Windows: integration tests via WSL2

Native Postgres on Windows ARM64 is fragile (UCRT runtime gaps, missing ARM64 builds). The reliable path is a disposable Ubuntu under WSL2 with the integration suite running inside WSL (WSL2's NAT blocks the Windows host from reaching :5432, so don't try to run the tests from PowerShell):

```powershell
wsl --install -d Ubuntu --no-launch
# reboot, then:
wsl -d Ubuntu -u root bash -c "apt-get update && apt-get install -y nodejs npm rsync"
wsl -d Ubuntu -u root bash /mnt/c/path/to/postgres-mcp/scripts/wsl-pg-setup.sh
wsl -d Ubuntu -u root bash /mnt/c/path/to/postgres-mcp/scripts/wsl-test-matrix.sh
```

`wsl-pg-setup.sh` installs PG15, PG17 and PG18 from the PGDG apt repo (ports are auto-assigned by `pg_createcluster` -- typically 17 on 5432, 18 on 5433, 15 on 5434), sets the `postgres` password to `postgres`, and creates `postgres_mcp_test` in each. The clusters listen on localhost only; `WSL_PG_LISTEN_ALL=1` opens them to every interface with password auth from anywhere (dev only, and turning it off later does not undo it on a cluster already set up). `wsl-test-matrix.sh` rsyncs the working tree into `/root/postgres-mcp`, runs `npm ci` once, and runs the integration suite against every cluster found via `pg_lsclusters`. It fails when a cluster is not online, when PG15, PG17 or PG18 has no cluster (`MATRIX_EXPECTED_MAJORS` overrides that list), or when the rsync fails, rather than pass having tested less.

**Running these from Git Bash instead of PowerShell?** Prefix both script invocations with `MSYS_NO_PATHCONV=1`. Git Bash rewrites the `/mnt/c/...` argument before `wsl.exe` sees it, so the script arrives as `C:/Users/<you>/scoop/apps/git/<ver>/mnt/c/...` and bash exits with "No such file or directory" having run nothing. Also avoid piping either script into `tail`/`head` -- the pipeline's exit status is the last command's, so a failing matrix reports success.

Tear down when finished: `wsl --unregister Ubuntu`.

## License

MIT © 2026 YawLabs

[![Follow @YawLabs on X](https://img.shields.io/badge/follow-%40YawLabs-000000?logo=x&logoColor=white)](https://x.com/YawLabs)
