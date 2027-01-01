// @vitest-environment jsdom
// A bot's settings page: every setting the profile popover and the Settings
// › Bots row editor held is on it and saves through the same call (one
// bot.update patch, then setAvatar, then the commands switch) with one Save;
// a My Hermes bot's page leaves out what does not apply and says what it can
// really do; leaving with unsaved changes asks first; every row opens; and
// what the owner must know (costs, limits, what leaves this computer, what
// cannot be undone, who else may ask) shows without opening one.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore } from '../../../stores';
import { en } from '../../../i18n/locales/en';
import { DEFAULT_BOT_BUDGETS, myHermesEngine, type BotProfile, type BotStatus } from '../../../../shared/bot';
import type { BotCommandReadResult } from '../../../../shared/botCommand';
import type { FactoryBotRow } from '../../Room/factoryPorts';
import { setBotCommandPort, type BotCommandPort } from '../BotCommands';
import { BotSettingsPage, type BotSettingsPort } from '../BotSettingsPage';
import { SettingRow } from '../BotSettingsRow';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string, vars?: Record<string, string | number>) =>
  ((en as Record<string, string>)[key] ?? key).replace(/\{(\w+)\}/g, (_m, k: string) => String(vars?.[k] ?? ''));

const ID = 'bot-0000000a';
const PNG = 'data:image/png;base64,AAAA';

function row(over: Partial<BotProfile> = {}): FactoryBotRow {
  const bot: BotProfile = {
    version: 1, id: ID, workspaceId: 'ws-1', role: 'lead', template: 'developer', name: 'Dev', job: 'Ship features.',
    engine: { kind: 'claude-sdk', model: 'haiku' }, triggers: [{ kind: 'pr.opened' }, { kind: 'ci.failed' }],
    budget: DEFAULT_BOT_BUDGETS.lead, enabled: true, createdAt: 1, updatedAt: 1,
    repo: { repoKey: 'github.com/acme/app', repoPath: '/src/app' }, ...over,
  };
  return { bot, status: { botId: ID, presence: 'idle', queueDepth: 0, budgetLeft: { turnsHour: null, turnsDay: 190, workerHoursDay: 6 } } };
}

function commandPort(enabled = true): BotCommandPort & { setEnabled: ReturnType<typeof vi.fn> } {
  return {
    available: true,
    read: async (): Promise<BotCommandReadResult> => ({ ok: true, available: true, enabled, entries: [], rules: [] }),
    setEnabled: vi.fn(async () => ({ ok: true as const })),
    allow: vi.fn(async () => ({ ok: true as const })),
    removeRule: vi.fn(async () => ({ ok: true as const })),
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
  setBotCommandPort(null);
});

const q = <E extends Element = HTMLElement>(sel: string) => host.querySelector(sel) as E | null;

const toggle = (id: string) => q<HTMLButtonElement>(`[data-row-toggle="${id}"]`)!;
const isOpen = (id: string) => toggle(id).getAttribute('aria-expanded') === 'true';
const value = (id: string) => q(`[data-bot-settings-row="${id}"] [data-row-value]`)?.textContent;
const rows = () => [...host.querySelectorAll<HTMLElement>('[data-bot-settings-row]')].map((r) => r.dataset.botSettingsRow);

async function type(sel: string, value: string): Promise<void> {
  const el = q<HTMLInputElement | HTMLTextAreaElement>(sel)!;
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function choose(sel: string, value: string): Promise<void> {
  const el = q<HTMLSelectElement>(sel)!;
  await act(async () => {
    el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function mount(r: FactoryBotRow, port: BotSettingsPort, extra: { onBack?: () => void; onDirtyChange?: (d: boolean) => void; openAt?: { section?: 'memory' | 'workers'; nonce: number }; readOnly?: boolean } = {}): Promise<void> {
  await act(async () => root.render(
    <BotSettingsPage
      row={r}
      workers={[]}
      workspaceName="App"
      t={t}
      port={port}
      stopPort={{ stopBot: vi.fn(), newConversation: vi.fn() }}
      onBack={extra.onBack ?? (() => undefined)}
      onDirtyChange={extra.onDirtyChange ?? (() => undefined)}
      leaveAsk={null}
      openAt={extra.openAt}
      readOnly={extra.readOnly}
      pickFolder={async () => '/src/app-2'}
    />,
  ));
  // The commands view and the engines are read after the first render.
  for (let i = 0; i < 3; i++) await act(async () => { await Promise.resolve(); });
}

describe('BotSettingsPage', () => {
  it('where a bot only keeps files, its switch turned on and off again is no change', async () => {
    setBotCommandPort({ ...commandPort(true), read: async () => ({ ok: true, available: false, files: true, enabled: true, entries: [], rules: [] }) });
    const onDirtyChange = vi.fn();
    const port: BotSettingsPort = { update: vi.fn(async () => ({ ok: true })), act: vi.fn(async () => ({ ok: true })), remove: vi.fn(async () => ({ ok: true })) };
    await mount(row(), port, { onDirtyChange });
    for (const dirty of [true, false]) {
      await act(async () => q<HTMLButtonElement>('[data-testid="bot-commands-switch"]')!.click());
      expect(onDirtyChange).toHaveBeenLastCalledWith(dirty);
    }
  });

  it('holds every setting of the bot and saves the form fields with one Save, through the calls the profile and the Settings row used', async () => {
    const commands = commandPort(true);
    setBotCommandPort(commands);
    const update = vi.fn(async () => ({ ok: true }));
    const setAvatar = vi.fn(async () => ({ ok: true as const, bot: row().bot }));
    const port: BotSettingsPort = {
      update,
      setAvatar,
      pickAvatar: vi.fn(async () => ({ ok: true as const, avatar: PNG })),
      act: vi.fn(async () => ({ ok: true })),
      remove: vi.fn(async () => ({ ok: true })),
      workerAgents: vi.fn(async () => [{ agent: 'codex', label: 'Codex', installed: true, supported: true }]),
    };
    await mount(row(), port);

    expect([...host.querySelectorAll('h3')].map((b) => b.textContent)).toEqual(['What it can do', 'Connections', 'Memory and routines', 'Basics', 'More']);
    // Read-only facts: workspace, engine, what wakes it in words.
    expect(q('[data-bot-settings-workspace]')?.textContent).toBe('App');
    expect(q('[data-bots-profile-engine]')).not.toBeNull();
    expect(q('[data-bot-settings-wakes]')?.textContent).toBe('Your messages and other bots\' handoffs · pull requests in its repository · CI results');
    // On top: state and today's turns.
    expect(q('[data-bots-profile-state]')?.textContent).toBe('On · Idle');
    expect(q('.wmux-bot-settings-who')?.textContent).toContain(`Today: ${DEFAULT_BOT_BUDGETS.lead.maxTurnsPerDay - 190} of ${DEFAULT_BOT_BUDGETS.lead.maxTurnsPerDay} turns`);
    expect(q('[data-bots-today-line="workerTime"]')).not.toBeNull();
    expect(q('[data-testid="bots-new-conversation"]')).not.toBeNull();
    expect(q('[data-testid="bots-stop-bot"]')).not.toBeNull();
    expect(q('[data-testid="bots-delete-bot"]')).not.toBeNull();

    const save = () => q<HTMLButtonElement>('[data-testid="bot-settings-save"]')!;
    expect(save().disabled).toBe(true);
    // The footer shows once there is something to save.
    const foot = () => q('[data-bot-settings-foot]')!;
    expect(foot().hidden).toBe(true);

    await type('[data-testid="bot-settings-name"]', 'Builder');
    expect(foot().hidden).toBe(false);
    expect(foot().textContent).toContain('Changes apply from the bot\'s next turn.');
    await act(async () => q<HTMLButtonElement>('[data-testid="factory-picture-choose"]')!.click());
    await type('[data-testid="bots-profile-job-input"]', 'Fix bugs.');
    await act(async () => q<HTMLButtonElement>('[data-testid="bots-profile-repo-change"]')!.click());
    await type('[data-testid="bot-settings-perDay"]', '50');
    await type('[data-testid="bot-settings-perHour"]', '');
    await type('[data-testid="bot-settings-perHour"]', '8');
    await type('[data-testid="bot-settings-workers"]', '2');
    await type('[data-testid="bots-profile-brain"] input[role="combobox"]', 'sonnet');
    await choose('[data-testid="bots-profile-brain-effort"]', 'high');
    await choose('[data-testid="bots-profile-workers-engine"]', 'codex');
    await type('[data-testid="bots-profile-worker-model"] input[role="combobox"]', 'gpt-5');
    await act(async () => q<HTMLButtonElement>('[data-testid="bot-commands-switch"]')!.click());
    await act(async () => q<HTMLButtonElement>('[data-testid="bot-web-switch"]')!.click());
    // Nothing is sent before Save.
    expect(update).not.toHaveBeenCalled();
    expect(setAvatar).not.toHaveBeenCalled();
    expect(commands.setEnabled).not.toHaveBeenCalled();
    expect(save().disabled).toBe(false);

    // A closed row says what is typed, not what is saved.
    expect(value('limits')).toBe('50 turns a day');
    expect(value('workers')).toBe('Codex');

    save().focus();
    await act(async () => save().click());
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(ID, {
      name: 'Builder',
      job: 'Fix bugs.',
      repoFolder: '/src/app-2',
      budget: { maxTurnsPerHour: 8, maxTurnsPerDay: 50, maxConcurrentWorkers: 2 },
      engine: { kind: 'claude-sdk', model: 'sonnet', effort: 'high' },
      workerAgent: { agent: 'codex', model: 'gpt-5' },
      web: true,
    });
    expect(setAvatar).toHaveBeenCalledWith(ID, PNG);
    expect(commands.setEnabled).toHaveBeenCalledWith({ botId: ID, enabled: false });
    expect(save().disabled).toBe(true);
    // The focus it held stays on the page when the footer goes.
    expect(foot().hidden).toBe(true);
    expect(document.activeElement).toBe(q('[data-bots-profile]'));
  });

  it('a Hermes bot has words for its web use, and one from before one button for marking it, confirmed in place', async () => {
    const hermes = { engine: { kind: 'acp', command: 'hermes', args: ['acp'], preset: 'hermes' } as BotProfile['engine'] };
    const update = vi.fn(async () => ({ ok: false, message: 'not saved' }));
    await mount(row(hermes), { update });
    const web = () => q('[data-bot-settings-row="web"]')!;
    expect(q('[data-testid="bot-web-switch"]')).toBeNull();
    expect(web().textContent).toContain('not kept apart');
    await act(async () => q<HTMLButtonElement>('[data-testid="bot-web-mark"]')!.click());
    expect(update).not.toHaveBeenCalled();
    expect(web().textContent).toContain("You can't undo this.");
    await act(async () => q<HTMLButtonElement>('[data-testid="bot-web-mark-confirm"]')!.click());
    expect(update).toHaveBeenCalledWith(ID, { web: true });
    expect(q('[data-bot-web-hermes] [role="alert"]')?.textContent).toBe('not saved');
    await mount(row({ ...hermes, web: true }), { update });
    expect(q('[data-bot-web-hermes="marked"]')).not.toBeNull();
    expect(q('[data-testid="bot-web-mark"]')).toBeNull();
    expect(web().textContent).toContain("wmux can't turn this off or limit");
    // The owner's own Hermes is theirs: nothing is said here.
    await mount(row({ engine: { ...hermes.engine, mode: 'own' } as BotProfile['engine'] }), { update });
    expect(web()).toBeNull();
  });

  it('refuses a model id main would refuse without asking it, and shows main\'s own refusal in the footer', async () => {
    const update = vi.fn(async () => ({ ok: false, message: 'budget: refused by main' }));
    await mount(row(), { update });
    await type('[data-testid="bots-profile-brain"] input[role="combobox"]', '--dangerously-skip-permissions');
    await act(async () => q<HTMLButtonElement>('[data-testid="bot-settings-save"]')!.click());
    expect(update).not.toHaveBeenCalled();
    expect(q('[data-bot-settings-foot] [role="alert"]')?.textContent).toMatch(/is not a model id/);
    // The refused field is shown, whatever row it stands in.
    expect(isOpen('engine')).toBe(true);
    expect(document.activeElement).toBe(toggle('engine'));
    await type('[data-testid="bots-profile-brain"] input[role="combobox"]', 'haiku');
    await type('[data-testid="bot-settings-perDay"]', '10');
    await act(async () => q<HTMLButtonElement>('[data-testid="bot-settings-save"]')!.click());
    expect(update).toHaveBeenCalledWith(ID, { budget: { maxTurnsPerDay: 10 } });
    expect(q('[data-bot-settings-foot] [role="alert"]')?.textContent).toBe('budget: refused by main');
    // A refused profile keeps the owner's changes.
    expect(q<HTMLInputElement>('[data-testid="bot-settings-perDay"]')!.value).toBe('10');
  });

  it('Cancel drops the changes; the dirty state is reported for the leave guard', async () => {
    const dirty: boolean[] = [];
    await mount(row(), { update: vi.fn(async () => ({ ok: true })) }, { onDirtyChange: (d) => dirty.push(d) });
    await type('[data-testid="bot-settings-name"]', 'Other');
    expect(dirty.at(-1)).toBe(true);
    await act(async () => q<HTMLButtonElement>('[data-testid="bot-settings-cancel"]')!.click());
    expect(q<HTMLInputElement>('[data-testid="bot-settings-name"]')!.value).toBe('Dev');
    expect(dirty.at(-1)).toBe(false);
    // Typing the old value back is no change either.
    await type('[data-testid="bot-settings-name"]', 'Dev');
    expect(q<HTMLButtonElement>('[data-testid="bot-settings-save"]')!.disabled).toBe(true);
  });

  it('a bot that is off shows Off and Turn on, which turns it on at once', async () => {
    const update = vi.fn(async () => ({ ok: true }));
    await mount(row({ enabled: false }), { update, act: vi.fn(async () => ({ ok: true })) });
    expect(q('[data-bots-profile-state]')?.textContent).toBe('Off');
    await act(async () => q<HTMLButtonElement>('[data-testid="bots-turn-on-bot"]')!.click());
    expect(update).toHaveBeenCalledWith(ID, { enabled: true });
  });

  it('the top reads as one state, with the one Pause or Resume', async () => {
    const r = row();
    await mount(r, { update: vi.fn(async () => ({ ok: true })), act: vi.fn(async () => ({ ok: true })) });
    expect(host.querySelectorAll('[data-testid="bots-pause-bot"]')).toHaveLength(1);
    await mount(row({ parked: { reason: 'human', at: 1 } }), { act: vi.fn(async () => ({ ok: true })) });
    expect(q('[data-bots-profile-state]')?.textContent).toBe('Paused by you');
    expect(q('.wmux-bot-settings-who')?.textContent).not.toMatch(/On ·|Parked/);
    expect(q('[data-testid="bots-resume-bot"]')).not.toBeNull();
    await mount(row({ parked: { reason: 'error', at: 1 } }), { act: vi.fn(async () => ({ ok: true })) });
    expect(q('[data-bots-profile-state]')?.textContent).toBe('Parked');
    expect(q('[data-bots-profile-parked="error"]')?.textContent).toContain('Stopped after errors');
    await mount(row({ enabled: false }), {});
    expect(q('[data-bots-profile-state]')?.textContent).toBe('Off');
  });

  it('a My Hermes bot leaves out workers, connections and routines and lists only what it can really do', async () => {
    const mine = row({ engine: myHermesEngine(), template: 'custom', job: undefined });
    await mount(mine, { update: vi.fn(async () => ({ ok: true })), workerAgents: vi.fn(async () => []) });
    expect(rows()).toEqual(['all', 'repo', 'name', 'job', 'engine', 'limits', 'handed', 'workspace']);
    expect(q('[data-testid="bots-profile-workers-engine"]')).toBeNull();
    // Its engine's readiness stays in Engine; its model is its Hermes's.
    expect(q('[data-bot-settings-row="engine"] [data-bots-profile-engine]')).not.toBeNull();
    expect(q('[data-testid="bots-profile-brain-value"]')?.textContent).toBe(en['botsPage.models.myHermesModel']);
    const canDo = [...host.querySelectorAll('[data-can-do]')].map((el) => el.textContent);
    expect(canDo).toEqual([en['botsPage.canDo.myHermesTalk'], en['botsPage.canDo.myHermesTools']]);
    expect(canDo).not.toContain(en['botsPage.canDo.fanout']);
    expect(q('[data-cannot-do]')?.textContent).toBe(en['botsPage.canDo.myHermesCannot']);
    // It can still be handed panes.
    expect(q('[data-bot-handed-none]')).not.toBeNull();
    // No worker figures anywhere: it starts no wmux workers.
    expect(q('.wmux-bot-settings-who')?.textContent).not.toMatch(/Worker/);
    expect(q('[data-bots-today-line="workerTime"]')).toBeNull();
    expect(q('[data-bots-today-line="workers"]')).toBeNull();
    expect(q('[data-testid="bot-settings-workers"]')).toBeNull();
  });

  it('an engine error stands on top with its Fix, which is off while the bots are', async () => {
    const r = row({ parked: { reason: 'error', at: 1 } });
    r.status = { ...r.status!, presence: 'parked', lastError: { message: 'x', at: 1, code: 'not_installed' } } as BotStatus;
    const fix = () => q<HTMLButtonElement>('[data-bots-engine-error-fix]')!;
    await mount(r, { update: vi.fn(async () => ({ ok: true })), act: vi.fn(async () => ({ ok: true })) });
    expect([fix().disabled, fix().closest('[hidden]')]).toEqual([false, null]);
    await mount(r, {}, { readOnly: true });
    expect(fix().disabled).toBe(true);
  });

  it('the bots off: nothing edits, Delete bot stays', async () => {
    await mount(row(), { update: vi.fn(async () => ({ ok: true })), remove: vi.fn(async () => ({ ok: true })) });
    await act(async () => root.render(
      <BotSettingsPage row={row()} workers={[]} workspaceName="App" t={t} port={{ remove: vi.fn(async () => ({ ok: true })) }} stopPort={{}} readOnly onBack={() => undefined} onDirtyChange={() => undefined} leaveAsk={null} />,
    ));
    expect(q<HTMLFieldSetElement>('fieldset')!.disabled).toBe(true);
    expect(q('[data-bot-settings-foot]')).toBeNull();
    expect(q<HTMLButtonElement>('[data-testid="bots-delete-bot"]')!.disabled).toBe(false);
  });
});

describe('its rows', () => {
  const update = async () => ({ ok: true });

  it('every row opens and closes by its own button, also while the bots are off, and only its fields are locked', async () => {
    setBotCommandPort(commandPort(true));
    await mount(row(), { update, workerAgents: async () => [], remove: update }, { readOnly: true });
    await act(async () => q<HTMLButtonElement>('[data-bot-settings-advanced]')!.click());
    const toggles = [...host.querySelectorAll<HTMLButtonElement>('[data-row-toggle]')];
    expect(toggles.map((b) => b.dataset.rowToggle)).toEqual(['web', 'askers', 'all', 'repo', 'name', 'job', 'engine', 'limits', 'workers', 'wakes', 'command-history']);
    for (const b of toggles) {
      const body = document.getElementById(b.getAttribute('aria-controls')!)!;
      expect([body.hidden, b.getAttribute('aria-expanded'), b.matches(':disabled')], b.dataset.rowToggle).toEqual([true, 'false', false]);
      await act(async () => b.click());
      expect([body.hidden, b.getAttribute('aria-expanded')], b.dataset.rowToggle).toEqual([false, 'true']);
      expect([...body.querySelectorAll('input, select, textarea, [role="switch"]')].every((f) => f.matches(':disabled')), b.dataset.rowToggle).toBe(true);
      await act(async () => b.click());
      expect(body.hidden, b.dataset.rowToggle).toBe(true);
    }
  });

  it('what the owner must know shows without opening a row', async () => {
    setBotCommandPort(commandPort(true));
    const r = row({ web: true });
    r.status = { ...r.status!, usage: { turnsHour: null, turnsDay: 10, workerHoursDay: 0, workersRunning: 0, costUsdDay: 0.5, costUsdTotal: 2.25 } as BotStatus['usage'] };
    await mount(r, { update, remove: update });
    const shows = (id: string) => {
      const line = q(`[data-bot-settings-row="${id}"] [data-row-line]`);
      expect(line?.closest('[hidden]') ?? null, id).toBeNull();
      return line?.textContent;
    };
    // What leaves this computer, on whose cost, and the limit.
    expect(shows('web')).toBe('Searches leave this computer. Up to 100 a day, on your Claude plan or API key.');
    expect(shows('commands')).toBe('Only in its work folder, with no network, in turns you start.');
    // This bot's triggers ask for no trusted author: anyone wakes it.
    expect(shows('askers')).toMatch(/^Anyone who opens an issue or pull request/);
    expect(shows('limits')).toBe('Used today: 10 · ≈ $0.50 at API prices');
    // What Stop does more than the Pause on top.
    expect(q('[data-stop-line]')?.textContent).toBe('Ends its turn and its workers now. Pause lets them finish.');
    // What cannot be undone stands beside its button.
    expect(q('[data-bots-delete-bot]')?.parentElement?.textContent).toContain('This cannot be undone.');
  });

  it('a row with nothing to open has no button for it', async () => {
    const none: boolean = Date.now() < 0;
    await act(async () => root.render(<SettingRow id="x" name="Look around" line="Only a bot on Claude can.">{none && <p>a</p>}{none && <p>b</p>}</SettingRow>));
    expect(q('[data-row-toggle]')).toBeNull();
    expect(q('[data-row-body]')).toBeNull();
  });

  it('says who may ask it, by its mode', async () => {
    const gated = [{ kind: 'pr.opened', filter: { authorTrusted: true } }] as BotProfile['triggers'];
    const line = () => q('[data-bot-settings-row="askers"] [data-row-line]')?.textContent;
    const g = (identity: string, repoKey = 'github.com/acme/app') => ({ identity, repoKey, at: 1 });
    await mount(row({ triggers: gated }), { update });
    expect(line()).toBe('You, trusted authors (…) and people you listed (0). Your other bots can hand it work.');
    // A grant for another repository matches nothing.
    await mount(row({ askers: { mode: 'these', people: [g('github.com/bob'), g('github.com/eve', 'github.com/acme/old')] } }), { update });
    expect(line()).toBe('You and people you listed (1). Your other bots can hand it work.');
    await mount(row({ askers: { mode: 'only-me' } }), { update });
    expect(line()).toBe('On its repository, only you. Your other bots can hand it work.');
    await mount(row({ repo: undefined }), { update });
    expect(line()).toBe('You, and your other bots can hand it work.');
  });

  it('a link to a row under Advanced opens both and focuses it, once', async () => {
    await mount(row(), { update, workerAgents: async () => [] }, { openAt: { section: 'workers', nonce: 7 } });
    expect(isOpen('workers')).toBe(true);
    expect(toggle('workers').closest('[hidden]')).toBeNull();
    expect(document.activeElement).toBe(toggle('workers'));
    await act(async () => toggle('workers').click());
    expect(isOpen('workers')).toBe(false);
  });

  it('a link to the memory opens it when it is read', async () => {
    let answer: (v: unknown) => void = () => undefined;
    const store = (target: string) => ({ target, entries: target === 'memory' ? ['likes tea'] : [], used: 9, limit: 2200 });
    vi.stubGlobal('electronAPI', { factory: { memory: { read: () => new Promise((done) => { answer = done; }), remove: vi.fn(), clear: vi.fn() } } });
    vi.resetModules();
    try {
      const fresh = await import('../BotSettingsPage');
      await act(async () => root.render(
        <fresh.BotSettingsPage row={row()} workers={[]} workspaceName="App" t={t} port={{ update }} stopPort={{}} openAt={{ section: 'memory', nonce: 1 }} onBack={() => undefined} onDirtyChange={() => undefined} leaveAsk={null} />,
      ));
      expect(q('[data-bot-settings-row="memory"]')).toBeNull();
      await act(async () => answer({ ok: true, memory: store('memory'), user: store('user'), people: store('people') }));
      expect(isOpen('memory')).toBe(true);
      expect(value('memory')).toBe('1');
      expect(document.activeElement).toBe(toggle('memory'));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('its routines on the profile', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('a routine line opens Schedules with it selected, even while the profile is read-only', async () => {
    vi.stubGlobal('electronAPI', {
      factory: {
        listRoutines: async () => [{
          id: 'r-abcdefgh01', botId: ID, workspaceId: 'ws-1', title: 'Check open PRs', prompt: 'p',
          schedule: { kind: 'interval', everyMs: 2 * 60 * 60_000 }, state: 'active', createdAt: 1, updatedAt: 1,
        }],
        listBots: async () => ({ bots: [] }),
      },
    });
    act(() => useStore.setState({ appRoute: 'bots', botsLeaveGuard: null, schedulesRoutineId: null, schedulesSelectedId: 'auto-1' } as never));
    await act(async () => root.render(
      <BotSettingsPage row={row()} workers={[]} workspaceName="App" t={t} port={{ remove: vi.fn(async () => ({ ok: true })) }} stopPort={{}} readOnly onBack={() => undefined} onDirtyChange={() => undefined} leaveAsk={null} />,
    ));
    expect(q<HTMLFieldSetElement>('fieldset')!.disabled).toBe(true);
    const link = q<HTMLAnchorElement>('[data-bot-routine="r-abcdefgh01"] [data-bot-routine-open]')!;
    expect(link.textContent).toContain('Check open PRs');
    // jsdom's click() skips anything under a disabled fieldset; Chrome only
    // disables form controls there, so a link still clicks. Dispatch the event.
    await act(async () => { link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
    expect(useStore.getState().appRoute).toBe('schedules');
    expect(useStore.getState().schedulesRoutineId).toBe('r-abcdefgh01');
    expect(useStore.getState().schedulesSelectedId).toBeNull();
  });
});

describe('openBotSettings', () => {
  it('asks the Bots page for that bot\'s settings page', () => {
    act(() => useStore.setState({ roomStatus: { running: true, enabled: true, hqWorkspaceId: null } } as never));
    act(() => useStore.getState().openBotSettings(ID));
    expect(useStore.getState().botsSettingsAsk?.botId).toBe(ID);
    expect(useStore.getState().appRoute).toBe('bots');
  });
});
