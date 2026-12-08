// @vitest-environment jsdom
//
// Run again on a routine's "Couldn't start" card: one secondary button that
// asks main to run that routine for that card; a used card reads "Ran
// again"; a refusal shows main's reason; other cards get nothing.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RoomCard as RoomCardData } from '../../../../shared/room';
import { en } from '../../../i18n/locales/en';
import { RoutineRunAgain, type RunAgainPort } from '../RoutineRunAgain';
import { RoomCard } from '../RoomCard';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string) => (en as Record<string, string>)[key] ?? key;

function card(over: Partial<RoomCardData> = {}): RoomCardData {
  return {
    version: 1, id: 'c-7', seq: 7, workspaceId: 'ws-1', threadId: 'general' as RoomCardData['threadId'], kind: 'routine', at: 1,
    actor: { kind: 'system' }, title: "Couldn't start: Check PRs", body: 'It waited more than 24 h…',
    refs: { routineId: 'r-abcdefgh01', botId: 'bot-0000000a' }, ...over,
  };
}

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
  vi.unstubAllGlobals();
});

const render = async (el: React.ReactElement) => { await act(async () => root.render(el)); };
const button = () => host.querySelector<HTMLButtonElement>('[data-testid="routine-run-again"]');

describe('RoutineRunAgain', () => {
  it('runs that routine for that card through the owner command', async () => {
    const routineOwner = vi.fn(async () => ({ ok: true as const }));
    await render(<RoutineRunAgain card={card()} t={t} port={{ routineOwner } as RunAgainPort} />);
    expect(button()?.textContent).toBe('Run again');
    await act(async () => { button()!.click(); });
    expect(routineOwner).toHaveBeenCalledWith('run', 'bot-0000000a', 'r-abcdefgh01', { workspaceId: 'ws-1', cardId: 'c-7' });
  });

  it('reads "Ran again" once main resolved the card, with no button', async () => {
    await render(<RoutineRunAgain card={card({ state: 'resolved' })} t={t} port={{ routineOwner: vi.fn() } as RunAgainPort} />);
    expect(button()).toBeNull();
    expect(host.querySelector('[data-routine-ran-again]')?.textContent).toBe('Ran again');
  });

  it('shows main\'s reason when it refuses', async () => {
    const routineOwner = vi.fn(async () => ({ ok: false as const, code: 'invalid_argument', message: 'this routine is paused; resume it first' }));
    await render(<RoutineRunAgain card={card()} t={t} port={{ routineOwner } as RunAgainPort} />);
    await act(async () => { button()!.click(); });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('this routine is paused; resume it first');
    expect(button()).not.toBeNull();
  });

  it('draws nothing for another routine card, a bot\'s card, or while the bots are paused', async () => {
    const port = { routineOwner: vi.fn() } as RunAgainPort;
    await render(<RoutineRunAgain card={card({ title: 'Set: Check PRs' })} t={t} port={port} />);
    expect(host.innerHTML).toBe('');
    await render(<RoutineRunAgain card={card({ actor: { kind: 'bot', workspaceId: 'ws-1', botId: 'bot-0000000a' } })} t={t} port={port} />);
    expect(host.innerHTML).toBe('');
    await render(<RoutineRunAgain card={card()} t={t} port={port} readOnly />);
    expect(host.innerHTML).toBe('');
  });

  it('is on the card in the room dock too', async () => {
    const routineOwner = vi.fn(async () => ({ ok: true as const }));
    vi.stubGlobal('electronAPI', { factory: { routineOwner } });
    await render(<RoomCard card={card()} workspaceId="ws-1" t={t} bots={[]} />);
    await act(async () => { button()!.click(); });
    expect(routineOwner).toHaveBeenCalledWith('run', 'bot-0000000a', 'r-abcdefgh01', { workspaceId: 'ws-1', cardId: 'c-7' });
    await render(<RoomCard card={card({ state: 'resolved' })} workspaceId="ws-1" t={t} bots={[]} />);
    expect(host.querySelector('[data-routine-ran-again]')?.textContent).toBe('Ran again');
  });
});
