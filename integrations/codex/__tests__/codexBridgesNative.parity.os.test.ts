// Parity: `wmux-native <…/wmux-codex-hooks-bridge.mjs>` and
// `wmux-native <…/wmux-codex-notify.mjs> <payload>` against the Node bridges.
//
// Every fixture runs once per runtime against the same fake wmux pipes in the
// same throwaway home and CODEX_HOME. Compared: the exact bytes of each
// request line the pipes receive (only the request-id UUID and the envelope
// timestamp are masked), the log entries (minus ts, pid, elapsedMs and the
// native-only `runtime`), the resume spool and the thread-owner records the
// run leaves behind (nonce and ts masked), stdout (always empty) and the exit
// code (always 0).
//
// Origins are pinned with WMUX_CODEX_NOTIFIER_ARGV, the WSL launcher's
// hand-over, so a fixture does not depend on what spawned the test runner.
//
// The binary is WMUX_NATIVE_HOOKS_BIN, else the newest cargo build or staged
// copy. Without one the suite skips, unless WMUX_REQUIRE_NATIVE_HOOKS=1.
// Isolation: HOME, USERPROFILE and CODEX_HOME in a throwaway directory, a data
// suffix, and every inherited WMUX_* variable removed.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const BIN = path.join(REPO_ROOT, 'integrations', 'codex', 'bin');
const HOOKS = path.join(BIN, 'wmux-codex-hooks-bridge.mjs');
const NOTIFY = path.join(BIN, 'wmux-codex-notify.mjs');
const isWin = process.platform === 'win32';
const EXE = isWin ? 'wmux-native.exe' : 'wmux-native';

function findNative(): string | null {
  if (process.env.WMUX_NATIVE_HOOKS_BIN) return process.env.WMUX_NATIVE_HOOKS_BIN;
  const builds = [
    path.join(REPO_ROOT, 'dist', 'native-hooks', EXE),
    path.join(REPO_ROOT, 'core', 'wmux-native', 'target', 'release', EXE),
    path.join(REPO_ROOT, 'core', 'wmux-native', 'target', 'debug', EXE),
  ].filter((p) => fs.existsSync(p));
  builds.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return builds[0] ?? null;
}

const NATIVE = findNative();
const REQUIRED = process.env.WMUX_REQUIRE_NATIVE_HOOKS === '1';
const SUFFIX = '-codex-parity';
const PROCESS_ORIGIN = 'codex\x1f';
const SHARED_ORIGIN = 'codex\x1fapp-server\x1f--listen\x1fws://127.0.0.1:9\x1f';

type Reply = 'ok' | 'rejected' | 'refused' | 'hangup';

class FakePipe {
  readonly lines: string[] = [];
  reply: Reply = 'ok';
  private server!: net.Server;
  constructor(readonly name: string) {}

  async start(): Promise<void> {
    this.server = net.createServer((sock) => {
      let buf = Buffer.alloc(0);
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const nl = buf.indexOf(0x0a);
        if (nl === -1) return;
        const line = buf.subarray(0, nl).toString('utf8');
        this.lines.push(line);
        const id = JSON.parse(line).id;
        sock.write(JSON.stringify({ type: 'session.output', sessionId: 'x' }) + '\n');
        if (this.reply === 'hangup') { sock.destroy(); return; }
        const body = this.reply === 'ok' ? { id, ok: true, result: { ok: true } }
          : this.reply === 'rejected' ? { id, ok: true, result: { ok: false, reason: 'no-workspace-match' } }
          : { id, ok: false, error: 'refused', detail: { code: 7 } };
        sock.end(JSON.stringify(body) + '\n');
      });
      sock.on('error', () => { /* client gone */ });
    });
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.name, () => { this.server.off('error', reject); resolve(); });
    });
  }

  stop(): Promise<void> {
    return new Promise((resolve) => (this.server?.listening ? this.server.close(() => resolve()) : resolve()));
  }
}

interface Fixture {
  name: string;
  bridge: 'hooks' | 'notify';
  /** hooks: stdin. notify: the argv after the bridge path. */
  stdin?: string;
  args?: string[];
  env?: Record<string, string>;
  /** Runs before each runtime's run, after the state is reset. */
  setup?: () => void;
}

interface RunResult { status: number | null; stdout: string; lines: string[]; log: Record<string, unknown>[]; state: string[] }

let home: string;
let cwd: string;
let codexHome: string;
let wmuxDir: string;
let daemon: FakePipe;
let main: FakePipe;

function baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  // A PATH in `extra` replaces the inherited one under any spelling (Windows has `Path`).
  const ownPath = Object.keys(extra).some((k) => k.toUpperCase() === 'PATH');
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('WMUX_') && k !== 'CODEX_HOME' && !(ownPath && k.toUpperCase() === 'PATH')) env[k] = v;
  }
  return {
    ...env, HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, WMUX_DATA_SUFFIX: SUFFIX, WMUX_PTY_ID: 'pty-7',
    WMUX_CODEX_NOTIFIER_ARGV: PROCESS_ORIGIN, ...extra,
  };
}

/** A UUIDv7 thread id created `ms`, and its rollout's day folder (local time, as Codex files it). */
function v7(ms: number, tail: string): string {
  const h = ms.toString(16).padStart(12, '0');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-7abc-8def-${tail.padStart(12, '0')}`;
}

function writeRollout(id: string, meta: Record<string, unknown>): void {
  const created = parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
  const d = new Date(created);
  const dir = path.join(codexHome, 'sessions', String(d.getFullYear()),
    String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `rollout-2026-01-01T00-00-00-${id}.jsonl`),
    `${JSON.stringify({ type: 'session_meta', payload: { id, ...meta } })}\n{"type":"x"}\n`);
}

const NOW = Date.now();
const TOP = v7(NOW, '1');
const SUB = v7(NOW, '2');
const NESTED = v7(NOW, '3');
const MISSING = v7(NOW, '4');

function resetState(): void {
  for (const dir of [path.join(wmuxDir, 'resume-spool'), path.join(codexHome, 'wmux-thread-owners')]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const f of fs.readdirSync(wmuxDir).filter((n) => n.endsWith('.log'))) fs.unlinkSync(path.join(wmuxDir, f));
}

/** The spool and owner records, masked where a run is random or timed. */
function readState(): string[] {
  const out: string[] = [];
  for (const dir of [path.join(wmuxDir, 'resume-spool'), path.join(codexHome, 'wmux-thread-owners')]) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).sort()) {
      const text = fs.readFileSync(path.join(dir, f), 'utf8')
        .replace(/"nonce":"[0-9a-f-]{36}"/, '"nonce":"<nonce>"')
        .replace(/"ts":\d+/, '"ts":<ts>');
      out.push(`${path.basename(dir)}/${f} ${text}`);
    }
  }
  return out;
}

function readLog(): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const f of fs.readdirSync(wmuxDir).filter((n) => n.endsWith('.log')).sort()) {
    for (const line of fs.readFileSync(path.join(wmuxDir, f), 'utf8').split('\n').filter(Boolean)) {
      out.push({ file: f, ...JSON.parse(line) });
    }
  }
  return out;
}

async function run(cmd: string, args: string[], fx: Fixture): Promise<RunResult> {
  resetState();
  fx.setup?.();
  daemon.lines.length = 0;
  main.lines.length = 0;
  const child = spawn(cmd, args, { cwd, env: baseEnv(fx.env), stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.on('data', (c) => { stdout += c; });
  child.stdin.on('error', () => { /* notify never reads stdin */ });
  child.stdin.end(fx.stdin ?? '');
  // 'close', not 'exit': stdout may still hold a last chunk at 'exit'.
  const status = await new Promise<number | null>((resolve) => child.on('close', resolve));
  return {
    status, stdout, log: readLog(), state: readState(),
    lines: [...daemon.lines.map((l) => `daemon ${l}`), ...main.lines.map((l) => `main ${l}`)],
  };
}

function mask(line: string): string {
  return line
    .replace(/"id":"(codex-(?:hook|notify))-[0-9a-f-]{36}"/, '"id":"$1-<uuid>"')
    .replace(/,"ts":\d+\},"token"/, ',"ts":<ts>},"token"');
}

function maskLog(entries: Record<string, unknown>[]): Record<string, unknown>[] {
  const varying = new Set(['ts', 'pid', 'runtime', 'elapsedMs']);
  return entries.map((e) => Object.fromEntries(Object.entries(e).filter(([k]) => !varying.has(k))));
}

async function bothRuntimes(fx: Fixture): Promise<[RunResult, RunResult]> {
  const bridge = fx.bridge === 'hooks' ? HOOKS : NOTIFY;
  const args = [bridge, ...(fx.args ?? [])];
  const node = await run(process.execPath, args, fx);
  // The argv the installer writes: the binary in front of the Node form's.
  const native = await run(NATIVE as string, args, fx);
  return [node, native];
}

function expectParity(fx: Fixture, node: RunResult, native: RunResult): void {
  expect(node.status, `${fx.name}: node exit`).toBe(0);
  expect(native.status, `${fx.name}: native exit`).toBe(0);
  expect(node.stdout).toBe('');
  expect(native.stdout, `${fx.name}: native stdout`).toBe('');
  expect(native.lines.map(mask), `${fx.name}: request bytes`).toEqual(node.lines.map(mask));
  expect(maskLog(native.log), `${fx.name}: log`).toEqual(maskLog(node.log));
  expect(native.state, `${fx.name}: spool and owner records`).toEqual(node.state);
  for (const entry of native.log) expect(entry.runtime, fx.name).toBe('native');
}

const CONTENT = { prompt: 'never forwarded', last_assistant_message: 'nor this', tool_input: { command: 'rm -rf /' } };

function hookFixtures(): Fixture[] {
  const out: Fixture[] = [];
  for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop', 'PermissionRequest']) {
    for (const [label, sessionId] of [['top-level', TOP], ['sub-agent', SUB], ['nested sub-agent', NESTED], ['no rollout', MISSING]]) {
      const payload = {
        hook_event_name: event, session_id: sessionId, turn_id: 'turn-1', cwd: '/w/repo', source: 'resume',
        transcript_path: '/h/.codex/sessions/r.jsonl', model: 'gpt', ...CONTENT,
      };
      out.push({ name: `${event} ${label}`, bridge: 'hooks', stdin: JSON.stringify(payload) });
    }
    out.push({
      name: `${event} minimal, unknown origin`, bridge: 'hooks', stdin: JSON.stringify({ hook_event_name: event }),
      env: { WMUX_CODEX_NOTIFIER_ARGV: 'bash\x1f', WMUX_WORKSPACE_ID: 'ws-1', WMUX_SURFACE_ID: 'sf-1' },
    });
    out.push({ name: `${event} no pane`, bridge: 'hooks', stdin: JSON.stringify({ hook_event_name: event, session_id: TOP }), env: { WMUX_PTY_ID: '' } });
  }
  out.push(
    { name: 'unmapped event', bridge: 'hooks', stdin: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: TOP }) },
    { name: 'prototype event name', bridge: 'hooks', stdin: JSON.stringify({ hook_event_name: 'constructor' }) },
    { name: 'no event name', bridge: 'hooks', stdin: JSON.stringify({ session_id: TOP }) },
    { name: 'malformed stdin', bridge: 'hooks', stdin: '{"hook_event_name": ' },
    { name: 'empty stdin', bridge: 'hooks', stdin: ' \n\t' },
    { name: 'array payload', bridge: 'hooks', stdin: '[{"hook_event_name":"Stop"}]' },
    { name: 'odd strings', bridge: 'hooks', stdin: '﻿ {"hook_event_name":"Stop","session_id":"a b","cwd":"/w/\\u00e9\\ud83d\\ude00\\ud800\\"q\\"\\\\","turn_id":"","hook_event_name":"Stop"} ' },
    { name: 'oversized payload', bridge: 'hooks', stdin: JSON.stringify({ hook_event_name: 'Stop', blob: 'x'.repeat(400 * 1024) }) },
    // A shared app-server's thread goes to the pane recorded as its owner.
    // `--listen` with no value is not a listening server: Node reads it as undefined.
    { name: 'app-server ending at --listen', bridge: 'hooks', stdin: JSON.stringify({ hook_event_name: 'Stop', session_id: TOP }), env: { WMUX_CODEX_NOTIFIER_ARGV: 'codex\x1fapp-server\x1f--listen\x1f' } },
    { name: 'shared server, no owner: dropped', bridge: 'hooks', stdin: JSON.stringify({ hook_event_name: 'Stop', session_id: TOP }), env: { WMUX_CODEX_NOTIFIER_ARGV: SHARED_ORIGIN } },
  );
  return out;
}

function notifyFixtures(): Fixture[] {
  const official = (threadId: string, extra: Record<string, unknown> = {}) => JSON.stringify({
    type: 'agent-turn-complete', 'thread-id': threadId, 'turn-id': 'turn-9', cwd: '/w/n',
    'input-messages': ['secret'], 'last-assistant-message': 'secret', ...extra,
  });
  return [
    { name: 'official, top-level', bridge: 'notify', args: [official(TOP)] },
    { name: 'official, sub-agent', bridge: 'notify', args: [official(SUB)] },
    { name: 'official, nested sub-agent', bridge: 'notify', args: [official(NESTED)] },
    // The rollout check runs only off the WSL hand-over, so the origin is the runner's (unknown).
    // A real origin walk gets a long budget: these compare results, and the Node run from bin/ has no native copy beside it, so it walks with PowerShell, which can outrun 900 ms on a CI runner.
    { name: 'official, rollout missing (rechecked)', bridge: 'notify', args: [official(MISSING)], env: { WMUX_CODEX_NOTIFIER_ARGV: '', WMUX_CODEX_ORIGIN_LOOKUP_BUDGET_MS: '30000' } },
    { name: 'official, top-level, real origin walk', bridge: 'notify', args: [official(TOP)], env: { WMUX_CODEX_NOTIFIER_ARGV: '', WMUX_CODEX_ORIGIN_LOOKUP_BUDGET_MS: '30000' } },
    { name: 'legacy with transcript', bridge: 'notify', args: [JSON.stringify({ session_id: 'legacy-1', transcript_path: '/t.jsonl', hook_event_name: 'Stop' })] },
    { name: 'other official type', bridge: 'notify', args: [JSON.stringify({ type: 'approval-requested', 'thread-id': TOP })] },
    { name: 'null type is official', bridge: 'notify', args: [JSON.stringify({ type: null, session_id: TOP })] },
    { name: 'no session id', bridge: 'notify', args: [JSON.stringify({ type: 'agent-turn-complete' })] },
    { name: 'no session id, legacy', bridge: 'notify', args: ['{"cwd":"/w"}'] },
    { name: 'malformed', bridge: 'notify', args: ['{"type":'] },
    { name: 'non-object', bridge: 'notify', args: ['[1,2]'] },
    { name: 'no payload', bridge: 'notify', args: [] },
    { name: 'empty payload', bridge: 'notify', args: [''] },
    { name: 'payload is the last of several', bridge: 'notify', args: ['--x', official(TOP)] },
    { name: 'WSL agent process', bridge: 'notify', args: [official(TOP)], env: { WMUX_WSL_AGENT_PROC: 'boot-1:123' } },
    { name: 'WSL agent process over the cap', bridge: 'notify', args: [official(TOP)], env: { WMUX_WSL_AGENT_PROC: 'x'.repeat(8193) } },
    { name: 'no pane, workspace only', bridge: 'notify', args: [official(TOP)], env: { WMUX_PTY_ID: '', WMUX_WORKSPACE_ID: 'ws-2' } },
    { name: 'shared server, no owner: dropped', bridge: 'notify', args: [official(TOP)], env: { WMUX_CODEX_NOTIFIER_ARGV: SHARED_ORIGIN } },
  ];
}

describe.skipIf(!NATIVE && !REQUIRED)('wmux-native ↔ Codex .mjs bridges parity', () => {
  beforeAll(async () => {
    if (!NATIVE) throw new Error('WMUX_REQUIRE_NATIVE_HOOKS=1 but no wmux-native binary was found');
    // macOS caps sun_path at 104 bytes; /tmp keeps the socket path short.
    home = fs.mkdtempSync(path.join(isWin ? os.tmpdir() : '/tmp', 'wcp '));
    cwd = fs.mkdtempSync(path.join(home, 'cwd é-'));
    codexHome = path.join(home, 'codex home');
    wmuxDir = path.join(home, `.wmux${SUFFIX}`);
    fs.mkdirSync(wmuxDir, { recursive: true });
    writeRollout(TOP, { source: 'cli' });
    writeRollout(SUB, { session_id: TOP, source: { subagent: { thread_spawn: { parent_thread_id: TOP } } } });
    writeRollout(NESTED, { source: { subagent: { thread_spawn: { parent_thread_id: SUB } } } });
    daemon = new FakePipe(isWin ? `\\\\.\\pipe\\wmux-codex-parity-daemon-${randomUUID()}` : path.join(wmuxDir, 'daemon.sock'));
    main = new FakePipe(isWin ? `\\\\.\\pipe\\wmux${SUFFIX}-${os.userInfo().username || 'default'}` : path.join(home, `.wmux${SUFFIX}.sock`));
    await daemon.start();
    await main.start();
  });

  afterAll(async () => {
    await daemon?.stop();
    await main?.stop();
    if (home) fs.rmSync(home, { recursive: true, force: true });
  });

  function useEndpoints({ daemonToken, mainToken }: { daemonToken: boolean; mainToken: boolean }): void {
    fs.writeFileSync(path.join(wmuxDir, 'daemon-pipe'), `${daemon.name}\n`);
    const daemonTokenPath = path.join(wmuxDir, 'daemon-auth-token');
    const mainTokenPath = path.join(home, `.wmux${SUFFIX}-auth-token`);
    if (daemonToken) fs.writeFileSync(daemonTokenPath, 'daemon-token\n'); else fs.rmSync(daemonTokenPath, { force: true });
    if (mainToken) fs.writeFileSync(mainTokenPath, 'main-token-π'); else fs.rmSync(mainTokenPath, { force: true });
  }

  beforeEach(() => {
    useEndpoints({ daemonToken: true, mainToken: true });
    daemon.reply = 'ok';
  });

  it('hooks bridge: identical requests, logs and records for every fixture', async () => {
    let delivered = 0;
    for (const fx of hookFixtures()) {
      const [node, native] = await bothRuntimes(fx);
      expectParity(fx, node, native);
      delivered += node.lines.length;
    }
    expect(delivered).toBeGreaterThan(10);
  }, 180_000);

  it('notify bridge: identical requests, logs and records for every fixture', async () => {
    let delivered = 0;
    for (const fx of notifyFixtures()) {
      const [node, native] = await bothRuntimes(fx);
      expectParity(fx, node, native);
      delivered += node.lines.length;
    }
    expect(delivered).toBeGreaterThan(5);
  }, 180_000);

  it.each([
    ['daemon rejects', 'rejected' as Reply, true, true],
    ['daemon refuses: falls through to main', 'refused' as Reply, true, true],
    ['daemon hangs up after the write', 'hangup' as Reply, true, true],
    ['no token anywhere: spooled', 'ok' as Reply, false, false],
    ['main only', 'ok' as Reply, false, true],
  ])('%s (both bridges, Stop and PermissionRequest)', async (_name, reply, daemonToken, mainToken) => {
    useEndpoints({ daemonToken, mainToken });
    daemon.reply = reply;
    const fixtures: Fixture[] = [
      { name: `hooks Stop ${reply}`, bridge: 'hooks', stdin: JSON.stringify({ hook_event_name: 'Stop', session_id: TOP, transcript_path: '/t' }) },
      { name: `hooks PermissionRequest ${reply}`, bridge: 'hooks', stdin: JSON.stringify({ hook_event_name: 'PermissionRequest', session_id: TOP }) },
      { name: `notify ${reply}`, bridge: 'notify', args: [JSON.stringify({ type: 'agent-turn-complete', 'thread-id': TOP, cwd: '/w' })] },
    ];
    for (const fx of fixtures) {
      const [node, native] = await bothRuntimes(fx);
      expectParity(fx, node, native);
    }
  }, 60_000);

  it('a pane-side SessionStart records the owner; a shared server then routes to it, across runtimes', async () => {
    const start = JSON.stringify({ hook_event_name: 'SessionStart', session_id: TOP, source: 'startup' });
    const stop = JSON.stringify({ type: 'agent-turn-complete', 'thread-id': TOP, cwd: '/w' });
    // A shared server started from another pane: its env names that pane.
    const sharedEnv = { WMUX_CODEX_NOTIFIER_ARGV: SHARED_ORIGIN, WMUX_PTY_ID: 'pty-other', WMUX_SURFACE_ID: 'sf-other' };
    const seen: string[][] = [];
    for (const [writer, reader] of [[process.execPath, NATIVE as string], [NATIVE as string, process.execPath]]) {
      resetState();
      for (const [cmd, bridge, input, env] of [
        [writer, HOOKS, start, { WMUX_SURFACE_ID: 'sf-7' }],
        [reader, NOTIFY, stop, sharedEnv],
      ] as const) {
        daemon.lines.length = 0;
        const args = bridge === NOTIFY ? [bridge, input] : [bridge];
        const child = spawn(cmd, args, { cwd, env: baseEnv(env), stdio: ['pipe', 'ignore', 'ignore'] });
        child.stdin.on('error', () => { /* notify never reads stdin */ });
        child.stdin.end(bridge === HOOKS ? input : '');
        await new Promise((resolve) => child.on('close', resolve));
      }
      seen.push(daemon.lines.map(mask));
    }
    // The owner's pane, not the shared server's inherited one, either way round.
    expect(seen[0]).toHaveLength(1);
    expect(seen[0][0]).toContain('"ptyId":"pty-7"');
    expect(seen[0][0]).toContain('"surfaceId":"sf-7"');
    expect(seen[1]).toEqual(seen[0]);
  }, 30_000);

  describe('the hand-over to node', () => {
    let copyDir: string;
    beforeAll(() => {
      copyDir = fs.mkdtempSync(path.join(home, 'bridges-'));
      for (const f of fs.readdirSync(BIN)) fs.copyFileSync(path.join(BIN, f), path.join(copyDir, f));
    });

    async function nativeRun(bridgeDir: string, env: Record<string, string> = {}): Promise<Record<string, unknown>[]> {
      const fx: Fixture = { name: 'hand-over', bridge: 'hooks', stdin: JSON.stringify({ hook_event_name: 'Stop', session_id: TOP }), env };
      const result = await run(NATIVE as string, [path.join(bridgeDir, 'wmux-codex-hooks-bridge.mjs')], fx);
      expect(result.status).toBe(0);
      expect(result.lines).toHaveLength(1);
      return result.log;
    }

    it('stays native with the bridges this port was made from (CRLF read as LF)', async () => {
      const thread = path.join(copyDir, 'wmux-codex-thread.mjs');
      fs.writeFileSync(thread, fs.readFileSync(path.join(BIN, 'wmux-codex-thread.mjs'), 'utf8').replace(/\r?\n/g, '\r\n'));
      const log = await nativeRun(copyDir);
      expect(log.map((e) => [e.outcome, e.runtime])).toEqual([['ok', 'native']]);
      fs.copyFileSync(path.join(BIN, 'wmux-codex-thread.mjs'), thread);
    });

    it('hands a changed bridge, or a changed thread module beside it, to node', async () => {
      for (const changed of ['wmux-codex-hooks-bridge.mjs', 'wmux-codex-thread.mjs']) {
        const file = path.join(copyDir, changed);
        const original = fs.readFileSync(file);
        fs.appendFileSync(file, '\n// a newer wmux\n');
        const log = await nativeRun(copyDir);
        fs.writeFileSync(file, original);
        expect(log.map((e) => [e.outcome, e.runtime, e.reason]), changed).toEqual([
          ['impl-fallback', 'native', 'bridge-sha-mismatch'],
          ['ok', undefined, undefined],
        ]);
      }
    });

    it('hands every run to node under the kill switch', async () => {
      const log = await nativeRun(copyDir, { WMUX_HOOK_RUNTIME: 'node' });
      expect(log.map((e) => [e.outcome, e.runtime])).toEqual([['ok', undefined]]);
    });

    // Windows only: node.cmd is the shim a version manager puts on PATH in place
    // of node.exe. On POSIX the hand-over execs `node` and there is no shim.
    it.runIf(isWin)('hands over through a node.cmd shim when node.exe is not on PATH', async () => {
      const shimDir = fs.mkdtempSync(path.join(home, 'node shim-'));
      fs.writeFileSync(path.join(shimDir, 'node.cmd'), `@"${process.execPath}" %*\r\n`);
      const dirs = [shimDir, path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')];
      expect(dirs.filter((d) => fs.existsSync(path.join(d, 'node.exe')))).toEqual([]);
      const log = await nativeRun(copyDir, { WMUX_HOOK_RUNTIME: 'node', PATH: dirs.join(';') });
      expect(log.map((e) => [e.outcome, e.runtime])).toEqual([['ok', undefined]]);
    });
  });
});
