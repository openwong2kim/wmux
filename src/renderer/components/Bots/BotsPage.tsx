// ─── The Bots rail page (owner decision 2026-10-13) ──────────────────────
//
// The factory's bots, as a messenger: a conversation list on the left (search
// and "+" in its header — Add bot, New group chat; each row an avatar, the
// name and a one-line preview of the newest message, a needs-you badge on a
// bot that waits on the owner) and the selected conversation as a chat on
// the right (BotsChat). The list holds each bot's 1:1 and the group chats
// the owner made (owner decision 2026-10-15: no workspace has a room by
// itself), by latest activity; nothing is pinned. A deleted bot's kept 1:1
// sits under Archive, folded, at the list's foot (owner decision
// 2026-10-21). Add team ("+" › Add team) makes the bots a workspace's team
// is missing, then offers "Make a group chat with this team". On a narrow
// sheet the list comes first and a conversation opens over it with a back
// button.
//
// The page covers the whole sheet, the room dock included: the conversation
// is the page here. Everything shown is derived from the room, bot and
// fan-out stores (botsModel.ts); the page owns no data.
//
// With no bot yet the page is one centred panel (2026-10-14, like a
// messenger's first run): "Name your first bot", a name and Start, which
// turns the bots on if they are off and adds the bot to the current
// workspace; its 1:1 opens at once, "Starting…" until its greeting arrives.
// When the Claude engine cannot sign in, the panel says why and offers
// Log in to Claude or a Claude API key typed in place, or installs Claude Code,
// and Start waits. "+" is always there; adding a bot while
// the bots are off turns them on after one inline confirm. With the bots off
// and some added, the page stays: the conversations and live workers
// read-only under a "Bots are off" banner with Turn bots on. The header's
// menu holds Stop all bots (an inline confirm).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../../stores';
import { useT } from '../../hooks/useT';
import { selectWorkspaceIdName } from '../../stores/selectors/workspaceProjections';
import { isTimelineLoaded, loadRoomActors, refreshRoomStatus, roomsApi, type RoomsApi } from '../../hooks/useRoomSync';
import { dmThreadBot, dmThreadId, groupThreadGroup, type RoomCard, type ThreadId } from '../../../shared/room';
import { withoutMessageLinks } from '../../../shared/messageLink';
import { timelineKey } from '../../stores/slices/roomSlice';
import { FOCUS_RING } from '../focusRing';
import Button from '../ui/Button';
import { IconMoreHorizontal, IconPlus, IconSearch } from '../icons';
import { IconBack, RoundButton } from './BotsParts';
import { workingLine } from './botsLive';
import Popover from '../ui/Popover';
import { getFactoryBotPort, getFactorySettingsPort, type FactoryBotPort, type FactoryBotRow, type FactorySettingsPort } from '../Room/factoryPorts';
import Dialog, { DialogBody, DialogHeader } from '../ui/Dialog';
import Input from '../ui/Input';
import { AddBotForm, AddBotRepoRow, addBotBlockedReason, attachFolders, pickFolderDialog, teamNames, teamPlan, useAddBotRepo } from '../Settings/FactoryTab';
import { TEAM_TEMPLATES } from '../../../shared/botCreate';
import { PresenceDot, botPresence } from '../Room/BotChips';
import { actorLabel, formatCardTime, wordedCard } from '../Room/roomFormat';
import BotAvatar from '../Room/BotAvatar';
import { RoomAvatar } from './BotsAvatar';
import BotsWorkerTree, { TreeToggle } from './BotsWorkerTree';
import { mergeChatSearch, useBotsChatSearch } from './useBotsChatSearch';
import { BotsChat, BotsNeedsYou, NeedsYouIcon, type LinkedMessage } from './BotsChat';
import { BotSettingsPage } from './BotSettingsPage';
import { startDraft } from './botsDrafts';
import { createBot, openFactorySettings, turnBotsOn } from './botsAddBot';
import { confirmBotsAlreadyOn, useBotsPlanConsent } from './BotsPlanConsent';
import { showWorkspaces } from '../../utils/showWorkspaces';
import { selectBotTaskOwners, withoutBotTasks } from '../Sidebar/botTasks';
import { NewBotFolders, useNewBotFolders } from './BotConnectedFolders';
import { WorksIn } from './WorksIn';
import { FirstBotEngine, pushAwayToast } from './FirstBotEngine';
import { bridgeClaudeAuthPort, type ClaudeAuthPort } from '../Settings/ClaudeAuthSection';
import { blocksStart, bridgeEnginePort, useEngineReadiness, type EnginePort } from './botsEngine'
import { isValidWslDistroName, isWslShellPath } from '../../../shared/wslDistro';
import { BOT_NAME_MAX, isCoordinatorBot, normalizeBotName, type BotProfile } from '../../../shared/bot';
import { listedWorkspaces } from '../../../shared/pcRail';
import { allRoomCards, botConversationId, conversationCards, groupConversationId, groupViewCards, folderMark, roomCardsByWorkspace, splitFolders, type Conversation } from './botsModel';
import { getBotFolderPort, type BotFolderPort } from '../Room/botFolders';
import { BotFolderMenu, FolderActionsMenu, FolderHeader, FolderNameInput, NeedsBadge, UnreadBadge, menuKeyPoint } from './BotFolderUi';
import { useBotFolderSelection } from './useBotFolderSelection';
import { UNFILED_DROP, useBotFolderDrag } from './useBotFolderDrag';
import BotsGroupsRepairDialog from './BotsGroupsRepairDialog';
import BotsGroupDialog, { type GroupDialogStart } from './BotsGroupDialog';
import { getBotGroupPort, type BotGroupPort } from '../Room/botGroups';
import type { BotGroup } from '../../../shared/botGroup';
import { unreadCount } from './botsTimeline';
import { BOTS_SESSION_START } from '../../stores/slices/roomSlice';
import { loadWholeThread, useBots, useBotsSync } from './useBots';
import { useBotRoutines } from '../Schedules/BotRoutines';
import { botsStopPort, offRoutinesText, restConfirmText, restingByStopAll, resumeAllBots, stopAllSummary, toastStoppedWork, type BotsStopPort } from './botsStop';
import { InlineConfirm } from './InlineConfirm';
import GuestBotsDialog, { type GuestConversationOption } from './GuestBotsDialog';
import { getGuestBotPort, type GuestBotPort } from './guestBots';
import { firstBotName, lastBotsConversation, rememberBotsConversation, rememberFirstBotName } from './botsSelection';
import { NEEDS_YOU_ID, needsYouHome } from './botsNeedsYou';
import './bots.css';

type T = ReturnType<typeof useT>;

/** A conversation's name: the bot's own, or the group's (a group made from
 *  a workspace's room: the workspace's). */
export function conversationTitle(c: Conversation, workspaceName: (id: string) => string | null): string {
  if (c.kind === 'bot') return c.row.bot.name;
  return c.group.name || (workspaceName(c.workspaceId) ?? c.workspaceId);
}

/** The card a row's preview and time show: the newest message, or a bot's
 *  newer post in a group chat. Pure. */
export function previewCard(c: Conversation): RoomCard | null {
  if (c.kind === 'bot' && c.elsewhere) return c.elsewhere.card;
  return c.last;
}

/** The row's one-line preview of the newest message: for a bot whose
 *  newest post is in a group chat, that post, prefixed with the group's
 *  name. Pure. */
export function conversationPreview(
  c: Conversation,
  t: (key: string, vars?: Record<string, string | number>) => string,
  bots: readonly FactoryBotRow[],
  actors: Readonly<Record<string, { role: FactoryBotRow['bot']['role'] }>> = {},
  titleOf: (conversationId: string) => string | null = () => null,
): string {
  if (c.kind === 'bot' && c.elsewhere) {
    const group = titleOf(c.elsewhere.conversationId);
    const text = wordedCard(c.elsewhere.card, t)?.title ?? withoutMessageLinks(c.elsewhere.card.title);
    return group ? t('botsPage.inGroup', { group, text }) : text;
  }
  const last: RoomCard | null = c.last;
  if (!last) return t('botsPage.noMessages');
  if (last.actor.kind === 'human') return t('botsPage.you', { text: last.title });
  // A card main words by its code (a question about a key) is in the reader's language here too.
  const text = wordedCard(last, t)?.title ?? withoutMessageLinks(last.title);
  if (c.kind === 'room' && last.actor.kind === 'bot') return `${actorLabel(last.actor, t, bots, actors)}: ${text}`;
  return text;
}

/** A bot just added is "starting" until its first message arrives (its
 *  greeting), unless its turn failed. Pure. */
export function isStillStarting(c: Conversation | undefined): boolean {
  if (!c) return true;
  return c.kind === 'bot' && c.last === null && !c.row.status?.lastError;
}

/** After this long a new bot's chat opens even without its greeting. */
const STARTING_MAX_MS = 120_000;

function ConversationRow({ c, title, preview, at, selected, t, onSelect, now, unread = 0, toggleRoom = false, picked = false }: {
  c: Conversation; title: string; preview: string;
  /** When the message shown was written; null for none. */
  at: number | null;
  selected: boolean; t: T; onSelect: (e: React.MouseEvent) => void; now?: number;
  /** In a multi-selection with the open bot: the same highlight, though not the open row. */
  picked?: boolean;
  /** The workers' fold toggle sits at the end of the preview line. */
  toggleRoom?: boolean;
  /** Bot messages after the conversation was last read (this session). */
  unread?: number;
}) {
  const needsText = c.needsYou > 0 ? t('sidebar.fleetNeedsYou', { count: c.needsYou }) : '';
  const unreadText = c.needsYou <= 0 && unread > 0 ? t('botsPage.chat.unread', { count: unread }) : '';
  const name = [title, needsText, unreadText, preview].filter(Boolean).join(', ');
  // A deleted bot's 1:1: read-only, its name muted, no presence.
  const removed = c.kind === 'bot' && c.removed === true;
  // Only a bot that takes no work wears a dot: working and resting are words.
  const presence = c.kind === 'bot' && !removed ? botPresence(c.row) : null;
  return (
    <button
      type="button"
      data-bots-row={c.id}
      data-bots-kind={c.kind}
      data-bots-removed={removed ? 'true' : undefined}
      data-bots-picked={picked ? 'true' : undefined}
      aria-current={selected ? 'true' : undefined}
      aria-label={name}
      onClick={onSelect}
      className={`wmux-bots-row-button ${selected || picked ? 'is-selected' : ''} ${FOCUS_RING}`}
    >
      <span className="relative shrink-0">
        {c.kind === 'bot' ? <BotAvatar bot={c.row.bot} size={40} working={presence === 'running'} /> : <RoomAvatar bots={c.bots} size={40} />}
        {(presence === 'parked' || presence === 'stopped') && (
          <span className="absolute -right-0.5 -bottom-0.5 inline-flex rounded-full bg-[var(--bg-mantle)] p-[2px]"><PresenceDot presence={presence} /></span>
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-1.5">
          <span className={`wmux-bots-row-name ${removed ? 'is-removed' : ''}`}>{title}</span>
          {at !== null && <span className="wmux-bots-row-time">{formatCardTime(at, now)}</span>}
        </span>
        <span className={`flex items-center gap-1.5 ${toggleRoom ? 'pr-[34px]' : ''}`}>
          <span className={`wmux-bots-row-line ${unread > 0 ? 'is-unread' : ''}`}>{preview}</span>
          <NeedsBadge count={c.needsYou} />
          {c.needsYou <= 0 && <UnreadBadge count={unread} />}
        </span>
      </span>
    </button>
  );
}

/** The bots-off banner: the page is read-only until Turn bots on turns the
 *  bots back on (the factory setting, as Settings writes it). */
function PausedBanner({ t, settings, confirmOn }: { t: T; settings: FactorySettingsPort; confirmOn: () => Promise<boolean> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      if ((await turnBotsOn(settings, confirmOn)) === 'failed') setError(t('settings.factory.notStarted'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="wmux-bots-banner" data-bots-paused role="status">
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-[var(--title-weight,500)] text-[var(--text-main)]">{t('botsPage.paused')}</div>
        <div className="truncate text-[12px] text-[var(--text-muted)]">{error ?? t('botsPage.pausedDetail')}</div>
      </div>
      {settings.available ? (
        <Button size="sm" variant={busy ? 'secondary' : 'primary'} data-bots-run disabled={busy} onClick={() => void run()}>{t('botsPage.runBots')}</Button>
      ) : (
        <Button size="sm" variant="secondary" data-bots-open-settings onClick={openFactorySettings}>{t('botsPage.openSettings')}</Button>
      )}
    </div>
  );
}

/** The engine's state as the first screen's one line, or null when it does
 *  not hold Start back. */
function engineLine(r: ReturnType<typeof useEngineReadiness>['readiness'], t: T): string | null {
  if (!blocksStart(r)) return null;
  if (r?.reason === 'claude-not-installed') return t('botsPage.onboarding.notInstalled');
  if (r?.reason === 'claude-key-missing') return t('botsPage.onboarding.keyMissing');
  if (r?.reason === 'claude-unusable') return t('botsPage.onboarding.unusable');
  return t('botsPage.onboarding.notLoggedIn');
}

/** Where a bot's workers run when the default shell is WSL (Windows): the
 *  chosen distro while it is installed, '' for the system default (no
 *  choice, a choice no longer installed, or the installed list not read
 *  yet: pane launch falls back the same way), or null when workers run
 *  natively. Pure. */
export function wslWorkersDistro(platform: string | undefined, defaultShell: string | undefined, distro: string | undefined, installed: readonly string[] | null): string | null {
  if (platform !== 'win32' || !isWslShellPath(defaultShell)) return null;
  return isValidWslDistroName(distro) && !!installed?.includes(distro) ? distro : '';
}

/** The first screen's WSL copy: claude found in WSL (`found`) and workers
 *  in WSL (`workers`, see wslWorkersDistro) together are one line, since
 *  "Bots need the Windows version" beside "workers use the one in WSL" reads
 *  as a contradiction. Pure. */
export function firstScreenWslLines(found: string | undefined, workers: string | null): { engine: { key: 'botsPage.onboarding.wslClaude' | 'botsPage.onboarding.wslClaudeAndWorkers'; distro: string } | null; workers: string | null } {
  if (!found) return { engine: null, workers };
  return { engine: { key: workers !== null ? 'botsPage.onboarding.wslClaudeAndWorkers' : 'botsPage.onboarding.wslClaude', distro: found }, workers: null };
}

/** The workers' WSL distro for this window (see wslWorkersDistro): reads
 *  the installed list once a named choice needs checking. */
function useWslWorkersDistro(): string | null {
  const { shell, distro } = useStore(useShallow((s) => ({ shell: s.defaultShell, distro: s.defaultWslDistro })));
  const platform = window.electronAPI?.platform;
  const applies = wslWorkersDistro(platform, shell, distro, null) !== null;
  const [installed, setInstalled] = useState<readonly string[] | null>(null);
  useEffect(() => {
    if (!applies || !distro) return undefined;
    let live = true;
    void window.electronAPI?.shell?.wslDistros?.()
      .then((list) => { if (live && Array.isArray(list)) setInstalled(list); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [applies, distro]);
  return wslWorkersDistro(platform, shell, distro, installed);
}

/** One muted line: with WSL as the default shell, workers run the Claude
 *  Code signed in there, not the one this page checks. */
function WslWorkersLine({ t, where, className }: { t: T; where: string | null; className?: string }) {
  if (where === null) return null;
  return (
    <p data-bots-wsl-workers className={`text-[11px] leading-snug text-[var(--text-muted)] ${className ?? ''}`}>
      {where ? t('botsPage.wslWorkers', { distro: where }) : t('botsPage.wslWorkersDefault')}
    </p>
  );
}

/** The list header's copy of the line. */
function ListWslWorkersLine({ t }: { t: T }) {
  return <WslWorkersLine t={t} where={useWslWorkersDistro()} className="mx-3 mb-2" />;
}

/** The first screen, with no bot yet: name a bot and Start (DESIGN.md ›
 *  Bots › First run). The page is reached with the bots on; Start adds the
 *  bot to the current workspace (turning the bots on first only if they went
 *  off meanwhile). */
function FirstBotPanel({ t, workspace, botPort, settings, confirmOn, on, engine, auth, onStarted, onTeam, onRecipe, rows = [] }: {
  t: T;
  workspace: { id: string; name: string } | null;
  botPort: FactoryBotPort;
  /** The bots main lists (none enabled here): Add team names around them. */
  rows?: readonly FactoryBotRow[];
  settings: FactorySettingsPort;
  /** The plan consent, asked when turning the bots on needs it. */
  confirmOn: () => Promise<boolean>;
  on: boolean;
  engine: EnginePort;
  auth: ClaudeAuthPort;
  onStarted: (bot: BotProfile) => void;
  /** A team was added: the page offers a group chat with it. */
  onTeam: (team: readonly BotProfile[]) => void;
  /** Opens the full Add bot form, where a recipe is picked. */
  onRecipe: () => void;
}) {
  // Installing or signing in leaves the page: the name typed is still there on
  // the way back.
  const [name, setName] = useState(firstBotName);
  useEffect(() => rememberFirstBotName(name), [name]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { readiness, checking, recheck, login } = useEngineReadiness(engine);
  // How bots sign in is a setting: ask again when main pushes a change, its
  // settings loading after this page opened included.
  useEffect(() => botPort.subscribe(recheck), [botPort, recheck]);
  const repo = useAddBotRepo(botPort, rows, workspace?.id ?? '', pickFolderDialog);
  const folders = useNewBotFolders(t);
  const typed = normalizeBotName(name);
  const blocked = addBotBlockedReason({ canCreate: !!botPort.create, workspaceId: workspace?.id ?? '', name, jobOk: true, repoPending: repo.pending });
  const engineText = engineLine(readiness, t);
  const wslFound = engineText && readiness?.reason === 'claude-not-installed' ? readiness.wslClaudeDistro : undefined;
  const workersDistro = useWslWorkersDistro();
  const wslLines = firstScreenWslLines(wslFound, workersDistro);
  // Start waits for the engine's first answer (a build that cannot ask never waits).
  const engineUnanswered = !!engine.readiness && readiness === null;
  // Start and Add a team also wait for main's repository answer (a bot made
  // before it would miss the workspace's repository).
  // Start waits too while a picked folder is looked at.
  const startable = !busy && !folders.busy && !blocked && !engineText && !engineUnanswered && !repo.pending;
  // Add a team: the five team bots here at once, with no name to type; the
  // same readiness as Start, and its lead's chat opens.
  const teamable = !busy && !!workspace && !!botPort.createTeam && !engineText && !engineUnanswered && !repo.pending;
  const names = teamNames(t);
  const plan = teamPlan(rows, workspace?.id ?? '', t);

  const start = async () => {
    if (!startable || !typed || !workspace) return;
    setBusy(true);
    setError(null);
    try {
      if (!on) {
        const r = await turnBotsOn(settings, confirmOn);
        if (r === 'declined') return;
        if (r !== 'on') { setError(t('settings.factory.notStarted')); return; }
      }
      const r = await createBot(botPort, { workspaceId: workspace.id, name: typed, ...repo.request });
      if (r.ok) {
        await attachFolders(folders, r.bot, true, t);
        rememberFirstBotName('');
        onStarted(r.bot);
      }
      else setError(r.message || t('settings.factory.addBotFailed'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const startTeam = async () => {
    if (!teamable || !workspace || !botPort.createTeam) return;
    setBusy(true);
    setError(null);
    try {
      if (!on) {
        const r = await turnBotsOn(settings, confirmOn);
        if (r === 'declined') return;
        if (r !== 'on') { setError(t('settings.factory.notStarted')); return; }
      }
      const r = await botPort.createTeam({ workspaceId: workspace.id, names: plan.names, ...repo.request });
      if (!r.ok) setError(r.message || t('settings.factory.addTeamFailed'));
      else if (r.bots.length === 0) setError(t('settings.factory.addTeamWhole'));
      else {
        onTeam(r.bots);
        // Only a lead made here greets: its chat opens, starting.
        const lead = r.bots.find((b) => isCoordinatorBot(b));
        if (lead) onStarted(lead);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  // main opens the sign-in in a terminal tab of the current workspace: the
  // page steps aside to it and asks again when the owner comes back.
  const loginNow = async () => {
    setError(null);
    try {
      await login();
      const st = useStore.getState();
      pushAwayToast(t('botsPage.onboarding.loginOpened'), t);
      showWorkspaces(st);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  const shownError = error ?? repo.error;

  return (
    <div className="flex flex-1 items-center justify-center overflow-y-auto px-4 py-8" data-bots-first-run>
      <div className="flex w-full max-w-[440px] flex-col gap-3 rounded-[12px] border border-[var(--line)] bg-[var(--bg-base)] p-6">
        <div>
          <h1 className="text-[16px] font-[var(--title-weight,500)] text-[var(--text-main)]">{t('botsPage.onboarding.title')}</h1>
          <p className="mt-1 text-[12px] leading-snug text-[var(--text-muted)]">
            {workspace ? t('botsPage.onboarding.detail', { workspace: workspace.name }) : t('botsPage.onboarding.detailAny')}
          </p>
        </div>
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => { e.preventDefault(); void start(); }}
        >
          <Input
            data-bots-first-name
            autoFocus
            value={name}
            maxLength={BOT_NAME_MAX}
            aria-label={t('botsPage.onboarding.title')}
            placeholder={t('settings.factory.addBotNamePlaceholder')}
            onChange={(e) => setName(e.target.value)}
            className="min-w-0 flex-1 text-[13px]"
          />
          <Button type="submit" size="sm" variant={startable ? 'primary' : 'secondary'} data-bots-first-start disabled={!startable}>
            {t('botsPage.onboarding.start')}
          </Button>
        </form>
        {workspace && (
          <div className="flex flex-col gap-2" data-bots-first-places>
            <WorksIn name={name} t={t} />
            <NewBotFolders state={folders} t={t} disabled={busy} />
            <AddBotRepoRow view={repo.view} t={t} busy={busy} onChoose={() => void repo.choose()} onNone={repo.chooseNone} onRecheck={repo.recheck} />
          </div>
        )}
        <p data-bots-web-note className="text-[11px] leading-snug text-[var(--text-muted)]">{t('bots.web.newBots')}</p>
        {/* The other ways to begin are quiet links, so Start stays the one
            action the card leads with. */}
        {workspace && (
          <div className="flex flex-wrap items-center gap-x-1 text-[12px] text-[var(--text-muted)]">
            {botPort.createTeam && (
              <>
                <button
                  type="button"
                  data-bots-first-team
                  disabled={!teamable}
                  title={t('settings.factory.addTeamHint', { names: TEAM_TEMPLATES.map((tpl) => names[tpl]).join(', '), lead: names.coordinator })}
                  onClick={() => void startTeam()}
                  className={`hover:text-[var(--text-main)] disabled:opacity-50 disabled:hover:text-[var(--text-muted)] ${FOCUS_RING}`}
                >
                  {t('botsPage.onboarding.addTeam')}
                </button>
                <span aria-hidden="true">·</span>
              </>
            )}
            <button
              type="button"
              data-bots-first-recipe
              disabled={busy}
              onClick={onRecipe}
              className={`hover:text-[var(--text-main)] disabled:opacity-50 ${FOCUS_RING}`}
            >
              {t('botsPage.onboarding.fromRecipe')}
            </button>
          </div>
        )}
        {blocked && name.trim() !== '' && <p data-bots-first-blocked className="text-[11px] text-[var(--text-muted)]">{t(blocked, { max: BOT_NAME_MAX })}</p>}
        {!workspace && <p data-bots-first-blocked className="text-[11px] text-[var(--text-muted)]">{t('settings.factory.addBotNeedWorkspace')}</p>}
        <FirstBotEngine
          t={t}
          text={engineText}
          readiness={readiness}
          checking={checking}
          recheck={recheck}
          {...(engine.login ? { onLogin: () => void loginNow() } : {})}
          workersHere={workersDistro === null}
          auth={auth}
          settings={settings}
        />
        {wslLines.engine && (
          <p data-bots-engine-wsl className="text-[11px] leading-snug text-[var(--text-muted)]">{t(wslLines.engine.key, { distro: wslLines.engine.distro })}</p>
        )}
        <WslWorkersLine t={t} where={wslLines.workers} />
        {shownError && <p role="alert" data-bots-first-error className="text-[12px] text-[var(--accent-red)]">{shownError}</p>}
      </div>
    </div>
  );
}

/** A bot just added, before its greeting: its chat's place, saying so. */
function StartingChat({ bot, t, onBack }: { bot: BotProfile; t: T; onBack: () => void }) {
  return (
    <section className="wmux-bots-chat wmux-bots-look" data-bots-chat={botConversationId(bot.id)} data-bots-starting aria-label={bot.name}>
      <div className="wmux-bots-hero">
        <RoundButton label={t('botsPage.back')} data-bots-back className="wmux-bots-hero-back" onClick={onBack}><IconBack /></RoundButton>
        <span className="wmux-bots-who" role="status">
          <span className="wmux-bots-who-open"><BotAvatar bot={bot} size={38} /><span className="wmux-bots-who-name">{bot.name}</span></span>
          <span className="wmux-bots-who-live">{t('botsPage.add.starting', { name: bot.name })}</span>
        </span>
      </div>
      <p className="flex flex-1 items-center justify-center px-6 text-center text-[var(--text-muted)]">{t('botsPage.add.startingDetail')}</p>
    </section>
  );
}

/** The list header's menu: Stop all bots (only when main offers it). */
function HeaderMenu({ t, onStopAll, onResumeAll, onGuests }: { t: T; onStopAll: (() => void) | null; onResumeAll: (() => void) | null; onGuests: (() => void) | null }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!wrapRef.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);
  const close = () => { setOpen(false); buttonRef.current?.focus(); };
  return (
    <span ref={wrapRef} className="relative inline-flex">
      <RoundButton ref={buttonRef} quiet label={t('botsPage.menu')} open={open} data-bots-menu aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <IconMoreHorizontal size={18} />
      </RoundButton>
      {open && (
        <Popover
          role="menu"
          aria-label={t('botsPage.menu')}
          className="absolute right-0 top-full z-40 mt-1 min-w-[180px]"
          onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }}
        >
          {onGuests && (
            <button
              type="button"
              role="menuitem"
              data-bots-guests
              autoFocus
              onClick={() => { setOpen(false); onGuests(); }}
              className={`ui-section-row w-full text-left text-[13px] text-[var(--text-main)] ${FOCUS_RING}`}
            >
              {t('botsPage.guest.menu')}
            </button>
          )}
          {onResumeAll && (
            <button
              type="button"
              role="menuitem"
              data-bots-resume-all
              autoFocus={!onGuests}
              onClick={() => { close(); onResumeAll(); }}
              className={`ui-section-row w-full text-left text-[13px] text-[var(--text-main)] ${FOCUS_RING}`}
            >
              {t('botsPage.stop.resumeAll')}
            </button>
          )}
          {onStopAll && (
            <button
              type="button"
              role="menuitem"
              data-bots-stop-all
              autoFocus={!onGuests && !onResumeAll}
              onClick={() => { setOpen(false); onStopAll(); }}
              className={`ui-section-row w-full text-left text-[13px] text-[var(--accent-red)] ${FOCUS_RING}`}
            >
              {t('botsPage.stop.all')}
            </button>
          )}
        </Popover>
      )}
    </span>
  );
}

/** "+": Add bot, Add team, New group chat or New folder. */
function AddMenu({ t, onAddBot, onAddTeam, onNewGroup, onNewFolder }: { t: T; onAddBot: () => void; onAddTeam: (() => void) | null; onNewGroup: (() => void) | null; onNewFolder: (() => void) | null }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!wrapRef.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);
  const close = () => { setOpen(false); buttonRef.current?.focus(); };
  const item = `ui-section-row w-full text-left text-[13px] ${FOCUS_RING}`;
  return (
    <span ref={wrapRef} className="relative inline-flex">
      <RoundButton ref={buttonRef} label={t('botsPage.add.menu')} open={open} data-bots-add aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <IconPlus size={18} />
      </RoundButton>
      {open && (
        <Popover
          role="menu"
          aria-label={t('botsPage.add.menu')}
          className="absolute right-0 top-full z-40 mt-1 min-w-[180px]"
          onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }}
        >
          <button type="button" role="menuitem" data-bots-add-bot autoFocus className={item} onClick={() => { setOpen(false); onAddBot(); }}>
            {t('botsPage.addBot')}
          </button>
          {onAddTeam && (
            <button type="button" role="menuitem" data-bots-add-team className={item} onClick={() => { setOpen(false); onAddTeam(); }}>
              {t('settings.factory.addTeam')}
            </button>
          )}
          {onNewGroup && (
            <button type="button" role="menuitem" data-bots-new-group className={item} onClick={() => { setOpen(false); onNewGroup(); }}>
              {t('botsPage.group.new')}
            </button>
          )}
          {onNewFolder && (
            <button type="button" role="menuitem" data-bots-new-folder className={item} onClick={() => { setOpen(false); onNewFolder(); }}>
              {t('botsPage.folders.new')}
            </button>
          )}
        </Popover>
      )}
    </span>
  );
}

/** The list's foot: Archive, the deleted bots' kept 1:1s, folded until
 *  toggled (or one of them is open). */
function ArchiveToggle({ t, count, expanded, onToggle }: { t: T; count: number; expanded: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      data-bots-archive-toggle
      aria-expanded={expanded}
      aria-controls="bots-archive"
      onClick={onToggle}
      className={`wmux-bots-archive-toggle ${FOCUS_RING}`}
    >
      <span className="min-w-0 flex-1 truncate text-left">{t('botsPage.archive.title')}</span>
      <span className="tabular-nums">{count}</span>
      <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ transform: expanded ? 'rotate(180deg)' : undefined }}><polyline points="2,3.5 5,6.5 8,3.5" /></svg>
    </button>
  );
}

/** Split the list's rows: the live conversations, and the Archive (each
 *  deleted bot's kept 1:1). Pure. */
export function splitArchive<R extends { c: Conversation }>(rows: readonly R[]): { live: R[]; archived: R[] } {
  const live: R[] = [];
  const archived: R[] = [];
  for (const r of rows) (r.c.kind === 'bot' && r.c.removed ? archived : live).push(r);
  return { live, archived };
}

/** After Add team: one line under the list header offering a group chat
 *  with the team (the bots alone make no room), until used or dismissed. */
function TeamNotice({ t, workspace, onMake, onDismiss }: { t: T; workspace: string; onMake: () => void; onDismiss: () => void }) {
  return (
    <div data-bots-team-notice role="status" className="mx-2.5 mb-2 flex flex-col items-start gap-2 rounded-[14px] bg-[var(--bots-fill)] px-3 py-2.5">
      {/* The list column is narrow: the line and × share the first row and
          the action takes its own, so neither squeezes the text. */}
      <div className="flex w-full items-center gap-2">
        <p data-bots-team-text className="min-w-0 flex-1 text-[12px] leading-snug text-[var(--text-sub)]">{t('botsPage.group.teamAdded', { workspace })}</p>
        <button type="button" data-bots-team-dismiss aria-label={t('settings.close')} title={t('settings.close')} onClick={onDismiss} className={`wmux-bots-icon-button shrink-0 ${FOCUS_RING}`}>
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><line x1="3" y1="3" x2="9" y2="9" /><line x1="9" y1="3" x2="3" y2="9" /></svg>
        </button>
      </div>
      <Button size="sm" variant="secondary" className="max-w-full shrink-0 whitespace-normal text-left" data-bots-team-group onClick={onMake}>{t('botsPage.group.fromTeam')}</Button>
    </div>
  );
}

export default function BotsPage({ onAddBot, port, api, now, settings, stop, engine, claudeAuth, groupPort, folderPort, guestPort }: {
  /** What "+" does instead of the in-page add form (tests). */
  onAddBot?: () => void;
  /** Tests: the bot port and the rooms bridge. */
  port?: FactoryBotPort;
  api?: RoomsApi | null;
  now?: number;
  /** Tests: the factory settings port (Turn bots on) and the stop verbs. */
  settings?: FactorySettingsPort;
  stop?: BotsStopPort;
  /** Tests: the engine's readiness and login (default: the preload's). */
  engine?: EnginePort;
  /** Tests: the bots' Claude API key (default: the preload's). */
  claudeAuth?: ClaudeAuthPort;
  /** Tests: the group chats port (default: the preload's). */
  groupPort?: BotGroupPort;
  /** Tests: the bot folders port (default: the preload's). */
  folderPort?: BotFolderPort;
  /** Tests: the guest bots port (default: the preload's). */
  guestPort?: GuestBotPort;
} = {}): React.ReactElement {
  const t = useT();
  const guestsPort = guestPort ?? getGuestBotPort();
  const [guestsOpen, setGuestsOpen] = useState(false);
  const groupsPort = groupPort ?? getBotGroupPort();
  const foldersPort = folderPort ?? getBotFolderPort();
  const botsState = useBots(port, groupsPort, foldersPort);
  useBotsSync(botsState, { focus: false, paused: true });
  // The factory may have been switched on since the status was read (in
  // Settings): opening the page asks again.
  useEffect(() => { void refreshRoomStatus(); }, []);
  const { model, status, bots, on, listed, groupsListed, groupsDamaged, folders, reloadFolders } = botsState;
  // The page is there only while the bots are on: turned off (here or in
  // Settings), it leaves for Workspaces, as its rail item goes.
  const known = !!status;
  useEffect(() => {
    if (known && !on) showWorkspaces(useStore.getState());
  }, [known, on]);
  const names = useStore(useShallow(selectWorkspaceIdName));
  const actors = useStore((s) => s.roomActors);
  const timelines = useStore((s) => s.roomTimelines);
  const cardsByWs = useMemo(() => roomCardsByWorkspace(timelines), [timelines]);
  // A 1:1 reads every room (a message to a bot may be posted in any of them).
  const everyCard = useMemo(() => allRoomCards(cardsByWs), [cardsByWs]);
  const nameOf = useMemo(() => {
    const byId = new Map(names.map((w) => [w.id, w.name]));
    return (id: string) => byId.get(id) ?? null;
  }, [names]);
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const [selectedId, setSelectedId] = useState<string | null>(() => lastBotsConversation());
  // Narrow sheets show one column: the list, or the chat with a back button.
  const [view, setView] = useState<'list' | 'chat'>('list');

  const seenAt = useStore((s) => s.botsSeenAt);
  const roomThreads = useStore((s) => s.roomThreads);
  // `t` is one stable function whatever the language: the rows' previews
  // are worded again when the language changes.
  const locale = useStore((s) => s.locale);
  const rows = useMemo(() => model.conversations.map((c) => {
    const since = seenAt[c.id] ?? BOTS_SESSION_START;
    const titleOf = (id: string) => {
      const other = model.conversations.find((x) => x.id === id);
      return other ? conversationTitle(other, nameOf) : null;
    };
    const own = c.kind === 'bot' ? conversationCards(everyCard, c.row.bot.id, { lone: c.lone, threads: roomThreads }) : groupViewCards(cardsByWs.get(c.workspaceId) ?? [], c.group, roomThreads);
    return {
      c,
      title: c.kind === 'bot' && c.removed ? t('room.actor.removed', { name: c.row.bot.name }) : conversationTitle(c, nameOf),
      preview: conversationPreview(c, t, bots, actors, titleOf),
      at: previewCard(c)?.at ?? null,
      unread: unreadCount(own, since),
    };
  }), [model.conversations, nameOf, t, locale, bots, actors, seenAt, everyCard, cardsByWs, roomThreads]);
  const q = query.trim().toLowerCase();
  // Message text matches too (main's room search, debounced): a matching
  // row shows the match and its time while the query stands.
  const chatSearch = useBotsChatSearch(q, api);
  // A bot at work says what it does now in place of a message already read;
  // a search shows the messages.
  const shown = mergeChatSearch(rows, q, chatSearch.matches).map((r) => {
    const doing = !q && r.c.kind === 'bot' && !r.c.removed && r.c.needsYou === 0 && r.unread === 0 && on ? workingLine(r.c.row, r.c.workers, t) : null;
    return doing ? { ...r, preview: doing } : r;
  });
  const { live: shownLive, archived: shownArchived } = splitArchive(shown);
  // Archive's fold: folded until toggled, and open while searching or while
  // one of its chats is open (DESIGN.md › Bots › Archive), toggled or not.
  const [archiveOpen, setArchiveOpen] = useState(false);

  // Folders (DESIGN.md › Bots › Folders): the live bots' rows are split into
  // the owner's folders and the unfiled rest; a folder is open unless the
  // owner collapsed it (main keeps that), and open while searching.
  const { unfiled: unfiledLive, sections: folderSections } = splitFolders(shownLive, folders, !!q);
  const foldersOn = foldersPort.available;
  const [rowMenu, setRowMenu] = useState<{ x: number; y: number; botIds: string[] } | null>(null);
  const [folderMenu, setFolderMenu] = useState<{ x: number; y: number; folderId: string } | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  // A folder being named: from "+", or from a bot's menu (the bot then moves in).
  const [naming, setNaming] = useState<{ botIds: string[] } | null>(null);
  const [folderError, setFolderError] = useState<string | null>(null);
  const [folderBusy, setFolderBusy] = useState(false);
  const folderCall = async (run: () => Promise<{ ok: boolean; message?: string }>) => {
    setFolderBusy(true);
    try {
      const r = await run();
      setFolderError(r.ok ? null : (r.message ?? ''));
    } catch (err) {
      setFolderError(err instanceof Error ? err.message : String(err));
    } finally {
      setFolderBusy(false);
      reloadFolders();
    }
  };
  const folderOfBot = (botId: string) => folders.find((f) => f.botIds.includes(botId))?.id ?? null;


  const [threadAsk, setThreadAsk] = useState<{ conversationId: string; workspaceId: string; threadId: ThreadId; nonce: number } | null>(null);
  // A work item the Inbox asked to open in its bot's Work panel, once.
  const [workAsk, setWorkAsk] = useState<{ conversationId: string; n: number; nonce: number } | null>(null);
  // A bot's settings page, shown in place of its chat (BotSettingsPage).
  // Leaving it with unsaved changes asks first: the leave waits in `leaveAsk`
  // until the owner discards or keeps editing.
  const [settingsBotId, setSettingsBotId] = useState<string | null>(null);
  const settingsDirty = useRef(false);
  const onSettingsDirty = useCallback((dirty: boolean) => { settingsDirty.current = dirty; }, []);
  const [leaveAsk, setLeaveAsk] = useState<{ go: () => void } | null>(null);
  // Leaving the Bots page itself (the rail, a shortcut, Settings) asks too.
  useEffect(() => {
    const st = useStore.getState();
    st.setBotsLeaveGuard((go) => {
      if (!settingsDirty.current) return false;
      setLeaveAsk({ go });
      return true;
    });
    return () => useStore.getState().setBotsLeaveGuard(null);
  }, []);
  // A leave asked of a page that has since gone (its bot deleted) is dropped.
  useEffect(() => { if (!settingsBotId) setLeaveAsk(null); }, [settingsBotId]);
  const guard = (go: () => void) => {
    if (settingsDirty.current) setLeaveAsk({ go });
    else go();
  };
  const selectNow = (id: string) => {
    setSettingsBotId(null);
    setSelectedId(id);
    setView('chat');
    // A thread a bot row asked to open is opened once, never on a later visit.
    setThreadAsk(null);
    setWorkAsk(null);
    setMessageAsk(null);
  };
  const select = (id: string) => guard(() => selectNow(id));
  // A link to a message, clicked in a chat or on the Needs-you home, or a row
  // that a search matched by a message (`orElse`: what then, in place of a
  // toast, where it cannot be opened): main says
  // where the message stands, and its chat shows it (BotsChat). An answer that
  // comes after another click, or after the owner went elsewhere, opens nothing.
  const [messageAsk, setMessageAsk] = useState<{ conversationId: string; workspaceId: string; found: LinkedMessage; nonce: number } | null>(null);
  /** Every click on the page, whatever it was on. */
  const clicks = useRef(0);
  const atNow = useRef({ conversations: model.conversations, place: '' });
  atNow.current = { conversations: model.conversations, place: `${selectedId} ${view} ${settingsBotId}` };
  useEffect(() => () => { clicks.current += 1; }, []);
  const openMessage = ({ workspaceId, cardId }: { workspaceId: string; cardId: string }, orElse?: () => void) => {
    const click = clicks.current;
    const { place } = atNow.current;
    const gone = () => click !== clicks.current || place !== atNow.current.place;
    const say = (key: string) => (orElse ? orElse() : useStore.getState().pushToast({ message: t(key), level: 'info' }));
    const read = (api === undefined ? roomsApi() : api)?.message;
    if (typeof read !== 'function') { say('botsPage.chat.messageFailed'); return; }
    void read(workspaceId, cardId).then((found) => {
      if (gone()) return;
      if (!found.ok) { say(found.code === 'gone' ? 'botsPage.chat.messageGone' : 'botsPage.chat.messageFailed'); return; }
      const at = found.conversation;
      const conversationId = at && (at.kind === 'bot' ? botConversationId(at.id) : groupConversationId(at.id));
      if (!conversationId || !atNow.current.conversations.some((c) => c.id === conversationId)) { say('botsPage.chat.messageFailed'); return; }
      guard(() => {
        selectNow(conversationId);
        setMessageAsk({ conversationId, workspaceId, found, nonce: Date.now() });
      });
    }, () => { if (!gone()) say('botsPage.chat.messageFailed'); });
  };
  // The ask the open settings came from, and the section it named.
  const [settingsAt, setSettingsAt] = useState<{ botId: string; section?: 'memory'; nonce: number } | null>(null);
  const openSettingsOf = (botId: string) => () => openSettings(botId);
  const openSettings = (botId: string, at: typeof settingsAt = null) => guard(() => {
    setSettingsAt(at);
    setSelectedId(botConversationId(botId));
    setView('chat');
    setThreadAsk(null);
    setSettingsBotId(botId);
  });
  // Every way in (Settings › Bots, …) asks through the store; the ask is
  // taken once.
  const settingsAsk = useStore((s) => s.botsSettingsAsk);
  useEffect(() => {
    if (!settingsAsk) return;
    useStore.setState({ botsSettingsAsk: null });
    openSettings(settingsAsk.botId, settingsAsk);
    // `openSettings` is a fresh closure each render; only a new ask matters.
  }, [settingsAsk]);
  // The Inbox asks through the store too: a card opens where it was asked
  // (its group chat, or its thread beside the bot's chat), a work item in
  // the bot's Work panel; the ask is taken once.
  const openAsk = useStore((s) => s.botsOpenAsk);
  useEffect(() => {
    if (!openAsk) return;
    const conversationId = botConversationId(openAsk.botId);
    // Held until the bots are read (the page may have just mounted), and a
    // group chat's card until the groups are.
    if (!model.conversations.some((c) => c.id === conversationId)) return;
    const thread = openAsk.thread;
    const groupId = thread ? groupThreadGroup(thread.threadId) : null;
    if (groupId && !groupsListed) return;
    useStore.setState({ botsOpenAsk: null });
    // Where it opens is set in the same step as the chat, so a leave held
    // for unsaved settings opens both once the owner discards them.
    guard(() => {
      if (groupId && model.conversations.some((c) => c.id === groupConversationId(groupId))) {
        selectNow(groupConversationId(groupId));
        return;
      }
      if (openAsk.draft) startDraft(dmThreadId(openAsk.botId), openAsk.draft);
      selectNow(conversationId);
      if (thread && dmThreadBot(thread.threadId) !== openAsk.botId) setThreadAsk({ conversationId, ...thread, nonce: openAsk.nonce });
      if (openAsk.workItem !== undefined) setWorkAsk({ conversationId, n: openAsk.workItem, nonce: openAsk.nonce });
    });
    // `guard` is a fresh closure each render; only a new ask, or the bots
    // and groups it waits for, matters.
  }, [openAsk, model.conversations, groupsListed]);
  // A bot row whose waiting cards are all in a group chat leads there, with
  // the newest one's thread beside the group's chat (its own thread is the
  // chat itself): the needs-you count on the row is answered where it is.
  const openRow = (c: Conversation) => {
    const at = c.kind === 'bot' && c.needsYou > 0 ? c.needsAt : undefined;
    const group = at ? model.conversations.find((x) => x.id === at.conversationId) : undefined;
    if (!at || group?.kind !== 'room') {
      select(c.id);
      return;
    }
    select(group.id);
    setThreadAsk(at.threadId !== group.threadId ? { ...at, nonce: Date.now() } : null);
  };

  // Each bot's workers nest under its row (BotsWorkerTree): open under the
  // bot whose chat is open, folded under the others, until the owner toggles
  // them. A click shows the worker's terminal beside that bot's chat; the
  // panel never opens on its own.
  const [unfolded, setUnfolded] = useState<Readonly<Record<string, boolean>>>({});
  const panel = useStore((s) => s.botsWorkerPanel);
  // A worker shown from elsewhere (a notification's jump while this page is
  // up) brings its bot's chat forward, where the panel lives — each time it
  // is asked, the narrow layout's list included.
  const shownPanel = useRef(panel);
  useEffect(() => {
    if (panel && panel !== shownPanel.current) select(panel.conversationId);
    shownPanel.current = panel;
    // `select` is a fresh closure each render; only a new panel request matters.
  }, [panel]);
  const openWorker = (botId: string, workspaceId: string) => {
    const conversationId = botConversationId(botId);
    select(conversationId);
    useStore.getState().setBotsWorkerPanel({ workspaceId, conversationId });
  };

  // A bot just added (here or by the first screen) is selected at once; its
  // chat says "Starting…" until its greeting arrives (isStillStarting).
  const [pending, setPending] = useState<{ bot: BotProfile; at: number } | null>(null);
  const pendingId = pending ? botConversationId(pending.bot.id) : null;
  const pendingRow = pendingId ? rows.find((r) => r.c.id === pendingId) : undefined;
  const pendingStarting = !!pending && isStillStarting(pendingRow?.c);
  useEffect(() => {
    if (pending && !pendingStarting) setPending(null);
  }, [pending, pendingStarting]);
  useEffect(() => {
    if (!pending) return undefined;
    const timer = window.setTimeout(() => setPending(null), Math.max(0, pending.at + STARTING_MAX_MS - Date.now()));
    return () => window.clearTimeout(timer);
  }, [pending]);
  const started = (bot: BotProfile) => {
    setPending({ bot, at: Date.now() });
    select(botConversationId(bot.id));
  };
  const starting = pending && pendingStarting && selectedId === pendingId ? pending.bot : null;
  // The Needs you home takes the chat's place while chosen (botsNeedsYou.ts).
  const homeOpen = !starting && selectedId === NEEDS_YOU_ID;
  const home = useMemo(() => needsYouHome(model.conversations), [model.conversations]);
  const selected = starting || homeOpen ? null : rows.find((r) => r.c.id === selectedId) ?? rows[0] ?? null;

  // The selected bots, as in a file picker (DESIGN.md › Bots › Folders): the
  // open bot plus any picked with Ctrl/Shift.
  const openBotId = selected?.c.kind === 'bot' && !selected.c.removed ? selected.c.row.bot.id : null;
  const { selection, order, selectedIds, collapse, selectOnly, toggle, extendTo, onEscape } = useBotFolderSelection({
    foldersOn, searching: !!q, sections: folderSections, unfiled: unfiledLive, openBotId,
  });
  const fileableId = (r: { c: Conversation }) => foldersOn && r.c.kind === 'bot' && !r.c.removed;

  /** File bots (a batch is one call), then collapse the selection to the open bot. */
  const moveBots = (botIds: string[], folderId: string | null) => {
    setRowMenu(null);
    if (botIds.length > 1) collapse();
    if (botIds.length === 0) return;
    void folderCall(() => (botIds.length === 1 ? foldersPort.assign(botIds[0], folderId) : foldersPort.assignMany(botIds, folderId)));
  };
  const createFolder = (name: string, botIds: string[]) => {
    setNaming(null);
    if (botIds.length > 1) collapse();
    void folderCall(async () => {
      const r = await foldersPort.create(name);
      if (!r.ok || botIds.length === 0) return r;
      return botIds.length === 1 ? foldersPort.assign(botIds[0], r.folder.id) : foldersPort.assignMany(botIds, r.folder.id);
    });
  };

  // Dragging rows onto a folder (or the unfiled rows).
  const { rowsRef, dropOn, dragStartedAt, dragStart, dragEnd, dropTarget } = useBotFolderDrag({ selection, selectedIds, order, folderOfBot, moveBots });

  // A deleted bot's 1:1 is read whole when opened: its messages may be
  // older than the room's newest page.
  const removedOpen = selected?.c.kind === 'bot' && selected.c.removed ? selected.c.row.bot : null;
  useEffect(() => {
    if (!removedOpen || isTimelineLoaded(useStore.getState().roomTimelines[timelineKey(removedOpen.workspaceId, dmThreadId(removedOpen.id))])) return;
    const reads = new AbortController();
    void loadWholeThread(removedOpen.workspaceId, dmThreadId(removedOpen.id), reads.signal);
    return () => reads.abort();
  }, [removedOpen?.id, removedOpen?.workspaceId]);

  const selectedKey = starting ? pendingId : homeOpen ? NEEDS_YOU_ID : selected?.c.id ?? null;
  useEffect(() => {
    if (selectedKey) rememberBotsConversation(selectedKey);
  }, [selectedKey]);

  // "+": the Settings add form in a dialog here (a build without the create
  // port opens the settings page instead). The bot it adds is selected.
  const [adding, setAdding] = useState<false | 'bot' | 'team'>(false);
  // A bot belongs to one of the owner's workspaces: never a bot worker's or
  // another computer's (the sidebar's own list).
  const botOwners = useStore(selectBotTaskOwners);
  const addWorkspaces = useMemo(() => withoutBotTasks(listedWorkspaces(names), botOwners), [names, botOwners]);
  const botPort = port ?? getFactoryBotPort();
  const canCreate = !!botPort.create;
  // The workspace a new bot goes to by default: the current workspace when
  // it is one of the owner's, else the selected conversation's, else the
  // first of them. The page always has a conversation selected (it opens on
  // one), so that conversation's workspace taken first sent every add to it,
  // whichever workspace the owner was working in.
  const activeWorkspaceId = useStore((s) => s.activeWorkspaceId);
  const activeAddWorkspace = addWorkspaces.find((w) => w.id === activeWorkspaceId) ?? null;
  const currentWorkspace = activeAddWorkspace ?? addWorkspaces[0] ?? null;
  const addDefault = (): string | null => activeAddWorkspace?.id ?? selected?.c.workspaceId ?? null;
  const [addTo, setAddTo] = useState<string | null>(null);
  const openAdd = (workspaceId: string | null, mode: 'bot' | 'team' = 'bot') => {
    setAddTo(workspaceId);
    setAdding(mode);
  };
  const startAdd = onAddBot ?? (canCreate ? () => openAdd(addDefault()) : openFactorySettings);
  // "+" › Add team: the same form with only the workspace and repository.
  const startTeam = botPort.createTeam && !onAddBot ? () => openAdd(addDefault(), 'team') : null;
  // Stop all: the header menu, then an inline confirm under the header.
  const stopPort = useMemo(() => stop ?? botsStopPort(port), [stop, port]);
  const settingsPort = settings ?? getFactorySettingsPort();
  // Turning the bots on asks the plan consent; bots already on from before
  // it are asked once as the page opens (Keep bots on / Turn bots off).
  const consent = useBotsPlanConsent(t);
  const { ask: askConsent, confirmOn } = consent;
  useEffect(() => {
    void confirmBotsAlreadyOn(settingsPort, askConsent, (r) => toastStoppedWork(r, t, useStore.getState(), stopPort)).catch(() => undefined);
    // Asked once per opening: a new language or stop port must not ask again.
  }, [settingsPort, askConsent]);
  const enginePort = useMemo(() => engine ?? bridgeEnginePort(), [engine]);
  const authPort = useMemo(() => claudeAuth ?? bridgeClaudeAuthPort(), [claudeAuth]);
  const [confirmStopAll, setConfirmStopAll] = useState(false);
  const readRoutines = useBotRoutines();
  const routines = readRoutines?.failed ? undefined : readRoutines?.routines;
  const [stopping, setStopping] = useState(false);
  const stopAll = async () => {
    if (!stopPort.stopAll) return;
    setStopping(true);
    try {
      const r = await stopPort.stopAll();
      useStore.getState().pushToast({ message: stopAllSummary(r, t), level: r.ok ? 'info' : 'error' });
      if (r.ok) setConfirmStopAll(false);
    } catch (err) {
      useStore.getState().pushToast({ message: `${t('botsPage.stop.failed')} ${err instanceof Error ? err.message : String(err)}`, level: 'error' });
    } finally {
      setStopping(false);
    }
  };
  // Group chats: New group chat ("+"), a group's settings (its pill), and
  // the one action Add team leaves under the header.
  const [groupDialog, setGroupDialog] = useState<GroupDialogStart | null>(null);
  const [repairing, setRepairing] = useState(false);
  const [teamMade, setTeamMade] = useState<{ workspaceId: string; botIds: string[] } | null>(null);
  const onTeam = (team: readonly BotProfile[]) => {
    if (team.length >= 2) setTeamMade({ workspaceId: team[0].workspaceId, botIds: team.map((b) => b.id) });
  };
  const newGroup = groupsPort.available
    ? () => setGroupDialog({ kind: 'new', workspaceId: selected?.c.workspaceId ?? currentWorkspace?.id ?? null })
    : null;
  const shownGroup = selected?.c.kind === 'room' ? selected.c.group : null;
  const groupDone = (group: BotGroup | null) => {
    setGroupDialog(null);
    if (group) {
      setTeamMade(null);
      select(groupConversationId(group.id));
    }
  };
  const finishAdd = (bot?: BotProfile, team?: readonly BotProfile[]) => {
    setAdding(false);
    if (team) onTeam(team);
    if (bot) started(bot);
    // A team whose lead was there already: no one greets; its lead opens.
    else if (team && team.length > 0) select(botConversationId(team[0].id));
  };

  // Archive › Remove: the deleted bot's 1:1 leaves the list for good (its
  // messages stay in the room, and its name on what it wrote elsewhere).
  const clearArchived = (botId: string) => async (): Promise<string | null> => {
    if (!botPort.clearRemoved) return null;
    const r = await botPort.clearRemoved(botId);
    if (!r.ok) return r.message;
    await loadRoomActors();
    return null;
  };

  let body: React.ReactNode = null;
  // No bot yet (the list read): the first screen.
  // A deleted bot's kept 1:1 still lists.
  const firstRun = !!status && listed && bots.length === 0 && !model.conversations.some((c) => c.kind === 'bot' && c.removed) && !pending && canCreate && !onAddBot;
  if (firstRun) {
    body = (
      <FirstBotPanel
        t={t}
        workspace={currentWorkspace}
        botPort={botPort}
        settings={settingsPort}
        confirmOn={confirmOn}
        on={on}
        engine={enginePort}
        auth={authPort}
        onStarted={started}
        onTeam={onTeam}
        onRecipe={() => openAdd(currentWorkspace?.id ?? null)}
        rows={bots}
      />
    );
  } else if (status && (listed || bots.length > 0 || !!pending)) {
    // (Before the bot list is read, nothing: an empty list is not "no bot".)
    const paused = !on;
    // The settings page shows for the selected bot it was opened for; a bot
    // deleted from it falls back to its chat.
    const settingsOf = settingsBotId && selected?.c.kind === 'bot' && !selected.c.removed && selected.c.row.bot.id === settingsBotId ? selected.c : null;
    const archiveShown = archiveOpen || !!q || shownArchived.some((a) => a.c.id === selected?.c.id);
    const renderEntry = (r: (typeof rows)[number]) => {
      const tree = r.c.kind === 'bot' ? r.c.tree : [];
      const botId = r.c.kind === 'bot' ? r.c.row.bot.id : '';
      // A live bot's 1:1 can be filed in a folder (a group chat or a removed bot cannot).
      const fileable = fileableId(r);
      const isPicked = fileable && selection.has(botId);
      // The menu and a drag act on the whole selection from one of its rows,
      // else on this row alone.
      const menuIds = isPicked && selection.size > 1 ? selectedIds() : [botId];
      // A click, as in a file picker: Ctrl/Cmd adds or drops the row and Shift
      // takes the range from the anchor, neither opening the chat; any other
      // click opens it and selects it alone.
      const onRowClick = (e: React.MouseEvent) => {
        if (Date.now() - dragStartedAt.current < 200) { e.preventDefault(); return; }
        if (fileable) {
          const toggleKey = window.electronAPI?.platform === 'darwin' ? e.metaKey : e.ctrlKey;
          if (toggleKey) { e.preventDefault(); toggle(botId); return; }
          if (e.shiftKey) { e.preventDefault(); extendTo(botId); return; }
          selectOnly(botId);
        }
        // A row that a search matched by a message leads to that message; where
        // it cannot be opened, to the chat as ever.
        const match = q ? chatSearch.matches?.get(r.c.id) : undefined;
        if (match) openMessage(match, () => openRow(r.c));
        else openRow(r.c);
      };
      const isSelected = selected?.c.id === r.c.id || (!!starting && r.c.id === pendingId);
      const open = tree.length > 0 && (unfolded[r.c.id] ?? isSelected);
      const treeId = `bots-tree-${r.c.id}`;
      // The open conversation is one group: its row and its workers in
      // one rounded fill, as the Sidebar draws the selected workspace
      // and its tasks.
      return (
        <div key={r.c.id} data-bots-entry={r.c.id} className={`wmux-bots-entry ${isSelected ? 'is-open' : ''}`}>
          <div
            className={`wmux-bots-row-wrap ${tree.length > 0 ? 'has-toggle' : ''}`}
            draggable={fileable}
            onDragStart={fileable ? (e) => dragStart(e, botId) : undefined}
            onDragEnd={fileable ? dragEnd : undefined}
            onContextMenu={fileable ? (e) => {
              e.preventDefault();
              setFolderMenu(null);
              setRowMenu({ x: e.clientX, y: e.clientY, botIds: menuIds });
            } : undefined}
            onKeyDown={fileable ? (e) => {
              const at = menuKeyPoint(e);
              if (!at) return;
              setFolderMenu(null);
              setRowMenu({ ...at, botIds: menuIds });
            } : undefined}
          >
            <ConversationRow
              c={r.c}
              title={r.title}
              preview={r.preview}
              at={r.at}
              selected={isSelected}
              t={t}
              now={now}
              unread={r.unread}
              onSelect={onRowClick}
              picked={isPicked && !isSelected}
              toggleRoom={tree.length > 0}
            />
            {tree.length > 0 && (
              <TreeToggle
                count={tree.length}
                expanded={open}
                controls={treeId}
                name={r.title}
                t={t}
                onToggle={() => setUnfolded((cur) => ({ ...cur, [r.c.id]: !open }))}
              />
            )}
          </div>
          {open && (
            <BotsWorkerTree
              id={treeId}
              rows={tree}
              name={r.title}
              shownId={isSelected && panel?.conversationId === r.c.id ? panel.workspaceId : null}
              t={t}
              onOpen={(workspaceId) => openWorker(botId, workspaceId)}
            />
          )}
        </div>
      );
    };
    body = (
      <>
        {paused && <PausedBanner t={t} settings={settingsPort} confirmOn={confirmOn} />}
        <div className="wmux-bots-body">
        <nav className="wmux-bots-list wmux-bots-look" aria-label={t('botsPage.conversations')}>
          <div className="wmux-bots-list-head">
            <h1 className="wmux-bots-list-title">{t('botsPage.title')}</h1>
            <RoundButton
              label={t('botsPage.search')}
              open={searchOpen}
              data-bots-search-toggle
              aria-expanded={searchOpen}
              onClick={() => {
                setSearchOpen((v) => !v);
                if (!searchOpen) requestAnimationFrame(() => searchRef.current?.focus());
                else setQuery('');
              }}
            >
              <IconSearch size={18} />
            </RoundButton>
            {(stopPort.stopAll || guestsPort.available) && (
              <HeaderMenu
                t={t}
                onStopAll={stopPort.stopAll ? () => setConfirmStopAll(true) : null}
                onResumeAll={!paused && restingByStopAll(bots).length > 0 ? () => void resumeAllBots(bots, botPort.act, t, useStore.getState()) : null}
                onGuests={guestsPort.available ? () => setGuestsOpen(true) : null}
              />
            )}
            <AddMenu t={t} onAddBot={startAdd} onAddTeam={startTeam} onNewGroup={newGroup} onNewFolder={foldersOn ? () => setNaming({ botIds: [] }) : null} />
          </div>
          <ListWslWorkersLine t={t} />
          {teamMade && newGroup && (
            <TeamNotice
              t={t}
              workspace={nameOf(teamMade.workspaceId) ?? teamMade.workspaceId}
              onMake={() => setGroupDialog({ kind: 'new', workspaceId: teamMade.workspaceId, name: nameOf(teamMade.workspaceId) ?? '', memberIds: teamMade.botIds })}
              onDismiss={() => setTeamMade(null)}
            />
          )}
          {confirmStopAll && (
            <div className="px-4 pb-3">
              <InlineConfirm
                text={[
                  paused ? t('botsPage.stop.allConfirm') : restConfirmText(null, bots.filter((r) => r.bot.enabled).map((r) => r.bot.id), routines, t),
                  offRoutinesText(bots, paused, routines, t),
                ].filter(Boolean).join(' ')}
                confirmLabel={t('botsPage.stop.allAction')}
                cancelLabel={t('room.hq.cancel')}
                busy={stopping}
                onConfirm={() => void stopAll()}
                onCancel={() => setConfirmStopAll(false)}
                testId="bots-stop-all"
              />
            </div>
          )}
          {searchOpen && (
            <div className="px-3 pb-2">
              <input
                ref={searchRef}
                type="search"
                value={query}
                data-bots-search
                aria-label={t('botsPage.search')}
                placeholder={t('botsPage.search')}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                    setQuery('');
                    setSearchOpen(false);
                  }
                }}
                className={`wmux-bots-search ${FOCUS_RING}`}
              />
            </div>
          )}
          {foldersOn && selection.size > 1 && (
            <div className="wmux-bots-selbar" data-bots-selbar role="group" aria-label={t('botsPage.folders.move')}>
              <span className="wmux-bots-selbar-count" data-bots-selbar-count aria-live="polite">{t('botsPage.folders.selected', { count: selection.size })}</span>
              <button
                type="button"
                data-bots-selbar-move
                className={FOCUS_RING}
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  setFolderMenu(null);
                  setRowMenu({ x: rect.left, y: rect.bottom, botIds: selectedIds() });
                }}
              >
                {t('botsPage.folders.moveSelected')}
              </button>
              <button type="button" data-bots-selbar-clear className={FOCUS_RING} onClick={collapse}>{t('botsPage.folders.clearSelection')}</button>
            </div>
          )}
          <div
            ref={rowsRef}
            className="wmux-bots-rows"
            onKeyDown={(e) => onEscape(e, !!rowMenu || !!folderMenu)}
          >
            {shown.length === 0 && rows.length > 0 && !chatSearch.pending && <p className="px-4 py-3 text-[12px] text-[var(--text-muted)]">{t('botsPage.noMatch')}</p>}
            {rows.length === 0 && !starting && <p data-bots-empty className="px-4 py-3 text-[12px] text-[var(--text-muted)]">{t('botsPage.noConversations')}</p>}
            {groupsDamaged && (
              <div data-bots-groups-damaged role="status" className="flex flex-col items-start gap-1.5 px-4 py-2 text-[12px] text-[var(--text-sub)]">
                <p>{t('botsPage.groupsDamaged')}</p>
                <Button size="sm" variant="secondary" data-bots-groups-repair onClick={() => setRepairing(true)}>{t('botsPage.groupsRepair')}</Button>
              </div>
            )}
            {folderError !== null && <p data-bots-folder-error role="alert" className="px-4 py-2 text-[12px] text-[var(--accent-red)]">{t('botsPage.folders.failed', { reason: folderError })}</p>}
            {!q && rows.length > 0 && (
              <button
                type="button"
                data-bots-home
                aria-current={homeOpen ? 'true' : undefined}
                aria-label={[t('botsPage.needsYou.title'), home.total > 0 ? t('sidebar.fleetNeedsYou', { count: home.total }) : t('botsPage.needsYou.rowNone')].join(', ')}
                onClick={() => select(NEEDS_YOU_ID)}
                className={`wmux-bots-row-button wmux-bots-needs-row ${homeOpen ? 'is-selected' : ''} ${FOCUS_RING}`}
              >
                <NeedsYouIcon />
                <span className="min-w-0 flex-1">
                  <span className="wmux-bots-row-name block">{t('botsPage.needsYou.title')}</span>
                  <span className="wmux-bots-row-line block">{home.total > 0 ? t('botsPage.needsYou.rowSome', { count: home.total }) : t('botsPage.needsYou.rowNone')}</span>
                </span>
                <NeedsBadge count={home.total} />
              </button>
            )}
            {naming && (
              <div className="wmux-bots-folder-head" data-bots-folder-draft>
                <FolderNameInput initial="" label={t('botsPage.folders.nameLabel')} testId="bots-folder-new" onCommit={(name) => createFolder(name, naming.botIds)} onCancel={() => setNaming(null)} />
              </div>
            )}
            {folderSections.map(({ folder, rows: members }) => {
              const open = !!q || !folder.collapsed;
              const listId = `bots-folder-${folder.id}`;
              const mark = folderMark(members);
              const markText = mark.needsYou > 0 ? t('sidebar.fleetNeedsYou', { count: mark.needsYou }) : mark.unread > 0 ? t('botsPage.chat.unread', { count: mark.unread }) : '';
              return (
                <section key={folder.id} data-bots-folder={folder.id} className="wmux-bots-folder" {...dropTarget(folder.id)}>
                  <FolderHeader
                    folder={folder}
                    count={members.length}
                    open={open}
                    listId={listId}
                    renaming={renamingId === folder.id}
                    renameLabel={t('botsPage.folders.nameLabel')}
                    dropActive={dropOn === folder.id}
                    needsYou={mark.needsYou}
                    unread={mark.unread}
                    markText={markText}
                    // While searching `open` comes from the search, not from the
                    // owner's saved state: a toggle would save collapsed with no
                    // visible change, so it is ignored.
                    onToggle={() => { if (!q) void folderCall(() => foldersPort.setCollapsed(folder.id, open)); }}
                    onMenu={(x, y) => { setRowMenu(null); setFolderMenu({ x, y, folderId: folder.id }); }}
                    onRename={(name) => { setRenamingId(null); void folderCall(() => foldersPort.rename(folder.id, name)); }}
                    onCancelRename={() => setRenamingId(null)}
                  />
                  {deletingId === folder.id && (
                    <div className="px-3 pb-2">
                      <InlineConfirm
                        text={t('botsPage.folders.deleteConfirm', { name: folder.name })}
                        confirmLabel={t('botsPage.folders.delete')}
                        cancelLabel={t('room.hq.cancel')}
                        busy={folderBusy}
                        onConfirm={() => { setDeletingId(null); void folderCall(() => foldersPort.remove(folder.id)); }}
                        onCancel={() => setDeletingId(null)}
                        testId="bots-folder-delete"
                      />
                    </div>
                  )}
                  <div id={listId} role="group" aria-label={folder.name} className="wmux-bots-folder-rows" hidden={!open}>
                    {open && members.map(renderEntry)}
                  </div>
                </section>
              );
            })}
            <div data-bots-unfiled className={`wmux-bots-unfiled ${dropOn === UNFILED_DROP ? 'is-drop' : ''}`} {...(foldersOn ? dropTarget(null) : {})}>
              {unfiledLive.map(renderEntry)}
            </div>
            {rowMenu && (
              <BotFolderMenu
                t={t}
                x={rowMenu.x}
                y={rowMenu.y}
                folders={folders}
                currentId={rowMenu.botIds.every((id) => folderOfBot(id) === folderOfBot(rowMenu.botIds[0])) ? folderOfBot(rowMenu.botIds[0]) : null}
                canRemove={rowMenu.botIds.some((id) => folderOfBot(id) !== null)}
                onMove={(folderId) => moveBots(rowMenu.botIds, folderId)}
                onNew={() => { setNaming({ botIds: rowMenu.botIds }); setRowMenu(null); }}
                onClose={() => setRowMenu(null)}
              />
            )}
            {folderMenu && (
              <FolderActionsMenu
                t={t}
                x={folderMenu.x}
                y={folderMenu.y}
                onRename={() => { setRenamingId(folderMenu.folderId); setDeletingId(null); setFolderMenu(null); }}
                onDelete={() => { setDeletingId(folderMenu.folderId); setRenamingId(null); setFolderMenu(null); }}
                onClose={() => setFolderMenu(null)}
              />
            )}
            {shownArchived.length > 0 && (
              <>
                <ArchiveToggle t={t} count={shownArchived.length} expanded={archiveShown} onToggle={() => setArchiveOpen((v) => !v)} />
                {archiveShown && <div id="bots-archive" data-bots-archive>{shownArchived.map(renderEntry)}</div>}
              </>
            )}
          </div>
        </nav>
        {starting ? (
          <StartingChat bot={starting} t={t} onBack={() => setView('list')} />
        ) : settingsOf ? (
          <BotSettingsPage
            key={`settings:${settingsOf.row.bot.id}`}
            row={settingsOf.row}
            workers={settingsOf.workers}
            workspaceName={nameOf(settingsOf.workspaceId) ?? settingsOf.workspaceId}
            t={t}
            port={botPort}
            stopPort={stopPort}
            readOnly={paused}
            onBack={() => guard(() => setSettingsBotId(null))}
            openAt={settingsAt?.botId === settingsOf.row.bot.id ? settingsAt : null}
            onDirtyChange={onSettingsDirty}
            leaveAsk={leaveAsk ? {
              onDiscard: () => { settingsDirty.current = false; setLeaveAsk(null); leaveAsk.go(); },
              onKeep: () => setLeaveAsk(null),
            } : null}
          />
        ) : homeOpen ? (
          <BotsNeedsYou
            home={home}
            roomCards={everyCard}
            bots={bots}
            t={t}
            api={api}
            now={now}
            readOnly={paused}
            jobPort={botPort}
            titleOf={(id) => rows.find((r) => r.c.id === id)?.title ?? id}
            onOpen={(conversationId, thread) => {
              select(conversationId);
              if (thread) setThreadAsk({ conversationId, ...thread, nonce: Date.now() });
            }}
            onOpenWorker={openWorker}
            onMessage={openMessage}
            onBack={() => setView('list')}
          />
        ) : selected ? (
          <BotsChat
            key={selected.c.id}
            conversation={selected.c}
            roomCards={selected.c.kind === 'bot' ? everyCard : cardsByWs.get(selected.c.workspaceId) ?? []}
            bots={bots}
            title={selected.title}
            t={t}
            api={api}
            now={now}
            onBack={() => setView('list')}
            readOnly={paused}
            stopPort={stopPort}
            jobPort={botPort}
            resumePort={botPort}
            onOpenBot={(botId) => select(botConversationId(botId))}
            {...(selected.c.kind === 'bot' && !selected.c.removed ? { onOpenSettings: openSettingsOf(selected.c.row.bot.id) } : {})}
            {...(botPort.clearRemoved && selected.c.kind === 'bot' && selected.c.removed ? { onClearArchived: clearArchived(selected.c.row.bot.id) } : {})}
            onMessage={openMessage}
            {...(messageAsk && messageAsk.conversationId === selected.c.id ? { messageAsk, onMessageAskTaken: () => setMessageAsk(null) } : {})}
            {...(threadAsk && threadAsk.conversationId === selected.c.id ? { threadAsk } : {})}
            {...(workAsk && workAsk.conversationId === selected.c.id ? { workAsk, onWorkAskTaken: () => setWorkAsk(null) } : {})}
            {...(shownGroup && groupsPort.available ? { onEditGroup: () => setGroupDialog({ kind: 'edit', group: shownGroup }) } : {})}
          />
        ) : (
          <p className="wmux-bots-chat flex items-center justify-center text-[12px] text-[var(--text-muted)]">{t('botsPage.choose')}</p>
        )}
        </div>
      </>
    );
  }

  return (
    <div className="wmux-bots" data-bots-page data-view={view} onClickCapture={() => { clicks.current += 1; }}>
      {body}
      {adding && (
        <Dialog onClose={() => setAdding(false)} width={520} data-testid="bots-add-bot">
          <DialogHeader title={t(adding === 'team' ? 'settings.factory.addTeam' : 'settings.factory.addBot')} closeLabel={t('settings.close')} />
          <DialogBody>
            <AddBotForm
              mode={adding}
              onDone={finishAdd}
              workspaces={addWorkspaces}
              botsOff={!on}
              turnOn={() => turnBotsOn(settingsPort, confirmOn)}
              {...(addTo ? { defaultWorkspaceId: addTo } : {})}
              {...(port ? { port } : {})}
            />
          </DialogBody>
        </Dialog>
      )}
      {repairing && <BotsGroupsRepairDialog port={groupsPort} t={t} onClose={() => setRepairing(false)} />}
      {groupDialog && (
        <BotsGroupDialog
          start={groupDialog}
          bots={bots}
          workspaces={addWorkspaces}
          port={groupsPort}
          t={t}
          onDone={groupDone}
          onClose={() => setGroupDialog(null)}
        />
      )}
      {guestsOpen && (
        <GuestBotsDialog
          t={t}
          port={guestsPort}
          conversations={guestConversations(model.conversations, (c) => conversationTitle(c, nameOf))}
          workspaceName={nameOf}
          botName={(id) => bots.find((b) => b.bot.id === id)?.bot.name ?? id}
          onClose={() => setGuestsOpen(false)}
        />
      )}
      {consent.dialog}
    </div>
  );
}

/** The conversations a guest bot may join: each live bot's 1:1 and each
 *  group chat. Pure. */
export function guestConversations(list: readonly Conversation[], title: (c: Conversation) => string): GuestConversationOption[] {
  const out: GuestConversationOption[] = [];
  for (const c of list) {
    if (c.kind === 'bot') {
      if (c.removed) continue;
      out.push({ scope: { workspaceId: c.row.bot.workspaceId, threadId: dmThreadId(c.row.bot.id) }, label: title(c) });
    } else {
      out.push({ scope: { workspaceId: c.group.workspaceId, threadId: c.threadId }, label: title(c) });
    }
  }
  return out;
}
