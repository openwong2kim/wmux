// What a pane parses is acknowledged once parsed; everything else on receipt.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OUTPUT_ACK_CHARS, __resetOutputFlowForTests, deliverCounted, forgetOutput, outputParsed, outputWritten,
  settleAllOutput, settleOutput, startOutputFlow, trackOutput,
} from '../outputFlow';
import { __resetTerminalOutputSchedulerForTests, writeTerminalOutput } from '../terminalOutputScheduler';

const BIG = OUTPUT_ACK_CHARS;
let acks: Array<[string, number]> = [];
beforeEach(() => { acks = []; startOutputFlow((id, chars) => { acks.push([id, chars]); }); });
afterEach(() => { __resetOutputFlowForTests(); __resetTerminalOutputSchedulerForTests(); });

const onScreen = (id: string, chars: number): void => deliverCounted(id, chars, () => trackOutput(id));

describe('outputFlow', () => {
  it('says the page is ready before any output', () => {
    expect(acks).toEqual([['', 0]]);
  });

  it('acknowledges output nobody parses on receipt: a hidden pane, a resync, no listener', () => {
    deliverCounted('a', BIG, () => undefined);
    expect(acks.slice(1)).toEqual([['a', BIG]]);
  });

  it('acknowledges a pane on screen only as its terminal parses', () => {
    onScreen('a', BIG * 2);
    expect(acks).toHaveLength(1);
    outputWritten('a');
    outputWritten('a');
    outputParsed('a', BIG, false);
    expect(acks.slice(1)).toEqual([['a', BIG]]);
    outputParsed('a', BIG, true);
    expect(acks.slice(1)).toEqual([['a', BIG], ['a', BIG]]);
  });

  it('typing sends no acknowledgement', () => {
    for (let i = 0; i < 1000; i++) {
      onScreen('a', 1);
      outputWritten('a');
      outputParsed('a', 1, true);
    }
    expect(acks).toHaveLength(1);
  });

  it('a caught-up terminal closes the count, however the bytes changed on the way', () => {
    onScreen('a', BIG + 10);
    outputWritten('a');
    outputParsed('a', BIG, true); // 10 chars were held out of the stream
    expect(acks.slice(1)).toEqual([['a', BIG + 10]]);
  });

  it('a pane that goes off screen, and a hidden window, finish what they had queued; late parses add nothing', () => {
    onScreen('a', BIG);
    onScreen('b', BIG);
    outputWritten('a');
    settleOutput('a');
    expect(acks.slice(1)).toEqual([['a', BIG]]);
    outputParsed('a', BIG, false);
    settleAllOutput();
    expect(acks.slice(1)).toEqual([['a', BIG], ['b', BIG]]);
  });

  it('output that arrives after a pane was hidden takes its queue with it', () => {
    onScreen('a', BIG);
    deliverCounted('a', 1, () => undefined);
    expect(acks.slice(1)).toEqual([['a', BIG + 1]]);
  });

  it('an ended pty, and a listener that throws, leave nothing open', () => {
    onScreen('a', BIG);
    forgetOutput('a');
    expect(acks.slice(1)).toEqual([['a', BIG]]);
    expect(() => deliverCounted('b', BIG, () => { throw new Error('x'); })).toThrow('x');
    expect(acks.slice(1)).toEqual([['a', BIG], ['b', BIG]]);
  });

  it('counts nothing where there is no main process to tell', () => {
    startOutputFlow(undefined);
    let delivered = 0;
    deliverCounted('a', BIG, () => { delivered++; });
    expect(delivered).toBe(1);
    expect(acks).toHaveLength(1);
  });
});

describe('writeTerminalOutput onParsed', () => {
  it('reports the chars of each write once the terminal parsed it, never for a replay write', async () => {
    const callbacks: Array<() => void> = [];
    const written: string[] = [];
    const terminal = { write: (d: string, cb?: () => void) => { written.push(d); if (cb) callbacks.push(cb); } };
    const parsed: number[] = [];
    const base = { foreground: true, onParsed: (n: number) => { parsed.push(n); } };
    writeTerminalOutput(terminal, 'x'.repeat(40_000), base);
    writeTerminalOutput(terminal, 'replay', { ...base, write: (d) => { written.push(d); } });
    await vi.waitFor(() => expect(written.join('')).toBe('x'.repeat(40_000) + 'replay'), { timeout: 5_000 });
    expect(parsed).toEqual([]);
    callbacks.forEach((cb) => cb());
    expect(parsed.reduce((a, b) => a + b, 0)).toBe(40_000);
  });
});
