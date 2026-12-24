import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
    expect(first).toEqual({ count: 2, startedAt: Date.parse(at(1)), lastAt: Date.parse(at(9)), recent: [{ verb: 'read', target: 'x.ts' }, { verb: 'ran', target: 'npm' }] });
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

  it('reads past a record longer than a chunk, and counts a replaced file afresh', () => {
    fs.writeFileSync(file, call(1, 'Read', { file_path: '/a/x.ts' }) + call(2, 'Read', { file_path: '/a/y.ts' }, 'x'.repeat(2_500_000)) + call(3, 'Read', { file_path: '/a/z.ts' }));
    const reader = new WorkerStepReader();
    expect(reader.read(file, 'claude')).toMatchObject({ count: 3 });
    fs.writeFileSync(file, call(1, 'Read', { file_path: '/a/x.ts' }));
    expect(reader.read(file, 'claude')).toMatchObject({ count: 1 });
  });

  it('passes over a record of many megabytes, and says when it is still reading', () => {
    const big = (second: number, mb: number) => call(second, 'Read', { file_path: '/a/big.ts' }, 'x'.repeat(mb * 1024 * 1024));
    fs.writeFileSync(file, call(1, 'Read', { file_path: '/a/x.ts' }) + big(2, 5) + call(3, 'Edit', { file_path: '/a/y.ts' }));
    const reader = new WorkerStepReader();
    const settled = () => { for (let i = 0; i < 6; i++) { const r = reader.read(file, 'claude'); if (r !== 'reading') return r; } return 'reading'; };
    expect(settled()).toMatchObject({ count: 2, recent: [{ target: 'x.ts' }, { target: 'y.ts' }] });
    fs.appendFileSync(file, Array.from({ length: 12 }, (_, i) => big(4 + i, 1)).join('') + call(20, 'Read', { file_path: '/a/z.ts' }));
    expect(reader.read(file, 'claude')).toBe('reading');
    expect(settled()).toMatchObject({ count: 15 });
  });

  it('gives no number for an agent it cannot count, or a file that is not there', () => {
    fs.writeFileSync(file, call(1, 'Read', { file_path: '/a/x.ts' }));
    const reader = new WorkerStepReader();
    for (const agent of ['opencode', 'constructor']) expect(reader.read(file, agent)).toBeNull();
    expect(reader.read(path.join(dir, 'none.jsonl'), 'claude')).toBeNull();
  });
});
