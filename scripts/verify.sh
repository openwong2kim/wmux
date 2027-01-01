#!/usr/bin/env bash
# The completion gate for one change in this repository. wmux.json declares it
# as the project's `verify` command, so wmux's task gate runs it in a task's
# worktree instead of `npm run lint` + `npm test`.
#
# `npm run lint` lints the whole tree and still reports errors that predate
# most changes, so a gate built on it fails every change and says nothing
# about the change itself. This one checks what the change touches:
#   1. eslint on the changed .ts/.tsx files (errors fail, warnings do not);
#      a pure rename (content identical to the base's) is not linted,
#   2. the typecheck,
#   3. the vitest files related to the change (`vitest --changed`), in the
#      main lane and the runtime lane, plus the tests that read a changed
#      source file as text (a regex over its source): they import nothing they
#      check, so `--changed` never picks them (scripts/verify-source-readers.mjs),
#   4. the guard tests (`*.guard.test.*`, `*.driftguard.test.*`, and those in
#      scripts/verify-guards.txt), whatever changed: they
#      check rules of the repository (a directory scan, a doc, a generated
#      file), so `--changed`, which follows imports, rarely picks them.
# Any change at all (a deletion, a config file) runs 2, 3 and 4; only eslint
# is limited to the changed TypeScript files.
# The change is everything since the merge base with WMUX_VERIFY_BASE
# (default origin/main, refreshed first when the network allows): committed,
# staged, unstaged and untracked files.
# Test workers default to half the cores (WMUX_VERIFY_WORKERS overrides), so
# a gate leaves room for the panes and other gates running beside it.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

base_ref="${WMUX_VERIFY_BASE:-origin/main}"
if [ "$base_ref" = "origin/main" ]; then
  # A verify checkout fetches only the pull request; a stale origin/main would
  # count commits already on main as part of the change. Best effort.
  GIT_TERMINAL_PROMPT=0 git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=20 \
    fetch --quiet --no-tags origin +refs/heads/main:refs/remotes/origin/main 2>/dev/null \
    || echo "verify: could not refresh origin/main; using the local copy"
fi
if ! base="$(git merge-base HEAD "$base_ref" 2>/dev/null)"; then
  echo "verify: no merge base with $base_ref" >&2
  exit 2
fi

# Destinations of pure renames, base against the working tree, one per line:
# their content is the base's, so they bring nothing new to lint, and errors
# that predate the change would fail it (renaming a lane's test files moved
# hundreds at once). Newline-delimited rather than an associative array, which
# the bash 3.2 macOS ships does not have.
pure_renames=$'\n'
while IFS= read -r -d '' status && IFS= read -r -d '' _from && IFS= read -r -d '' to; do
  if [ "$status" = "R100" ]; then pure_renames+="$to"$'\n'; fi
done < <(git diff -z --name-status -M --diff-filter=R "$base")

changed=0
ts_files=()
while IFS= read -r -d '' f; do
  changed=$((changed + 1))
  case "$pure_renames" in *$'\n'"$f"$'\n'*) continue ;; esac
  case "$f" in
    *.ts | *.tsx) if [ -f "$f" ]; then ts_files+=("$f"); fi ;;
  esac
done < <(
  {
    git diff -z --name-only "$base" HEAD
    git diff -z --name-only HEAD
    git ls-files -z --others --exclude-standard
  } | sort -zu
)

echo "verify: $changed changed file(s), ${#ts_files[@]} TypeScript to lint, since $(git rev-parse --short "$base") ($base_ref)"
if [ "$changed" -eq 0 ]; then
  echo "verify: nothing changed"
  exit 0
fi

# The terminal core the tests will load must exist and be built from this
# checkout's Rust sources. A core built from older sources (say, another
# checkout's) can deadlock a test worker in its PTY kill path, and vitest then
# never exits. WMUX_TERMINAL_CORE_MODULE names the core; when it is unset, the
# core `npm run build:terminal-core` built in this checkout is used, and
# exported for the test stages below. The check compares mtimes: the core's
# binary against the newest Rust input. A named core that is missing or stale,
# or a stale one found here, stops the gate. No core at all only warns: just
# the real-PTY suites need one, and they fail on their own without it: some skip
# elsewhere (src/test-utils/missingTool.ts), but not under WMUX_REQUIRE_TEST_TOOLS.
export WMUX_REQUIRE_TEST_TOOLS=1
echo "verify: terminal core"
terminal_core="$(node -e '
const fs = require("fs");
const path = require("path");
// --force: the build skips itself when the inputs hash the same (scripts/lib/build-stamp.mjs),
// which leaves the binary older than a source whose bytes did not change.
const fix = "build it from this checkout: npm run build:terminal-core -- --force, then " +
  "WMUX_TERMINAL_CORE_MODULE=\"$PWD/dist/wmux-native/index.cjs\" bash scripts/verify.sh";
// `??`, as nativeCorePath reads them: an empty WMUX_TERMINAL_CORE_MODULE counts as unset.
const named = process.env.WMUX_TERMINAL_CORE_MODULE ?? process.env.WMUX_RUST_SNAPSHOT_MODULE;
const candidates = named ? [named]
  : ["dist/wmux-native/index.cjs", "core/wmux-term/dist/native-core/index.cjs"].map((p) => path.resolve(p));
const core = candidates.find((p) => fs.existsSync(p));
if (!core) {
  if (named) {
    console.error(`verify: no terminal core at ${named}; ${fix}`);
    process.exit(1);
  }
  console.error(`verify: warning: no terminal core at ${candidates.join(" or ")}; ${fix}`);
  process.exit(0);
}
// The binary for this platform (wmux-term.<platform>-<arch>[-abi].node), not the wrapper:
// a rewritten index.cjs says nothing about the binary it loads.
const dir = path.dirname(core);
const prefix = `wmux-term.${process.platform}-${process.arch}`;
const binaries = fs.readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith(".node")).map((f) => path.join(dir, f));
if (binaries.length === 0) {
  console.error(`verify: no ${prefix}*.node beside the terminal core ${core}; ${fix}`);
  process.exit(1);
}
const built = Math.min(...binaries.map((f) => fs.statSync(f).mtimeMs));
let newest = { file: "", mtimeMs: 0 };
const visit = (p) => {
  const stat = fs.statSync(p, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isDirectory()) { for (const e of fs.readdirSync(p)) visit(path.join(p, e)); return; }
  if (stat.mtimeMs > newest.mtimeMs) newest = { file: p, mtimeMs: stat.mtimeMs };
};
for (const p of ["src", "Cargo.toml", "Cargo.lock", "build.rs"]) visit(path.join("core/wmux-term", p));
if (built < newest.mtimeMs) {
  console.error(`verify: the terminal core ${core} is older than ${newest.file}; ${fix}`);
  process.exit(1);
}
process.stdout.write(core);
')"
if [ -n "$terminal_core" ]; then export WMUX_TERMINAL_CORE_MODULE="$terminal_core"; fi

if [ "${#ts_files[@]}" -gt 0 ]; then
  echo "verify: eslint"
  npx eslint "${ts_files[@]}"
fi

echo "verify: typecheck"
npm run --silent typecheck

workers="${WMUX_VERIFY_WORKERS:-50%}"
echo "verify: related tests"
npx vitest run --changed "$base" --maxWorkers="$workers" --passWithNoTests --reporter=dot --silent \
  --exclude "**/*.runtime.test.ts" --exclude "**/*.runtime.test.tsx" --exclude "**/*.runtime.test.mjs"

echo "verify: related runtime tests"
npx vitest run --config vitest.runtime.config.ts --changed "$base" --maxWorkers="$workers" --passWithNoTests --reporter=dot --silent

# Read into a variable first so a failing helper stops the gate (set -e).
# Arrays are tested for length before use: bash 3.2 (macOS) treats an empty
# "${a[@]}" as unbound under set -u.
reader_list="$(node scripts/verify-source-readers.mjs "$base")"
readers=()
runtime_readers=()
while IFS= read -r t; do
  case "$t" in
    '') ;;
    *.runtime.test.*) runtime_readers+=("$t") ;;
    *) readers+=("$t") ;;
  esac
done <<< "$reader_list"
if [ $((${#readers[@]} + ${#runtime_readers[@]})) -gt 0 ]; then
  echo "verify: tests that read a changed source as text ($((${#readers[@]} + ${#runtime_readers[@]})))"
  if [ "${#readers[@]}" -gt 0 ]; then
    printf '  %s\n' "${readers[@]}"
    npx vitest run "${readers[@]}" --maxWorkers="$workers" --reporter=dot --silent
  fi
  if [ "${#runtime_readers[@]}" -gt 0 ]; then
    printf '  %s\n' "${runtime_readers[@]}"
    npx vitest run --config vitest.runtime.config.ts "${runtime_readers[@]}" --maxWorkers="$workers" --reporter=dot --silent
  fi
fi

# The guards by name, and the base's list plus the lines this change adds
# (scripts/lib/verify-guards.mjs).
# Read into a variable first so a failing helper stops the gate (set -e)
# instead of reading as an empty list.
guard_list="$(node scripts/verify-guards.mjs "$base")"
guards=()
while IFS= read -r g; do
  if [ -n "$g" ]; then guards+=("$g"); fi
done <<< "$guard_list"
if [ "${#guards[@]}" -gt 0 ]; then
  echo "verify: guard tests (${#guards[@]})"
  npx vitest run "${guards[@]}" --maxWorkers="$workers" --reporter=dot --silent
fi

echo "verify: passed"
