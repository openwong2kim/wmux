// @vitest-environment jsdom
// A bot's request for an app: what the dialog says before Connect, that it
// follows main step by step, and that only what the owner left ticked is sent.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_BOT_BUDGETS, type BotProfile } from '../../../../shared/bot';
import { GOOGLE_CLIENT_SETUP, OWN_CLIENT_REDIRECT } from '../../../../shared/connectorServices';
import type { AppCardRequest, AppCardView, AppOffer } from '../../../../shared/connectApp';
import type { RoomCard } from '../../../../shared/room';
import { en } from '../../../i18n/locales/en';
import { useStore } from '../../../stores';
import { setFactoryBotPort, type FactoryBotRow } from '../factoryPorts';
import { OwnerRequestAnswers } from '../OwnerRequestAnswers';
import { ownerCardText } from '../roomFormat';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const words = en as Record<string, string>;
const t = (key: string, vars: Record<string, string | number> = {}) => {
  if (!(key in words)) throw new Error(`no words for ${key}`);
  return Object.entries(vars).reduce((s, [k, v]) => s.replaceAll(`{${k}}`, String(v)), words[key]);
};
const profile = (id: string, name: string): BotProfile => ({ version: 1, id, workspaceId: 'ws-1', role: 'lead', name, engine: { kind: 'claude-sdk' }, triggers: [], budget: DEFAULT_BOT_BUDGETS.lead, enabled: true, createdAt: 1, updatedAt: 1 });
const card: RoomCard = {
  version: 1, id: 'c-1', seq: 1, workspaceId: 'ws-1', threadId: 'general', kind: 'login_request', at: 1, actor: { kind: 'bot', workspaceId: 'ws-1', botId: 'bot-0000000a' },
  title: 'Connect Notes', body: 'to read **your** notes', refs: { label: 'app', appId: 'notes' }, state: 'open',
};
const APP = { id: 'notes', name: 'Notes' };
const OFFER: AppOffer = { id: 'app-1', botId: 'bot-0000000a', service: 'notes', connectorId: 'con-1', connector: 'notes', tools: [{ name: 'search', title: 'Search notes' }, { name: 'fetch' }], leftOut: 12, alsoFor: [] };

let host: HTMLDivElement;
let root: Root;
let view: AppCardView;
let sent: AppCardRequest[];
const looks = new Set<() => void>();
/** Something about the bots changed: every card looks again. */
const changed = () => looks.forEach((f) => f());
beforeEach(() => {
  vi.useFakeTimers();
  view = { bot: 'Ada', app: APP, phase: 'waiting' }; sent = [];
  setFactoryBotPort({ available: true, list: async () => [profile('bot-0000000a', 'Ada'), profile('bot-0000000b', 'Ben')].map((bot) => ({ bot, status: null }) as FactoryBotRow), subscribe: (f: () => void) => { looks.add(f); return () => { looks.delete(f); }; }, act: async () => ({ ok: true }) });
  vi.stubGlobal('electronAPI', { factory: { secrets: { appCard: async (req: AppCardRequest) => { sent.push(req); return { ok: true, view }; } } } });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); setFactoryBotPort(null as never); vi.unstubAllGlobals(); vi.useRealTimers(); });

const at = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const press = async (id: string) => { await act(async () => { at(id)!.click(); }); };
const goes = async (next: Partial<AppCardView>) => { view = { bot: 'Ada', app: APP, phase: 'waiting', ...next }; await act(async () => { await vi.advanceTimersByTimeAsync(1000); }); };
const open = async () => { await act(async () => { root.render(<OwnerRequestAnswers card={card} t={t} />); }); await press('app-request-open'); };
const dialog = () => at('app-request-dialog')?.textContent ?? '';
const acts = () => sent.map((s) => s.act).filter((a) => a !== 'state');

describe('a card for an app', () => {
  it('goes from Connect over the browser to the ticked tools, and gives what is left ticked', async () => {
    await open();
    expect(dialog()).toContain('Ada wants to use Notes');
    // The bot's words come first, marked as its own, as plain text.
    expect(dialog().indexOf(t('appRequest.why', { bot: 'Ada' }))).toBeLessThan(dialog().indexOf(t('appRequest.account', { app: 'Notes', bot: 'Ada' })));
    expect(dialog()).toContain('to read **your** notes');
    view = { bot: 'Ada', app: APP, phase: 'sign_in' };
    await press('app-request-connect');
    expect(at('app-request-step')?.textContent).toBe(t('appRequest.browser', { app: 'Notes' }));
    expect(at('app-request-cancel')).not.toBeNull();
    await goes({ phase: 'offer', offer: OFFER });
    const ticks = [...document.querySelectorAll('[data-app-tool]')];
    expect(ticks.map((x) => x.getAttribute('aria-checked'))).toEqual(['true', 'true']);
    expect(at('app-request-left-out')?.textContent).toBe('Tools left out because they may change things: 12.');
    expect(at('app-request-connection')?.textContent).toBe('Connection: notes');
    await act(async () => { (ticks[1] as HTMLElement).click(); });
    view = { bot: 'Ada', app: APP, phase: 'done' };
    await press('app-request-give');
    expect(sent.at(-1)).toEqual({ workspaceId: 'ws-1', cardId: 'c-1', act: 'give', offerId: 'app-1', tools: ['search'] });
    expect(at('app-request-dialog')).toBeNull();
    expect(acts()).toEqual(['connect', 'give']);
  });

  it('promises no workers where none can run', async () => {
    view = { bot: 'Ada', app: APP, phase: 'waiting', noWorkers: true };
    await open();
    expect(dialog()).toContain(t('appRequest.whatAlone', { app: 'Notes', bot: 'Ada' }));
    expect(dialog()).not.toContain('worker');
  });

  it('gives nothing with nothing ticked, and shows whose tools and rights they are', async () => {
    view = { bot: 'Ada', app: APP, phase: 'offer', offer: { ...OFFER, alsoFor: ['bot-0000000b'], mayChange: true, wider: ['admin'] } };
    await open();
    expect(dialog()).toContain('Also used by Ben.');
    expect(at('app-request-may-change')).not.toBeNull();
    expect(dialog()).toContain('admin');
    for (const x of document.querySelectorAll<HTMLElement>('[data-app-tool]')) await act(async () => { x.click(); });
    expect((at('app-request-give') as HTMLButtonElement).disabled).toBe(true);
    await goes({});
    view = { bot: 'Ada', app: APP, phase: 'offer', offer: { ...OFFER, fixed: true } };
    await press('app-request-not-now-dialog');
    expect(document.querySelector('[data-app-tool]')).toBeNull();
    expect((at('app-request-give') as HTMLButtonElement).disabled).toBe(false);
  });

  it('says before the press that an app needs a setup, and leads to the page for it', async () => {
    view = { bot: 'Ada', app: { ...APP, ownClient: true }, phase: 'waiting' };
    await open();
    expect(at('app-request-setup')).not.toBeNull();
    expect(at('app-request-connect')).toBeNull();
    await press('app-request-page');
    expect(useStore.getState()).toMatchObject({ appRoute: 'plugins', pluginsSelection: 'connectors' });
    expect(acts()).toEqual([]);
  });

  it('leads through the setup at Google with two values, sends them once and keeps no secret', async () => {
    const openExternal = vi.fn(async () => undefined);
    const writeText = vi.fn(async () => undefined);
    Object.assign((globalThis as unknown as { electronAPI: object }).electronAPI, { shell: { openExternal } });
    vi.stubGlobal('clipboardAPI', { writeText });
    const google = { ...APP, ownClient: true as const, guide: true as const };
    view = { bot: 'Ada', app: google, phase: 'waiting' };
    await open();
    expect(at('app-request-page')).toBeNull();
    expect(at('app-request-try')?.textContent).toBe('After the sign-in, wmux makes one reading call to Notes to see that it works, and keeps nothing of the answer.');
    await press('google-guide-open'); await press('google-guide-copy');
    expect(openExternal).toHaveBeenCalledWith(GOOGLE_CLIENT_SETUP);
    expect(writeText).toHaveBeenCalledWith(OWN_CLIENT_REDIRECT);
    const connect = () => at('app-request-connect') as HTMLButtonElement;
    expect(connect().disabled).toBe(true);
    const type = async (id: string, text: string) => act(async () => { const input = at(id) as HTMLInputElement; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text); input.dispatchEvent(new Event('input', { bubbles: true })); });
    await type('google-guide-id', '1-a.apps.googleusercontent.com'); await type('google-guide-secret', 'GOCSPX-12345678');
    expect(at('google-guide-secret')!.getAttribute('type')).toBe('password');
    // A slip in the ID is said here: nothing is sent, and the secret stays.
    await type('google-guide-id', '1-a.apps.googleusercontent');
    const before = sent.length;
    await press('app-request-connect');
    expect(sent).toHaveLength(before);
    expect(at('app-request-typo')).not.toBeNull();
    expect((at('google-guide-secret') as HTMLInputElement).value).toBe('GOCSPX-12345678');
    await type('google-guide-id', '1-a.apps.googleusercontent.com');
    view = { bot: 'Ada', app: google, phase: 'waiting', why: 'not_signed_in', client: {} };
    await press('app-request-connect');
    expect(sent.at(-1)).toMatchObject({ act: 'connect', clientId: '1-a.apps.googleusercontent.com', clientSecret: 'GOCSPX-12345678' });
    // Tried again with what main holds; the form opens empty of the secret.
    expect(at('google-guide')).toBeNull();
    await press('app-request-connect');
    expect(sent.at(-1)).toEqual({ workspaceId: 'ws-1', cardId: 'c-1', act: 'connect' });
    await press('app-request-other-values');
    expect((at('google-guide-secret') as HTMLInputElement).value).toBe('');
    // The next Google app: no setup, and whose client it is.
    await goes({ app: google, client: { from: 'gmail' } });
    view = { bot: 'Ada', app: google, phase: 'waiting', client: { from: 'gmail' } };
  });

  it('empties the form also when another look at the card overtakes the answer, and says a refusal first', async () => {
    const google = { ...APP, ownClient: true as const, guide: true as const };
    view = { bot: 'Ada', app: google, phase: 'waiting' };
    await open();
    const type = async (id: string, text: string) => act(async () => { const input = at(id) as HTMLInputElement; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text); input.dispatchEvent(new Event('input', { bubbles: true })); });
    await type('google-guide-id', '1-a.apps.googleusercontent.com'); await type('google-guide-secret', 'GOCSPX-12345678');
    view = { bot: 'Ada', app: google, phase: 'waiting', why: 'client_refused', client: {}, signedIn: true };
    // Two at once: the first answer is dropped (useAppCard).
    await act(async () => { (at('app-request-connect') as HTMLButtonElement).click(); changed(); });
    // Try again uses what main holds: nothing to paste, and nothing beside the way on.
    expect(at('google-guide')).toBeNull();
    expect((at('app-request-connect') as HTMLButtonElement).disabled).toBe(false);
    for (const id of ['app-request-try', 'app-request-kept', 'app-request-setup']) expect(at(id)).toBeNull();
    expect(dialog()).not.toContain('to read **your** notes');
    await press('app-request-connect');
    expect(sent.at(-1)).toEqual({ workspaceId: 'ws-1', cardId: 'c-1', act: 'connect' });
    await press('app-request-other-values');
    expect((at('google-guide-secret') as HTMLInputElement).value).toBe('');
    expect(dialog().indexOf('does not let wmux read')).toBeLessThan(dialog().indexOf('Authorized redirect URIs'));
    // A secret pasted into the readable field does not stay there.
    await type('google-guide-id', 'GOCSPX-12345678');
    expect((at('google-guide-id') as HTMLInputElement).value).toBe('');
    expect(at('google-guide-swapped')).not.toBeNull();
  });

  it('names the connection whose Google client is used again', async () => {
    view = { bot: 'Ada', app: { ...APP, ownClient: true, guide: true }, phase: 'waiting', client: { from: 'gmail' } };
    await open();
    expect(at('google-guide')).toBeNull();
    expect(at('app-request-client')?.textContent).toBe('Uses the Google client you made for gmail.');
    // It may be gone at Google by now.
    await press('app-request-other-values');
    expect(at('google-guide')).not.toBeNull();
  });

  it('shows the addresses wmux does not know before the browser opens', async () => {
    view = { bot: 'Ada', app: APP, phase: 'confirm', consent: { id: 'x1', resource: 'https://notes.example/mcp', issuer: 'https://login.example', authorizationOrigin: 'https://auth.example' } };
    await open();
    for (const a of ['https://notes.example/mcp', 'https://login.example', 'https://auth.example']) expect(dialog()).toContain(a);
    await press('app-request-approve');
    expect(sent.at(-1)).toMatchObject({ act: 'approve', consentId: 'x1' });
  });

  it.each(['platform', 'unknown_app', 'own_client', 'review', 'has_it', 'busy', 'unavailable', 'canceled', 'not_signed_in', 'no_list', 'no_tools', 'no_offer', 'changed', 'bad_tools', 'locked', 'bad_client'] as const)('has words for an end without a connection: %s', async (why) => {
    view = { bot: 'Ada', app: APP, phase: 'waiting', why, kept: true, signedIn: true };
    await open();
    expect(at('app-request-why')?.textContent).toBe(t(`appRequest.why.${why}`, { app: 'Notes', bot: 'Ada' }));
    expect(at('app-request-kept')).not.toBeNull();
    expect(dialog()).toContain(t('appRequest.accountThere', { app: 'Notes', bot: 'Ada' }));
  });

  it('words the card itself in the reader\'s language, and leaves the bot\'s reason alone', () => {
    expect(ownerCardText(card, [], undefined, (k, v) => `${k} ${v?.app}`)).toEqual({ title: 'appRequest.card Notes', body: 'to read **your** notes' });
    expect(ownerCardText({ ...card, title: 'Log in to example.com' }, [], undefined, (k) => k).title).toBe('Log in to example.com');
  });

  it('Not now answers from the card itself', async () => {
    await act(async () => { root.render(<OwnerRequestAnswers card={card} t={t} />); });
    view = { bot: 'Ada', app: APP, phase: 'done' };
    await press('app-request-not-now');
    expect(acts()).toEqual(['decline']);
    expect(host.querySelector('[data-card-answers]')).toBeNull();
  });
});
