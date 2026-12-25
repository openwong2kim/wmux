// @vitest-environment jsdom
// @wmux-lane unit
// A connection tick on a bot's settings page: a tick that gives the bot a
// connection which reaches anything asks first, with what it reaches; Cancel
// and Escape change nothing; an untick, or a connection with no tool picked,
// acts at once.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadLocale, t } from '../../../i18n';
import { en } from '../../../i18n/locales/en';
import { ko } from '../../../i18n/locales/ko';
import { pl } from '../../../i18n/locales/pl';
import { zh } from '../../../i18n/locales/zh';
import { CONNECTOR_PRESETS } from '../../../../shared/botConnectorPresets';
import type { ConnectorView } from '../../../../shared/botConnector';
import type { BotRoutine } from '../../../../shared/botRoutine';
import { CONNECTOR_SERVICES } from '../../../../shared/connectorServices';
import { setFactoryBotPort, type FactoryBotPort, type FactoryBotRow } from '../../Room/factoryPorts';
import type { BotConnectorPort } from '../../Room/botConnectors';
import { BotConnections } from '../BotConnections';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BOT = 'bot-0000000a';
const row = { bot: { id: BOT, name: 'Reviewer' } } as unknown as FactoryBotRow;

function view(id: string, over: Partial<ConnectorView>): ConnectorView {
  const gh = structuredClone(CONNECTOR_PRESETS[0].draft);
  return { ...gh, id, name: `c${id.slice(-1)}`, offFor: [], missingKeys: [], createdAt: 1, updatedAt: 1, ...over } as ConnectorView;
}
// An every-bot GitHub preset switched off for this bot (medium), the same
// with its writes unblocked (high), and a picked one with no tool chosen.
const medium = view('con-0000000a', { offFor: [BOT] });
const high = view('con-0000000b', { offFor: [BOT], tools: { mode: 'all', blocked: [] } });
const none = view('con-0000000c', { scope: { kind: 'bots', botIds: [] }, tools: { mode: 'listed', allowed: [] } });

let host: HTMLDivElement;
let root: Root;
let port: BotConnectorPort & { setOffForBot: ReturnType<typeof vi.fn>; save: ReturnType<typeof vi.fn> };

beforeAll(() => loadLocale('ko'));
beforeEach(() => {
  setFactoryBotPort({ available: false, subscribe: () => () => undefined } as unknown as FactoryBotPort);
  port = {
    available: true,
    list: async () => ({ ok: true as const, connectors: [medium, high, none] }),
    save: vi.fn(async () => ({ ok: true as const, connector: medium })),
    remove: vi.fn(),
    setOffForBot: vi.fn(async () => ({ ok: true as const, connector: medium })),
    setEnabled: vi.fn(),
  } as never;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function render() {
  await act(async () => root.render(<BotConnections row={row} t={t} port={port} />));
}
const box = (name: string) => host.querySelector(`[data-testid="bot-connection-on-${name}"]`) as HTMLElement;
const dialog = () => document.querySelector('[data-testid="bot-reach-confirm"]');

describe('the reach confirm on a connection tick', () => {
  it('asks before a tick that reaches anything, and Cancel changes nothing', async () => {
    await render();
    await act(async () => box('ca').click());
    expect(dialog()).not.toBeNull();
    expect(port.setOffForBot).not.toHaveBeenCalled();
    const rows = [...document.querySelectorAll('[data-testid="bot-reach-rows"] li')].map((li) => li.getAttribute('data-reach'));
    expect(rows).toEqual(['network', 'key', 'tools', 'every-bot']);
    expect(document.querySelector('[data-testid="bot-reach-advice"]')).toBeNull();
    await act(async () => (document.querySelector('[data-testid="bot-reach-cancel"]') as HTMLElement).click());
    expect(dialog()).toBeNull();
    expect(port.setOffForBot).not.toHaveBeenCalled();
  });

  it('turns it on only from the confirm, through the same port action as before', async () => {
    await render();
    await act(async () => box('ca').click());
    await act(async () => (document.querySelector('[data-testid="bot-reach-confirm-on"]') as HTMLElement).click());
    expect(port.setOffForBot).toHaveBeenCalledWith({ id: medium.id, botId: BOT, off: false });
    expect(dialog()).toBeNull();
  });

  it('Escape answers Cancel', async () => {
    await render();
    await act(async () => box('ca').click());
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(dialog()).toBeNull();
    expect(port.setOffForBot).not.toHaveBeenCalled();
  });

  it('says a far-reaching connection reaches far, with what to narrow and a way to edit it', async () => {
    await render();
    await act(async () => box('cb').click());
    expect(document.querySelector('[data-testid="bot-reach-confirm"]')?.textContent).toContain(t('botReach.reachesFar'));
    const fixes = [...document.querySelectorAll('[data-testid="bot-reach-advice"] li')].map((li) => li.getAttribute('data-fix'));
    expect(fixes).toEqual(['pick-tools', 'restore-blocked-writes', 'only-this-bot']);
    expect(document.querySelector('[data-testid="bot-reach-edit"]')).not.toBeNull();
  });

  it('starts on Cancel, and Edit connection closes the confirm without turning anything on', async () => {
    await render();
    await act(async () => box('cb').click());
    expect(document.activeElement?.getAttribute('data-testid')).toBe('bot-reach-cancel');
    await act(async () => (document.querySelector('[data-testid="bot-reach-edit"]') as HTMLElement).click());
    expect(dialog()).toBeNull();
    expect(port.setOffForBot).not.toHaveBeenCalled();
    expect(port.save).not.toHaveBeenCalled();
  });

  it('acts at once on a connection with no tool picked', async () => {
    await render();
    await act(async () => box('cc').click());
    expect(dialog()).toBeNull();
    expect(port.save).toHaveBeenCalledTimes(1);
  });

  it('keeps the dialog open with the reason when Turn on is refused', async () => {
    port.setOffForBot.mockResolvedValueOnce({ ok: false, code: 'invalid', message: 'refused by main' });
    await render();
    await act(async () => box('ca').click());
    await act(async () => (document.querySelector('[data-testid="bot-reach-confirm-on"]') as HTMLElement).click());
    expect(dialog()).not.toBeNull();
    expect(document.querySelector('[data-testid="bot-reach-refused"]')?.textContent).toBe('refused by main');
  });

  it('has its words, with the same placeholders, in en, ko, pl and zh', () => {
    const holes = (v: string) => [...v.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
    const keys = Object.keys(en).filter((k) => k.startsWith('botReach.'));
    expect(keys.length).toBeGreaterThan(10);
    for (const [loc, dict] of Object.entries({ ko, pl, zh }) as [string, Record<string, string>][]) {
      for (const k of keys) {
        expect(dict[k], `${loc} ${k}`).toBeTruthy();
        expect(holes(dict[k]), `${loc} ${k}`).toBe(holes((en as Record<string, string>)[k]));
      }
    }
  });
});

describe('what a bot reads in an app itself', () => {
  const gmail = CONNECTOR_SERVICES.find((s) => s.id === 'gmail')!;
  const mail = view('con-0000000d', { name: 'Mail', transport: 'http', secrets: [], remote: { url: gmail.url, headers: {} }, tools: { mode: 'listed', allowed: ['search_threads'] }, scope: { kind: 'bots', botIds: [BOT] } });
  const routine = (id: string, over: Partial<BotRoutine> = {}): BotRoutine => ({ id, botId: BOT, workspaceId: 'ws-1', title: `T-${id}`, prompt: 'x', schedule: { kind: 'daily', hour: 7, minute: 0 }, apps: ['gmail'], state: 'active', createdAt: 1, updatedAt: 1, ...over }) as BotRoutine;
  let electronAPI: unknown;
  const asked = vi.fn();
  const said = () => host.querySelector('[data-testid="bot-connection-off-confirm-row"]')?.textContent ?? null;
  const again = () => { act(() => root.unmount()); root = createRoot(host); };
  const show = async (over: { engine?: unknown; platform?: string; routines?: BotRoutine[] | 'unreadable'; reads?: Record<string, number | undefined>; more?: ConnectorView[] } = {}) => {
    electronAPI = (window as unknown as { electronAPI?: unknown }).electronAPI;
    asked.mockImplementation(async () => ({ ok: true, apps: Object.entries(over.reads ?? { [mail.id]: undefined }).map(([connectorId, last]) => ({ connectorId, last })) }));
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      platform: over.platform ?? 'darwin',
      factory: { appReads: asked, listRoutines: async () => { if (over.routines === 'unreadable') throw new Error('x'); return over.routines ?? []; }, listBots: async () => ({ bots: [] }), onEvent: () => () => undefined },
    };
    port.list = async () => ({ ok: true as const, connectors: [mail, ...(over.more ?? [])] });
    const mine = { bot: { id: BOT, name: 'Reviewer', engine: over.engine ?? { kind: 'claude-sdk' } } } as unknown as FactoryBotRow;
    await act(async () => root.render(<BotConnections row={mine} t={t} port={port} />));
    await act(async () => undefined);
  };
  afterEach(() => { (window as unknown as { electronAPI?: unknown }).electronAPI = electronAPI; });
  const line = () => host.querySelector('[data-bot-connection-reads]')?.textContent ?? null;

  it('says when, and names the routines that read it', async () => {
    await show();
    expect(line()).toBe('Reads when you ask');
    const at = new Date(); at.setHours(7, 0, 0, 0);
    act(() => root.unmount());
    root = createRoot(host);
    await show({ reads: { [mail.id]: at.getTime() }, routines: [routine('r-1'), routine('r-2', { state: 'paused' }), routine('r-3', { apps: ['notion'] }), routine('r-4', { botId: 'bot-0000000b' })] });
    expect(line()).toMatch(/^Reads when you ask · Routine: T-r-1 · Last read: .*7:00/);
  });

  it('says nothing where the bot cannot look things up itself', async () => {
    await show({ engine: { kind: 'acp' } });
    expect(line()).toBeNull();
    act(() => root.unmount());
    root = createRoot(host);
    await show({ platform: 'win32' });
    expect(line()).toBeNull();
    act(() => root.unmount());
    root = createRoot(host);
    // Off for the bot, with a key, or with no tool ticked.
    mail.scope = { kind: 'bots', botIds: [] };
    await show({ more: [{ ...mail, id: 'con-0000000e', name: 'Keyed', secrets: [{ secret: 'K', as: 'env' }], scope: { kind: 'bots', botIds: [BOT] } }] });
    mail.scope = { kind: 'bots', botIds: [BOT] };
    expect(line()).toBeNull();
  });

  it('says it of the connection that is read, and of routines that come back by themselves', async () => {
    const home = { ...mail, id: 'con-0000000f', name: 'Home mail' };
    await show({ more: [home], reads: { [home.id]: undefined }, routines: [routine('r-1', { state: 'paused', paused: { reason: 'park', at: 1 } }), routine('r-2', { state: 'paused', paused: { reason: 'owner', at: 1 } as never })] });
    expect(host.querySelectorAll('[data-bot-connection-reads]')).toHaveLength(1);
    expect(host.querySelector('[data-bot-connection="Home mail"] [data-bot-connection-reads]')?.textContent).toBe('Reads when you ask · Routine: T-r-1');
    expect(host.querySelector('[data-bot-connection-routine]')?.tagName).toBe('A');
    // The one nothing is read through goes with one click, the other says what comes in its place.
    await act(async () => box('Mail').click());
    expect(said()).toBeNull();
    expect(port.save).toHaveBeenCalledTimes(1);
    await act(async () => box('Home mail').click());
    expect(said()).toContain('T-r-1, T-r-2 will then read Gmail through Mail.');
  });

  it('says when no report comes at all, and when it could not be checked', async () => {
    await show({ routines: [routine('r-1'), routine('r-2', { apps: ['gmail', 'google-calendar'] })] });
    await act(async () => box('Mail').click());
    expect(said()).toContain('T-r-2 reads Gmail. Its reports will come without Gmail and say so. T-r-1 reads only Gmail. No report');
    again();
    await show({ routines: 'unreadable' });
    await act(async () => box('Mail').click());
    expect(said()).toContain('could not check');
    expect(port.save).not.toHaveBeenCalled();
  });

  it('stays open and says why when it could not be turned off; a held Space confirms nothing', async () => {
    port.save.mockResolvedValueOnce({ ok: false, message: 'The disk is full.' } as never);
    await show({ routines: [routine('r-1')] });
    await act(async () => box('Mail').click());
    const button = host.querySelector('[data-testid="bot-connection-off-confirm"]') as HTMLElement;
    const held = new KeyboardEvent('keydown', { key: ' ', repeat: true, bubbles: true, cancelable: true });
    act(() => { button.dispatchEvent(held); });
    expect(held.defaultPrevented).toBe(true);
    await act(async () => button.click());
    expect(said()).toContain('The disk is full.');
  });

  it('asks main again for a change of the library only', async () => {
    asked.mockClear();
    await show();
    const n = asked.mock.calls.length;
    await show();
    expect(asked.mock.calls.length).toBe(n);
  });

  it('says what a routine loses before its app is taken away', async () => {
    await show({ routines: [routine('r-1')] });
    await act(async () => box('Mail').click());
    expect(port.save).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="bot-connection-off-confirm-row"]')?.textContent).toContain('T-r-1 reads only Gmail.');
    await act(async () => (host.querySelector('[data-testid="bot-connection-off-cancel"]') as HTMLElement).click());
    expect(host.querySelector('[data-testid="bot-connection-off-confirm-row"]')).toBeNull();
    await act(async () => box('Mail').click());
    await act(async () => (host.querySelector('[data-testid="bot-connection-off-confirm"]') as HTMLElement).click());
    expect(port.save).toHaveBeenCalledTimes(1);
    expect(port.save.mock.calls[0][0].connector.scope).toEqual({ kind: 'bots', botIds: [] });
  });
});
