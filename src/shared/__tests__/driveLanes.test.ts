import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askInTurn, SILENT_DRIVE_MS, SilentDrive } from '../driveLanes';

/** Questions that are answered when the test says so. */
function drives() {
  const asked: string[] = [];
  const answers = new Map<string, () => void>();
  return {
    asked,
    ask: (drive: string, name: string) => askInTurn(drive, () => {
      asked.push(name);
      return new Promise<string>((resolve) => { answers.set(name, () => resolve(name)); });
    }),
    answer: (...names: string[]) => { for (const name of names) answers.get(name)?.(); },
  };
}
/** What became of a question, by now. */
function outcome(question: Promise<string>) {
  const seen: { value?: string } = {};
  question.then((value) => { seen.value = value; }, (err: unknown) => { seen.value = err instanceof SilentDrive ? 'silent' : String(err); });
  return seen;
}
const soon = () => vi.advanceTimersByTimeAsync(1);

describe('askInTurn', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('asks a drive one question at a time, whatever becomes of the one before', async () => {
    const d = drives();
    const first = outcome(d.ask('a', 'a1'));
    const failing = outcome(askInTurn('a', () => { d.asked.push('a2'); return Promise.reject(new Error('no such file')); }));
    const third = outcome(d.ask('a', 'a3'));
    const other = outcome(d.ask('b', 'b1'));
    await soon();
    expect(d.asked).toEqual(['a1', 'b1']);
    d.answer('a1', 'b1');
    await soon();
    expect(d.asked).toEqual(['a1', 'b1', 'a2', 'a3']);
    expect([first.value, failing.value, third.value, other.value]).toEqual(['a1', 'Error: no such file', undefined, 'b1']);
    d.answer('a3');
    await soon();
    expect(third.value).toBe('a3');
  });

  it('asks a silent drive nothing more until it is back, and the others as before', async () => {
    const d = drives();
    const waiting = [outcome(d.ask('a', 'a1')), outcome(d.ask('a', 'a2'))];
    await vi.advanceTimersByTimeAsync(SILENT_DRIVE_MS - 1);
    expect(waiting.map((q) => q.value)).toEqual([undefined, undefined]);
    await soon();
    expect(waiting.map((q) => q.value)).toEqual(['silent', 'silent']);
    for (let round = 0; round < 10; round++) {
      const again = outcome(d.ask('a', 'again'));
      const other = outcome(d.ask('b', `b${round}`));
      await soon();
      d.answer(`b${round}`);
      await soon();
      expect([again.value, other.value]).toEqual(['silent', `b${round}`]);
    }
    expect(d.asked.filter((name) => !name.startsWith('b'))).toEqual(['a1']);

    // The one that was given up meanwhile is not made up for.
    d.answer('a1');
    await soon();
    const back = outcome(d.ask('a', 'a3'));
    await soon();
    d.answer('a3');
    await soon();
    expect(back.value).toBe('a3');
    expect(d.asked).not.toContain('a2');
  });

  it('gives a slow drive the time it needs: the clock runs for the question that is open', async () => {
    const d = drives();
    const names = Array.from({ length: 40 }, (_, i) => `a${i}`);
    const waiting = names.map((name) => outcome(d.ask('a', name)));
    for (const name of names) {
      await vi.advanceTimersByTimeAsync(SILENT_DRIVE_MS / 10);
      d.answer(name);
    }
    await soon();
    expect(waiting.map((q) => q.value)).toEqual(names);
    // It falls silent with more to come: all of them are over.
    const last = ['x1', 'x2', 'x3'].map((name) => outcome(d.ask('a', name)));
    await vi.advanceTimersByTimeAsync(SILENT_DRIVE_MS - 100);
    d.answer('x1');
    await vi.advanceTimersByTimeAsync(SILENT_DRIVE_MS - 100);
    expect(last.map((q) => q.value)).toEqual(['x1', undefined, undefined]);
    await vi.advanceTimersByTimeAsync(200);
    expect(last.map((q) => q.value)).toEqual(['x1', 'silent', 'silent']);
    d.answer('x2');
    await soon();
  });

  it('keeps a place for the drive wmux itself is on', async () => {
    const d = drives();
    const own = path.parse(os.homedir()).root.toLowerCase();
    const others = ['a', 'b', 'c', 'd'].map((name) => outcome(d.ask(name, name)));
    const here = outcome(d.ask(own, 'own'));
    await soon();
    expect(d.asked).toEqual(['a', 'b', 'c', 'own']);
    d.answer('own');
    await vi.advanceTimersByTimeAsync(SILENT_DRIVE_MS);
    expect([here.value, ...others.map((q) => q.value)]).toEqual(['own', 'silent', 'silent', 'silent', 'silent']);
    // Also while the three are silent.
    const again = outcome(d.ask(own, 'own again'));
    await soon();
    d.answer('own again');
    await soon();
    expect(again.value).toBe('own again');
    d.answer('a', 'b', 'c');
    await soon();
  });

  it('has three questions open at most, to all drives together', async () => {
    const d = drives();
    const names = ['a', 'b', 'c', 'd', 'e'];
    const waiting = names.map((name) => outcome(d.ask(name, name)));
    await soon();
    expect(d.asked).toEqual(['a', 'b', 'c']);
    d.answer('b');
    await soon();
    expect(d.asked).toEqual(['a', 'b', 'c', 'd']);
    await vi.advanceTimersByTimeAsync(SILENT_DRIVE_MS);
    expect(waiting.map((q) => q.value)).toEqual(['silent', 'b', 'silent', 'silent', 'silent']);

    d.answer('a', 'c', 'd');
    await soon();
    const again = names.map((name) => outcome(d.ask(name, `${name} again`)));
    for (let i = 0; i < 2; i++) {
      await soon();
      d.answer(...names.map((name) => `${name} again`));
    }
    await soon();
    expect(again.map((q) => q.value)).toEqual(names.map((name) => `${name} again`));
    expect(d.asked).not.toContain('e');
  });
});
