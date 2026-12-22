#!/usr/bin/env bash
# Prove a built wmux-server artifact runs the Rust terminal engine on a clean
# old-glibc host: extract the tarball into a fresh home the way "Add PC over
# SSH" installs it (~/.wmux/runtime/<ver>/), then run
# scripts/prove-server-artifact.mjs on the artifact's own Node. A second run in
# another fresh home (HELPER_PROOF below) proves the wmux-native helper: the
# daemon reads a repository's branch through it, and through its own Node once
# the helper is gone.
#
#   bash scripts/prove-server-artifact.sh <x64|arm64> [out-dir]
#
# Run from the repo root after scripts/build-server-artifact-container.sh, on a
# host of the same arch with docker. The image is not the build image: Debian
# 11, with none of the build tools, as a host the artifact is made for. It is
# pinned by its multi-arch index digest; bump it with
# `docker buildx imagetools inspect debian:11-slim`.
set -euo pipefail

ARCH="${1:?usage: prove-server-artifact.sh <x64|arm64> [out-dir]}"
OUT="${2:-out/server}"
IMAGE=debian:11-slim@sha256:e5b6442dd2e9684cf5e87d8338b5968f3b348636fc0be6d7850a381e3731a2bd
case "$ARCH" in
  x64) PLATFORM=linux/amd64 ;;
  arm64) PLATFORM=linux/arm64 ;;
  *) echo "unknown arch: $ARCH" >&2; exit 1 ;;
esac

VERSION="$(node -p 'require("./package.json").version')"
NAME="wmux-server-$VERSION-linux-$ARCH.tar.gz"
[ -f "$OUT/$NAME" ] || { echo "$OUT/$NAME is missing: build it first" >&2; exit 1; }

# Read-only mounts: the artifact and the two proof scripts, nothing else of
# the checkout. The host's uid, as an SSH install runs as a user, not root.
docker run --rm --platform "$PLATFORM" \
  --user "$(id -u):$(id -g)" \
  -v "$PWD/$OUT":/artifact:ro \
  -v "$PWD/scripts/prove-server-artifact.mjs":/proof/prove-server-artifact.mjs:ro \
  -v "$PWD/scripts/verify-native-terminal-package.cjs":/proof/verify-native-terminal-package.cjs:ro \
  -e HOME=/tmp/home -e NAME="$NAME" -e VERSION="$VERSION" \
  "$IMAGE" bash -euo pipefail -c '
    echo "proving on $(ldd --version | head -n 1)"
    mkdir -p "$HOME/.wmux/runtime"
    tar -xzf "/artifact/$NAME" -C "$HOME/.wmux/runtime"
    RUNTIME="$HOME/.wmux/runtime/$VERSION"
    "$RUNTIME/node/bin/node" /proof/prove-server-artifact.mjs "$RUNTIME"
  '

# What the shipped wmux-native helper changes on a host, each half on a fresh
# home. The image has no node on PATH and no git, as a bare host may not.
# With the helper:
#   - the daemon reads a pane's branch through `wmux-native path-reader`;
#   - setup-hooks and setup-statusline write entries that run native copies
#     under ~/.wmux/hooks (Claude Code, Codex, Copilot), and a Claude hook runs.
# With resources/native-hooks removed (an artifact from before it shipped, or a
# rollback to one):
#   - the daemon reads the branch through SHARE_READER_SOURCE on its own Node;
#   - entries already written still run, and a new home gets `node <script>`.
# It prints both readers' memory, read from /proc once the branch arrived.
HELPER_PROOF="$(cat <<'PROOF'
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const runtime = fs.realpathSync(process.argv[2]);
const node = path.join(runtime, 'node', 'bin', 'node');
const cli = path.join(runtime, 'resources', 'cli-bundle', 'index.js');
const helper = path.join(runtime, 'resources', 'native-hooks', 'wmux-native');
const root = process.env.HOME;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (ok, message) => { if (!ok) throw new Error(message); };
const envOf = (home) => ({ PATH: '/usr/bin:/bin', HOME: home });

function wmux(home, ...args) {
  const run = spawnSync(node, [cli, ...args], { env: envOf(home), encoding: 'utf8', timeout: 60_000 });
  check(run.status === 0, `wmux ${args.join(' ')} exited ${run.status ?? run.signal}: ${run.stdout}${run.stderr}`);
  return run.stdout;
}

/** A client of the daemon's control pipe that also takes pushed events. */
async function connect(pipe, token) {
  const sock = net.connect(pipe);
  const waiting = new Map();
  const events = [];
  let buf = '';
  let id = 0;
  sock.setEncoding('utf8');
  sock.on('error', (err) => { for (const w of waiting.values()) w.reject(err); });
  sock.on('data', (chunk) => {
    buf += chunk;
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const msg = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      const w = waiting.get(msg.id);
      if (!w) events.push(msg);
      else if (msg.ok === false) w.reject(new Error(JSON.stringify(msg.error)));
      else w.resolve(msg.result);
    }
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const key = `helper-proof-${++id}`;
    const timer = setTimeout(() => reject(new Error(`${method}: no answer within 10 s`)), 10_000);
    const settle = (done) => (value) => { clearTimeout(timer); waiting.delete(key); done(value); };
    waiting.set(key, { resolve: settle(resolve), reject: settle(reject) });
    sock.write(`${JSON.stringify({ id: key, method, params, token })}\n`);
  });
  await call('daemon.client.identify', { role: 'main' });
  const subscribed = await call('daemon.events.subscribe');
  check(subscribed.ok, `daemon.events.subscribe: ${JSON.stringify(subscribed)}`);
  return { call, events, close: () => sock.destroy() };
}

/** The daemon's git reader processes, by what they run. */
function readersOf(daemonPid) {
  const readers = [];
  for (const pid of fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    try {
      if (!fs.readFileSync(`/proc/${pid}/status`, 'utf8').includes(`\nPPid:\t${daemonPid}\n`)) continue;
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      if (argv[0] === helper && argv[1] === 'path-reader') readers.push({ pid, kind: 'native' });
      else if (argv[1] === '-e' && argv[2].includes('TAIL_MAX_BYTES')) readers.push({ pid, kind: 'script' });
    } catch { /* gone meanwhile */ }
  }
  return readers;
}

function memoryKiB(pid) {
  const field = (file, name) => Number(new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(fs.readFileSync(`/proc/${pid}/${file}`, 'utf8'))?.[1]);
  return { rss: field('status', 'VmRSS'), pss: field('smaps_rollup', 'Pss') };
}

async function proveReader(home, kind) {
  const branch = `helper-proof/${kind}`;
  const repo = path.join(home, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`);
  const started = JSON.parse(wmux(home, 'daemon', 'start', '--json'));
  check(started.spawned, '`wmux daemon start` reused a running daemon');
  try {
    const token = fs.readFileSync(path.join(home, '.wmux', 'daemon-auth-token'), 'utf8').trim();
    const daemon = await connect(started.pipeName, token);
    try {
      const id = `helper-proof-${kind}`;
      await daemon.call('daemon.createSession', { id, cmd: '/bin/sh', cwd: repo, cols: 80, rows: 24, env: { ...envOf(home), TERM: 'xterm-256color' } });
      const deadline = Date.now() + 15_000;
      while (!daemon.events.some((e) => e.type === 'context.git' && e.sessionId === id && e.data.branch === branch)) {
        check(Date.now() < deadline, `no ${branch} from the daemon: ${JSON.stringify(daemon.events.filter((e) => e.type === 'context.git'))}`);
        await sleep(50);
      }
      const readers = readersOf(started.pid);
      check(readers.length === 1 && readers[0].kind === kind, `expected one ${kind} reader, found ${JSON.stringify(readers)}`);
      console.log(JSON.stringify({ helperProof: 'branch read', arch: process.arch, reader: kind, branch, memoryKiB: memoryKiB(readers[0].pid) }));
      await daemon.call('daemon.destroySession', { id });
    } finally {
      daemon.close();
    }
  } finally {
    wmux(home, 'daemon', 'stop');
  }
  // Gone before the next daemon starts, and its reader with it.
  const deadline = Date.now() + 15_000;
  const running = () => {
    try { return !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${started.pid}/status`, 'utf8')); } catch { return false; }
  };
  while (running()) {
    check(Date.now() < deadline, `daemon ${started.pid} still runs after \`wmux daemon stop\``);
    await sleep(100);
  }
}

const settingsOf = (home) => JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
const claudeCommands = (home) => Object.values(settingsOf(home).hooks).flat().flatMap((g) => g.hooks.map((h) => h.command));

/** Install the hooks and the statusline, and check which program each entry
 * runs. `pinned`: Claude Code's hooks and Codex's notify, whose installed copy
 * is kept while it passes for this build's bridge. `shipped`: Claude Code's
 * statusline and Copilot (for the CLIs `--agent` sets up), native only from a
 * build that ships the helper. */
function proveEntries(home, { pinned, shipped }) {
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  // Codex is set up only where it has a config file.
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  const codexConfig = path.join(home, '.codex', 'config.toml');
  fs.closeSync(fs.openSync(codexConfig, 'a'));
  wmux(home, 'setup-hooks', '--json');
  wmux(home, 'setup-hooks', '--agent', 'copilot', '--json');
  wmux(home, 'setup-statusline', '--json');
  const hooks = path.join(home, '.wmux', 'hooks');
  const starts = (native, name) => (native ? `"${path.join(hooks, name)}" ` : 'node "');
  const commands = claudeCommands(home);
  check(commands.length > 0 && commands.every((c) => c.startsWith(starts(pinned, 'wmux-claude-hook'))), `Claude entries: ${JSON.stringify(commands)}`);
  const line = settingsOf(home).statusLine.command;
  check(line.startsWith(starts(shipped, 'wmux-statusline-native')), `statusline entry: ${line}`);
  const notify = /^notify\s*=.*$/m.exec(fs.readFileSync(codexConfig, 'utf8'))?.[0] ?? '';
  check(notify.includes('wmux-codex') && notify.includes(path.join(hooks, 'wmux-codex-native')) === pinned, `Codex notify: ${notify}`);
  const copilot = Object.values(JSON.parse(fs.readFileSync(path.join(home, '.copilot', 'hooks', 'wmux.json'), 'utf8')).hooks).flat().map((h) => h.exec);
  check(copilot.length > 0 && copilot.every((e) => e === (shipped ? path.join(hooks, 'wmux-native') : 'node')), `Copilot entries: ${JSON.stringify(copilot)}`);
  console.log(JSON.stringify({ helperProof: 'entries', claude: commands[0], statusline: line, codex: notify, copilot: copilot[0] }));
}

/** Run the Stop entry as Claude Code does, through a shell. */
function runStopHook(home) {
  const command = settingsOf(home).hooks.Stop[0].hooks[0].command;
  const input = JSON.stringify({ hook_event_name: 'Stop', session_id: 'helper-proof', cwd: home });
  return spawnSync('/bin/sh', ['-c', command], { env: envOf(home), input, encoding: 'utf8', timeout: 30_000 }).status;
}

const withHelper = path.join(root, 'with-helper');
const without = path.join(root, 'without');
fs.mkdirSync(withHelper, { recursive: true });
fs.mkdirSync(without, { recursive: true });

await proveReader(withHelper, 'native');
proveEntries(withHelper, { pinned: true, shipped: true });
check(runStopHook(withHelper) === 0, 'the native Stop hook did not run');

fs.rmSync(path.join(runtime, 'resources', 'native-hooks'), { recursive: true });

await proveReader(without, 'script');
check(runStopHook(withHelper) === 0, 'the native Stop hook stopped working after a rollback');
// A re-install there keeps the copies that pass for this same bridge.
proveEntries(withHelper, { pinned: true, shipped: false });
proveEntries(without, { pinned: false, shipped: false });
// 127, command not found: the node form needs a node the host may not have.
check(runStopHook(without) === 127, 'the node Stop hook ran on a host with no node');
console.log(JSON.stringify({ helperProof: 'ok', arch: process.arch }));
PROOF
)"

docker run --rm --platform "$PLATFORM" \
  --user "$(id -u):$(id -g)" \
  -v "$PWD/$OUT":/artifact:ro \
  -e HOME=/tmp/home -e NAME="$NAME" -e VERSION="$VERSION" -e HELPER_PROOF="$HELPER_PROOF" \
  "$IMAGE" bash -euo pipefail -c '
    mkdir -p "$HOME"
    tar -xzf "/artifact/$NAME" -C "$HOME"
    printf "%s\n" "$HELPER_PROOF" > "$HOME/helper-proof.mjs"
    unset HELPER_PROOF
    "$HOME/$VERSION/node/bin/node" "$HOME/helper-proof.mjs" "$HOME/$VERSION"
  '
