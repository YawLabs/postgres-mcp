import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// Resolve via import.meta.url so this works regardless of process.cwd().
// Authored in src/, executed from dist/: both sit one level below the repo
// root, so the same hop reaches it.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function readJson(rel: string): Record<string, unknown> {
  return JSON.parse(readFileSync(resolve(repoRoot, rel), "utf-8")) as Record<string, unknown>;
}

describe("release metadata", () => {
  // server.json is what the Official MCP Registry reads at publish time. It
  // carries the version twice (top-level + packages[].version) and release.sh
  // bumps it separately from package.json. Without this, an edit that updates
  // one but not the other ships a desynced registry entry -- and the failure
  // only surfaces to users, never to the release.
  //
  // Ported from tailscale-mcp, which was the only server that had it. It earned
  // its keep immediately: it caught a version skew during the 0.15.0 release
  // that every other repo would have published silently.
  it("server.json top-level version matches package.json", () => {
    const pkg = readJson("package.json");
    const server = readJson("server.json");
    assert.equal(
      server.version,
      pkg.version,
      `server.json version (${String(server.version)}) must match package.json version (${String(pkg.version)})`,
    );
  });

  it("server.json packages[].version all match package.json", () => {
    const pkg = readJson("package.json");
    const server = readJson("server.json");
    const packages = server.packages as Array<{ version: string; identifier?: string }> | undefined;
    assert.ok(Array.isArray(packages) && packages.length > 0, "server.json must declare at least one package");
    for (const entry of packages ?? []) {
      assert.equal(
        entry.version,
        pkg.version,
        `server.json packages entry (${entry.identifier ?? "<unnamed>"}) version (${entry.version}) must match package.json version (${String(pkg.version)})`,
      );
    }
  });

  it("mcpName in package.json matches server.json name", () => {
    // A different drift mode: the registry keys the package by `name`, the npm
    // consumer reads `mcpName`. Disagreement puts discovery and install on
    // different identifiers.
    const pkg = readJson("package.json");
    const server = readJson("server.json");
    // Both must be present, or the equality below passes vacuously when a
    // refactor drops both fields.
    assert.ok(
      typeof pkg.mcpName === "string" && (pkg.mcpName as string).length > 0,
      "package.json must declare a non-empty `mcpName`",
    );
    assert.ok(
      typeof server.name === "string" && (server.name as string).length > 0,
      "server.json must declare a non-empty `name`",
    );
    assert.equal(pkg.mcpName, server.name, "package.json mcpName must equal server.json name");
  });
});

describe("release.sh MCP Registry calls", () => {
  const releaseSh = readFileSync(resolve(repoRoot, "release.sh"), "utf-8");

  // mcp-publisher waits for the registry's answer with no limit of its own, so
  // release.sh runs each call to it -- every login and every publish attempt --
  // through mcp_bounded, its time limit. A call added or edited without it
  // would hang the release on a registry that never answers.
  it("runs every mcp-publisher login and publish through mcp_bounded", () => {
    const calls = releaseSh
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#") && /"\$MP" (login|publish)\b/.test(line));
    assert.ok(
      calls.filter((line) => line.includes('"$MP" login')).length >= 2,
      "release.sh: fewer than two mcp-publisher logins found -- has the call shape changed?",
    );
    assert.ok(
      calls.some((line) => line.includes('"$MP" publish')),
      "release.sh: no mcp-publisher publish found -- has the call shape changed?",
    );
    for (const line of calls) {
      assert.match(
        line,
        /mcp_bounded "\$MP" (login|publish)\b/,
        `release.sh runs mcp-publisher without its time limit: ${line.trim()}`,
      );
    }
  });

  // A first login the limit stopped is the registry not answering, not a bad
  // token: mcp_login_fail says so, where a bare fail would blame the token.
  it("fails a first login through mcp_login_fail", () => {
    assert.match(releaseSh, /^mcp_login_fail\(\) \{$/m);
    assert.match(releaseSh, /mcp_login_fail "mcp-publisher (OIDC )?login failed/);
    assert.doesNotMatch(releaseSh, /\bfail "mcp-publisher (OIDC )?login failed/);
    // The registry decides the namespace grant at login but refuses only at
    // publish, so a login failure that names a token scope blames something
    // that cannot cause it.
    assert.doesNotMatch(releaseSh, /mcp_login_fail "[^"]*read:org/);
  });

  // A proxy's refusal is matched right after the quoted URL, so a reason
  // phrase with a colon counts and a server's bytes echoed inside Go's quotes
  // do not; and a publish refused with a 403 gets its note, from a flag taken
  // before the publish log is removed.
  it("matches a proxy's refusal after the URL, and notes a 403 on publish", () => {
    assert.ok(releaseSh.includes('error sending request: [A-Z][a-z]+ "[^"]*": ('), "anchored proxy pattern");
    assert.match(releaseSh, /MCP_REFUSED_NAMESPACE=true; fi\n\s*rm -f "\$MCP_PUBLISH_LOG"/);
    assert.ok(releaseSh.includes("A 403 on publish is the registry refusing the io.github.YawLabs namespace"));
  });

  // The registry token is first used at step 7, after npm and GitHub are
  // public, and the registry refuses anything but a personal access token. Its
  // kind is checked in pre-flight, before step 1, so a gho_ token cannot strand
  // a half-done release the way it stranded v0.15.0.
  it("checks the registry token is a classic ghp_ PAT before step 1", () => {
    const check = releaseSh.indexOf("=~ ^ghp_[A-Za-z0-9_]+$ ]]");
    assert.ok(!releaseSh.includes("github_pat_*)"), "a fine-grained github_pat_ must not pass the pre-flight");
    assert.ok(check > 0, "release.sh: no PAT-kind check on the registry token");
    assert.ok(check < releaseSh.indexOf('\nstep 1 "'), "the PAT-kind check must run before step 1");
  });

  // The pre-flight pattern itself: a bare "ghp_" and a CR-terminated token
  // (a CRLF line in a shell profile) must both fail it, as gho_ and a
  // fine-grained github_pat_ do; a real classic token passes.
  it("the registry-token pattern takes a classic PAT and nothing else", () => {
    const m = releaseSh.match(/=~ (\^ghp_\[A-Za-z0-9_\]\+\$) \]\]/);
    assert.ok(m, "release.sh: registry-token regex not found");
    const re = new RegExp(m[1] as string);
    assert.ok(re.test("ghp_AbC123_xyz"));
    for (const bad of ["ghp_", "ghp_abc\r", "ghp_abc ", "gho_abc", "github_pat_abc", ""]) {
      assert.ok(!re.test(bad), `must reject ${JSON.stringify(bad)}`);
    }
  });

  // The PAT is handed to mcp-publisher in its environment, never in argv.
  it("never puts the registry token on the mcp-publisher command line", () => {
    assert.doesNotMatch(releaseSh, /login github -token/);
    assert.match(releaseSh, /MCP_GITHUB_TOKEN="\$MCP_REGISTRY_TOKEN" mcp_bounded "\$MP" login github/);
  });

  // The tag goes on the commit whose parent was checked, not on a second read
  // of HEAD that a concurrent commit could have moved.
  it("tags the HEAD it checked, reading HEAD once after the bump commit", () => {
    assert.match(releaseSh, /RELEASE_SHA="\$BUMP_SHA"/);
    assert.match(releaseSh, /RELEASE_SHA="\$TESTED_HEAD"/);
    assert.doesNotMatch(releaseSh, /^RELEASE_SHA=\$\(git rev-parse HEAD\)$/m);
  });

  // The first mcp_bounded call sets the limit up; a flag inherited from the
  // environment must not stand in for that.
  it("sets the time limit up itself, whatever the environment carries", () => {
    assert.match(releaseSh, /^MCP_TIMEOUT_READY=""$/m);
  });
});
