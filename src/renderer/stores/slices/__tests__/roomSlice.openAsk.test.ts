// Each Inbox ask to the Bots page is its own: two in one millisecond carry
// different nonces, so the chat opens the second destination too.
import { afterEach, expect, it, vi } from 'vitest';
import { useStore } from '../../index';

afterEach(() => {
  vi.restoreAllMocks();
  useStore.setState({ botsOpenAsk: null } as never);
});

it('two asks in the same millisecond get different nonces', () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
  useStore.getState().openBotFromInbox({ botId: 'bot-0000000a', workItem: 1 });
  const first = useStore.getState().botsOpenAsk?.nonce;
  useStore.getState().openBotFromInbox({ botId: 'bot-0000000a', workItem: 2 });
  expect(useStore.getState().botsOpenAsk?.nonce).not.toBe(first);
});
