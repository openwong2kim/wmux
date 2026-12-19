import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgyAccountQuotaSnapshot, AgyLaunchDecision } from '../../../shared/agyAccounts';
import { AgyAccountService } from '../AgyAccountService';
import { AgyVault, AGY_ACTIVE_TARGET, copyTarget, type AgyVaultBackend } from '../agyVault';
import { AGY_LAUNCH_ACCOUNTS, agyToLaunchDecision } from '../agyLaunchAccounts';
import { withAccountQuota } from '../accountQuotaGate';

const readAgyExhaustedResetAt = vi.hoisted(() => vi.fn(async () => 1_234));
vi.mock('../../quota/agyAdapter', () => ({ readAgyExhaustedResetAt }));

describe('agyToLaunchDecision', () => {
  it('keeps, switches with no env and no account id, and holds with agy\'s scope', () => {
    expect(agyToLaunchDecision({ ok: true, account: null, switched: false })).toEqual({ kind: 'keep' });
    const switched = agyToLaunchDecision({ ok: true, account: null, switched: true });
    expect(switched).toEqual({ kind: 'switch' });
    expect(Object.keys(switched)).toEqual(['kind']);
    expect(agyToLaunchDecision({ ok: false, reason: 'all-exhausted', availableAtMs: 7 })).toEqual({ kind: 'hold', availableAtMs: 7, scope: 'all' });
    expect(agyToLaunchDecision({ ok: false, reason: 'active-exhausted', availableAtMs: null })).toEqual({ kind: 'hold', availableAtMs: null, scope: 'active' });
  });
});

describe('AGY_LAUNCH_ACCOUNTS.prepareLaunch', () => {
  const ask = (command: string, wsl = false, decision: AgyLaunchDecision = { ok: true, account: null, switched: true }) => {
    const prepareAgyLaunch = vi.fn(async () => decision);
    return { prepareAgyLaunch, run: AGY_LAUNCH_ACCOUNTS.prepareLaunch({ command, options: {}, deps: { prepareAgyLaunch, wsl } }) };
  };

  it('does not gate a WSL launch or a resumed session', async () => {
    for (const [line, wsl] of [['agy', true], ['agy -c', false], ['agy --conversation x', false]] as const) {
      const { prepareAgyLaunch, run } = ask(line, wsl);
      expect(await run).toBeNull();
      expect(prepareAgyLaunch).not.toHaveBeenCalled();
    }
  });

  it('asks about the family the line runs on', async () => {
    const { prepareAgyLaunch, run } = ask('agy --model claude-sonnet-4-5');
    expect(await run).toEqual({ kind: 'switch' });
    expect(prepareAgyLaunch).toHaveBeenCalledWith('3p');
  });

  it('reads the reset time from agy\'s quota sensor', async () => {
    expect(await AGY_LAUNCH_ACCOUNTS.exhaustedResetAt?.()).toBe(1_234);
    expect(readAgyExhaustedResetAt).toHaveBeenCalled();
  });
});

// Persisted state does not move: agy's accounts file loads and survives a launch as it was.
describe('agy-accounts.json through the seam', () => {
  const A = 'a@example.test';
  const B = 'b@example.test';
  const NOW = Date.parse('2026-10-02T12:00:00Z');
  let dataDir: string;

  class FakeBackend implements AgyVaultBackend {
    readonly store = new Map<string, Buffer>();
    read(target: string): Buffer | null { return this.store.get(target) ?? null; }
    write(target: string, _user: string, blob: Buffer): boolean { this.store.set(target, Buffer.from(blob)); return true; }
    remove(target: string): boolean { return this.store.delete(target); }
  }
  const blobFor = (email: string) => Buffer.from(JSON.stringify({
    token: { refresh_token: `r-${email}` },
    id_token: `x.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.y`,
  }));
  const fixture = {
    version: 1,
    autoRotate: true,
    accounts: [
      { id: 'acc-a', email: A, label: 'Work', addedAt: 1 },
      { id: 'acc-b', email: B, label: '', addedAt: 2 },
    ],
  };

  beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-launch-accounts-')); });
  afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

  it('loads a fixture file to the same snapshot, and a launch that keeps leaves its bytes alone', async () => {
    const file = path.join(dataDir, 'agy-accounts.json');
    const bytes = `${JSON.stringify(fixture, null, 2)}\n`;
    fs.writeFileSync(file, bytes);
    const backend = new FakeBackend();
    backend.store.set(AGY_ACTIVE_TARGET, blobFor(A));
    backend.store.set(copyTarget(A), blobFor(A));
    backend.store.set(copyTarget(B), blobFor(B));
    const quota = (f: number): AgyAccountQuotaSnapshot => ({ quota: { 'gemini-5h': { remaining_fraction: f, reset_time: '2026-10-02T15:00:00Z' } } });
    const service = new AgyAccountService({ vault: new AgyVault(backend), dataDir, now: () => NOW, readSnapshot: (e) => quota(e === A ? 0.5 : 0.9) });

    const before = service.snapshot();
    expect(before.autoRotate).toBe(true);
    expect(before.activeEmail).toBe(A);
    expect(before.accounts.map((a) => [a.id, a.email, a.label, a.addedAt, a.state])).toEqual([
      ['acc-a', A, 'Work', 1, 'active'],
      ['acc-b', B, '', 2, 'ready'],
    ]);

    const input = { workspaceId: 'ws', initialCommand: 'agy' };
    expect(await withAccountQuota(input, { prepareAgyLaunch: (f) => service.prepareLaunch(f), platform: 'darwin' })).toBe(input);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    expect(fs.readdirSync(dataDir)).toEqual(['agy-accounts.json']);
    expect(new AgyAccountService({ vault: new AgyVault(backend), dataDir, now: () => NOW, readSnapshot: (e) => quota(e === A ? 0.5 : 0.9) }).snapshot()).toEqual(before);
  });
});
