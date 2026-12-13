import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PR_FIX_CYCLES_MAX_PRS, PR_FIX_CYCLES_PRUNE_MS, PrFixCycles, routeCiFailing } from '../PrFixCycles';
import { clampPrFixCycleCap } from '../../../shared/prFixCycleCap';
import type { PrStatus } from '../../../shared/types';

const URL = 'https://github.com/o/r/pull/7';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmpFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-fix-cycles-'));
  dirs.push(dir);
  return path.join(dir, 'pr-fix-cycles.json');
}

function make(opts: { cap?: number; enabled?: boolean; file?: string | null; now?: () => number; changed?: () => void } = {}) {
  let cap = opts.cap ?? 3;
  let enabled = opts.enabled ?? true;
  const cycles = new PrFixCycles({
    file: opts.file ?? null,
    cap: () => cap,
    enabled: () => enabled,
    changed: opts.changed,
    now: opts.now,
  });
  return { cycles, setCap: (n: number) => { cap = n; }, setEnabled: (on: boolean) => { enabled = on; } };
}

const pr = (over: Partial<PrStatus>): PrStatus => ({ number: 7, state: 'open', checks: 'pending', url: URL, ...over } as PrStatus);

describe('PrFixCycles', () => {
  it('counts a red head once, and escalates on the cap-th red head, then stays quiet', () => {
    const changed = vi.fn();
    const { cycles } = make({ changed });
    expect(cycles.decide(URL, 7, 'a')).toEqual({ verdict: 'nudge', fresh: true });
    // A re-run failing on the same head is the same cycle.
    expect(cycles.decide(URL, 7, 'a')).toEqual({ verdict: 'nudge', fresh: false });
    expect(cycles.decide(URL, 7, 'b').verdict).toBe('nudge');
    expect(cycles.decide(URL, 7, 'c')).toEqual({ verdict: 'escalate', fresh: true });
    expect(cycles.decide(URL, 7, 'd')).toEqual({ verdict: 'quiet', fresh: true });
    expect(cycles.state(URL)).toEqual({ cycles: 4, paused: true });
    expect(cycles.paused()).toEqual([expect.objectContaining({ url: URL, prNumber: 7, headSha: 'd', cycles: 4 })]);
    expect(changed).toHaveBeenCalled();
  });

  it('two panes on one head count it once, and the second reads the saved verdict', () => {
    const { cycles } = make({ cap: 1 });
    expect(cycles.decide(URL, 7, 'a')).toEqual({ verdict: 'escalate', fresh: true });
    expect(cycles.decide(URL, 7, 'a')).toEqual({ verdict: 'escalate', fresh: false });
    expect(cycles.state(URL)?.cycles).toBe(1);
  });

  it('a restart on the same head counts nothing and decides nothing again', () => {
    const file = tmpFile();
    const first = make({ cap: 2, file }).cycles;
    first.decide(URL, 7, 'a');
    expect(first.decide(URL, 7, 'b').verdict).toBe('escalate');
    first.flush();
    const again = make({ cap: 2, file }).cycles;
    expect(again.decide(URL, 7, 'b')).toEqual({ verdict: 'escalate', fresh: false });
    expect(again.state(URL)).toEqual({ cycles: 2, paused: true });
  });

  it('green, merged or closed resets the count, also after a reload', () => {
    for (const reading of [pr({ checks: 'passing' }), pr({ state: 'merged' }), pr({ state: 'closed' })]) {
      const file = tmpFile();
      const one = make({ cap: 3, file }).cycles;
      one.decide(URL, 7, 'a');
      one.decide(URL, 7, 'b');
      one.flush();
      const two = make({ cap: 3, file }).cycles;
      two.observe('pty-1', reading);
      expect(two.state(URL)).toBeUndefined();
      two.flush();
      expect(make({ cap: 3, file }).cycles.state(URL)).toBeUndefined();
    }
  });

  it('a paused PR that merges or closes stays listed until resumed or dismissed; green ends it', () => {
    for (const reading of [pr({ state: 'merged' }), pr({ state: 'closed' })]) {
      const { cycles } = make({ cap: 1 });
      cycles.decide(URL, 7, 'a');
      cycles.observe('pty-1', reading);
      expect(cycles.paused()).toHaveLength(1);
    }
    const { cycles } = make({ cap: 1 });
    cycles.decide(URL, 7, 'a');
    cycles.observe('pty-1', pr({ checks: 'passing' }));
    expect(cycles.paused()).toEqual([]);
  });

  it('a head nudged before the pause stays quiet when read red again (a force-push back to it)', () => {
    const { cycles } = make({ cap: 2 });
    expect(cycles.decide(URL, 7, 'a').verdict).toBe('nudge');
    expect(cycles.decide(URL, 7, 'b').verdict).toBe('escalate');
    expect(cycles.decide(URL, 7, 'a')).toEqual({ verdict: 'quiet', fresh: false });
  });

  it('a failed write stays dirty and is tried again', () => {
    const write = vi.fn().mockImplementationOnce(() => { throw new Error('EIO'); });
    const cycles = new PrFixCycles({ file: '/nonexistent/pr-fix-cycles.json', cap: () => 3, enabled: () => true, write });
    cycles.decide(URL, 7, 'a');
    cycles.flush();
    cycles.flush();
    expect(write).toHaveBeenCalledTimes(2);
    cycles.flush();
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('a pending reading (a new push) or a failed lookup changes nothing', () => {
    const { cycles } = make();
    cycles.decide(URL, 7, 'a');
    cycles.observe('pty-1', pr({ checks: 'pending', headSha: 'b' } as Partial<PrStatus>));
    cycles.observe('pty-1', null);
    expect(cycles.state(URL)?.cycles).toBe(1);
  });

  it('a cap turned to 0 after a pause un-pauses the PR: it is nudged and no longer listed as paused', () => {
    const { cycles, setCap } = make({ cap: 1 });
    expect(cycles.decide(URL, 7, 'a').verdict).toBe('escalate');
    setCap(0);
    expect(cycles.paused()).toEqual([]);
    expect(cycles.state(URL)).toEqual({ cycles: 1, paused: false });
    expect(cycles.decide(URL, 7, 'b').verdict).toBe('nudge');
  });

  it('writes the file only when something changed', () => {
    const write = vi.fn();
    const cycles = new PrFixCycles({ file: '/nonexistent/pr-fix-cycles.json', cap: () => 3, enabled: () => true, write });
    cycles.flush();
    expect(write).not.toHaveBeenCalled();
    cycles.decide(URL, 7, 'a');
    cycles.flush();
    cycles.flush();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('a head of no known commit is nudged and not counted; a cap of 0 counts nothing', () => {
    const { cycles, setCap } = make({ cap: 1 });
    expect(cycles.decide(URL, 7, undefined)).toEqual({ verdict: 'nudge', fresh: true });
    expect(cycles.state(URL)).toBeUndefined();
    setCap(0);
    expect(cycles.decide(URL, 7, 'a').verdict).toBe('nudge');
    expect(cycles.state(URL)).toBeUndefined();
  });

  it('with "Show pull request status" off nothing is counted, reset or listed', () => {
    const { cycles, setEnabled } = make({ cap: 1 });
    cycles.decide(URL, 7, 'a');
    setEnabled(false);
    expect(cycles.decide(URL, 7, 'b').verdict).toBe('nudge');
    cycles.observe('pty-1', pr({ checks: 'passing' }));
    expect(cycles.paused()).toEqual([]);
    expect(cycles.state(URL)).toBeUndefined();
    setEnabled(true);
    expect(cycles.state(URL)).toEqual({ cycles: 1, paused: true });
  });

  it('resume and dismiss start the count over; resume answers the paused PR for its one nudge', () => {
    const { cycles } = make({ cap: 1 });
    cycles.decide(URL, 7, 'a');
    cycles.noteFailing(URL, 'a', ['build', 'build', 'test']);
    expect(cycles.resume(URL)).toEqual(expect.objectContaining({ url: URL, headSha: 'a', cycles: 1, failing: ['build', 'test'] }));
    expect(cycles.state(URL)).toBeUndefined();
    expect(cycles.resume(URL)).toBeUndefined();
    cycles.decide(URL, 7, 'b');
    expect(cycles.dismiss(URL)).toBe(true);
    expect(cycles.paused()).toEqual([]);
  });

  it('keeps the failing checks only for the head it is on', () => {
    const { cycles } = make({ cap: 1 });
    cycles.decide(URL, 7, 'a');
    cycles.noteFailing(URL, 'old', ['lint']);
    expect(cycles.paused()[0].failing).toEqual([]);
  });

  it('moves a corrupt file aside and starts empty', () => {
    const file = tmpFile();
    fs.writeFileSync(file, '{ not json');
    const { cycles } = make({ file });
    expect(cycles.paused()).toEqual([]);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readdirSync(path.dirname(file)).some((f) => f.startsWith('pr-fix-cycles.json.corrupt-'))).toBe(true);
  });

  it('drops PRs idle past the prune age and keeps at most the cap of PRs, on load', () => {
    const file = tmpFile();
    let now = 1_000_000_000_000;
    const one = make({ cap: 1, file, now: () => now }).cycles;
    for (let i = 0; i <= PR_FIX_CYCLES_MAX_PRS + 5; i++) {
      now += 1;
      one.decide(`${URL}${i}`, i, 'h');
    }
    one.flush();
    const kept = JSON.parse(fs.readFileSync(file, 'utf8')).prs;
    expect(Object.keys(kept)).toHaveLength(PR_FIX_CYCLES_MAX_PRS);
    now += PR_FIX_CYCLES_PRUNE_MS + 10;
    expect(make({ cap: 1, file, now: () => now }).cycles.paused()).toEqual([]);
  });
});

describe('routeCiFailing', () => {
  const e = { url: URL, prNumber: 7, headSha: 'a', workspaceId: 'ws', ptyId: 'p' };

  it('at the cap neither nudge effect runs (no pr.ci bus event for a brain workspace, no pane line); the owner is asked once', () => {
    const { cycles } = make({ cap: 1 });
    const nudge = vi.fn();
    const escalate = vi.fn();
    expect(routeCiFailing(cycles, e, { nudge, escalate })).toBe('escalate');
    // The same head from a second pane: decided already, nothing more.
    expect(routeCiFailing(cycles, { ...e, ptyId: 'q' }, { nudge, escalate })).toBe('escalate');
    expect(routeCiFailing(cycles, { ...e, headSha: 'b' }, { nudge, escalate })).toBe('quiet');
    expect(nudge).not.toHaveBeenCalled();
    expect(escalate).toHaveBeenCalledTimes(1);
  });

  it('below the cap, or with no counter, nudges as before', () => {
    const nudge = vi.fn();
    expect(routeCiFailing(make().cycles, e, { nudge, escalate: vi.fn() })).toBe('nudge');
    expect(routeCiFailing(null, e, { nudge, escalate: vi.fn() })).toBe('nudge');
    expect(nudge).toHaveBeenCalledTimes(2);
  });
});

describe('clampPrFixCycleCap', () => {
  it('keeps whole numbers in 0..20 and falls back to 3', () => {
    expect(clampPrFixCycleCap(0)).toBe(0);
    expect(clampPrFixCycleCap(7.6)).toBe(8);
    expect(clampPrFixCycleCap(99)).toBe(20);
    expect(clampPrFixCycleCap(-1)).toBe(0);
    expect(clampPrFixCycleCap('5')).toBe(3);
    expect(clampPrFixCycleCap(Number.NaN)).toBe(3);
  });
});
