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
