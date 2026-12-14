/**
 * Pins what a stored account's quota reading reads, sends and decides, per
 * vendor and platform, through AccountRotationService (rows, prepareLaunch,
 * cachedVerdict) over the real AccountUsageService and Codex rollout reader.
 * Recorded before the reading moves behind a per-vendor table, and unchanged
 * after.
 *
 * Only fake, test-written credential-shaped files and Codex session files in
 * a temp folder are read. Nothing leaves the machine: child_process is mocked
 * fail-closed (as in account.loginStatus.os.test.ts), the global fetch throws
 * and records, and every service gets an injected fetchImpl spy whose every
 * call is checked for the usage endpoint and the fake token.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promisify } from 'node:util';

const cp = vi.hoisted(() => ({
  /** Scripted answers for `security`, in order: stdout, or an error to throw. */
  script: [] as Array<{ stdout: string } | Error>,
  /** The argument lists `security` was called with. */
  calls: [] as string[][],
  /** Any other child_process use, or a `security` call with nothing scripted. */
  violations: [] as string[],
}));

vi.mock('node:child_process', () => {
  const refuse = (name: string) => (...args: unknown[]) => {
    cp.violations.push(`${name} ${JSON.stringify(args[0])}`);
    throw new Error(`child_process.${name} is not scripted in this test`);
  };
  const execFile = vi.fn(refuse('execFile'));
  // claudeCredential reads the keychain through promisify(execFile), which uses promisify.custom.
  (execFile as unknown as Record<symbol, unknown>)[promisify.custom] = async (cmd: string, args: string[]) => {
    if (cmd !== 'security') { cp.violations.push(`execFile ${cmd}`); throw new Error(`execFile ${cmd} is not scripted`); }
    cp.calls.push(args);
    const next = cp.script.shift();
    if (next === undefined) { cp.violations.push(`unscripted security ${args.join(' ')}`); throw new Error('unscripted security call'); }
    if (next instanceof Error) throw next;
    return { stdout: next.stdout, stderr: '' };
  };
  const mod = {
    execFile, execFileSync: refuse('execFileSync'), spawn: refuse('spawn'), spawnSync: refuse('spawnSync'),
    exec: refuse('exec'), execSync: refuse('execSync'), fork: refuse('fork'),
  };
  return { ...mod, default: mod };
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { macKeychainServiceName } from '../../claude/claudeCredential';
import { AccountRotationService, type RotationDecision } from '../AccountRotationService';
import { AccountUsageService } from '../AccountUsageService';
import type { Account } from '../accountStore';

const ENDPOINT = 'https://api.anthropic.com/api/oauth/usage';
const FAKE_TOKEN = `sk-ant-oat01-${'q'.repeat(40)}`;
/** A test-written, credential-shaped blob. Never a real credential. */
const CLAUDE_BLOB = JSON.stringify({ claudeAiOauth: { accessToken: FAKE_TOKEN, subscriptionType: 'max', expiresAt: 4_102_444_800_000 } });
const MIN = 60_000;

let tmp: string;
const realPlatform = process.platform;
const setPlatform = (p: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value: p, configurable: true });

/** One clock for both services, near real time: fetchUsage stamps a snapshot with Date.now(). */
let clock: number;
/** Calls that reached the global fetch: must stay 0. */
let globalFetchCalls: number;
/** What the injected fetchImpl was asked: url and authorization, per call. */
let sent: Array<{ url: string; authorization: string | undefined }>;
/** Scripted answers for the injected fetchImpl, in order. */
let answers: Array<() => Promise<Response>>;
/** The keychain service names the `security` calls must ask for, in order (darwin cases). */
let expectedServices: string[];

const fetchImpl = vi.fn(async (input: unknown, init?: { headers?: Record<string, string> }) => {
  sent.push({ url: String(input), authorization: init?.headers?.authorization });
  const next = answers.shift();
  if (!next) throw new Error('unscripted usage request');
  return next();
}) as unknown as typeof fetch;

const ok = (sessionPct: number) => () => Promise.resolve(new Response(JSON.stringify({
  five_hour: { utilization: sessionPct, resets_at: new Date(clock + 3 * 3600_000).toISOString() },
  seven_day: { utilization: 10, resets_at: new Date(clock + 3 * 86_400_000).toISOString() },
}), { status: 200 }));
const rateLimited = () => Promise.resolve(new Response('', { status: 429 }));

function claudeAccount(id: string, group?: string): Account {
  const configDir = path.join(tmp, 'accounts', id);
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, '.credentials.json'), CLAUDE_BLOB);
  return { id, name: id, vendor: 'claude', configDir, createdAt: 0, ...(group ? { group } : {}) };
}

/** A Codex account whose newest session recorded `usedPercent` of its 5h window. */
function codexAccount(id: string, usedPercent: number): Account {
  const configDir = path.join(tmp, 'accounts', id);
  const day = path.join(configDir, 'sessions', '2026', '12', '14');
  fs.mkdirSync(day, { recursive: true });
  const resetsAt = Math.floor((clock + 3600_000) / 1000);
  fs.writeFileSync(path.join(day, `rollout-${id}.jsonl`), `${JSON.stringify({
    timestamp: new Date(clock - MIN).toISOString(),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { total_tokens: 10 } },
      rate_limits: {
        limit_id: 'codex',
        primary: { used_percent: usedPercent, window_minutes: 300, resets_at: resetsAt },
        secondary: { used_percent: 5, window_minutes: 10080, resets_at: resetsAt + 86400 },
      },
    },
  })}\n`);
  return { id, name: id, vendor: 'codex', configDir, createdAt: 0 };
}

function makeUsage(accounts: Account[], extra: { cooldownMs?: number } = {}): AccountUsageService {
  return new AccountUsageService({
    now: () => clock,
    fetchImpl,
    getConfigDir: (id) => accounts.find((a) => a.id === id && a.vendor === 'claude')?.configDir ?? null,
    listKnownIds: () => new Set(accounts.map((a) => a.id)),
    ...extra,
  });
}

async function makeRotation(
  accounts: Account[],
  usage: AccountUsageService | null,
  extra: { now?: () => number; readCodexLimits?: (sessionsDir: string) => Promise<null> } = {},
): Promise<AccountRotationService> {
  const rotation = new AccountRotationService({
    dataDir: path.join(tmp, 'data'),
    now: extra.now ?? (() => clock),
    ...(extra.readCodexLimits ? { readCodexLimits: extra.readCodexLimits } : {}),
    accounts: () => accounts,
    getBinding: (ws, vendor) => (ws === 'ws1' ? `${vendor === 'claude' ? 'c' : 'x'}-bound` : undefined),
    claudeUsage: usage,
    dirExists: () => true,
  });
  await rotation.setEnabled('claude', true);
  await rotation.setEnabled('codex', true);
  return rotation;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-acct-quota-'));
  fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
  clock = Date.now();
  globalFetchCalls = 0;
  sent = [];
  answers = [];
  expectedServices = [];
  cp.script = []; cp.calls = []; cp.violations = [];
  vi.mocked(fetchImpl).mockClear();
  vi.stubGlobal('fetch', vi.fn(() => { globalFetchCalls += 1; throw new Error('the global fetch is not used in this test'); }));
  setPlatform('linux');
});

afterEach(() => {
  setPlatform(realPlatform);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  expect(globalFetchCalls).toBe(0);
  expect(cp.violations).toEqual([]);
  expect(cp.calls.map((args) => args[args.indexOf('-s') + 1])).toEqual(expectedServices);
  expect(cp.script).toEqual([]);
  for (const s of sent) expect(s).toEqual({ url: ENDPOINT, authorization: `Bearer ${FAKE_TOKEN}` });
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const keep: RotationDecision = { kind: 'keep' };

describe('reads that never refresh: rows and cachedVerdict', () => {
  it('claude rows and cachedVerdict with no reading on hand send nothing and read no credential', async () => {
    const bound = claudeAccount('c-bound');
    const rotation = await makeRotation([bound], makeUsage([bound]));
    expect(await rotation.rows('claude')).toEqual([
      { accountId: 'c-bound', vendor: 'claude', verdict: { usable: true, remaining: null, availableAtMs: null }, capturedAtMs: null },
    ]);
    expect(await rotation.cachedVerdict('c-bound')).toEqual({ usable: true, remaining: null, availableAtMs: null });
    expect(sent).toEqual([]);
  });

  it('codex rows and cachedVerdict read the session files only', async () => {
    const bound = codexAccount('x-bound', 40);
    const rotation = await makeRotation([bound], makeUsage([bound]));
    const rows = await rotation.rows('codex');
    expect(rows).toEqual([{ accountId: 'x-bound', vendor: 'codex', verdict: expect.objectContaining({ usable: true }), capturedAtMs: clock - MIN }]);
    expect(rows[0].verdict.remaining).toBeCloseTo(0.6);
    expect(await rotation.cachedVerdict('x-bound')).toEqual(rows[0].verdict);
    expect(sent).toEqual([]);
  });

  it('a stale claude reading stays as it is: rows never refresh it', async () => {
    const bound = claudeAccount('c-bound');
    const usage = makeUsage([bound]);
    const rotation = await makeRotation([bound], usage);
    answers = [ok(30)];
    expect(await rotation.prepareLaunch('claude', 'ws1')).toEqual(keep);
    expect(sent).toHaveLength(1);
    clock += 11 * MIN;
    const [row] = await rotation.rows('claude');
    expect(row.verdict.remaining).toBeCloseTo(0.7);
    expect(await rotation.cachedVerdict('c-bound')).toEqual(row.verdict);
    expect(sent).toHaveLength(1);
  });
});

describe('a launch: one usage request per stale claude reading, none for codex', () => {
  it('stale → exactly one request; fresh → none; stale again past the cooldown → one more', async () => {
    const bound = claudeAccount('c-bound');
    const rotation = await makeRotation([bound], makeUsage([bound]));
    answers = [ok(30)];
    expect(await rotation.prepareLaunch('claude', 'ws1')).toEqual(keep);
    expect(sent).toHaveLength(1);
    clock += 2 * MIN;
    expect(await rotation.prepareLaunch('claude', 'ws1')).toEqual(keep);
    expect(sent).toHaveLength(1);
    clock += 9 * MIN;
    answers = [ok(30)];
    expect(await rotation.prepareLaunch('claude', 'ws1')).toEqual(keep);
    expect(sent).toHaveLength(2);
  });

  it('the bound account out of quota: the candidate is read too, and the launch switches to it', async () => {
    const bound = claudeAccount('c-bound');
    const spare = claudeAccount('c-spare');
    const rotation = await makeRotation([bound, spare], makeUsage([bound, spare]));
    answers = [ok(100), ok(20)];
    expect(await rotation.prepareLaunch('claude', 'ws1'))
      .toEqual({ kind: 'switch', accountId: 'c-spare', env: { CLAUDE_CONFIG_DIR: spare.configDir } });
    expect(sent).toHaveLength(2);
  });

  it('a 429 is asked once; the next launch is held back by the backoff, not the cooldown', async () => {
    const bound = claudeAccount('c-bound');
    const rotation = await makeRotation([bound], makeUsage([bound], { cooldownMs: 0 }));
    answers = [rateLimited];
    expect(await rotation.prepareLaunch('claude', 'ws1')).toEqual(keep);
    expect(sent).toHaveLength(1);
    clock += 1000;
    expect(await rotation.prepareLaunch('claude', 'ws1')).toEqual(keep);
    expect(sent).toHaveLength(1);
  });

  it('a usage source set after construction is the one read: a stale launch sends exactly one request', async () => {
    const bound = claudeAccount('c-bound');
    const rotation = await makeRotation([bound], null);
    expect(await rotation.prepareLaunch('claude', 'ws1')).toEqual(keep);
    expect(sent).toEqual([]);
    rotation.setClaudeUsage(makeUsage([bound]));
    answers = [ok(30)];
    expect(await rotation.prepareLaunch('claude', 'ws1')).toEqual(keep);
    expect(sent).toHaveLength(1);
  });

  it('two overlapping launches share one request', async () => {
    const bound = claudeAccount('c-bound');
    const rotation = await makeRotation([bound], makeUsage([bound]));
    let release: () => void = () => undefined;
    answers = [() => new Promise<Response>((resolve) => { release = () => { void ok(30)().then(resolve); }; })];
    const first = rotation.prepareLaunch('claude', 'ws1');
    const second = rotation.prepareLaunch('claude', 'ws1');
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 10_000 });
    release();
    expect(await Promise.all([first, second])).toEqual([keep, keep]);
    expect(sent).toHaveLength(1);
  });

  it('codex: the session files decide, with no request and no child process', async () => {
    const bound = codexAccount('x-bound', 100);
    const spare = codexAccount('x-spare', 10);
    const rotation = await makeRotation([bound, spare], makeUsage([bound, spare]));
    expect(await rotation.prepareLaunch('codex', 'ws1'))
      .toEqual({ kind: 'switch', accountId: 'x-spare', env: { CODEX_HOME: spare.configDir } });
    expect(sent).toEqual([]);
  });
});

describe('the launch budget', () => {
  /** A clock that reads `clock` once (prepareLaunch's deadline), then 3 s later on every read. */
  const spentAfterDeadline = () => { let first = true; return () => { if (first) { first = false; return clock; } return clock + 3000; }; };

  it('codex with no budget left reads nothing: an out-of-quota account is not seen, so the launch keeps', async () => {
    const bound = codexAccount('x-bound', 100);
    const spare = codexAccount('x-spare', 10);
    const rotation = await makeRotation([bound, spare], makeUsage([bound, spare]), { now: spentAfterDeadline() });
    expect(await rotation.prepareLaunch('codex', 'ws1')).toEqual(keep);
  });

  it('claude with no budget left uses the reading on hand without a request', async () => {
    const bound = claudeAccount('c-bound');
    const usage = makeUsage([bound]);
    const seed = await makeRotation([bound], usage);
    answers = [ok(100)];
    await seed.prepareLaunch('claude', 'ws1');
    expect(sent).toHaveLength(1);
    clock += 11 * MIN;
    const rotation = await makeRotation([bound], usage, { now: spentAfterDeadline() });
    // The stale 100% reading on hand holds the launch; nothing is refreshed.
    expect(await rotation.prepareLaunch('claude', 'ws1')).toEqual(expect.objectContaining({ kind: 'hold' }));
    expect(sent).toHaveLength(1);
  });

  it('a bound read that spends the budget leaves the candidate unrefreshed and unmeasured, so the launch keeps', async () => {
    const bound = claudeAccount('c-bound');
    const spare = claudeAccount('c-spare');
    const rotation = await makeRotation([bound, spare], makeUsage([bound, spare]));
    answers = [() => { clock += 3000; return ok(100)(); }];
    expect(await rotation.prepareLaunch('claude', 'ws1')).toEqual(keep);
    expect(sent).toHaveLength(1);
  });

  it('rows give a session read that does not answer the same 3 s, then go on without it (fake timers)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const bound = codexAccount('x-bound', 100);
    let reads = 0;
    const rotation = await makeRotation([bound], makeUsage([bound]), { readCodexLimits: () => { reads += 1; return new Promise<null>(() => undefined); } });
    let rows: unknown = null;
    void rotation.rows('codex').then((r) => { rows = r; });
    await vi.advanceTimersByTimeAsync(2999);
    expect(rows).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(rows).toEqual([{ accountId: 'x-bound', vendor: 'codex', verdict: { usable: true, remaining: null, availableAtMs: null }, capturedAtMs: null }]);
    expect(reads).toBe(1);
    expect(sent).toEqual([]);
  });

  it('a request that does not answer is waited on for the budget only (fake timers)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const bound = claudeAccount('c-bound');
    const rotation = await makeRotation([bound], makeUsage([bound]));
    answers = [() => new Promise<Response>(() => undefined)];
    let decided: RotationDecision | null = null;
    void rotation.prepareLaunch('claude', 'ws1').then((d) => { decided = d; });
    // setImmediate and Date are not faked: wait (up to 10 s of real time) for the request without moving the fake clock.
    for (const until = Date.now() + 10_000; sent.length === 0 && Date.now() < until;) await new Promise<void>((r) => setImmediate(r));
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2999);
    expect(decided).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(decided).toEqual(keep);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
  });

  it('a request that does not answer is waited on for the budget only (real timers)', async () => {
    const bound = claudeAccount('c-bound');
    const rotation = await makeRotation([bound], makeUsage([bound]));
    let release: () => void = () => undefined;
    answers = [() => new Promise<Response>((resolve) => { release = () => { void ok(30)().then(resolve); }; })];
    const started = Date.now();
    expect(await rotation.prepareLaunch('claude', 'ws1')).toEqual(keep);
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(2900);
    expect(waited).toBeLessThan(8000);
    expect(sent).toHaveLength(1);
    release();
  }, 10_000);
});

describe('where the claude credential comes from, per platform', () => {
  it('darwin: one keychain read for the account dir\'s own service, then one request', async () => {
    setPlatform('darwin');
    const bound = claudeAccount('c-bound');
    fs.rmSync(path.join(bound.configDir, '.credentials.json'));
    const rotation = await makeRotation([bound], makeUsage([bound]));
    cp.script = [{ stdout: `${CLAUDE_BLOB}\n` }];
    expectedServices = [macKeychainServiceName(bound.configDir)];
    answers = [ok(30)];
    expect(await rotation.prepareLaunch('claude', 'ws1')).toEqual(keep);
    expect(sent).toHaveLength(1);
  });

  for (const platform of ['linux', 'win32'] as const) {
    it(`${platform}: the account dir's .credentials.json, no keychain, then one request`, async () => {
      setPlatform(platform);
      const bound = claudeAccount('c-bound');
      const rotation = await makeRotation([bound], makeUsage([bound]));
      answers = [ok(30)];
      expect(await rotation.prepareLaunch('claude', 'ws1')).toEqual(keep);
      expect(sent).toHaveLength(1);
    });
  }

  it('no credential: no request', async () => {
    const bound = claudeAccount('c-bound');
    fs.rmSync(path.join(bound.configDir, '.credentials.json'));
    const rotation = await makeRotation([bound], makeUsage([bound]));
    expect(await rotation.prepareLaunch('claude', 'ws1')).toEqual(keep);
    expect(sent).toEqual([]);
  });
});
