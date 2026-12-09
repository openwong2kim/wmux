// @vitest-environment jsdom
// A Fleet card whose pane is handed to a bot names the bot, the level and
// the end time in its accessible name, as the visible hand line shows them.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import FleetCard from '../FleetCard';
import { useStore } from '../../../stores';
import type { FleetPane } from '../../../stores/selectors/fleet';
import type { HandGrant } from '../../../../shared/botHand';
import { setBotHandPort, type BotHandPort } from '../../Bots/botHands';
import { setFactoryBotPort, type FactoryBotPort } from '../../Room/factoryPorts';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const card: FleetPane = {
  workspaceId: 'ws-1', workspaceName: 'app', paneId: 'p1', surfaceId: 's1', ptyId: 'pty-1',
  agentStatus: 'idle', title: 'Claude Code', surfaceType: 'terminal', isActivePane: true, unverifiable: false,
};
const BOT = { id: 'bot-0000000a', name: 'Release helper', role: 'lead', enabled: true, workspaceId: 'ws-bot' };
const grant: HandGrant = { grantId: 'g-1', botId: BOT.id, workspaceId: 'ws-1', createdAt: 0, until: new Date(2026, 11, 9, 15, 0).getTime(), log: [], panes: [{ ptyId: 'pty-1', level: 'drive', tag: 'w1-1', incarnationId: 'i' }] };

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  setFactoryBotPort({ available: true, list: async () => [{ bot: BOT, status: null }], subscribe: () => () => undefined } as unknown as FactoryBotPort);
  setBotHandPort({ available: true, list: async () => ({ ok: true, grants: [grant] }) } as unknown as BotHandPort);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  setBotHandPort(null);
  setFactoryBotPort(null);
});

describe('a handed Fleet card', () => {
  it('names the bot, the level and the end time', async () => {
    await act(async () => {
      root.render(createElement(FleetCard, { card, focused: true, onJump: () => undefined }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.querySelector('[data-fleet-card]')?.getAttribute('aria-label')).toContain('Release helper can type here until 15:00');
  });
});
