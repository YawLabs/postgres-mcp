import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { approvalWarning, buildToolMeta, isForcedApprovalTool, isRequireApprovalEnabled } from "./approval.js";
import { activityTools } from "./tools/activity.js";
import { adminTools } from "./tools/admin.js";
import { batchTools } from "./tools/batch.js";
import { explainTools } from "./tools/explain.js";
import { healthTools } from "./tools/health.js";
import { indexAdvisorTools } from "./tools/index-advisor.js";
import { ioTools } from "./tools/io.js";
import { queryTools } from "./tools/query.js";
import { schemaTools } from "./tools/schemas.js";
import { serverStatsTools } from "./tools/server-stats.js";
import { settingsTools } from "./tools/settings.js";
import { statsTools } from "./tools/stats.js";
import { typecodegenTools } from "./tools/typecodegen.js";

// ─────────────────────────────────────────────────────────────────────────
// POSTGRES_REQUIRE_APPROVAL: the opt-in that marks the state-changing tools
// with _meta["anthropic/requiresUserInteraction"] = true.
//
// The set is derived from `readOnlyHint: false` (the README's "Always prompt"
// class), NOT a hardcoded name list -- a new non-read-only tool joins the set
// automatically, and the test below holds the derived set against the full
// registry so a tool that should be forced cannot quietly miss it.
// ─────────────────────────────────────────────────────────────────────────

const allTools = [
  ...queryTools,
  ...batchTools,
  ...schemaTools,
  ...explainTools,
  ...indexAdvisorTools,
  ...healthTools,
  ...statsTools,
  ...ioTools,
  ...adminTools,
  ...settingsTools,
  ...activityTools,
  ...serverStatsTools,
  ...typecodegenTools,
];

describe("approval: parse rule", () => {
  const on = ["1", "true", "TRUE", " True "];
  // Documented quiet-off spellings plus unset/empty: no warning, not enabled.
  const off = [undefined, "", "   ", "0", "false", "off"];
  // Set but neither on nor a documented off spelling: not enabled AND warned
  // ("no" is NOT in the documented list -- README says only 0/false/off/empty).
  const warnOnly = ["yes", "no", "on", "enabled"];

  it("enables only for 1 or true (trimmed, case-insensitive)", () => {
    for (const value of on) {
      assert.equal(isRequireApprovalEnabled({ POSTGRES_REQUIRE_APPROVAL: value }), true, JSON.stringify(value));
    }
    for (const value of [...off, ...warnOnly]) {
      assert.equal(isRequireApprovalEnabled({ POSTGRES_REQUIRE_APPROVAL: value }), false, JSON.stringify(value));
    }
  });

  it("warns for a value that was set but did not enable it, and stays quiet for on / off / unset", () => {
    for (const value of on) assert.equal(approvalWarning({ POSTGRES_REQUIRE_APPROVAL: value }), null, value);
    for (const value of off) assert.equal(approvalWarning({ POSTGRES_REQUIRE_APPROVAL: value }), null, String(value));
    for (const value of warnOnly) {
      const warning = approvalWarning({ POSTGRES_REQUIRE_APPROVAL: value });
      assert.match(warning ?? "", new RegExp(`POSTGRES_REQUIRE_APPROVAL="${value}" is not 1 or true`), value);
      assert.match(warning ?? "", /NOT enabled/, value);
    }
  });
});

describe("approval: _meta composition", () => {
  it("is derived from readOnlyHint: false, so the registry decides the set", () => {
    // The exact current set, pinned so a new non-read-only tool is a visible
    // test diff rather than a silent omission.
    const forced = allTools.filter((t) => isForcedApprovalTool(t.annotations)).map((t) => t.name);
    assert.deepEqual(forced.sort(), ["pg_batch", "pg_explain", "pg_kill", "pg_query"]);
    // Every other tool carries readOnlyHint: true and must not be forced.
    for (const tool of allTools) {
      assert.equal(
        isForcedApprovalTool(tool.annotations),
        tool.annotations.readOnlyHint === false,
        `${tool.name}: forced-approval decision drifted from readOnlyHint`,
      );
    }
  });

  it("marks every state-changing tool with requiresUserInteraction: true when enabled", () => {
    for (const name of ["pg_kill", "pg_query", "pg_batch", "pg_explain"]) {
      const tool = allTools.find((t) => t.name === name);
      assert.ok(tool, `${name} missing from the registry`);
      assert.deepEqual(buildToolMeta(tool, { requireApproval: true }), {
        "anthropic/requiresUserInteraction": true,
      });
    }
  });

  it("marks nothing when the opt-in is off, and never marks a read-only tool", () => {
    for (const tool of allTools) {
      assert.equal(buildToolMeta(tool, { requireApproval: false }), undefined, tool.name);
    }
    for (const name of ["pg_readonly", "pg_health", "pg_show_settings", "pg_activity", "pg_server_stats"]) {
      const tool = allTools.find((t) => t.name === name);
      assert.ok(tool, `${name} missing from the registry`);
      assert.equal(buildToolMeta(tool, { requireApproval: true }), undefined, name);
    }
  });

  it("a tool with no annotations is not forced (fail closed to no prompt)", () => {
    assert.equal(isForcedApprovalTool(undefined), false);
    assert.equal(isForcedApprovalTool({}), false);
    assert.equal(isForcedApprovalTool({ readOnlyHint: true }), false);
    assert.equal(isForcedApprovalTool({ readOnlyHint: false }), true);
  });

  it("returns a fresh object per call, so a mutation cannot leak across tools", () => {
    const kill = allTools.find((t) => t.name === "pg_kill")!;
    const a = buildToolMeta(kill, { requireApproval: true });
    const b = buildToolMeta(kill, { requireApproval: true });
    assert.notEqual(a, b);
    assert.deepEqual(a, b);
  });
});
