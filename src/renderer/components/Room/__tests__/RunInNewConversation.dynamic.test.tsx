// @vitest-environment jsdom
//
// Run it in a new conversation: one secondary button on the card that says a
// bot was held back, which asks main to send that card's message again; a
// used card says so; a refusal shows main's reason; other cards get nothing.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RoomCard as RoomCardData } from '../../../../shared/room';
import { en } from '../../../i18n/locales/en';
import { RunInNewConversation, type RerunPort } from '../RunInNewConversation';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string) => (en as Record<string, string>)[key] ?? key;
const card = (over: Partial<RoomCardData> = {}): RoomCardData => ({
  version: 1, id: 'c-7', seq: 7, workspaceId: 'ws-1', threadId: 'general' as RoomCardData['threadId'], kind: 'fact', at: 1,
  actor: { kind: 'system' }, title: 'Ada could not do all of this here', refs: { botId: 'bot-0000000a' }, notice: { code: 'conversation.refused', args: { bot: 'Ada' } }, ...over,
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const render = async (over: Partial<RoomCardData>, rerun: unknown, readOnly = false) => {
  await act(async () => root.render(<RunInNewConversation card={card(over)} t={t} readOnly={readOnly} port={{ rerun } as RerunPort} />));
};
const button = () => host.querySelector<HTMLButtonElement>('[data-testid="card-rerun"]');

describe('RunInNewConversation', () => {
  it('sends that card\'s message again, and shows main\'s reason when it refuses', async () => {
    const rerun = vi.fn(async () => ({ ok: false as const, code: 'not_started', message: 'try again later' }));
    await render({}, rerun);
    expect(button()?.textContent).toBe('Run it in a new conversation');
    await act(async () => { button()!.click(); });
    expect(rerun).toHaveBeenCalledWith({ workspaceId: 'ws-1', cardId: 'c-7' });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('try again later');
  });

  it('draws no button on a used card, while the bots are off, or on another card', async () => {
    await render({ state: 'resolved' }, vi.fn());
    expect([button(), host.textContent]).toEqual([null, 'Sent again in a new conversation']);
    await render({}, vi.fn(), true);
    expect(host.textContent).toBe('');
    await render({ notice: { code: 'bot.error' } }, vi.fn());
    expect(host.textContent).toBe('');
  });
});
