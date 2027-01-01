/**
 * Opt-in forced client-side approval: `POSTGRES_REQUIRE_APPROVAL=1` marks the
 * tools that change state as `_meta["anthropic/requiresUserInteraction"] = true`
 * in `tools/list`, so a client that honors the key prompts even when an
 * allow-rule matches (and denies in a never-prompt mode).
 *
 * OPT-IN, and deliberately so: defaulting it on would break every unattended
 * agent that upgrades, on the exact tools whose failure is most disruptive.
 * The set is the README's "Always prompt" class -- the tools whose
 * `readOnlyHint` is false: pg_query (writes when ALLOW_WRITES=1), pg_batch
 * (runs a multi-statement script), pg_explain (analyze: true executes the
 * statement), and pg_kill (changes session state).
 *
 * The parse rule matches the other on/off opt-ins in this repo: "1" or "true",
 * trimmed, any case. Anything else is NOT enabled and gets one warning on
 * stderr naming the variable (a security opt-in that silently read as off
 * would be worse than a loud one).
 */

/** The annotation shape the decision reads. Only `readOnlyHint` is consulted. */
export interface ApprovalAnnotation {
  readOnlyHint?: boolean;
}

/**
 * Whether a tool belongs to the forced-approval class: its `readOnlyHint` is
 * false, i.e. the README's "Always prompt" class. Derived from the annotation
 * rather than a hardcoded name list so a future non-read-only tool joins the
 * set automatically (a name list silently skipped it).
 */
export function isForcedApprovalTool(annotations: ApprovalAnnotation | undefined): boolean {
  return annotations?.readOnlyHint === false;
}

/** "1" or "true", trimmed, any case. Everything else is off. */
export function isRequireApprovalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true)$/i.test((env.POSTGRES_REQUIRE_APPROVAL ?? "").trim());
}

/**
 * A warning for a value that was set but did not enable the opt-in, or null
 * when there is nothing to say (unset, empty, on, or an explicit off: 0 /
 * false / off). Every other value -- including "no", which is not one of the
 * documented off spellings -- warns, matching the README's wording.
 */
export function approvalWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.POSTGRES_REQUIRE_APPROVAL;
  const trimmed = (raw ?? "").trim();
  if (trimmed === "" || /^(1|true)$/i.test(trimmed) || /^(0|false|off)$/i.test(trimmed)) return null;
  return (
    `POSTGRES_REQUIRE_APPROVAL=${JSON.stringify(raw)} is not 1 or true, so it is NOT enabled. ` +
    "No tool is marked as requiring approval."
  );
}

/**
 * Compose the `_meta` object a tool is registered with, or undefined when it
 * carries none. Returns a fresh object per call: `_meta` reaches the SDK's
 * registry by reference and is echoed into every `tools/list`.
 */
export function buildToolMeta(
  tool: { annotations?: ApprovalAnnotation },
  options: { requireApproval: boolean },
): Record<string, unknown> | undefined {
  if (options.requireApproval && isForcedApprovalTool(tool.annotations)) {
    // Must be the JSON boolean true; the client ignores any other value.
    return { "anthropic/requiresUserInteraction": true };
  }
  return undefined;
}
