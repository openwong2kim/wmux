import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkerStepReader } from '../workerSteps';

let dir = '';
let file = '';
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-steps-')); file = path.join(dir, 't.jsonl'); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const call = (second: number, name: string, input: object, pad = '') => `${JSON.stringify({
  type: 'assistant', uuid: `u${second}`, timestamp: at(second), message: { role: 'assistant', content: [{ type: 'tool_use', id: `t${second}`, name, input }, ...(pad ? [{ type: 'text', text: pad }] : [])] },
})}\n`;

describe('a worker\'s steps', () => {
  it('counts from the start of the file, and the same after a restart', () => {
    fs.writeFileSync(file, call(1, 'Read', { file_path: '/a/x.ts' }) + call(9, 'Bash', { command: 'npm test --token abc' }));
    const reader = new WorkerStepReader();
    const first = reader.read(file, 'claude');
    expect(first).toEqual({ count: 2, startedAt: Date.parse(at(1)), lastAt: Date.parse(at(9)), recent: [{ verb: 'read', target: 'x.ts' }, { verb: 'ran', target: 'npm test' }] });
    fs.appendFileSync(file, call(20, 'Edit', { file_path: '/a/y.ts' }));
    expect(reader.read(file, 'claude')).toMatchObject({ count: 3, startedAt: Date.parse(at(1)), lastAt: Date.parse(at(20)) });
    expect(new WorkerStepReader().read(file, 'claude')).toEqual(reader.read(file, 'claude'));
  });

  it('waits for a record still being written, and reads it once', () => {
    const whole = call(2, 'Read', { file_path: '/a/x.ts' });
    fs.writeFileSync(file, call(1, 'Read', { file_path: '/a/w.ts' }) + whole.slice(0, 40));
    const reader = new WorkerStepReader();
    expect(reader.read(file, 'claude')).toMatchObject({ count: 1 });
    fs.appendFileSync(file, whole.slice(40));
    expect(reader.read(file, 'claude')).toMatchObject({ count: 2 });
    expect(reader.read(file, 'claude')).toMatchObject({ count: 2 });
  });

  /** Asks until the file is read to its end, as a panel does. */
  const settled = (reader: WorkerStepReader) => vi.waitFor(() => {
    const steps = reader.read(file, 'claude');
    expect(steps).not.toBe('reading');
    return steps;
  }, { timeout: 10_000, interval: 5 });
  const big = (second: number, kb: number) => call(second, 'Read', { file_path: '/a/big.ts' }, 'x'.repeat(kb * 1024));

  it('reads a record longer than a chunk, passes over a huge one, and counts a replaced file afresh', async () => {
    fs.writeFileSync(file, call(1, 'Read', { file_path: '/a/x.ts' }) + big(2, 700) + big(3, 5_000) + call(4, 'Edit', { file_path: '/a/y.ts' }));
    const reader = new WorkerStepReader();
    expect(await settled(reader)).toMatchObject({ count: 3, recent: [{ target: 'x.ts' }, { target: 'big.ts' }, { target: 'y.ts' }] });
    fs.writeFileSync(file, call(1, 'Read', { file_path: '/a/x.ts' }));
    expect(await settled(reader)).toMatchObject({ count: 1 });
  });

  it('gives a long file back after its time, and reads on by itself', async () => {
    fs.writeFileSync(file, Array.from({ length: 60 }, (_, i) => big(i, 200)).join(''));
    const reader = new WorkerStepReader();
    // No time at all: one record, then the rest on its own.
    expect(reader.read(file, 'claude', 0)).toBe('reading');
    expect(reader.read(file, 'claude')).toBe('reading');
    expect(await settled(reader)).toMatchObject({ count: 60 });
  });

  it('gives no number for an agent it cannot count, or a file that is not there', () => {
    fs.writeFileSync(file, call(1, 'Read', { file_path: '/a/x.ts' }));
    const reader = new WorkerStepReader();
    for (const agent of ['opencode', 'constructor']) expect(reader.read(file, agent)).toBeNull();
    expect(reader.read(path.join(dir, 'none.jsonl'), 'claude')).toBeNull();
  });
});
