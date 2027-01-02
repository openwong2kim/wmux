// The owner's Commands IPC: only the main window's top frame is answered;
// read gives availability, the switch, the masked log and the rules;
// "Always allow" turns a command refused as not on the list into a rule for
// exactly that command (which the gate then allows), and a rule the store
// refuses comes back with its reason; Remove takes a rule out by index and
// text; the switch is saved and read by the gate.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', isPackaged: false, on: vi.fn() }, ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn() }, BrowserWindow: class {} }));

// The real write, which a test can let fail.
vi.mock('../../../daemon/util/atomicWrite', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../daemon/util/atomicWrite')>();
  return { ...real, atomicWriteJSON: vi.fn(real.atomicWriteJSON) };
});

import { atomicWriteJSON } from '../../../daemon/util/atomicWrite';
import type { BotProfile } from '../../../shared/bot';
import { BotCommandLog } from '../botCommandLog';
import { RUNS_CODE_WARNING, botCommandIpcHandlers } from '../botCommandModule';
import { BotCommandRulesStore, botCommandRulesPath } from '../botCommandRules';
import { evaluateBotExecTool, logBotExecDecision, reviewUnlistedCommand, setBotExecDecisionSink } from '../botExec';
import type { BotCommandReviewer, ReviewOutcome } from '../botCommandReviewer';

const BOT = 'bot-0000000a';
let dir = '';
let botDir = '';
let log: BotCommandLog;
let rules: BotCommandRulesStore;
const changed = vi.fn();

const mainFrame = { id: 'top' };
const webContents = { mainFrame };
const win = { isDestroyed: () => false, webContents } as unknown as Electron.BrowserWindow;
const OWNER = { sender: webContents, senderFrame: mainFrame };

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-bot-commands-')));
  botDir = path.join(dir, 'factory', 'bots', BOT);
  fs.mkdirSync(botDir, { recursive: true });
  log = new BotCommandLog(dir);
  rules = new BotCommandRulesStore(botCommandRulesPath(dir));
  setBotExecDecisionSink((botId, rec) => {
    log.record(botId, rec);
  });
  changed.mockReset();
  verdict = null;
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(async () => {
  setBotExecDecisionSink(null);
  await log.settled();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const handlers = (opts: { engine?: BotProfile['engine']; supported?: boolean } = {}) =>
  botCommandIpcHandlers(() => win, {
    log: () => log,
    rules: () => rules,
    bot: (id) => (id === BOT ? ({ id: BOT, engine: opts.engine ?? { kind: 'claude-sdk' } } as BotProfile) : null),
    support: async () => (opts.supported === false ? { ok: false, reason: 'no sandbox' } : { ok: true, version: '2.1.305' }),
    changed,
  });

/** The reviewer's answer in this test; null: the reviewer setting is off. */
let verdict: ReviewOutcome | null = null;

/** One Bash call through the gate and the reviewer step, logged as the
 *  adapter logs it. */
async function run(command: string) {
  let d = evaluateBotExecTool('Bash', { command }, { botId: BOT, botDir, attended: () => true, rules: () => rules.rulesFor(BOT), enabled: () => rules.commandsEnabled(BOT) });
  const reviewer = { review: async () => verdict } as unknown as BotCommandReviewer;
  d = await reviewUnlistedCommand(d, { command }, { enabled: () => verdict !== null, attended: () => true, reviewer, folder: { botDir } });
  logBotExecDecision(BOT, 'Bash', d, () => undefined);
  return d;
}

const newest = () => log.entries(BOT)[0];

describe('the Commands IPC', () => {
  it('answers only the main window\'s top frame', async () => {
    const h = handlers();
    await run('make build');
    const id = newest().id;
    for (const e of [{ sender: {}, senderFrame: mainFrame }, { sender: webContents, senderFrame: { id: 'sub' } }]) {
      expect(await h.read(e, { botId: BOT })).toEqual({ ok: false, error: 'only the wmux window may do this' });
      expect(await h.setEnabled(e, { botId: BOT, enabled: false })).toMatchObject({ ok: false });
      expect(await h.allow(e, { botId: BOT, entryId: id })).toMatchObject({ ok: false });
      expect(await h.removeRule(e, { botId: BOT, index: 0, text: 'x' })).toMatchObject({ ok: false });
    }
    expect(await botCommandIpcHandlers(() => null, { log: () => log, rules: () => rules, changed }).read(OWNER, { botId: BOT })).toMatchObject({ ok: false });
    expect(rules.commandsEnabled(BOT)).toBe(true);
    expect(rules.rulesFor(BOT)).toEqual([]);
    expect(changed).not.toHaveBeenCalled();
  });

  it('reads availability, the switch, the log newest first and the rules', async () => {
    await run('ls');
    await run('make build');
    const r = await handlers().read(OWNER, { botId: BOT });
    expect(r).toMatchObject({ ok: true, available: true, enabled: true, rules: [] });
    if (!r.ok) throw new Error('read failed');
    expect(r.entries.map((e) => [e.target, e.decision, e.layer])).toEqual([['make build', 'deny', 'script'], ['ls', 'allow', 'allowlist']]);
    expect(await handlers({ supported: false }).read(OWNER, { botId: BOT })).toMatchObject({ ok: true, available: false });
    expect(await handlers({ engine: { kind: 'claude-pty' } }).read(OWNER, { botId: BOT })).toMatchObject({ ok: true, available: false });
    expect(await handlers().read(OWNER, { botId: '../x' })).toMatchObject({ ok: false });
  });

  it('Always allow saves a rule for exactly the refused command, which the gate then allows; one that runs code needs the owner\'s confirm', async () => {
    expect(await run("make 'a b'")).toMatchObject({ ok: false, layer: 'script' });
    const h = handlers();
    const r0 = await h.read(OWNER, { botId: BOT });
    expect(r0.ok && r0.entries[0]).toMatchObject({ canAllow: true, runsCode: true });
    expect(await h.allow(OWNER, { botId: BOT, entryId: newest().id })).toEqual({ ok: false, error: RUNS_CODE_WARNING });
    expect(rules.rulesFor(BOT)).toEqual([]);
    expect(await h.allow(OWNER, { botId: BOT, entryId: newest().id, confirm: true })).toEqual({ ok: true });
    expect(rules.rulesFor(BOT)).toEqual([{ argv: ['make', 'a b'] }]);
    expect(changed).toHaveBeenCalledWith(BOT);
    expect(await run("make 'a b'")).toMatchObject({ ok: true, layer: 'rule' });
    expect(newest()).toMatchObject({ decision: 'allow', layer: 'rule' });
    // Exactly that command: other arguments stay refused.
    expect(await run('make other')).toMatchObject({ ok: false, layer: 'script' });
    const r = await h.read(OWNER, { botId: BOT });
    expect(r.ok && r.rules).toEqual([{ text: "make 'a b'", anyArgs: false }]);
  });

  it('a rule the store refuses comes back with its reason; a floor refusal has no Always allow', async () => {
    // (An interpreter without its script never gets this far: the floor refuses it.)
    const long = ['make', ...Array.from({ length: 16 }, (_, k) => `a${k}`)].join(' ');
    expect(await run(long)).toMatchObject({ ok: false, layer: 'script' });
    const h = handlers();
    expect(await h.allow(OWNER, { botId: BOT, entryId: newest().id })).toEqual({ ok: false, error: 'a command rule has more than 16 words' });
    expect(rules.rulesFor(BOT)).toEqual([]);
    expect(await run('sudo ls')).toMatchObject({ ok: false, layer: 'floor' });
    expect(await h.allow(OWNER, { botId: BOT, entryId: newest().id })).toEqual({ ok: false, error: 'Only a command refused as not on the list can be always allowed.' });
    expect(await h.allow(OWNER, { botId: BOT, entryId: 'gone' })).toEqual({ ok: false, error: 'That decision is no longer in the log.' });
    // A command kept masked (an inline credential) never becomes a rule.
    expect(await run("make 'http://x?token=abc123'")).toMatchObject({ ok: false, layer: 'script' });
    expect(newest().target).toContain('[redacted]');
    expect(await h.allow(OWNER, { botId: BOT, entryId: newest().id })).toEqual({ ok: false, error: 'This command held a secret and was kept masked, so it cannot become a rule.' });
    expect(changed).not.toHaveBeenCalled();
  });

  it('a built-in command refused for a blocked option is the floor\'s: never offered Always allow, and main refuses it', async () => {
    expect(await run('rg --pre=x foo')).toMatchObject({ ok: false, layer: 'floor' });
    const rgId = newest().id;
    await run('make build');
    const h = handlers();
    const r = await h.read(OWNER, { botId: BOT });
    if (!r.ok) throw new Error('read failed');
    expect(r.entries.find((e) => e.id === rgId)?.canAllow).toBeUndefined();
    expect(r.entries.find((e) => e.target === 'make build')?.canAllow).toBe(true);
    expect(await h.allow(OWNER, { botId: BOT, entryId: rgId })).toEqual({ ok: false, error: 'Only a command refused as not on the list can be always allowed.' });
    expect(rules.rulesFor(BOT)).toEqual([]);
  });

  it('Always allow covers a program that needs a rule, a script and a reviewer refusal; every rule needs confirm', async () => {
    const h = handlers();
    fs.writeFileSync(path.join(botDir, 'build.sh'), 'echo build\n');
    fs.writeFileSync(path.join(botDir, 'tool.py'), 'print(1)\n');
    // A plain unlisted program needs the confirm too.
    expect(await run('jq . data.json')).toMatchObject({ ok: false, layer: 'unlisted' });
    expect(await h.allow(OWNER, { botId: BOT, entryId: newest().id })).toEqual({ ok: false, error: RUNS_CODE_WARNING });
    expect(await h.allow(OWNER, { botId: BOT, entryId: newest().id, confirm: true })).toEqual({ ok: true });
    for (const line of ['./build.sh', 'python3 tool.py']) {
      expect(await run(line), line).toMatchObject({ ok: false, layer: 'script' });
      const r = await h.read(OWNER, { botId: BOT });
      expect(r.ok && r.entries[0], line).toMatchObject({ canAllow: true, runsCode: true });
      expect(await h.allow(OWNER, { botId: BOT, entryId: newest().id }), line).toEqual({ ok: false, error: RUNS_CODE_WARNING });
      expect(await h.allow(OWNER, { botId: BOT, entryId: newest().id, confirm: true }), line).toEqual({ ok: true });
    }
    verdict = { allow: false, code: 'reviewer_deny', risk: 'high', rationale: 'creates a file', latencyMs: 12 };
    expect(await run('touch new.md')).toMatchObject({ ok: false, layer: 'reviewer' });
    expect(newest()).toMatchObject({ layer: 'reviewer', review: { code: 'reviewer_deny', risk: 'high', rationale: 'creates a file', latencyMs: 12 } });
    const r = await h.read(OWNER, { botId: BOT });
    expect(r.ok && r.entries[0]).toMatchObject({ canAllow: true, review: { risk: 'high', rationale: 'creates a file' } });
    expect(r.ok && r.entries[0].runsCode).toBe(true);
    expect(await h.allow(OWNER, { botId: BOT, entryId: newest().id })).toEqual({ ok: false, error: RUNS_CODE_WARNING });
    expect(await h.allow(OWNER, { botId: BOT, entryId: newest().id, confirm: true })).toEqual({ ok: true });
    // No file is pinned: nothing but the words is stored.
    expect(rules.rulesFor(BOT)).toEqual([{ argv: ['jq', '.', 'data.json'] }, { argv: ['./build.sh'] }, { argv: ['python3', 'tool.py'] }, { argv: ['touch', 'new.md'] }]);
    for (const line of ['jq . data.json', './build.sh', 'python3 tool.py', 'touch new.md']) expect(await run(line), line).toMatchObject({ ok: true, layer: 'rule' });
    // The bot changing the file does not change the grant; a line that writes
    // and runs it is not covered.
    fs.writeFileSync(path.join(botDir, 'build.sh'), 'echo other\n');
    expect(await run('./build.sh')).toMatchObject({ ok: true, layer: 'rule' });
    expect(await run('echo x > build.sh ; ./build.sh')).toMatchObject({ ok: false, layer: 'script', reason: expect.stringContaining('alone on its line') });
    expect(await run('./build.sh | cat')).toMatchObject({ ok: false });
  });

  it('a line with more than one command needing a rule gets no Always allow: each needs its own approval', async () => {
    fs.writeFileSync(path.join(botDir, 'a.sh'), 'a\n');
    fs.writeFileSync(path.join(botDir, 'x.sh'), 'x\n');
    const h = handlers();
    for (const line of ['./a.sh ; ./x.sh', 'jq . a && ./x.sh']) {
      expect(await run(line), line).toMatchObject({ ok: false, layer: 'script' });
      const r = await h.read(OWNER, { botId: BOT });
      expect(r.ok && r.entries[0].canAllow, line).toBeUndefined();
      expect(await h.allow(OWNER, { botId: BOT, entryId: newest().id }), line).toEqual({ ok: false, error: 'This line runs more than one command that needs a rule; each one is allowed on its own, when the bot runs it alone.' });
    }
    expect(rules.rulesFor(BOT)).toEqual([]);
  });

  it('refuses an unknown bot on every write', async () => {
    const h = handlers();
    const other = 'bot-0000000f';
    expect(await h.setEnabled(OWNER, { botId: other, enabled: false })).toEqual({ ok: false, error: 'no such bot' });
    expect(await h.allow(OWNER, { botId: other, entryId: 'x' })).toEqual({ ok: false, error: 'no such bot' });
    expect(await h.removeRule(OWNER, { botId: other, index: 0, text: 'x' })).toEqual({ ok: false, error: 'no such bot' });
    expect(rules.commandsEnabled(other)).toBe(true);
  });

  it('Remove takes out the rule it names, and nothing when the text no longer matches', async () => {
    await rules.setRules(BOT, [{ argv: ['make'] }, { argv: ['npm', 'test'] }]);
    const h = handlers();
    expect(await h.removeRule(OWNER, { botId: BOT, index: 0, text: 'npm test' })).toMatchObject({ ok: false });
    expect(rules.rulesFor(BOT)).toHaveLength(2);
    expect(await h.removeRule(OWNER, { botId: BOT, index: 1, text: 'npm test' })).toEqual({ ok: true });
    expect(rules.rulesFor(BOT)).toEqual([{ argv: ['make'] }]);
  });

  it('the switch is saved, read back after a restart, and refuses every command at the gate', async () => {
    const h = handlers();
    expect(await h.setEnabled(OWNER, { botId: BOT, enabled: 'no' })).toMatchObject({ ok: false });
    expect(await h.setEnabled(OWNER, { botId: BOT, enabled: false })).toEqual({ ok: true });
    expect(new BotCommandRulesStore(botCommandRulesPath(dir)).commandsEnabled(BOT)).toBe(false);
    expect(await run('ls')).toMatchObject({ ok: false, layer: 'off' });
    expect(evaluateBotExecTool('Read', { file_path: path.join(botDir, 'x') }, { botId: BOT, botDir, attended: () => true, rules: () => [], enabled: () => false })).toMatchObject({ ok: false, layer: 'off' });
    expect(newest()).toMatchObject({ decision: 'deny', layer: 'off' });
    expect(await h.setEnabled(OWNER, { botId: BOT, enabled: true })).toEqual({ ok: true });
    expect(await run('ls')).toMatchObject({ ok: true });
  });

  const full = () => vi.mocked(atomicWriteJSON).mockRejectedValueOnce(new Error('ENOSPC: no space left'));
  const NOT_HELD = { ok: false, error: 'It could not be saved, so it does not hold: ENOSPC: no space left' };

  /** The next write fails, and `during` runs while it is on its way. */
  const fullAfter = (during: () => void) => vi.mocked(atomicWriteJSON).mockImplementationOnce(async () => {
    during();
    throw new Error('ENOSPC: no space left');
  });

  it('what gives a bot more holds once it is saved, what gives it less at once', async () => {
    await rules.setRules(BOT, [{ argv: ['make'] }]);
    await rules.setCommandsEnabled(BOT, false);
    const on = rules.setCommandsEnabled(BOT, true);
    const added = rules.setRules(BOT, (now) => [...now, { argv: ['deploy'] }]);
    expect([rules.commandsEnabled(BOT), rules.rulesFor(BOT)]).toEqual([false, [{ argv: ['make'] }]]);
    await Promise.all([on, added]);
    expect([rules.commandsEnabled(BOT), rules.rulesFor(BOT)]).toEqual([true, [{ argv: ['make'] }, { argv: ['deploy'] }]]);
    const off = rules.setCommandsEnabled(BOT, false);
    const gone = rules.setRules(BOT, (now) => now.filter((r) => r.argv[0] !== 'make'));
    expect([rules.commandsEnabled(BOT), rules.rulesFor(BOT)]).toEqual([false, [{ argv: ['deploy'] }]]);
    await Promise.all([off, gone]);
    // Switched off while it is being switched on: off, here and after a restart.
    const again = rules.setCommandsEnabled(BOT, true);
    await Promise.all([again, rules.setCommandsEnabled(BOT, false)]);
    const restarted = new BotCommandRulesStore(botCommandRulesPath(dir));
    expect([rules.commandsEnabled(BOT), restarted.commandsEnabled(BOT), restarted.rulesFor(BOT)]).toEqual([false, false, [{ argv: ['deploy'] }]]);
  });

  it('a change made while another save fails keeps its own outcome', async () => {
    const h = handlers();
    await rules.setRules(BOT, [{ argv: ['make'] }, { argv: ['lint'] }]);
    await rules.setCommandsEnabled(BOT, false);
    // Switched on while another bot's save fails: on, as the owner is told.
    let later: Promise<unknown> = Promise.resolve();
    fullAfter(() => { later = h.setEnabled(OWNER, { botId: BOT, enabled: true }); });
    await expect(rules.setRules('bot-0000000b', [{ argv: ['x'] }])).rejects.toThrow('does not hold');
    expect(await later).toEqual({ ok: true });
    expect(rules.commandsEnabled(BOT)).toBe(true);
    // A rule whose save fails is not carried along by the next one.
    fullAfter(() => { later = rules.setRules(BOT, (now) => [...now, { argv: ['test'] }]); });
    await expect(rules.setRules(BOT, (now) => [...now, { argv: ['deploy'] }])).rejects.toThrow('does not hold');
    await later;
    const want = [{ argv: ['make'] }, { argv: ['lint'] }, { argv: ['test'] }];
    expect([rules.rulesFor(BOT), new BotCommandRulesStore(botCommandRulesPath(dir)).rulesFor(BOT)]).toEqual([want, want]);
    // Taken away meanwhile, and that save fails too: the owner reads that it is gone.
    fullAfter(() => { full(); later = h.removeRule(OWNER, { botId: BOT, index: 0, text: 'make' }); });
    await expect(rules.setRules(BOT, (now) => [...now, { argv: ['deploy'] }])).rejects.toThrow('does not hold');
    expect(await later).toMatchObject({ ok: false, error: expect.stringContaining('The rule no longer holds') });
    expect(rules.rulesFor(BOT)).toEqual([{ argv: ['lint'] }, { argv: ['test'] }]);
  });

  it('a bot removed while its rule is being saved leaves none behind', async () => {
    const saved = () => new BotCommandRulesStore(botCommandRulesPath(dir)).rulesFor(BOT);
    for (const before of [[], [{ argv: ['make'] }]]) {
      await rules.setRules(BOT, before);
      await Promise.all([rules.setRules(BOT, (now) => [...now, { argv: ['deploy'] }]), rules.forgetBot(BOT)]);
      expect([rules.rulesFor(BOT), saved()]).toEqual([[], []]);
    }
    // Nothing to forget: nothing is written.
    vi.mocked(atomicWriteJSON).mockClear();
    await rules.forgetBot(BOT);
    expect(atomicWriteJSON).not.toHaveBeenCalled();
  });

  it('what gives a bot less is saved again by itself until it holds', async () => {
    const quick = new BotCommandRulesStore(botCommandRulesPath(dir), 5);
    await quick.setRules(BOT, [{ argv: ['make'] }]);
    for (let i = 0; i < 4; i += 1) full();
    await expect(quick.setCommandsEnabled(BOT, false)).rejects.toThrow('Commands are off now');
    await vi.waitFor(() => expect(new BotCommandRulesStore(botCommandRulesPath(dir)).commandsEnabled(BOT)).toBe(false), { timeout: 5_000 });
    // Said once in the log, however often it was tried.
    expect(vi.mocked(console.warn).mock.calls.filter(([m]) => String(m).includes('tried again'))).toHaveLength(1);
    // Saved: no further write; and one that gave more is not tried again.
    const timers = vi.spyOn(globalThis, 'setTimeout');
    full();
    await expect(quick.setCommandsEnabled(BOT, true)).rejects.toThrow('does not hold');
    expect(timers.mock.calls.filter(([, ms]) => ms === 5)).toEqual([]);
  });

  it('what gives a bot more is not in force when its save fails, and the owner is told', async () => {
    const h = handlers();
    await rules.setRules(BOT, [{ argv: ['make'] }]);
    await rules.setCommandsEnabled(BOT, false);
    full();
    expect(await h.setEnabled(OWNER, { botId: BOT, enabled: true })).toEqual(NOT_HELD);
    expect(rules.commandsEnabled(BOT)).toBe(false);
    // The window reads again what is so.
    expect(changed).toHaveBeenCalledWith(BOT);
    full();
    await expect(rules.setRules(BOT, [{ argv: ['make'] }, { argv: ['deploy'] }])).rejects.toThrow('does not hold');
    expect(rules.rulesFor(BOT)).toEqual([{ argv: ['make'] }]);
    // Two changes at once, both saves fail.
    full();
    full();
    const two = await Promise.allSettled([rules.setRules(BOT, [{ argv: ['make'] }, { argv: ['one'] }]), rules.setRules(BOT, [{ argv: ['make'] }, { argv: ['two'] }])]);
    expect(two.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(rules.rulesFor(BOT)).toEqual([{ argv: ['make'] }]);
    // The next save that works does not carry what was taken back.
    await rules.setCommandsEnabled('bot-0000000b', false);
    const again = new BotCommandRulesStore(botCommandRulesPath(dir));
    expect([again.rulesFor(BOT), again.commandsEnabled(BOT), again.commandsEnabled('bot-0000000b')]).toEqual([[{ argv: ['make'] }], false, false]);
  });

  it('what gives a bot less stays in force when its save fails, and the owner is told what a restart would do', async () => {
    const h = handlers();
    await rules.setRules(BOT, [{ argv: ['make'] }, { argv: ['deploy'] }]);
    full();
    expect(await h.setEnabled(OWNER, { botId: BOT, enabled: false })).toEqual({ ok: false, error: 'Commands are off now, but this could not be saved: after a restart they would be on again. (ENOSPC: no space left)' });
    expect(rules.commandsEnabled(BOT)).toBe(false);
    expect(changed).toHaveBeenCalledTimes(1);
    full();
    expect(await h.removeRule(OWNER, { botId: BOT, index: 1, text: 'deploy' })).toEqual({ ok: false, error: 'The rule no longer holds, but this could not be saved: after a restart it would hold again. (ENOSPC: no space left)' });
    expect(rules.rulesFor(BOT)).toEqual([{ argv: ['make'] }]);
    expect(changed).toHaveBeenCalledTimes(2);
    const restarted = new BotCommandRulesStore(botCommandRulesPath(dir));
    expect([restarted.rulesFor(BOT), restarted.commandsEnabled(BOT)]).toEqual([[{ argv: ['make'] }, { argv: ['deploy'] }], true]);
    // Given back by a save that fails too: it was not in force, so it is not now.
    full();
    await expect(rules.setRules(BOT, [{ argv: ['make'] }, { argv: ['deploy'] }])).rejects.toThrow('does not hold');
    full();
    expect(await h.setEnabled(OWNER, { botId: BOT, enabled: true })).toEqual(NOT_HELD);
    expect([rules.rulesFor(BOT), rules.commandsEnabled(BOT)]).toEqual([[{ argv: ['make'] }], false]);
    // The next save that works carries it.
    await rules.setCommandsEnabled('bot-0000000b', false);
    const saved = new BotCommandRulesStore(botCommandRulesPath(dir));
    expect([saved.rulesFor(BOT), saved.commandsEnabled(BOT)]).toEqual([[{ argv: ['make'] }], false]);
  });

  it('a rule made narrower stays narrower when its save fails, one made wider goes back', async () => {
    const wide = { argv: ['npm', 'run'], anyArgs: true };
    const narrow = { argv: ['npm', 'run', 'lint'] };
    await rules.setRules(BOT, [wide]);
    full();
    await expect(rules.setRules(BOT, [narrow])).rejects.toThrow('after a restart');
    expect(rules.rulesFor(BOT)).toEqual([narrow]);
    await rules.setRules(BOT, [narrow]);
    full();
    await expect(rules.setRules(BOT, [wide])).rejects.toThrow('does not hold');
    expect(rules.rulesFor(BOT)).toEqual([narrow]);
    // The same words with any arguments are wider than the words alone.
    await rules.setRules(BOT, [{ argv: ['make'] }]);
    full();
    await expect(rules.setRules(BOT, [{ argv: ['make'], anyArgs: true }])).rejects.toThrow('does not hold');
    expect(rules.rulesFor(BOT)).toEqual([{ argv: ['make'] }]);
  });

  it('a rule taken away is told as gone when its save fails, also with another one taken away meanwhile or one added with it', async () => {
    const [make, deploy, lint] = [{ argv: ['make'] }, { argv: ['deploy'] }, { argv: ['lint'] }];
    const saved = () => new BotCommandRulesStore(botCommandRulesPath(dir)).rulesFor(BOT);
    const h = handlers();
    await rules.setRules(BOT, [make, deploy, lint]);
    let second: Promise<unknown> = Promise.resolve();
    fullAfter(() => { second = h.removeRule(OWNER, { botId: BOT, index: 1, text: 'lint' }); });
    expect(await h.removeRule(OWNER, { botId: BOT, index: 1, text: 'deploy' })).toMatchObject({ ok: false, error: expect.stringContaining('The rule no longer holds') });
    expect(await second).toEqual({ ok: true });
    expect([rules.rulesFor(BOT), saved()]).toEqual([[make], [make]]);
    // One list that takes one away and adds another: neither holds, and that is saved again.
    const quick = new BotCommandRulesStore(botCommandRulesPath(dir), 5);
    full();
    await expect(quick.setRules(BOT, [deploy])).rejects.toThrow('What was taken away no longer holds, and what was added does not hold');
    expect([quick.rulesFor(BOT), saved()]).toEqual([[], [make]]);
    await vi.waitFor(() => expect(saved()).toEqual([]), { timeout: 5_000 });
  });

  it('a change made while an earlier save fails is kept', async () => {
    let later: Promise<void> | null = null;
    vi.mocked(atomicWriteJSON).mockImplementationOnce(async () => {
      later = rules.setCommandsEnabled(BOT, false);
      throw new Error('ENOSPC: no space left');
    });
    await expect(rules.setRules(BOT, [{ argv: ['make'] }])).rejects.toThrow('does not hold');
    await later;
    const again = new BotCommandRulesStore(botCommandRulesPath(dir));
    expect([again.rulesFor(BOT), again.commandsEnabled(BOT), rules.rulesFor(BOT), rules.commandsEnabled(BOT)]).toEqual([[], false, [], false]);
  });

  it('a rules file of another version turns every bot\'s commands off', () => {
    const file = botCommandRulesPath(dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 99, bots: {} }));
    expect(new BotCommandRulesStore(file).commandsEnabled(BOT)).toBe(false);
  });
});
