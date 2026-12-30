// Golden outputs of the typed-launch quota gate (withAccountQuota and
// withAgyAccountQuota), captured on the code before the launch-accounts seam
// and kept unchanged through it. The agy cases drive the real
// AgyAccountService over a fake vault and fixture quota snapshots; nothing
// reads a real sign-in, account file or quota sensor. Claude and Codex cases
// stub the rotation decision, since only the gate's handling of it is under
// test here. Every case records what the gate returned (and whether it is the
// very object it was given), what it asked the services, the agy sign-in left
// in the vault, and agy-accounts.json afterwards.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { heldLaunchNotice } from '../../../shared/accountQuota';
import type { AgyAccountQuotaSnapshot } from '../../../shared/agyAccounts';
import { MODEL_ENV_MARKER } from '../../../shared/workerLaunch';
import { AgyAccountService } from '../AgyAccountService';
import { AgyVault, AGY_ACTIVE_TARGET, agyBlobEmail, copyTarget, type AgyVaultBackend } from '../agyVault';
import { withAccountQuota, withAgyAccountQuota, type QuotaLaunchOptions } from '../accountQuotaGate';
import type { RotationDecision } from '../AccountRotationService';

// Spy: the gate may write only agy's own accounts file (§ persisted state: zero change).
// The write itself is the module's synchronous one, with the same files left behind:
// the asynchronous one waits for the thread pool several times per write, and over the
// matrix that ran past the test's limit on a runner with every core taken.
const written = vi.hoisted(() => [] as string[]);
vi.mock('../../../daemon/util/atomicWrite', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../daemon/util/atomicWrite')>();
  return {
    ...real,
    atomicWriteJSON: (async (file, data, opts) => {
      written.push(file);
      real.atomicWriteJSONSync(file, data, opts);
    }) as typeof real.atomicWriteJSON,
  };
});

const A = 'a@example.test';
const B = 'b@example.test';
const NOW = Date.parse('2026-10-02T12:00:00Z');
const A_FREE = Date.parse('2026-10-02T15:00:00Z');
const B_FREE = Date.parse('2026-10-02T17:00:00Z');

function blobFor(email: string): Buffer {
  const idToken = ['x', Buffer.from(JSON.stringify({ email })).toString('base64url'), 'y'].join('.');
  return Buffer.from(JSON.stringify({ token: { refresh_token: `r-${email}` }, id_token: idToken }));
}

class FakeBackend implements AgyVaultBackend {
  readonly store = new Map<string, Buffer>();
  failWrite = new Set<string>();
  read(target: string): Buffer | null { return this.store.get(target) ?? null; }
  write(target: string, _user: string, blob: Buffer): boolean {
    if (this.failWrite.has(target)) return false;
    this.store.set(target, Buffer.from(blob));
    return true;
  }
  remove(target: string): boolean { return this.store.delete(target); }
}

/** Same fraction for both families, so a third-party launch is judged on the fixture too. */
function snap(fraction: number, freeAt: number): AgyAccountQuotaSnapshot {
  const reset_time = new Date(freeAt).toISOString();
  return {
    quota: {
      'gemini-5h': { remaining_fraction: fraction, reset_time },
      '3p-5h': { remaining_fraction: fraction, reset_time },
    },
    quotaCapturedAtMs: NOW - 60_000,
  };
}

type ActiveState = 'ready' | 'exhausted' | 'needs-reauth';
type OtherState = 'ready-measured' | 'unmeasured' | 'exhausted';
type VaultResult = 'ok' | 'no-copy' | 'live-not-saved';

interface AgyFixture {
  autoRotate: boolean;
  manual: 'none' | 'active';
  active: ActiveState;
  other: OtherState;
  vault: VaultResult;
}

let root: string;
let seq = 0;

beforeAll(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-gate-golden-')); });
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

function agyWorld(f: AgyFixture) {
  const dataDir = path.join(root, String(seq++));
  fs.mkdirSync(dataDir, { recursive: true });
  const file = {
    version: 1,
    autoRotate: f.autoRotate,
    accounts: [
      { id: 'acc-a', email: A, label: 'A', addedAt: 1, ...(f.active === 'needs-reauth' ? { needsReauth: true } : {}) },
      { id: 'acc-b', email: B, label: 'B', addedAt: 2 },
    ],
    ...(f.manual === 'active' ? { manualEmail: A } : {}),
  };
  const filePath = path.join(dataDir, 'agy-accounts.json');
  const before = JSON.stringify(file);
  fs.writeFileSync(filePath, before);
  const backend = new FakeBackend();
  backend.store.set(AGY_ACTIVE_TARGET, blobFor(A));
  backend.store.set(copyTarget(A), blobFor(A));
  if (f.vault !== 'no-copy') backend.store.set(copyTarget(B), blobFor(B));
  if (f.vault === 'live-not-saved') backend.failWrite.add(copyTarget(A));
  const snapshots = new Map<string, AgyAccountQuotaSnapshot | null>([
    [A, f.active === 'exhausted' ? snap(0, A_FREE) : snap(0.5, A_FREE)],
    [B, f.other === 'unmeasured' ? null : f.other === 'exhausted' ? snap(0, B_FREE) : snap(0.8, B_FREE)],
  ]);
  const service = new AgyAccountService({
    vault: new AgyVault(backend),
    dataDir,
    now: () => NOW,
    readSnapshot: (email) => snapshots.get(email) ?? null,
    setTimer: () => ({ cancel: () => undefined }),
  });
  const families: string[] = [];
  const prepare = async (family: 'gemini' | '3p') => { families.push(family); return service.prepareLaunch(family); };
  const after = () => {
    const now = fs.readFileSync(filePath, 'utf8');
    return { active: agyBlobEmail(backend.read(AGY_ACTIVE_TARGET)), file: now === before ? 'unchanged' : JSON.parse(now) as unknown };
  };
  return { prepare, families, after };
}

/** heldLaunchNotice prints a local time; name the notice instead, so the golden reads the same on every machine. */
function normalizeLine(line: string | undefined): string | undefined {
  if (line === undefined) return line;
  let out = line.split(MODEL_ENV_MARKER).join('<marker>');
  for (const provider of ['agy', 'claude', 'codex'] as const) {
    for (const scope of ['all', 'active', 'group'] as const) {
      for (const [at, label] of [[A_FREE, 'A_FREE'], [B_FREE, 'B_FREE'], [null, 'none']] as const) {
        out = out.split(heldLaunchNotice(provider, at, scope)).join(`<held ${provider} ${scope} at=${label}>`);
      }
    }
  }
  return out;
}

function describeResult(input: QuotaLaunchOptions, out: QuotaLaunchOptions | undefined): string {
  if (out === input) return 'same object';
  if (out === undefined) return 'undefined';
  return JSON.stringify({
    keys: Object.keys(out).sort(),
    initialCommand: normalizeLine(out.initialCommand),
    env: out.env,
    accountId: out.accountId ?? null,
  });
}

/** One line per case, so the golden file reads as a table. */
function row(out: string, asked: unknown[], after?: { active: string | null; file: unknown }): string {
  const parts = [`out=${out}`, `asked=${JSON.stringify(asked)}`];
  if (after) parts.push(`active=${after.active}`, `file=${typeof after.file === 'string' ? after.file : JSON.stringify(after.file)}`);
  return parts.join(' ; ');
}

const AGY_LINES = [
  'agy',
  'agy --model claude-sonnet-4-5',
  'agy -c',
  'agy && ls',
  `${MODEL_ENV_MARKER}agy -i "task"`,
];

function agyFixtures(): AgyFixture[] {
  const out: AgyFixture[] = [];
  for (const autoRotate of [true, false]) {
    for (const manual of ['none', 'active'] as const) {
      for (const active of ['ready', 'exhausted', 'needs-reauth'] as const) {
        for (const other of ['ready-measured', 'unmeasured', 'exhausted'] as const) {
          for (const vault of ['ok', 'no-copy', 'live-not-saved'] as const) {
            out.push({ autoRotate, manual, active, other, vault });
          }
        }
      }
    }
  }
  return out;
}

const fixtureName = (f: AgyFixture) => `rotate=${f.autoRotate ? 'on' : 'off'} manual=${f.manual} active=${f.active} other=${f.other} vault=${f.vault}`;

const noRotation = vi.fn(async (): Promise<RotationDecision> => { throw new Error('the claude/codex rotation must not be asked about an agy line'); });

describe('launch gate golden: agy', () => {
  it('withAccountQuota over the fixture matrix', async () => {
    const table: Record<string, string> = {};
    for (const f of agyFixtures()) {
      for (const line of AGY_LINES) {
        for (const wsl of [false, true]) {
          const w = agyWorld(f);
          const input: QuotaLaunchOptions = { workspaceId: 'ws', initialCommand: line };
          const out = await withAccountQuota(input, { prepareAgyLaunch: w.prepare, prepareLaunch: noRotation, wsl, platform: 'darwin' });
          table[`${fixtureName(f)} | ${normalizeLine(line)} | wsl=${wsl}`] = row(describeResult(input, out), w.families, w.after());
        }
      }
    }
    expect(noRotation).not.toHaveBeenCalled();
    expect(table).toMatchSnapshot();
  });

  it('withAgyAccountQuota over the fixture matrix', async () => {
    const table: Record<string, string> = {};
    for (const f of agyFixtures()) {
      for (const line of AGY_LINES) {
        const w = agyWorld(f);
        const input: QuotaLaunchOptions = { workspaceId: 'ws', initialCommand: line };
        const out = await withAgyAccountQuota(input, { prepareLaunch: w.prepare });
        table[`${fixtureName(f)} | ${normalizeLine(line)}`] = row(describeResult(input, out), w.families, w.after());
      }
    }
    expect(table).toMatchSnapshot();
  });

  it('options the matrix does not vary: agent-setup flag, a named account, a config-dir key, no command', async () => {
    const held: AgyFixture = { autoRotate: true, manual: 'none', active: 'exhausted', other: 'exhausted', vault: 'ok' };
    const switching: AgyFixture = { autoRotate: true, manual: 'none', active: 'exhausted', other: 'ready-measured', vault: 'ok' };
    const variants: Array<[string, QuotaLaunchOptions]> = [
      ['ignoreAccountBinding', { initialCommand: 'agy', ignoreAccountBinding: true }],
      ['accountId', { initialCommand: 'agy', accountId: 'acc-x' }],
      ['pane env CLAUDE_CONFIG_DIR', { initialCommand: 'agy', env: { CLAUDE_CONFIG_DIR: '/c' } }],
      ['inline CODEX_HOME', { initialCommand: 'CODEX_HOME=/c agy' }],
      ['pane env kept', { initialCommand: 'agy', env: { FOO: 'bar' } }],
      ['no command', {}],
      ['empty command', { initialCommand: '' }],
      ['echo agy', { initialCommand: 'echo agy' }],
      ['agy.exe path', { initialCommand: '"C:/tools/agy.exe" -i "x"' }],
    ];
    const table: Record<string, string> = {};
    for (const [fname, f] of [['held', held], ['switching', switching]] as const) {
      for (const [vname, options] of variants) {
        for (const gate of ['withAccountQuota', 'withAgyAccountQuota'] as const) {
          const w = agyWorld(f);
          const input = { ...options };
          const out = gate === 'withAccountQuota'
            ? await withAccountQuota(input, { prepareAgyLaunch: w.prepare, prepareLaunch: noRotation, platform: 'darwin' })
            : await withAgyAccountQuota(input, { prepareLaunch: w.prepare });
          table[`${fname} | ${vname} | ${gate}`] = row(describeResult(input, out), w.families, w.after());
        }
      }
    }
    expect(table).toMatchSnapshot();
  });

  it('an undefined options object passes through both gates', async () => {
    expect(await withAccountQuota(undefined, { prepareAgyLaunch: noRotation as never, prepareLaunch: noRotation })).toBeUndefined();
    expect(await withAgyAccountQuota(undefined, { prepareLaunch: noRotation as never })).toBeUndefined();
  });

  it('a failing agy service launches unchanged, as the very object it was given', async () => {
    const boom = vi.fn(async () => { throw new Error('boom'); });
    const input: QuotaLaunchOptions = { initialCommand: 'agy' };
    expect(await withAccountQuota(input, { prepareAgyLaunch: boom, prepareLaunch: noRotation })).toBe(input);
    expect(await withAgyAccountQuota(input, { prepareLaunch: boom })).toBe(input);
  });

  it('agy keep and switch return the input itself and never name an account', async () => {
    for (const f of agyFixtures()) {
      for (const line of ['agy', 'agy --model claude-sonnet-4-5']) {
        const w = agyWorld(f);
        const input: QuotaLaunchOptions = { workspaceId: 'ws', initialCommand: line };
        const out = await withAccountQuota(input, { prepareAgyLaunch: w.prepare, prepareLaunch: noRotation, platform: 'darwin' });
        if (out?.initialCommand === line) {
          expect(out).toBe(input);
          expect(out.accountId).toBeUndefined();
        }
      }
    }
  });

  it('writes only agy-accounts.json: never accounts.json or account-rotation.json', () => {
    // Every write the matrix made (needs-reauth marks and clears) went to agy's own file.
    expect(written.length).toBeGreaterThan(0);
    expect(new Set(written.map((p) => path.basename(p)))).toEqual(new Set(['agy-accounts.json']));
  });
});

const CLAUDE_CODEX_DECISIONS: Array<[string, RotationDecision | 'throw']> = [
  ['keep', { kind: 'keep' }],
  ['switch', { kind: 'switch', accountId: 'acc-b', env: { CLAUDE_CONFIG_DIR: '/acc/b', CODEX_HOME: '/acc/b' } }],
  ['hold', { kind: 'hold', availableAtMs: null }],
  ['hold at', { kind: 'hold', availableAtMs: A_FREE }],
  ['hold grouped', { kind: 'hold', availableAtMs: B_FREE, grouped: true }],
  ['throw', 'throw'],
];

const claudeCodexLines = (vendor: 'claude' | 'codex') => {
  const key = vendor === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME';
  return [
    vendor,
    vendor === 'claude' ? 'claude --resume abc' : 'codex resume abc',
    `${vendor} && ls`,
    `${MODEL_ENV_MARKER}${vendor} "task"`,
    `${key}=/x ${vendor}`,
  ];
};

const CLAUDE_CODEX_OPTIONS: Array<[string, Partial<QuotaLaunchOptions>]> = [
  ['plain', {}],
  ['accountId', { accountId: 'acc-a' }],
  ['env key', { env: { CLAUDE_CONFIG_DIR: '/e', CODEX_HOME: '/e' } }],
  ['env other', { env: { FOO: 'bar' } }],
  ['ignoreAccountBinding', { ignoreAccountBinding: true }],
];

const PLACES: Array<[string, { wsl?: boolean; place?: { wsl: { distribution: string; user: string } | null } }]> = [
  ['native', {}],
  ['wsl unknown', { wsl: true }],
  ['wsl place', { wsl: true, place: { wsl: { distribution: 'Ubuntu', user: 'me' } } }],
];

describe('launch gate golden: claude and codex', () => {
  it('withAccountQuota over decisions, lines, options and places', async () => {
    const table: Record<string, string> = {};
    for (const vendor of ['claude', 'codex'] as const) {
      for (const [dname, decision] of CLAUDE_CODEX_DECISIONS) {
        for (const line of claudeCodexLines(vendor)) {
          for (const [oname, extra] of CLAUDE_CODEX_OPTIONS) {
            for (const [pname, where] of PLACES) {
              const calls: unknown[][] = [];
              const prepareLaunch = async (...args: unknown[]): Promise<RotationDecision> => {
                calls.push(args);
                if (decision === 'throw') throw new Error('boom');
                return decision;
              };
              const agy = vi.fn();
              const input: QuotaLaunchOptions = { workspaceId: 'ws', initialCommand: line, ...extra };
              const out = await withAccountQuota(input, { prepareLaunch: prepareLaunch as never, prepareAgyLaunch: agy, platform: 'darwin', ...where });
              expect(agy).not.toHaveBeenCalled();
              table[`${vendor} | ${dname} | ${normalizeLine(line)} | ${oname} | ${pname}`] = row(describeResult(input, out), calls);
            }
          }
        }
      }
    }
    expect(table).toMatchSnapshot();
  });

  it('withAgyAccountQuota never gates a claude or codex line', async () => {
    const agy = vi.fn();
    for (const vendor of ['claude', 'codex'] as const) {
      for (const line of claudeCodexLines(vendor)) {
        const input: QuotaLaunchOptions = { initialCommand: line };
        expect(await withAgyAccountQuota(input, { prepareLaunch: agy })).toBe(input);
      }
    }
    expect(agy).not.toHaveBeenCalled();
  });
});
