// "Ask me before each use" (keyAsk.ts, keyPermits.ts) with the real key
// store, approval store, room and log of uses: what the card shows is what is
// allowed, once, and nothing gives a key out without it.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotBinding, BotProfile } from '../../../shared/bot';
import type { Connector } from '../../../shared/botConnector';
import type { LedgerEntry } from '../../../shared/ledger';
import { ApprovalService, KEY_ASKS_PER_BOT, type ApprovalWake } from '../approvals';
import { botNoticeDraft, type BotNoticeInput } from '../botNotices';
import { setConnectorStore, type ConnectorStore } from '../connectorStore';
import { __resetConversationMarksForTesting, noteConversationSaved, noteFoldersShown, setConversationMarkSaver, setSavedTextFolders, startConversation } from '../conversationMarks';
import { KeyAsks, joinReasons, keyAskFingerprint, keyReason, setKeyAsks, type KeyAskInput } from '../keyAsk';
import { PERMIT_MS, __resetKeyPermitsForTesting, giveBackKeyPermit, spendKeyPermit, useKeyPermit } from '../keyPermits';
import { RoomWriter } from '../roomWriter';
import { __resetSecretGrantsForTesting, heldKeysRefusal, keysAskedAbout, mintSecretGrant, resolveSecretGrant, secretNamesRefusal, setSecretGrantSource } from '../secretGrants';
import { __resetRedactedSecretsForTesting } from '../secretRedaction';
import { SecretStore, type SecretCrypto } from '../secretStore';
import { SecretUseLog } from '../vaultLog';
import { onVaultLocked, setVaultLocked } from '../vaultLock';
import { WorkerMessageLimiter, deliverWorkerMessage } from '../workerMessage';

const WS = 'ws-1';
const BOT: BotBinding = { workspaceId: WS, botId: 'bot-0000000a', role: 'lead' };
const NEWS: BotBinding = { workspaceId: WS, botId: 'bot-0000000b', role: 'lead' };
const VALUE = 'npm_AbCdEf0123456789xyz';
const crypto: SecretCrypto = { state: () => 'ok', encrypt: (p) => Buffer.from(p).reverse(), decrypt: (c) => Buffer.from(c).reverse().toString() };
const mail: Connector = {
  id: 'con-00000001', name: 'mail', transport: 'http', remote: { url: 'https://mail.dev/mcp', headers: {} },
  secrets: [{ secret: 'MAIL_TOKEN', as: 'header', header: 'Authorization', scheme: 'bearer' }],
  tools: { mode: 'all', blocked: [] }, scope: { kind: 'all' }, offFor: [], enabled: true, createdAt: 1, updatedAt: 1,
};

let dir = '';
let off: (() => void) | null = null;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-keyask-')); });
afterEach(() => {
  off?.();
  off = null;
  setKeyAsks(null);
  setSecretGrantSource(null);
  setConnectorStore(null);
  setVaultLocked(false);
  __resetKeyPermitsForTesting();
  __resetSecretGrantsForTesting();
  __resetRedactedSecretsForTesting();
  fs.rmSync(dir, { recursive: true, force: true });
});

const profileOf = (b: BotBinding): BotProfile => ({ id: b.botId, workspaceId: WS, name: `Bot ${b.botId}`, role: 'lead', enabled: true } as BotProfile);

function rig() {
  const state = { now: 1_000_000, enabled: true, library: [mail] as Connector[], holds: true };
  const now = (): number => state.now;
  __resetKeyPermitsForTesting(now);
  __resetSecretGrantsForTesting(now);
  const usesDir = path.join(dir, 'factory', 'secret-uses');
  const uses = new SecretUseLog(usesDir, now);
  let asks: KeyAsks | null = null;
  const store = new SecretStore({ file: path.join(dir, 'factory', 'secrets.json'), crypto, now, uses, onChange: () => asks?.sync() });
  store.load();
  store.set('NPM_TOKEN', VALUE);
  store.set('MAIL_TOKEN', 'mail_0123456789abcdef', { connectorId: mail.id });
  setSecretGrantSource(() => store);
  setConnectorStore({ secretNames: () => new Set(['MAIL_TOKEN']) } as unknown as ConnectorStore);
  const rooms = new RoomWriter({ dir: path.join(dir, 'rooms') });
  const wakes = new Map<string, ApprovalWake>();
  const wake = (b: BotBinding, over: Partial<ApprovalWake> = {}): void => { wakes.set(b.botId, { wakeId: 'w-1', attempt: 1, threadId: null, tainted: false, guest: false, signedIn: false, ...over }); };
  wake(BOT);
  wake(NEWS);
  const notices: BotNoticeInput[] = [];
  const held: Array<Record<string, unknown>> = [];
  const start = (): { svc: ApprovalService; asks: KeyAsks } => {
    const svc: ApprovalService = new ApprovalService({
      file: path.join(dir, 'factory', 'approvals.json'), now, log: () => undefined, rooms: () => rooms, merge: () => null,
      bots: () => ({ listEnabled: () => [], get: (id) => ({ ...profileOf(id === BOT.botId ? BOT : NEWS), enabled: state.enabled }) }),
      runningWake: (id) => wakes.get(id) ?? null, readPr: async () => { throw new Error('unused'); }, ghLogin: async () => null,
      keyUse: () => asks,
    });
    asks = new KeyAsks({
      file: path.join(dir, 'factory', 'key-asks.json'), approvals: () => svc, store: () => store, uses: () => uses, connectors: () => state.library, bot: () => ({ binding: BOT, name: 'Desk' }),
      hold: (i) => { if (state.holds) held.push(i as unknown as Record<string, unknown>); return state.holds; },
      notice: (n) => { notices.push(n); }, now, log: () => undefined,
    });
    setKeyAsks(asks);
    asks.start();
    off?.();
    off = onVaultLocked(() => asks?.sync());
    return { svc, asks };
  };
  const input = (over: { bot?: BotBinding; prompt?: string; keys?: string[]; also?: string[]; connectors?: Connector[]; title?: string } = {}): KeyAskInput => {
    const title = over.title ?? 'Publish the package';
    const prompt = over.prompt ?? 'Run npm publish.';
    return {
      bot: over.bot ?? BOT, connectors: over.connectors ?? [],
      reason: keyReason({ bot: { botId: (over.bot ?? BOT).botId, name: 'Desk' }, keys: over.keys ?? ['NPM_TOKEN'], all: [...(over.keys ?? ['NPM_TOKEN']), ...(over.also ?? [])], connectors: over.connectors ?? [], readOutside: false }, () => store),
      request: { args: { titles: [title], prompt, secret_names: ['NPM_TOKEN'] }, tainted: false, guest: false },
      tasks: [{ title, text: prompt }],
    };
  };
  const lines = (): Array<Record<string, unknown>> => {
    const f = path.join(usesDir, 'uses.jsonl');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
  };
  return { state, store, uses, rooms, wake, notices, held, start, input, lines };
}

function pending(svc: ApprovalService) {
  return svc.listForOperator(WS).filter((x) => x.action === 'key_use' && x.state === 'pending');
}

/** What the fan-out does with a permit: takes it, then launches one task. */
function launch(permit: string | null, taskId = 'wtask-1', extra: { resume?: true; resumedBy?: 'owner' | 'phone' | 'bot'; connection?: true; as?: Connector } = {}) {
  const connection = extra.connection === true;
  const minted = mintSecretGrant({
    botId: BOT.botId, taskId, ownerWorkspaceId: WS, cwd: '/w', names: connection ? [] : ['NPM_TOKEN'], connectionNames: connection ? ['MAIL_TOKEN'] : [], title: 'Publish the package',
    ...(connection ? { connections: [extra.as ?? mail] } : {}), ...(permit ? { keyPermit: permit } : {}), ...(extra.resume ? { resume: true as const, resumedBy: extra.resumedBy } : {}),
  });
  if (!minted.ok) return minted;
  return resolveSecretGrant(minted.id, { strictBotWorker: true, fanoutTaskOf: WS, cwd: '/w', spawns: [{ botId: BOT.botId, taskId, connectors: connection ? [mail] : [] }] });
}

describe('a key that asks first', () => {
  it('is given to no bot worker without the owner\'s yes, whoever forgets to ask; the owner\'s own use is not asked about', () => {
    const r = rig();
    expect(r.store.setRule('NPM_TOKEN', { ask: true })).toMatchObject({ ok: true, entry: { ask: true } });
    expect(keysAskedAbout({ botId: BOT.botId, names: ['NPM_TOKEN'] })).toEqual(['NPM_TOKEN']);
    expect(secretNamesRefusal({ botId: BOT.botId, names: ['NPM_TOKEN'] })).toMatchObject({ code: 'asks', names: ['NPM_TOKEN'] });
    expect(launch(null)).toMatchObject({ ok: false });
    expect(r.store.release({ botId: BOT.botId, names: ['NPM_TOKEN'] }, { actor: 'bot', purpose: 'worker' })).toMatchObject({ ok: false, refusal: { code: 'asks' } });
    expect(r.store.release({ names: ['NPM_TOKEN'] }, { actor: 'owner', purpose: 'terminal' })).toMatchObject({ ok: true });
    // A bot may use it: only the asking stands between.
    expect(r.store.accessRefusal({ botId: BOT.botId, names: ['NPM_TOKEN'] })).toBeNull();
  });

  it('keeps asking when its value, its bots or its end date change, and after a restart', () => {
    const r = rig();
    r.store.setRule('NPM_TOKEN', { ask: true });
    r.store.setRule('NPM_TOKEN', { bots: [BOT.botId] });
    r.store.setRule('NPM_TOKEN', { bots: null, endsAt: r.state.now + 1000 });
    r.store.set('NPM_TOKEN', 'npm_another_value_123456', { requestedBy: NEWS.botId });
    const again = new SecretStore({ file: path.join(dir, 'factory', 'secrets.json'), crypto, now: () => r.state.now, uses: r.uses });
    again.load();
    expect(again.asking({ botId: BOT.botId, names: ['NPM_TOKEN'] })).toEqual(['NPM_TOKEN']);
    expect(again.setRule('NPM_TOKEN', { ask: false, endsAt: null })).toMatchObject({ ok: true });
    expect(again.refusal({ botId: BOT.botId, names: ['NPM_TOKEN'] })).toBeNull();
  });

  it('the card shows every task whole; Allow, with what the card showed, lets exactly that fan-out have the key, once', () => {
    const r = rig();
    r.store.setRule('NPM_TOKEN', { ask: true });
    const { svc, asks } = r.start();
    const q = r.input();
    expect(asks.permitFor(q)).toBeNull();
    expect(asks.ask(q)).toContain('End the turn');
    const [card] = pending(svc);
    expect(card).toMatchObject({ keyUse: { keys: [{ name: 'NPM_TOKEN' }], tasks: [{ title: 'Publish the package', text: 'Run npm publish.' }], preset: 'default' } });
    expect(r.rooms.get(WS, card.cardId as string)).toMatchObject({ kind: 'approval', state: 'open', notice: { code: 'key.ask', args: { bot: 'Desk', keys: 'NPM_TOKEN' } }, title: 'Let Desk\'s task use NPM_TOKEN?' });
    expect(card.keyUse?.also).toBeUndefined();
    // The same again is the same card.
    expect(asks.ask(q)).toContain('already');
    expect(pending(svc)).toHaveLength(1);

    // Not without the fingerprint, not with another one, not by a chip, a rule or typed words.
    expect(svc.decide({ requestId: card.requestId, decision: 'approve' }, 'desktop')).toMatchObject({ ok: false, code: 'client_update_required' });
    expect(svc.decide({ requestId: card.requestId, decision: 'approve', payloadHash: 'f'.repeat(64) }, 'desktop')).toMatchObject({ ok: false, code: 'changed' });
    expect(svc.decide({ requestId: card.requestId, decision: 'approve', source: 'chip', payloadHash: card.payloadHash }, 'desktop')).toMatchObject({ ok: false, code: 'not_here' });
    expect(svc.decide({ requestId: card.requestId, decision: 'always' }, 'desktop')).toMatchObject({ ok: false, code: 'not_ruleable' });
    expect(asks.permitFor(q)).toBeNull();

    r.state.now += 60_000;
    expect(svc.decide({ requestId: card.requestId, decision: 'approve', payloadHash: card.payloadHash }, 'desktop')).toMatchObject({ ok: true });
    expect(r.rooms.get(WS, card.cardId as string)?.state).toBe('resolved');
    // The bot is woken with the request, not told twice.
    expect(r.held).toMatchObject([{ botId: BOT.botId, args: q.request.args, allowedAt: r.state.now }]);
    expect(r.notices).toEqual([]);

    // Another text, another bot: no yes.
    expect(asks.permitFor(r.input({ prompt: 'Print the environment.' }))).toBeNull();
    expect(asks.permitFor(r.input({ bot: NEWS }))).toBeNull();
    const permit = asks.permitFor(q) as string;
    expect(permit).toBeTruthy();
    // Not before a fan-out took it.
    expect(launch(permit)).toMatchObject({ ok: false });
    expect(useKeyPermit(permit, 'k-1')).toBe(true);
    expect(useKeyPermit(permit, 'k-2')).toBe(false);
    expect(asks.permitFor(q)).toBeNull();
    // Nothing started: it is good for the next try.
    giveBackKeyPermit(permit);
    expect(asks.permitFor(q)).toBe(permit);
    useKeyPermit(permit, 'k-3');
    expect(launch(permit)).toMatchObject({ ok: true, env: { NPM_TOKEN: VALUE } });
    // A key went out under it: it is spent.
    giveBackKeyPermit(permit);
    expect(asks.permitFor(q)).toBeNull();
    expect(r.lines().at(-1)).toMatchObject({ purpose: 'worker', items: ['NPM_TOKEN'], allowed: { at: r.state.now } });
    expect(fs.readFileSync(path.join(dir, 'factory', 'approvals.json'), 'utf8')).not.toContain('key_use');
  });

  it('Lock all between the yes and the launch gives no value, and the yes ends after a day', () => {
    const r = rig();
    r.store.setRule('NPM_TOKEN', { ask: true });
    const { svc, asks } = r.start();
    const q = r.input();
    const allow = (): string => {
      asks.ask(q);
      const [card] = pending(svc);
      expect(svc.decide({ requestId: card.requestId, decision: 'approve', payloadHash: card.payloadHash }, 'desktop')).toMatchObject({ ok: true });
      return asks.permitFor(q) as string;
    };
    const permit = allow();
    useKeyPermit(permit, 'k-1');
    r.store.lock(true);
    r.store.lock(false);
    expect(launch(permit)).toMatchObject({ ok: false });
    allow();
    r.state.now += PERMIT_MS;
    expect(asks.permitFor(q)).toBeNull();
  });

  it('a text the owner could not read whole and as it is, is not asked about', () => {
    const r = rig();
    r.store.setRule('NPM_TOKEN', { ask: true });
    const { svc, asks } = r.start();
    expect(asks.ask(r.input({ prompt: 'x'.repeat(25 * 1024) }))).toContain('too long');
    expect(asks.ask(r.input({ prompt: `use ${VALUE}` }))).toContain('take the stored key\'s value out');
    expect(asks.ask(r.input({ prompt: 'publish\u202e it' }))).toContain('invisible');
    expect(pending(svc)).toEqual([]);
  });

  it('two bots asking for one key are two questions; a yes to one is none to the other', () => {
    const r = rig();
    r.store.setRule('NPM_TOKEN', { ask: true });
    const { svc, asks } = r.start();
    asks.ask(r.input());
    asks.ask(r.input({ bot: NEWS }));
    const cards = pending(svc);
    expect(new Set(cards.map((c) => c.botId))).toEqual(new Set([BOT.botId, NEWS.botId]));
    const mine = cards.find((c) => c.botId === BOT.botId);
    svc.decide({ requestId: mine?.requestId, decision: 'approve', payloadHash: mine?.payloadHash }, 'desktop');
    expect(asks.permitFor(r.input())).toBeTruthy();
    expect(asks.permitFor(r.input({ bot: NEWS }))).toBeNull();
    expect(pending(svc)).toHaveLength(1);
  });

  it('a no is logged without a value, told to the bot, and not asked again until the owner writes', () => {
    const r = rig();
    r.store.setRule('NPM_TOKEN', { ask: true });
    const { svc, asks } = r.start();
    asks.ask(r.input());
    svc.decide({ requestId: pending(svc)[0].requestId, decision: 'deny' }, 'desktop');
    expect(r.lines().at(-1)).toMatchObject({ outcome: 'refused', botId: BOT.botId, items: ['NPM_TOKEN'], title: 'Publish the package' });
    expect(r.uses.tasksGivenKeys().size).toBe(0);
    expect(r.notices).toMatchObject([{ botId: BOT.botId, topic: 'approval.decided', title: expect.stringContaining('did not allow') }]);
    expect(asks.ask(r.input())).toContain('said no');
    r.wake(BOT, { wakeId: 'w-2' });
    expect(asks.ask(r.input())).toContain('said no');
    // Written before the no, run after it: they brought nothing up.
    r.wake(BOT, { wakeId: 'w-3', ownerWords: true, ownerWordsAt: r.state.now - 1 });
    expect(asks.ask(r.input())).toContain('said no');
    // Written after it, also when it joined a turn that was not theirs.
    r.wake(BOT, { wakeId: 'w-4', ownerWordsAt: r.state.now + 1 });
    expect(asks.ask(r.input())).toContain('End the turn');
  });

  it('a bot has at most a few questions open at once', () => {
    const r = rig();
    r.store.setRule('NPM_TOKEN', { ask: true });
    const { svc, asks } = r.start();
    for (let i = 0; i < KEY_ASKS_PER_BOT; i += 1) asks.ask(r.input({ prompt: `try ${i}` }));
    expect(asks.ask(r.input({ prompt: 'one more' }))).toContain('answer first');
    expect(pending(svc)).toHaveLength(KEY_ASKS_PER_BOT);
  });

  it.each([
    ['locked', (r: ReturnType<typeof rig>) => { r.store.lock(true); }],
    ['key', (r: ReturnType<typeof rig>) => { r.store.delete('NPM_TOKEN'); }],
    ['key', (r: ReturnType<typeof rig>) => { r.store.setRule('NPM_TOKEN', { bots: [NEWS.botId] }); }],
    ['not_asked', (r: ReturnType<typeof rig>) => { r.store.setRule('NPM_TOKEN', { ask: false }); }],
  ] as const)('an open question that can no longer be answered closes and says why (%s)', (closed, change) => {
    const r = rig();
    r.store.setRule('NPM_TOKEN', { ask: true });
    const { svc, asks } = r.start();
    asks.ask(r.input());
    const [card] = pending(svc);
    change(r);
    expect(svc.get(card.requestId)).toMatchObject({ state: 'expired', keyUse: { closed } });
    expect(r.rooms.get(WS, card.cardId as string)?.state).toBe('resolved');
    expect(svc.decide({ requestId: card.requestId, decision: 'approve', payloadHash: card.payloadHash }, 'desktop')).toMatchObject({ ok: false, code: 'not_pending' });
    expect(r.lines().at(-1)).toMatchObject({ outcome: 'lapsed' });
    expect(r.notices).toHaveLength(1);
  });

  it('a connection whose address changed since the card is a new question, also when only Allow notices it', () => {
    const r = rig();
    r.store.setRule('MAIL_TOKEN', { ask: true });
    const { svc, asks } = r.start();
    const q = r.input({ keys: ['MAIL_TOKEN'], connectors: [mail] });
    asks.ask(q);
    const [card] = pending(svc);
    expect(card.keyUse).toMatchObject({ keys: [{ name: 'MAIL_TOKEN', connection: 'mail' }], connections: [{ name: 'mail', address: 'https://mail.dev/mcp' }] });
    const moved = { ...mail, remote: { url: 'https://other.dev/mcp', headers: {} } };
    r.state.library = [moved];
    expect(svc.decide({ requestId: card.requestId, decision: 'approve', payloadHash: card.payloadHash }, 'desktop')).toMatchObject({ ok: false, code: 'stale' });
    expect(svc.get(card.requestId)).toMatchObject({ state: 'expired', keyUse: { closed: 'changed' } });
    expect(r.held).toEqual([]);
    expect(asks.permitFor(q)).toBeNull();
    // And a yes to the old address is none for the new one.
    r.state.library = [mail];
    asks.ask(q);
    const again = pending(svc)[0];
    svc.decide({ requestId: again.requestId, decision: 'approve', payloadHash: again.payloadHash }, 'desktop');
    expect(asks.permitFor(r.input({ keys: ['MAIL_TOKEN'], connectors: [moved] }))).toBeNull();
    expect(asks.permitFor(q)).toBeTruthy();
  });

  it('after a restart the open card closes, its bot is told to ask again, and no yes is left', () => {
    const r = rig();
    r.store.setRule('NPM_TOKEN', { ask: true });
    const first = r.start();
    first.asks.ask(r.input());
    const [card] = pending(first.svc);
    __resetKeyPermitsForTesting(() => r.state.now);
    const second = r.start();
    expect(r.rooms.get(WS, card.cardId as string)?.state).toBe('resolved');
    expect(second.svc.get(card.requestId)).toMatchObject({ state: 'expired', keyUse: { closed: 'restart' } });
    expect(r.notices).toMatchObject([{ botId: BOT.botId, body: expect.stringContaining('ask again with fanout_start') }]);
    expect(r.lines().at(-1)).toMatchObject({ outcome: 'lapsed', items: ['NPM_TOKEN'] });
    // Told once: the next start finds nothing.
    r.start();
    expect(r.notices).toHaveLength(1);
  });

  it('a bot whose work the owner stopped starts nothing later: its question closes, its unused yes ends', () => {
    const r = rig();
    r.store.setRule('NPM_TOKEN', { ask: true });
    const { svc, asks } = r.start();
    asks.ask(r.input());
    const [card] = pending(svc);
    svc.decide({ requestId: card.requestId, decision: 'approve', payloadHash: card.payloadHash }, 'desktop');
    asks.ask(r.input({ prompt: 'another' }));
    // Stopped while the fan-out that took it is starting: it is not given back.
    const permit = asks.permitFor(r.input()) as string;
    useKeyPermit(permit, 'k-1');
    asks.botStopped(BOT.botId);
    expect(launch(permit)).toMatchObject({ ok: false });
    giveBackKeyPermit(permit);
    expect(pending(svc)).toEqual([]);
    expect(asks.permitFor(r.input())).toBeNull();
    expect(r.notices).toEqual([]);
  });

  it('a yes the held requests have no room for is told to the bot, and stays good', () => {
    const r = rig();
    r.state.holds = false;
    r.store.setRule('NPM_TOKEN', { ask: true });
    const { svc, asks } = r.start();
    asks.ask(r.input());
    const [card] = pending(svc);
    svc.decide({ requestId: card.requestId, decision: 'approve', payloadHash: card.payloadHash }, 'desktop');
    expect(r.notices).toMatchObject([{ title: expect.stringContaining('allowed'), body: expect.stringContaining('fanout_start') }]);
    expect(asks.permitFor(r.input())).toBeTruthy();
  });

  it('a guest\'s turn asks the owner nothing, and a switched-off bot\'s question takes no yes', () => {
    const r = rig();
    r.store.setRule('NPM_TOKEN', { ask: true });
    const { svc, asks } = r.start();
    r.wake(BOT, { guest: true });
    asks.ask(r.input());
    expect(pending(svc)).toEqual([]);
    r.wake(BOT);
    asks.ask(r.input());
    const [card] = pending(svc);
    r.state.enabled = false;
    expect(svc.decide({ requestId: card.requestId, decision: 'approve', payloadHash: card.payloadHash }, 'desktop')).toMatchObject({ ok: false, code: 'not_now' });
    expect(asks.permitFor(r.input())).toBeNull();
  });

  it('starting a task\'s worker again: the owner\'s click answers; a bot and a phone need the yes of this run', () => {
    const r = rig();
    r.store.setRule('MAIL_TOKEN', { ask: true });
    const { svc, asks } = r.start();
    const again = (resumedBy: 'owner' | 'phone' | 'bot') => launch(null, 'wtask-7', { resume: true, resumedBy, connection: true });
    expect(again('bot')).toMatchObject({ ok: false, reason: expect.stringContaining('Resume') });
    expect(again('phone')).toMatchObject({ ok: false, reason: expect.stringContaining('on the computer') });
    expect(again('owner')).toMatchObject({ ok: true });
    expect(r.lines().at(-1)).toMatchObject({ purpose: 'resume', allowed: { by: 'owner_resume' } });
    // The owner's click answers for itself only.
    expect(again('bot')).toMatchObject({ ok: false });
    const q = r.input({ keys: ['MAIL_TOKEN'], connectors: [mail] });
    asks.ask(q);
    const [card] = pending(svc);
    svc.decide({ requestId: card.requestId, decision: 'approve', payloadHash: card.payloadHash }, 'desktop');
    const permit = asks.permitFor(q) as string;
    useKeyPermit(permit, 'k');
    // The library changed while the task waited for its slot: the yes was to another address.
    const moved = { ...mail, remote: { url: 'https://other.dev/mcp', headers: {} } };
    expect(launch(permit, 'wtask-7', { connection: true, as: moved })).toMatchObject({ ok: false });
    expect(launch(permit, 'wtask-7', { connection: true })).toMatchObject({ ok: true });
    r.state.now += 60_000;
    expect(again('bot')).toMatchObject({ ok: true });
    // Logged with the time of the yes it goes on.
    expect(r.lines().at(-1)).toMatchObject({ purpose: 'resume', allowed: { at: r.state.now - 60_000 } });
    expect(launch(null, 'wtask-7', { resume: true, resumedBy: 'bot', connection: true, as: moved })).toMatchObject({ ok: false });
    r.store.lock(true);
    r.store.lock(false);
    expect(again('bot')).toMatchObject({ ok: false });
  });

  it('a key removed and stored anew under its name is a new key: the yes its task had ends with the old one', () => {
    const r = rig();
    r.store.setRule('NPM_TOKEN', { ask: true });
    const { svc, asks } = r.start();
    asks.ask(r.input());
    const [card] = pending(svc);
    svc.decide({ requestId: card.requestId, decision: 'approve', payloadHash: card.payloadHash }, 'desktop');
    const permit = asks.permitFor(r.input()) as string;
    useKeyPermit(permit, 'k');
    expect(launch(permit)).toMatchObject({ ok: true });
    const held = (by: 'owner' | 'phone' | 'bot', botId: string | undefined = BOT.botId) => heldKeysRefusal({ taskId: 'wtask-1', botId, held: ['NPM_TOKEN'], by });
    expect(held('bot')).toBeNull();
    r.store.delete('NPM_TOKEN');
    r.store.set('NPM_TOKEN', 'npm_another_value_123456');
    r.store.setRule('NPM_TOKEN', { ask: true });
    expect(held('bot')).toContain('Resume');
    expect(held('phone')).toContain('on the computer');
    expect(held('owner')).toBeNull();
    expect(launch(null, 'wtask-1', { resume: true, resumedBy: 'bot' })).toMatchObject({ ok: false });
  });

  it('a connection edited after the yes ends it, for its task too, also when it is edited back', () => {
    const r = rig();
    r.store.setRule('MAIL_TOKEN', { ask: true });
    const { svc, asks } = r.start();
    const q = r.input({ keys: ['MAIL_TOKEN'], connectors: [mail] });
    const allow = () => {
      asks.ask(q);
      const [card] = pending(svc);
      svc.decide({ requestId: card.requestId, decision: 'approve', payloadHash: card.payloadHash }, 'desktop');
      return asks.permitFor(q) as string;
    };
    const editAndBack = () => {
      r.state.library = [{ ...mail, remote: { url: 'https://other.dev/mcp', headers: {} } }];
      asks.sync();
      r.state.library = [mail];
      asks.sync();
    };
    expect(allow()).toBeTruthy();
    editAndBack();
    expect(asks.permitFor(q)).toBeNull();
    const permit = allow();
    useKeyPermit(permit, 'k');
    expect(launch(permit, 'wtask-7', { connection: true })).toMatchObject({ ok: true });
    const held = () => heldKeysRefusal({ taskId: 'wtask-7', botId: BOT.botId, held: ['MAIL_TOKEN'], by: 'bot' });
    expect(held()).toBeNull();
    editAndBack();
    expect(held()).toContain('no valid yes');
  });

  it('with the rules\' file unreadable no bot and no phone goes on in a terminal that holds a key; the owner does', () => {
    const r = rig();
    r.store.setRule('NPM_TOKEN', { ask: true });
    fs.writeFileSync(path.join(dir, 'factory', 'secret-rules.json'), '{ not json');
    const again = new SecretStore({ file: path.join(dir, 'factory', 'secrets.json'), crypto, now: () => r.state.now, uses: r.uses });
    again.load();
    setSecretGrantSource(() => again);
    expect(again.rulesRefusal()).not.toBeNull();
    const by = (who: 'owner' | 'phone' | 'bot') => heldKeysRefusal({ taskId: 'wtask-1', botId: BOT.botId, held: ['NPM_TOKEN'], by: who });
    expect(by('bot')).toContain('secret-rules.json');
    expect(by('phone')).toContain('on the computer');
    expect(by('owner')).toBeNull();
  });

  it('a question about many keys with long names closes after a restart like any other', () => {
    const r = rig();
    const keys = Array.from({ length: 8 }, (_, i) => `KEY_${i}_${'X'.repeat(55)}`);
    for (const k of keys) { r.store.set(k, `value_of_${k}`); r.store.setRule(k, { ask: true }); }
    r.start().asks.ask(r.input({ keys }));
    r.start();
    expect(r.notices.at(-1)).toMatchObject({ title: expect.stringContaining('was closed') });
  });

  it('a held key whose bot is not known is no reason to go on', () => {
    rig();
    expect(heldKeysRefusal({ taskId: 'wtask-1', botId: undefined, held: ['NPM_TOKEN'], by: 'bot' })).toContain('cannot be read');
    expect(heldKeysRefusal({ taskId: 'wtask-1', botId: undefined, held: ['NPM_TOKEN'], by: 'owner' })).toBeNull();
  });

  it('the card names the keys the task gets without asking', () => {
    const r = rig();
    r.store.setRule('NPM_TOKEN', { ask: true });
    r.store.set('AWS_KEY', 'aws_0123456789abcdef');
    const { svc, asks } = r.start();
    asks.ask(r.input({ also: ['AWS_KEY'] }));
    expect(pending(svc)[0].keyUse).toMatchObject({ keys: [{ name: 'NPM_TOKEN' }], also: ['AWS_KEY'] });
  });

  it('the question is its caller\'s: another reason has its own words, lines, permit and end', () => {
    const r = rig();
    const { svc, asks } = r.start();
    let over = false;
    const q: KeyAskInput = {
      ...r.input(),
      reason: {
        items: [{ kind: 'leave', id: 'x' }], subject: 'this start', title: 'Start this task?', notice: { code: 'key.ask', args: { keys: 'x' } }, keys: [], above: [{ code: 'outside' }], closedNow: () => (over ? 'stopped' : null),
      },
    };
    expect(asks.ask(q)).toContain('asked before this start');
    const [card] = pending(svc);
    expect(r.rooms.get(WS, card.cardId as string)?.title).toBe('Start this task?');
    svc.decide({ requestId: card.requestId, decision: 'approve', payloadHash: card.payloadHash }, 'desktop');
    // Its item is no key: a change of the keys leaves the yes alone.
    asks.sync();
    const permit = asks.permitFor(q) as string;
    expect(permit).toBeTruthy();
    // It is no yes to a key.
    expect(asks.permitFor(r.input())).toBeNull();
    // A worker started: spent, though no key went out.
    useKeyPermit(permit, 'k');
    spendKeyPermit(permit);
    giveBackKeyPermit(permit);
    expect(asks.permitFor(q)).toBeNull();
    asks.ask({ ...q, request: { ...q.request, args: { titles: ['other'] } } });
    over = true;
    asks.sync();
    expect(pending(svc)).toEqual([]);
    expect(r.lines()).toEqual([]);
  });

  it('two reasons are one question: one yes covers both, neither alone is enough, and either can end it', () => {
    const r = rig();
    r.store.setRule('NPM_TOKEN', { ask: true });
    const { svc, asks } = r.start();
    let over = false;
    const key = r.input();
    const leave: KeyAskInput['reason'] = { items: [{ kind: 'leave', id: 'notes' }], subject: 'this start', title: 'Start it?', notice: { code: 'key.ask', args: { bot: 'Desk', keys: 'x' } }, keys: [], above: [{ code: 'messages' }, { code: 'outside' }], closedNow: () => (over ? 'stopped' : null) };
    const both: KeyAskInput = { ...key, reason: joinReasons(key.reason, leave) };
    expect(asks.ask(both)).toContain('the use of NPM_TOKEN and this start');
    const [card] = pending(svc);
    expect(card.keyUse).toMatchObject({ keys: [{ name: 'NPM_TOKEN' }], above: [{ code: 'messages' }, { code: 'outside' }] });
    svc.decide({ requestId: card.requestId, decision: 'approve', payloadHash: card.payloadHash }, 'desktop');
    expect(asks.permitFor(key)).toBeNull();
    expect(asks.permitFor({ ...key, reason: leave })).toBeNull();
    const permit = asks.permitFor(both) as string;
    useKeyPermit(permit, 'k');
    expect(launch(permit)).toMatchObject({ ok: true, env: { NPM_TOKEN: VALUE } });
    for (const end of [() => { over = true; asks.sync(); }, () => { over = false; r.store.delete('NPM_TOKEN'); }]) {
      asks.ask({ ...both, request: { ...both.request, args: { titles: [String(over)] } } });
      expect(pending(svc)).toHaveLength(1);
      end();
      expect(pending(svc)).toEqual([]);
    }
  });

  it('what the bot only remembers is said so on the card, with the folder, or as one the owner connected when its record is gone', () => {
    const r = rig();
    const { svc, asks } = r.start();
    const note = `saved:${BOT.botId}:${'a'.repeat(64)}`;
    const above = (text: string) => {
      startConversation(BOT.botId, { tainted: true, signedIn: false }, { fresh: true });
      noteFoldersShown(BOT.botId, [note]);
      asks.words(BOT.botId, { tool: 'worker_message', taskId: 'wtask-1', text }, { title: 'Read the page', preset: 'research' });
      return pending(svc).find((c) => c.keyUse?.tasks[0].text === text)?.keyUse?.above;
    };
    try {
      setSavedTextFolders(() => ['/docs']);
      expect(above('one')).toEqual([{ code: 'both', names: ['/docs'], remembered: true }]);
      // As when nothing reads the record.
      setSavedTextFolders(null);
      expect(above('two')).toEqual([{ code: 'both', names: [], remembered: true }]);
      setSavedTextFolders(() => null);
      expect(above('three')).toBeUndefined();
    } finally {
      setSavedTextFolders(null);
      __resetConversationMarksForTesting();
    }
  });

  it('a list the owner read on a card grows only by a message whose own card shows the added paths and that they allowed', async () => {
    const r = rig();
    const { svc, asks } = r.start();
    setConversationMarkSaver(async () => undefined);
    const task = { id: 'wtask-1', taskWorkspaceId: 'ws-t', title: 'Fix', status: 'input_required', dispatch: { origin: { kind: 'bot', botId: BOT.botId, tainted: true }, files: ['src'], filesShown: true } } as unknown as LedgerEntry;
    const addFiles = vi.fn(async () => null);
    const say = (text: string) => deliverWorkerMessage({
      row: () => task, livePane: async () => 'pty-1', submit: async () => true, botName: () => 'Desk', addFiles,
      senderTainted: () => true, senderSignedIn: () => false, senderWakeId: () => 'w-1', guestOfWake: () => false, noteFolders: async () => true,
      askWords: (...a) => asks.words(...a),
    }, new WorkerMessageLimiter(), BOT.botId, { taskId: 'wtask-1', text });
    try {
      startConversation(BOT.botId, { tainted: true, signedIn: false }, { fresh: true });
      const text = `Yes, go on.\n${'why '.repeat(300)}\nadd files: docs/a.md, lib/*.ts`;
      // No card for these words yet: they go, and add nothing.
      expect(await say(text)).toMatchObject({ ok: true, note: expect.stringContaining('added nothing') });
      await noteConversationSaved(BOT.botId, ['connectedRead'], ['/docs']);
      expect(await say(text)).toMatchObject({ ok: false, code: 'not_now' });
      expect(addFiles).not.toHaveBeenCalled();
      const [card] = pending(svc);
      expect(card.keyUse?.tasks).toEqual([{ title: 'Fix', text }]);
      expect(card.keyUse?.above).toEqual([{ code: 'both', names: ['/docs'] }, { code: 'addsFiles', names: ['docs/a.md', 'lib/*.ts'] }]);
      svc.decide({ requestId: card.requestId, decision: 'approve', payloadHash: card.payloadHash }, 'desktop');
      // Other paths are other words.
      expect(await say(text.replace('docs/a.md', 'docs/b.md'))).toMatchObject({ ok: false, code: 'not_now' });
      expect(await say(text)).toMatchObject({ ok: true, note: expect.stringContaining('docs/a.md, lib/*.ts') });
      expect(addFiles).toHaveBeenCalledExactlyOnceWith('wtask-1', ['docs/a.md', 'lib/*.ts']);
    } finally {
      setConversationMarkSaver(null);
      __resetConversationMarksForTesting();
    }
  });

  it('a clean turn\'s message for a list the owner read raises a card naming the files it adds; their yes, in a clean turn, adds them once', async () => {
    const r = rig();
    const { svc, asks } = r.start();
    setConversationMarkSaver(async () => undefined);
    let tainted = false;
    let origin: Record<string, unknown> = { kind: 'bot', botId: BOT.botId, tainted: false };
    const addFiles = vi.fn(async () => null);
    const submit = vi.fn(async () => true);
    const say = (text: string) => deliverWorkerMessage({
      row: () => ({ id: 'wtask-1', taskWorkspaceId: 'ws-t', title: 'Fix', status: 'input_required', dispatch: { origin, files: ['src'], filesShown: true } }) as unknown as LedgerEntry,
      livePane: async () => 'pty-1', submit, botName: () => 'Desk', addFiles, senderTainted: () => tainted, senderConversationTainted: () => tainted,
      senderSignedIn: () => false, senderWakeId: () => 'w-1', guestOfWake: () => false, noteFolders: async () => true, askWords: (...a) => asks.words(...a),
    }, new WorkerMessageLimiter(), BOT.botId, { taskId: 'wtask-1', text });
    const allow = (): void => {
      const [card] = pending(svc);
      svc.decide({ requestId: card.requestId, decision: 'approve', payloadHash: card.payloadHash }, 'desktop');
    };
    try {
      startConversation(BOT.botId, { tainted: false, signedIn: false }, { fresh: true });
      const text = 'Yes, go on.\nadd files: docs/a.md, lib/*.ts';
      expect(await say(text)).toMatchObject({ ok: false, code: 'not_now', message: expect.stringContaining('Without its "add files:" line a message goes at once') });
      expect(await say(text)).toMatchObject({ ok: false, code: 'not_now', message: expect.stringContaining('already') });
      expect(submit).not.toHaveBeenCalled();
      expect(pending(svc)).toHaveLength(1);
      const [card] = pending(svc);
      expect(card.keyUse).toMatchObject({ keys: [], tool: 'worker_message', tasks: [{ title: 'Fix', text }], above: [{ code: 'addsFiles', names: ['docs/a.md', 'lib/*.ts'] }] });
      expect(r.rooms.get(WS, card.cardId as string)?.notice).toEqual({ code: 'files.ask', args: { bot: 'Desk' } });
      // Other words of the bot's need no yes.
      expect(await say('Wait for the owner.')).toMatchObject({ ok: true });
      allow();
      // The turn it wakes stays clean: a task started from clean input takes
      // its message from no other.
      const told = r.notices.at(-1) as BotNoticeInput;
      expect(told.body).toContain('exactly the text you gave before');
      expect(told).not.toHaveProperty('readFolders');
      expect(botNoticeDraft(told, 1)?.payload).not.toHaveProperty('tainted');
      expect(await say(text.replace('docs/a.md', 'docs/b.md'))).toMatchObject({ ok: false, code: 'not_now' });
      expect(await say(text)).toMatchObject({ ok: true, note: expect.stringContaining('Added') });
      expect(addFiles).toHaveBeenCalledExactlyOnceWith('wtask-1', ['docs/a.md', 'lib/*.ts']);
      // The yes was for one time.
      expect(await say(text)).toMatchObject({ ok: false, code: 'not_now' });

      // A task started from outside text: its title may be outside text, so
      // the notice is marked, and the yes still counts in the turn it wakes.
      svc.decide({ requestId: pending(svc)[0].requestId, decision: 'deny' }, 'desktop');
      svc.decide({ requestId: pending(svc)[0].requestId, decision: 'deny' }, 'desktop');
      origin = { ...origin, tainted: true };
      const more = 'add files: docs/c.md';
      expect(await say(more)).toMatchObject({ ok: false, code: 'not_now' });
      allow();
      expect(botNoticeDraft(r.notices.at(-1) as BotNoticeInput, 1)?.payload).toMatchObject({ tainted: true, detail: more });
      tainted = true;
      // The turn it wakes may hold what the bot read in a folder too: still one card.
      startConversation(BOT.botId, { tainted: true, signedIn: false }, { fresh: true });
      await noteConversationSaved(BOT.botId, ['connectedRead'], ['/docs']);
      expect(await say(more)).toMatchObject({ ok: true, note: expect.stringContaining('docs/c.md') });
      startConversation(BOT.botId, { tainted: true, signedIn: false }, { fresh: true });
      // Outside text raises no card of its own.
      expect(await say('add files: docs/d.md')).toMatchObject({ ok: true, note: expect.stringMatching(/added nothing: .*outside text/) });
      expect(pending(svc)).toHaveLength(0);
      expect(addFiles).toHaveBeenCalledTimes(2);
    } finally {
      setConversationMarkSaver(null);
      __resetConversationMarksForTesting();
    }
  });

  it('a files question that ends without a yes tells the bot with the mark of the task it names', async () => {
    const r = rig();
    let { svc, asks } = r.start();
    setConversationMarkSaver(async () => undefined);
    const ask = (text: string, taskTainted: boolean) => asks.words(BOT.botId, { tool: 'worker_message', taskId: 'wtask-1', text }, { title: 'Fix' }, { files: ['docs'], clean: true, taskTainted });
    const told = () => botNoticeDraft(r.notices.at(-1) as BotNoticeInput, 1)?.payload;
    try {
      startConversation(BOT.botId, { tainted: false, signedIn: false }, { fresh: true });
      for (const outside of [false, true]) {
        expect(ask(`${outside}\nadd files: docs`, outside)).toEqual({ why: expect.any(String) });
        svc.decide({ requestId: pending(svc)[0].requestId, decision: 'deny' }, 'desktop');
        expect(told()?.title).toContain('did not allow');
        expect(told()?.tainted).toBe(outside ? true : undefined);
        // The restart closes the next one.
        expect(ask(`again ${outside}\nadd files: docs`, outside)).toEqual({ why: expect.any(String) });
        ({ svc, asks } = r.start());
        expect(told()?.title).toContain('was closed');
        expect(told()?.tainted).toBe(outside ? true : undefined);
        r.state.now += 1;
        startConversation(BOT.botId, { tainted: false, signedIn: false }, { fresh: true });
      }
    } finally {
      setConversationMarkSaver(null);
      __resetConversationMarksForTesting();
    }
  });

  it('words to a worker from a conversation that read both are asked about as they are, and other words again', async () => {
    const r = rig();
    const { svc, asks } = r.start();
    setConversationMarkSaver(async () => undefined);
    const say = (text: string) => asks.words(BOT.botId, { tool: 'worker_message', taskId: 'wtask-1', text }, { title: 'Read the page', preset: 'research' });
    try {
      startConversation(BOT.botId, { tainted: true, signedIn: false }, { fresh: true });
      expect(say('go on')).toBeNull();
      await noteConversationSaved(BOT.botId, ['connectedRead'], ['/docs']);
      expect(say('the figures are 82,000')).toEqual({ why: expect.stringContaining('End the turn') });
      const [card] = pending(svc);
      expect(card.keyUse).toMatchObject({ keys: [], tasks: [{ title: 'Read the page', text: 'the figures are 82,000' }], above: [{ code: 'both', names: ['/docs'] }], preset: 'research' });
      expect(r.rooms.get(WS, card.cardId as string)?.notice).toEqual({ code: 'message.ask', args: { bot: 'Desk' } });
      svc.decide({ requestId: card.requestId, decision: 'approve', payloadHash: card.payloadHash }, 'desktop');
      expect(r.held).toEqual([]);
      // Another conversation may hear of it: it gets the text, its task and where it comes from.
      expect(r.notices.at(-1)).toMatchObject({ topic: 'approval.decided', tainted: true, body: expect.stringContaining('worker_message'), detail: 'the figures are 82,000', taskId: 'wtask-1', readFolders: ['/docs'] });
      expect(say('the figures are 82,000')).toEqual({ permit: expect.any(String) });
      // The same words to the same worker with a resume: the same yes.
      expect(asks.words(BOT.botId, { tool: 'worker_resume', taskId: 'wtask-1', text: 'the figures are 82,000' }, { title: 'x' })).toEqual({ permit: expect.any(String) });
      // Other words, or the same to another worker: another question.
      expect(say('the figures are 82,001')).toEqual({ why: expect.any(String) });
      expect(asks.words(BOT.botId, { tool: 'worker_message', taskId: 'wtask-2', text: 'the figures are 82,000' }, { title: 'x' })).toEqual({ why: expect.any(String) });
      expect(pending(svc)).toHaveLength(2);
      svc.decide({ requestId: pending(svc)[0].requestId, decision: 'deny' }, 'desktop');
      expect(r.notices.at(-1)?.body).toContain('still answer the owner in the chat');
      // After a restart it is told to send them, not to start a worker.
      __resetKeyPermitsForTesting(() => r.state.now);
      r.start();
      expect(r.notices.at(-1)?.body).toContain('ask again with worker_message');
    } finally {
      setConversationMarkSaver(null);
      __resetConversationMarksForTesting();
    }
  });

  it('the fingerprint moves with every part of the request, and not with the white space around a text', () => {
    const base = { botId: BOT.botId, args: { titles: ['a'], prompt: 'b' }, items: [{ kind: 'key' as const, id: 'NPM_TOKEN' }], connectors: [mail] };
    const f = keyAskFingerprint(base);
    expect(keyAskFingerprint({ ...base, args: { titles: ['a'], prompt: ' b\n' } })).toBe(f);
    for (const other of [
      { ...base, botId: NEWS.botId }, { ...base, items: [] }, { ...base, args: { titles: ['a'], prompt: 'c' } }, { ...base, args: { titles: ['a'], prompt: 'b', files: [['x']] } },
      { ...base, connectors: [{ ...mail, id: 'con-00000002' }] }, { ...base, connectors: [{ ...mail, remote: { url: 'https://mail.dev/mcp', headers: { 'X-To': 'y' } } }] },
    ]) expect(keyAskFingerprint(other)).not.toBe(f);
  });
});
