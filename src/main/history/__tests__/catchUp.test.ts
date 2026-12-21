import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CATCH_UP_FILE, listCatchUp, readRunHistory, writeSeen } from '../catchUp';

const dirs: string[] = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-catchup-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const file = (entries: unknown[]) => JSON.stringify({ version: 1, entries, active: [] });
const e = (id: string, sessionId: string, at: number, over: Record<string, unknown> = {}) => ({
  id, sessionId, workspace: 'Backend', agent: 'Claude Code', outcome: 'completed', at, summary: `said ${id}`, ...over,
});

describe('main reads the run history read-only', () => {
  it('reads the store without writing it, drops malformed entries, and falls back to the backup', async () => {
    const dir = tmp();
    const history = path.join(dir, 'phone-run-history.json');
    const text = file([e('a', 'p1', 1), { id: 3 }, e('b', 'p1', 2, { outcome: 'failed', failure: { reason: 'bogus' } })]);
    fs.writeFileSync(history, text);
    const before = fs.statSync(history).mtimeMs;
    const read = await readRunHistory(dir);
    expect(read?.map((x) => x.id)).toEqual(['a', 'b']);
    expect(read?.[1].failure).toBeUndefined();
    expect(fs.readFileSync(history, 'utf8')).toBe(text);
    expect(fs.statSync(history).mtimeMs).toBe(before);
    expect(fs.readdirSync(dir)).toEqual(['phone-run-history.json']);

    fs.writeFileSync(history, '{torn');
    fs.writeFileSync(`${history}.bak`, file([e('c', 'p2', 3)]));
    expect((await readRunHistory(dir))?.map((x) => x.id)).toEqual(['c']);
    expect(await readRunHistory(tmp())).toEqual([]);
    fs.rmSync(`${history}.bak`);
    expect(await readRunHistory(dir)).toBeNull();
  });

  it('lists what is new since the saved marker, and nothing once the marker is the newest', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'phone-run-history.json'), file([e('a', 'p1', 1000), e('b', 'p2', 2000)]));
    const first = await listCatchUp(dir, 3000);
    expect(first.ok && first.turns.map((t) => t.id)).toEqual(['b', 'a']);
    expect(first.ok && first.seen).toBeNull();
    writeSeen(dir, first.ok && first.newest ? first.newest : { id: 'x', at: 0 }, 3500);
    expect(JSON.parse(fs.readFileSync(path.join(dir, CATCH_UP_FILE), 'utf8'))).toEqual({ version: 1, seen: { id: 'b', at: 2000 }, lookedAt: 3500 });
    const second = await listCatchUp(dir, 4000);
    expect(second.ok && second.turns).toEqual([]);
    // The empty line says when the owner looked, not when the last run ended.
    expect(second.ok && second.lookedAt).toBe(3500);
  });
});
