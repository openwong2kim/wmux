// The mention watch's loop: a baseline first, nothing while the owner's
// login is unknown, the cursor saved before an access request is noted.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_BOT_BUDGETS, type BotProfile } from '../../../shared/bot';
import { MentionWatch, type MentionWatchPorts } from '../githubMentionWatch';

const REPO = 'github.com/acme/widgets';
const T0 = Date.parse('2026-12-07T10:00:00Z');
let dir = '';
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-mention-watch-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const bot = { version: 1, id: 'bot-0000000a', workspaceId: 'ws-1', role: 'verifier', name: 'Reviewer', engine: { kind: 'claude-sdk' }, triggers: [], budget: { ...DEFAULT_BOT_BUDGETS.verifier }, repo: { repoKey: REPO, repoPath: '/r' }, enabled: true, createdAt: 1, updatedAt: 1 } as BotProfile;
const raw = (id: number, author: string) => ({ id, body: '/wmux reviewer look', created_at: new Date(T0 + 60_000 + id).toISOString(), updated_at: new Date(T0 + 60_000 + id).toISOString(), html_url: `https://github.com/acme/widgets/issues/7#issuecomment-${id}`, user: { login: author, type: 'User' }, performed_via_github_app: null });

function make(over: Partial<MentionWatchPorts> = {}, results: Array<{ ok: true; fact: never } | { ok: false; code: 'write_failed' | 'duplicate' }> = []) {
  const appended: unknown[] = [];
  const noted: unknown[] = [];
  let login: string | null = 'me';
  let now = T0;
  const read = vi.fn(async () => ({ ok: true as const, value: [raw(1, 'trusty'), raw(2, 'stranger')] }));
  const ports: MentionWatchPorts = {
    facts: { append: (d: unknown) => { appended.push(d); return {} as never; }, appendResult: (d: unknown) => { appended.push(d); return results.shift() ?? { ok: true, fact: {} as never }; } } as never,
    allBots: () => [bot],
    trust: { trustedAuthors: () => ['trusty'], ownerLogin: () => null, ownLogin: () => login },
    asks: { note: (d) => { noted.push({ d, saved: fs.readFileSync(path.join(dir, 'm.json'), 'utf8') }); } },
    read,
    stateFile: path.join(dir, 'm.json'),
    now: () => now,
    log: () => undefined,
    ...over,
  };
  const w = new MentionWatch(ports);
  return { w, appended, noted, read, setLogin: (l: string | null) => { login = l; }, setNow: (n: number) => { now = n; } };
}

describe('MentionWatch', () => {
  it('reads nothing while the owner\'s login is unknown, takes a baseline, then writes facts and notes refusals', async () => {
    const m = make();
    m.setLogin(null);
    await m.w.tick();
    expect(m.read).not.toHaveBeenCalled();
    m.setLogin('me');
    await m.w.tick();
    expect(m.read).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'm.json'), 'utf8')).repos[REPO].at).toBe(new Date(T0).toISOString());
    m.setNow(T0 + 120_000);
    await m.w.tick();
    expect(m.read).toHaveBeenCalledTimes(1);
    expect(m.appended).toHaveLength(1);
    expect(m.noted).toHaveLength(1);
    // The refused id was saved in the cursor before the request was noted.
    const saved = JSON.parse((m.noted[0] as { saved: string }).saved);
    expect(saved.repos[REPO].seen).toContain(2);
    m.w.stop();
  });

  it('follows full pages, so a burst inside the overlap cannot stall the cursor', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ ...raw(1000 + i, 'stranger'), body: 'nothing' }));
    const read = vi.fn(async (_p: string, _k: string, _s: string, _n: number, page: number) => ({ ok: true as const, value: page === 1 ? page1 : [raw(5, 'trusty')] }));
    const m = make({ read });
    await m.w.tick();
    m.setNow(T0 + 120_000);
    await m.w.tick();
    expect(read.mock.calls.map((c) => c[4])).toEqual([1, 2]);
    expect(m.appended).toHaveLength(1);
    // A read cut at the page cap goes on without the overlap.
    const capped = make({ read: vi.fn(async () => ({ ok: true as const, value: page1 })) });
    await capped.w.tick();
    capped.setNow(T0 + 120_000);
    await capped.w.tick();
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'm.json'), 'utf8')).repos[REPO];
    expect(saved.noOverlap).toBe(true);
    capped.w.stop();
    m.w.stop();
  });

  it('does not move the cursor when a fact could not be written, and drops every cursor when bots are off', async () => {
    let on = true;
    const m = make({ enabled: () => on }, [{ ok: false, code: 'write_failed' }]);
    await m.w.tick();
    m.setNow(T0 + 120_000);
    await m.w.tick();
    expect(m.noted).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'm.json'), 'utf8')).repos[REPO].seen).toEqual([]);
    await m.w.tick();
    expect(m.noted).toHaveLength(1);
    on = false;
    await m.w.tick();
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'm.json'), 'utf8')).repos).toEqual({});
    m.w.stop();
  });

  it('keeps its cursor across a restart, so a comment is never read twice', async () => {
    const m = make();
    await m.w.tick();
    m.setNow(T0 + 120_000);
    await m.w.tick();
    m.w.stop();
    const n = make();
    n.setNow(T0 + 180_000);
    await n.w.tick();
    expect(n.appended).toEqual([]);
    expect(n.noted).toEqual([]);
    n.w.stop();
  });
});
