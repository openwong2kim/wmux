// ─── A bot's settings page ─────────────────────────────────────────────────
//
// Every setting of one bot, in one place on the Bots page, in place of its
// chat (DESIGN.md › Bots › Bot settings page): the chat header's ⚙ and its
// name open it, and so does each bot's row in Settings › Bots. One page: the
// bot, its live line and one Pause or Resume on top, then groups of rows
// (BotSettingsRow.tsx), the rare ones under Advanced. A row's line says what
// the owner must know without opening it: a cost, a limit, what leaves this
// computer, what cannot be undone, who else may ask the bot.
//
// Form fields (name, picture, job, repository, limits, models, what its
// workers run on, web search, the commands switch, who can ask) are a draft
// saved by the footer's Save (botSettings.ts settingsSave); the footer shows
// once something changed. Actions (Pause / Resume, the engine switch,
// connections, Look around, skills, memory, New conversation, Stop, Delete
// bot) act at once, as they always have. Leaving with unsaved changes asks
// first (BotsPage holds the ask).

import { SavedFromLine } from './SavedFromLine';
import BotHandedPanes from './BotHandedPanes';
import { BotLookAroundRow, useLookAround } from './BotLookAround';
import { BotExportRow, BotFirstOnConfirm } from './BotPackageDialogs';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import Button from '../ui/Button';
import Input from '../ui/Input';
import Select from '../ui/Select';
import { FOCUS_RING } from '../focusRing';
import { Icon } from '../icons';
import { useStore } from '../../stores';
import { BOT_JOB_MAX, BOT_NAME_MAX, botWebApart, isHermesEngine, isOwnHermesEngine, botTemplate } from '../../../shared/bot';
import { DEFAULT_BOT_WORKER_AGENT, botWorkerAgentLabel, type BotWorkerAgentOption } from '../../../shared/botWorkerAgent';
import type { FactoryBotPort, FactoryBotRow } from '../Room/factoryPorts';
import BotAvatar from '../Room/BotAvatar';
import { PresenceDot, botActionsFor, botPresence } from '../Room/BotChips';
import { GroupCard, IconBack, RoundButton } from './BotsParts';
import { SettingField, SettingRow, SettingsPageContext, type SettingsPageState } from './BotSettingsRow';
import { botKindLabel } from '../Room/roomFormat';
import { avatarPickError, pickFolderDialog, repoKeyLabel, templateJob } from '../Settings/FactoryTab';
import { routineScheduleText, routineStateText, useBotRoutines } from '../Schedules/BotRoutines';
import { BotEngineLine, engineName, pickableEngine } from './BotEngineLine';
import { BrainModelFields, WorkerModelFields } from './BotModelLines';
import { BotCommands, BotCommandsSwitch, getBotCommandPort, useBotCommands } from './BotCommands';
import { BotConnections } from './BotConnections';
import { BotRecipeChecklist } from './BotRecipes';
import { BotSkills } from './BotSkills';
import { BotMemory } from './BotMemory';
import { BotConnectedFolders } from './BotConnectedFolders';
import { BotWorkFolder } from './BotWorkFolder';
import { BotWeb, HermesWeb } from './BotWeb';
import { BotEngineError, BotToday, blockerText, parkedText, usdText, workerTimeText } from './BotToday';
import { botBudgetView } from './botBudgetView';
import { CANNOT_DO_MY_HERMES, botCanDo, unusableBrainModel } from './botsProfile';
import { botWakesOn, changedFields, settingsEdits, settingsForm, settingsSave, type BotSettingsForm, type SettingsRowId } from './botSettings';
import { InlineConfirm } from './InlineConfirm';
import { BotAskers, askersLine } from './BotAskers';
import { AskerGrantConfirm } from './AskerGrantConfirm';
import { saveConfirm, type SaveConfirm } from './botAskersForm';
import { botHandles } from '../../../shared/githubMention';
import { getFactorySettingsPort } from '../Room/factoryPorts';
import { useFactoryBots } from '../Room/useFactoryBots';
import { normalizeRepoKey } from '../../../shared/repoKey';
import { DeleteBot, StopBot, useProfilePresenceKey } from './BotsChat';
import type { BotsStopPort } from './botsStop';
import type { BotWorker } from './botsModel';

type T = (key: string, vars?: Record<string, string | number>) => string;

/** The bot port verbs the page uses (absent ones show no control). */
export type BotSettingsPort = Partial<Pick<FactoryBotPort, 'update' | 'act' | 'remove' | 'pickAvatar' | 'setAvatar' | 'workerAgents'>>;

/** The rows under Advanced a link or a refused Save may lead to. */
const ADVANCED_ROWS: readonly SettingsRowId[] = ['workers'];

/** Look around's row (BotLookAround.tsx); nothing until main answers. */
function LookRow({ botId, t }: { botId: string; t: T }) {
  const look = useLookAround(botId);
  if (!look.view) return null;
  return <BotLookAroundRow botId={botId} view={look.view} error={look.error} t={t} onChange={(next) => void look.set(next)} onLookNow={() => void look.lookNow()} />;
}

/** A 14px name over one card of rows. */
function Group({ id, name, children }: { id: string; name: string; children: React.ReactNode }) {
  const nameId = useId();
  return (
    <div data-bot-settings-section={id}>
      <h3 id={nameId} className="wmux-bot-settings-group">{name}</h3>
      <GroupCard aria-labelledby={nameId}>{children}</GroupCard>
    </div>
  );
}

/** The bot on top: its character and name, one live line (its state and
 *  today's turns), what keeps it from new work, and the one Pause / Resume
 *  (Turn on for a bot that is off). */
function PageTop({ row, port, t, readOnly }: { row: FactoryBotRow; port: BotSettingsPort; t: T; readOnly: boolean }) {
  const [busy, setBusy] = useState(false);
  // A bot added from a file asks before its first turn-on (BotFirstOnConfirm).
  const [firstOn, setFirstOn] = useState(false);
  const view = botBudgetView(row.bot, row.status);
  const actions = botActionsFor(row);
  const presence = useProfilePresenceKey(row);
  // One state: off, paused by the owner, parked (its reason under it), or
  // on with its presence.
  const parked = !!row.bot.parked || botPresence(row) === 'parked';
  const pausedByOwner = row.bot.enabled && row.bot.parked?.reason === 'human';
  const state = !row.bot.enabled ? t('botsPage.profile.off')
    : pausedByOwner ? t('botsPage.settings.pausedByYou')
      : parked ? t('room.presence.parked')
        : `${t('botsPage.profile.on')} · ${t(presence)}`;
  const fail = (reason: string) => useStore.getState().pushToast({ message: t('room.bot.actionFailed', { name: row.bot.name, reason }), level: 'error' });
  const run = async (go: () => Promise<{ ok: boolean; message?: string }>) => {
    setBusy(true);
    try {
      const r = await go();
      if (!r.ok) fail(r.message ?? '');
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const act = port.act;
  const update = port.update;
  const button = readOnly ? null
    : !row.bot.enabled ? (update ? { key: 'botsPage.settings.turnOn', id: 'bots-turn-on-bot', go: () => update(row.bot.id, { enabled: true }) } : null)
      : actions.resume ? (act ? { key: 'room.bot.resume', id: 'bots-resume-bot', go: () => act('resume', row.bot.id) } : null)
        : act ? { key: 'botsPage.pause.bot', id: 'bots-pause-bot', go: () => act('park', row.bot.id) } : null;
  const turns = view.lines.find((line) => line.id === 'turnsDay');
  return (
    <div className="wmux-bot-settings-who">
      <BotAvatar bot={row.bot} size={72} t={t} />
      <h2>{row.bot.name}</h2>
      <div role="status">
        <p className="wmux-bot-settings-live">
          <PresenceDot presence={botPresence(row)} />
          <span data-bots-profile-state {...(pausedByOwner ? { 'data-bots-profile-parked': 'human' } : {})}>{state}</span>
          {turns?.id === 'turnsDay' && <span className="tabular-nums">{`· ${t('botsPage.settings.stripTurns', { used: turns.used, max: turns.used + turns.left })}`}</span>}
        </p>
        {view.blocker && !pausedByOwner && (
          <p data-bots-profile-blocker={view.blocker.kind} {...(row.bot.parked ? { 'data-bots-profile-parked': row.bot.parked.reason } : {})}>
            {parkedText(row, t) ?? blockerText(view.blocker, row.bot.name, t)}
          </p>
        )}
      </div>
      {button && (
        <Button size="sm" variant={button.id === 'bots-pause-bot' ? 'secondary' : 'primary'} className="wmux-bot-settings-pause" data-testid={button.id} disabled={busy} onClick={() => (button.id === 'bots-turn-on-bot' && row.bot.fromFile ? setFirstOn(true) : void run(button.go))}>{t(button.key)}</Button>
      )}
      {firstOn && button && (
        <BotFirstOnConfirm name={row.bot.name} triggers={row.bot.triggers} engine={row.bot.engine} template={row.bot.template} importedApp={row.bot.importedFrom?.app} t={t} onCancel={() => setFirstOn(false)} onTurnOn={() => { setFirstOn(false); if (update) void run(() => update(row.bot.id, { enabled: true, fromFileConfirmed: true })); }} />
      )}
    </div>
  );
}

/** The engines a bot's workers may run on, read once (null until read). */
function useWorkerAgents(list: BotSettingsPort['workerAgents']): BotWorkerAgentOption[] | null {
  const [options, setOptions] = useState<BotWorkerAgentOption[] | null>(null);
  useEffect(() => {
    if (!list) return undefined;
    let live = true;
    list().then((o) => { if (live) setOptions(o); }, () => { if (live) setOptions([]); });
    return () => { live = false; };
  }, [list]);
  return options;
}

/** Who the confirm names: the people, the trusted authors, or both. */
function askerLabel(ask: SaveConfirm, trustedCount: number, t: T): string {
  const people = ask.identities.length === 0 ? ''
    : ask.identities.length === 1 ? ask.identities[0]
      : t('botReach.asker.people', { first: ask.identities[0], count: ask.identities.length - 1 });
  const authors = ask.trusted ? t('botReach.asker.trustedAuthors', { count: trustedCount }) : '';
  return people && authors ? t('botReach.asker.and', { a: authors, b: people }) : people || authors;
}

/** The trusted authors (Settings › Factory), read once; null until read. */
function useTrustedAuthors(read: boolean): string[] | null {
  const [list, setList] = useState<string[] | null>(null);
  useEffect(() => {
    const p = getFactorySettingsPort();
    if (!read || !p.available) return undefined;
    let live = true;
    p.get().then((s) => { if (live) setList(s?.trustedAuthors ?? []); }, () => { if (live) setList([]); });
    return () => { live = false; };
  }, [read]);
  return list;
}

export function BotSettingsPage({ openAt, row, workers, workspaceName, t, port, stopPort, readOnly = false, onBack, onDirtyChange, leaveAsk, pickFolder = pickFolderDialog }: {
  /** The row to open at. */
  openAt?: { section?: SettingsRowId; nonce: number } | null;
  row: FactoryBotRow;
  /** Its live workers (the strip's count and the profile's Today). */
  workers: readonly BotWorker[];
  workspaceName: string;
  t: T;
  port: BotSettingsPort;
  stopPort: BotsStopPort;
  /** The bots are off: nothing here edits (Delete bot stays). */
  readOnly?: boolean;
  /** Back to the chat (BotsPage asks first when there are unsaved changes). */
  onBack: () => void;
  onDirtyChange: (dirty: boolean) => void;
  /** A leave waiting on the owner's answer: Discard goes, Keep editing stays. */
  leaveAsk: { onDiscard: () => void; onKeep: () => void } | null;
  pickFolder?: () => Promise<string | null>;
}): React.ReactElement {
  const bot = row.bot;
  const id = bot.id;
  const startingJob = templateJob(botTemplate(bot), t);
  const commandsView = useBotCommands(id);
  const commands = commandsView && (commandsView.available || commandsView.files) ? commandsView.enabled : null;
  const base = useMemo(() => settingsForm(bot, startingJob, commands), [bot, startingJob, commands]);
  const [allEdits, setEdits] = useState<Partial<BotSettingsForm>>({});
  const edits = settingsEdits(base, allEdits);
  const form: BotSettingsForm = { ...base, ...edits };
  const dirty = changedFields(base, edits).length > 0;
  // Words typed into the memory and not saved there: leaving asks too.
  const [memoryDraft, setMemoryDraft] = useState(false);
  const unsaved = dirty || (memoryDraft && !readOnly);
  useEffect(() => { onDirtyChange(unsaved); }, [unsaved, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  const edit = (patch: Partial<BotSettingsForm>) => setEdits((cur) => ({ ...cur, ...patch }));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A bot on the owner's own Hermes starts no wmux workers, gets no
  // connections and schedules no routines: those rows are left out.
  const ownHermes = isOwnHermesEngine(bot.engine);
  const workerOptions = useWorkerAgents(ownHermes ? undefined : port.workerAgents);
  const readRoutines = useBotRoutines();
  const routines = readRoutines && !readRoutines.failed ? readRoutines.routines.filter((r) => r.botId === id) : null;
  const scrollRef = useRef<HTMLDivElement>(null);
  // The row a link, a refused Save or the engine's error leads to.
  const [ask, setAsk] = useState<SettingsPageState['ask']>(null);
  const [advanced, setAdvanced] = useState(false);
  const advancedId = useId();
  const show = (to: SettingsRowId) => {
    if (ADVANCED_ROWS.includes(to)) setAdvanced(true);
    setAsk((cur) => ({ row: to, nonce: (cur?.nonce ?? 0) + 1 }));
  };
  const trusted = useTrustedAuthors(!ownHermes);
  // Every bot it could hand work to, in any workspace.
  const allBots = useFactoryBots(null);
  // Who Save would let in, waiting on the reach confirm.
  const [grantAsk, setGrantAsk] = useState<SaveConfirm | null>(null);
  const repoKey = normalizeRepoKey(bot.repo?.repoKey);
  const whoSaveLetsIn = (): SaveConfirm | null => saveConfirm(base.askers, form.askers, {
    repoKey, repoChanged: !!form.repoFolder, trustedCount: trusted?.length ?? 0,
  });

  // `confirmed`: the confirm's key; a save whose additions changed since asks again.
  const save = async (confirmed?: string) => {
    const plan = settingsSave(bot, base, form, startingJob, t);
    if (!plan.ok) { setError(plan.error); show(plan.row); return; }
    const ask = plan.patch.askers !== undefined || plan.patch.repoFolder ? whoSaveLetsIn() : null;
    if (ask && ask.key !== confirmed) { setGrantAsk(ask); return; }
    setGrantAsk(null);
    setSaving(true);
    setError(null);
    try {
      // The profile first: a refused profile saves no picture either.
      if (Object.keys(plan.patch).length > 0) {
        if (!port.update) return;
        const r = await port.update(id, plan.patch);
        if (!r.ok) { setError(r.message || t('settings.factory.saveFailed')); return; }
      }
      setEdits(({ picture, commands: c }) => ({ ...(picture !== undefined ? { picture } : {}), ...(c !== undefined ? { commands: c } : {}) }));
      if (plan.picture !== undefined && port.setAvatar) {
        const r = await port.setAvatar(id, plan.picture);
        if (!r.ok) { setError(r.message || t('settings.factory.saveFailed')); return; }
      }
      setEdits(({ commands: c }) => (c !== undefined ? { commands: c } : {}));
      if (plan.commands !== undefined) {
        const r = await getBotCommandPort().setEnabled({ botId: id, enabled: plan.commands });
        if (!r.ok) { setError(r.error); return; }
      }
      setEdits({});
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const pickPicture = async () => {
    if (!port.pickAvatar) return;
    try {
      const r = await port.pickAvatar();
      if (r.ok) { edit({ picture: r.avatar }); setError(null); } else { const msg = avatarPickError(r, t); if (msg) setError(msg); }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  const pickRepo = async () => {
    try {
      const folder = await pickFolder();
      if (folder) edit({ repoFolder: folder });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // A link may lead to one row (an approval card's "Open its memory").
  useEffect(() => {
    if (openAt?.section) show(openAt.section);
  // Once, for each time it is asked.
  }, [openAt]);

  // The footer goes with its last change: the focus it held stays on the page.
  const footer = dirty || saving || error !== null || leaveAsk !== null;
  const footRef = useRef<HTMLDivElement>(null);
  const footHeld = useRef(false);
  useEffect(() => {
    const now = document.activeElement;
    // A button that turned off as it was pressed has already lost it.
    if (!footer && footHeld.current && (now === document.body || footRef.current?.contains(now))) scrollRef.current?.focus({ preventScroll: true });
    footHeld.current = false;
  }, [footer]);
  const shownAvatar = form.picture === undefined ? bot.avatar : form.picture ?? undefined;
  const ownJob = !!bot.job;
  const canDo = botCanDo(bot);
  const update = readOnly ? undefined : port.update;
  const currentAgent = bot.workerAgent?.agent ?? '';
  const listedAgents = (workerOptions ?? []).filter((o) => o.agent !== DEFAULT_BOT_WORKER_AGENT || o.agent === form.workerAgent);
  const agentChoices = form.workerAgent && !listedAgents.some((o) => o.agent === form.workerAgent)
    ? [...listedAgents, { agent: form.workerAgent, label: botWorkerAgentLabel(form.workerAgent), installed: false, supported: true }]
    : currentAgent && !listedAgents.some((o) => o.agent === currentAgent)
      ? [...listedAgents, { agent: currentAgent, label: botWorkerAgentLabel(currentAgent), installed: false, supported: true }]
      : listedAgents;
  const agentText = (o: BotWorkerAgentOption): string => {
    if (!o.supported) return t('botsPage.profile.workersUnavailable', { name: o.label });
    return o.installed ? o.label : t('botsPage.profile.workersNotInstalled', { name: o.label });
  };
  const template = botKindLabel(bot, t);
  const wakes = botWakesOn(bot.triggers).map((k) => t(k));
  const searches = isHermesEngine(bot.engine) || form.web === true;
  const unusable = unusableBrainModel(bot.engine);
  const today = botBudgetView(bot, row.status).lines;
  const turnsToday = today.find((line) => line.id === 'turnsDay');
  const costToday = today.find((line) => line.id === 'cost');
  const usedLine = [
    turnsToday?.id === 'turnsDay' && t('botsPage.settings.usedToday', { used: turnsToday.used }),
    costToday?.id === 'cost' && t('botsPage.settings.costToday', { cost: usdText(costToday.dayUsd) }),
  ].filter(Boolean).join(' · ');
  const none = t('botsPage.settings.none');
  const repoName = form.repoFolder ?? (bot.repo ? repoKeyLabel(bot.repo.repoKey) : null);

  return (
    <SettingsPageContext.Provider value={{ locked: readOnly || saving, ask }}>
    <section className="wmux-bots-chat wmux-bots-look wmux-bot-settings" data-bot-settings={id} aria-label={t('botsPage.settings.title', { name: bot.name })}>
      <RoundButton label={t('botsPage.settings.back')} data-bot-settings-back className="wmux-bot-settings-back" onClick={onBack}><IconBack /></RoundButton>
      <div ref={scrollRef} tabIndex={-1} className="wmux-bot-settings-scroll" data-bots-profile={id}>
        <div className="wmux-bot-settings-page">
          <PageTop row={row} port={port} t={t} readOnly={readOnly} />
          <BotEngineError row={row} act={update ? port.act : undefined} t={t} {...(!readOnly && pickableEngine(bot.engine) ? { onChangeEngine: () => show('engine') } : {})} />

          <Group id="canDo" name={t('botsPage.settings.section.canDo')}>
            {!ownHermes && commandsView && form.commands !== null && <BotCommandsSwitch view={commandsView} checked={form.commands} onChange={(v) => edit({ commands: v })} t={t} />}
            {form.web !== null && <BotWeb checked={form.web} onChange={(v) => edit({ web: v })} t={t} />}
            {isHermesEngine(bot.engine) && !ownHermes && <HermesWeb botId={id} apart={botWebApart(bot)} update={update} t={t} />}
            {!ownHermes && <LookRow botId={id} t={t} />}
            {!ownHermes && (
              <SettingRow id="askers" name={t('botsPage.askers.title')} value={t(`botsPage.askers.mode.${form.askers.mode}`)} line={askersLine(bot, form.askers, trusted, t)}>
                <BotAskers bot={bot} value={form.askers} onChange={(next) => edit({ askers: next })} trusted={trusted} t={t} handle={botHandles(allBots.map((r) => r.bot)).get(id)} />
              </SettingRow>
            )}
            <BotHandedPanes botId={id} held t={t} />
            <SettingRow id="all" name={t('botsPage.settings.canDoAll')} line={ownHermes ? <span data-cannot-do>{t(CANNOT_DO_MY_HERMES)}</span> : undefined}>
              <ul className="space-y-1" data-bots-profile-can-do>
                {canDo.map((key) => <li key={key} data-can-do={key}>{t(key)}</li>)}
              </ul>
              {!ownHermes && isHermesEngine(bot.engine) && <p>{t('botsPage.hermes.canDo')}</p>}
            </SettingRow>
          </Group>

          <Group id="connections" name={t('botsPage.settings.section.connections')}>
            {!ownHermes && <BotRecipeChecklist bot={bot} t={t} />}
            {!ownHermes && <BotConnections row={row} t={t} />}
            <SettingRow id="repo" name={t('botsPage.profile.repo')} value={repoName ? <span data-bots-profile-repo-key title={form.repoFolder ?? bot.repo?.repoPath}>{repoName}</span> : none}>
              {!bot.repo && <p data-bots-profile-repo-hint>{t('botsPage.profile.repoHint')}</p>}
              <div data-bots-profile-repo>
                <Button size="sm" variant="secondary" data-testid="bots-profile-repo-change" onClick={() => void pickRepo()}>
                  {t(repoName ? 'settings.factory.addBotChangeFolder' : 'settings.factory.addBotConnectRepo')}
                </Button>
              </div>
            </SettingRow>
            <BotConnectedFolders key={id} botId={id} t={t} searches={searches} />
            <BotWorkFolder botId={id} name={bot.name} t={t} />
          </Group>

          <Group id="memory" name={t('botsPage.settings.section.memory')}>
            <BotMemory row={row} t={t} onDraftChange={setMemoryDraft} />
            <BotSkills row={row} t={t} />
            {!ownHermes && routines && (routines.length === 0
              ? <SettingRow id="routines" name={t('botsPage.settings.routines')} value={none} />
              : (
                <SettingRow id="routines" name={t('botsPage.settings.routines')} value={routines.length === 1 ? routines[0].title : t('botsPage.settings.count', { count: routines.length })}>
                  <ul className="space-y-1" data-bots-profile-routines>
                    {routines.map((r) => (
                      <li key={r.id} data-bot-routine={r.id} className="min-w-0">
                        {/* Opens Schedules with this routine selected, where it is run, paused or
                            deleted. A link, not a button: the row's fieldset is disabled while the
                            page is read-only or saving, and looking at a routine changes nothing. */}
                        <a
                          href="#"
                          className={`block max-w-full truncate rounded text-left hover:underline ${FOCUS_RING} ${r.state !== 'active' ? 'text-[var(--text-muted)]' : ''}`}
                          onClick={(e) => { e.preventDefault(); useStore.getState().openRoutineInSchedules(r.id); }}
                          data-bot-routine-open
                        >
                          {`${r.title} · ${routineScheduleText(r.schedule)} · ${routineStateText(r)}`}
                        </a>
                      </li>
                    ))}
                  </ul>
                </SettingRow>
              ))}
          </Group>

          <Group id="basics" name={t('botsPage.settings.section.basics')}>
            <SettingRow id="name" name={t('botsPage.settings.nameAndPicture')} value={form.name}>
              <div className="flex items-center gap-3">
                <span data-testid="factory-picture-preview" className="inline-flex shrink-0"><BotAvatar bot={{ ...bot, avatar: shownAvatar }} size={36} t={t} /></span>
                <Input id="bot-settings-name" data-testid="bot-settings-name" aria-label={t('settings.factory.botName')} value={form.name} maxLength={BOT_NAME_MAX} onChange={(e) => edit({ name: e.target.value })} className="min-w-0 flex-1" />
              </div>
              {port.pickAvatar && port.setAvatar && (
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="secondary" data-testid="factory-picture-choose" onClick={() => void pickPicture()}>{t('settings.factory.changePicture')}</Button>
                  {shownAvatar && <Button size="sm" variant="ghost" data-testid="factory-picture-remove" onClick={() => edit({ picture: null })}>{t('settings.factory.removePicture')}</Button>}
                </div>
              )}
            </SettingRow>
            <SettingRow id="job" name={t('botsPage.profile.job')} value={startingJob && form.job.trim() === startingJob.trim() ? template : form.job.trim().split('\n')[0] || none}>
              <textarea
                id="bot-settings-job"
                data-testid="bots-profile-job-input"
                aria-label={t('botsPage.profile.job')}
                value={form.job}
                rows={5}
                maxLength={BOT_JOB_MAX}
                placeholder={t('botsPage.profile.noJob')}
                onChange={(e) => edit({ job: e.target.value })}
                onKeyDown={(e) => e.stopPropagation()}
                className={`ui-input ${FOCUS_RING}`}
              />
              <p data-bots-profile-job-default={ownJob ? undefined : ''}>{ownJob || !startingJob ? t('botsPage.settings.jobHint') : t('botsPage.settings.jobStarting', { template })}</p>
              {bot.job && <SavedFromLine botId={id} texts={[bot.job]} t={t} disabled={readOnly || form.job !== bot.job} />}
            </SettingRow>
            <SettingRow id="engine" name={t('botsPage.engine.label')} value={engineName(bot.engine, t)} line={unusable !== null ? t('botsPage.models.storedInvalid', { model: unusable }) : undefined}>
              <BotEngineLine row={row} t={t} />
              <SettingField label={t('botsPage.models.thinksOn')}>
                <BrainModelFields engine={bot.engine} model={form.brainModel} effort={form.brainEffort} onModel={(m) => edit({ brainModel: m })} onEffort={(e) => edit({ brainEffort: e })} t={t} />
              </SettingField>
            </SettingRow>
            <SettingRow id="limits" name={t('botsPage.settings.section.limits')} value={t('botsPage.settings.turnsADay', { count: form.perDay })} line={usedLine || undefined}>
              <div className="flex flex-wrap gap-3">
                {([
                  ['perDay', 'settings.factory.turnsPerDay', undefined],
                  ['perHour', 'settings.factory.turnsPerHour', t('settings.factory.noHourlyLimit')],
                  ['workers', 'settings.factory.workers', undefined],
                ] as const).filter(([key]) => !(ownHermes && key === 'workers')).map(([key, label, placeholder]) => (
                  <SettingField key={key} label={t(label)} htmlFor={`bot-settings-${key}`}>
                    <Input
                      id={`bot-settings-${key}`}
                      data-testid={`bot-settings-${key}`}
                      type="number"
                      min={0}
                      value={form[key]}
                      {...(placeholder ? { placeholder } : {})}
                      onChange={(e) => edit({ [key]: e.target.value })}
                    />
                  </SettingField>
                ))}
              </div>
              {!ownHermes && <p>{t('botsPage.settings.limitsHint', { time: workerTimeText(Math.round(bot.budget.maxWorkerHoursPerDay * 60), t) })}</p>}
              <BotToday row={row} liveWorkers={workers.length} t={t} workerLines={!ownHermes} />
            </SettingRow>
          </Group>

          <Group id="more" name={t('botsPage.settings.section.more')}>
            {!readOnly && (
              <div className="wmux-bot-settings-act">
                <StopBot row={row} port={stopPort} t={t} />
                {/* Beside the Pause on top: what this one does more. */}
                {stopPort.stopBot && bot.enabled && <p data-stop-line className="wmux-bot-settings-line">{t('botsPage.settings.stopLine')}</p>}
              </div>
            )}
            <button type="button" data-bot-settings-advanced aria-expanded={advanced} aria-controls={advancedId} onClick={() => setAdvanced((v) => !v)} className={`wmux-bot-settings-head ${FOCUS_RING}`}>
              <span className="wmux-bot-settings-text">
                <span className="wmux-bot-settings-name">{t('botsPage.settings.section.advanced')}</span>
                <span className="wmux-bot-settings-line">{t(ownHermes ? 'botsPage.settings.advancedLineOwn' : 'botsPage.settings.advancedLine')}</span>
              </span>
              <span aria-hidden="true" className="wmux-bot-settings-chevron" data-open={advanced || undefined}><Icon size={14}><polyline points="5.2,3 9.2,7 5.2,11" /></Icon></span>
            </button>
          </Group>

          <div id={advancedId} hidden={!advanced} className="wmux-bot-settings-advanced">
            <GroupCard data-bot-settings-section="advanced" aria-label={t('botsPage.settings.section.advanced')}>
              {!ownHermes && (
                <SettingRow id="workers" name={t('botsPage.settings.workers')} value={botWorkerAgentLabel(form.workerAgent || DEFAULT_BOT_WORKER_AGENT)}>
                  <SettingField label={t('botsPage.profile.workersRunOn')} htmlFor="bot-settings-workers-engine">
                    <Select
                      id="bot-settings-workers-engine"
                      data-testid="bots-profile-workers-engine"
                      value={form.workerAgent}
                      disabled={!port.workerAgents || workerOptions === null}
                      onChange={(e) => edit({ workerAgent: e.target.value, workerModel: '', workerEffort: '' })}
                    >
                      <option value="">{t('botsPage.profile.workersDefault', { name: botWorkerAgentLabel(DEFAULT_BOT_WORKER_AGENT) })}</option>
                      {agentChoices.map((o) => <option key={o.agent} value={o.agent} disabled={!o.installed || !o.supported}>{agentText(o)}</option>)}
                    </Select>
                  </SettingField>
                  <SettingField label={t('botsPage.models.workerModel')}>
                    <WorkerModelFields agent={form.workerAgent} model={form.workerModel} effort={form.workerEffort} onModel={(m) => edit({ workerModel: m })} onEffort={(e) => edit({ workerEffort: e })} t={t} />
                  </SettingField>
                </SettingRow>
              )}
              {!ownHermes && (
                <SettingRow id="wakes" name={t('botsPage.settings.wakesOn')} value={t('botsPage.settings.count', { count: wakes.length })}>
                  <p data-bot-settings-wakes>{wakes.join(' · ')}</p>
                </SettingRow>
              )}
              {!ownHermes && <BotCommands row={row} t={t} />}
              <BotHandedPanes botId={id} held={false} t={t} />
              <SettingRow id="workspace" name={t('botsPage.profile.workspace')} value={<span data-bot-settings-workspace>{workspaceName}</span>} />
              {!readOnly && <BotExportRow botId={id} t={t} />}
              {port.remove && (
                <div className="wmux-bot-settings-act">
                  <p className="wmux-bot-settings-line">{t('botsPage.settings.deleteLine')}</p>
                  <DeleteBot row={row} port={{ remove: port.remove }} t={t} />
                </div>
              )}
            </GroupCard>
          </div>
        </div>
      </div>
      {!readOnly && (
        <div
          ref={footRef}
          hidden={!footer}
          className="wmux-bot-settings-foot"
          data-bot-settings-foot
          onFocus={() => { footHeld.current = true; }}
          onBlur={(e) => { if (e.relatedTarget) footHeld.current = false; }}
        >
          {leaveAsk ? (
            <div className="w-full">
              <InlineConfirm
                text={t('botsPage.settings.leaveConfirm', { name: bot.name })}
                confirmLabel={t('botsPage.settings.discard')}
                cancelLabel={t('botsPage.settings.keepEditing')}
                busy={false}
                onConfirm={leaveAsk.onDiscard}
                onCancel={leaveAsk.onKeep}
                testId="bot-settings-leave"
                tone="primary"
              />
            </div>
          ) : (
            <>
              <span className="min-w-0 flex-1 text-[12px] text-[var(--text-muted)]">
                {error ? <span role="alert" className="text-[var(--accent-red)]">{error}</span> : t('botsPage.settings.applyNext')}
              </span>
              <Button size="sm" variant="ghost" data-testid="bot-settings-cancel" disabled={!(dirty || error) || saving} onClick={() => { setEdits({}); setError(null); }}>{t('settings.factory.cancel')}</Button>
              <Button size="sm" variant="primary" data-testid="bot-settings-save" disabled={!dirty || saving || !port.update} onClick={() => void save()}>{t('settings.factory.save')}</Button>
            </>
          )}
        </div>
      )}
      {grantAsk && (
        <AskerGrantConfirm
          t={t}
          botId={id}
          botName={bot.name}
          facts={{
            identity: askerLabel(grantAsk, trusted?.length ?? 0, t),
            repoKey: repoKey ?? '',
            otherBots: allBots.filter((b) => b.bot.id !== id).length,
            onlyMe: grantAsk.onlyMe,
          }}
          busy={saving}
          onConfirm={() => void save(grantAsk.key)}
          onCancel={() => setGrantAsk(null)}
        />
      )}
    </section>
    </SettingsPageContext.Provider>
  );
}
