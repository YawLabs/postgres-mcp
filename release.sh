#!/bin/bash
# =============================================================================
# Release Script - Build, tag, publish to npm, create GitHub release
# =============================================================================
# Usage:
#   ./release.sh <new-version>    - full release from local machine
#
# This workstation is the only release path: the repo has no CI, and the old
# CI mode (CI=true, version from the pushed tag) is gone with it.
#
# If interrupted, re-run with the same version - each step is idempotent.
#
# Prerequisites:
#   - Node.js 20+ and npm installed
#   - npm automation token in ~/.npmrc (npmjs.com -> Access Tokens -> Generate
#     -> Automation). Do NOT use
#     `npm login --auth-type=web` -- it OVERWRITES the automation token with a
#     2FA-bound web session and the next publish EOTPs on a WebAuthn challenge.
#   - gh CLI authenticated (or GITHUB_TOKEN set)
#   - with server.json: MCP_REGISTRY_TOKEN (or, unset, gh's own token) must be a
#     classic personal access token (ghp_) with read:org from a YawLabs
#     org Owner -- the MCP Registry refuses gh's gho_ OAuth token, and
#     pre-flight stops on any other kind before step 1
#   - jq (server.json is rewritten and read with it)
#
# Reading the result:
#   Every terminal path prints exactly one sentinel as its FINAL line --
#   RELEASE_RESULT=SUCCESS / FAILED / ABORTED -- and the FAILED one is written
#   to stdout AND stderr. Grep for that line. Do NOT judge a run by a trailing
#   `echo "RELEASE_EXIT=$?"` (that reports echo's status) or by the exit code
#   of a pipeline like `./release.sh 1.2.3 | tail` (that reports tail's).
#   SUCCESS means every step ran AND the read-backs in step 8 and the smoke in
#   step 9 passed. A release that published but failed one of those ends
#   FAILED, with the banner saying what is already public.
# =============================================================================

set -euo pipefail

# State the failure banner reads back. The ERR and EXIT traps fire from
# arbitrary depth with no way to know where they came from, so the position is
# tracked as it moves rather than reconstructed after the fact.
CURRENT_STEP="pre-flight"
FAIL_MSG=""
ERR_LINE=""
ERR_STATUS=""

# The ERR trap only RECORDS (plus the line it always printed). The banner is
# printed from the EXIT trap instead, so it lands last on every failing path --
# a bare command failing under `set -e`, a fail(), or an `exit 1` that ERR
# never sees at all.
trap 'ERR_STATUS=$?; ERR_LINE=$LINENO; echo -e "\n\033[0;31m  [X] Release failed at line $ERR_LINE (exit code $ERR_STATUS)\033[0m"' ERR

# ---- Helpers ----
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m'

# Output uses ASCII status markers ([OK] / [!] / [X]) instead of Unicode
# check/cross/bang glyphs. The Unicode variants render as mojibake under
# Windows ConPTY when the active codepage races with UTF-8 output, and the
# corrupted bytes then get copy-pasted into bug reports.
step() { CURRENT_STEP="step $1/$TOTAL_STEPS ($2)"; echo -e "\n${CYAN}=== [$1/$TOTAL_STEPS] $2 ===${NC}"; }
info() { echo -e "${GREEN}  [OK] $1${NC}"; }
# warn() writes to stderr so warnings survive stdout redirects -- e.g. the
# pre-commit path runs `npm run lint:fix >/dev/null`, which would otherwise
# swallow the SKIP_LINT noop notice and silently skip the formatting gate.
warn() { echo -e "${YELLOW}  [!] $1${NC}" >&2; }
# fail() stashes the message so the exit banner can repeat the specific
# remedy; without it the banner could only say "something exited non-zero".
fail() { FAIL_MSG="$1"; echo -e "${RED}  [X] $1${NC}"; exit 1; }

# The failure banner. Two releases read as successes today: a harness reported
# "exit code 0" that was really the status of a trailing
# `echo "RELEASE_EXIT=$?"`, and piping into `tail` reported success for a run
# that had executed ZERO tests, because a pipeline's status is the LAST
# command's. So the banner (a) goes to stdout AND stderr, so redirecting either
# one still captures it, (b) is the final output on every failing path, and
# (c) ends in a RELEASE_RESULT= line to grep for when `$?` cannot be trusted.
# Deliberately uncolored -- this text exists to be read out of a captured log,
# where ANSI escapes are noise.
release_exit_banner() {
  local status="$1"
  local bar="=========================================================================="
  local detail="${FAIL_MSG:-}"
  if [ -z "$detail" ]; then
    detail="  The command at line ${ERR_LINE:-?} exited ${ERR_STATUS:-$status}. See the output above."
  fi
  # The version can legitimately be unresolved here -- a missing or malformed
  # argument fails before VERSION is set -- and a bare "v" in the headline
  # reads as a corrupted banner rather than a missing input.
  local vlabel="v${VERSION:-}"
  [ "$vlabel" = "v" ] && vlabel="(version not resolved)"
  local body
  body=$(printf '%s\n' \
    "" \
    "$bar" \
    "  RELEASE FAILED -- ${vlabel} -- ${CURRENT_STEP}" \
    "$bar" \
    "$detail" \
    "" \
    "  Nothing after ${CURRENT_STEP} ran. Fix the cause above, then re-run" \
    "  './release.sh ${VERSION:-<version>}' -- every step is idempotent." \
    "$bar" \
    "RELEASE_RESULT=FAILED version=${VERSION:-unknown} exit=${status} step=[${CURRENT_STEP}]")
  printf '%s\n' "$body"
  printf '%s\n' "$body" >&2
}

# Installed only after release_exit_banner exists, so an early failure cannot
# call a function that is not defined yet. The trailing `exit $RELEASE_STATUS`
# is load-bearing: a trap that just returns lets the status of the last command
# INSIDE the trap become the script's status, which is exactly the class of
# accident this banner exists to stop.
trap 'RELEASE_STATUS=$?; if [ "$RELEASE_STATUS" -ne 0 ]; then release_exit_banner "$RELEASE_STATUS"; fi; exit $RELEASE_STATUS' EXIT

# --- CHANGELOG promotion (ported from aws-mcp) ----------------------------
# Step 3 used to promote [Unreleased] inline, and only when it had content: an
# empty [Unreleased] was left alone on the theory that an empty version heading
# reads worse than none. But step 6 took the GitHub release notes from commit
# subjects regardless of the changelog, so a release with nothing under
# [Unreleased] shipped with no entry at all and a subject-list release page --
# 0.7.0 here, and ten versions across the fleet on 2026-09-13.
#
# Every release now gets a `## [<version>]` entry, and step 6 sources the
# release notes from it:
#   * [Unreleased] has content -> it becomes the version section, and a fresh,
#     empty [Unreleased] heading is left above it for the next change.
#   * [Unreleased] is empty or absent -> a version section is generated from
#     the commit subjects since the previous tag. Raw subjects are less than a
#     hand-written entry, but a version with no entry at all reads as a mistake.
#   * The Keep-a-Changelog link references at the bottom, when the file has
#     them, are moved along: [Unreleased] compares from the new tag, and the
#     version gets its own compare link.

changelog_section() {
  [ -f CHANGELOG.md ] || return 0
  awk -v heading="$1" '
    index($0, "## [" heading "]") == 1 { capture=1; next }
    capture && /^## \[/ { exit }
    capture { print }
  ' CHANGELOG.md
}

# True when a section body carries any non-whitespace content.
changelog_nonempty() { [ -n "$(echo "$1" | tr -d '[:space:]')" ]; }

# Reuse whatever separator this file already puts between version and date.
# The fleet mixes an em-dash and "--"; promoting with a hardcoded one would
# introduce a third style into whichever repos do not use it.
changelog_dash() {
  local d
  d=$(sed -nE 's/^## \[[0-9][^]]*\][[:space:]]+([^[:space:]]+)[[:space:]]+[0-9]{4}-[0-9]{2}-[0-9]{2}.*/\1/p' CHANGELOG.md 2>/dev/null | head -1)
  if [ -n "$d" ]; then printf '%s' "$d"; else printf '%s' '--'; fi
}

# The tag this release is compared against: the newest v* tag reachable from
# HEAD other than this release's own (a re-run after tagging must not compare
# the version with itself). Empty on a first release.
changelog_prev_tag() {
  git describe --tags --abbrev=0 --match 'v*' --exclude "v${VERSION}" 2>/dev/null || true
}

# The body of a generated entry: one bullet per commit subject since the
# previous tag, newest first, with version-bump commits dropped. A `fix:` /
# `fix(scope):` subject goes under `### Fixed` and the rest under
# `### Changed`: 0.13.6 shipped its one fix filed under Changed.
changelog_generated_body() {
  local prev=$1 range subjects fixed changed
  if [ -n "$prev" ]; then range="${prev}..HEAD"; else range="HEAD"; fi
  subjects=$(git log --no-merges --format='%s' "$range" 2>/dev/null \
    | grep -vE '^v[0-9]+\.[0-9]+\.[0-9]+$' | sed 's/^/- /' || true)
  [ -n "$subjects" ] || subjects="- Maintenance release; no changes since ${prev:-the previous release}."
  fixed=$(printf '%s\n' "$subjects" | grep -E '^- fix(\([^)]*\))?!?:' || true)
  changed=$(printf '%s\n' "$subjects" | grep -vE '^- fix(\([^)]*\))?!?:' || true)
  if [ -n "$changed" ]; then printf '### Changed\n%s\n' "$changed"; fi
  if [ -n "$changed" ] && [ -n "$fixed" ]; then printf '\n'; fi
  if [ -n "$fixed" ]; then printf '### Fixed\n%s\n' "$fixed"; fi
}

# Keep-a-Changelog link references, when the file uses them: [Unreleased]
# compares from the new tag, and the version gets its own compare link (or a
# tag link on a first release). A version link that already exists is kept.
changelog_update_links() {
  local prev=$1 tmp
  grep -qE '^\[Unreleased\]: .*/compare/.*\.\.\.HEAD' CHANGELOG.md || return 0
  tmp=$(mktemp)
  awk -v ver="$VERSION" -v prev="$prev" -v have_link="$(grep -c "^\[${VERSION}\]: " CHANGELOG.md || true)" '
    !done && /^\[Unreleased\]: .*\/compare\/.*\.\.\.HEAD/ {
      url=$0; sub(/^\[Unreleased\]: /, "", url); sub(/\/compare\/.*$/, "", url)
      print "[Unreleased]: " url "/compare/v" ver "...HEAD"
      if (have_link == 0) {
        if (prev != "") print "[" ver "]: " url "/compare/" prev "...v" ver
        else print "[" ver "]: " url "/releases/tag/v" ver
      }
      done=1; next
    }
    { print }
  ' CHANGELOG.md > "$tmp" || { rm -f "$tmp"; fail "CHANGELOG.md link update failed"; }
  mv "$tmp" CHANGELOG.md
}

# Make sure `## [<version>] <dash> <today>` exists: promote [Unreleased] when it
# has content, otherwise generate the section from the commit subjects.
promote_changelog() {
  [ -f CHANGELOG.md ] || return 0
  local prev
  prev=$(changelog_prev_tag)
  if changelog_nonempty "$(changelog_section "$VERSION")"; then
    info "CHANGELOG.md already has an entry for v${VERSION}"
    changelog_update_links "$prev"
    return 0
  fi
  local today tmp dash heading body
  today=$(date +%F)
  dash=$(changelog_dash)
  heading="## [${VERSION}] ${dash} ${today}"
  tmp=$(mktemp)
  if changelog_nonempty "$(changelog_section "Unreleased")"; then
    # Rewrite only the FIRST [Unreleased] heading: a stray later mention (a link
    # reference, a quoted example) must not become a second, bogus heading.
    awk -v repl="$heading" '
      !promoted && index($0, "## [Unreleased]") == 1 { print "## [Unreleased]"; print ""; print repl; promoted=1; next }
      { print }
    ' CHANGELOG.md > "$tmp" || { rm -f "$tmp"; fail "CHANGELOG.md promotion failed"; }
    info "CHANGELOG.md: promoted [Unreleased] -> [${VERSION}] ${dash} ${today}"
  else
    body=$(changelog_generated_body "$prev")
    warn "CHANGELOG.md has no [Unreleased] content -- writing [${VERSION}] from the commit subjects since ${prev:-the first commit}; edit it if they undersell the release"
    # Insert below an empty [Unreleased] heading, else above the first version
    # heading, else at the end of the file.
    awk -v heading="$heading" -v body="$body" '
      !done && index($0, "## [Unreleased]") == 1 { print; print ""; print heading; print ""; print body; done=1; next }
      !done && /^## \[/ { print heading; print ""; print body; print ""; done=1 }
      { print }
      END { if (!done) { print ""; print heading; print ""; print body } }
    ' CHANGELOG.md > "$tmp" || { rm -f "$tmp"; fail "CHANGELOG.md entry generation failed"; }
    info "CHANGELOG.md: added [${VERSION}] ${dash} ${today} from commit subjects"
  fi
  mv "$tmp" CHANGELOG.md
  changelog_update_links "$prev"
}

# Backstop for the promotion above: every release has an entry now, so a
# missing one means promote_changelog did not run or did not land, and the
# release notes in step 6 would silently fall back to commit subjects.
assert_changelog_promoted() {
  [ -f CHANGELOG.md ] || return 0
  changelog_nonempty "$(changelog_section "$VERSION")" && return 0
  fail "CHANGELOG.md has no '## [${VERSION}]' entry -- promote_changelog did not run or did not land."
}

# Release notes for step 6: the version's changelog section, trimmed of the
# blank lines around it; commit subjects only when there is no changelog.
release_notes() {
  local notes
  notes=$(changelog_section "$VERSION" | sed -e '/./,$!d' | sed -e :a -e '/^\n*$/{$d;N;ba' -e '}')
  if changelog_nonempty "$notes"; then
    printf '%s\n' "$notes"
  elif [ -n "${1:-}" ] && [ "$1" != "v${VERSION}" ]; then
    git log --oneline "${1}..v${VERSION}" --no-decorate | sed 's/^[a-f0-9]* /- /'
  else
    printf 'Initial release\n'
  fi
}

# True when npm itself serves @yawlabs/postgres-mcp@${VERSION}: a 200 from the
# per-version document, the same path the MCP Registry's validator fetches. NOT
# `npm view`: that reads the whole packument, which registry.npmjs.org serves
# from Cloudflare's edge for up to 300 s (Cache-Control: public, max-age=300;
# measured 2026-09-28 still HIT with no-cache request headers), so right after
# a publish it can keep saying the version is absent. The per-version document
# is served uncached (CF-Cache-Status DYNAMIC). The `_` query is belt-and-braces
# against that changing; npm ignores it. Probe-only: any failure reads as "not
# served".
npm_version_live() {
  local code
  if command -v curl >/dev/null 2>&1; then
    code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 \
      -H 'Cache-Control: no-cache' -H 'Pragma: no-cache' \
      "https://registry.npmjs.org/@yawlabs%2Fpostgres-mcp/${VERSION}?_=$(date +%s)${RANDOM}" 2>/dev/null || true)
    [ "$code" = "200" ]
  else
    [ "$(npm view "@yawlabs/postgres-mcp@${VERSION}" version --prefer-online 2>/dev/null || echo "")" = "$VERSION" ]
  fi
}

# SKIP_LINT=1 escape hatch -- wraps `npm`/`pnpm` so lint-related runs are
# no-ops.
#
# THIS SHOULD NOW BE UNNECESSARY, and reaching for it is a signal something
# regressed. `npm run lint` routes through scripts/lint.mjs, which picks a
# biome binary that works on the host -- on Windows ARM64 it provisions the x64
# build of the version the LOCKFILE installs and runs it under emulation rather
# than trusting whichever arm64 build npm resolved. Verified: `npm run lint`
# exits 0 on that host.
#
# The earlier text here blamed "the MINGW64-ARM64 npm-run-script wrapper". That
# was wrong: `npm run` is fine on that host, and the crash comes from the arm64
# biome executable of the affected version itself, reproducible by invoking
# that binary directly with no npm in the picture. Measured here: arm64 2.5.4
# exits 139 on this repo's src/, while 2.4.16, 2.5.13 and the 2.5.1 the
# lockfile installs all run correctly -- so the crash is per-build, and the
# native path is healthy only by accident of which build npm resolved.
#
# The no-CI warning below remains correct: there is no .github directory, so no
# CI lint gate exists and with SKIP_LINT=1 lint runs NOWHERE for this release.
#
# So: only set SKIP_LINT=1 if scripts/lint.mjs cannot produce a result at all,
# and treat that as a bug to fix rather than a step to routinely skip. Without
# it, step 1 fails the release on ANY non-zero lint exit, a crash included.
if [ "${SKIP_LINT:-}" = "1" ]; then
  warn "SKIP_LINT=1 -- lint will not run anywhere this release (no CI lint gate exists); run 'npx biome check src/' on a working runner before tagging"
  npm() {
    if [ "$1" = "run" ] && [[ "$2" == lint* ]]; then
      warn "SKIP_LINT=1 -- noop 'npm run $2'"
      return 0
    fi
    command npm "$@"
  }
  pnpm() {
    if [ "$1" = "run" ] && [[ "$2" == lint* ]]; then
      warn "SKIP_LINT=1 -- noop 'pnpm run $2'"
      return 0
    fi
    command pnpm "$@"
  }
fi

TOTAL_STEPS=9

# ---- Resolve version + optional pre-release commit message ----
VERSION="${1:-}"
PRE_COMMIT_MSG="${2:-}"

if [ -z "$VERSION" ]; then
  echo "Usage: ./release.sh <version> [\"commit message\"]"
  echo "  e.g. ./release.sh 0.1.0"
  echo "       ./release.sh 0.1.0 \"feat: add foo\"   # commits tracked changes first"
  FAIL_MSG="No version argument given. Pass the version to release, e.g. ./release.sh 0.1.0"
  exit 1
fi

if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  fail "Invalid version format: $VERSION (expected X.Y.Z)"
fi

# ---- Pre-flight checks ----
echo -e "${CYAN}Pre-flight checks...${NC}"

# Pipeline / redirect guard. `./release.sh 1.2.3 | tail -20` reports the exit
# status of `tail`, never of the release -- the same shape that let a
# wsl-test-matrix.sh run which executed ZERO tests read as a pass. The caller's
# command line is not visible from inside the script, but a non-tty stdout is
# the necessary condition for that misread, so flag it up front. The banner is
# written to stdout AND stderr and ends in RELEASE_RESULT= precisely so a run
# captured despite this warning is still unambiguous.
if [ ! -t 1 ]; then
  if [ -p /dev/stdout ]; then
    warn "stdout is a PIPE -- a pipeline's exit status is the LAST command's, not this script's. Run the caller with 'set -o pipefail', read \${PIPESTATUS[0]}, or grep the output for the final 'RELEASE_RESULT=' line."
  else
    warn "stdout is redirected, not a tty -- do not judge this release by a trailing 'echo \$?' (that reports echo's own status). Grep the captured output for the final 'RELEASE_RESULT=' line."
  fi
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

command -v node >/dev/null || fail "node not installed"
command -v npm >/dev/null  || fail "npm not installed"
# gh and jq are first needed late -- jq in step 3, after `npm version` has
# rewritten package.json, and gh in step 6, after npm has published -- so a
# missing one used to surface with the release half done. `gh auth token` is
# the same read step 7 falls back on, and answers from GITHUB_TOKEN too.
command -v gh >/dev/null   || fail "gh not installed -- step 6 (GitHub release) and step 7 (MCP Registry login) need it"
gh auth token >/dev/null 2>&1 || fail "gh is not authenticated -- run 'gh auth login' (or set GITHUB_TOKEN) and re-run"
if [ -f server.json ]; then
  command -v jq >/dev/null || fail "jq not installed -- step 3 syncs server.json with it"
  # The MCP Registry token is first used in step 7, after npm and the GitHub
  # release are public, so a token it refuses strands a half-done release (it
  # did on v0.15.0). The registry's token exchange accepts only personal access
  # tokens -- "Use a personal access token that starts with ghp_ or
  # github_pat_" -- and refuses the gho_ OAuth token `gh auth login` stores, so
  # the gh fallback step 7 uses when MCP_REGISTRY_TOKEN is unset cannot work.
  # Only a classic PAT (ghp_) is let through: a fine-grained github_pat_ logs
  # in, but cannot be relied on to read the org roles the io.github.YawLabs/*
  # grant needs (unmeasured; the same rule every YawLabs release.sh uses, after
  # tailscale-mcp's registry_token_accepted). A classic ghp_ with read:org
  # published 0.15.1. Check the kind here, before step 1. Validity and the
  # YawLabs Owner role are still only known at login.
  PREFLIGHT_REGISTRY_TOKEN="${MCP_REGISTRY_TOKEN:-$(gh auth token 2>/dev/null || true)}"
  # An anchored match, not a `ghp_*` glob: the glob let a bare "ghp_" through,
  # and a token with a trailing CR (a CRLF line in ~/.bash_profile), and both
  # then fail at the step-7 login, after npm and GitHub have shipped. The class
  # is the registry's own (^(ghp|github_pat)_[a-zA-Z0-9_]+$), classic-only.
  if ! [[ "$PREFLIGHT_REGISTRY_TOKEN" =~ ^ghp_[A-Za-z0-9_]+$ ]]; then
    if [ -n "${MCP_REGISTRY_TOKEN:-}" ]; then
      fail "MCP_REGISTRY_TOKEN is not a well-formed classic GitHub personal access token (ghp_ followed by letters, digits or _ -- no other kind, and no stray whitespace or CR, which a CRLF line in a shell profile leaves behind). The MCP Registry refuses gho_ and other kinds, and a fine-grained github_pat_ cannot be relied on for the io.github.YawLabs namespace, so step 7 would fail after npm and GitHub are already public. Nothing was changed."
    fi
    fail "MCP_REGISTRY_TOKEN is unset, and the gh CLI token step 7 would fall back on is not a classic personal access token (the MCP Registry refuses gh's gho_ OAuth token) -- step 7 would fail after npm and GitHub are already public. Set MCP_REGISTRY_TOKEN to a classic PAT (ghp_) with read:org from a YawLabs org Owner and re-run. Nothing was changed."
  fi
  unset PREFLIGHT_REGISTRY_TOKEN
fi

# ---- oam floor: drift and staleness ----
# The drift half also runs in the unit suite (src/oam-floor.test.ts). This adds
# the staleness half, which needs the network: a floor behind the latest oam
# release stops the release unless POSTGRES_MCP_ALLOW_STALE_OAM=1 is the
# deliberate way past it. A machine with no network is not a failure -- the
# check says so and continues.
if [ -f scripts/check-oam-floor.mjs ]; then
  echo ""
  node scripts/check-oam-floor.mjs || fail "oam floor check failed -- see above. Set POSTGRES_MCP_ALLOW_STALE_OAM=1 to release on the old floor deliberately."
fi

# ---- Yaw MCP floor: drift fails, staleness warns ----
# Drift (YAW_MCP_MIN vs the README claim and any @yawlabs/mcp-compliance
# devDependency) fails the release, and `npm test` also runs that half
# (src/yaw-mcp-floor.test.ts). A newer @yawlabs/mcp on npm is only a WARNING --
# nothing at runtime reads this floor -- so it prints and the release
# continues. Offline it says so and passes.
if [ -f scripts/check-yaw-mcp-floor.mjs ]; then
  YAW_FLOOR_OUT=$(node scripts/check-yaw-mcp-floor.mjs 2>&1) || { echo "$YAW_FLOOR_OUT"; fail "Yaw MCP floor drift -- see above."; }
  echo "$YAW_FLOOR_OUT"
  if echo "$YAW_FLOOR_OUT" | grep -q "WARNING"; then
    warn "Yaw MCP floor is behind the latest @yawlabs/mcp -- continuing"
  else
    info "Yaw MCP floor has no drift"
  fi
fi

RESUMING=false

# The branch to push to. Every push below used to hardcode `main`, so running
# this from any other branch pushed a STALE local main -- and if that main was
# behind origin, the push was rejected and the release died with a generic
# "git push failed" while the actual commit sat unpushed on the real branch.
# Resolve it here, from the branch actually checked out -- and re-read it at
# every later point that commits or pushes (assert_release_branch below).
RELEASE_BRANCH=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")
if [ -z "$RELEASE_BRANCH" ] || [ "$RELEASE_BRANCH" = "HEAD" ]; then
  fail "Could not determine the current branch (detached HEAD?). Check out a branch and re-run."
fi

# assert_release_branch <when>: fail unless the branch checked out NOW is still
# the one resolved above. Lint, the suite and the WSL matrix take minutes, and
# this checkout is shared: another session switching branch meanwhile used to
# put the bump commit and the tag on ITS branch while this script pushed the
# name cached above -- a no-op push that exits 0, and --follow-tags does not
# send a tag the pushed ref cannot reach. npm then published a version whose
# tag was not on origin.
assert_release_branch() {
  local now
  now=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")
  [ "$now" = "$RELEASE_BRANCH" ] && return 0
  fail "The checked-out branch changed from '$RELEASE_BRANCH' to '${now:-unknown}' while the release was running ($1).
  Another session switched branches in this checkout. Nothing has been pushed
  or published by this step. Check out '$RELEASE_BRANCH' again (or release from
  a worktree of your own) and re-run './release.sh ${VERSION}'."
}

# assert_tested_head <when>: fail unless HEAD is still the commit steps 1-2
# linted and tested (TESTED_HEAD, recorded right before step 1). The branch
# NAME staying put is not enough: another session committing to that same
# branch during the minutes-long lint + suite + matrix would otherwise have its
# commits carried into the bump commit's parent chain, tagged and published
# without ever being tested. Recorded per run, so a resume whose bump commit
# already exists from an earlier run is fine: that commit is HEAD when this run
# records TESTED_HEAD, and this run's checks test it.
assert_tested_head() {
  local now
  now=$(git rev-parse HEAD 2>/dev/null || echo "")
  [ "$now" = "$TESTED_HEAD" ] && return 0
  fail "HEAD moved from ${TESTED_HEAD} to ${now:-unknown} since lint and tests started ($1).
  Another session committed to '$RELEASE_BRANCH' in this checkout, so the commits
  now at HEAD were never linted or tested by this run. Nothing was committed,
  tagged or published. Review what landed (git log --oneline ${TESTED_HEAD}..HEAD),
  then re-run './release.sh ${VERSION}' (or release from a worktree of your own)."
}

# Releasing from a non-default branch tags a commit that is not on the default
# branch, which is almost always a mistake -- but not always (hotfix branches
# are real), so warn rather than block. RELEASE_BRANCH_OK=1 silences it.
DEFAULT_BRANCH=$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||')
DEFAULT_BRANCH="${DEFAULT_BRANCH:-main}"
if [ "$RELEASE_BRANCH" != "$DEFAULT_BRANCH" ] && [ "${RELEASE_BRANCH_OK:-}" != "1" ]; then
  warn "Releasing from '$RELEASE_BRANCH', not '$DEFAULT_BRANCH' -- the tag will point at a commit that may not be on $DEFAULT_BRANCH. Set RELEASE_BRANCH_OK=1 to silence."
fi

# ---- Optional: commit + push tracked changes before the release ----
# When a commit message is passed as $2 and the tree is dirty, run the pre-
# commit checklist (lint:fix + tsc + unit tests) and then commit only TRACKED
# changes (`git add -u`) -- never sweep untracked files, which can include
# .env / secrets. Push, then fall through to the existing clean-tree path
# below. The integration matrix runs again in step 2; we skip it here to
# keep the pre-commit fast (matrix gates the tag, not the feature commit).
if [ -n "$PRE_COMMIT_MSG" ] && [ -n "$(git status --porcelain)" ]; then
  CURRENT_STEP="pre-release commit (before step 1)"
  echo -e "${CYAN}Committing tracked changes before release...${NC}"
  npm run lint:fix >/dev/null || fail "lint:fix failed -- fix and re-run"
  npx tsc --noEmit         || fail "tsc failed -- fix type errors and re-run"
  npm test                 || fail "unit tests failed -- fix and re-run"
  assert_release_branch "before the pre-release commit"
  git add -u || fail "git add -u failed"
  if [ -z "$(git diff --cached --name-only)" ]; then
    info "Nothing staged after lint:fix -- skipping pre-release commit"
  else
    git commit -m "$PRE_COMMIT_MSG" || fail "git commit failed"
    git push origin "$RELEASE_BRANCH" \
      || fail "git push of the pre-release commit to '$RELEASE_BRANCH' was REJECTED (usually non-fast-forward: another session pushed while this ran).

  No tag exists yet, so the recovery is only the branch:

      git fetch origin
      git log --oneline HEAD..origin/${RELEASE_BRANCH}    # what landed meanwhile
      git rebase origin/${RELEASE_BRANCH}
      ./release.sh ${VERSION} \"${PRE_COMMIT_MSG}\"

  The commit itself already exists locally -- the re-run sees a clean tree and
  will not duplicate it."
    info "Pre-release commit pushed to $RELEASE_BRANCH: $PRE_COMMIT_MSG"
  fi
fi

# Read here, after the optional pre-release commit, and again at step 3: the
# version on disk is what decides between a fresh release and a resume.
CURRENT_VERSION=$(node -p "require('./package.json').version")
if [ "$CURRENT_VERSION" = "$VERSION" ]; then
  RESUMING=true
  # A resume may carry the files step 3 rewrites (the previous run can have
  # died before step 4 committed them) and nothing else. Step 4 commits only
  # those files, while `npm publish` rebuilds from the working tree, so any
  # other edit made between the two runs would be published without being in
  # the tagged commit.
  RESUME_DIRT=$(git status --porcelain | grep -vE '^.. (package\.json|package-lock\.json|server\.json|CHANGELOG\.md)$' || true)
  if [ -n "$RESUME_DIRT" ]; then
    fail "Resuming v${VERSION}, but the working tree has changes beyond the version-bump files:

$RESUME_DIRT

  Step 4 commits only package.json, package-lock.json, server.json and
  CHANGELOG.md, and npm publishes what is on disk -- these changes would ship
  without being in the tagged commit. Commit them (or pass \"commit message\"
  as the 2nd arg), or stash them, then re-run."
  fi
  info "Already at v${VERSION} - resuming"
else
  if [ -n "$(git status --porcelain)" ]; then
    fail "Working directory not clean. Commit or stash changes first (or pass \"commit message\" as the 2nd arg)."
  fi
  info "Current: v${CURRENT_VERSION} -> v${VERSION}"
fi

if [ "$RESUMING" != "true" ]; then
  echo ""
  echo -e "${YELLOW}About to release v${VERSION}. This will:${NC}"
  echo "  1. Run lint + tests"
  echo "  2. Build"
  echo "  3. Bump version in package.json"
  echo "  4. Commit, tag, and push"
  echo "  5. Publish to npm"
  echo "  6. Create GitHub release"
  echo "  7. Publish to MCP Registry"
  echo "  8. Verify"
  echo "  9. Post-publish smoke"
  echo ""
  if [ -t 0 ]; then
    read -p "Continue? (y/N) " -n 1 -r
    echo
    if [[ ! $REPLY =~ ^[Yy]$ ]]; then
      echo "Aborted."
      # A decline exits 0, which is indistinguishable from a completed release
      # by exit code alone. The sentinel is what tells the two apart in a
      # captured log, so every terminal path emits exactly one.
      echo "RELEASE_RESULT=ABORTED version=${VERSION}"
      exit 0
    fi
  elif [ "${RELEASE_YES:-}" = "1" ]; then
    info "RELEASE_YES=1 -- proceeding without confirmation"
  else
    # stdin is not a tty: honor a piped reply (`echo y |` proceeds, `echo n |`
    # aborts) instead of releasing unconditionally -- a piped decline used to
    # be read and honored before the tty-gate. -t 5 bounds the wait so an
    # open-but-silent pipe can't hang the release.
    REPLY=""
    IFS= read -r -t 5 -n 1 REPLY || true
    if [[ $REPLY =~ ^[Yy]$ ]]; then
      info "Non-interactive stdin -- proceeding on piped 'y'"
    else
      fail "Non-interactive stdin and no 'y' confirmation -- pipe 'y' or set RELEASE_YES=1 to release non-interactively."
    fi
  fi
fi

# =============================================================================
# Step 1: Lint
# =============================================================================
step 1 "Lint"

# The commit steps 1-2 vouch for. Recorded here, after the optional pre-release
# commit and the resume checks, and re-checked before anything is written
# (assert_tested_head).
TESTED_HEAD=$(git rev-parse HEAD) || fail "Could not read HEAD before lint"

npm run lint || fail "Lint failed"
info "Lint passed"

# =============================================================================
# Step 2: Test
# =============================================================================
step 2 "Test"

npm run build || fail "Build failed"
npm test || fail "Tests failed"
info "Unit tests passed"

# Integration matrix against PG15 + PG17 + PG18, run inside WSL Ubuntu
# (Windows-only until the matrix runner is portable to native Linux/Mac).
# Aborts the release on failure -- it's the only place the matrix has a real
# consumer, and this script is the only gate there is: a release cut on a
# machine without WSL Ubuntu ships without PG-version coverage (see the
# REQUIRE_MATRIX note below).
if command -v wsl >/dev/null 2>&1 && wsl --list --quiet 2>/dev/null | tr -d '\0' | grep -q Ubuntu; then
  # Translate the repo path into its WSL form (/mnt/<drive>/...). Ask MSYS for
  # the Windows path (`pwd -W`; `cygpath -m` under Cygwin) rather than
  # rewriting the POSIX one: Git Bash mounts more than drive letters -- /tmp is
  # %LOCALAPPDATA%\Temp -- so a repo there came through as /tmp/... untouched,
  # WSL had no such path, and the release aborted with "No such file or
  # directory". The /<drive>/ rewrite stays as the fallback for a shell that
  # offers neither.
  WIN_REPO="$(cd "$SCRIPT_DIR" && { pwd -W 2>/dev/null || cygpath -m "$SCRIPT_DIR" 2>/dev/null || echo "$SCRIPT_DIR"; })"
  WSL_REPO="$(echo "$WIN_REPO" | sed -E 's|^([A-Za-z]):/|/mnt/\L\1/|; s|^/([a-z])/|/mnt/\1/|')"
  MSYS_NO_PATHCONV=1 wsl -d Ubuntu -u root bash "${WSL_REPO}/scripts/wsl-test-matrix.sh" \
    || fail "Integration matrix failed (every PostgreSQL cluster in WSL Ubuntu is tested; see its output above) -- aborting release"
  info "Integration matrix passed on every PostgreSQL cluster in WSL Ubuntu"
elif [ "${REQUIRE_MATRIX:-}" = "1" ]; then
  # REQUIRE_MATRIX=1 turns the "WSL not detected" warning into a hard fail.
  # Default is still warn-only so contributors without WSL can tag -- the
  # unit suite above is then the only gate, and the matrix is a
  # pre-tag-best-effort on top. Set REQUIRE_MATRIX=1 when you specifically
  # want a real-PG-major signal before cutting a release.
  fail "REQUIRE_MATRIX=1 set but WSL Ubuntu not detected -- run scripts/wsl-test-matrix.sh manually or install WSL"
else
  warn "WSL Ubuntu not detected -- skipping integration matrix (set REQUIRE_MATRIX=1 to fail-fast; run scripts/wsl-test-matrix.sh manually before tagging)"
fi

# =============================================================================
# Step 3: Bump version
# =============================================================================
step 3 "Bump version to $VERSION"

# Steps 1 and 2 took minutes. Re-read what they could have outlived before
# anything is written: the branch (see assert_release_branch) and the version
# on disk, which the pre-flight read is no longer evidence of.
assert_release_branch "before the version bump"
assert_tested_head "before the version bump"

# server.json must satisfy the MCP Registry's own field limits BEFORE anything
# is written: before `npm version` dirties the tree, and long before the bump
# commit, the tag and npm publish. The registry checks these at step 7, which
# runs after the irreversible npm publish in step 5, so a violation would leave
# the version live on npm with no registry entry until a re-run -- which is
# what v0.18.0 hit: a 140-code-point description, refused with HTTP 422
# "expected length <= 100" after npm and GitHub had shipped. Ported from
# redis-mcp's release.sh guard; src/release-metadata.test.ts checks the same
# fields (and that the name is this repo's own) on every `npm test`. Limits
# from the 2025-12-11 schema server.json declares; lengths are CODE POINTS,
# which is what JSON Schema maxLength counts.
if [ -f server.json ]; then
  REGISTRY_FIELD_ERRS=$(node -e '
const j = require("./server.json");
const pkg = require("./package.json");
const cp = (v) => (typeof v === "string" ? [...v].length : -1);
const errs = [];
const dLen = cp(j.description);
if (dLen < 1) errs.push("description is missing or empty (registry requires 1-100 code points)");
else if (dLen > 100) errs.push("description is " + dLen + " code points, registry cap is 100 -- trim " + (dLen - 100));
if (j.title !== undefined) {
  const tLen = cp(j.title);
  if (tLen < 1 || tLen > 100) errs.push("title is " + (tLen < 0 ? "not a string" : tLen + " code points") + "; the registry allows 1-100");
}
const nLen = cp(j.name);
if (nLen < 3 || nLen > 200) errs.push("name is " + nLen + " code points; the registry allows 3-200");
else if (!/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/.test(j.name)) errs.push("name " + j.name + " does not match the registry pattern (namespace/server)");
if (pkg.mcpName !== undefined && j.name !== pkg.mcpName) errs.push("name is " + JSON.stringify(j.name) + ", but package.json mcpName is " + JSON.stringify(pkg.mcpName));
const p0 = (j.packages || [])[0] || {};
if (p0.registryType !== "npm") errs.push("packages[0].registryType is " + JSON.stringify(p0.registryType) + ", expected \"npm\"");
if (p0.identifier !== pkg.name) errs.push("packages[0].identifier is " + JSON.stringify(p0.identifier) + ", package.json name is " + JSON.stringify(pkg.name));
if (!p0.transport || p0.transport.type !== "stdio") errs.push("packages[0].transport.type must be \"stdio\"");
console.log(errs.join("; "));
') || fail "Could not read server.json to check the MCP Registry field limits -- is it valid JSON?"
  if [ -n "$REGISTRY_FIELD_ERRS" ]; then
    fail "server.json violates the MCP Registry schema: ${REGISTRY_FIELD_ERRS}. Fix it before releasing -- step 7 would otherwise refuse it AFTER step 5's npm publish."
  fi
  info "server.json passes the MCP Registry field limits"
fi

CURRENT_VERSION=$(node -p "require('./package.json').version")
if [ "$CURRENT_VERSION" = "$VERSION" ]; then
  info "Already at v${VERSION} - skipping"
else
  npm version "$VERSION" --no-git-tag-version
  info "Version bumped"
fi

# server.json is published to the MCP Registry in step 7 and must match the
# tag's version. This runs UNCONDITIONALLY (not inside the bump else above)
# so a resume run where package.json was bumped in a prior invocation still
# syncs server.json -- otherwise mcp-publisher tries to re-publish the
# previous version and gets 400 "cannot publish duplicate version".
# Idempotent: the inner if skips the write when server.json is already in
# sync, so a clean re-run produces no working-tree dirt.
if [ -f server.json ]; then
  CURRENT_SERVER_VERSION=$(jq -r '.version' server.json 2>/dev/null || echo "")
  if [ "$CURRENT_SERVER_VERSION" != "$VERSION" ]; then
    # Through mktemp, not a server.tmp beside it: a jq that failed here left an
    # empty untracked server.tmp in the repo, under `set -e` with package.json
    # already bumped.
    SERVER_TMP=$(mktemp)
    jq --arg v "$VERSION" '.version = $v | .packages[0].version = $v' server.json > "$SERVER_TMP" \
      || { rm -f "$SERVER_TMP"; fail "jq could not rewrite server.json to $VERSION -- see its error above"; }
    mv "$SERVER_TMP" server.json
    info "server.json synced to $VERSION"
  fi
fi

# Make sure CHANGELOG.md has a [$VERSION] entry BEFORE the bump commit, so the
# rewrite is committed with the version bump rather than left dirty in the
# working tree. This script used to bump package.json and server.json but
# never touch CHANGELOG.md, so shipped releases stayed filed under
# [Unreleased] -- 0.7.0 shipped with no entry at all, and 0.8.0 and 0.9.0
# both shipped with their notes still sitting under [Unreleased]. The helpers
# (see "CHANGELOG promotion" above) are idempotent, because this runs on
# resume too: an existing [$VERSION] entry is kept as is.
promote_changelog
assert_changelog_promoted

# =============================================================================
# Step 4: Commit, tag, and push
# =============================================================================
step 4 "Commit, tag, and push"

# Re-read, do not trust step 3's view: the commit lands on whatever is checked
# out NOW and carries whatever package.json says NOW.
assert_release_branch "before the bump commit"
assert_tested_head "before the bump commit"
PKG_VERSION_NOW=$(node -p "require('./package.json').version")
if [ "$PKG_VERSION_NOW" != "$VERSION" ]; then
  fail "package.json says ${PKG_VERSION_NOW}, not ${VERSION}, at the commit step -- something rewrote it after step 3. Nothing was committed, tagged or published. Check 'git status' and re-run."
fi

BUMP_FILES="package.json package-lock.json"
[ -f server.json ] && BUMP_FILES="$BUMP_FILES server.json"
# CHANGELOG.md is bumped above (Unreleased -> this version) and must ride
# the same commit, or the promotion is left as uncommitted working-tree dirt.
[ -f CHANGELOG.md ] && BUMP_FILES="$BUMP_FILES CHANGELOG.md"
# shellcheck disable=SC2086 # BUMP_FILES is a space-separated list of fixed names, split on purpose
if [ -n "$(git status --porcelain $BUMP_FILES 2>/dev/null)" ]; then
  git add $BUMP_FILES
  # Pathspec, not a bare commit: the index is shared with every other session in
  # this checkout, and a bare `git commit` would sweep whatever they staged into
  # the release commit. With paths, git commits only these files' contents.
  git commit -m "v${VERSION}" -- $BUMP_FILES || fail "git commit of the version bump failed -- nothing was tagged or published"
  info "Committed version bump"
  # Close the gap between assert_tested_head and the commit: the tag must land
  # on the tested commit's direct child, never on someone else's commit. HEAD
  # is read ONCE and that value is what gets checked AND tagged -- a second
  # read could pick up a commit that landed in between.
  BUMP_SHA=$(git rev-parse HEAD) || fail "Could not read HEAD after the bump commit -- nothing was tagged or pushed"
  [ "$(git rev-parse "${BUMP_SHA}^" 2>/dev/null)" = "$TESTED_HEAD" ] \
    || fail "The commit at HEAD (${BUMP_SHA}) is not the bump commit on top of the tested commit ${TESTED_HEAD} -- another session committed to '$RELEASE_BRANCH' around the bump. The bump commit exists locally; nothing was tagged or pushed. Review git log --oneline ${TESTED_HEAD}..HEAD and re-run."
  RELEASE_SHA="$BUMP_SHA"
else
  info "Nothing to commit"
  assert_tested_head "before tagging"
  # The tested commit itself, not a fresh read of HEAD (see above).
  RELEASE_SHA="$TESTED_HEAD"
fi
if git tag -l "v${VERSION}" | grep -q "v${VERSION}"; then
  # Re-entrancy guard. A run that dies between `git tag` and `git push`
  # leaves the tag behind; the operator then fetches and rebases or resets --
  # exactly what the push-rejected remedy below tells them to do -- which
  # rewrites or discards the commit that tag points at. On the re-run the tag
  # is an ORPHAN, and "tag already exists" used to be treated as success:
  # npm would publish THIS working tree while step 6 cut the GitHub release
  # from a commit that is on no branch. Two artifacts, two different trees,
  # one version number.
  TAG_COMMIT=$(git rev-parse "v${VERSION}^{}")
  if [ "$TAG_COMMIT" != "$RELEASE_SHA" ]; then
    if git merge-base --is-ancestor "$TAG_COMMIT" "$RELEASE_SHA"; then
      DRIFT="behind HEAD (still an ancestor -- commits were added after the tag was created)"
    else
      DRIFT="NOT an ancestor of HEAD -- its commit was rewritten or discarded (rebase / reset / amend) and is now orphaned"
    fi
    # Whether the tag also reached origin decides which recovery is safe, so
    # look it up instead of making the operator guess. Best-effort: a network
    # failure here must not replace the real error with a git one.
    TAG_ON_ORIGIN=$(git ls-remote --tags origin "refs/tags/v${VERSION}" 2>/dev/null | awk '{print $1}' || true)
    if [ -n "$TAG_ON_ORIGIN" ]; then
      REMOTE_STATE="  origin ALSO has tag v${VERSION}, at ${TAG_ON_ORIGIN}. Anything built from it
  downstream (GitHub release, MCP Registry entry, anyone who fetched) already
  points at the wrong commit -- prefer cutting the next patch version over
  moving a tag that is already public."
    else
      REMOTE_STATE="  origin does NOT have tag v${VERSION} yet, so nothing downstream has seen it
  -- deleting and recreating it locally is safe."
    fi
    fail "Local tag v${VERSION} points at ${TAG_COMMIT}, but the commit about to be
  released is ${RELEASE_SHA}. The tag is ${DRIFT}.

${REMOTE_STATE}

  Recover, EITHER move the tag onto the commit being released:

      git tag -d v${VERSION}
      git push origin :refs/tags/v${VERSION}   # ONLY if origin has it, per above
      ./release.sh ${VERSION}

  OR -- the safe option once the tag is public -- leave the bad tag alone and
  cut the next patch version instead:

      ./release.sh <next-patch>

  Refusing to publish npm from ${RELEASE_SHA} while the GitHub release would be
  cut from ${TAG_COMMIT}."
  fi
  info "Tag v${VERSION} already exists and points at the commit being released"
else
  # Annotated (-a) so --follow-tags below picks it up; lightweight tags are
  # ignored by --follow-tags and would silently fail to publish. On
  # RELEASE_SHA explicitly, so the tag is the commit every check above saw.
  git tag -a "v${VERSION}" -m "v${VERSION}" "$RELEASE_SHA"
  info "Tag v${VERSION} created"
fi

# The object origin has under refs/tags/v<version>, or nothing. Matched on the
# ref name, so a peeled `^{}` line can never be read as the tag. A failing
# ls-remote fails the pipeline (pipefail): each caller says what that means.
origin_tag_sha() {
  git ls-remote --tags origin "refs/tags/v${VERSION}" | awk -v ref="refs/tags/v${VERSION}" '$2 == ref {print $1}'
}

# --follow-tags pushes only annotated tags reachable from the pushed commits,
# not every local tag. Avoids accidentally publishing dangling experimental
# tags that happen to be lying around.
# Tag-drift safety: refuse to push if origin already has a tag at this name
# pointing to a different commit (rewound tag elsewhere, parallel release race).
# Without this check, `git push --follow-tags` SILENTLY skips updating the
# tag on origin (the tag exists, no fast-forward happens). The main push
# reports success, but origin's tag stays at the old SHA -- and the later
# `gh release create` step then creates a GitHub release linked to that
# stale commit while npm carries the new one.
# No stderr suppression and an explicit failure branch: under `set -euo
# pipefail` a failing ls-remote (network blip, auth) inside the command
# substitution would otherwise kill the script with only the generic
# ERR-trap line and git's actual error discarded.
ORIGIN_TAG_SHA=$(origin_tag_sha) \
  || fail "Could not query origin for tag v${VERSION} (network or auth failure -- see git's error above). Resolve and re-run."
LOCAL_TAG_SHA=$(git rev-parse "v${VERSION}")
if [ -n "$ORIGIN_TAG_SHA" ]; then
  if [ "$ORIGIN_TAG_SHA" != "$LOCAL_TAG_SHA" ]; then
    fail "Tag v${VERSION} exists on origin at $ORIGIN_TAG_SHA but local tag points to $LOCAL_TAG_SHA -- resolve the drift before re-running"
  fi
fi

# Last look before the push: the branch name pushed below must still be the
# one checked out, and its tip the commit that was tagged. Otherwise the push
# sends a ref the tag is not reachable from, exits 0, and leaves the tag here.
assert_release_branch "before the push"
HEAD_NOW=$(git rev-parse HEAD)
if [ "$HEAD_NOW" != "$RELEASE_SHA" ]; then
  fail "HEAD moved from ${RELEASE_SHA} to ${HEAD_NOW} between tagging and pushing -- another session committed or reset in this checkout. Nothing was pushed or published. Inspect 'git log --oneline -5', then re-run './release.sh ${VERSION}' (it refuses a tag that no longer matches HEAD and says how to recover)."
fi

git push origin "$RELEASE_BRANCH" --follow-tags \
  || fail "git push of '$RELEASE_BRANCH' was REJECTED. The recurring cause is non-fast-forward:
  another session pushed to '$RELEASE_BRANCH' while this release was running.

  Nothing after this ran -- npm publish, the GitHub release and the MCP Registry
  publish have NOT happened. The bump commit and the annotated tag v${VERSION}
  DO exist locally, and the tag MAY ALSO have reached origin: this push is not
  atomic, so a rejected branch ref does not roll back an accepted tag ref.
  Check both before rewriting anything:

      git fetch origin
      git log --oneline HEAD..origin/${RELEASE_BRANCH}     # what landed meanwhile
      git ls-remote --tags origin refs/tags/v${VERSION}    # empty => tag is local-only

  Then EITHER replay the bump commit on top of what landed:

      git tag -d v${VERSION}
      git push origin :refs/tags/v${VERSION}   # ONLY if ls-remote found it
      git rebase origin/${RELEASE_BRANCH}
      ./release.sh ${VERSION}

  OR, if the bump commit is the only local work and rebasing is messier than
  letting the script rebuild it, discard it:

      git tag -d v${VERSION}
      git push origin :refs/tags/v${VERSION}   # ONLY if ls-remote found it
      git reset --hard origin/${RELEASE_BRANCH}
      ./release.sh ${VERSION}

  Delete the tag in EITHER path: rebase and reset both move the commit out from
  under it, and the re-run refuses to proceed on a tag that no longer matches
  the commit being released."

# The push exiting 0 is not the tag being on origin: --follow-tags sends a tag
# only when the pushed ref reaches it, and a protected-tag rule can refuse the
# tag while accepting the branch. Everything after this publishes under the
# version, and step 6 would otherwise create a missing tag itself, from the
# default branch head. Read it back.
PUSHED_TAG_SHA=$(origin_tag_sha) \
  || fail "Could not read tag v${VERSION} back from origin after the push (network or auth failure -- see git's error above). Nothing is published yet. Re-run once origin answers."
if [ "$PUSHED_TAG_SHA" != "$LOCAL_TAG_SHA" ]; then
  fail "The push exited 0, but origin has ${PUSHED_TAG_SHA:-no tag} for v${VERSION} where the local tag is ${LOCAL_TAG_SHA}.
  npm publish, the GitHub release and the MCP Registry publish have NOT run.
  Push the tag itself, read git's answer, then re-run:

      git push origin refs/tags/v${VERSION}
      ./release.sh ${VERSION}"
fi
info "Pushed $RELEASE_BRANCH + tag v${VERSION} to origin (tag read back: ${PUSHED_TAG_SHA})"

# =============================================================================
# Step 5: Publish to npm
# =============================================================================
step 5 "Publish to npm"
# One publish path: this workstation, with the automation token in ~/.npmrc.
# There is no CI to hand off to.
if npm_version_live; then PUBLISHED_VERSION="$VERSION"; else PUBLISHED_VERSION=""; fi
if [ "$PUBLISHED_VERSION" = "$VERSION" ]; then
  info "v${VERSION} already published on npm - skipping"
else
  # `npm publish` packs the WORKING TREE (prepublishOnly rebuilds dist from
  # it), not the tag. Re-read both right here: what is about to be published
  # must be the tagged commit with nothing on top.
  PUBLISH_HEAD=$(git rev-parse HEAD)
  PUBLISH_TAG_COMMIT=$(git rev-parse "v${VERSION}^{}")
  if [ "$PUBLISH_HEAD" != "$PUBLISH_TAG_COMMIT" ]; then
    fail "HEAD is ${PUBLISH_HEAD}, but tag v${VERSION} is ${PUBLISH_TAG_COMMIT} -- the checkout moved after the tag was pushed. npm has NOT been published. Check out v${VERSION}'s commit (or its branch) and re-run './release.sh ${VERSION}'."
  fi
  PUBLISH_DIRT=$(git status --porcelain)
  if [ -n "$PUBLISH_DIRT" ]; then
    fail "The working tree changed after v${VERSION} was tagged, and npm publishes what is on disk:

$PUBLISH_DIRT

  npm has NOT been published. Commit or stash these, check that HEAD is still
  the tagged commit, and re-run './release.sh ${VERSION}'."
  fi
  # Retry only on EOTP/EAUTH/OTP for fresh WebAuthn sessions; an E403 "cannot
  # publish over" is the skip above arriving late; fail fast on everything else.
  ATTEMPT=1
  MAX_ATTEMPTS=3
  NPM_ALREADY_THERE=false
  while true; do
    PUBLISH_LOG=$(mktemp)
    if npm publish --access public 2>&1 | tee "$PUBLISH_LOG"; then
      rm -f "$PUBLISH_LOG"
      break
    fi
    # npm's own word that the version is already there: the E403 "You
    # cannot publish over the previously published versions". Reachable
    # when the skip check above missed a version npm holds -- its read
    # path lagging the write, or this host unable to read it -- which is
    # the state an immediate re-run after a failed later step starts from.
    # Treated as the skip it should have been, not as a token problem.
    if grep -q 'cannot publish over the previously published versions' "$PUBLISH_LOG"; then
      rm -f "$PUBLISH_LOG"
      NPM_ALREADY_THERE=true
      break
    fi
    if ! grep -qE 'EOTP|EAUTH|one-time password|OTP' "$PUBLISH_LOG"; then
      rm -f "$PUBLISH_LOG"
      # Do NOT recommend `npm login --auth-type=web` here: it OVERWRITES the
      # automation token in ~/.npmrc with a WebAuthn-bound session, and the
      # next publish then EOTPs on a challenge no script can answer. E401/E404
      # means the automation token is missing or wrong -- restore it.
      fail "npm publish failed (non-OTP error -- see output above).

  If the error was E401 or E404, the automation token in ~/.npmrc is dead.
  npm answers an UNAUTHORIZED PUT with 404, not 401, so 'could not be found
  or you do not have permission' here almost always means 'not authorized'
  -- the package is fine. Confirm which it is:

      npm whoami          # E401 => the token is dead

  Fix: mint a NEW automation token (npmjs.com -> Access Tokens -> Generate
  -> Automation), then write these two lines to ~/.npmrc:

      @yawlabs:registry=https://registry.npmjs.org/
      //registry.npmjs.org/:_authToken=npm_YOURTOKEN

  Do NOT run 'npm login --auth-type=web'. It OVERWRITES the automation token
  with a 2FA-bound web session; the next publish then EOTPs on a WebAuthn
  challenge no script can answer."
    fi
    rm -f "$PUBLISH_LOG"
    if [ $ATTEMPT -ge $MAX_ATTEMPTS ]; then
      fail "npm publish failed after $MAX_ATTEMPTS OTP-class attempts. WebAuthn session may not be propagating."
    fi
    warn "npm publish attempt $ATTEMPT EOTPed -- waiting 30s for WebAuthn session to propagate"
    ATTEMPT=$((ATTEMPT + 1))
    sleep 30
  done
  if [ "$NPM_ALREADY_THERE" = "true" ]; then
    warn "npm already holds @yawlabs/postgres-mcp@${VERSION} (its E403 said so) though the pre-publish read did not show it -- treating the publish as done"
  else
    info "Published @yawlabs/postgres-mcp@${VERSION} to npm (workstation)"
  fi
fi

# =============================================================================
# Step 6: Create GitHub release
# =============================================================================
step 6 "Create GitHub release"

if gh release view "v${VERSION}" >/dev/null 2>&1; then
  info "GitHub release v${VERSION} already exists - skipping"
else
  PREV_TAG=$(git tag --sort=-v:refname | grep -A1 "^v${VERSION}$" | tail -1)
  NOTES=$(release_notes "$PREV_TAG")

  # --notes-file, not --notes: the body is a whole CHANGELOG section, and
  # passing that as a command-line ARGUMENT exceeds the ~32kB CreateProcess
  # limit on Windows -- `gh: Argument list too long`, exit 126. That killed
  # step 6 of tailscale-mcp's v0.21.0 release AFTER npm had published, and
  # mcp-compliance hit it at 62kB. A file has no such limit anywhere.
  NOTES_FILE=$(mktemp)
  printf '%s\n' "$NOTES" > "$NOTES_FILE"
  # --verify-tag: without it gh CREATES a tag that origin lacks, from the
  # default branch head -- a commit without the bump. Step 4 read the tag back
  # from origin; this keeps step 6 from papering over it if that ever regresses.
  gh release create "v${VERSION}" \
    --verify-tag \
    --title "v${VERSION}" \
    --notes-file "$NOTES_FILE"
  rm -f "$NOTES_FILE"
  info "GitHub release created (notes from CHANGELOG.md [${VERSION}])"
fi

# --- npm propagation gate (part of step 7, deliberately not a step of its own) ---
#
# `npm publish` returns as soon as the registry ACCEPTS the tarball, but the
# version is not immediately readable from the CDN-backed read path. The MCP
# Registry validates by READING the package, so a registry publish that runs
# straight after `npm publish` can fail with "version 'X' was not found
# (status: 404)". ssh-mcp v0.15.3 failed exactly that way, and aws-mcp did on
# three consecutive releases (2.2.0, 2.2.1, 2.2.2). Each recovered only by
# waiting and re-running, i.e. the release cost two invocations and a human
# in the loop.
#
# Polling here makes one invocation enough (ported from aws-mcp's release.sh).
# Three deliberate choices:
#
#   * npm_version_live (curl), not `npm view`. `npm view` reads the whole
#     packument, which Cloudflare's edge caches for up to 5 min (npm's own
#     revalidation does not get past it), so a poll through it can keep
#     reporting the pre-publish answer well after the version is live -- the
#     loop would then outlast the condition it is waiting on.
#   * The same path the MCP Registry fetches. Its npm validator requests
#     <base>/url.PathEscape(name)/<version>, and Go's PathEscape turns the scope
#     slash into %2F (`@yawlabs%2Fpkg`, the `@` left bare). npm_version_live
#     adds an ignored `_` cache-buster query. Today that makes no difference,
#     because this document is served uncached. If the edge ever did cache it,
#     this gate would read origin while the validator read the edge, so step 7's
#     retry loop, not this gate, is the backstop for that gap.
#   * WARN, never fail, on timeout. If propagation is genuinely stuck, letting
#     mcp-publisher run produces its own precise error naming the version and
#     status; a timeout message from this loop would replace that with something
#     strictly less informative. This gate can only make the release faster,
#     never worse than it was before it existed.
if [ "${SKIP_NPM_WAIT:-}" = "1" ]; then
  warn "SKIP_NPM_WAIT=1 -- not waiting for npm to serve v${VERSION}"
elif ! command -v curl >/dev/null 2>&1; then
  warn "curl not found -- skipping the npm propagation wait; step 7 may 404 on a fresh publish"
else
  PKG_NAME=$(node -p "require('./package.json').name")
  # 600 s: the @yawlabs/fetch-mcp 0.8.2 release (2026-09-29) spent 295 s of
  # the 300 s this used to be waiting for npm to serve its new version.
  NPM_WAIT_TIMEOUT_S=${NPM_WAIT_TIMEOUT_S:-600}
  NPM_WAITED_S=0
  # 5s: this is a remote read on a minutes-scale wait, so a tighter spin buys
  # nothing. (Under MSYS every `sleep` forks a process -- ~0.1s each -- which is
  # noise at this interval but the reason not to poll sub-second.)
  while [ "$NPM_WAITED_S" -lt "$NPM_WAIT_TIMEOUT_S" ]; do
    if npm_version_live; then
      break
    fi
    sleep 5
    NPM_WAITED_S=$((NPM_WAITED_S + 5))
  done
  if [ "$NPM_WAITED_S" -ge "$NPM_WAIT_TIMEOUT_S" ]; then
    warn "npm still does not serve ${PKG_NAME}@${VERSION} after ${NPM_WAIT_TIMEOUT_S}s -- continuing anyway so the registry step can report the precise error"
  elif [ "$NPM_WAITED_S" -gt 0 ]; then
    info "npm is serving v${VERSION} (waited ${NPM_WAITED_S}s for propagation)"
  else
    info "npm is already serving v${VERSION}"
  fi
fi

# =============================================================================
# Step 7: Publish to the Official MCP Registry
# =============================================================================
# Downstream catalogs (Glama, PulseMCP, mcpservers.org) auto-source from the
# Official MCP Registry; publishing here is what makes the new version visible
# to them. server.json was already bumped in step 3 so the version matches the
# tag.
# mcp_bounded <command...>: run one mcp-publisher call -- a login or a publish
# -- with a time limit, so a registry that never answers cannot hang the
# release. mcp-publisher sends with a bare Go http.Client: Go's default
# transport gives up on a dial after 30 s and on a TLS handshake after 10 s,
# but waits for the answer with no limit at all. The limit here is
# MCP_PUBLISH_TIMEOUT_S seconds (default 90; 0 turns it off), then TERM, then
# KILL MCP_PUBLISH_KILL_AFTER_S seconds later (default 10; at least 1, since
# timeout(1) reads 0 as never), through coreutils timeout(1). --foreground
# keeps mcp-publisher in the terminal's process group, so Ctrl-C still reaches
# it. Git Bash and most glibc distributions ship GNU timeout, Ubuntu 26.04 LTS
# ships uutils' compatible one (its banner also says coreutils), and macOS
# gets it as gtimeout from Homebrew coreutils. BusyBox (Alpine) and Windows'
# own timeout.exe are different programs, which is why the version banner is
# checked. Without a coreutils timeout the call runs unbounded, and a warning
# says so. A call the limit stopped exits 124 -- or 137 when the KILL was
# needed, on newer coreutils such as GNU 9.4 (Git Bash's 8.32 exits 124 even
# then) -- prints a line on stderr saying so, and sets MCP_BOUNDED_STOPPED.
mcp_timeout_setup() {
  MCP_TIMEOUT_READY=1
  MCP_PUBLISH_TIMEOUT_S="${MCP_PUBLISH_TIMEOUT_S:-90}"
  case "$MCP_PUBLISH_TIMEOUT_S" in
    '' | *[!0-9]*)
      warn "MCP_PUBLISH_TIMEOUT_S='${MCP_PUBLISH_TIMEOUT_S}' is not whole seconds -- using 90" >&2
      MCP_PUBLISH_TIMEOUT_S=90
      ;;
  esac
  local kill_after="${MCP_PUBLISH_KILL_AFTER_S:-10}"
  case "$kill_after" in
    '' | *[!0-9]*) kill_after=0 ;;
  esac
  if [ "$kill_after" -eq 0 ]; then
    warn "MCP_PUBLISH_KILL_AFTER_S='${MCP_PUBLISH_KILL_AFTER_S}' is not whole seconds above 0 -- using 10" >&2
    kill_after=10
  fi
  MCP_PUBLISH_KILL_AFTER_S="$kill_after"
  MCP_TIMEOUT_BIN=""
  local t
  for t in timeout gtimeout; do
    command -v "$t" >/dev/null 2>&1 || continue
    case "$("$t" --version 2>/dev/null || true)" in
      *coreutils*)
        MCP_TIMEOUT_BIN="$t"
        break
        ;;
    esac
  done
  if [ -z "$MCP_TIMEOUT_BIN" ]; then
    warn "Neither timeout nor gtimeout on PATH is the coreutils one -- a registry that never answers would hang the MCP Registry step" >&2
  fi
}
mcp_bounded() {
  [ -n "${MCP_TIMEOUT_READY:-}" ] || mcp_timeout_setup
  MCP_BOUNDED_STOPPED=""
  if [ -z "$MCP_TIMEOUT_BIN" ]; then
    "$@"
    return
  fi
  local rc=0
  "$MCP_TIMEOUT_BIN" --foreground -k "$MCP_PUBLISH_KILL_AFTER_S" "$MCP_PUBLISH_TIMEOUT_S" "$@" || rc=$?
  if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then
    MCP_BOUNDED_STOPPED=1
    echo "mcp-publisher did not answer within ${MCP_PUBLISH_TIMEOUT_S}s -- stopped it" >&2
  fi
  return "$rc"
}
# mcp_login_fail <message>: fail on a login that did not go through, with
# <message> -- unless the time limit stopped it. That is the registry not
# answering, not a bad credential, and the failure says so instead.
mcp_login_fail() {
  if [ -n "${MCP_BOUNDED_STOPPED:-}" ]; then
    fail "The MCP Registry did not answer the mcp-publisher login within ${MCP_PUBLISH_TIMEOUT_S}s -- npm + GitHub release succeeded, but the MCP Registry step did not. Retry the step (re-run the script) once the registry answers."
  fi
  fail "$1"
}
# The first mcp_bounded call sets the limit up; a value inherited from the
# environment must not stand in for that.
MCP_TIMEOUT_READY=""

step 7 "Publish to MCP Registry"

if [ ! -f server.json ]; then
  info "No server.json -- not an MCP server, skipping registry publish"
else
  # server.json is what mcp-publisher sends, and steps 3-6 ran in between, so
  # read it again here rather than trusting step 3's write: a registry entry
  # for a version npm does not have is not something a re-run can take back.
  SERVER_VERSION_NOW=$(jq -r '"\(.version) \(.packages[0].version)"' server.json 2>/dev/null || echo "")
  if [ "$SERVER_VERSION_NOW" != "$VERSION $VERSION" ]; then
    fail "server.json says '${SERVER_VERSION_NOW}' (version, packages[0].version), not ${VERSION} for both, at step 7 -- something rewrote it after step 3. npm + GitHub release succeeded, the MCP Registry step did not run: restore server.json and re-run."
  fi

  # mcp-publisher, pinned to one release and checked against that release's
  # sha256 before it ever runs. It used to come from releases/latest with no
  # checksum: the release took whatever upstream had published that hour, and
  # a swapped asset would have run with the registry token. Pinned at 1.8.23
  # on 2026-12-09: the MCP Registry tightened GitHub auth on 2026-12-06
  # (GHSA-gffq-g4jm-4rph, registry v1.8.22), and 1.8.23 is the publisher
  # verified against it (it published ctxlint 0.31.0). The previous pin,
  # 1.7.9, predates that change. The hashes are the release's own
  # registry_1.8.23_checksums.txt, which agree with the asset digests GitHub
  # reports (gh api repos/modelcontextprotocol/registry/releases/tags/v1.8.23).
  # The default cache below is replaced whenever it reports any other version,
  # so an older cached binary is never reused after a bump.
  # To move the pin, take all six from the new release's checksums file. The
  # OS/arch detection handles Linux, macOS, and Git Bash on Windows (MINGW/MSYS
  # uname -s starts with "mingw" / "msys").
  MCP_PUBLISHER_VERSION="1.8.23"
  mcp_publisher_sha256() {
    case "$1" in
      darwin_amd64)  echo 6f322f40c026617fa52d12fc759a180cb39a1b5faa4f6952d214985cb5dbb734 ;;
      darwin_arm64)  echo 8de65360d7f6334132f71418459eed525932f57f664bfaf1b9923b9df35c3a00 ;;
      linux_amd64)   echo d338561760933e87af6dfce4673b0b9e76d2bb7b954f8d090a9285a77a2d449c ;;
      linux_arm64)   echo e51a5525015dafba9ec38a5a2efc624b9a224c0a5f6263332656b6e7ed53edf8 ;;
      windows_amd64) echo 69addf31645af2fb8f2ca488efb5176237441f4b18e36f4fd55f9520a8980bcc ;;
      windows_arm64) echo fb9ca557dcdcf13936b50f1ad06049c728d26c0682d99ce1ffc186bdcb2bbdd6 ;;
      *) return 1 ;;
    esac
  }
  # The version line a pinned binary prints: "<date> <time> mcp-publisher
  # 1.8.23 (commit: ...)". Empty when it prints nothing or will not run.
  mcp_publisher_version_line() {
    "$1" --version 2>&1 | grep -m1 -o "mcp-publisher [0-9][0-9.]* " || true
  }
  # MCP_PUBLISHER names a binary deliberately, so it is used as given. The
  # default cache is replaced when it holds any other version: the pin would
  # mean nothing on the one machine that already has a binary.
  MP="${MCP_PUBLISHER:-$HOME/.local/bin/mcp-publisher}"
  MP_NEED_DOWNLOAD=false
  if ! [ -x "$MP" ]; then
    [ -z "${MCP_PUBLISHER:-}" ] || fail "MCP_PUBLISHER=$MP is not an executable file -- unset it to download the pinned mcp-publisher ${MCP_PUBLISHER_VERSION}"
    info "mcp-publisher not found at $MP -- downloading ${MCP_PUBLISHER_VERSION}"
    MP_NEED_DOWNLOAD=true
  elif [ -z "${MCP_PUBLISHER:-}" ]; then
    MP_HAVE=$(mcp_publisher_version_line "$MP")
    if [ "$MP_HAVE" != "mcp-publisher ${MCP_PUBLISHER_VERSION} " ]; then
      info "mcp-publisher at $MP is '${MP_HAVE:-no version output}', not ${MCP_PUBLISHER_VERSION} -- replacing it"
      MP_NEED_DOWNLOAD=true
    fi
  else
    warn "MCP_PUBLISHER=$MP -- using it as given, without the ${MCP_PUBLISHER_VERSION} pin or its checksum"
  fi
  if [ "$MP_NEED_DOWNLOAD" = "true" ]; then
    mkdir -p "$(dirname "$MP")"
    OS_RAW=$(uname -s | tr '[:upper:]' '[:lower:]')
    case "$OS_RAW" in mingw*|msys*|cygwin*) OS=windows ;; *) OS="$OS_RAW" ;; esac
    ARCH=$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/')
    MP_WANT_SHA=$(mcp_publisher_sha256 "${OS}_${ARCH}") \
      || fail "No pinned mcp-publisher ${MCP_PUBLISHER_VERSION} checksum for ${OS}/${ARCH} -- install one yourself and point MCP_PUBLISHER at it"
    if command -v sha256sum >/dev/null; then
      MP_SHA_CMD="sha256sum"
    elif command -v shasum >/dev/null; then
      MP_SHA_CMD="shasum -a 256"
    else
      fail "Neither sha256sum nor shasum is on PATH -- cannot verify the mcp-publisher download, so it was not run"
    fi
    TMP=$(mktemp -d)
    # -f: without it a 404 (an OS/arch the release has no asset for) saves the
    # error page, exits 0, and surfaces below as a checksum mismatch.
    curl -fsSL -o "$TMP/mp.tar.gz" \
      "https://github.com/modelcontextprotocol/registry/releases/download/v${MCP_PUBLISHER_VERSION}/mcp-publisher_${OS}_${ARCH}.tar.gz" \
      || { rm -rf "$TMP"; fail "Failed to download mcp-publisher ${MCP_PUBLISHER_VERSION} (${OS}/${ARCH})"; }
    # Fail closed: an empty or unreadable hash is a mismatch too. Checked on
    # the tarball before tar reads it, so nothing from a bad download is
    # extracted, let alone run.
    # On stdin, so the output is "<hash>  -": sha256sum prefixes the line with
    # a backslash for a file name that holds one.
    MP_GOT_SHA=$($MP_SHA_CMD < "$TMP/mp.tar.gz" 2>/dev/null | cut -d' ' -f1 || true)
    if [ "$MP_GOT_SHA" != "$MP_WANT_SHA" ]; then
      rm -rf "$TMP"
      fail "mcp-publisher ${MCP_PUBLISHER_VERSION} (${OS}/${ARCH}) checksum mismatch: expected ${MP_WANT_SHA}, got ${MP_GOT_SHA:-nothing} -- not installed and not run. npm + GitHub release succeeded; the MCP Registry step did not."
    fi
    tar xzf "$TMP/mp.tar.gz" -C "$TMP" || { rm -rf "$TMP"; fail "Failed to extract mcp-publisher tarball"; }
    if [ -f "$TMP/mcp-publisher.exe" ]; then
      mv "$TMP/mcp-publisher.exe" "$MP"
    else
      mv "$TMP/mcp-publisher" "$MP"
    fi
    rm -rf "$TMP"
    chmod +x "$MP" 2>/dev/null || true
    # Read back what was installed, not what was meant to be.
    MP_HAVE=$(mcp_publisher_version_line "$MP")
    [ "$MP_HAVE" = "mcp-publisher ${MCP_PUBLISHER_VERSION} " ] \
      || fail "Installed mcp-publisher at $MP reports '${MP_HAVE:-no version output}', not ${MCP_PUBLISHER_VERSION}"
    info "mcp-publisher ${MCP_PUBLISHER_VERSION} installed at $MP (sha256 verified)"
  fi

  # OIDC auth (used by the old release.yml) only works inside Actions; locally
  # we use a GitHub PAT via `login github`, handed over in MCP_GITHUB_TOKEN. At login the registry
  # reads the org roles this token can see, and grants io.github.YawLabs/* only
  # to a YawLabs org Owner (read:org lets it read them; so do repo, user,
  # write:org and admin:org). It enforces the grant only at publish: a token
  # that cannot read the roles still logs in, and the publish gets a 403.
  # Fall back to gh CLI's token if MCP_REGISTRY_TOKEN is unset. The registry
  # accepts only a personal access token, and pre-flight lets only a classic ghp_ one through, so the fallback
  # works only when gh itself holds one (GH_TOKEN / GITHUB_TOKEN set to a PAT,
  # or a PAT stored with `gh auth login --with-token`);
  # gh's own gho_ OAuth token is refused, and pre-flight stops on it before
  # step 1 rather than here.
  # Track which source supplied the token so a login failure names the thing
  # the operator actually controls instead of an env var they never set.
  TOKEN_SOURCE="env"
  if [ -z "${MCP_REGISTRY_TOKEN:-}" ]; then
    MCP_REGISTRY_TOKEN="$(gh auth token 2>/dev/null || true)"
    TOKEN_SOURCE="gh-cli"
  fi
  if [ -z "${MCP_REGISTRY_TOKEN:-}" ]; then
    fail "MCP_REGISTRY_TOKEN unset and 'gh auth token' returned nothing -- set MCP_REGISTRY_TOKEN to a classic GitHub PAT (ghp_) with read:org from a YawLabs org Owner and re-run."
  fi
  # stdout stays quiet; stderr passes through so mcp-publisher's own
  # diagnostic isn't hidden behind the generic fail message.
  # The token goes in through MCP_GITHUB_TOKEN, which mcp-publisher reads when
  # -token is empty (cmd/publisher/auth/github-at.go, through 1.8.23), not on
  # the command line, where any local process listing could read it.
  if ! MCP_GITHUB_TOKEN="$MCP_REGISTRY_TOKEN" mcp_bounded "$MP" login github >/dev/null; then
    if [ "$TOKEN_SOURCE" = "gh-cli" ]; then
      mcp_login_fail "mcp-publisher login failed using the gh CLI session token (MCP_REGISTRY_TOKEN was unset) -- its output is above. A 401 there is the registry refusing the token exchange: most often that PAT is invalid or expired (renew it, or set MCP_REGISTRY_TOKEN to a fresh one), though the registry answers 401 when GitHub's own API fails too. A 429, a 5xx or a connection error is the registry or the network. npm + GitHub release succeeded: retry the step (re-run the script) once the cause is fixed."
    else
      mcp_login_fail "mcp-publisher login failed -- its output is above. A 401 there is the registry refusing the token exchange: most often MCP_REGISTRY_TOKEN is invalid or expired, though the registry answers 401 when GitHub's own API fails too. A 429, a 5xx or a connection error is the registry or the network. npm + GitHub release succeeded: retry the step (re-run the script) once the cause is fixed."
    fi
  fi
  # Up to four attempts, 30 s, 60 s, then 90 s apart, and ONLY for the
  # shape waiting cures. The npm gate above reads npm from THIS machine's
  # CDN edge, so it can go green while the MCP Registry's own read still
  # lags (ctxlint v0.27.0 needed the 3rd of 3 retries, ~150 s after the
  # publish). The live registry (v1.8.1; wording from registry PR #1411)
  # answers that lag with "exists, but version '<v>' was not found
  # (status: 404)", and a bad moment on npm's side with "... Likely
  # transient, retry later" (429, 5xx, an inconclusive 404) or "failed to
  # fetch package metadata from NPM" (no status at all). Every other
  # failure -- bad server.json, namespace not owned, auth -- fails the same
  # after any wait, so it stops on the first attempt,
  # the retried cases here and below aside. A duplicate version means an
  # earlier run, or an earlier attempt of this run, already registered it:
  # the state this step wants.
  # The registry's OWN transient answers are retried on the same clock too:
  # HTTP 429, 502, 503 or 504 on the publish call. Cutting @yawlabs/mcp 1.0.17
  # (2026-09-29) met a 504 from the registry's nginx gateway while its search
  # requests were timing out -- the registry was slow, not saying no. A retry
  # is safe even when the timed-out attempt landed: it then meets the
  # duplicate-version branch below.
  # An attempt that gets no answer at all is retried on the same clock:
  # mcp_bounded (above) stops one the registry never answers, and the client
  # reports a connection that drops before or while answering as "error
  # sending request" or "error reading response". The request may have landed
  # then, so a duplicate on the retry means it did. A connection the client
  # reports as never opened -- a dial, DNS, proxy or certificate error, a TLS
  # handshake that timed out, a proxy that refused the tunnel -- is retried as
  # well, but cannot have landed, and neither can an attempt the registry
  # refused with a 429. A handshake the far end cut off reads like any other
  # drop (EOF, a reset), and is treated as one.
  MCP_PUBLISH_LOG=$(mktemp)
  MCP_DONE=false
  MCP_ATTEMPT=1
  MCP_MAX_ATTEMPTS=4
  MCP_GATEWAY_RETRIED=false
  # Already set up by the first login above; repeated here as a no-op so the
  # checks after the pipeline never depend on that login having run: the
  # attempt below runs in a pipeline's subshell, which cannot set it for them.
  [ -n "${MCP_TIMEOUT_READY:-}" ] || mcp_timeout_setup
  while true; do
    # `|| MCP_PUBLISH_RC=$?` rather than `if`: the exit code is what tells an
    # attempt the limit stopped (124, or 137 where the KILL was needed) from
    # the rest, and under pipefail it is the publisher's, not tee's.
    MCP_PUBLISH_RC=0
    mcp_bounded "$MP" publish 2>&1 | tee "$MCP_PUBLISH_LOG" || MCP_PUBLISH_RC=$?
    if [ "$MCP_PUBLISH_RC" -eq 0 ]; then
      MCP_DONE=true
      break
    fi
    if grep -qiE 'duplicate version|already exists' "$MCP_PUBLISH_LOG"; then
      if [ "$MCP_GATEWAY_RETRIED" = "true" ]; then
        info "MCP Registry refused the retry of ${VERSION} as a duplicate: an attempt of this run that got no clear answer landed"
      else
        info "MCP Registry already has ${VERSION} -- nothing to publish"
      fi
      MCP_DONE=true
      break
    fi
    # The registry's own 429/502/503/504 on the publish call, if that is what
    # this attempt got: empty otherwise. `|| true` because no match is the
    # normal case, and the failing grep would then make the assignment fail,
    # which `set -e` turns into the end of the script.
    MCP_GATEWAY_STATUS=$(grep -oE 'server returned status (429|502|503|504)([^0-9]|$)' "$MCP_PUBLISH_LOG" | head -n 1 | grep -oE '[0-9]{3}' || true)
    # No answer at all, if that is what this attempt got: empty otherwise. A
    # proxy that refuses the tunnel leaves only the rest of its status line
    # right after the quoted URL: a reason phrase that starts with a capital
    # (Go's own errors there start lower case, or are EOF), nothing at all, or
    # "unknown status code" when the line stops at the code. Matching it right
    # after the URL keeps bytes a server echoes back inside Go's own quoted
    # error text from passing for one. A refusal of any other shape reads as a
    # drop, which changes only how a later duplicate is reported.
    MCP_NO_ANSWER=""
    MCP_MAY_HAVE_LANDED=false
    if [ -n "${MCP_TIMEOUT_BIN:-}" ] && { [ "$MCP_PUBLISH_RC" -eq 124 ] || [ "$MCP_PUBLISH_RC" -eq 137 ]; }; then
      MCP_NO_ANSWER="did not answer within ${MCP_PUBLISH_TIMEOUT_S}s"
      MCP_MAY_HAVE_LANDED=true
    elif grep -q 'error sending request' "$MCP_PUBLISH_LOG" \
      && grep -qE 'dial tcp|proxyconnect|tls:|x509:|TLS handshake timeout|error sending request: [A-Z][a-z]+ "[^"]*": ( *|unknown status code|[A-Z]([a-z]|[A-Z]+[ a-z(-]).*)$' "$MCP_PUBLISH_LOG"; then
      MCP_NO_ANSWER="could not be reached"
    elif grep -qE 'error sending request|error reading response' "$MCP_PUBLISH_LOG"; then
      MCP_NO_ANSWER="dropped the connection without an answer"
      MCP_MAY_HAVE_LANDED=true
    fi
    # The not-found shape counts only when the validator's own "version '<v>'"
    # names this version. A bare version match is not enough: the registry's
    # publisher after v1.8.1 (including the pinned 1.8.23) prints
    # "Publishing <name>@<v> to" before any error, so a
    # missing-package 404 would then buy all the waits.
    if ! { { grep -qE 'not found \(status: *[0-9]+\)' "$MCP_PUBLISH_LOG" && grep -qF "version '${VERSION}'" "$MCP_PUBLISH_LOG"; } \
        || grep -qE 'Likely transient, retry later|failed to fetch package metadata from NPM' "$MCP_PUBLISH_LOG" \
        || [ -n "$MCP_GATEWAY_STATUS" ] \
        || [ -n "$MCP_NO_ANSWER" ]; }; then
      break
    fi
    if [ "$MCP_ATTEMPT" -ge "$MCP_MAX_ATTEMPTS" ]; then break; fi
    MCP_WAIT=$((MCP_ATTEMPT * 30))
    if [ -n "$MCP_GATEWAY_STATUS" ]; then
      # A 502-504 can come after the attempt landed; a 429 refused it.
      if [ "$MCP_GATEWAY_STATUS" != 429 ]; then MCP_GATEWAY_RETRIED=true; fi
      warn "MCP Registry answered HTTP ${MCP_GATEWAY_STATUS} itself -- busy or timing out, not a verdict -- waiting ${MCP_WAIT}s, then attempt $((MCP_ATTEMPT + 1)) of ${MCP_MAX_ATTEMPTS}"
    elif [ -n "$MCP_NO_ANSWER" ]; then
      if [ "$MCP_MAY_HAVE_LANDED" = true ]; then MCP_GATEWAY_RETRIED=true; fi
      warn "MCP Registry ${MCP_NO_ANSWER} -- waiting ${MCP_WAIT}s, then attempt $((MCP_ATTEMPT + 1)) of ${MCP_MAX_ATTEMPTS}"
    else
      warn "MCP Registry cannot see @yawlabs/postgres-mcp@${VERSION} on npm yet -- waiting ${MCP_WAIT}s, then attempt $((MCP_ATTEMPT + 1)) of ${MCP_MAX_ATTEMPTS}"
    fi
    sleep "$MCP_WAIT"
    # A fresh registry token before every retry: tokens last 5 minutes, and an
    # attempt that meets a timing-out gateway spends the gateway's own timeout
    # before its 504 arrives, so the waits plus four slow attempts can outlast
    # the token the login above issued -- and an expired token is a 401 that
    # fails the step.
    MCP_GITHUB_TOKEN="${MCP_REGISTRY_TOKEN:-}" mcp_bounded "$MP" login github >/dev/null \
      || warn "mcp-publisher login refresh failed -- the next attempt may be refused as unauthorized"
    MCP_ATTEMPT=$((MCP_ATTEMPT + 1))
  done
  # The registry decides the namespace grant at login, from the org roles the
  # token can read, but enforces it only at publish: a token that cannot read
  # YawLabs org roles, or whose owner is not a YawLabs org Owner, logs in fine
  # and is refused here with a 403.
  MCP_REFUSED_NAMESPACE=false
  if grep -q 'server returned status 403' "$MCP_PUBLISH_LOG"; then MCP_REFUSED_NAMESPACE=true; fi
  rm -f "$MCP_PUBLISH_LOG"
  if [ "$MCP_DONE" = "true" ]; then
    info "Published to MCP Registry"
  else
    if [ "$MCP_REFUSED_NAMESPACE" = true ]; then
      warn "A 403 on publish is the registry refusing the io.github.YawLabs namespace. It grants that namespace only to a YawLabs org Owner whose token can read org roles: a classic PAT with the repo, user, read:org, write:org or admin:org scope, or a fine-grained PAT with read access to the organization's Members. The membership does not have to be public, whatever the registry's own message says."
    fi
    fail "mcp-publisher publish failed -- npm + GitHub release succeeded, but the MCP Registry did not. Retry the step (re-run the script) once the cause is identified."
  fi
fi

# =============================================================================
# Step 8: Verify
# =============================================================================
step 8 "Verify"

# Every check in steps 8 and 9 that does not hold is recorded here, and the run
# ends FAILED if there is one. These used to be warnings followed by an
# unconditional RELEASE_RESULT=SUCCESS, so a version npm never served, or a
# published tarball whose bin does not start, ended in the sentinel the header
# tells callers to grep for. Both steps still run to the end first, so one
# failed read does not hide the others.
POST_PUBLISH_PROBLEMS=()
post_publish_problem() {
  POST_PUBLISH_PROBLEMS+=("$1")
  warn "$1"
}

# Registry propagation can lag minutes after publish succeeds, so poll up to
# 120 times 5s apart (about 600s of sleeps, plus each read) instead of five
# reads 5s apart: the @yawlabs/fetch-mcp 0.8.2 release (2026-09-29) spent
# 295 s of its 300 s gate waiting for npm to serve its new version, and the
# npm gate before the MCP Registry step only warns when it runs out.
NPM_VERSION=""
for i in $(seq 1 120); do
  if npm_version_live; then NPM_VERSION="$VERSION"; break; fi
  if [ "$i" -lt 120 ]; then sleep 5; fi
done

if [ "$NPM_VERSION" = "$VERSION" ]; then
  info "npm: @yawlabs/postgres-mcp@${NPM_VERSION}"
else
  post_publish_problem "npm does not serve @yawlabs/postgres-mcp@${VERSION} after 600s (it may still be propagating)"
fi

PKG_VERSION=$(node -p "require('./package.json').version")
if [ "$PKG_VERSION" = "$VERSION" ]; then
  info "package.json: ${PKG_VERSION}"
else
  post_publish_problem "package.json shows ${PKG_VERSION} (expected $VERSION)"
fi

# The tag, locally AND on origin, read again rather than carried from step 4.
VERIFY_LOCAL_TAG=$(git rev-parse --verify --quiet "refs/tags/v${VERSION}" || true)
if [ -z "$VERIFY_LOCAL_TAG" ]; then
  post_publish_problem "git tag v${VERSION} not found locally"
else
  info "git tag: v${VERSION}"
  VERIFY_ORIGIN_TAG=$(origin_tag_sha 2>/dev/null || true)
  if [ "$VERIFY_ORIGIN_TAG" = "$VERIFY_LOCAL_TAG" ]; then
    info "origin tag: v${VERSION} (${VERIFY_ORIGIN_TAG})"
  else
    post_publish_problem "origin has ${VERIFY_ORIGIN_TAG:-no tag (or could not be reached)} for v${VERSION}; the local tag is ${VERIFY_LOCAL_TAG}"
  fi
fi

if gh release view "v${VERSION}" >/dev/null 2>&1; then
  info "GitHub release: v${VERSION}"
else
  post_publish_problem "'gh release view v${VERSION}' found no GitHub release (or gh could not reach GitHub)"
fi

# The MCP Registry entry, read back from the registry's public API rather than
# taken from mcp-publisher's exit code: GET /v0/servers/<name>/versions/<version>
# answers 200 for a version it holds and 404 otherwise. The name is the
# server.json one, percent-encoded (its slash becomes %2F). A few tries, since
# this follows the publish by seconds.
if [ -f server.json ]; then
  if command -v curl >/dev/null 2>&1; then
    REGISTRY_NAME=$(jq -r '.name | @uri' server.json)
    REGISTRY_CODE=""
    for i in 1 2 3 4 5 6; do
      REGISTRY_CODE=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 \
        "https://registry.modelcontextprotocol.io/v0/servers/${REGISTRY_NAME}/versions/${VERSION}" 2>/dev/null || true)
      [ "$REGISTRY_CODE" = "200" ] && break
      if [ "$i" -lt 6 ]; then sleep 5; fi
    done
    if [ "$REGISTRY_CODE" = "200" ]; then
      info "MCP Registry: $(jq -r '.name' server.json)@${VERSION}"
    else
      post_publish_problem "the MCP Registry does not serve $(jq -r '.name' server.json)@${VERSION} (HTTP ${REGISTRY_CODE:-none} from /v0/servers/${REGISTRY_NAME}/versions/${VERSION})"
    fi
  else
    post_publish_problem "curl not found -- the MCP Registry entry for v${VERSION} was not read back"
  fi
fi

# =============================================================================
# Step 9: Post-publish smoke
# =============================================================================
step 9 "Post-publish smoke"

# Exercise the published tarball end to end. The npm check in step 8 only reads
# the registry metadata, which can show the right version even when the
# tarball or its dependencies aren't installable -- and CDN edges desync
# enough that a real `npx`/install probe catches things a metadata read misses.
# Run through `bash` and tested with -f, not -x: the script is committed as
# mode 100644, which only Git Bash reads as executable (it goes by the
# shebang). On Linux, macOS or WSL the -x test was false and the smoke was
# skipped.
if [ -f "${SCRIPT_DIR}/scripts/post-publish-smoke.sh" ]; then
  if bash "${SCRIPT_DIR}/scripts/post-publish-smoke.sh" "$VERSION"; then
    info "post-publish smoke: passed"
  else
    post_publish_problem "post-publish smoke failed -- the published @yawlabs/postgres-mcp@${VERSION} did not install and report its version (output above)"
  fi
else
  post_publish_problem "scripts/post-publish-smoke.sh not found -- the published tarball was never run"
fi

if [ "${#POST_PUBLISH_PROBLEMS[@]}" -gt 0 ]; then
  # How to repeat the checks. A re-run of './release.sh ${VERSION}' reaches
  # steps 8-9 again only while this branch's HEAD is still the tagged commit:
  # once anything lands on top (routine in a shared checkout), step 4's
  # tag==HEAD guard refuses it, and a detached checkout at the tag fails the
  # pre-flight's branch check. So the banner says which case this is, and
  # always prints the same reads steps 8-9 make, to run by hand.
  RERUN_HINT="Re-running './release.sh ${VERSION}' will NOT repeat them: HEAD is no longer
  the v${VERSION} commit, so step 4 refuses the tag. Run the checks by hand:"
  if [ "$(git rev-parse HEAD 2>/dev/null)" = "$(git rev-parse --verify --quiet "v${VERSION}^{commit}" 2>/dev/null)" ]; then
    RERUN_HINT="Re-running './release.sh ${VERSION}' repeats them (lint and the suites
  first) only while HEAD is still the v${VERSION} commit, as it is now; once
  anything lands on this branch, step 4 refuses the tag. Or run them by hand:"
  fi
  MANUAL_REGISTRY_NAME="<server.json name, percent-encoded>"
  if [ -f server.json ] && command -v jq >/dev/null 2>&1; then
    MANUAL_REGISTRY_NAME=$(jq -r '.name | @uri' server.json 2>/dev/null || echo "$MANUAL_REGISTRY_NAME")
  fi
  fail "v${VERSION} IS PUBLISHED -- steps 1-7 completed, so npm, the tag, the GitHub
  release and the MCP Registry publish all ran -- but ${#POST_PUBLISH_PROBLEMS[@]} post-publish check(s)
  did not hold:

$(printf '    - %s\n' "${POST_PUBLISH_PROBLEMS[@]}")

  Do not announce v${VERSION} until these are understood.
  ${RERUN_HINT}

    curl -s -o /dev/null -w '%{http_code}' 'https://registry.npmjs.org/@yawlabs%2Fpostgres-mcp/${VERSION}'
    npm view @yawlabs/postgres-mcp@${VERSION} version --prefer-online
    gh release view v${VERSION}
    curl -s -o /dev/null -w '%{http_code}' 'https://registry.modelcontextprotocol.io/v0/servers/${MANUAL_REGISTRY_NAME}/versions/${VERSION}'
    bash scripts/post-publish-smoke.sh ${VERSION}

  (Both curls should print 200; npm view lags up to 300s behind the first.)
  A broken tarball needs the next patch version, since npm versions are final."
fi

# =============================================================================
# Done
# =============================================================================
echo ""
echo -e "${GREEN}  v${VERSION} released successfully!${NC}"
echo ""
echo -e "  npm: https://www.npmjs.com/package/@yawlabs/postgres-mcp"
echo -e "  git: https://github.com/YawLabs/postgres-mcp/releases/tag/v${VERSION}"
echo ""
# Counterpart to the FAILED banner and the last line of a successful run. Only
# reachable when every step above ran and every check in steps 8 and 9 held,
# so a caller that cannot trust `$?` (pipeline, trailing echo) can grep for
# this and get a true answer.
echo "RELEASE_RESULT=SUCCESS version=${VERSION}"
