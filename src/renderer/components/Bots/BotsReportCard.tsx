// ─── A task's report as one card (botsReport.ts) ─────────────────────────
//
// What became of a bot's task, at a glance: its state and name, then two
// parts that are never mixed. "The worker says" is the worker's own text,
// plain: no markdown, no links, a character that does not show written out,
// cut with Show all. "wmux checked" is what main found itself: the check and
// the commit it ran on, the changed files, the pull request and its checks. A
// check that failed, or did not run, is said there in so many words; a failed
// one comes first. A signed-in task's card has counts and status only.
import { useEffect, useRef, useState } from 'react';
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
import { reportView, whyKey, type ReportCheck, type ReportView, type TaskReport } from './botsReport';
import { clockTime, fullTime } from './botsTimeline';

type T = (key: string, vars?: Record<string, string | number>) => string;
type Tone = 'good' | 'bad' | 'warn' | 'plain';

/** Somebody else's words as they are: hidden characters written out. */
const plain = (text: string): string => hiddenWrittenOut(text.replace(/\r\n?/g, '\n'));

/** A text longer than this is cut, with Show all. */
const LONG = { chars: 280, lines: 4 } as const;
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

function Toggle({ open, more, less, onClick, ...rest }: { open: boolean; more: string; less: string; onClick: () => void; [data: `data-${string}`]: string | boolean }) {
  return <button type="button" aria-expanded={open} onClick={onClick} className={`wmux-bots-more ${FOCUS_RING}`} {...rest}>{open ? less : more}</button>;
}

function Said({ text, id, t, onFold }: { text: string; id: string; t: T; onFold?: () => void }) {
  const [open, toggle] = useOpened(`says:${id}`, onFold);
  const shown = plain(text);
  const long = shown.length > LONG.chars || shown.split('\n').length > LONG.lines;
  return (
    <>
      <div data-report-says dir="auto" className={`wmux-bots-report-said${long && !open ? ' is-cut' : ''}`}>{shown}</div>
      {long && <Toggle open={open} more={t('bots.savedFrom.showAll')} less={t('room.showLess')} onClick={toggle} data-report-says-all />}
    </>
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

function pathList(paths: readonly string[], all: boolean, t: T): string {
  const shown = all ? paths : paths.slice(0, FILES_SHOWN);
  const more = paths.length - shown.length;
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
  /** Opens the task's own thread. */
  onThread?: () => void;
  /** Apply to my checkout and Resume. */
  action?: React.ReactNode;
  /** The reader opened or folded a part of it, once drawn. */
  onFold?: () => void;
}

export default function BotsReportCard({ report, task, t, now, prChip, onQuestion, onTerminal, onThread, action, onFold }: BotsReportCardProps): React.ReactElement {
  const v: ReportView = reportView(report, task);
  const id = `${report.workspaceId}:${report.taskId}`;
  const [details, toggleDetails] = useOpened(`details:${id}`, onFold);
  const pane = task ? task.workerWorkspaceId ?? task.taskWorkspaceId : '';
  const paneOpen = useStore((s) => !!pane && s.workspaces.some((w) => w.id === pane));
  const title = plain(v.title) || t('botsPage.report.untitled');
  const state = t(`botsPage.report.state.${v.head}`);
  const check = checkText(v.check, t, v.stored);
  const first = v.head === 'checkFailed' || v.head === 'sameFailure';
  const asks = v.head === 'needsInput' && onQuestion;

  const worker = (() => {
    if (v.signedIn) {
      return (
        <div className="wmux-bots-report-part" data-report-part="worker">
          <div className="wmux-bots-report-label">{t('botsPage.report.workerSays')}</div>
          <div data-report-signed-in className="text-[var(--text-muted)]">{t(v.head === 'needsInput' ? 'botsPage.report.signedInAsks' : 'botsPage.report.signedIn')}</div>
          {v.evidence && <div data-report-evidence>{t('botsPage.report.evidence', v.evidence)}</div>}
        </div>
      );
    }
    // The bot asks the owner already: its question is not said twice.
    if (asks || (v.says?.by === 'wmux') || (!v.says && !v.evidence)) return null;
    const label = v.says?.by === 'bot' ? 'botsPage.report.botSays' : v.head === 'needsInput' ? 'botsPage.report.workerAsks' : 'botsPage.report.workerSays';
    return (
      <div className="wmux-bots-report-part" data-report-part="worker">
        <div className="wmux-bots-report-label">{t(label)}</div>
        {v.says && <Said text={v.says.text} id={id} t={t} {...(onFold ? { onFold } : {})} />}
        {v.evidence && <div data-report-evidence className="text-[var(--text-muted)]">{t('botsPage.report.evidence', v.evidence)}</div>}
      </div>
    );
  })();

  const changed = task?.changed;
  const calls = task ? connectorCallsLabel(task.connectorCalls, t) : null;
  const pr = task?.pr;
  const grade = v.grade;
  const graded = grade ? shownPrGrade(grade, now ?? Date.now()) : null;
  const prTone: Tone = graded === 'red' ? 'bad' : graded === 'green' ? 'good' : graded === 'pending' || !graded ? 'plain' : 'warn';
  const checked = (
    <div className="wmux-bots-report-part" data-report-part="wmux">
      <div className="wmux-bots-report-label">{t('botsPage.report.wmuxChecked')}</div>
      <ul className="wmux-bots-report-facts">
        {v.why && <Fact tone="plain" name="why">{t(whyKey(v.why.code), { agent: v.why.agent ?? 'Claude Code' })}</Fact>}
        {v.says?.by === 'wmux' && <Fact tone="plain" name="why">{plain(v.says.text)}</Fact>}
        <Fact tone={check.tone} name="check">{check.text}</Fact>
        {v.head === 'sameFailure' && <Fact tone="bad" name="same-failure">{t('botsPage.report.sameFailure')}</Fact>}
        {changed && (
          <Fact tone={changed.outside.length > 0 ? 'bad' : 'plain'} name="changed">
            {changed.count === 1 ? t('botsPage.report.changed.one') : t('botsPage.report.changed.count', { count: changed.count })}
            {changed.outside.length > 0 && `. ${t('botsPage.report.changed.outside', { files: pathList(changed.outside, details, t) })}`}
          </Fact>
        )}
        {!changed && v.code && !v.stored && <Fact tone="plain" name="changed">{t('botsPage.report.changed.notCompared')}</Fact>}
        {pr ? (
          <Fact tone={prTone} name="pr">
            {grade ? prGradesLabel([grade], now ?? Date.now(), t) : t(`botsPage.report.pr.${pr.state}`, { number: pr.number })}
            {prChip && <span className="ml-1.5 inline-flex align-middle">{prChip}</span>}
          </Fact>
        ) : v.code && !v.stored && <Fact tone="plain" name="pr">{t('botsPage.report.pr.none')}</Fact>}
        {v.named.map((g) => <Fact key={g.prNumber} tone="bad" name="named-pr">{t('botsPage.report.pr.named', { result: prGradesLabel([g], now ?? Date.now(), t) ?? '' })}</Fact>)}
        {calls && <Fact tone={task?.connectorCalls?.some((c) => c.reached) ? 'warn' : 'plain'} name="calls">{calls}</Fact>}
      </ul>
    </div>
  );

  const files = task?.files;
  const evidenceBody = v.check.card && v.check.state === 'notRun' ? ownerCardText(v.check.card, [], undefined, t).body : '';
  const criteria = task?.criteria ?? [];
  const hasDetails = criteria.length > 0 || !!v.check.tail || !!evidenceBody || !!onThread || (changed?.paths.length ?? 0) > 0 || (files?.length ?? 0) > FILES_SHOWN;
  const terminal = paneOpen && onTerminal && (v.mark === 'needsYou' || v.mark === 'working') ? () => onTerminal(pane) : null;

  return (
    <div className="wmux-bots-msg" data-bots-bubble="report" data-room-card-id={report.anchor.id}>
      <div className="wmux-bots-msg-main">
        <section className="wmux-bots-work wmux-bots-report" aria-label={t('botsPage.report.label', { title })} data-bots-report={report.taskId} data-report-head={v.head} data-report-stored={v.stored || undefined}>
          <div className="wmux-bots-work-meta">
            <StateMark state={v.mark} />
            <span data-report-state className={stateClass(v.mark)}>{state}</span>
            <span aria-hidden="true">·</span>
            {v.stored
              ? <span data-report-as-of>{t('botsPage.report.asOf', { date: new Date(v.at).toLocaleDateString(getLocale(), { year: 'numeric', month: 'short', day: 'numeric' }) })}</span>
              : <span className="tabular-nums" title={fullTime(v.at)}>{clockTime(v.at)}</span>}
          </div>
          <div className="wmux-bots-work-title" dir="auto">{title}</div>
          {asks && (
            <div className="wmux-bots-report-part" data-report-part="question">
              <button type="button" data-report-question onClick={onQuestion} className={`wmux-bots-more ${FOCUS_RING}`}>{t('botsPage.report.seeQuestion')}</button>
            </div>
          )}
          {first ? checked : worker}
          {v.head === 'sameFailure' && onQuestion && (
            <button type="button" data-report-question onClick={onQuestion} className={`wmux-bots-more ${FOCUS_RING}`}>{t('botsPage.report.seeQuestion')}</button>
          )}
          {first ? worker : checked}
          {files && files.length > 0 && (
            <div className="wmux-bots-report-part" data-report-part="files">
              <div className="wmux-bots-report-label">{t('botsPage.report.files.label')}</div>
              <div data-report-files="agreed">{t('botsPage.report.files.agreed', { files: pathList(files, details, t) })}</div>
              {(task?.filesAdded ?? []).map((a) => <div key={`${a.at}:${a.files[0]}`} data-report-files="added">{t('botsPage.report.files.added', { files: pathList(a.files, details, t), time: fullTime(a.at) })}</div>)}
            </div>
          )}
          {details && hasDetails && (
            <div className="wmux-bots-report-details" data-report-details>
              {criteria.length > 0 && (
                <div className="wmux-bots-report-part">
                  <div className="wmux-bots-report-label">{t('botsPage.report.doneMeans')}</div>
                  <ul className="list-disc pl-5">{criteria.map((c, i) => <li key={i}>{plain(c)}</li>)}</ul>
                </div>
              )}
              {changed && changed.paths.length > 0 && (
                <div className="wmux-bots-report-part">
                  <div className="wmux-bots-report-label">{t('botsPage.report.changed.list')}</div>
                  <div data-report-changed-paths>{changed.paths.map(plain).join(', ')}{changed.count > changed.paths.length ? ` ${t('botsPage.report.files.more', { count: changed.count - changed.paths.length })}` : ''}</div>
                </div>
              )}
              {v.check.tail && (
                <div className="wmux-bots-report-part">
                  <div className="wmux-bots-report-label">{t('botsPage.report.output')}</div>
                  <pre data-report-output className="wmux-bots-report-output">{plain(v.check.tail)}</pre>
                </div>
              )}
              {evidenceBody && <div className="wmux-bots-report-part whitespace-pre-wrap" data-report-not-run>{plain(evidenceBody)}</div>}
              {onThread && <button type="button" data-report-thread onClick={onThread} className={`wmux-bots-more ${FOCUS_RING}`}>{t('botsPage.work.openThread')}</button>}
            </div>
          )}
          {(hasDetails || terminal) && (
            <div className="wmux-bots-report-foot">
              {hasDetails && <Toggle open={details} more={t('botsPage.chat.details')} less={t('room.showLess')} onClick={toggleDetails} data-report-details-toggle />}
              {terminal && <Button size="sm" variant="secondary" data-report-terminal onClick={terminal}>{t('botsPage.report.openTerminal')}</Button>}
            </div>
          )}
          {action}
        </section>
      </div>
    </div>
  );
}
