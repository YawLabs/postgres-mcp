import { z } from "zod";
import { getServerVersionNum, PG16, withSharedClient } from "../api.js";
import { warningsField } from "./output.js";

/**
 * Row shape of the `pg_settings` query below. A type alias, not an interface:
 * `withSharedClient`'s runner is generic over `pg.QueryResultRow`, which
 * carries an index signature, and interfaces get no implicit one. (Same reason
 * as IoRow in io.ts and StatsResetRow in stats.ts.)
 *
 * The nullable columns mirror the catalog's own semantics rather than a
 * convenience cast:
 *   - `unit` is NULL for unitless settings (booleans, enums, strings).
 *   - `sourcefile` / `sourceline` are NULL whenever the value did NOT come
 *     from a configuration file -- `source` says which of default /
 *     environment variable / command line / database-role override / session
 *     it was instead.
 *   - `min_val` / `max_val` are NULL for types with no numeric bounds (bool,
 *     enum, string); `enumvals` is NULL for everything that is not an enum.
 */
type SettingRow = {
  name: string;
  setting: string;
  unit: string | null;
  category: string;
  short_desc: string;
  context: string;
  vartype: string;
  source: string;
  sourcefile: string | null;
  sourceline: number | null;
  pending_restart: boolean;
  boot_val: string;
  reset_val: string;
  min_val: string | null;
  max_val: string | null;
  enumvals: string[] | null;
};

/**
 * Row shape of the `pg_file_settings` error query. Every column is nullable
 * in the catalog; in practice a rejected line always carries `sourcefile`,
 * `error`, and usually a line number, but naming the types the catalog
 * declares keeps the schema honest without a COALESCE that would invent
 * placeholders.
 */
type FileErrorRow = {
  sourcefile: string | null;
  sourceline: number | null;
  name: string | null;
  setting: string | null;
  applied: boolean | null;
  error: string | null;
};

/** Row shape of the `pg_hba_file_rules` error query (same nullable note as FileErrorRow). */
type HbaErrorRow = {
  rule_number: number | null;
  file_name: string | null;
  line_number: number | null;
  type: string | null;
  database: string[] | null;
  user_name: string[] | null;
  address: string | null;
  auth_method: string | null;
  error: string | null;
};

/** Schema counterpart of {@link SettingRow}. */
const settingRowOutput = z.object({
  name: z.string().describe("The GUC name, matched case-insensitively by `pattern`."),
  setting: z.string().describe("Current value, always as text (postgres formats it; booleans read 'on' / 'off')."),
  unit: z.string().nullable().describe("Unit of `setting` (ms, s, kB, 8kB, ...). Null for unitless settings."),
  category: z.string().describe("PostgreSQL's own grouping, e.g. 'Connections and Authentication'."),
  short_desc: z.string().describe("The one-line description the server ships for this GUC."),
  context: z
    .string()
    .describe(
      "Where a change can take effect: internal | postmaster (needs a restart) | sighup | superuser | " +
        "user -- the last two are changeable per session with SET.",
    ),
  vartype: z.string().describe("bool | integer | real | string | enum."),
  source: z
    .string()
    .describe(
      "Where the CURRENT value came from: default, configuration file, environment variable, " +
        "command line, database/role override, session, client, override, etc.",
    ),
  sourcefile: z.string().nullable().describe("File the value came from, when `source` is the configuration file."),
  sourceline: z.number().nullable().describe("Line within `sourcefile`, when the value came from a file."),
  pending_restart: z
    .boolean()
    .describe(
      "True when the value differs from what the running server uses -- the file was edited but " +
        "the server has not been restarted (or reloaded, for sighup settings).",
    ),
  boot_val: z.string().describe("Value the server compiled / initialized with, before config was read."),
  reset_val: z.string().describe("Value `RESET` would restore in this session."),
  min_val: z
    .string()
    .nullable()
    .describe("Smallest allowed value, for numeric types. Null when unbounded or non-numeric."),
  max_val: z
    .string()
    .nullable()
    .describe("Largest allowed value, for numeric types. Null when unbounded or non-numeric."),
  enumvals: z.array(z.string()).nullable().describe("Allowed values for an enum GUC. Null for every other vartype."),
});

/** Schema counterpart of {@link FileErrorRow}. */
const fileErrorRowOutput = z.object({
  sourcefile: z.string().nullable().describe("File the rejected line lives in."),
  sourceline: z.number().nullable().describe("Line number of the rejected line."),
  name: z.string().nullable().describe("GUC the line tried to set, when it parsed that far."),
  setting: z.string().nullable().describe("Value the line tried to assign."),
  applied: z.boolean().nullable().describe("False for a rejected line -- the setting was NOT applied from it."),
  error: z.string().nullable().describe("Postgres's own reason for rejecting the line."),
});

/**
 * Schema counterpart of {@link HbaErrorRow}. `rule_number` and `file_name`
 * are OPTIONAL because pg_hba_file_rules gained them in PostgreSQL 16 (release
 * notes: "Allow include files in pg_hba.conf ... now display the file name"
 * and "Add rule and map numbers to ... pg_hba_file_rules"); naming them on
 * PG15 is a 42703 that fails the whole hba sub-query. Absent below 16 rather
 * than null -- PG15 cannot report them at all.
 */
const hbaErrorRowOutput = z.object({
  rule_number: z
    .number()
    .nullable()
    .optional()
    .describe("PostgreSQL 16+ only, absent below that. Position of the rule."),
  file_name: z
    .string()
    .nullable()
    .optional()
    .describe("PostgreSQL 16+ only, absent below that. Which hba file the line came from."),
  line_number: z.number().nullable().describe("Line number of this rule (within `file_name` on PG16+)."),
  type: z.string().nullable().describe("local | host | hostssl | hostnossl | hostgssenc | hostnogssenc."),
  database: z.array(z.string()).nullable().describe("Databases the rule matches."),
  user_name: z.array(z.string()).nullable().describe("Roles the rule matches."),
  address: z.string().nullable().describe("Client address / netmask / CIDR the rule matches, for non-local types."),
  auth_method: z.string().nullable().describe("Authentication method the line named (trust, scram-sha-256, ...)."),
  error: z.string().nullable().describe("Postgres's own reason for rejecting the line."),
});

export const settingsTools = [
  {
    name: "pg_show_settings",
    description:
      "PostgreSQL configuration and configuration-file diagnostics, read from `pg_settings`, " +
      "`pg_file_settings`, and `pg_hba_file_rules`. Each row of `settings` reports a GUC's current " +
      "`setting` with its `unit`, `source` (where the value came from: default, configuration " +
      "file, environment variable, command line, database/role override, session, ...) plus " +
      "`sourcefile` / `sourceline` when it came from a file, `pending_restart` (true means the " +
      "file was edited but the server is still running the old value -- a restart, or reload for " +
      "sighup settings, is what makes it take effect), `context`, `vartype`, `boot_val` / " +
      "`reset_val`, `min_val` / `max_val`, and `enumvals`. `file_errors` lists lines in " +
      "postgresql.conf (and any other file the server reads) that were REJECTED, with postgres's " +
      "own error text -- a rejected line is silently not applied, so this is the only way to " +
      "notice it. `hba_errors` does the same for pg_hba.conf, where a bad line can lock clients " +
      "out entirely. `pattern` is a case-insensitive SQL LIKE (ILIKE) pattern on the setting name, " +
      "with `%` matching every setting. Rows are ordered by name and capped at `limit` (default 200); " +
      "when the cap cut rows, `truncated: true` is set -- raise `limit` or narrow `pattern`. " +
      "`hba_errors[].rule_number` and `file_name` are PostgreSQL 16+ " +
      "only (absent below 16, never null). These catalogs exist on every supported server version; a " +
      "sub-query that fails (pg_hba_file_rules is permission-gated on some deployments) appends to " +
      "`_warnings` and the rest of the response still returns.",
    annotations: {
      title: "Show server settings (GUCs)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      pattern: z
        .string()
        .min(1)
        .default("%")
        .describe(
          "SQL LIKE pattern matched case-insensitively (ILIKE) against `pg_settings.name`, with " +
            "`%` as the wildcard. Default '%' = every setting. Note `_` is also a LIKE wildcard " +
            "(one character) -- use `\\_` for a literal underscore.",
        ),
      onlyNonDefault: z
        .boolean()
        .default(false)
        .describe(
          "If true, exclude settings whose `source` is 'default', i.e. return only settings " +
            "something actually configured. Default false -- all settings.",
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .default(200)
        .describe("Max settings rows to return (default 200, max 1000), ordered by name."),
    }),
    // `file_errors` and `hba_errors` are `.optional()`, NEVER nullable: the
    // handler spreads each in only when the sub-query returned rows, so an
    // absent key means "no rejected lines" (or a failed fetch, noted in
    // _warnings) and a caller never has to distinguish a null from an empty
    // list. The rows themselves keep their catalog nullability.
    outputSchema: z.object({
      settings: z
        .array(settingRowOutput)
        .describe(
          "Matching GUCs, ordered by name. Empty (`[]`) both when nothing matched and when the " +
            "settings fetch itself failed -- check `_warnings` for the latter.",
        ),
      truncated: z
        .boolean()
        .optional()
        .describe(
          "Present and true only when the `limit` cap cut rows from `settings` -- raise `limit` or " +
            "narrow `pattern` to see the rest.",
        ),
      file_errors: z
        .array(fileErrorRowOutput)
        .optional()
        .describe(
          "Rejected lines from postgresql.conf and the other files the server reads " +
            "(`pg_file_settings` rows with a non-null error). Absent when there are none.",
        ),
      hba_errors: z
        .array(hbaErrorRowOutput)
        .optional()
        .describe(
          "Rejected lines from pg_hba.conf (`pg_hba_file_rules` rows with a non-null error). " +
            "Absent when there are none or when the fetch was refused.",
        ),
      _warnings: warningsField,
    }),
    handler: async (input: unknown) => {
      // Zod defaults re-applied for direct (non-MCP) callers, which bypass the
      // schema -- matches the precedent in pg_explain / pg_table_bloat. `limit`
      // is the load-bearing one: undefined bound into `LIMIT $2` errors at bind
      // time rather than defaulting, and an un-defaulted `pattern` would bind
      // NULL into ILIKE $1, matching nothing.
      const {
        pattern = "%",
        onlyNonDefault = false,
        limit = 200,
      } = input as {
        pattern?: string;
        onlyNonDefault?: boolean;
        limit?: number;
      };

      // Built as a fragment rather than a second statement: the filter is one
      // extra predicate on the same scan. `source <> 'default'` is NULL-safe
      // here because pg_settings.source is NOT NULL on every supported server.
      const nonDefaultFilter = onlyNonDefault ? "AND source <> 'default'" : "";

      // Probed BEFORE withSharedClient for the reason pg_io_stats / pg_advisor
      // give: the probe runs on its own pooled connection, so holding the
      // shared client across it would put this call at two concurrent
      // connections. pg_hba_file_rules gained rule_number / file_name in
      // PostgreSQL 16 (confirmed in the PG16 release notes and by running this
      // tool against a live PG15), so naming them there is a 42703 that loses
      // the whole hba section. 0 (probe failed) picks the pre-16 shape, the
      // "assume oldest" contract.
      const serverVersion = await getServerVersionNum();
      const hbaHasRuleColumns = serverVersion >= PG16;
      const hbaRuleCols = hbaHasRuleColumns
        ? `rule_number,
               file_name,`
        : "";
      const hbaOrderBy = hbaHasRuleColumns ? "rule_number" : "line_number";

      // 3-way catalog fanout on one shared connection -- see
      // api.ts:withSharedClient.
      return withSharedClient(async (run) => {
        const [settingsRes, fileRes, hbaRes] = await Promise.all([
          run<SettingRow>(
            // ILIKE, not LIKE: GUC names lowercase anyway, but a pattern like
            // 'WORK_MEM%' from a caller should still match. `min_val` / `max_val`
            // / `enumvals` are text / text[] as postgres renders them and are
            // passed straight through -- node-pg parses text[] into a JS array.
            `SELECT
               name,
               setting,
               unit,
               category,
               short_desc,
               context,
               vartype,
               source,
               sourcefile,
               sourceline,
               pending_restart,
               boot_val,
               reset_val,
               min_val,
               max_val,
               enumvals
             FROM pg_catalog.pg_settings
             WHERE name ILIKE $1
               ${nonDefaultFilter}
             ORDER BY name
             LIMIT $2`,
            // Fetch one past the cap so truncation is MEASURED, not guessed
            // from `rows.length === limit` (a result that happens to end on the
            // boundary would otherwise claim truncated: true).
            [pattern, limit + 1],
          ),
          run<FileErrorRow>(
            // `applied` is selected so a caller can see it is FALSE on every
            // returned row rather than taking this tool's word for it. Only
            // error rows are returned: a clean file yields an empty array, which
            // the handler does not emit a key for.
            `SELECT
               sourcefile,
               sourceline,
               name,
               setting,
               applied,
               error
             FROM pg_catalog.pg_file_settings
             WHERE error IS NOT NULL
             ORDER BY sourcefile, sourceline`,
          ),
          run<HbaErrorRow>(
            // No WHERE on the rule's own validity beyond `error IS NOT NULL`.
            // `database` / `user_name` are text[] and arrive as JS arrays.
            // rule_number / file_name are PG16+ only -- see hbaRuleCols above.
            `SELECT
               ${hbaRuleCols}
               line_number,
               type,
               database,
               user_name,
               address,
               auth_method,
               error
             FROM pg_catalog.pg_hba_file_rules
             WHERE error IS NOT NULL
             ORDER BY ${hbaOrderBy}`,
          ),
        ]);

        // Partial-failure surfacing matches pg_health / pg_io_stats: collect
        // failed sub-queries in a top-level _warnings array and return the
        // readable portion. Each check is an independent `if`, never an early
        // return -- pg_hba_file_rules in particular is permission-gated on some
        // managed providers and on older servers / restricted roles can be
        // refused outright, while the settings themselves remain readable.
        const warnings: string[] = [];
        if (!settingsRes.ok) warnings.push(`settings fetch failed: ${settingsRes.error}`);
        if (!fileRes.ok) warnings.push(`file_settings fetch failed: ${fileRes.error}`);
        if (!hbaRes.ok) warnings.push(`pg_hba_file_rules fetch failed: ${hbaRes.error}`);

        // `settings` degrades to [], not null: it is a required array in the
        // output schema, and the _warnings entry above is what tells the caller
        // an empty list means "fetch failed" rather than "nothing matched".
        // The query asked for limit + 1 rows; a longer answer means the cap bit.
        const fetched = settingsRes.ok ? (settingsRes.data ?? []) : [];
        const truncated = fetched.length > limit;
        const settings = truncated ? fetched.slice(0, limit) : fetched;
        const fileErrors = fileRes.ok ? (fileRes.data ?? []) : [];
        const hbaErrors = hbaRes.ok ? (hbaRes.data ?? []) : [];

        return {
          ok: true,
          data: {
            settings,
            // Spread in only when true, so the key's ABSENCE is the "complete
            // list" signal -- same convention as _warnings below and the
            // PG18-only keys in pg_io_stats.
            ...(truncated ? { truncated: true } : {}),
            // Spread in only when non-empty, so the key's ABSENCE is the
            // "no rejected lines" signal -- same convention as _warnings below
            // and the PG18-only keys in pg_io_stats.
            ...(fileErrors.length > 0 ? { file_errors: fileErrors } : {}),
            ...(hbaErrors.length > 0 ? { hba_errors: hbaErrors } : {}),
            ...(warnings.length > 0 ? { _warnings: warnings } : {}),
          },
        };
      });
    },
  },
] as const;
