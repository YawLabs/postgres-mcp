import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { capRows, truncatedField } from "./output.js";

// ─────────────────────────────────────────────────────────────────────────
// Direct unit tests for the shared truncation helpers in output.ts.
//
// Every capped tool in this directory pairs `LIMIT limit + 1` with a call to
// `capRows`, and declares its `truncated` key through `truncatedField`. The
// boundary semantics live here, in one place, so a per-tool suite only has to
// prove its handler WIRES the pair correctly.
// ─────────────────────────────────────────────────────────────────────────

describe("capRows", () => {
  it("a fetch shorter than the cap is untruncated and returned as-is", () => {
    const input = ["a", "b"];
    const out = capRows(input, 5);
    assert.equal(out.truncated, false);
    assert.equal(out.rows, input);
    assert.deepEqual(out.rows, ["a", "b"]);
  });

  it("length === limit: NOT truncated and the SAME array is returned", () => {
    // The boundary that makes truncation MEASURED rather than guessed: a result
    // ending exactly on the cap is a complete list, and `rows.length === limit`
    // must never be read as "there were more".
    const input = ["a", "b", "c"];
    const out = capRows(input, 3);
    assert.equal(out.truncated, false);
    assert.equal(out.rows, input, "an exactly-on-cap result must not be copied or sliced");
    assert.deepEqual(out.rows, ["a", "b", "c"]);
  });

  it("length === limit + 1: truncated, sliced to limit, input left untouched", () => {
    const input = ["a", "b", "c", "d"];
    const out = capRows(input, 3);
    assert.equal(out.truncated, true);
    assert.deepEqual(out.rows, ["a", "b", "c"]);
    assert.notEqual(out.rows, input, "a truncated result must be a sliced copy");
    assert.equal(input.length, 4, "the fetched array itself must not be mutated");
  });
});

describe("truncatedField", () => {
  it("default knob is `limit`", () => {
    const desc = truncatedField("`rows`").description ?? "";
    assert.ok(desc.length > 0, "the field must carry a description");
    assert.ok(desc.includes("`rows`"), `description must name what was capped: ${desc}`);
    assert.match(desc, /raise `limit` to see the rest/);
    assert.ok(desc.includes("`limit`"), `description must name the default knob: ${desc}`);
  });

  it("a custom knob is named in both places, and the default `limit` is NOT mentioned", () => {
    const desc = truncatedField("`active_queries`", "`activeQueryLimit`").description ?? "";
    assert.ok(desc.includes("`active_queries`"), `description must name what was capped: ${desc}`);
    assert.ok(desc.includes("`activeQueryLimit`"), `description must name the caller's knob: ${desc}`);
    // Both the "cap cut rows" clause and the "raise ... to see the rest" clause
    // read the same knob; the default must not leak into the custom rendering.
    assert.equal(desc.split("`activeQueryLimit`").length - 1, 2, `knob should appear twice: ${desc}`);
    assert.doesNotMatch(desc, /raise `limit` to see the rest/);
  });

  it("renders the 'to see the rest' advice exactly once for any knob", () => {
    for (const knob of [undefined, "`activeQueryLimit`", "`autovacuumLimit`"]) {
      const desc = truncatedField("`rows`", knob).description ?? "";
      const hits = desc.match(/to see the rest/g) ?? [];
      assert.equal(hits.length, 1, `phrase repeated ${hits.length}x for knob=${knob}: ${desc}`);
    }
  });

  it("is an optional boolean: true and undefined parse, a string or null does not", () => {
    const field = truncatedField("`rows`");
    assert.equal(field.safeParse(true).success, true);
    assert.equal(field.safeParse(undefined).success, true);
    assert.equal(field.safeParse("true").success, false);
    assert.equal(field.safeParse(null).success, false);
  });
});
