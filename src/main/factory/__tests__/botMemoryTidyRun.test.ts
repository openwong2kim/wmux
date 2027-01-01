// The nightly memory tidy-up: one isolated call over a bot's notes, applied
// only while the notes still read as it saw them, undone by inverse ops,
// with its undo row gone on Remove, Clear and bot deletion; a usage limit is
// a skip, never a failure; the env is the one a bot's turn builds.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotProfile } from '../../../shared/bot';
import { MEMORY_TIDY_LIMITS } from '../../../shared/botMemoryTidy';
import { clearMemory, forgetMemoryOfRemovedBots, memoryFile, parseEntries, readTidyInput, readTidyRow, removeMemoryEntry, serializeEntries, tidyRowFile, undoTidyRun, updateMemory } from '../botMemory';
import { approvedKeys, forgetApprovedEntry, markNotesSeen, readTidyStatus, recordApprovedEntry, setTidyEnabled } from '../botMemoryTidy';
import { TidyRunner, TidySkip, tidyDue, tidyQueryOptions, unfenced, type TidyRunDeps } from '../botMemoryTidyRun';
import { claudeTurnEnv } from '../../deck/ClaudeSdkAdapter';

const BOT = 'bot-0a1b2c3d';
let dir = '';

const NOTES = [
  'The repo uses pnpm workspaces.',
  'Run pnpm test before a PR.',
  'The owner reviews in the morning.',
  'Never force-push main.',
];
const MERGE = '{"ops":[{"op":"merge","refs":[0,1],"text":"The repo uses pnpm workspaces; run pnpm test before a PR."}]}';

function profile(over: Partial<BotProfile> = {}): BotProfile {
  return { id: BOT, workspaceId: 'ws-1', name: 'Reviewer', role: 'verifier', engine: { kind: 'claude-sdk' }, enabled: true, triggers: [], createdAt: 1, updatedAt: 1, ...over } as unknown as BotProfile;
}

function writeNotes(entries: string[]): void {
  const f = memoryFile(dir, 'memory', BOT)!;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, serializeEntries(entries));
}

function notes(): string[] {
  return parseEntries(fs.readFileSync(memoryFile(dir, 'memory', BOT)!, 'utf8'));
}

function runner(over: Partial<TidyRunDeps> = {}) {
  const posted: Array<{ code: string; args: Record<string, string | number> }> = [];
  const asked: Array<{ prompt: string; base: Parameters<TidyRunDeps['ask']>[1] }> = [];
  let bot: BotProfile | null = profile();
  const deps: TidyRunDeps = {
    wmuxDir: () => dir,
    bot: () => bot,
    bots: () => (bot ? [bot] : []),
    factoryOn: () => true,
    auth: () => ({ mode: 'subscription' }),
    authMode: () => 'subscription',
    launch: async () => ({ kind: 'run', env: { CLAUDE_CONFIG_DIR: '/acct/a' }, accountId: 'a' }),
    busy: () => false,
    ask: async (prompt, base) => {
      asked.push({ prompt, base });
      return MERGE;
    },
    claudeExecutable: () => '/usr/local/bin/claude',
    post: (_b, card) => posted.push(card.notice),
    changed: () => undefined,
    now: () => new Date(2026, 11, 7, 3, 30).getTime(),
    ...over,
  };
  return { r: new TidyRunner(deps), posted, asked, setBot: (b: BotProfile | null) => { bot = b; } };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-bot-tidy-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a tidy-up run', () => {
  it('bots turned off during the pass: the next tick runs again', async () => {
    writeNotes(NOTES);
    let on = true;
    const after = vi.fn(async () => undefined);
    const two = [profile(), profile({ id: 'bot-0000000b' })];
    const { r, asked } = runner({ bots: () => two, factoryOn: () => on, after, ask: async () => { on = false; return MERGE; } });
    await r.tick();
    on = true;
    after.mockClear();
    await r.tick();
    expect(after).toHaveBeenCalledTimes(1);
    expect(asked).toHaveLength(0);
  });

  it('leaves notes a waiting digest speaks of, and runs what follows a tick after every bot, before the next tick', async () => {
    writeNotes(NOTES);
    const order: string[] = [];
    let held = true;
    const { r, asked } = runner({ held: () => held, after: async () => { order.push(`after ${asked.length}`); } });
    await r.tick();
    expect(asked).toHaveLength(0);
    expect(await r.runNow(BOT)).toMatchObject({ ok: false });
    held = false;
    await Promise.all([r.tick(), r.tick()]);
    expect(order).toEqual(['after 0', 'after 1']);
  });

  it('applies the answer, keeps one undo row, posts the card, and undo gives the notes back', async () => {
    writeNotes(NOTES);
    const { r, posted, asked } = runner();
    expect(await r.runNow(BOT)).toEqual({ ok: true });
    expect(notes()).toEqual(['The repo uses pnpm workspaces; run pnpm test before a PR.', 'The owner reviews in the morning.', 'Never force-push main.']);
    expect(readTidyRow(dir, BOT)?.ops).toHaveLength(1);
    expect(posted).toEqual([{ code: 'memory.tidied', args: { count: 1 } }]);
    // Only the notes go to the model, fenced as data.
    expect(asked[0].prompt).toContain('[0] The repo uses pnpm workspaces.');
    expect(asked[0].base.cwd).toBe(path.join(dir, 'factory'));
    // A later write does not stop the undo.
    updateMemory(dir, 'memory', BOT, { action: 'add', text: 'Deploys go through CI.' });
    expect(undoTidyRun(dir, BOT)).toMatchObject({ ok: true, undone: 1, left: 0 });
    expect([...notes()].sort()).toEqual([...NOTES, 'Deploys go through CI.'].sort());
    expect(fs.existsSync(tidyRowFile(dir, BOT)!)).toBe(false);
  });

  it('writes nothing when the notes change while the call runs', async () => {
    writeNotes(NOTES);
    const { r, posted } = runner({
      ask: async () => {
        updateMemory(dir, 'memory', BOT, { action: 'add', text: 'A note written meanwhile.' });
        return MERGE;
      },
    });
    expect(await r.runNow(BOT)).toMatchObject({ ok: false });
    expect(notes()).toEqual([...NOTES, 'A note written meanwhile.']);
    expect(readTidyRow(dir, BOT)).toBeNull();
    expect(posted).toEqual([]);
  });

  it('never touches an entry the owner approved on a card', async () => {
    writeNotes(NOTES);
    recordApprovedEntry(dir, BOT, 'Run pnpm test before a PR.');
    const { r } = runner();
    await r.runNow(BOT);
    expect(notes()).toEqual(NOTES);
  });

  it('keeps approvals as hashes, gone when the owner removes the entry or clears', () => {
    recordApprovedEntry(dir, BOT, 'Run pnpm test before a PR.');
    expect(fs.readFileSync(path.join(dir, 'factory', 'memory-tidy.json'), 'utf8')).not.toContain('pnpm');
    expect(approvedKeys(dir, BOT, NOTES).size).toBe(1);
    forgetApprovedEntry(dir, BOT, 'Run pnpm test before a PR.');
    expect(approvedKeys(dir, BOT, NOTES).size).toBe(0);
    recordApprovedEntry(dir, BOT, 'Never force-push main.');
    forgetApprovedEntry(dir, BOT);
    expect(approvedKeys(dir, BOT, NOTES).size).toBe(0);
  });

  it('takes an answer in one code fence, and writes nothing when the switch goes off during a nightly call', async () => {
    expect(unfenced('```json\n{"ops":[]}\n```')).toBe('{"ops":[]}');
    writeNotes(NOTES);
    const fenced = runner({ ask: async () => '```json\n' + MERGE + '\n```' });
    expect(await fenced.r.runNow(BOT)).toEqual({ ok: true });
    writeNotes(NOTES);
    const off = runner({ ask: async () => { setTidyEnabled(dir, BOT, false); return MERGE; } });
    await off.r.run(BOT, 'n');
    expect(notes()).toEqual(NOTES);
  });

  it('counts a bad answer as a failure and a usage limit as a skip, turning off after FAILURES_OFF failures', async () => {
    writeNotes(NOTES);
    const limited = runner({ ask: async () => { throw new TidySkip('rate_limit'); } });
    for (let i = 0; i < MEMORY_TIDY_LIMITS.FAILURES_OFF + 1; i++) await limited.r.run(BOT, `n${i}`);
    expect(readTidyStatus(dir, BOT, 'subscription')).toMatchObject({ enabled: true, lastOutcome: 'skipped' });
    const bad = runner({ ask: async () => 'sure, here you go' });
    for (let i = 0; i < MEMORY_TIDY_LIMITS.FAILURES_OFF; i++) await bad.r.run(BOT, `n${i}`);
    expect(readTidyStatus(dir, BOT, 'subscription')).toMatchObject({ enabled: false, autoOff: true });
    expect(bad.posted).toEqual([{ code: 'memory.tidyOff', args: {} }]);
    expect(notes()).toEqual(NOTES);
  });

  it('writes nothing when the bot is deleted while the call runs', async () => {
    writeNotes(NOTES);
    const h = runner();
    h.r = new TidyRunner({ ...((h.r as unknown as { deps: TidyRunDeps }).deps), ask: async () => { h.setBot(null); return MERGE; } });
    await h.r.run(BOT, 'n');
    expect(notes()).toEqual(NOTES);
    expect(fs.existsSync(tidyRowFile(dir, BOT)!)).toBe(false);
  });

  it('runs on the env a bot turn builds, through the isolated call', async () => {
    writeNotes(NOTES);
    const { r, asked } = runner();
    await r.runNow(BOT);
    expect(asked[0].base.env).toEqual(claudeTurnEnv(process.env, { mode: 'subscription' }, { CLAUDE_CONFIG_DIR: '/acct/a' }, null));
    const api = runner({ auth: () => ({ mode: 'apiKey', apiKey: 'sk-test' }) });
    writeNotes(NOTES);
    await api.r.runNow(BOT);
    const env = api.asked[0].base.env;
    expect(env.ANTHROPIC_API_KEY).toBe('sk-test');
    expect(env.CLAUDE_CONFIG_DIR).toBe(path.join(dir, 'factory', 'claude-api-config'));
    const opts = tidyQueryOptions(asked[0].base, new AbortController());
    expect(opts).toMatchObject({ maxTurns: 1, tools: [], allowedTools: [], settingSources: [], strictMcpConfig: true, mcpServers: {}, persistSession: false });
  });

  it('runs only while the factory is on and the bot is idle', async () => {
    writeNotes(NOTES);
    expect(await runner({ busy: () => true }).r.runNow(BOT)).toMatchObject({ ok: false });
    expect(await runner({ factoryOn: () => false }).r.runNow(BOT)).toMatchObject({ ok: false });
    expect(notes()).toEqual(NOTES);
  });
});

describe('the undo row as written', () => {
  it('counts only once the notes read as the run left them, and undoes only the reviewed run', async () => {
    writeNotes(NOTES);
    const rowFile = tidyRowFile(dir, BOT)!;
    // A run stopped between its row and its notes: the notes never changed.
    fs.writeFileSync(rowFile, JSON.stringify({ at: 5, ops: [{ kind: 'merge', originals: ['x a', 'y b'], text: 'The owner reviews in the morning.' }], pending: 'not-these-notes' }));
    expect(readTidyRow(dir, BOT)).toBeNull();
    expect(undoTidyRun(dir, BOT)).toMatchObject({ ok: false });
    expect(notes()).toEqual(NOTES);
    await runner().r.runNow(BOT);
    const row = readTidyRow(dir, BOT)!;
    expect(row).not.toHaveProperty('pending');
    expect(undoTidyRun(dir, BOT, row.at + 1)).toMatchObject({ ok: false });
    expect(undoTidyRun(dir, BOT, row.at)).toMatchObject({ ok: true, undone: 1 });
  });

  it('records nothing for a bot deleted during the call, and skips a bot that woke meanwhile', async () => {
    writeNotes(NOTES);
    const h = runner();
    h.r = new TidyRunner({ ...((h.r as unknown as { deps: TidyRunDeps }).deps), ask: async () => { h.setBot(null); return 'not json'; } });
    await h.r.run(BOT, 'n');
    expect(fs.existsSync(path.join(dir, 'factory', 'memory-tidy.json'))).toBe(false);
    let woke = false;
    let asked = 0;
    const w = runner({ launch: async () => { woke = true; return { kind: 'run', env: {}, accountId: null }; }, busy: () => woke, ask: async () => { asked += 1; return MERGE; } });
    await w.r.run(BOT, 'n');
    expect(asked).toBe(0);
  });
});

describe('the nightly pass', () => {
  it('runs a due bot once a night, catches up once, and leaves unchanged notes alone', async () => {
    writeNotes(NOTES);
    let calls = 0;
    const { r } = runner({ ask: async () => { calls += 1; return '{"ops":[]}'; } });
    await r.tick();
    await r.tick();
    expect(calls).toBe(1);
    expect(tidyDue(BOT, new Date(2026, 11, 7, 14, 0), '2026-12-06')).toBe('2026-12-07');
    expect(tidyDue(BOT, new Date(2026, 11, 7, 2, 0), '2026-12-06')).toBeNull();
    // Further west the date goes back: that night was done.
    expect(tidyDue(BOT, new Date(2026, 11, 6, 14, 0), '2026-12-07')).toBeNull();
  });
});

describe('the nightly pass after a skip or an undo', () => {
  it('waits an hour after a skip, and does not tidy an undone run again', async () => {
    writeNotes(NOTES);
    let calls = 0;
    const skip = runner({ ask: async () => { calls += 1; throw new TidySkip('rate_limit'); } });
    await skip.r.tick();
    await skip.r.tick();
    expect(calls).toBe(1);
    const h = runner();
    await h.r.runNow(BOT);
    undoTidyRun(dir, BOT);
    markNotesSeen(dir, BOT, readTidyInput(dir, BOT)!.snapshot);
    let again = 0;
    const later = runner({ ask: async () => { again += 1; return MERGE; }, now: () => new Date(2026, 11, 8, 12, 0).getTime() });
    await later.r.tick();
    expect(again).toBe(0);
  });

  it('refuses to write over a state file it cannot read', () => {
    fs.mkdirSync(path.join(dir, 'factory'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'factory', 'memory-tidy.json'), '{not json');
    expect(() => setTidyEnabled(dir, BOT, false)).toThrow();
    expect(fs.readFileSync(path.join(dir, 'factory', 'memory-tidy.json'), 'utf8')).toBe('{not json');
  });
});

describe('the undo row goes with the notes', () => {
  it('on Remove, Clear and the deleted-bot sweep', async () => {
    const make = async () => {
      writeNotes(NOTES);
      await runner().r.runNow(BOT);
      expect(fs.existsSync(tidyRowFile(dir, BOT)!)).toBe(true);
    };
    await make();
    const first = notes()[0];
    removeMemoryEntry(dir, 'memory', BOT, 0, first);
    expect(fs.existsSync(tidyRowFile(dir, BOT)!)).toBe(false);
    await make();
    clearMemory(dir, 'memory', BOT);
    expect(fs.existsSync(tidyRowFile(dir, BOT)!)).toBe(false);
    await make();
    forgetMemoryOfRemovedBots(dir, () => false);
    expect(fs.existsSync(tidyRowFile(dir, BOT)!)).toBe(false);
  });
});
