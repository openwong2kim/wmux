// When two gate failures of a task count as the same one.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LEDGER_GATE_TAIL_MAX_BYTES, type LedgerGateResult } from '../../../shared/ledger';
import { gateRunWasCut, nextSameFailure, normalGateTail } from '../sameFailure';
import { TaskLedger } from '../TaskLedger';

const sha = (c: string): string => c.repeat(40);
const red = (tail: string, head = 'a', over: Partial<LedgerGateResult> = {}): LedgerGateResult => ({ exitCode: 1, tail, at: 1, command: 'npm test', headSha: sha(head), ...over });
const times = (...runs: LedgerGateResult[]): number => runs.reduce<ReturnType<typeof nextSameFailure>>((f, g) => nextSameFailure(f, g), undefined)?.times ?? 0;

const FIRST = `\x1b[31m FAIL \x1b[39m src/a.test.ts > adds up 312ms
AssertionError: expected 3 to be 4
 ❯ src/a.test.ts:12:20
listening on http://127.0.0.1:53211 (pid 4711)
wrote /private/var/folders/ab/cd12/T/wmux-Xy12/out.json
 Test Files  1 failed | 320 passed (321)
   Start at  12:03:11
   Duration  43.21s (transform 3.1s, setup 0ms)
npm error A complete log of this run can be found in: /Users/me/.npm/_logs/2027-01-01T10_11_12_123Z-debug-0.log`;
const AGAIN = `FAIL  src/a.test.ts > adds up
AssertionError: expected 3 to be 4
 ❯ src/a.test.ts:12:20
listening on http://127.0.0.1:60001 (pid 99)
wrote /private/var/folders/ab/cd12/T/wmux-Qq99/out.json
 Test Files  1 failed | 320 passed (321)
   Start at  9:44:02
   Duration  1m 2s (transform 4s, setup 12ms)
npm error A complete log of this run can be found in: /Users/me/.npm/_logs/2027-01-02T01_02_03_004Z-debug-0.log`;

describe('the same gate failure', () => {
  it('is the same through colours, times, durations, ports, ids and temp paths', () => {
    expect(normalGateTail(AGAIN)).toBe(normalGateTail(FIRST));
    expect(times(red(FIRST), red(AGAIN, 'b'))).toBe(2);
    expect(times(red(FIRST), red(AGAIN, 'b'), red(FIRST, 'c'))).toBe(3);
    // The commit it ran on, long or short, and the wait for another gate.
    expect(times(red(`x at ${sha('a').slice(0, 8)}`), red(`[gate] waited 12s for another gate to finish\nx at ${sha('b')}`, 'b'))).toBe(2);
    expect(times(red('at 0x7ffee4b2 in build.log:120'), red('at 0x7ffee9c8 in build.log:98', 'b'))).toBe(2);
  });

  it.each([
    ['another value', 'expected 3 to be 4', 'expected 3 to be 5'],
    ['another count of failures', 'Tests  2 failed | 9 passed', 'Tests  1 failed | 9 passed'],
    ['another line of the code', 'src/a.ts:12:20', 'src/a.ts:14:20'],
    ['another file', 'FAIL src/a.test.ts', 'FAIL src/b.test.ts'],
    ['a folder of the project named tmp', 'src/tmp/a.ts broke', 'src/tmp/b.ts broke'],
    ['another date in the result', "AssertionError: expected '2024-01-31 10:00' to be '2024-03-01'", "AssertionError: expected '2024-02-29 10:00' to be '2024-03-01'"],
    ['another duration in the result', 'expected 200ms', 'expected 150ms'],
    ['another port in the result', '- localhost:8080', '- localhost:9090'],
    ['a date alone', 'bad row 2024-01-31', 'bad row 2024-02-29'],
    ['a hash nobody can place', 'got 0123456789abcdef0', 'got 0123456789abcdef1'],
  ])('is another one with %s', (_what, a, b) => {
    expect(times(red(a), red(b, 'b'))).toBe(1);
  });

  it('is another one under another command, and one in between starts the count again', () => {
    expect(times(red('x'), red('x', 'b', { command: 'npm run lint' }))).toBe(1);
    expect(times(red('x'), red('y', 'b'), red('x', 'c'))).toBe(1);
    expect(times(red('x'), red('', 'b', { exitCode: 0 }), red('x', 'c'))).toBe(1);
  });

  it('the gate\'s lint step is the same one over more changed files', () => {
    const lint = (n: number, total: number, rule: string): Partial<LedgerGateResult> & { tail: string } => ({
      command: `eslint on ${n} files changed since 0123456789ab`,
      tail: `[gate] eslint on ${n} files changed since 0123456789ab: ${total} errors in them, 1 new\n  src/a.ts:3 ${rule}\n`,
    });
    const a = lint(3, 5, 'no-var');
    const b = lint(4, 9, 'no-var');
    const c = lint(4, 9, 'eqeqeq');
    expect(times(red(a.tail, 'a', a), red(b.tail, 'b', b))).toBe(2);
    expect(times(red(a.tail, 'a', a), red(c.tail, 'b', c))).toBe(1);
  });

  it('a gate that had nothing to run changes nothing', () => {
    expect(times(red('x'), red('', 'b', { exitCode: 0, skipped: 'no_changes' }), red('x', 'c'))).toBe(2);
  });

  it('counts only on a new commit it is known to have run on', () => {
    expect(times(red('x'), red('x'))).toBe(1);
    expect(times(red('x'), red('x', 'b', { headSha: undefined }))).toBe(1);
    expect(times(red('x'), red('x', 'b', { headSha: undefined }), red('x', 'c'))).toBe(2);
  });

  it('never counts output that says nothing', () => {
    expect(times(red(''), red('', 'b'))).toBe(0);
    expect(times(red('1.2s\n---'), red('3.4s\n---', 'b'))).toBe(0);
  });

  it('drops the half line a size cut leaves at the start', () => {
    const body = `${'z'.repeat(90)}\n`.repeat(100).slice(0, LEDGER_GATE_TAIL_MAX_BYTES - 40);
    const cut = (start: string): string => `${start.padEnd(LEDGER_GATE_TAIL_MAX_BYTES - body.length - 1, start)}\n${body}`;
    expect(times(red(cut('one')), red(cut('two'), 'b'))).toBe(2);
  });

  it.each([
    ['killed', 'x', null], ['out of memory by signal', 'x', 137], ['stopped', 'x', 143],
    ['no network', 'npm error code ENOTFOUND\nnpm error network request to https://registry.npmjs.org/x failed\nnpm error network This is a problem related to network connectivity.', 1],
    ['heap', `FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n${' 1: 0x10 node::Abort()\n'.repeat(12)}`, 134],
    ['disk', "cp: error writing 'a/b': No space left on device", 1],
    ['git', "fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com", 128],
    ['an API limit', 'gh: API rate limit exceeded for user ID 1. (HTTP 403)', 1],
    ['a usage limit', "You've hit your usage limit. Resets at 5pm", 1],
  ])('a run cut short changes nothing: %s', (_what, tail, exitCode) => {
    expect(gateRunWasCut({ tail, exitCode })).toBe(true);
    const cut = red(tail, 'b', { exitCode });
    expect(times(red('x'), cut, red('x', 'c'))).toBe(2);
    expect(times(cut, { ...cut, headSha: sha('c') })).toBe(0);
  });

  it.each([
    ' FAIL  src/limit.test.ts > stops at the API rate limit exceeded answer',
    '   × says You\'ve hit your usage limit',
    'AssertionError: expected "ENOSPC" to be "No space left on device"',
    'Error: ENOSPC: no space left on device, write\n ❯ src/fs.test.ts:4:1\n Test Files  1 failed (1)\n      Tests  1 failed (1)\n   Duration  2s',
    'Killed mutants: 3',
  ])('a test about such trouble still counts: %s', (tail) => {
    expect(times(red(tail), red(tail, 'b'))).toBe(2);
  });
});

describe('on the task\'s row', () => {
  it('is counted with the gate, survives the way back to the worker and a restart, and a pass drops it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-same-failure-'));
    try {
      const system = { kind: 'system' as const, workspaceId: 'daemon' };
      let ledger = new TaskLedger({ dir });
      await ledger.register({ id: 't', taskWorkspaceId: 'w', ownerWorkspaceId: 'o', title: 'x' });
      const move = async (status: string): Promise<void> => {
        const r = await ledger.update({ id: 't', status, actor: system, expectedRev: ledger.get('t')?.rev ?? 0 });
        if (!r.ok) throw new Error(r.message);
      };
      await move('review_requested');
      await ledger.recordGate('t', red('same'));
      await move('working');
      await move('review_requested');
      await ledger.recordGate('t', red('same', 'b'));
      expect(ledger.get('t')?.sameFailure).toMatchObject({ times: 2, headSha: sha('b') });
      const rev = ledger.get('t')?.rev;
      expect(await ledger.changeSameFailure('t', (f) => ({ ...f, stopped: true, askId: 'h-1' }))).toBe(true);
      expect(ledger.get('t')?.rev).toBe(rev);
      await ledger.flush();
      ledger = new TaskLedger({ dir });
      expect(ledger.get('t')?.sameFailure).toMatchObject({ times: 2, stopped: true, askId: 'h-1' });
      await ledger.recordGate('t', { ...red('ok', 'c'), exitCode: 0 });
      expect(ledger.get('t')?.sameFailure).toBeUndefined();
      expect(await ledger.changeSameFailure('t', () => null)).toBe(false);
      await ledger.flush();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
