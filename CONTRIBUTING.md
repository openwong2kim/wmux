# Contributing to wmux

Thanks for your interest in contributing to wmux! Here's how to get started.

## Getting Started

```bash
git clone https://github.com/openwong2kim/wmux.git
cd wmux
npm install
npm run start   # dev mode
npm test        # run tests
```

Requires Node.js 22+ (on Windows, avoid 24.16–24.20 and 26.0–26.7, whose libuv mishandles `fs.watch` on 8.3 short paths such as the CI runner's `%TEMP%`; 24.21.0+ and 26.8.0+ carry the fix, #984) with **npm 11** (`npm install -g npm@11` if your Node bundles npm 10 — npm 11 owns the lockfile lineage, and `npm ci` under npm 10 rejects the lock) and Windows 10/11 (ConPTY).

Also requires a Rust toolchain (`rustup`, stable): the terminal core in `core/wmux-term` is wmux's only terminal engine. `npm run start` and `npm run package` build it for you. `npm run start` does not check types, so run `npm run typecheck` before opening a PR. Tests that start a real terminal need it too: run `npm run build:terminal-core` and set `WMUX_TERMINAL_CORE_MODULE` to the absolute path of `core/wmux-term/dist/native-core/index.cjs`.

Tests that need Google Chrome, git 2.43 or later, or a user other than root skip without it and print `skipped (<what is missing>)`. On GitHub Actions they fail instead.

## Pull Requests

### One PR, One Purpose

Keep PRs focused on a single concern. Don't mix unrelated changes.

- **Security fix** → security PR only
- **New feature** → feature PR only
- **Bug fix** → bug fix PR only

If your work touches multiple areas, split it into separate PRs.

### PR Checklist

- [ ] `npm run typecheck` passes
- [ ] `npm test` passes
- [ ] New code has tests
- [ ] Commit messages are clear and descriptive

### Test layout

The regular suite (everything but the runtime suites below) has two lanes,
run as two vitest projects. A test file that spawns a process (git, node,
PowerShell), opens a socket or pipe, runs such code in a real temp dir, or
mentions `win32` at all is in `integration`, which runs fewer files at once
with 30-second timeouts, on Windows in CI; every other file is in `unit`,
which CI runs on Linux (`windows.yml` runs it on Windows too, on every push to
main, and both lanes every night). The lane is in the file name:
`x.os.test.ts` runs in `integration`, `x.test.ts` in `unit`.
`scripts/test-lanes.mjs` decides from each file's source which lane it
belongs in, and a guard test fails when a name disagrees, printing the
`git mv` that fixes it (`node scripts/test-lanes.mjs --check` prints the
same). To override the rule for one file, put `// @wmux-lane unit` or
`// @wmux-lane integration` in it, with a line saying why, and name the file
for that lane. `npm run
test:parallel` runs both lanes, `npm run test:unit` and `npm run
test:integration` one each. CI runs the unit lane in `validate (1/2)` and
`validate (2/2)` (Linux) and the integration lane in jobs of its own,
`integration (1/2)` and `integration (2/2)` (Windows). `Baseline (ubuntu-22.04,
tests)` runs `npm run test:linux` on Node 22: the integration lane, and the unit
files except those of code that runs inside Electron and nowhere else
(`scripts/lib/baseline-tests.mjs`). One of those that loads the terminal core and
is not in `src/test-utils/coreTests.ts` fails and says so.

`--shard` splits each lane by recorded file duration, not by file count
(`scripts/lib/duration-sequencer.mjs`, reading `vitest.durations.json`). A new
test file needs no entry: it counts as its lane's median. To refresh the
numbers, download a few runs' `test-report-*` artifacts (CI writes
`durations-<lane>.json` into them) and run
`node scripts/test-durations.mjs --write <dir>`.

Use `*.runtime.test.ts`, `*.runtime.test.tsx`, or `*.runtime.test.mjs` for
tests that spawn real OS resources, such as ConPTY shells or Windows process
probes. `npm test` runs these runtime tests serially after the regular parallel
suite to avoid cross-test contention.

On a pull request, CI (`.github/workflows/ci.yml`) runs parallel jobs:
`checks` (type checks, builds with the daemon bundle included, lint and the
lockfile guard, on Linux since none of it depends on the OS), `validate` (the
unit lane split into two shards, `validate (1/2)` and `validate (2/2)`, on
Linux) and `integration` (the integration lane, two shards, on Windows). A PR
needs all five green; a branch-protection rule that requires status checks
lists those five.

The runtime suite (`npm run test:runtime` against a freshly built daemon
bundle) is not on the PR path: its real-Chrome and ConPTY tests are timing
sensitive and failed unrelated PRs. `.github/workflows/runtime.yml` runs it
nightly and on every push to main, and on demand for a branch
(`gh workflow run runtime.yml --ref <branch>`). Run it that way, or locally
with `npm run test:runtime`, when your change touches what it covers: the
daemon, PTY and shell integration, the browser session, the Playwright MCP.

The full suite on macOS is not on the PR path either: hosted macOS runners are
few, and the leg takes about half an hour. It runs on pushes to main, in
`.github/workflows/ci-cross-platform-baseline.yml`, and on demand for a branch
(`gh workflow run ci-cross-platform-baseline.yml --ref <branch>`). Run it that
way when your change touches PTY, process, socket or file code and you have no
Mac to run `npm test` on.

Draft PRs do not run CI: every job skips while the PR is a draft. Mark it
ready (`gh pr ready`, or "Ready for review") to start CI, and push to a draft
freely in the meantime. On CI a failing test is retried once; a test that
passed only on retry is listed in the job summary.

### Running tests as an agent

Coding agents pay for every line of test output they read. While working,
run only the files you touched and keep the output short:

```
npm run test:agent -- src/shared/__tests__/foo.test.ts   # dots + summary
npm run test:changed                                      # files changed vs git HEAD
npm run typecheck:quiet                                   # errors + one line
```

Run the full `npm test` and `npm run typecheck` once before opening the PR.

`bash scripts/verify.sh` is the gate for one change: lint, types and the tests
the change touches. `gh workflow run gate.yml --ref <branch>` runs it on a
GitHub runner instead of your machine.

### Commit Style

```
<type>: <short description>

fix: resolve zombie pipe cleanup on daemon restart
feat: add split pane keyboard shortcuts
security: harden filesystem bridge path resolution
refactor: extract token writer to shared module
test: add SSRF validation coverage for IPv6-mapped IPv4
docs: update CLI reference for org commands
```

## Reporting Security Issues

If you find a security vulnerability, please **do not open a public issue**. Follow [SECURITY.md](SECURITY.md) to report it privately through GitHub (or by email). We'll respond within 48 hours.

## Code of Conduct

Everyone taking part in wmux is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Code Style

- TypeScript strict mode
- Vitest for testing
- No `any` unless absolutely necessary — explain why in a comment

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
