// The bot profile's Today block: one line on what keeps the bot from new
// work now (with Resume when it is parked), then each limit with what is
// used of it. botBudgetView.ts decides; this only words and colours it.
// When the park came from a known engine_unavailable cause, a Fix card
// replaces the raw English lastError with a localized line, a Fix action,
// and the raw detail behind a toggle.

import { useState } from 'react';
import Button from '../ui/Button';
import { useStore } from '../../stores';
import type { FactoryBotPort, FactoryBotRow } from '../Room/factoryPorts';
import { botActionsFor } from '../Room/BotChips';
import { formatNoticeTime } from '../Room/roomFormat';
import { botBudgetView, type BotBlocker, type BotTodayLine } from './botBudgetView';
import { bridgeEnginePort } from './botsEngine';
import { canTellSignIn, resumeOnceSignedIn, signedInSince } from './botSignInResume';
import { bridgeHermesPort, hermesReadinessView } from './botsHermes';
import { showWorkspaces } from '../../utils/showWorkspaces';
import type { BotStatus } from '../../../shared/bot';
import { stoppedByError } from './botsModel';
import { CLAUDE_CODE_INSTALL_URL } from '../../../shared/factoryEngine';
import { openFactorySettings } from './botsAddBot';

type T = (key: string, vars?: Record<string, string | number>) => string;

type EngineErrorCode = 'not_installed' | 'not_logged_in' | 'mcp_missing' | 'acp_test_only' | 'unusable' | 'api_key_missing' | 'subscription_refused' | 'hermes_not_ready' | 'hermes_mcp_missing' | 'hermes_tools_changed' | 'my_hermes_unavailable' | 'other';

/** "2h 10m", "6h", "45m", "0m". */
export function workerTimeText(min: number, t: T): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h === 0) return t('botsPage.profile.today.m', { m });
  return m === 0 ? t('botsPage.profile.today.h', { h }) : t('botsPage.profile.today.hm', { h, m });
}

export function blockerText(b: BotBlocker, name: string, t: T): string {
  switch (b.kind) {
    case 'paused': return t('botsPage.profile.parked.human');
    case 'errors': return t('botsPage.profile.parked.error');
    case 'usageLimit': return t('botsPage.profile.parked.limit', { time: formatNoticeTime(b.until) });
    case 'turns': return b.until !== undefined
      ? t('botsPage.profile.blocked.turnsAt', { time: formatNoticeTime(b.until) })
      : t('botsPage.profile.parked.budget');
    case 'workerTime': return b.until !== undefined
      ? t('botsPage.profile.blocked.workerTimeAt', { time: formatNoticeTime(b.until) })
      : t('room.notice.budget.exhausted.worker_hours_day', { bot: name });
    case 'workerCap': return t('room.notice.budget.exhausted.concurrent_workers', { bot: name });
    case 'factoryWorkers': return t('room.notice.budget.exhausted.factory_workers', { bot: name });
    case 'slots': return t('botsPage.profile.blocked.slots', { inUse: b.inUse, cap: b.cap });
    case 'queue': return t('botsPage.profile.blocked.queue', { count: b.depth, cap: b.cap });
  }
}

function lineText(line: BotTodayLine, t: T, liveWorkers?: number, inReviewTasks = 0): { label: string; value: string } {
  switch (line.id) {
    case 'turnsHour': return { label: t('botsPage.profile.today.turnsHour'), value: t('botsPage.profile.turnsTodayValue', { used: line.used, left: line.left }) };
    case 'turnsDay': return { label: t('botsPage.profile.turnsToday'), value: t('botsPage.profile.turnsTodayValue', { used: line.used, left: line.left }) };
    case 'workerTime': return { label: t('botsPage.profile.today.workerTime'), value: t('botsPage.profile.today.ofMax', { count: workerTimeText(line.usedMin, t), max: workerTimeText(line.maxMin, t) }) };
    case 'workers': {
      const parts = [t('botsPage.profile.today.ofMax', { count: line.running, max: line.max })];
      const inReview = liveWorkers === undefined ? 0 : Math.min(line.running - liveWorkers, inReviewTasks);
      if (inReview > 0) parts.push(t('botsPage.profile.today.slotsInReview', { count: inReview }));
      if (line.waiting > 0) parts.push(t('botsPage.profile.today.workersWaiting', { count: line.waiting }));
      return { label: t('botsPage.profile.today.workers'), value: parts.join(' · ') };
    }
    case 'queue': return { label: t('botsPage.profile.today.queue'), value: t('botsPage.profile.today.ofMax', { count: line.depth, max: line.cap }) };
    case 'account': return { label: t('botsPage.profile.today.account'), value: line.name ?? t('botsPage.profile.today.defaultAccount') };
    case 'quotaSession':
    case 'quotaWeekly': return {
      label: t(line.id === 'quotaSession' ? 'botsPage.profile.today.quotaSession' : 'botsPage.profile.today.quotaWeekly'),
      value: line.resetsAt !== undefined
        ? t('botsPage.profile.today.quotaResets', { pct: line.pct, time: formatNoticeTime(line.resetsAt) })
        : t('botsPage.profile.today.quotaUsed', { pct: line.pct }),
    };
    case 'cost': return { label: t('botsPage.profile.today.cost'), value: t('botsPage.profile.today.costValue', { day: usdText(line.dayUsd), total: usdText(line.totalUsd) }) };
  }
}

/** "$1.24". */
export function usdText(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

const ENGINE_ERROR_KEYS: Record<EngineErrorCode, string> = {
  not_installed: 'botsPage.engineError.notInstalled',
  not_logged_in: 'botsPage.engineError.notLoggedIn',
  mcp_missing: 'botsPage.engineError.mcpMissing',
  acp_test_only: 'botsPage.engineError.acpTestOnly',
  unusable: 'botsPage.engineError.unusable',
  api_key_missing: 'settings.factory.claudeAuth.engineError.apiKeyMissing',
  subscription_refused: 'settings.factory.claudeAuth.engineError.subscriptionRefused',
  hermes_not_ready: 'botsPage.engineError.hermesNotReady',
  hermes_mcp_missing: 'botsPage.engineError.hermesMcpMissing',
  hermes_tools_changed: 'botsPage.engineError.hermesToolsChanged',
  my_hermes_unavailable: 'botsPage.engineError.myHermesUnavailable',
  other: 'botsPage.engineError.other',
};

/** Rejects when the page could not be opened. */
async function openClaudeInstallPage(): Promise<void> {
  await window.electronAPI?.shell?.openExternal?.(CLAUDE_CODE_INSTALL_URL);
}

type EngineError = NonNullable<BotStatus['lastError']>;

/** An engine error in one line. */
function engineErrorText(code: EngineErrorCode, account: string | undefined, t: T): string {
  return code === 'not_logged_in' && account ? t('botsPage.engineError.notLoggedInAccount', { account }) : t(ENGINE_ERROR_KEYS[code]);
}

/** The engine error that stopped the bot, when its cause is known. */
function engineErrorOf(row: FactoryBotRow): (EngineError & { code: EngineErrorCode }) | null {
  const err = row.status?.lastError;
  return err?.code && botBudgetView(row.bot, row.status).blocker?.kind === 'errors' ? { ...err, code: err.code } : null;
}

/** What fixes an engine error, for the settings page's card and the chat's
 *  line: its button's label, whether there is one, and what it does
 *  (`run` answers true when it only opened something: the bot stays parked
 *  until it is resumed). */
function useEngineFix({ botId, code, canResume, onResume, t }: { botId: string; code: EngineErrorCode; canResume: boolean; onResume: () => void; t: T }): { label: string; show: boolean; busy: boolean; run: () => Promise<boolean> } {
  const [fixBusy, setFixBusy] = useState(false);
  const engine = bridgeEnginePort();

  const fix = async (): Promise<boolean> => {
    setFixBusy(true);
    try {
      if (code === 'not_installed') {
        await openClaudeInstallPage();
        return true;
      }
      if (code === 'not_logged_in' && engine.login) {
        // The sign-in of the account this bot runs on, in a terminal tab the
        // page steps aside to (as the first screen's Log in does).
        await engine.login(botId);
        const st = useStore.getState();
        st.pushToast({ message: t('botsPage.onboarding.loginOpened'), level: 'info' });
        showWorkspaces(st);
        return true;
      }
      // Bots' Claude sign-in is chosen in Settings › Bots.
      if (code === 'api_key_missing' || code === 'subscription_refused') {
        openFactorySettings();
        return true;
      }
      // Hermes not ready: ask again first, and resume only once it is (else
      // say what still stands in the way).
      const ask = bridgeHermesPort().readiness;
      if ((code === 'hermes_not_ready' || code === 'hermes_mcp_missing') && ask) {
        const r = await ask({ fresh: true });
        if (!r.ready) {
          const view = hermesReadinessView(r);
          useStore.getState().pushToast({ message: t(view.key, view.vars), level: 'warn' });
          return false;
        }
      }
      // mcp_missing / unusable / other / acp / hermes_tools_changed: resume
      // after the owner fixed it, or just open details — Resume is the
      // recovery once the cause is gone.
      if (canResume) onResume();
      return false;
    } catch (err) {
      useStore.getState().pushToast({
        message: err instanceof Error ? err.message : String(err),
        level: 'error',
      });
      return false;
    } finally {
      setFixBusy(false);
    }
  };

  const fixLabel =
    code === 'not_installed' ? t('botsPage.onboarding.install')
      : code === 'not_logged_in' ? t('botsPage.onboarding.login')
        : code === 'api_key_missing' || code === 'subscription_refused' ? t('botsPage.openSettings')
          : t('botsPage.engineError.fix');

  // My Hermes does not run in this version: the fix is another engine in the
  // profile, so there is nothing to retry here.
  const showFix = code !== 'my_hermes_unavailable' && (code === 'not_installed' || (code === 'not_logged_in' && !!engine.login) || code === 'api_key_missing' || code === 'subscription_refused' || canResume);
  return { label: fixLabel, show: showFix, busy: fixBusy, run: fix };
}

/** Localized engine-error card with Fix + details. Pure over the row's lastError. */
function EngineErrorCard({
  botId,
  code,
  account,
  message,
  t,
  onResume,
  canResume,
  busy,
  resumeButton,
}: {
  botId: string;
  code: EngineErrorCode;
  /** `not_logged_in` on a registered account: its name. */
  account?: string;
  message: string;
  t: T;
  onResume: () => void;
  canResume: boolean;
  busy: boolean;
  /** Its own Resume (false where the page's status strip holds the one). */
  resumeButton: boolean;
}) {
  const [open, setOpen] = useState(false);
  const fix = useEngineFix({ botId, code, canResume, onResume, t });

  return (
    <div className="flex flex-col gap-1 pb-1" data-bots-engine-error={code} role="status">
      {/* The buttons wrap below the text in a narrow column (the profile
          popover): the text keeps a readable width, never squeezed to 0. */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1" data-bots-engine-error-row>
        <span className="min-w-[10rem] flex-1 text-[var(--text-sub)]">
          {engineErrorText(code, account, t)}
        </span>
        {fix.show && (
          <Button size="sm" variant="primary" data-bots-engine-error-fix disabled={fix.busy || busy} onClick={() => void fix.run()}>
            {fix.label}
          </Button>
        )}
        {canResume && resumeButton && (
          <Button size="sm" variant="secondary" data-testid="bots-resume-bot" disabled={busy} onClick={onResume}>{t('room.bot.resume')}</Button>
        )}
      </div>
      <button
        type="button"
        data-bots-engine-error-details
        className="self-start text-[11px] text-[var(--text-muted)] underline-offset-2 hover:underline"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? t('botsPage.engineError.hideDetails') : t('botsPage.engineError.showDetails')}
      </button>
      {open && (
        <pre data-bots-engine-error-raw className="max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-[8px] bg-[var(--selection-subtle)] px-2 py-1 text-[11px] text-[var(--text-muted)]">
          {message}
        </pre>
      )}
    </div>
  );
}

/** The owner's Resume of a parked bot. */
function useResume(row: FactoryBotRow, act: FactoryBotPort['act'] | undefined, t: T): { canResume: boolean; busy: boolean; resume: () => Promise<void> } {
  const [busy, setBusy] = useState(false);
  const resume = async () => {
    if (!act) return;
    setBusy(true);
    try {
      const r = await act('resume', row.bot.id);
      if (!r.ok) useStore.getState().pushToast({ message: t('room.bot.actionFailed', { name: row.bot.name, reason: r.message ?? '' }), level: 'error' });
    } catch (err) {
      useStore.getState().pushToast({ message: t('room.bot.actionFailed', { name: row.bot.name, reason: err instanceof Error ? err.message : String(err) }), level: 'error' });
    } finally {
      setBusy(false);
    }
  };
  return { canResume: !!act && botActionsFor(row).resume, busy, resume };
}

/** Why a parked bot takes no turn, in one line: the engine error when its
 *  cause is known, else its park. The one source for the chat's line, the
 *  Needs you home and the settings page's strip. Null: not parked, or off. */
export function parkedText(row: FactoryBotRow, t: T): string | null {
  if (!row.bot.enabled || !row.bot.parked) return null;
  const err = engineErrorOf(row);
  if (err) return engineErrorText(err.code, err.account, t);
  const blocker = botBudgetView(row.bot, row.status).blocker;
  return blocker && blockerText(blocker, row.bot.name, t);
}

/** Per bot, the park (its time) whose fix was opened from the line (a
 *  sign-in, an install page, a setting): the bot stays parked after it, so
 *  the line's one button then resumes it. A sign-in wmux can see land
 *  resumes it by itself (botSignInResume.ts). */
const openedFix = new Map<string, number>();

/** A parked bot's one line above its chat's composer and in the Needs you
 *  home: why it is not working and the one button that helps. An error it
 *  cannot leave by itself has the danger dot and its fix; a bot resting by
 *  the owner or until a time is muted, with Resume. */
export function BotParkedLine({ row, act, t, className }: { row: FactoryBotRow; act?: FactoryBotPort['act']; t: T; className: string }): React.ReactElement | null {
  const { canResume, busy, resume } = useResume(row, act, t);
  const err = engineErrorOf(row);
  const code = err?.code ?? 'other';
  const fix = useEngineFix({ botId: row.bot.id, code, canResume, onResume: () => void resume(), t });
  const [running, setRunning] = useState(false);
  const text = parkedText(row, t);
  if (text === null || !row.bot.parked) return null;
  const at = row.bot.parked.at;
  const stopped = stoppedByError(row.bot);
  // An engine this build cannot run is switched in the bot's settings.
  const switchEngine = code === 'my_hermes_unavailable' || code === 'acp_test_only';
  const fixing = stopped && !!err && openedFix.get(row.bot.id) !== at && !signedInSince(row) && (switchEngine || fix.show);
  const run = async () => {
    if (!fixing) return resume();
    setRunning(true);
    try {
      const canTell = await canTellSignIn(row);
      if (switchEngine) useStore.getState().openBotSettings(row.bot.id);
      else if (!(await fix.run())) return;
      if (canTell) resumeOnceSignedIn(row.bot.id, at);
      openedFix.set(row.bot.id, at);
    } finally {
      setRunning(false);
    }
  };
  return (
    <div className={className} data-bots-parked-line={row.bot.parked.reason} role="status">
      {stopped && <span aria-hidden="true" className="inline-block h-[6px] w-[6px] shrink-0 rounded-full bg-[var(--accent-red)]" />}
      <span className={`min-w-0 flex-1 text-[12px] ${stopped ? 'text-[var(--text-sub)]' : 'text-[var(--text-muted)]'}`}>
        {row.bot.parked.reason === 'human' ? t('botsPage.pausedHint', { name: row.bot.name }) : text}
      </span>
      {(fixing || canResume) && (
        <Button size="sm" variant={stopped ? 'primary' : 'secondary'} className="shrink-0" data-testid={fixing ? 'bots-parked-fix' : 'bots-parked-resume'} disabled={busy || running} onClick={() => void run()}>
          {!fixing ? t('room.bot.resume') : switchEngine ? t('botsPage.openSettings') : fix.label}
        </Button>
      )}
    </div>
  );
}

/** `liveWorkers`: the bot's workers live now (the profile's "Workers now"),
 *  to name the slots held by tasks in review. `underStrip`: shown under the
 *  settings page's status strip, which names the blocker and holds the one
 *  Resume, so it shows neither (an engine error's Fix still resumes once its
 *  cause is gone). `workerLines` false: no worker time or slots (a bot that
 *  starts no wmux workers). */
export function BotToday({ row, act, liveWorkers, t, underStrip = false, workerLines = true }: { row: FactoryBotRow; act?: FactoryBotPort['act']; liveWorkers?: number; t: T; underStrip?: boolean; workerLines?: boolean }) {
  const { canResume, busy, resume } = useResume(row, act, t);
  const view = botBudgetView(row.bot, row.status);
  if (!view.blocker && view.lines.length === 0) return null;
  const inReviewTasks = (row.tasks ?? []).filter((task) => task.stage === 'coded').length;
  const err = engineErrorOf(row);

  return (
    <div className="flex items-baseline gap-3 py-1 text-[12px]" data-bots-profile-today>
      <span className="w-[112px] shrink-0 text-[var(--text-muted)]">{t('botsPage.profile.today')}</span>
      <div className="min-w-0 flex-1">
        {err && (
          <EngineErrorCard
            botId={row.bot.id}
            code={err.code}
            {...(err.account ? { account: err.account } : {})}
            message={err.message}
            t={t}
            canResume={canResume}
            busy={busy}
            onResume={() => void resume()}
            resumeButton={!underStrip}
          />
        )}
        {view.blocker && !err && !underStrip && (
          <div
            className="flex items-center gap-3 pb-1"
            data-bots-profile-blocker={view.blocker.kind}
            {...(row.bot.parked ? { 'data-bots-profile-parked': row.bot.parked.reason } : {})}
          >
            <span className="min-w-0 flex-1 text-[var(--text-sub)]">{blockerText(view.blocker, row.bot.name, t)}</span>
            {canResume && <Button size="sm" variant="secondary" data-testid="bots-resume-bot" disabled={busy} onClick={() => void resume()}>{t('room.bot.resume')}</Button>}
          </div>
        )}
        <ul className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-2 gap-y-0.5 tabular-nums">
          {view.lines.filter((line) => workerLines || (line.id !== 'workerTime' && line.id !== 'workers')).map((line) => {
            const { label, value } = lineText(line, t, liveWorkers, inReviewTasks);
            return (
              <li
                key={line.id}
                data-bots-today-line={line.id}
                data-reached={line.reached ? 'true' : undefined}
                {...(line.id === 'cost' ? { title: t('botsPage.profile.today.costHint') } : {})}
                className={`col-span-2 grid grid-cols-subgrid ${line.reached ? 'text-[var(--accent-yellow)]' : 'text-[var(--text-sub)]'}`}
              >
                <span className={`whitespace-nowrap ${line.reached ? '' : 'text-[var(--text-muted)]'}`}>{label}</span>
                <span {...(line.id === 'turnsDay' ? { 'data-bots-profile-turns': '' } : {})}>{value}</span>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
