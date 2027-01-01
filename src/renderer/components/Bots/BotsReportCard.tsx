// ─── A task's report as one card (botsReport.ts) ─────────────────────────
//
// What became of a bot's task, at a glance: its state and name, then two
// parts that are never mixed. "The worker says" is the worker's own text,
// plain: no markdown, no links, a character that does not show written out.
// "wmux checked" is what main found itself: the check and the commit it ran
// on, the changed files, the pull request and its checks. A check that failed,
// or did not run, is said there in so many words; a failed one comes first. A
// signed-in task's card has counts and status only.
//
// Folded it is read at a glance: two lines of the worker's words, and of
// wmux's only what says something. One Details opens the rest. Never behind
// it: a check that failed, was skipped or has not run, files outside the
// agreed ones, files added later, and a stop after the same failure twice.
import { Fragment, useEffect, useRef, useState } from 'react';
import type { BotTaskView } from '../../../shared/botTask';
import { shownPrGrade } from '../../../shared/botTask';
import { hiddenWrittenOut } from '../../../shared/botTextScan';
import { getLocale } from '../../i18n';
import { useStore } from '../../stores';
import { FOCUS_RING } from '../focusRing';
import Button from '../ui/Button';
import { ownerCardText } from '../Room/roomFormat';
import { StateMark, stateClass } from './BotsWorkCard';
import { connectorCallsLabel, prGradesLabel } from './BotsWorkerTree';
import { reportView, whyKey, type ReportCheck, type ReportHead, type ReportView, type TaskReport } from './botsReport';
import { clockTime, fullTime } from './botsTimeline';

type T = (key: string, vars?: Record<string, string | number>) => string;
type Tone = 'good' | 'bad' | 'warn' | 'plain';

/** Somebody else's words as they are: hidden characters written out. */
const plain = (text: string): string => hiddenWrittenOut(text.replace(/\r\n?/g, '\n'));

/** Whether two folded lines cannot hold a text. */
const isLong = (text: string): boolean => text.length > 60 || text.includes('\n');
const FILES_SHOWN = 6;

/** What the owner opened on each card, kept for the session: the card moves
 *  on with its task and stays as it was left. */
const opened = new Set<string>();
function useOpened(key: string, onFold?: () => void): [boolean, () => void] {
  const [open, setOpen] = useState(() => opened.has(key));
  const drawn = useRef(open);
  useEffect(() => {
    if (drawn.current === open) return;
    drawn.current = open;
    onFold?.();
  }, [open, onFold]);
  return [open, () => {
    if (open) opened.delete(key);
    else opened.add(key);
    setOpen(!open);
  }];
}

/** A label that runs into the text after it, so a folded part is one line. */
function Label({ children }: { children: React.ReactNode }) {
  return <span className="wmux-bots-report-label">{children}</span>;
}

/** Somebody else's words: folded, two lines of them run together; open, whole,
 *  their paragraphs apart. */
function Said({ text, label, open }: { text: string; /** Absent: nobody is named. */ label?: string; open: boolean }) {
  const shown = plain(text);
  if (!open) return <div data-report-says dir="auto" className="wmux-bots-report-said is-cut">{label && <><Label>{label}</Label> </>}{shown.replace(/\s*\n\s*/g, ' ')}</div>;
  return (
    <div data-report-says dir="auto" className="wmux-bots-report-said">
      {label && <Label>{label}</Label>}
      {shown.split(/\n{2,}/).map((para, i) => <p key={i}>{para}</p>)}
    </div>
  );
}

const TONE: Readonly<Record<Tone, string>> = { good: 'text-[var(--accent-green)]', bad: 'text-[var(--accent-red)]', warn: 'text-[var(--accent-yellow)]', plain: 'text-[var(--text-muted)]' };
const SIGN: Readonly<Record<Tone, string>> = { good: '✓', bad: '✕', warn: '–', plain: '·' };

function Fact({ tone, name, children }: { tone: Tone; name: string; children: React.ReactNode }) {
  return (
    <li data-report-fact={name} data-tone={tone}>
      <span aria-hidden="true" className={`wmux-bots-report-sign ${TONE[tone]}`}>{SIGN[tone]}</span>
      <span className="min-w-0">{children}</span>
    </li>
  );
}

/** The check in a sentence, and how it reads. */
export function checkText(check: ReportCheck, t: T, stored = false): { text: string; tone: Tone } {
  const command = check.command ? plain(check.command) : t('botsPage.report.check.theCheck');
  const at = check.sha ? ` ${t('botsPage.report.check.at', { sha: check.sha.slice(0, 7) })}` : '';
  const said = ((): { text: string; tone: Tone } => {
    switch (check.state) {
      case 'passed': return { text: `${t('botsPage.report.check.passed', { command })}${at}`, tone: 'good' };
      case 'unpinned': return { text: t('botsPage.report.check.unpinned', { command }), tone: 'warn' };
      case 'failed': return { text: `${check.exit === undefined ? t('botsPage.report.check.failed', { command }) : t('botsPage.report.check.failedExit', { command, exit: check.exit })}${at}`, tone: 'bad' };
      case 'killed': return { text: `${t('botsPage.report.check.killed', { command })}${at}`, tone: 'bad' };
      case 'notRun': return { text: t('botsPage.report.check.notRun', { why: t(`botsPage.report.notRun.${check.why ?? 'other'}`) }), tone: 'warn' };
      case 'notForKind': return { text: t('botsPage.report.check.notForKind'), tone: 'plain' };
      default: return { text: t(stored ? 'botsPage.report.check.noRecord' : 'botsPage.report.check.none'), tone: 'plain' };
    }
  })();
  // An older result is neither good nor bad news about the present work.
  return check.earlier ? { text: t('botsPage.report.check.earlier', { result: said.text }), tone: said.tone === 'bad' ? 'bad' : 'warn' } : said;
}

function pathList(paths: readonly string[], all: boolean, t: T, total = paths.length): string {
  const shown = all ? paths : paths.slice(0, FILES_SHOWN);
  const more = total - shown.length;
  return `${shown.map(plain).join(', ')}${more > 0 ? ` ${t('botsPage.report.files.more', { count: more })}` : ''}`;
}

export interface BotsReportCardProps {
  report: TaskReport;
  /** The task as main holds it now (absent: main holds it no more). */
  task?: BotTaskView;
  t: T;
  now?: number;
  /** The chip of the pull request from the task's branch, from its address as main knows it. */
  prChip?: React.ReactNode;
  /** Goes to the open question about this task (absent: none is open). */
  onQuestion?: () => void;
  /** Opens the worker's terminal beside the chat. */
  onTerminal?: (workspaceId: string) => void;
  /** Puts words to its bot in the message box, for the owner to send. */
  onAsk?: (text: string) => void;
  /** Opens the task's own thread. */
  onThread?: () => void;
  /** Apply to my checkout: behind Details beside a failed check. */
  apply?: React.ReactNode;
  resume?: React.ReactNode;
  /** The reader opened or folded a part of it, once drawn. */
  onFold?: () => void;
}

/** What the owner can have the bot do about a task that stands still, so that
 *  no state is without a next step: the last part of `botsPage.report.ask.*`.
 *  None while it goes on by itself or is done. */
const ASK: Readonly<Partial<Record<ReportHead, 'answer' | 'again' | 'check'>>> = {
  needsInput: 'answer', sameFailure: 'again', checkFailed: 'again', failed: 'again', cancelled: 'again', stoppedByOwner: 'again',
  notChecked: 'check', doneUnchecked: 'check', waitingUnchecked: 'check', checkedOpen: 'check',
};

/** A pull request's checks without its number, which its link says. */
function prState(pr: NonNullable<BotTaskView['pr']>, v: ReportView, at: number, t: T): { text: string; tone: Tone } {
  if (!v.grade) return { text: t(`botsPage.report.prIs.${pr.state}`), tone: 'plain' };
  const graded = shownPrGrade(v.grade, at);
  const names = graded === 'red' && v.grade.failing?.length ? plain(v.grade.failing.join(', ')) : '';
  return {
    text: names ? t('botsPage.report.prIs.redNamed', { names }) : t(`botsPage.report.prIs.${graded === 'closed' ? 'gradedClosed' : graded}`),
    tone: graded === 'red' ? 'bad' : graded === 'green' ? 'good' : graded === 'pending' ? 'plain' : 'warn',
  };
}

export default function BotsReportCard({ report, task, t, now = Date.now(), prChip, onQuestion, onTerminal, onAsk, onThread, apply, resume, onFold }: BotsReportCardProps): React.ReactElement {
  const v: ReportView = reportView(report, task);
  const [open, toggle] = useOpened(`${report.workspaceId}:${report.taskId}`, onFold);
  const pane = task ? task.workerWorkspaceId ?? task.taskWorkspaceId : '';
  const paneOpen = useStore((s) => !!pane && s.workspaces.some((w) => w.id === pane));
  const title = plain(v.title) || t('botsPage.report.untitled');
  const check = checkText(v.check, t, v.stored);
  const failed = check.tone === 'bad';
  const asking = v.head === 'needsInput';
  // A failed check, an earlier one too, is read before the worker's claim; a
  // question is no claim.
  const first = (failed && !asking) || v.head === 'sameFailure';
  // Nothing checked while it asks: a quiet word beside the action, no box for it.
  const quiet = asking && v.check.state === 'none' && !open;
  const changed = task?.changed;
  const outside = changed?.outsideCount ?? 0;
  const files = task?.files ?? [];
  const added = task?.filesAdded ?? [];
  const calls = task ? connectorCallsLabel(task.connectorCalls, t) : null;
  const pr = task?.pr;

  const words = v.signedIn ? t(asking ? 'botsPage.report.signedInAsks' : 'botsPage.report.signedIn') : null;
  const evidence = v.evidence && <div data-report-evidence className="text-[var(--text-muted)]">{v.evidence.total > 0 ? t('botsPage.report.evidence', v.evidence) : t('botsPage.report.evidence.none')}</div>;
  // A question the bot asks the owner already is not said twice.
  const says = (asking && onQuestion) || v.says?.by === 'wmux' ? null : v.says;
  const label = t(says?.by === 'bot' ? 'botsPage.report.botSays' : says?.by === 'agent' ? 'botsPage.report.agentSays' : asking && !v.signedIn ? 'botsPage.report.workerAsks' : 'botsPage.report.workerSays');
  const worker = (words || says || evidence) && (
    <div className="wmux-bots-report-part" data-report-part="worker">
      {says ? <Said text={says.text} {...(says.by ? { label } : {})} open={open} /> : <Label>{label}</Label>}
      {words && <span data-report-signed-in className="text-[var(--text-muted)]"> {words}</span>}
      {evidence}
    </div>
  );

  const facts: React.ReactNode[] = [];
  const fact = (tone: Tone, name: string, text: React.ReactNode) => facts.push(<Fact key={`${name}:${facts.length}`} tone={tone} name={name}>{text}</Fact>);
  if (v.why) fact('plain', 'why', t(whyKey(v.why.code), { agent: v.why.agent ?? 'Claude Code' }));
  if (v.says?.by === 'wmux') fact('plain', 'why', plain(v.says.text));
  if (!quiet && (open || v.check.state !== 'notForKind')) fact(check.tone, 'check', check.text);
  if (v.head === 'sameFailure') fact('bad', 'same-failure', t('botsPage.report.sameFailure'));
  if (changed) {
    fact(outside > 0 ? 'bad' : 'plain', 'changed', `${changed.count === 1 ? t('botsPage.report.changed.one') : t('botsPage.report.changed.count', { count: changed.count })}${outside > 0 ? `. ${changed.outside.length > 0 ? t('botsPage.report.changed.outside', { files: pathList(changed.outside, open, t, outside) }) : t('botsPage.report.changed.outsideCount', { count: outside })}` : ''}`);
  } else if (open && v.code && !v.stored) fact('plain', 'changed', t('botsPage.report.changed.notCompared'));
  if (pr) {
    const state = prState(pr, v, now, t);
    fact(state.tone, 'pr', prChip ? <>{prChip} {state.text}</> : `PR #${pr.number}: ${state.text}`);
  } else if (v.code && !v.stored && (open || !asking)) fact('plain', 'pr', t('botsPage.report.pr.none'));
  for (const g of v.named) fact('bad', 'named-pr', t('botsPage.report.pr.named', { result: prGradesLabel([g], now, t) ?? '' }));
  if (calls) fact(task?.connectorCalls?.some((c) => c.reached) ? 'warn' : 'plain', 'calls', calls);
  const checked = facts.length > 0 && (
    <div className="wmux-bots-report-part" data-report-part="wmux">
      <ul className={`wmux-bots-report-facts${open ? ' is-open' : ''}`}>
        <li><Label>{t('botsPage.report.wmuxChecked')}</Label></li>
        {facts}
      </ul>
    </div>
  );

  const unsettled = v.refused ?? (v.check.state === 'notRun' ? v.check.card : undefined);
  const notRun = unsettled ? ownerCardText(unsettled, [], undefined, t).body : '';
  const criteria = task?.criteria ?? [];
  const agreedShown = files.length > 0 && (open || added.length > 0 || outside > 0);
  const terminal = paneOpen && onTerminal && (asking || v.mark === 'working') ? <Button size="sm" variant="secondary" data-report-terminal onClick={() => onTerminal(pane)}>{t('botsPage.report.openTerminal')}</Button> : null;
  const question = onQuestion && (asking || v.head === 'sameFailure') ? <Button size="sm" variant="secondary" data-report-question onClick={onQuestion}>{t('botsPage.report.seeQuestion')}</Button> : null;
  const asks = onAsk ? ASK[v.head] ?? (v.refused ? 'again' : undefined) : undefined;
  const ask = asks && onAsk ? <Button size="sm" variant="secondary" data-report-ask={asks} onClick={() => onAsk(t(`botsPage.report.ask.${asks}.text`, { title }))}>{t(`botsPage.report.ask.${asks}`)}</Button> : null;
  // One action on the folded card, the nearest to what it needs; the others
  // are in Details. Its bot is asked when nothing nearer works. Work that
  // failed or stopped goes on first; it is applied from Details.
  const again = asks === 'again';
  const actions = [question, terminal, ...(again ? [resume, ask] : asks === 'answer' ? [ask, resume] : [failed ? null : apply, ask, resume])].filter(Boolean);
  const rest = [...actions.slice(1), ...((again || failed || asks === 'answer') && apply ? [apply] : [])];
  const more = (!!says && isLong(plain(says.text))) || criteria.length > 0 || !!v.check.tail || !!notRun || !!onThread || rest.length > 0
    || (changed?.paths.length ?? 0) > 0 || (v.code && !v.stored) || v.check.state === 'notForKind' || (files.length > 0 && !agreedShown);

  return (
    <div className="wmux-bots-msg" data-bots-bubble="report" data-room-card-id={report.anchor.id}>
      <div className="wmux-bots-msg-main">
        <section className="wmux-bots-work wmux-bots-report" aria-label={t('botsPage.report.label', { title })} data-bots-report={report.taskId} data-report-head={v.head} data-report-stored={v.stored || undefined}>
          <div className="wmux-bots-work-meta">
            <StateMark state={v.mark} />
            <span data-report-state className={stateClass(v.mark)}>{t(`botsPage.report.state.${v.head}`)}</span>
            <span aria-hidden="true">·</span>
            {v.stored
              ? <span data-report-as-of>{t('botsPage.report.asOf', { date: new Date(v.at).toLocaleDateString(getLocale(), { year: 'numeric', month: 'short', day: 'numeric' }) })}</span>
              : <span className="tabular-nums" title={fullTime(v.at)}>{clockTime(v.at)}</span>}
          </div>
          <div className="wmux-bots-report-title" dir="auto">{title}</div>
          {first ? checked : worker}
          {first ? worker : checked}
          {v.forced && (
            <div className="wmux-bots-report-part" data-report-part="forced" dir="auto">
              {v.forced.reason ? t('botsPage.report.forced.reason', { reason: plain(v.forced.reason) }) : t('botsPage.report.forced')}
            </div>
          )}
          {agreedShown && (
            <div className="wmux-bots-report-part" data-report-part="files">
              <div data-report-files="agreed"><Label>{t('botsPage.report.files.label')}</Label> {t('botsPage.report.files.agreed', { files: pathList(files, open, t) })}</div>
              {added.map((a) => <div key={`${a.at}:${a.files[0]}`} data-report-files="added">{t('botsPage.report.files.added', { files: pathList(a.files, open, t), time: fullTime(a.at) })}</div>)}
            </div>
          )}
          {open && (
            <div className="wmux-bots-report-details" data-report-details>
              {criteria.length > 0 && (
                <div className="wmux-bots-report-part">
                  <Label>{t('botsPage.report.doneMeans')}</Label>
                  <ul className="list-disc pl-5">{criteria.map((c, i) => <li key={i}>{plain(c)}</li>)}</ul>
                </div>
              )}
              {changed && changed.paths.length > 0 && (
                <div className="wmux-bots-report-part" data-report-changed-paths>
                  <Label>{t('botsPage.report.changed.list')}</Label> {changed.paths.map(plain).join(', ')}{changed.count > changed.paths.length ? ` ${t('botsPage.report.files.more', { count: changed.count - changed.paths.length })}` : ''}
                </div>
              )}
              {v.check.tail && (
                <div className="wmux-bots-report-part">
                  <Label>{t('botsPage.report.output')}</Label>
                  <pre data-report-output className="wmux-bots-report-output">{plain(v.check.tail)}</pre>
                </div>
              )}
              {notRun && <div className="wmux-bots-report-part whitespace-pre-wrap" data-report-not-run>{plain(notRun)}</div>}
              {onThread && <button type="button" data-report-thread onClick={onThread} className={`wmux-bots-more ${FOCUS_RING}`}>{t('botsPage.work.openThread')}</button>}
              {rest.length > 0 && <div data-report-rest className="wmux-bots-report-foot is-rest">{rest.map((a, i) => <Fragment key={i}>{a}</Fragment>)}</div>}
            </div>
          )}
          {(more || quiet || actions.length > 0) && (
            <div className="wmux-bots-report-foot" data-report-foot>
              {quiet && <span data-report-quiet className="text-[var(--text-muted)]">{check.text}</span>}
              {more && <button type="button" data-report-details-toggle aria-expanded={open} onClick={toggle} className={`wmux-bots-more ${FOCUS_RING}`}>{open ? t('room.showLess') : t('botsPage.chat.details')}</button>}
              {actions[0] && <span className="ml-auto">{actions[0]}</span>}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
