// @vitest-environment jsdom
// The profile's Skills row: Archive sends one request at a time, however
// fast it is clicked, and its buttons wait for the answer. A skill's name
// opens its text as plain text; Teach a skill asks for the bot's chat.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FactoryBotRow } from '../../Room/factoryPorts';
import { setFactoryBotPort, type FactoryBotPort } from '../../Room/factoryPorts';
import { dmThreadId } from '../../../../shared/room';
import type { SkillArchiveResult } from '../../../../shared/botSkill';
import { useStore } from '../../../stores';
import { BotSkills, type BotSkillPort } from '../BotSkills';
import { __resetDraftsForTesting, keepDraft, keptDraft, startDraft, takeDraftFocus } from '../botsDrafts';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string) => key;
const row = { bot: { id: 'bot-0000000a', name: 'Dev', engine: { kind: 'claude-sdk' } } } as unknown as FactoryBotRow;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  setFactoryBotPort({ subscribe: () => () => undefined } as unknown as FactoryBotPort);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setFactoryBotPort(null);
});

describe('BotSkills', () => {
  it('a double click on Archive sends one request and the buttons wait for it', async () => {
    let answer: (r: SkillArchiveResult) => void = () => undefined;
    const archive = vi.fn(() => new Promise<SkillArchiveResult>((resolve) => { answer = resolve; }));
    const port: BotSkillPort = {
      available: true,
      list: async () => ({
        ok: true,
        skills: [
          { name: 'report', state: 'approved', version: '1.0.0', description: 'd', updatedAt: 1 },
          { name: 'triage', state: 'approved', version: '1.0.0', description: 'd', updatedAt: 1 },
        ],
      }),
      view: async () => ({ ok: false, error: '' }),
      archive,
    };
    await act(async () => root.render(<BotSkills row={row} t={t} port={port} />));
    const button = host.querySelector('[data-testid="bot-skill-archive-report"]') as HTMLButtonElement;
    act(() => {
      button.click();
      button.click();
    });
    expect(archive).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
    expect((host.querySelector('[data-testid="bot-skill-archive-triage"]') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => answer({ ok: true, skill: { name: 'report', state: 'archived', updatedAt: 2 } }));
    expect(button.disabled).toBe(false);
    expect(host.textContent).not.toContain('skillArchiveFailed');
  });

  it('a name opens the text as written, and a changed skill says it cannot be shown', async () => {
    const text = '---\nname: report\n---\n<img src=x> **bold**\n';
    const port: BotSkillPort = {
      available: true,
      list: async () => ({
        ok: true,
        skills: [
          { name: 'report', state: 'approved', version: '1.0.0', updatedAt: 1 },
          { name: 'triage', state: 'approved', version: '1.0.0', changed: true, updatedAt: 1 },
          { name: 'login', state: 'approved', version: '1.0.0', holdsKey: true, updatedAt: 1 },
          { name: 'state', state: 'approved', version: '1.0.0', notForWorkers: true, updatedAt: 1 },
          { name: 'denied', state: 'archived', updatedAt: 1 },
        ],
      }),
      view: async ({ name }) => (name === 'report'
        ? { ok: true, skill: { name, state: 'approved', version: '1.0.0', updatedAt: 1 }, approved: { content: text, references: [{ name: 'notes.md', content: 'n' }] } }
        : { ok: true, skill: { name, state: 'approved', version: '1.0.0', changed: true, updatedAt: 1 } }),
      archive: async () => ({ ok: false, error: '' }),
    };
    const click = (id: string) => act(async () => { (document.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement).click(); });
    await act(async () => root.render(<BotSkills row={row} t={t} port={port} />));
    expect(host.querySelector('[data-testid="bot-skill-open-denied"]')).toBeNull();
    // One that holds a stored key says so, on its own row only.
    expect([...host.querySelectorAll('[data-testid^="bot-skill-holds-key-"]')].map((e) => [e.getAttribute('data-testid'), e.getAttribute('title')])).toEqual([['bot-skill-holds-key-login', 'bots.skills.holdsKeyHint']]);
    // So does one its workers get no copy of.
    expect([...host.querySelectorAll('[data-testid^="bot-skill-not-for-workers-"]')].map((e) => [e.getAttribute('data-testid'), e.getAttribute('title')])).toEqual([['bot-skill-not-for-workers-state', 'bots.skills.notForWorkersHint']]);
    await click('bot-skill-open-report');
    expect(document.querySelector('[data-skill-file="SKILL.md"]')?.textContent).toBe(text);
    expect(document.querySelector('[data-skill-file="notes.md"]')?.textContent).toBe('n');
    expect(document.querySelector('[data-testid="bot-skill-dialog"] img')).toBeNull();
    await click('bot-skill-done');
    await click('bot-skill-open-triage');
    expect(document.querySelector('[data-testid="bot-skill-changed"]')).not.toBeNull();
    expect(document.querySelector('[data-skill-file]')).toBeNull();
  });

  it('Teach a skill asks for the chat with a starting sentence, which joins a draft once', async () => {
    const port: BotSkillPort = {
      available: true,
      list: async () => ({ ok: true, skills: [] }),
      view: async () => ({ ok: false, error: '' }),
      archive: async () => ({ ok: false, error: '' }),
    };
    await act(async () => root.render(<BotSkills row={row} t={t} port={port} />));
    act(() => (host.querySelector('[data-testid="bot-skill-teach"]') as HTMLButtonElement).click());
    expect(useStore.getState().botsOpenAsk).toMatchObject({ botId: 'bot-0000000a', draft: 'bots.skills.teachStart' });

    __resetDraftsForTesting();
    const dm = dmThreadId('bot-0000000a');
    keepDraft(dm, 'half a thought ');
    startDraft(dm, 'Learn this: ');
    startDraft(dm, 'Learn this: ');
    expect(keptDraft(dm)).toBe('half a thought\n\nLearn this: ');
    expect(takeDraftFocus(dm)).toBe(true);
    expect(takeDraftFocus(dm)).toBe(false);
    // Only a 1:1's own thread is kept.
    keepDraft('general', 'x');
    expect(keptDraft('general')).toBe('');
    __resetDraftsForTesting();
  });
});
