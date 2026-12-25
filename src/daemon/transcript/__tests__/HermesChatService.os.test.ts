// @wmux-lane integration
// Builds a real Hermes SQLite database in a temp folder (hermesFixture) and reads it.
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readSourceText } from '../../../test-utils/sourceText';
import type { DatabaseSync } from 'node:sqlite';
import { HERMES_SEND_READ_MS, HermesChatService, routeTerminalChat, type HermesChatDeps } from '../HermesChatService';
import { PaneDeliveryLocks } from '../../paneDeliveryLock';
import { deliberateSleep } from '../../../test-utils/waitFor';
import { agentLaunchAt } from '../../agentLaunchAt';
import type { TerminalChatService } from '../TerminalChatService';
import { addMessage, addSession, hermesFixture } from './hermesFixture';

const RULE = '─'.repeat(80);
const prompt = (row: string) => ['Welcome to Hermes Agent!', ' ⚕ glm-5.2 │ ctx -- │ 2s ', RULE, row, RULE];

const writers: DatabaseSync[] = [];
afterEach(() => { for (const w of writers.splice(0)) { try { w.close(); } catch { /* closed */ } } });

function rig(overrides: Partial<HermesChatDeps> = {}) {
  const { home, writer } = hermesFixture('v0.19.0');
  writers.push(writer);
  const launchedAt = Date.now() - 60_000;
  addSession(writer, { id: '20261029_053840_ec122e', cwd: '/w/proj', startedAt: launchedAt + 10_000 });
  addMessage(writer, { session: '20261029_053840_ec122e', role: 'user', content: 'hello' });
  addMessage(writer, { session: '20261029_053840_ec122e', role: 'assistant', content: 'Hi.' });
  const writes: string[] = [];
  let screen = prompt('❯ ');
  let revision = 0;
  const deps: HermesChatDeps = {
    isHermes: (id) => id === 'p1',
    pane: () => ({ cwd: '/w/proj', env: { HERMES_HOME: home }, incarnationId: 'inc-1' }),
    launchAt: () => launchedAt,
    sharesFolder: () => false,
    readScreen: async () => screen,
    bracketedPaste: () => true,
    keyInput: () => ({ revision, quiet: true }),
    processAlive: async () => true,
    write: (_id, data) => { writes.push(data); revision++; return true; },
    emit: vi.fn(),
    delay: async () => undefined,
    ...overrides,
  };
  return { service: new HermesChatService(deps), writer, writes, setScreen: (rows: string[]) => { screen = rows; } };
}

describe('HermesChatService', () => {
  it('reads the pane\'s Hermes conversation, with send open only at the empty prompt', async () => {
    const { service, setScreen } = rig();
    expect(await service.read('other')).toBeNull();
    const read = await service.read('p1');
    expect(read?.status).toMatchObject({ available: true, agentSessionId: '20261029_053840_ec122e', agentStatus: 'complete',
      terminal: { agent: 'hermes', capabilities: { history: true, send: true, cancel: false } } });
    expect(read?.page.events.map((e) => e.kind)).toEqual(['user_text', 'assistant_text']);
    setScreen(prompt('⚕ ❯ '));
    expect((await service.read('p1'))?.status).toMatchObject({ agentStatus: 'running', terminal: { capabilities: { send: false } } });
    setScreen(prompt('⚠ ❯ '));
    expect((await service.read('p1'))?.status).toMatchObject({ agentStatus: 'awaiting_input', terminal: { capabilities: { send: false } } });
    setScreen(prompt('❯ draft the user is typing'));
    expect((await service.read('p1'))?.status.terminal?.capabilities.send).toBe(false);
  });

  it('binds a Hermes whose shell reported no command start, by its process start', async () => {
    // No OSC 133 command start (a shell without wmux integration): the launch
    // time is the Hermes process's own start, recorded on its launch edge.
    const startedAt = Date.now() - 60_000;
    const { service } = rig({ launchAt: () => agentLaunchAt(undefined, [undefined, { pid: 4242, startedAt }], 4242) });
    expect((await service.read('p1'))?.status).toMatchObject({ available: true, agentSessionId: '20261029_053840_ec122e' });
  });

  it('binds nothing it cannot tell apart', async () => {
    expect((await rig({ sharesFolder: () => true }).service.read('p1'))?.status).toMatchObject({ available: false, reason: 'stale-session' });
    expect((await rig({ sharesFolder: async () => true }).service.read('p1'))?.status).toMatchObject({ available: false, reason: 'stale-session' });
    expect((await rig({ launchAt: () => undefined }).service.read('p1'))?.status).toMatchObject({ available: false, reason: 'stale-session' });
    // A session from before this Hermes started is an earlier conversation.
    expect((await rig({ launchAt: () => Date.now() }).service.read('p1'))?.status).toMatchObject({ available: false, reason: 'stale-session' });
  });

  it('looks at no folder while the drive of its own does not answer, and what is shown stays', async () => {
    vi.useFakeTimers();
    const emit = vi.fn();
    const sharesFolder = vi.fn(() => false);
    let answers = true;
    const { service, writer } = rig({ emit, sharesFolder, driveAnswers: async () => answers });
    try {
      service.subscribe('client', 'p1');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(emit).toHaveBeenCalledTimes(1);
      answers = false;
      sharesFolder.mockClear();
      addMessage(writer, { session: '20261029_053840_ec122e', role: 'user', content: 'and now?' });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(emit).toHaveBeenCalledTimes(1);
      expect((await service.read('p1'))?.status).toMatchObject({ available: false, agentAlive: true });
      expect(await service.send('p1', '20261029_053840_ec122e', 'x', 'm1')).toEqual({ result: 'unavailable' });
      expect(sharesFolder).not.toHaveBeenCalled();
      answers = true;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(emit).toHaveBeenCalledTimes(2);
    } finally {
      service.dispose();
      vi.useRealTimers();
    }
  });

  // index.ts runs main() at import, so what it hands over is read.
  it('is compared with the panes whose drive answers: one that is silent takes no other chat with it', () => {
    const src = readSourceText(path.join(__dirname, '..', '..', 'index.ts'));
    expect(src).toMatch(/if \(meta\.id !== id && liveHermes\(meta\.id\) && await folderAnswers\(meta\.cwd\) && realCwd\(meta\.id\) === cwd\) return true;/);
    expect(src).toContain("driveAnswers: (id) => folderAnswers(sessionManager.getSession(id)?.meta.cwd ?? ''),");
  });

  it('types a send into the prompt as one bracketed paste, then Enter', async () => {
    const { service, writes } = rig();
    const epoch = (await service.read('p1'))!.page.cursor.historyEpoch;
    expect(await service.send('p1', '20261029_053840_ec122e', 'fix the\ntests', 'm1', { expectedRawEpoch: epoch })).toEqual({ result: 'sent' });
    expect(writes).toEqual(['\x1b[200~fix the\ntests\x1b[201~', '\r']);
  });

  it('refuses before writing when the conversation or the prompt moved', async () => {
    const { service, writes, setScreen, writer } = rig();
    const epoch = (await service.read('p1'))!.page.cursor.historyEpoch;
    expect(await service.send('p1', 'another-session', 'x', 'm1')).toEqual({ result: 'session_changed' });
    setScreen(prompt('⚕ ❯ '));
    expect(await service.send('p1', '20261029_053840_ec122e', 'x', 'm2')).toEqual({ result: 'busy' });
    setScreen(prompt('⚠ ❯ '));
    expect(await service.send('p1', '20261029_053840_ec122e', 'x', 'm3')).toEqual({ result: 'blocked' });
    setScreen(prompt('❯ '));
    writer.exec('UPDATE messages SET active = 0');
    expect(await service.send('p1', '20261029_053840_ec122e', 'x', 'm4', { expectedRawEpoch: epoch })).toEqual({ result: 'session_changed' });
    expect(writes).toEqual([]);
  });

  it("a send holds the pane's delivery lock from its readiness read through its Enter; a held pane, or a read too slow for the lock, types nothing", async () => {
    const locks = new PaneDeliveryLocks();
    const holders: Array<string | undefined> = [];
    let slow = false;
    const { service, writes, setScreen } = rig({
      paneLock: (id, send) => locks.runLocked(id, 'hermes-chat', 0, send),
      readScreen: async () => {
        holders.push(locks.holderOf('p1'));
        if (slow) await deliberateSleep(HERMES_SEND_READ_MS + 1_000, 'latency inside a stub: a screen read slower than the lock allows (fake timers)');
        return prompt('❯ ');
      },
    });
    setScreen(prompt('❯ '));
    expect(await service.send('p1', '20261029_053840_ec122e', 'x', 'm1')).toEqual({ result: 'sent' });
    expect(holders).toEqual(['hermes-chat']);
    expect(writes).toHaveLength(2);
    const other = await locks.acquire('p1', { key: 'main:c1', clientId: 'c1', nonce: 'n1' }, 0) as string;
    expect(await service.send('p1', '20261029_053840_ec122e', 'y', 'm2')).toEqual({ result: 'busy' });
    locks.release('p1', other);
    vi.useFakeTimers();
    try {
      slow = true;
      const sent = service.send('p1', '20261029_053840_ec122e', 'z', 'm3');
      await vi.advanceTimersByTimeAsync(HERMES_SEND_READ_MS);
      expect(await sent).toEqual({ result: 'busy' });
      expect(locks.holderOf('p1')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
    expect(writes).toHaveLength(2);
  });

  it('#3393: a pane holding an earlier unsubmitted paste types nothing; a send that leaves its own paste records one', async () => {
    let held = true;
    const recorded: string[] = [];
    const unsentPaste = { held: () => held, wrote: () => undefined, record: (id: string, writer: string) => { recorded.push(`${id}:${writer}`); } };
    const refused = rig({ unsentPaste });
    expect(await refused.service.send('p1', '20261029_053840_ec122e', 'x', 'm1')).toEqual({ result: 'busy', reason: 'unsent-paste' });
    expect(refused.writes).toEqual([]);
    held = false;
    let revision = 0;
    const raced = rig({ unsentPaste, keyInput: () => ({ revision, quiet: true }), write: (_id, data) => { raced.writes.push(data); revision += 2; return true; } });
    expect(await raced.service.send('p1', '20261029_053840_ec122e', 'x', 'm2')).toEqual({ result: 'unconfirmed', reason: 'transport-lost' });
    expect(recorded).toEqual(['p1:chat send']);
    const sent = rig({ unsentPaste });
    expect(await sent.service.send('p1', '20261029_053840_ec122e', 'x', 'm3')).toEqual({ result: 'sent' });
    expect(recorded).toHaveLength(1);
    // An Enter the writer refuses (another delivery took the pane) did not reach it: the paste is held.
    let keys = 0;
    const enterRefused = rig({ unsentPaste, keyInput: () => ({ revision: keys, quiet: true }), write: (_id, data) => {
      enterRefused.writes.push(data);
      if (data === '\r') return false;
      keys++;
      return true;
    } });
    expect(await enterRefused.service.send('p1', '20261029_053840_ec122e', 'x', 'm4')).toEqual({ result: 'unconfirmed', reason: 'transport-lost' });
    expect(recorded).toEqual(['p1:chat send', 'p1:chat send']);
  });

  it('a withdrawn grant types nothing; a key typed after the paste stops the Enter', async () => {
    const denied = rig();
    expect(await denied.service.send('p1', '20261029_053840_ec122e', 'x', 'm1', { authorized: async () => false })).toEqual({ result: 'error', reason: 'unauthorized' });
    expect(denied.writes).toEqual([]);
    let revision = 0;
    const raced = rig({ keyInput: () => ({ revision, quiet: true }), write: (_id, data) => { raced.writes.push(data); revision += 2; return true; } });
    expect(await raced.service.send('p1', '20261029_053840_ec122e', 'x', 'm2')).toEqual({ result: 'unconfirmed', reason: 'transport-lost' });
    expect(raced.writes).toEqual(['\x1b[200~x\x1b[201~']);
  });

  it('the router sends a Hermes pane here and every other pane to OpenCode', async () => {
    const { service } = rig();
    const openCode = { read: vi.fn(async () => null), inspect: vi.fn(async () => ({ failure: 'no-record' as const })), send: vi.fn(),
      abort: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn() } as unknown as TerminalChatService;
    const router = routeTerminalChat(() => openCode, service);
    expect((await router.inspect('p1'))).toHaveProperty('read');
    expect(openCode.inspect).not.toHaveBeenCalled();
    expect(await router.inspect('p2')).toEqual({ failure: 'no-record' });
    expect(openCode.inspect).toHaveBeenCalledWith('p2');
    expect(await routeTerminalChat(() => null, service).inspect('p2')).toEqual({ failure: 'no-record' });
  });
});
