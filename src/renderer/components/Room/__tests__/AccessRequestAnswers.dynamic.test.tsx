// @vitest-environment jsdom
// @wmux-lane unit
// An access request card: its rows from main's requests, Deny / Not now /
// Allow… while open, a closed row's line, no Allow for a bot that cannot take
// a grant, and the grant confirm's rows per tier.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale, t } from '../../../i18n';
import type { RoomCard } from '../../../../shared/room';
import type { AccessRequestView } from '../../../../shared/botAskers';
import type { BotProfile } from '../../../../shared/bot';
import { setFactoryBotPort, type FactoryBotPort } from '../factoryPorts';
import { setAccessApiForTests, type AccessApi } from '../accessRequestsStore';
import { CardAnswers } from '../CardAnswers';
import { AskerGrantConfirm } from '../../Bots/AskerGrantConfirm';
import { accessSubject } from '../AccessRequestAnswers';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REPO = 'github.com/acme/widgets';
const card: RoomCard = { version: 1, id: 'c-acc1', seq: 3, workspaceId: 'ws-1', threadId: 'dm:bot-0000000a', kind: 'access_request', at: 1, actor: { kind: 'system' }, title: 'People asked Reviewer to work', refs: { accessRequestId: 'areq-0000000000000001' }, state: 'open' };
const req = (id: number, over: Partial<AccessRequestView>): AccessRequestView => ({
  id: `areq-${id.toString(16).padStart(16, '0')}`, botId: 'bot-0000000a', workspaceId: 'ws-1', identity: 'github.com/alice', repoKey: REPO,
  kind: 'pr.opened', ref: { pr: 42 }, firstAt: id, lastAt: id, count: 1, state: 'open', cardId: 'c-acc1', ...over,
});
const bot = (engine: BotProfile['engine'], over: Partial<BotProfile> = {}) => ({ id: 'bot-0000000a', workspaceId: 'ws-1', name: 'Reviewer', engine, ...over }) as BotProfile;

let host: HTMLDivElement;
let root: Root;
let api: AccessApi & { decide: ReturnType<typeof vi.fn> };
let requests: AccessRequestView[];

function bots(list: BotProfile[]) {
  setFactoryBotPort({ available: true, list: async () => list.map((b) => ({ bot: b, status: null })), subscribe: () => () => undefined, act: async () => ({ ok: true }) } as unknown as FactoryBotPort);
}
async function render(el: React.ReactElement) {
  await act(async () => { root.render(el); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
const q = (sel: string) => host.querySelector(sel) as HTMLElement | null;
const all = (sel: string) => [...host.querySelectorAll(sel)] as HTMLElement[];
const doc = (sel: string) => document.querySelector(sel) as HTMLElement | null;

beforeEach(() => {
  setLocale('en');
  requests = [
    req(1, { identity: 'github.com/alice', count: 3 }),
    req(2, { identity: 'github.com/erin', ref: { issue: 12 }, kind: 'issue.opened', state: 'denied' }),
    req(3, { identity: 'github.com/zed', cardId: 'c-other' }),
  ];
  api = { list: async () => ({ ok: true as const, requests, overflow: {} }), decide: vi.fn(async () => ({ ok: true })) };
  setAccessApiForTests(api);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setAccessApiForTests(undefined);
  setFactoryBotPort(null);
});

describe('access request card', () => {
  it('shows the rows that name this card, with answers while open and a closed row\'s line', async () => {
    bots([bot({ kind: 'claude-sdk' })]);
    await render(<CardAnswers card={card} workspaceId="ws-1" t={t} api={null} />);
    expect(all('[data-access-request]').map((r) => r.dataset.accessState)).toEqual(['open', 'denied']);
    const open = q('[data-access-state=open]')!;
    expect(open.textContent).toContain('github.com/alice');
    expect(open.querySelector('a')?.getAttribute('href')).toBe('https://github.com/acme/widgets/pull/42');
    expect(open.textContent).toContain('Asked 3 times');
    expect([...open.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Deny', 'Not now', 'Allow…']);
    expect(q('[data-access-state=denied] [data-access-closed]')?.textContent).toBe('Denied: their asks here stay quiet for 30 days.');
    await act(async () => { (open.querySelector('[data-testid=access-deny]') as HTMLElement).click(); });
    expect(api.decide).toHaveBeenCalledWith('areq-0000000000000001', 'deny');
  });

  it('closes an open confirm when the bots pause, and links only github.com pages', async () => {
    bots([bot({ kind: 'claude-sdk' })]);
    await render(<CardAnswers card={card} workspaceId="ws-1" t={t} api={null} />);
    await act(async () => { q('[data-testid=access-allow]')!.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(doc('[data-testid=asker-grant-confirm]')).not.toBeNull();
    await render(<CardAnswers card={card} workspaceId="ws-1" t={t} api={null} readOnly />);
    expect(doc('[data-testid=asker-grant-confirm]')).toBeNull();
    expect(accessSubject({ repoKey: 'github.acme.com/acme/widgets', ref: { pr: 42 } })).toEqual({ text: 'github.acme.com/acme/widgets#42', url: null });
    expect(accessSubject({ repoKey: REPO, ref: { issue: 7 } }).url).toBe('https://github.com/acme/widgets/issues/7');
  });

  it('offers no Allow on a bot that cannot hold its tools back, and says why', async () => {
    bots([bot({ kind: 'claude-pty' })]);
    await render(<CardAnswers card={card} workspaceId="ws-1" t={t} api={null} />);
    expect(q('[data-testid=access-allow]')).toBeNull();
    expect(q('[data-access-no-allow]')?.textContent).toContain('Only a Claude SDK bot can');
  });

  it('Allow… opens the confirm first; its Allow grants through main', async () => {
    bots([bot({ kind: 'claude-sdk' }), bot({ kind: 'claude-sdk' }, { id: 'bot-0000000b', name: 'Builder' })]);
    await render(<CardAnswers card={card} workspaceId="ws-1" t={t} api={null} />);
    await act(async () => { q('[data-testid=access-allow]')!.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(api.decide).not.toHaveBeenCalled();
    expect(doc('[data-testid=asker-grant-rows]')?.dataset.askerTier).toBe('medium');
    await act(async () => { doc('[data-testid=asker-grant-allow]')!.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(api.decide).toHaveBeenCalledWith('areq-0000000000000001', 'allow');
  });
});

describe('grant confirm', () => {
  const facts = { identity: 'github.com/alice', repoKey: REPO, otherBots: 1, onlyMe: false };
  async function open(counts: { storedKeys: number; keyConnections: number }, onConfirm = vi.fn()) {
    let read = counts;
    const readCounts = vi.fn(async () => read);
    await render(<AskerGrantConfirm t={t} botId="bot-0000000a" botName="Reviewer" facts={facts} onConfirm={onConfirm} onCancel={() => undefined} readCounts={readCounts} />);
    return { onConfirm, change: (c: typeof counts) => { read = c; } };
  }

  it('medium: no advice; rows say the decision-6 line and one other bot without a plural slip', async () => {
    await open({ storedKeys: 0, keyConnections: 0 });
    expect(doc('[data-testid=asker-grant-rows]')?.dataset.askerTier).toBe('medium');
    expect(doc('[data-testid=asker-grant-advice]')).toBeNull();
    const rows = [...document.querySelectorAll('[data-asker-row]')].map((r) => [(r as HTMLElement).dataset.askerRow, r.textContent]);
    expect(rows.map((r) => r[0])).toEqual(['scope', 'commands', 'workers', 'public', 'handoff']);
    expect(rows[0][1]).toContain('on acme/widgets will wake Reviewer');
    expect(rows[1][1]).toContain('until you start a new conversation with it, neither can your own turns with it');
    expect(rows[4][1]).toContain('your other bots (1 now)');
    expect(rows[4][1]).not.toContain('1 other bots');
  });

  it('counts it cannot read take no Allow, never a "no keys" medium', async () => {
    await render(<AskerGrantConfirm t={t} botId="bot-0000000a" botName="Reviewer" facts={facts} onConfirm={() => undefined} onCancel={() => undefined} readCounts={async () => { throw new Error('x'); }} />);
    expect(doc('[data-testid=asker-grant-unreadable]')).not.toBeNull();
    expect(doc('[data-testid=asker-grant-rows]')).toBeNull();
    expect((doc('[data-testid=asker-grant-allow]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('closed while Allow reads the counts again, it grants nothing', async () => {
    const onConfirm = vi.fn();
    let release: (c: { storedKeys: number; keyConnections: number }) => void = () => undefined;
    let first = true;
    const readCounts = vi.fn(() => (first ? (first = false, Promise.resolve({ storedKeys: 0, keyConnections: 0 })) : new Promise<{ storedKeys: number; keyConnections: number }>((r) => { release = r; })));
    await render(<AskerGrantConfirm t={t} botId="bot-0000000a" botName="Reviewer" facts={facts} onConfirm={onConfirm} onCancel={() => undefined} readCounts={readCounts} />);
    await act(async () => { doc('[data-testid=asker-grant-allow]')!.click(); });
    expect((doc('[data-testid=asker-grant-allow]') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { root.render(<></>); });
    await act(async () => { release({ storedKeys: 0, keyConnections: 0 }); await new Promise((r) => setTimeout(r, 0)); });
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('high: the tier line and the fixes; counts that changed since it opened ask again instead of granting', async () => {
    const { onConfirm, change } = await open({ storedKeys: 2, keyConnections: 1 });
    expect(doc('[data-testid=asker-grant-rows]')?.dataset.askerTier).toBe('high');
    expect([...document.querySelectorAll('[data-fix]')].map((f) => (f as HTMLElement).dataset.fix)).toEqual(['remove-keys', 'untick-connections']);
    change({ storedKeys: 3, keyConnections: 1 });
    await act(async () => { doc('[data-testid=asker-grant-allow]')!.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(onConfirm).not.toHaveBeenCalled();
    expect(doc('[data-testid=asker-grant-changed]')).not.toBeNull();
    await act(async () => { doc('[data-testid=asker-grant-allow]')!.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});
