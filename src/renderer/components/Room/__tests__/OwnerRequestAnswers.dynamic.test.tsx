// @vitest-environment jsdom
// A bot's key request answered by the owner: the card's Enter key opens a
// dialog naming the bot and the exact env name, the bot's words as plain
// text; the value goes to main once and is not kept or echoed. Settings ›
// Bots lists names and use, never values.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFactoryBotPort, type FactoryBotPort, type FactoryBotRow } from '../factoryPorts';
import { setBotSecretPort, type BotSecretPort, type SecretDeclineResult } from '../botSecrets';
import { OwnerRequestAnswers, isOwnerRequestCard } from '../OwnerRequestAnswers';
import type { ConnectorView } from '../../../../shared/botConnector';
import type { BotConnectorPort } from '../botConnectors';
import { BotSecretsSection } from '../../Settings/BotSecretsSection';
import { awaitsApproval } from '../../Bots/botsModel';
import type { RoomCard } from '../../../../shared/room';
import type { BotProfile } from '../../../../shared/bot';
import { DEFAULT_BOT_BUDGETS } from '../../../../shared/bot';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const VALUE = 'npm_RendererSideValue0123';
const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key}:${JSON.stringify(vars)}` : key);

const bot: BotProfile = {
  version: 1, id: 'bot-0000000a', workspaceId: 'ws-1', role: 'lead', name: 'Wmux Dev', engine: { kind: 'claude-sdk' }, triggers: [],
  budget: DEFAULT_BOT_BUDGETS.lead, enabled: true, createdAt: 1, updatedAt: 1,
};
const listeners = new Set<() => void>();
/** What main sends when bots, keys or connections change. */
const pushBotEvent = () => { for (const fn of [...listeners]) fn(); };
const botPort: FactoryBotPort = {
  available: true,
  list: async () => [{ bot, status: null } as FactoryBotRow],
  subscribe: (fn) => { const one = fn as () => void; listeners.add(one); return () => listeners.delete(one); },
  act: async () => ({ ok: true }),
};

const card: RoomCard = {
  version: 1, id: 'c-1', seq: 1, workspaceId: 'ws-1', threadId: 'general', kind: 'secret_request', at: 1,
  actor: { kind: 'bot', workspaceId: 'ws-1', botId: bot.id },
  title: 'npm publish token',
  body: 'to publish **v2** <img src=x onerror=alert(1)>',
  refs: { secretName: 'NPM_TOKEN' },
  state: 'open',
};

let container: HTMLDivElement;
let root: Root;
let sent: unknown[];
let replies: unknown[];
let declined: unknown[];
let allowed: unknown[];
let ruled: unknown[];
let declineAnswer: SecretDeclineResult;

const secretPort: BotSecretPort = {
  available: true,
  list: async () => {
    const r = { ok: true as const, secrets: [{ name: 'NPM_TOKEN', createdAt: 1, updatedAt: 1, usable: true, lastUsed: { botId: bot.id, at: 1 } }] };
    replies.push(r);
    return r;
  },
  set: async (req) => {
    sent.push(req);
    const r = { ok: true as const, entry: { name: req.name, createdAt: 1, updatedAt: 1 } };
    replies.push(r);
    return r;
  },
  state: async (name) => ({ ok: true, stored: name === 'NPM_TOKEN', connection: false }),
  decline: async (req) => { declined.push(req); return declineAnswer; },
  allow: async (req) => { allowed.push(req); return { ok: true }; },
  rule: async (req) => { ruled.push(req); return { ok: true, entry: { name: req.name, createdAt: 1, updatedAt: 1 } }; },
  lock: async () => ({ ok: true, saved: true }),
  stopHolders: async () => ({ ok: true, stopped: 0, left: 0 }),
  delete: async () => ({ ok: true }),
  login: async () => ({ ok: true as const, service: 'github' as const, signedIn: false }),
};

beforeEach(() => {
  sent = [];
  declined = [];
  allowed = [];
  ruled = [];
  declineAnswer = { ok: true };
  replies = [];
  setFactoryBotPort(botPort);
  setBotSecretPort(secretPort);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  setFactoryBotPort(null);
  setBotSecretPort(null);
});

/** As long as Allow waits (steadyPress.ts). */
const steady = () => vi.waitFor(async () => { await flush(); expect((container.querySelector('[data-testid="secret-request-allow"]') as HTMLButtonElement).disabled).toBe(false); }, { timeout: 10_000 });
async function flush(): Promise<void> {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

function setInput(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('OwnerRequestAnswers', () => {
  it('an open request waits on the owner; an answered one shows nothing', () => {
    expect(isOwnerRequestCard(card)).toBe(true);
    expect(awaitsApproval(card, new Set())).toBe(true);
    expect(isOwnerRequestCard({ ...card, state: 'resolved' })).toBe(false);
    act(() => root.render(<OwnerRequestAnswers card={{ ...card, state: 'resolved' }} t={t} />));
    expect(container.innerHTML).toBe('');
  });

  it('I don\'t have this key: offered only while the key is not stored, on the card and in the dialog; a refusal is shown', async () => {
    const q = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement | null;
    // Stored already (secretPort lists it): not offered.
    act(() => root.render(<OwnerRequestAnswers card={card} t={t} />));
    await flush();
    expect(q('secret-request-decline')).toBeNull();
    const other: RoomCard = { ...card, id: 'c-2', refs: { secretName: 'GH_TOKEN' } };
    declineAnswer = { ok: false, code: 'not_saved', message: 'could not close' };
    act(() => root.render(<OwnerRequestAnswers key="c-2" card={other} t={t} />));
    await flush();
    await act(async () => { q('secret-request-decline')!.click(); });
    expect(declined).toEqual([{ workspaceId: 'ws-1', cardId: 'c-2' }]);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('could not close');
    declineAnswer = { ok: true };
    await act(async () => { q('secret-request-enter')!.click(); });
    await act(async () => { q('secret-request-decline-dialog')!.click(); });
    expect(declined).toHaveLength(2);
    expect(q('secret-request-dialog')).toBeNull();
    expect(sent).toEqual([]);
  });

  it('a connection\'s key is entered in its connection: no Enter key, the card says where', async () => {
    setBotSecretPort({ ...secretPort, state: async () => ({ ok: true, stored: true, connection: true }) });
    act(() => root.render(<OwnerRequestAnswers card={card} t={t} />));
    await flush();
    expect(container.querySelector('[data-testid="secret-request-connection"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="secret-request-enter"]')).toBeNull();
    expect(container.querySelector('[data-testid="secret-request-decline"]')?.textContent).toBe('botSecret.closeRequest');
  });

  it('a key stored for another bot: Allow this bot or Don\'t allow, asked for the card\'s own bot, and nothing to type', async () => {
    const asked: unknown[] = [];
    setBotSecretPort({ ...secretPort, state: async (name, botId) => { asked.push([name, botId]); return { ok: true, stored: true, connection: false, notAllowed: true }; } });
    act(() => root.render(<OwnerRequestAnswers card={card} t={t} />));
    await flush();
    const button = (id: string) => container.querySelector(`[data-testid="secret-request-${id}"]`) as HTMLButtonElement;
    expect(asked[0]).toEqual([card.refs?.secretName, bot.id]);
    expect(button('enter')).toBeNull();
    expect(button('not-allowed').textContent).toBe('botSecret.notAllowed');
    expect(button('decline').textContent).toBe('botSecret.dontAllow');
    expect(button('allow').disabled).toBe(true);
    await steady();
    await act(async () => button('allow').click());
    await act(async () => button('decline').click());
    const at = { workspaceId: card.workspaceId, cardId: card.id };
    expect([allowed, declined, sent]).toEqual([[at], [at], []]);
  });

  it('allowed, but the card could not close: Allow stays to try again, with no Don\'t allow and nothing to type', async () => {
    let changed: () => void = () => undefined;
    let notAllowed = true;
    let answer: SecretDeclineResult = { ok: false, code: 'not_saved', message: 'try again' };
    setFactoryBotPort({ ...botPort, subscribe: (cb: () => void) => { changed = cb; return () => undefined; } } as never);
    setBotSecretPort({ ...secretPort, state: async () => ({ ok: true, stored: true, connection: false, ...(notAllowed ? { notAllowed: true as const } : {}) }), allow: async (req) => { allowed.push(req); notAllowed = false; return answer; } });
    act(() => root.render(<OwnerRequestAnswers card={card} t={t} />));
    await flush();
    const button = (id: string) => container.querySelector(`[data-testid="secret-request-${id}"]`) as HTMLButtonElement | null;
    await steady();
    await act(async () => button('allow')!.click());
    await act(async () => changed());
    await flush();
    expect(['enter', 'decline', 'not-allowed'].map(button)).toEqual([null, null, null]);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('try again');
    answer = { ok: true };
    await act(async () => button('allow')!.click());
    expect(allowed).toHaveLength(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('Enter key → dialog with the bot and env name, the bot\'s words as plain text; the value is sent once and cleared', async () => {
    act(() => root.render(<OwnerRequestAnswers card={card} t={t} />));
    await act(async () => {
      (container.querySelector('[data-testid="secret-request-enter"]') as HTMLButtonElement).click();
    });
    await flush();
    const dialog = document.querySelector('[data-testid="secret-request-dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain('Wmux Dev');
    expect(dialog.textContent).toContain('NPM_TOKEN');
    // Plain text: no markup is made from the bot's words.
    expect(dialog.textContent).toContain('to publish **v2** <img src=x onerror=alert(1)>');
    expect(dialog.querySelector('img')).toBeNull();
    expect(dialog.querySelector('strong')).toBeNull();
    const input = dialog.querySelector('[data-testid="secret-request-value"]') as HTMLInputElement;
    expect(input.type).toBe('password');
    const save = dialog.querySelector('[data-testid="secret-request-save"]') as HTMLButtonElement;
    act(() => setInput(input, 'short'));
    expect(save.disabled).toBe(true);
    act(() => setInput(input, VALUE));
    expect(save.disabled).toBe(false);
    await act(async () => { save.click(); });
    await flush();
    expect(sent).toEqual([{ name: 'NPM_TOKEN', value: VALUE, workspaceId: 'ws-1', cardId: 'c-1' }]);
    // The dialog is gone and nothing on the page or in main's answers holds it.
    expect(document.querySelector('[data-testid="secret-request-dialog"]')).toBeNull();
    expect(document.body.innerHTML).not.toContain(VALUE);
    expect(JSON.stringify(replies)).not.toContain(VALUE);
  });

  it('Settings › Bots lists names and use, never a value', async () => {
    act(() => root.render(<BotSecretsSection t={t} port={secretPort} now={2} />));
    await flush();
    const row = container.querySelector('[data-factory-key="NPM_TOKEN"]') as HTMLElement;
    expect(row.textContent).toContain('NPM_TOKEN');
    expect(row.textContent).toContain('Wmux Dev');
    expect(container.innerHTML).not.toContain(VALUE);
    // Its Delete button is named for the key it deletes.
    const del = container.querySelector('[data-testid="factory-key-delete-NPM_TOKEN"]') as HTMLButtonElement;
    expect(del.getAttribute('aria-label')).toBe('settings.factory.keyDeleteNamed:{"name":"NPM_TOKEN"}');
    expect(container.querySelector('[data-testid="factory-key-open-NPM_TOKEN"]')).toBeNull();
  });

  it('Settings › Bots says which key file has lost its line breaks', async () => {
    const secrets = [{ name: 'NPM_TOKEN', createdAt: 1, updatedAt: 1, usable: true, cut: true as const }, { name: 'GH_TOKEN', createdAt: 1, updatedAt: 1, usable: true }];
    act(() => root.render(<BotSecretsSection t={t} port={{ ...secretPort, list: async () => ({ ok: true as const, secrets }) }} now={2} />));
    await flush();
    expect(container.querySelector('[data-testid="factory-key-cut-NPM_TOKEN"]')?.textContent).toBe('botSecret.keyCut');
    expect(container.querySelector('[data-testid="factory-key-cut-GH_TOKEN"]')).toBeNull();
  });

  it('Settings › Bots: Enter again opens the same dialog with what the key is and where it is used, and replaces the value', async () => {
    const row = { name: 'NPM_TOKEN', label: 'The key of the package registry', createdAt: 1, updatedAt: 1, usable: true, bots: [bot.id], lastUsed: { botId: bot.id, at: 1 } };
    act(() => root.render(<BotSecretsSection t={t} port={{ ...secretPort, list: async () => ({ ok: true as const, secrets: [row] }) }} now={2} />));
    await flush();
    act(() => (container.querySelector('[data-testid="factory-key-again-NPM_TOKEN"]') as HTMLButtonElement).click());
    const dialog = document.querySelector('[data-testid="secret-request-dialog"]') as HTMLElement;
    for (const part of ['settings.factory.keyAgainTitle', 'The key of the package registry', 'NPM_TOKEN', 'settings.factory.keyUsed', 'settings.factory.keyBots', 'Wmux Dev']) expect(dialog.textContent).toContain(part);
    // Nobody asked for it: there is no request to decline.
    expect(dialog.querySelector('[data-testid="secret-request-decline-dialog"]')).toBeNull();
    act(() => setInput(dialog.querySelector('[data-testid="secret-request-value"]') as HTMLInputElement, VALUE));
    await act(async () => { (dialog.querySelector('[data-testid="secret-request-save"]') as HTMLButtonElement).click(); });
    await flush();
    expect(sent).toEqual([{ name: 'NPM_TOKEN', value: VALUE }]);
    expect(document.querySelector('[data-testid="secret-request-dialog"]')).toBeNull();
  });

  it('Settings › Bots: Enter again on a connection\'s key opens the connection at that key\'s field', async () => {
    const key = (name: string) => ({ name, createdAt: 1, updatedAt: 1, usable: true, connectorId: 'con-00000001' });
    const connection = { version: 1, id: 'con-00000001', name: 'gh', transport: 'stdio', stdio: { command: '/usr/bin/true', args: [], env: {} }, secrets: [{ secret: 'GH_A_TOKEN', as: 'env' }, { secret: 'GH_B_TOKEN', as: 'env' }], tools: { mode: 'all', blocked: [] }, scope: { kind: 'all' }, offFor: [], enabled: true, createdAt: 1, updatedAt: 1, missingKeys: [] } as unknown as ConnectorView;
    let listed = [connection];
    const saves: Array<{ keyValues?: unknown; done: (r: unknown) => void }> = [];
    const connectorPort = { available: true, list: async () => ({ ok: true, connectors: listed }), save: (req: { keyValues?: unknown }) => new Promise((done) => saves.push({ keyValues: req.keyValues, done })) } as unknown as BotConnectorPort;
    act(() => root.render(<BotSecretsSection t={t} connectorPort={connectorPort} port={{ ...secretPort, list: async () => ({ ok: true as const, secrets: [key('GH_A_TOKEN'), key('GH_B_TOKEN'), key('GONE_TOKEN')] }) }} now={2} />));
    await flush();
    // One whose connection is gone has nowhere to be entered.
    expect(container.querySelector('[data-testid="factory-key-again-GONE_TOKEN"]')).toBeNull();
    act(() => (container.querySelector('[data-testid="factory-key-again-GH_B_TOKEN"]') as HTMLButtonElement).click());
    await flush();
    expect(document.querySelector('[data-testid="connection-dialog"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="connection-key-value-0"]')).toBeNull();
    const field = () => document.querySelector('[data-testid="connection-key-value-1"]') as HTMLInputElement;
    expect(document.activeElement).toBe(field());
    const save = () => document.querySelector('[data-testid="connection-save"]') as HTMLButtonElement;
    // Without the key there is nothing to save: the old one would stay.
    expect(save().disabled).toBe(true);
    act(() => setInput(field(), VALUE));
    await act(async () => { save().click(); });
    expect(saves[0].keyValues).toEqual({ GH_B_TOKEN: VALUE });
    await act(async () => { saves[0].done({ ok: false, code: 'command', message: 'not found on PATH' }); });
    expect([field().value, save().disabled]).toEqual(['', true]);
    expect(document.querySelector('[data-connection-key-left]')).not.toBeNull();
    // The dialog stays what it is when the list changes under it.
    act(() => setInput(field(), VALUE));
    await act(async () => { save().click(); });
    listed = [];
    act(() => pushBotEvent());
    await flush();
    expect(document.querySelector('[data-testid="connection-dialog"]')).not.toBeNull();
    // Closed while it saves, it does not close the one opened since.
    listed = [connection];
    act(() => pushBotEvent());
    await flush();
    act(() => (document.querySelector('[data-testid="connection-dialog"] [aria-label="botSecret.close"]') as HTMLButtonElement).click());
    expect(document.querySelector('[data-testid="connection-dialog"]')).toBeNull();
    act(() => (container.querySelector('[data-testid="factory-key-again-GH_A_TOKEN"]') as HTMLButtonElement).click());
    await act(async () => { saves[1].done({ ok: true }); });
    await flush();
    expect(document.querySelector('[data-testid="connection-key-value-0"]')).not.toBeNull();
  });

  it('Settings › Bots says which bots a key is for, and one click opens it to every bot', async () => {
    const own = { ...secretPort, list: async () => ({ ok: true as const, secrets: [{ name: 'NPM_TOKEN', createdAt: 1, updatedAt: 1, usable: true, bots: [bot.id] }] }) };
    act(() => root.render(<BotSecretsSection t={t} port={own} now={2} />));
    await flush();
    expect(container.querySelector('[data-testid="factory-key-bots-NPM_TOKEN"]')?.textContent).toContain('Wmux Dev');
    await act(async () => (container.querySelector('[data-testid="factory-key-open-NPM_TOKEN"]') as HTMLButtonElement).click());
    expect(ruled).toEqual([{ name: 'NPM_TOKEN', bots: null }]);
  });

  it('Settings › Bots turns "Ask me before each use" on for one key, and says what it does not cover', async () => {
    act(() => root.render(<BotSecretsSection t={t} port={secretPort} now={2} />));
    await flush();
    const ask = container.querySelector('[data-testid="factory-key-ask-NPM_TOKEN"]') as HTMLButtonElement;
    expect([ask.getAttribute('aria-checked'), ask.getAttribute('aria-label')]).toEqual(['false', 'settings.factory.keyAskNamed:{"name":"NPM_TOKEN"}']);
    expect(container.textContent).toContain('settings.factory.keyAskNote');
    await act(async () => ask.click());
    expect(ruled).toEqual([{ name: 'NPM_TOKEN', ask: true }]);
  });

  it('the lock switch waits for the first read, and a failed one says so instead of showing the keys as unlocked', async () => {
    let answer: (r: Awaited<ReturnType<BotSecretPort['list']>>) => void = () => undefined;
    const port = (list: BotSecretPort['list']): BotSecretPort => ({ ...secretPort, list });
    const lock = () => container.querySelector('[data-testid="factory-keys-lock"]') as HTMLButtonElement;
    act(() => root.render(<BotSecretsSection key="slow" t={t} port={port(() => new Promise((resolve) => { answer = resolve; }))} now={2} />));
    expect(lock().disabled).toBe(true);
    // What the lock does not cover is said before it is used.
    expect(container.textContent).toContain('settings.factory.keysLockScope');
    await act(async () => answer({ ok: true, secrets: [], locked: { at: 1, saved: true, holders: 0 } }));
    expect([lock().disabled, lock().getAttribute('aria-checked')]).toEqual([false, 'true']);
    const failing = port(async () => { throw new Error('closed'); });
    act(() => root.render(<BotSecretsSection key="failed" t={t} port={failing} now={2} />));
    await flush();
    expect(lock().disabled).toBe(true);
    expect(container.textContent).toContain('settings.factory.keysLockUnread');
  });

  it('Lock all keys is one switch, there with no key stored too; locked, it says how many workers hold a key and what Stop did', async () => {
    let locked: { at: number; saved: boolean; holders: number } | undefined;
    const asked: boolean[] = [];
    const port: BotSecretPort = {
      ...secretPort,
      list: async () => ({ ok: true, secrets: [], ...(locked ? { locked } : {}) }),
      lock: async (on) => { asked.push(on); locked = on ? { at: 1, saved: false, holders: 3 } : undefined; return { ok: true, saved: false }; },
      stopHolders: async () => { locked = { at: 1, saved: false, holders: 1 }; return { ok: true, stopped: 2, left: 1 }; },
    };
    act(() => root.render(<BotSecretsSection t={t} port={port} now={2} />));
    await flush();
    const click = (id: string) => act(async () => (container.querySelector(`[data-testid="${id}"]`) as HTMLElement).click());
    expect(container.querySelector('[data-testid="factory-keys-holders"]')).toBeNull();
    await click('factory-keys-lock');
    await flush();
    expect(container.textContent).toContain('settings.factory.keysLockScope');
    expect(container.textContent).toContain('settings.factory.keysLockUnsaved');
    expect(container.querySelector('[data-testid="factory-keys-holders"]')?.textContent).toContain('settings.factory.keysHeld:{"count":3}');
    await click('factory-keys-stop');
    await click('factory-keys-stop-confirm');
    await flush();
    expect(container.querySelector('[data-testid="factory-keys-stopped"]')?.textContent).toBe('settings.factory.keysStoppedSome:{"stopped":2,"left":1}');
    // Asking, then unlocked and locked again: it does not ask by itself.
    await click('factory-keys-stop');
    await click('factory-keys-lock');
    await flush();
    await click('factory-keys-lock');
    await flush();
    expect(container.querySelector('[data-testid="factory-keys-stop-confirm"]')).toBeNull();
    await click('factory-keys-lock');
    await flush();
    expect(asked).toEqual([true, false, true, false]);
    expect(container.querySelector('[data-testid="factory-keys-stopped"]')).toBeNull();
  });
});
