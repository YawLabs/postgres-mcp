import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { z } from "zod";
import { activityTools } from "./activity.js";
import { adminTools } from "./admin.js";
import { batchTools } from "./batch.js";
import { explainTools } from "./explain.js";
import { healthTools } from "./health.js";
import { indexAdvisorTools } from "./index-advisor.js";
import { ioTools } from "./io.js";
import { queryTools } from "./query.js";
import { schemaTools } from "./schemas.js";
import { serverStatsTools } from "./server-stats.js";
import { settingsTools } from "./settings.js";
import { statsTools } from "./stats.js";
import { typecodegenTools } from "./typecodegen.js";

// MUST mirror the `allTools` array in index.ts. A tool module missing here is
// invisible to every structural check below -- duplicate names, the pg_ prefix,
// annotations, and whether inputSchema even parses. pg_io_stats shipped with
// zero coverage of any kind because ioTools was added to index.ts and not here.
// Keyed by the module's export name so the first test below can hold this list
// against the spreads index.ts actually registers.
const toolModules = {
  queryTools,
  batchTools,
  schemaTools,
  explainTools,
  indexAdvisorTools,
  healthTools,
  statsTools,
  ioTools,
  adminTools,
  settingsTools,
  activityTools,
  serverStatsTools,
  typecodegenTools,
};
const allTools = Object.values(toolModules).flat();

describe("Tool definitions", () => {
  it("covers exactly the tool modules index.ts registers, in the same order", () => {
    // index.ts cannot be imported (it starts the server), so read it as text.
    // Runs from dist/tools/, two levels below the repo root.
    const indexSrc = readFileSync(new URL("../../src/index.ts", import.meta.url), "utf8");
    const block = /const allTools = \[([^\]]*)\];/.exec(indexSrc)?.[1];
    assert.ok(block !== undefined, "index.ts no longer declares `const allTools = [...]`");
    const registered = [...block.matchAll(/\.\.\.(\w+)/g)].map((m) => m[1]);
    assert.ok(registered.length > 0, "no ...xxxTools spreads found in index.ts's allTools");
    assert.deepEqual(Object.keys(toolModules), registered);
  });

  it("should have no duplicate tool names", () => {
    const names = allTools.map((t) => t.name);
    const unique = new Set(names);
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const name of names) {
      if (seen.has(name)) duplicates.add(name);
      else seen.add(name);
    }
    assert.equal(names.length, unique.size, `Duplicate tool names found: ${[...duplicates].join(", ")}`);
  });

  for (const tool of allTools) {
    describe(tool.name, () => {
      it("should have a name prefixed with pg_", () => {
        assert.match(tool.name, /^pg_/);
      });

      it("should have a non-empty description", () => {
        assert.ok(tool.description.length > 0);
      });

      it("should have an input schema", () => {
        assert.ok(tool.inputSchema);
        assert.ok(tool.inputSchema instanceof z.ZodObject);
        assert.ok(tool.inputSchema.shape !== null && typeof tool.inputSchema.shape === "object");
      });

      // MCP structured tool output: index.ts passes `tool.outputSchema.shape`
      // to registerTool, so a tool that forgets the field is a hard TypeScript
      // error -- but a tool whose schema is not a ZodObject would still compile
      // and then break at runtime, because `structuredContent` must be a JSON
      // OBJECT. Tools returning a bare array declare that through
      // output.ts:rowsOutput, which is why every schema here is an object.
      it("should have an output schema, and it must be a ZodObject", () => {
        assert.ok(tool.outputSchema);
        assert.ok(tool.outputSchema instanceof z.ZodObject);
        assert.ok(tool.outputSchema.shape !== null && typeof tool.outputSchema.shape === "object");
        assert.ok(
          Object.keys(tool.outputSchema.shape).length > 0,
          `${tool.name} declared an empty outputSchema, which advertises a response with no fields`,
        );
      });

      // The SDK converts every outputSchema to JSON Schema to answer
      // tools/list. Zod 4's converter THROWS on a type it cannot represent
      // (z.date, z.bigint, z.never, z.custom), and that throw takes down
      // tools/list for the WHOLE server -- every tool becomes unlistable, not
      // just the offending one. Reproduce the conversion here so an
      // unrepresentable type fails a unit test instead of a host's handshake.
      it("outputSchema converts to JSON Schema (what tools/list serves)", () => {
        const json = z.toJSONSchema(z.object(tool.outputSchema.shape), { io: "output" }) as {
          type?: string;
        };
        assert.equal(json.type, "object", `${tool.name} outputSchema did not convert to a JSON Schema object`);
      });

      it("should have a handler function", () => {
        assert.equal(typeof tool.handler, "function");
      });

      it("should have annotations with required hints", () => {
        assert.ok(tool.annotations);
        assert.equal(typeof tool.annotations.readOnlyHint, "boolean");
        assert.equal(typeof tool.annotations.destructiveHint, "boolean");
        assert.equal(typeof tool.annotations.idempotentHint, "boolean");
        assert.equal(typeof tool.annotations.openWorldHint, "boolean");
      });

      // Schema sanity guard. Every tool's inputSchema is a ZodObject; the
      // handler then does `const { ... } = input as { ... }` and reads the
      // destructured fields without re-validating. The cheap probe here:
      // the schema is a ZodObject (already asserted above) and it actually
      // parses a sample input built to satisfy each field's type -- catching
      // a dropped ZodObject wrapper or an impossible constraint (a bound or
      // refine no type-correct input can satisfy). It deliberately does NOT
      // try to assert that the schema's keys match what the handler
      // destructures: Zod's parsed output always echoes supplied declared
      // keys, so a key round-trip assertion can never fail once safeParse
      // succeeds, and a real handler-key check would need a per-tool fixture
      // of the keys each handler reads.
      //
      // Note: a tool with `z.object({})` (no declared fields, e.g.
      // pg_list_schemas / pg_list_extensions / pg_replication_status) is
      // a legitimate MCP contract -- the protocol supplies no defaults
      // and these tools take no input. The "must have at least one field"
      // assertion is intentionally NOT made; the test below still runs
      // and passes (parses {}, parsed object is {}) for those tools.
      it("inputSchema parses a type-correct sample input", () => {
        const shape = tool.inputSchema.shape as Record<string, z.ZodTypeAny>;
        const fieldNames = Object.keys(shape);

        // Build a per-field sample. We use the public Zod constructor
        // names (instanceof z.ZodString, etc.) rather than reading
        // _def internals, which is brittle across Zod majors (4.x moved
        // _def.typeName to _def.type and dropped .values). Only REQUIRED
        // fields get a placeholder: optional and `.default(...)` fields
        // (isOptional() is true for both) are left unset, so this proves
        // the schema parses with its defaults -- it does not probe the
        // bounds on a defaulted field such as pg_top_queries.limit.
        //
        // Number placeholders are tricky: a required field may constrain
        // min > 0 (e.g. pg_kill.pid has int().min(1)) or accept only
        // [0, 1]. Use 1 as a default; it's valid for min(1)+ but rejected
        // by `min(0).max(1)` fields. For those, 0.5 is the safer pick. We
        // try 1 first, then 0.5, then 0, and accept whichever the schema
        // accepts. (The test asserts success; if all three reject, the
        // schema is broken.)
        const sample: Record<string, unknown> = {};
        for (const name of fieldNames) {
          const field = shape[name];
          if (!field) continue;
          if (field.isOptional()) {
            sample[name] = undefined;
            continue;
          }
          // Pick a type-appropriate default. Anything more elaborate
          // (nested objects, unions) would need per-tool fixtures; the
          // point of this test is the schema-can-parse sanity check.
          if (field instanceof z.ZodString) {
            sample[name] = "x";
          } else if (field instanceof z.ZodNumber) {
            // Try values from most-likely-valid to least, since the
            // schema's bound is a runtime property we don't statically
            // know. 1 is the sweet spot for ints with .min(1); 0.5 for
            // [0,1] ranges; 0 as a final fallback.
            sample[name] = field.safeParse(1).success ? 1 : field.safeParse(0.5).success ? 0.5 : 0;
          } else if (field instanceof z.ZodBoolean) {
            sample[name] = false;
          } else if (field instanceof z.ZodArray) {
            sample[name] = [];
          } else if (field instanceof z.ZodObject) {
            sample[name] = {};
          } else if (field instanceof z.ZodEnum) {
            // First allowed value beats a custom placeholder.
            sample[name] = field.options[0] ?? "x";
          } else {
            // z.lazy / z.union / z.record / future types -- fall through
            // with a string placeholder; the schema will reject it and
            // the test surfaces as a failed parse with the right error.
            sample[name] = "x";
          }
        }

        const result = tool.inputSchema.safeParse(sample);
        assert.equal(
          result.success,
          true,
          `${tool.name} inputSchema rejected a type-correct sample: ${result.success ? "" : result.error.message}`,
        );
      });
    });
  }
});
