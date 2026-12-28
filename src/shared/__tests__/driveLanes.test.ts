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
