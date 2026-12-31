// What a bot's worker does now and its steps so far, on its row in the list
// and on top of its panel (shared/workerNow.ts: the owner's eyes only, never
// the bot's conversation, a card or the ledger). No model call: the words are
// the ones Fleet uses. A signed-in task shows the verb alone.
import { useEffect, useId, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../../stores';
import { joinSteps, workerStep, type WorkerStep, type WorkerStepLine, type WorkerSteps, type WorkerStepsReply } from '../../../shared/workerNow';
import { HOOK_RUNNING_TTL_MS } from '../../stores/selectors/fleet';
import { FOCUS_RING } from '../focusRing';
import { IconCheck } from '../icons';
import { collectTerminalSurfaces } from '../../utils/paneTraversal';

type T = (key: string, vars?: Record<string, string | number>) => string;

const POLL_MS = 3_000;

/** The worker's terminal: the first of its workspace. */
function useWorkerPty(workspaceId: string): string | undefined {
  return useStore((s) => {
    const ws = s.workspaces.find((w) => w.id === workspaceId);
    return ws ? collectTerminalSurfaces(ws.rootPane).find((x) => x.ptyId)?.ptyId : undefined;
  });
}

/** What the worker does now, in the present; null when it is not running a
 *  tool. Any other state replaces it, and one not heard of again goes with the
 *  sidebar's (an agent that died sends no end), so an old line never stays. */
export function useWorkerNow(workspaceId: string, running: boolean, targets: boolean, t: T): string | null {
  const step = useStepNow(workspaceId, running);
  return step && nowText(step, targets, t);
}

function useStepNow(workspaceId: string, running: boolean): WorkerStep | null {
  const pty = useWorkerPty(workspaceId);
  return useStore(useShallow((s) => (running && pty && s.agentClockMs - (s.surfaceActivityAt[pty] ?? 0) < HOOK_RUNNING_TTL_MS ? workerStep(s.surfaceActivity[pty]) : null)));
}

function nowText(step: WorkerStep, targets: boolean, t: T): string {
  return targets && step.target ? t(`fleet.nowing.${step.verb}`, { target: step.target }) : t(`botsPage.now.${step.verb}`);
}

/** One line of the steps, in the past. */
export function stepText(line: WorkerStepLine, targets: boolean, t: T): string {
  if (line.count === 1 && targets && line.target) return t(`fleet.now.${line.verb}`, { target: line.target });
  return line.count === 1 ? t(`botsPage.did.${line.verb}`) : `${t(`botsPage.did.${line.verb}`)} (${line.count})`;
}

/** 118 s → "1:58"; past an hour "1:02:03". */
export function stepClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

/** "7 steps, 1:58": from the first to the newest entry of its transcript. */
export function stepsText(steps: WorkerSteps | null, t: T): string | null {
  if (!steps || steps.count === 0 || steps.startedAt === undefined || steps.lastAt === undefined) return null;
  return t(steps.count === 1 ? 'botsPage.steps.one' : 'botsPage.steps.many', { count: steps.count, time: stepClock(steps.lastAt - steps.startedAt) });
}

/** The worker's steps, read while this is on screen; again every few seconds
 *  while it runs or a long transcript is still being read. */
export function useWorkerSteps(workspaceId: string, running: boolean): WorkerSteps | null {
  const pty = useWorkerPty(workspaceId);
  const [read, setRead] = useState<{ pty: string; steps: WorkerStepsReply } | null>(null);
  const again = running || (read?.pty === pty && read?.steps === 'reading');
  useEffect(() => {
    const ask = window.electronAPI?.chat?.steps;
    if (!pty || !ask) return undefined;
    let on = true;
    let busy = false;
    const go = () => {
      if (busy || document.hidden) return;
      busy = true;
      void ask(pty).then((steps) => { if (on) setRead({ pty, steps }); }, () => undefined).finally(() => { busy = false; });
    };
    go();
    // What changed while the window was hidden.
    document.addEventListener('visibilitychange', go);
    const timer = again ? setInterval(go, POLL_MS) : undefined;
    return () => { on = false; clearInterval(timer); document.removeEventListener('visibilitychange', go); };
  }, [pty, again]);
  return read && read.pty === pty && read.steps !== 'reading' ? read.steps : null;
}

/** On the worker's row: the line now, then the count. */
export function WorkerRowNow({ workspaceId, targets, t }: { workspaceId: string; targets: boolean; t: T }) {
  const now = useWorkerNow(workspaceId, true, targets, t);
  const count = stepsText(useWorkerSteps(workspaceId, true), t);
  if (!now && !count) return null;
  const text = [now, count].filter(Boolean).join(' · ');
  return <span data-bots-worker-now title={text} className="mt-0.5 block truncate text-[11px] tabular-nums text-[var(--text-muted)]">{text}</span>;
}

/** Lines of the steps shown before Show more. */
const STEPS_SHORT = 4;

/** On top of the worker's panel: what it does now with how long it has been at
 *  it, then its newest steps, the one still running marked. The transcript
 *  holds no time per step, so only the whole has one. */
export function WorkerPanelNow({ workspaceId, running, targets, t }: { workspaceId: string; running: boolean; targets: boolean; t: T }) {
  const step = useStepNow(workspaceId, running);
  const steps = useWorkerSteps(workspaceId, running);
  const [all, setAll] = useState(false);
  const listId = useId();
  const count = stepsText(steps, t);
  if (!step && !count) return null;
  const lines = steps ? joinSteps(steps.recent) : [];
  const shown = all ? lines : lines.slice(-STEPS_SHORT);
  return (
    <div data-bots-worker-now aria-label={t('botsPage.steps.label')} role="group">
      <div className="wmux-bots-worker-now">
        <span className="block text-[12px] tabular-nums text-[var(--text-muted)]">{[step ? t('botsPage.steps.now') : null, count].filter(Boolean).join(' · ')}</span>
        {step && <span className="block truncate font-semibold text-[var(--text-main)]" title={nowText(step, targets, t)}>{nowText(step, targets, t)}</span>}
      </div>
      {shown.length > 0 && (
        <ol id={listId} className="wmux-bots-worker-steps" data-bots-worker-steps>
          {shown.map((line, i) => {
            const now = i === shown.length - 1 && step?.verb === line.verb;
            return (
              <li key={lines.length - shown.length + i} aria-current={now ? 'step' : undefined}>
                <span aria-hidden="true" className="inline-flex w-4 shrink-0 justify-center">{now ? <span className="wmux-bots-who-dot" /> : <IconCheck size={14} />}</span>
                <span className="min-w-0 truncate">{stepText(line, targets, t)}</span>
              </li>
            );
          })}
        </ol>
      )}
      {lines.length > STEPS_SHORT && (
        <button type="button" data-bots-worker-steps-toggle aria-expanded={all} aria-controls={listId} onClick={() => setAll((v) => !v)} className={`wmux-bots-more ${FOCUS_RING}`}>{t(all ? 'room.showLess' : 'room.showMore')}</button>
      )}
    </div>
  );
}
