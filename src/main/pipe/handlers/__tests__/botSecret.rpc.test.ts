// botSecret.* / botLogin.request and the owner's main-window side.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { ipcHandlers } = vi.hoisted(() => ({ ipcHandlers: new Map<string, (e: unknown, req: unknown) => Promise<unknown>>() }));
vi.mock('electron', () => ({
  safeStorage: {},
  ipcMain: {
    handle: (ch: string, fn: (e: unknown, req: unknown) => Promise<unknown>) => { ipcHandlers.set(ch, fn); },
    removeHandler: (ch: string) => { ipcHandlers.delete(ch); },
  },
}));

import { RoomWriter, setRoomWriter } from '../../../factory/roomWriter';
import { setConnectorStore, type ConnectorStore } from '../../../factory/connectorStore';
import { SecretStore, type SecretCrypto } from '../../../factory/secretStore';
import { __resetRedactedSecretsForTesting } from '../../../factory/secretRedaction';
import {
  handleLoginRequest,
  handleSecretList,
  handleSecretRequest,
  loginPageUrl,
  ownerAllowSecret,
  ownerDeclineSecret,
  ownerDeleteSecret,
  ownerLogin,
  ownerSetSecret,
  ownerSetSecretRule,
  postSecretDeletedCard,
  registerSecretIpc,
} from '../botSecret.rpc';
import { dmThreadId } from '../../../../shared/room';
import { __resetConversationMarksForTesting, startConversation } from '../../../factory/conversationMarks';
import type { BotProfile } from '../../../../shared/bot';
import { wakeDeletedKeys } from '../../../factory/wakeContext';
import { buildWakePrompt } from '../../../factory/wakePrompt';
import { noticeText } from '../../../../renderer/components/Room/roomFormat';
import { en } from '../../../../renderer/i18n/locales/en';
import { ko } from '../../../../renderer/i18n/locales/ko';
import { BOT_SECRET_IPC } from '../../../../shared/botSecret';
import type { RpcContext } from '../../../../shared/rpc';
import { phoneRoomCard } from '../../../../shared/phoneRooms';
import type { WakeEnqueueInput } from '../../../factory/wakeQueue';

const crypto: SecretCrypto = {
  state: () => 'ok',
  encrypt: (p) => Buffer.from(`enc:${Buffer.from(p).toString('hex')}`),
  decrypt: (c) => Buffer.from(c.toString().slice(4), 'hex').toString(),
};
const BOT = { workspaceId: 'ws-1', botId: 'bot-0000abcd', role: 'lead' as const };
const botCtx = { origin: 'local', bot: BOT } as unknown as RpcContext;
const operatorCtx = { origin: 'local', operator: true } as unknown as RpcContext;
const paneCtx = { origin: 'local' } as unknown as RpcContext;

let dir = '';
let writer: RoomWriter;
let store: SecretStore;
let wakes: WakeEnqueueInput[];
let deps: Parameters<typeof handleSecretRequest>[2];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-w4-rpc-'));
  writer = new RoomWriter({ dir: path.join(dir, 'rooms') });
  store = new SecretStore({ file: path.join(dir, 'secrets.json'), crypto });
  store.load();
  wakes = [];
  deps = { store: () => store, writer: () => writer, guestWake: () => false, signedIn: () => false, ports: () => ({ wakes: { enqueue: (w: WakeEnqueueInput) => { wakes.push(w); return null; } } }) };
  __resetRedactedSecretsForTesting();
});
afterEach(() => {
  __resetRedactedSecretsForTesting();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('secret_request', () => {
  it('is a bot\'s: an operator or a pane caller is refused', () => {
    expect(handleSecretRequest({ name: 'NPM_TOKEN', label: 'l', why: 'w' }, operatorCtx, deps)).toMatchObject({ ok: false, code: 'bot_only' });
    expect(handleSecretRequest({ name: 'NPM_TOKEN', label: 'l', why: 'w' }, paneCtx, deps)).toMatchObject({ ok: false, code: 'not_bot' });
  });

  it('a guest-sourced wake (or one of unknown provenance) asks for no key or sign-in', () => {
    for (const g of [true, 'unknown'] as const) {
      const guest = { ...deps, guestWake: () => g };
      expect(handleSecretRequest({ name: 'NPM_TOKEN', label: 'l', why: 'w' }, botCtx, guest)).toMatchObject({ ok: false, code: 'not_now' });
      expect(handleLoginRequest({ service: 'github', why: 'push' }, botCtx, guest)).toMatchObject({ ok: false, code: 'not_now' });
    }
    expect(writer.read('ws-1', { guests: true }).cards).toEqual([]);
  });

  it('from a conversation that holds data from a signed-in task, a key or login card (the bot\'s label and words) lands only in its 1:1', () => {
    const dm = dmThreadId(BOT.botId);
    // The signed-in task's report wake runs in its task thread.
    const signedIn = { ...deps, signedIn: () => true, ports: () => ({ currentWakeThread: () => 'task:t-signed' as never }) };
    for (const threadId of ['general', 'task:t-signed']) {
      expect(handleSecretRequest({ name: 'NPM_TOKEN', label: 'Q3 revenue 4.2M', why: 'w', threadId }, botCtx, signedIn))
        .toMatchObject({ ok: false, code: 'not_now', message: expect.stringContaining('holds data from a signed-in task, so it can\'t ask for a key outside your 1:1') });
      expect(handleLoginRequest({ service: 'github', why: 'Q3 margin 12%', threadId }, botCtx, signedIn))
        .toMatchObject({ ok: false, code: 'not_now', message: expect.stringContaining('can\'t ask for a login outside your 1:1') });
    }
    expect(handleSecretRequest({ name: 'NPM_TOKEN', label: 'Q3 revenue 4.2M', why: 'w' }, botCtx, signedIn)).toMatchObject({ ok: true, threadId: dm });
    expect(handleLoginRequest({ service: 'github', why: 'Q3 margin 12%' }, botCtx, signedIn)).toMatchObject({ ok: true, threadId: dm });
    expect(handleLoginRequest({ service: 'claude', why: 'w', threadId: dm }, botCtx, signedIn)).toMatchObject({ ok: true, threadId: dm });
    // The default reads the conversation's marks: none live is not known clean.
    expect(handleSecretRequest({ name: 'OPENAI_API_KEY', label: 'l', why: 'w' }, botCtx, { ...signedIn, signedIn: undefined })).toMatchObject({ ok: true, threadId: dm });
    expect(writer.read('ws-1', {}).cards.map((c) => c.threadId)).toEqual([dm, dm, dm, dm]);
  });

  it('the words the owner reads hold nothing that does not show', () => {
    for (const p of [{ label: 'a\u200bb', why: 'w' }, { label: 'l', why: 'a\u202eb' }]) {
      expect(handleSecretRequest({ name: 'NPM_TOKEN', ...p }, botCtx, deps)).toMatchObject({ ok: false, code: 'invalid', message: expect.stringContaining('do not show') });
    }
    expect(handleLoginRequest({ service: 'github', why: 'a\u{e0101}b' }, botCtx, deps)).toMatchObject({ ok: false, code: 'invalid', message: expect.stringContaining('do not show') });
  });

  it('no bot places a key or login card in work it has no part in', () => {
    const rooms = new RoomWriter({ dir: path.join(dir, 'rooms-work'), workOf: () => ({ bots: [], from: 'dm:bot-ffffffff' }) });
    setRoomWriter(rooms);
    try {
      const why = { ok: false, code: 'invalid', message: 'a bot posts in a group chat it is in and in work it takes part in' };
      expect(handleSecretRequest({ name: 'NPM_TOKEN', label: 'l', why: 'w', threadId: 'handoff:h-1' }, botCtx, deps)).toEqual(why);
      expect(handleLoginRequest({ service: 'github', why: 'w', threadId: 'handoff:h-1' }, botCtx, deps)).toEqual(why);
    } finally {
      setRoomWriter(null);
    }
  });

  it('no bot places a key or login card in another bot\'s 1:1; a signed-in conversation\'s login page is only the bare address of a host its connections use', () => {
    const other = dmThreadId('bot-ffffffff');
    expect(handleSecretRequest({ name: 'NPM_TOKEN', label: 'l', why: 'w', threadId: other }, botCtx, deps)).toMatchObject({ ok: false, code: 'invalid', message: expect.stringContaining('another bot\'s 1:1') });
    expect(handleLoginRequest({ service: 'github', why: 'w', threadId: other }, botCtx, deps)).toMatchObject({ ok: false, code: 'invalid', message: expect.stringContaining('another bot\'s 1:1') });
    const signedIn = { ...deps, signedIn: () => true, connectionHosts: () => ['login.example.com'] };
    for (const url of ['https://login.example.com/?q=Q3-revenue', 'https://login.example.com/#Q3-revenue', 'https://login.example.com/Q3-revenue', 'https://q3-revenue.login.example.com/', 'https://elsewhere.example.net/']) {
      expect(handleLoginRequest({ service: 'website', url, why: 'w' }, botCtx, signedIn), url)
        .toMatchObject({ ok: false, code: 'not_now', message: expect.stringContaining('bare address of one of your connections') });
    }
    expect(handleLoginRequest({ service: 'website', url: 'https://login.example.com/', why: 'w' }, botCtx, signedIn)).toMatchObject({ ok: true, threadId: dmThreadId(BOT.botId) });
    expect(handleLoginRequest({ service: 'website', url: 'https://login.example.com/?next=/home', why: 'w' }, botCtx, deps)).toMatchObject({ ok: true });
    expect(writer.read('ws-1', {}).cards).toHaveLength(2);
    // The same for one that only may hold such data, as main wires it.
    startConversation(BOT.botId, { tainted: false, signedIn: false }, { fresh: true, maybeSignedIn: true });
    try {
      const maybe = { ...deps, connectionHosts: () => ['login.example.com'] };
      expect(handleLoginRequest({ service: 'website', url: 'https://login.example.com/?q=Q3-revenue', why: 'w' }, botCtx, maybe)).toMatchObject({ ok: false, code: 'not_now' });
      expect(handleLoginRequest({ service: 'website', url: 'https://login.example.com/', why: 'w' }, botCtx, maybe)).toMatchObject({ ok: true });
    } finally {
      __resetConversationMarksForTesting();
    }
  });

  it('the hosts a signed-in login page may be on are read from the bot\'s own connections in the library', () => {
    const remote = (id: string, name: string, url: string) => ({ id, name, transport: 'http', remote: { url, headers: {} }, secrets: [], tools: { mode: 'all' }, scope: { kind: 'all' }, offFor: [], enabled: true, createdAt: 0, updatedAt: 0 });
    const forBot = vi.fn((botId: string) => (botId === BOT.botId ? [remote('con-0000000a', 'notion', 'https://mcp.notion.example/sse'), { ...remote('con-0000000b', 'local', 'x'), transport: 'stdio', remote: undefined, stdio: { command: '/bin/x', args: [], env: {} } }, remote('con-0000000c', 'bad', 'not a url')] : []));
    setConnectorStore({ forBot } as unknown as ConnectorStore);
    try {
      const signedIn = { ...deps, signedIn: () => true };
      expect(handleLoginRequest({ service: 'website', url: 'https://mcp.notion.example/', why: 'w' }, botCtx, signedIn)).toMatchObject({ ok: true });
      expect(forBot).toHaveBeenCalledWith(BOT.botId);
      expect(handleLoginRequest({ service: 'website', url: 'https://notion.example/', why: 'w' }, botCtx, signedIn)).toMatchObject({ ok: false, code: 'not_now' });
      // No library: no host is known, so none is taken.
      setConnectorStore(null);
      expect(handleLoginRequest({ service: 'website', url: 'https://mcp.notion.example/', why: 'w' }, botCtx, signedIn)).toMatchObject({ ok: false, code: 'not_now' });
      // A library that cannot be read takes none either.
      setConnectorStore({ forBot: () => { throw new Error('unreadable'); } } as unknown as ConnectorStore);
      expect(handleLoginRequest({ service: 'website', url: 'https://mcp.notion.example/', why: 'w' }, botCtx, signedIn)).toMatchObject({ ok: false, code: 'not_now' });
    } finally {
      setConnectorStore(null);
    }
  });

  it('refuses a name that does not read as a credential, and a missing label or why', () => {
    for (const name of ['MY_NAME', 'PATH', 'npm_token', 'WMUX_AUTH_TOKEN']) {
      expect(handleSecretRequest({ name, label: 'l', why: 'w' }, botCtx, deps)).toMatchObject({ ok: false, code: 'invalid_name' });
    }
    expect(handleSecretRequest({ name: 'NPM_TOKEN', label: '', why: 'w' }, botCtx, deps)).toMatchObject({ ok: false, code: 'invalid' });
    expect(handleSecretRequest({ name: 'NPM_TOKEN', label: 'l', why: '' }, botCtx, deps)).toMatchObject({ ok: false, code: 'invalid' });
    expect(writer.read('ws-1', {}).cards).toEqual([]);
  });

  it('posts one open card per request id in the bot\'s own room', () => {
    const a = handleSecretRequest({ name: 'NPM_TOKEN', label: 'npm token', why: 'publish', clientRequestId: 'r-1' }, botCtx, deps) as { cardId: string };
    const b = handleSecretRequest({ name: 'NPM_TOKEN', label: 'npm token', why: 'publish', clientRequestId: 'r-1' }, botCtx, deps) as { cardId: string; duplicate?: boolean };
    expect(b).toMatchObject({ duplicate: true, cardId: a.cardId });
    expect(writer.read('ws-1', {}).cards).toHaveLength(1);
  });

  it('a request made in an owner-message wake answers that message, in its thread only', () => {
    const owner = writer.post({ workspaceId: 'ws-1', kind: 'human', actor: { kind: 'human' }, title: 'publish it' });
    if (!owner.ok) throw new Error('post failed');
    const wake = { wakeId: 'w-1', attempt: 1, ownerCardId: owner.card.id };
    deps = { ...deps, ports: () => ({ currentWake: () => wake }) };
    const a = handleSecretRequest({ name: 'NPM_TOKEN', label: 'npm token', why: 'publish' }, botCtx, deps) as { cardId: string };
    expect(writer.get('ws-1', a.cardId)).toMatchObject({ kind: 'secret_request', replyTo: owner.card.id, refs: { secretName: 'NPM_TOKEN' } });
    const b = handleLoginRequest({ service: 'github', why: 'push', threadId: 'task:t-1' }, botCtx, deps) as { cardId: string };
    expect(writer.get('ws-1', b.cardId)?.replyTo).toBeUndefined();
  });

  it('a key or login request names a group chat\'s thread only when the bot is in that group (or its wake runs there)', () => {
    const G = 'group:grp-0000aaaa';
    const group = (members: string[]) => ({ byThread: (ws: string, t: unknown) => (ws === 'ws-1' && t === G ? { id: 'grp-0000aaaa', workspaceId: 'ws-1', name: 'x', memberIds: members, threadId: G, createdAt: 1, updatedAt: 1 } as never : null) });
    deps = { ...deps, ports: () => ({ groups: group(['bot-0000ffff', 'bot-0000eeee']) }) };
    expect(handleSecretRequest({ name: 'NPM_TOKEN', label: 'l', why: 'w', threadId: G }, botCtx, deps)).toMatchObject({ ok: false, code: 'invalid' });
    expect(handleLoginRequest({ service: 'github', why: 'push', threadId: G }, botCtx, deps)).toMatchObject({ ok: false, code: 'invalid' });
    deps = { ...deps, ports: () => ({ groups: group([BOT.botId, 'bot-0000eeee']) }) };
    expect(handleSecretRequest({ name: 'NPM_TOKEN', label: 'l', why: 'w', threadId: G }, botCtx, deps)).toMatchObject({ ok: true, threadId: G });
  });

  it('reaches the phone as a name: a stored value in the bot\'s words is redacted, and refs carry the name only', () => {
    store.set('NPM_TOKEN', 'abcdefgh12345678');
    const a = handleSecretRequest({ name: 'NPM_TOKEN', label: 'npm token abcdefgh12345678', why: 'publish with abcdefgh12345678', refs: { value: 'abcdefgh12345678' } }, botCtx, deps) as { cardId: string };
    const card = writer.get('ws-1', a.cardId);
    const phone = card ? phoneRoomCard(card, () => null) : null;
    expect(phone).toMatchObject({ kind: 'secret_request', refs: { secretName: 'NPM_TOKEN' } });
    expect(Object.keys(phone?.refs ?? {})).toEqual(['secretName']);
    expect(JSON.stringify(phone)).not.toContain('abcdefgh12345678');
  });

  it('secret_list: names and use for a bot or the operator, never values', () => {
    store.set('NPM_TOKEN', 'abcdefgh12345678');
    for (const ctx of [botCtx, operatorCtx]) {
      const r = handleSecretList({}, ctx, deps);
      expect(r).toMatchObject({ ok: true, secrets: [{ name: 'NPM_TOKEN', usable: true }] });
      expect(JSON.stringify(r)).not.toContain('abcdefgh12345678');
    }
    expect(handleSecretList({}, paneCtx, deps)).toMatchObject({ ok: false });
  });
});

describe('the owner stores a value', () => {
  it('only for an open card asking for that name; the answer never carries the value', () => {
    const asked = handleSecretRequest({ name: 'NPM_TOKEN', label: 'npm token', why: 'publish' }, botCtx, deps) as { cardId: string };
    expect(ownerSetSecret({ name: 'GH_TOKEN', value: 'abcdefgh12345678', workspaceId: 'ws-1', cardId: asked.cardId }, deps)).toMatchObject({ ok: false, code: 'invalid_card' });
    expect(ownerSetSecret({ name: 'NPM_TOKEN', value: 'abcdefgh12345678', workspaceId: 'ws-1', cardId: 'c-nope' }, deps)).toMatchObject({ ok: false, code: 'invalid_card' });
    const r = ownerSetSecret({ name: 'NPM_TOKEN', value: 'abcdefgh12345678', workspaceId: 'ws-1', cardId: asked.cardId }, deps);
    expect(r).toMatchObject({ ok: true, entry: { name: 'NPM_TOKEN', label: 'npm token', requestedBy: BOT.botId } });
    expect(JSON.stringify(r)).not.toContain('abcdefgh12345678');
    expect(writer.get('ws-1', asked.cardId)?.state).toBe('resolved');
    expect(wakes).toHaveLength(1);
    expect(wakes[0].reason).toMatchObject({ kind: 'human', text: expect.stringContaining('NPM_TOKEN') });
    // Answered once.
    expect(ownerSetSecret({ name: 'NPM_TOKEN', value: 'abcdefgh12345678', workspaceId: 'ws-1', cardId: asked.cardId }, deps)).toMatchObject({ ok: false, code: 'invalid_card' });
    expect(ownerDeleteSecret({ name: 'NPM_TOKEN' }, deps)).toEqual({ ok: true });
    expect(store.list()).toEqual([]);
  });

  it('IPC answers only the main window\'s top frame and never throws', async () => {
    const mainFrame = {};
    const wc = { mainFrame };
    const win = { isDestroyed: () => false, webContents: wc } as unknown as Electron.BrowserWindow;
    const off = registerSecretIpc(() => win, deps, { github: async () => true, claude: async () => false });
    for (const ch of Object.values(BOT_SECRET_IPC)) {
      expect(await ipcHandlers.get(ch)!({ sender: wc, senderFrame: {} }, { name: 'NPM_TOKEN', value: 'abcdefgh12345678' })).toMatchObject({ ok: false, code: 'not_authorized' });
      expect(await ipcHandlers.get(ch)!({ sender: {}, senderFrame: mainFrame }, {})).toMatchObject({ ok: false, code: 'not_authorized' });
    }
    expect(store.list()).toEqual([]);
    expect(await ipcHandlers.get(BOT_SECRET_IPC.set)!({ sender: wc, senderFrame: mainFrame }, { name: 'NPM_TOKEN', value: 'abcdefgh12345678' })).toMatchObject({ ok: true });
    expect(await ipcHandlers.get(BOT_SECRET_IPC.list)!({ sender: wc, senderFrame: mainFrame }, {})).toMatchObject({ ok: true, secrets: [{ name: 'NPM_TOKEN' }] });
    // A card's own read answers for one name and never asks the keychain.
    const keychain = vi.spyOn(store, 'storeRefusal');
    const state = (name: unknown) => ipcHandlers.get(BOT_SECRET_IPC.state)!({ sender: wc, senderFrame: mainFrame }, { name });
    expect(await state('NPM_TOKEN')).toEqual({ ok: true, stored: true, connection: false });
    expect(await state('GH_TOKEN')).toEqual({ ok: true, stored: false, connection: false });
    expect(await state(7)).toMatchObject({ ok: false });
    expect(keychain).not.toHaveBeenCalled();
    off();
    expect(ipcHandlers.size).toBe(0);
  });

  it('the list says why storing is refused when there is no keyring', async () => {
    const plain = new SecretStore({ file: path.join(dir, 's2.json'), crypto: { ...crypto, state: () => 'basic_text' } });
    plain.load();
    const mainFrame = {};
    const wc = { mainFrame };
    registerSecretIpc(() => ({ isDestroyed: () => false, webContents: wc }) as unknown as Electron.BrowserWindow, { ...deps, store: () => plain });
    const listed = await ipcHandlers.get(BOT_SECRET_IPC.list)!({ sender: wc, senderFrame: mainFrame }, {});
    expect(listed).toMatchObject({ ok: true, cannotStore: { code: 'basic_text' } });
    expect(await ipcHandlers.get(BOT_SECRET_IPC.set)!({ sender: wc, senderFrame: mainFrame }, { name: 'NPM_TOKEN', value: 'abcdefgh12345678' })).toMatchObject({ ok: false, code: 'basic_text' });
  });
});

describe('the owner does not have the key', () => {
  const ask = (name = 'NPM_TOKEN') => (handleSecretRequest({ name, label: 'npm token', why: 'publish' }, botCtx, deps) as { cardId: string }).cardId;
  const card = (cardId: string) => ({ workspaceId: 'ws-1', cardId });
  const VALUE = 'abcdefgh12345678';

  it('closes every open card of that bot for that name, with one fact card and one wake, and stores nothing', () => {
    const [first, second, other] = [ask(), ask(), ask('GH_TOKEN')];
    expect(ownerDeclineSecret(card(first), deps)).toEqual({ ok: true });
    expect([first, second, other].map((id) => writer.get('ws-1', id)?.state)).toEqual(['resolved', 'resolved', 'open']);
    const facts = writer.read('ws-1', {}).cards.filter((c) => c.kind === 'fact');
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({ actor: { kind: 'system' }, notice: { code: 'secret.declined', args: { name: 'NPM_TOKEN' } } });
    expect(phoneRoomCard(facts[0] as never, () => null)).toMatchObject({ notice: { code: 'secret.declined', args: { name: 'NPM_TOKEN' } } });
    expect(wakes).toHaveLength(1);
    expect(wakes[0].reason).toMatchObject({ kind: 'human', text: expect.stringContaining('does not have the key NPM_TOKEN') });
    expect(store.list()).toEqual([]);
    // Then a value for the closed card: refused, nothing stored, no wake.
    expect(ownerSetSecret({ name: 'NPM_TOKEN', value: VALUE, ...card(first) }, deps)).toMatchObject({ ok: false, code: 'invalid_card' });
    expect(ownerDeclineSecret(card(second), deps)).toMatchObject({ ok: false, code: 'invalid_card' });
    expect(store.list()).toEqual([]);
    expect(wakes).toHaveLength(1);
  });

  it('is refused once the key is stored, on that card or another', () => {
    const [first, second] = [ask(), ask()];
    expect(ownerSetSecret({ name: 'NPM_TOKEN', value: VALUE, ...card(first) }, deps)).toMatchObject({ ok: true });
    expect(ownerDeclineSecret(card(first), deps)).toMatchObject({ ok: false, code: 'invalid_card' });
    expect(ownerDeclineSecret(card(second), deps)).toMatchObject({ ok: false, code: 'already_stored' });
    expect(store.has('NPM_TOKEN')).toBe(true);
    expect(wakes).toHaveLength(1);
  });

  it('a request for a connection\'s key can be closed, stored or not, and the bot is told where it is entered', () => {
    const id = ask();
    expect(store.set('NPM_TOKEN', VALUE).ok).toBe(true);
    expect(ownerDeclineSecret(card(id), { ...deps, isConnectionKey: () => true })).toEqual({ ok: true });
    expect(writer.get('ws-1', id)?.state).toBe('resolved');
    expect(writer.read('ws-1', {}).cards.filter((c) => c.notice?.code === 'secret.declined')).toEqual([]);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].reason).toMatchObject({ text: expect.stringContaining('Settings › Bots › Connections') });
    expect(store.has('NPM_TOKEN')).toBe(true);
  });

  it('a card that could not be closed answers not ok and wakes nobody', () => {
    const id = ask();
    vi.spyOn(writer, 'setState').mockReturnValue(null);
    expect(ownerDeclineSecret(card(id), deps)).toMatchObject({ ok: false, code: 'not_saved' });
    expect(wakes).toEqual([]);
    expect(writer.read('ws-1', {}).cards.filter((c) => c.kind === 'fact')).toEqual([]);
  });
});

describe('a second bot asks for a key stored for the first', () => {
  const FIRST = 'bot-0000ffff';
  const ask = () => handleSecretRequest({ name: 'NPM_TOKEN', label: 'npm token', why: 'to publish', clientRequestId: `r-${Math.random().toString(36).slice(2)}` }, botCtx, deps) as { cardId: string };
  const ownerDeps = () => ({ store: () => store, writer: () => writer, ports: () => ({ wakes: { enqueue: (w: WakeEnqueueInput) => { wakes.push(w); return null; } } }) }) as unknown as Parameters<typeof ownerAllowSecret>[1];
  beforeEach(() => { store.set('NPM_TOKEN', 'npm_AbCdEf0123456789xyz', { requestedBy: FIRST }); });

  it('Allow this bot: it may use the key, both its cards close, one wake, nothing typed', () => {
    expect(handleSecretList({}, botCtx, deps)).toMatchObject({ secrets: [{ name: 'NPM_TOKEN', usable: false, state: 'not_yours', why: expect.stringContaining('ask with secret_request') }] });
    const [a, b] = [ask(), ask()];
    // Told it waits for the owner, not that it can start its worker.
    expect(a).toMatchObject({ stored: true, usable: false, state: 'not_yours' });
    expect(ownerAllowSecret({ workspaceId: 'ws-1', cardId: a.cardId }, ownerDeps())).toEqual({ ok: true });
    expect(phoneRoomCard(writer.read('ws-1', {}).cards.filter((c) => c.kind === 'fact').at(-1) as never, () => null)).toMatchObject({ actor: { kind: 'system' }, title: 'Allowed to use the key: NPM_TOKEN', notice: { code: 'secret.allowed', args: { name: 'NPM_TOKEN' } } });
    expect([a, b].map((c) => writer.get('ws-1', c.cardId)?.state)).toEqual(['resolved', 'resolved']);
    expect(wakes).toHaveLength(1);
    expect((wakes[0].reason as { text: string }).text).toContain('lets you use the stored key NPM_TOKEN');
    expect(store.list()[0].bots).toEqual([FIRST, BOT.botId]);
    const listed = handleSecretList({}, botCtx, deps) as { secrets: Array<Record<string, unknown>> };
    expect(listed.secrets[0]).toMatchObject({ usable: true });
    expect(listed.secrets[0]).not.toHaveProperty('bots');
  });

  it('Don\'t allow: the card closes, the bot is told, and the key stays the first bot\'s', () => {
    const a = ask();
    expect(ownerDeclineSecret({ workspaceId: 'ws-1', cardId: a.cardId }, ownerDeps())).toEqual({ ok: true });
    expect(phoneRoomCard(writer.read('ws-1', {}).cards.filter((c) => c.kind === 'fact').at(-1) as never, () => null)).toMatchObject({ actor: { kind: 'system' }, title: 'Not allowed to use the key: NPM_TOKEN', notice: { code: 'secret.refused', args: { name: 'NPM_TOKEN' } } });
    expect(writer.get('ws-1', a.cardId)?.state).toBe('resolved');
    expect((wakes[0].reason as { text: string }).text).toContain('did not let you use the stored key NPM_TOKEN');
    expect(store.list()[0].bots).toEqual([FIRST]);
  });

  it('while the rules file cannot be read, Settings says so and a card does not tell the bot the owner lacks the key', async () => {
    const a = ask();
    fs.writeFileSync(path.join(dir, 'secret-rules.json'), '{');
    store.load();
    expect(ownerDeclineSecret({ workspaceId: 'ws-1', cardId: a.cardId }, ownerDeps())).toMatchObject({ ok: false, code: 'store_unreadable' });
    expect(writer.get('ws-1', a.cardId)?.state).toBe('open');
    expect(wakes).toEqual([]);
    const frame = {};
    const win = { isDestroyed: () => false, webContents: { mainFrame: frame } };
    const off = registerSecretIpc(() => win as never, ownerDeps());
    const listed = await ipcHandlers.get(BOT_SECRET_IPC.list)!({ sender: win.webContents, senderFrame: frame }, {});
    off();
    expect(listed).toMatchObject({ ok: true, cannotStore: { code: 'rules_unreadable', message: expect.stringContaining('secret-rules.json') } });
  });

  it('while all keys are locked the cards still say whose a key is, and an Allow says to wait for the unlock', () => {
    store.lock(true);
    try {
      const [a, b] = [ask(), ask()];
      expect(a).toMatchObject({ stored: true, usable: false, state: 'locked' });
      expect(handleSecretList({}, botCtx, deps)).toMatchObject({ secrets: [{ usable: false, state: 'locked', why: expect.not.stringContaining('ask with secret_request') }] });
      expect(ownerAllowSecret({ workspaceId: 'ws-1', cardId: a.cardId }, ownerDeps())).toEqual({ ok: true });
      expect(writer.get('ws-1', b.cardId)?.state).toBe('resolved');
      expect((wakes[0].reason as { text: string }).text).toMatch(/lets you use the stored key.*locked all keys for now/);
    } finally {
      store.lock(false);
    }
  });

  it('entered again in Settings, a key keeps its bots, Ask me before each use, what it is for and its last use', () => {
    expect(ownerSetSecretRule({ name: 'NPM_TOKEN', ask: true }, ownerDeps())).toMatchObject({ ok: true });
    store.markUsed(['NPM_TOKEN'], BOT.botId);
    const { updatedAt: _at, ...before } = store.list().find((e) => e.name === 'NPM_TOKEN')!;
    expect(before).toMatchObject({ ask: true, lastUsed: { botId: BOT.botId } });
    expect(ownerSetSecret({ name: 'NPM_TOKEN', value: 'renewed-walnut-58' }, ownerDeps())).toMatchObject({ ok: true });
    expect(store.list().find((e) => e.name === 'NPM_TOKEN')).toMatchObject(before);
    const given = store.release({ names: ['NPM_TOKEN'] }, { actor: 'owner', purpose: 'terminal' });
    expect(given).toMatchObject({ ok: true, env: { NPM_TOKEN: 'renewed-walnut-58' } });
  });

  it('Settings opens it to every bot; an ended key is not shared from a card', () => {
    const a = ask();
    expect(ownerSetSecretRule({ name: 'NPM_TOKEN', endsAt: 1 }, ownerDeps())).toMatchObject({ ok: true });
    expect(ownerAllowSecret({ workspaceId: 'ws-1', cardId: a.cardId }, ownerDeps())).toMatchObject({ ok: false, code: 'not_stored' });
    expect(ownerSetSecretRule({ name: 'NPM_TOKEN', bots: 'all' }, ownerDeps())).toMatchObject({ ok: false });
    expect(ownerSetSecretRule({ name: 'NPM_TOKEN', bots: null, endsAt: null }, ownerDeps())).toMatchObject({ ok: true });
    expect(store.refusal({ names: ['NPM_TOKEN'], botId: BOT.botId })).toBeNull();
  });

  it('opening it to every bot answers the requests waiting for it, one wake a bot; a rule that still keeps a bot out does not', () => {
    const [a, b] = [ask(), ask()];
    const other = handleSecretRequest({ name: 'GH_TOKEN', label: 'gh token', why: 'to push', clientRequestId: 'r-gh' }, botCtx, deps) as { cardId: string };
    const state = () => [a, b, other].map((c) => writer.get('ws-1', c.cardId)?.state);
    const withBots = { ...ownerDeps(), bots: () => [{ id: FIRST, workspaceId: 'ws-1' }, { id: BOT.botId, workspaceId: 'ws-1' }] };
    expect(ownerSetSecretRule({ name: 'NPM_TOKEN', endsAt: Date.now() + 60_000 }, withBots)).toMatchObject({ ok: true });
    expect([state(), wakes.length]).toEqual([['open', 'open', 'open'], 0]);
    expect(ownerSetSecretRule({ name: 'NPM_TOKEN', bots: null }, withBots)).toMatchObject({ ok: true });
    expect(state()).toEqual(['resolved', 'resolved', 'open']);
    expect(wakes.map((w) => [w.botId, (w.reason as { text: string }).text])).toEqual([[BOT.botId, expect.stringContaining('lets you use the stored key NPM_TOKEN')]]);
  });

  it('entered again in Settings, it answers the bots that asked for it and may use it, one wake a bot', () => {
    store.setRule('NPM_TOKEN', { bots: [BOT.botId] });
    const [a, b] = [ask(), ask()];
    const withBots = { ...ownerDeps(), bots: () => [{ id: FIRST, workspaceId: 'ws-1' }, { id: BOT.botId, workspaceId: 'ws-1' }] };
    const state = () => [a, b].map((c) => writer.get('ws-1', c.cardId)?.state);
    store.setRule('NPM_TOKEN', { bots: [FIRST] });
    expect(ownerSetSecret({ name: 'NPM_TOKEN', value: 'renewed-walnut-58' }, withBots)).toMatchObject({ ok: true });
    // The bots it is for stay as they are, so this one still waits for Allow.
    expect([state(), wakes.length]).toEqual([['open', 'open'], 0]);
    store.setRule('NPM_TOKEN', { bots: [BOT.botId] });
    expect(ownerSetSecret({ name: 'NPM_TOKEN', value: 'renewed-walnut-59' }, withBots)).toMatchObject({ ok: true });
    expect(state()).toEqual(['resolved', 'resolved']);
    expect(wakes.map((w) => [w.botId, (w.reason as { text: string }).text])).toEqual([[BOT.botId, expect.stringContaining('saved the secret NPM_TOKEN')]]);
    // As an owner's message: a full queue does not lose it, for its card is closed.
    expect(wakes[0]).toMatchObject({ overCap: true });
  });

  it('opening it for another bot leaves the request of a bot that could use it already: it asks for a new value', () => {
    store.setRule('NPM_TOKEN', { bots: [FIRST, BOT.botId] });
    const a = ask();
    const withBots = { ...ownerDeps(), bots: () => [{ id: FIRST, workspaceId: 'ws-1' }, { id: BOT.botId, workspaceId: 'ws-1' }] };
    expect(ownerSetSecretRule({ name: 'NPM_TOKEN', bots: null }, withBots)).toMatchObject({ ok: true });
    expect([writer.get('ws-1', a.cardId)?.state, wakes.length]).toEqual(['open', 0]);
    // Turned away by the end date: a later one lets it in, and answers it.
    store.setRule('NPM_TOKEN', { endsAt: 1 });
    expect(ownerSetSecretRule({ name: 'NPM_TOKEN', endsAt: null }, withBots)).toMatchObject({ ok: true });
    expect([writer.get('ws-1', a.cardId)?.state, wakes.length]).toEqual(['resolved', 1]);
  });
});

describe('login_request', () => {
  it('takes github, claude, or an https website login page without credentials in it', () => {
    expect(loginPageUrl('https://example.com/login')).toBe('https://example.com/login');
    for (const bad of ['http://example.com/login', 'javascript:alert(1)', 'https://user:pw@example.com/', 'file:///etc/passwd', 'https://exa mple.com', 42]) {
      expect(loginPageUrl(bad)).toBeNull();
    }
    expect(handleLoginRequest({ service: 'website', url: 'http://example.com', why: 'w' }, botCtx, deps)).toMatchObject({ ok: false, code: 'invalid' });
    expect(handleLoginRequest({ service: 'github', url: 'https://example.com', why: 'w' }, botCtx, deps)).toMatchObject({ ok: false, code: 'invalid' });
    expect(handleLoginRequest({ service: 'ftp', why: 'w' }, botCtx, deps)).toMatchObject({ ok: false, code: 'invalid' });
    expect(handleLoginRequest({ service: 'github', why: 'w' }, operatorCtx, deps)).toMatchObject({ ok: false, code: 'bot_only' });
    const r = handleLoginRequest({ service: 'website', url: 'https://example.com/login', why: 'read the dashboard' }, botCtx, deps) as { cardId: string };
    expect(writer.get('ws-1', r.cardId)).toMatchObject({ kind: 'login_request', state: 'open', title: 'Log in to example.com', refs: { label: 'website', url: 'https://example.com/login' } });
  });

  it('closes the card when the owner is signed in (a website: when the owner says done) and wakes the bot', async () => {
    const gh = handleLoginRequest({ service: 'github', why: 'open the PR' }, botCtx, deps) as { cardId: string };
    let signedIn = false;
    const checks = { github: async () => signedIn, claude: async () => true };
    expect(await ownerLogin({ workspaceId: 'ws-1', cardId: gh.cardId }, deps, checks)).toEqual({ ok: true, service: 'github', signedIn: false });
    expect(writer.get('ws-1', gh.cardId)?.state).toBe('open');
    signedIn = true;
    expect(await ownerLogin({ workspaceId: 'ws-1', cardId: gh.cardId }, deps, checks)).toEqual({ ok: true, service: 'github', signedIn: true });
    expect(writer.get('ws-1', gh.cardId)?.state).toBe('resolved');
    expect(wakes.at(-1)?.reason).toMatchObject({ kind: 'human', text: expect.stringContaining('GitHub') });
    const site = handleLoginRequest({ service: 'website', url: 'https://example.com/login', why: 'w' }, botCtx, deps) as { cardId: string };
    expect(await ownerLogin({ workspaceId: 'ws-1', cardId: site.cardId }, deps, checks)).toMatchObject({ signedIn: false });
    expect(await ownerLogin({ workspaceId: 'ws-1', cardId: site.cardId, done: true }, deps, checks)).toMatchObject({ signedIn: true });
    expect(await ownerLogin({ workspaceId: 'ws-1', cardId: site.cardId, done: true }, deps, checks)).toMatchObject({ ok: false, code: 'invalid_card' });
  });
});

describe('the owner deletes a key a bot used', () => {
  const OTHER = 'bot-0000beef';
  const VALUE = 'abcdefgh12345678';
  const profile = (id: string): BotProfile => ({
    version: 1, id, workspaceId: 'ws-1', role: 'lead', name: 'Dev', engine: { kind: 'claude-sdk' }, triggers: [],
    budget: { maxTurnsPerDay: 9, maxConcurrentWorkers: 1, maxWorkerHoursPerDay: 1, turnTimeoutMs: 1 } as BotProfile['budget'],
    enabled: true, createdAt: 0, updatedAt: 0,
  });

  function stored(): void {
    const asked = handleSecretRequest({ name: 'NPM_TOKEN', label: 'npm token', why: 'publish' }, botCtx, deps) as { cardId: string };
    expect(asked.cardId).toBeTruthy();
    expect(ownerSetSecret({ name: 'NPM_TOKEN', value: VALUE, workspaceId: 'ws-1', cardId: asked.cardId }, deps)).toMatchObject({ ok: true });
    store.markUsed(['NPM_TOKEN'], OTHER);
  }

  it('tells each bot that asked for it or used it last, by name only, and its next wake says to ask again', () => {
    stored();
    const noteDeleted = vi.fn();
    expect(ownerDeleteSecret({ name: 'NPM_TOKEN' }, { ...deps, noteDeleted })).toEqual({ ok: true });
    expect(noteDeleted.mock.calls).toEqual([[BOT.botId, 'NPM_TOKEN'], [OTHER, 'NPM_TOKEN']]);
    // Nothing to tell for a key that is not stored.
    expect(ownerDeleteSecret({ name: 'NPM_TOKEN' }, { ...deps, noteDeleted })).toEqual({ ok: false });
    expect(noteDeleted).toHaveBeenCalledTimes(2);

    for (const id of [BOT.botId, OTHER]) {
      const keys = wakeDeletedKeys({ secrets: () => store } as never, profile(id));
      expect(keys).toEqual([{ name: 'NPM_TOKEN' }]);
      const item = { id: 'w-1', botId: id, workspaceId: 'ws-1', reason: { kind: 'human' }, priority: 1, attempts: 1 } as never;
      expect(buildWakePrompt({ item, profile: profile(id), deletedKeys: keys }))
        .toContain('The owner deleted the key NPM_TOKEN; ask with secret_request if you still need it, unless the owner said they do not have it.');
    }
    expect(wakeDeletedKeys({ secrets: () => store } as never, profile('bot-00000000'))).toEqual([]);

    // Remembered across a restart, and forgotten once the key is stored again.
    const again = new SecretStore({ file: path.join(dir, 'secrets.json'), crypto });
    again.load();
    expect(again.deletedFor(OTHER)).toEqual([{ name: 'NPM_TOKEN' }]);
    expect(fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8')).not.toContain(VALUE);
    expect(again.set('NPM_TOKEN', VALUE).ok).toBe(true);
    expect(again.deletedFor(OTHER)).toEqual([]);
  });

  it('remembers only keys a bot used, until stored again, however many other keys go or however long the bot sleeps', () => {
    stored();
    expect(ownerDeleteSecret({ name: 'NPM_TOKEN' }, deps)).toEqual({ ok: true });
    // Keys no bot used are not remembered, so they never push a bot's out.
    for (let i = 0; i < 40; i++) {
      const name = `K${i}_TOKEN`;
      expect(store.set(name, VALUE).ok).toBe(true);
      expect(ownerDeleteSecret({ name }, deps)).toEqual({ ok: true });
    }
    const later = new SecretStore({ file: path.join(dir, 'secrets.json'), crypto, now: () => Date.now() + 90 * 24 * 3600_000 });
    later.load();
    expect(later.deletedFor(BOT.botId)).toEqual([{ name: 'NPM_TOKEN' }]);
  });

  it('a connection\'s key: the wake says to have the owner enter it in its connection, not to use secret_request', () => {
    expect(store.set('GH_MCP_TOKEN', VALUE, { connectorId: 'con-0000abcd' }).ok).toBe(true);
    store.markUsed(['GH_MCP_TOKEN'], OTHER);
    expect(ownerDeleteSecret({ name: 'GH_MCP_TOKEN' }, deps)).toEqual({ ok: true });
    const keys = wakeDeletedKeys({ secrets: () => store } as never, profile(OTHER));
    expect(keys).toEqual([{ name: 'GH_MCP_TOKEN', connector: true }]);
    const item = { id: 'w-1', botId: OTHER, workspaceId: 'ws-1', reason: { kind: 'human' }, priority: 1, attempts: 1 } as never;
    const text = buildWakePrompt({ item, profile: profile(OTHER), deletedKeys: keys });
    expect(text).toContain('The owner deleted the key GH_MCP_TOKEN of a connection');
    expect(text).toContain('Settings › Bots › Connections');
    expect(text).not.toContain('ask with secret_request');
  });

  it('the card names the key, never its value, worded in the reader\'s language', () => {
    expect(postSecretDeletedCard(writer, 'ws-1', dmThreadId(BOT.botId), 'NPM_TOKEN')).toBe(true);
    const card = writer.read('ws-1', { threadId: dmThreadId(BOT.botId) }).cards.at(-1);
    expect(card).toMatchObject({ kind: 'fact', actor: { kind: 'system' }, title: 'Key deleted: NPM_TOKEN', notice: { code: 'secret.deleted', args: { name: 'NPM_TOKEN' } } });
    const word = (dict: Record<string, string>) => (key: string, vars?: Record<string, string | number>) =>
      (dict[key] ?? key).replace(/\{(\w+)\}/g, (_m, k: string) => String(vars?.[k] ?? ''));
    expect(noticeText(card as never, word(en as Record<string, string>))?.title).toBe('Key deleted: NPM_TOKEN');
    expect(noticeText(card as never, word(ko as Record<string, string>))?.title).toBe('키 삭제됨: NPM_TOKEN');
    // The phone receives the code and the name.
    expect(phoneRoomCard(card as never, () => null)).toMatchObject({ notice: { code: 'secret.deleted', args: { name: 'NPM_TOKEN' } } });
  });
});
