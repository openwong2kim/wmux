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
import { BOT_EVERYDAY_SKILL_NAMES } from '../../../../shared/botEverydaySkills';
import type { BotSkillView, SkillArchiveResult, SkillOfferResult } from '../../../../shared/botSkill';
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

  it('Ready-made skills: Offer sends one request, a waiting one leads to the chat, one the bot has is tried from the chat box', async () => {
    let skills: BotSkillView[] = [{ name: 'text-summary', state: 'approved', version: '1.0.0', updatedAt: 1 }, { name: 'table-check', state: 'archived', updatedAt: 1 }, { name: 'meeting-prep', state: 'approved', version: '1.0.0', changed: true, updatedAt: 1 }];
    let changed: () => void = () => undefined;
    setFactoryBotPort({ subscribe: (f: () => void) => { changed = f; return () => undefined; } } as unknown as FactoryBotPort);
    let answer: (r: SkillOfferResult) => void = () => undefined;
    const offer = vi.fn(() => new Promise<SkillOfferResult>((resolve) => { answer = resolve; }));
    const port: BotSkillPort = { available: true, list: async () => ({ ok: true, skills }), view: async () => ({ ok: false, error: '' }), archive: async () => ({ ok: false, error: '' }), offer };
    const q = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement | null;
    const click = (id: string) => act(async () => { q(id)?.click(); });
    await act(async () => root.render(<BotSkills row={row} t={t} port={port} />));
    await click('bot-skill-ready-made');
    expect(document.querySelectorAll('[data-everyday-skill]')).toHaveLength(BOT_EVERYDAY_SKILL_NAMES.length);
    expect(q('everyday-offer-text-summary')).toBeNull();
    expect(q('everyday-offer-table-check')).not.toBeNull();
    // Changed on disk: it does not load, so it is offered, not tried.
    expect(q('everyday-offer-meeting-prep')).not.toBeNull();
    expect(q('everyday-try-meeting-prep')).toBeNull();
    expect(q('everyday-open-chat')).toBeNull();
    act(() => { q('everyday-offer-inbox-summary')?.click(); q('everyday-offer-reply-draft')?.click(); });
    expect(offer.mock.calls).toEqual([[{ botId: 'bot-0000000a', name: 'inbox-summary', locale: 'en' }]]);
    expect(q('everyday-offer-reply-draft')?.disabled).toBe(true);
    await act(async () => answer({ ok: false, error: 'too many wait' }));
    expect(document.querySelector('[data-testid="bot-everyday-skills"] [role="alert"]')?.textContent).toBe('too many wait');
    skills = [...skills, { name: 'inbox-summary', state: 'proposed', proposed: { version: '1.0.0', description: 'd', at: 1 }, updatedAt: 2 }];
    await act(async () => changed());
    expect(document.querySelector('[data-everyday-skill="inbox-summary"]')?.textContent).toContain('bots.skills.offered');
    const open = vi.spyOn(useStore.getState(), 'openBotFromInbox').mockImplementation(() => undefined);
    await click('everyday-open-chat');
    expect(open).toHaveBeenLastCalledWith({ botId: 'bot-0000000a' });
    expect(document.querySelector('[data-everyday-skill]')).toBeNull();
    await click('bot-skill-ready-made');
    await click('everyday-try-text-summary');
    expect(open).toHaveBeenLastCalledWith({ botId: 'bot-0000000a', draft: 'bots.everyday.text-summary.try' });
    open.mockRestore();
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

  it('a long proposal opens to read; a skill\'s text leads to giving it and to the version before', async () => {
    const windowOpen = vi.fn(async () => ({ ok: false as const, error: 'gone' }));
    const skill: BotSkillView = { name: 'report', state: 'approved', version: '1.1.0', updatedAt: 1, earlier: { version: '1.0.0', at: 1 } };
    const port: BotSkillPort = {
      available: true, archive: async () => ({ ok: false, error: '' }), view: async () => ({ ok: true, skill, approved: { content: 'x', references: [] } }),
      list: async () => ({ ok: true, skills: [skill], reviews: [{ id: 'skr-1', name: 'guide', version: '1.0.0', description: 'd', at: 1 }] }),
      window: { windowOpen, windowDecide: async () => ({ ok: false, error: '' }) },
    };
    const click = (id: string) => act(async () => (document.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement).click());
    await act(async () => root.render(<BotSkills row={row} t={t} port={port} />));
    await click('bot-skill-read-guide');
    expect(windowOpen).toHaveBeenLastCalledWith({ kind: 'review', id: 'skr-1' });
    expect(document.querySelector('[data-testid="skill-window"]')?.textContent).toContain('gone');
    await click('skill-window-close');
    for (const kind of ['give', 'back']) {
      await click('bot-skill-open-report');
      await click(`bot-skill-${kind}`);
      expect(windowOpen).toHaveBeenLastCalledWith({ kind, botId: 'bot-0000000a', name: 'report' });
      await click('skill-window-close');
    }
  });
});
