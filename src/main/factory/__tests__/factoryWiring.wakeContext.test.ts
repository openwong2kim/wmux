// The wiring's wake context reads the room as the waking bot: the owner's
// words in another bot's 1:1 reach no other bot's wake.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => '/repo', getPath: () => '/home' }, BrowserWindow: class {}, ipcMain: { handle: () => undefined, on: () => undefined } }));

import { createFactoryWiring } from '../factoryWiring';
import { __botRuntimePortsForTesting, __resetBotRuntimePortsForTesting } from '../BotRuntime';
import { setApprovalService, type ApprovalService } from '../approvals';
import { RoomWriter, setRoomWriter } from '../roomWriter';
import { DEFAULT_BOT_BUDGETS, type BotProfile } from '../../../shared/bot';
import type { ThreadId } from '../../../shared/room';
import type { WakeItem } from '../../../shared/wake';

const A = 'bot-0000aaaa';
const B: BotProfile = {
  version: 1, id: 'bot-0000bbbb', workspaceId: 'ws-1', role: 'maintainer', name: 'Triage', engine: { kind: 'claude-sdk' }, triggers: [],
  budget: { ...DEFAULT_BOT_BUDGETS.maintainer }, enabled: true, createdAt: 1, updatedAt: 1,
};

let dir = '';
afterEach(() => {
  setRoomWriter(null);
  __resetBotRuntimePortsForTesting();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

describe('the wiring\'s wake context', () => {
  it('takes no language sample or card from another bot\'s 1:1 with the owner', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-wiring-ctx-'));
    const writer = new RoomWriter({ dir: path.join(dir, 'factory', 'rooms') });
    setRoomWriter(writer);
    const dm = `dm:${A}` as ThreadId;
    const said = writer.append({ workspaceId: 'ws-1', threadId: dm, kind: 'human', actor: { kind: 'human' }, title: 'Q3 revenue is 4.2M' });
    writer.append({ workspaceId: 'ws-1', threadId: dm, kind: 'status', actor: { kind: 'bot', workspaceId: 'ws-1', botId: A }, title: 'A REPLY ABOUT Q3' });
    const wiring = createFactoryWiring({ wmuxDir: () => dir });
    try {
      const wakeContext = __botRuntimePortsForTesting().wakeContext;
      expect(wakeContext).toBeTypeOf('function');
      const wake = (reason: WakeItem['reason'], threadId?: ThreadId): WakeItem => ({ id: 'w', botId: B.id, workspaceId: 'ws-1', reason, priority: 0, enqueuedAt: 1, attempts: 1, state: 'running', ...(threadId ? { threadId } : {}) });
      const items = [
        wake({ kind: 'routine', routineId: 'r-1', dueAt: 1 }),
        wake({ kind: 'facts', factIds: [], trigger: { kind: 'pr.opened' } }),
        // A room message naming the 1:1's card: no reply posted after it there.
        wake({ kind: 'human', text: 'hi all', source: 'desktop', room: true, clientMessageId: said?.id ?? 'x' }, dm),
      ];
      for (const item of items) {
        const ctx = wakeContext!(B, item);
        expect(JSON.stringify(ctx), item.reason.kind).not.toContain('Q3');
      }
    } finally {
      wiring.dispose?.();
    }
  });

  it('quotes a group chat to its members only, and work to the bot woken in it', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-wiring-ctx-'));
    const group = 'group:grp-0000aaaa' as ThreadId;
    const work = 'handoff:h-1' as ThreadId;
    const members = [A];
    const writer = new RoomWriter({ dir: path.join(dir, 'factory', 'rooms'), readsGroup: (_ws, t, id) => t === 'general' || members.includes(id) });
    setRoomWriter(writer);
    const said = writer.append({ workspaceId: 'ws-1', threadId: group, kind: 'human', actor: { kind: 'human' }, title: 'Q3 revenue is 4.2M' })!;
    writer.append({ workspaceId: 'ws-1', threadId: group, kind: 'status', actor: { kind: 'bot', workspaceId: 'ws-1', botId: A }, title: 'A REPLY ABOUT Q3' });
    writer.append({ workspaceId: 'ws-1', threadId: work, kind: 'fact', actor: { kind: 'system' }, title: 'Q3 work opened', refs: { threadId: group } });
    const wiring = createFactoryWiring({ wmuxDir: () => dir });
    try {
      const { wakeContext, readThreadTail } = __botRuntimePortsForTesting();
      const wake = (reason: WakeItem['reason'], threadId?: ThreadId): WakeItem => ({ id: 'w', botId: B.id, workspaceId: 'ws-1', reason, priority: 0, enqueuedAt: 1, attempts: 1, state: 'running', ...(threadId ? { threadId } : {}) });
      const items = [
        wake({ kind: 'routine', routineId: 'r-1', dueAt: 1 }),
        wake({ kind: 'human', text: 'hi all', source: 'desktop', room: true, clientMessageId: said.id }, group),
      ];
      for (const item of items) expect(JSON.stringify(wakeContext!(B, item)), item.reason.kind).not.toContain('Q3');
      // The language's name only, and not from another bot's 1:1.
      writer.append({ workspaceId: 'ws-1', threadId: group, kind: 'human', actor: { kind: 'human' }, title: '분기 실적 정리해줘' });
      writer.append({ workspaceId: 'ws-1', threadId: `dm:${A}` as ThreadId, kind: 'human', actor: { kind: 'human' }, title: 'これをお願いします' });
      expect(wakeContext!(B, items[0])).toMatchObject({ language: { name: 'Korean', source: 'owner', earlier: true } });
      expect(JSON.stringify(wakeContext!(B, items[0]))).not.toContain('분기');
      const card = (dmReader: string) => writer.find('ws-1', (c) => c.id === said.id, { dmReader })?.title;
      expect([card(A), card(B.id)]).toEqual(['Q3 revenue is 4.2M', undefined]);
      const tail = (t: ThreadId, dmReader: string) => readThreadTail!('ws-1', t, 1, { dmReader });
      expect(tail(group, B.id)).toEqual({ cards: [], truncated: false, hiddenGuestCards: 0 });
      expect(tail(group, A)).toMatchObject({ cards: [{ title: '분기 실적 정리해줘' }], truncated: true });
      expect(tail(work, B.id)).toMatchObject({ cards: [{ title: 'Q3 work opened' }] });
      // Called in: what called it and its own words there, and nothing else.
      writer.append({ workspaceId: 'ws-1', threadId: group, kind: 'status', actor: { kind: 'bot', workspaceId: 'ws-1', botId: A }, title: 'B, CHECK THE TOTAL', refs: { botIds: [B.id] } });
      writer.append({ workspaceId: 'ws-1', threadId: group, kind: 'status', actor: { kind: 'bot', workspaceId: 'ws-1', botId: B.id }, title: 'WHICH TOTAL?' });
      writer.append({ workspaceId: 'ws-1', threadId: group, kind: 'status', actor: { kind: 'bot', workspaceId: 'ws-1', botId: A }, title: 'A AGAIN' });
      expect(readThreadTail!('ws-1', group, 10, { dmReader: B.id })!.cards.map((c) => c.title)).toEqual(['B, CHECK THE TOTAL', 'WHICH TOTAL?']);
      expect(JSON.stringify(wakeContext!(B, items[1]))).not.toMatch(/Q3|A AGAIN/);
      members.push(B.id);
      expect(JSON.stringify(wakeContext!(B, items[1]))).toContain('A REPLY ABOUT Q3');
    } finally {
      wiring.dispose?.();
    }
  });

  it('lists no approval another bot asked for where the bot does not read', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-wiring-ctx-'));
    setRoomWriter(new RoomWriter({ dir: path.join(dir, 'factory', 'rooms'), readsGroup: () => false }));
    const ask = (requestId: string, botId: string, threadId?: string) => ({ requestId, botId, workspaceId: 'ws-1', action: 'skill', skill: { name: requestId, version: '' }, repoKey: 'github.com/o/r', state: 'pending', createdAt: 1, updatedAt: 1, onCard: false, ...(threadId ? { threadId } : {}) });
    setApprovalService({ listForWake: () => [ask('1', A, `dm:${A}`), ask('2', A, 'pr:github.com/o/r#2'), ask('3', B.id, `dm:${B.id}`), ask('4', A), ask('5', B.id), { ...ask('6', A, `dm:${A}`), action: 'merge', skill: undefined, prNumber: 6, state: 'denied', updatedAt: Date.now() }] } as unknown as ApprovalService);
    const wiring = createFactoryWiring({ wmuxDir: () => dir });
    try {
      const got = __botRuntimePortsForTesting().wakeContext!(B, { id: 'w', botId: B.id, workspaceId: 'ws-1', reason: { kind: 'routine', routineId: 'r-1', dueAt: 1 }, priority: 0, enqueuedAt: 1, attempts: 1, state: 'running' });
      // In a General that is a group chat it is not in, none but its own either;
      // what the owner said of a PR is the room's.
      expect(got.approvals?.map((x) => x.what.replace(/\D/g, '')).sort()).toEqual(['2', '3', '5', '6']);
    } finally {
      setApprovalService(null);
      wiring.dispose?.();
    }
  });
});
