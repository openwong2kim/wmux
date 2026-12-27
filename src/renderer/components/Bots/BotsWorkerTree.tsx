// ─── A bot's workers, nested under its row in the list ───────────────────
//
// Owner decision 2026-10-14: the Bots list shows each bot's workers the way
// the Sidebar shows a workspace's fan-out tasks — an indented row per worker
// on a hairline guide, its status mark, the fan-out mark and the task's
// title, and under it the branch with its +/− diff counts (not the git
// line's clean dot: one dot per row, the state mark). Live workers come
// first, then ended tasks whose workspace is still open (botWorkerTree); a
// row drops off when its workspace is cleared. A click shows the worker's
// terminal in the panel beside the chat (BotsWorkerPanel); the row it shows
// is selected. The rows reuse the Sidebar's marks (StatusMarkView,
// IconFanOut, IconGitBranch), not its task group, whose menu closes
// worktrees.
import { useStore } from '../../stores';
import type { AgentStatus } from '../../../shared/types';
import { FOCUS_RING } from '../focusRing';
import { IconChevron, IconFanOut, IconGitBranch } from '../icons';
import { StatusMarkView } from '../Sidebar/AgentMarks';
import { shownPrGrade, type BotTaskView } from '../../../shared/botTask';
import type { BotTreeRow } from './botsModel';
import { WorkerRowNow } from './WorkerNow';

type T = (key: string, vars?: Record<string, string | number>) => string;

/** A reported non-code task's evidence grade in words, as the rail and the
 *  tree say it: Not verified, or how much is attached; nothing once every
 *  item is verified or before a report. */
export function verificationLabel(v: BotTaskView['verification'], t: T): string | null {
  if (!v || v.state === 'verified') return null;
  return t(v.state === 'partial' ? 'botsPage.task.evidencePartial' : 'botsPage.task.notVerified', { verified: v.verified, total: v.total });
}

/** The evidence grade's mark, in the caution yellow (the rail's task row
 *  and the tree's row). `prefix`: text before the words (the rail's " · "). */
export function TaskVerification({ verification, t, className, prefix = '' }: { verification: BotTaskView['verification']; t: T; className: string; prefix?: string }) {
  const label = verificationLabel(verification, t);
  if (!label || !verification) return null;
  return <span data-bots-task-verification={verification.state} className={className}>{`${prefix}${label}`}</span>;
}

/** A task's calls to its capped connections, one phrase each: "image-gen:
 *  12/20 calls", or "image-gen: limit reached (20 calls)" once a call past
 *  the limit was refused. Null for none. Pure. */
export function connectorCallsLabel(calls: BotTaskView['connectorCalls'], t: T): string | null {
  if (!calls || calls.length === 0) return null;
  return calls.map((c) => (c.reached
    ? t('botsPage.task.connectorLimitReached', { name: c.name, limit: c.limit })
    : t('botsPage.task.connectorCalls', { name: c.name, calls: c.calls, limit: c.limit }))).join(' · ');
}

/** The capped connections' calls as one muted line (the rail's task row,
 *  the tree's row and a work item's row). */
export function TaskConnectorCalls({ calls, t, className, prefix = '' }: { calls: BotTaskView['connectorCalls']; t: T; className: string; prefix?: string }) {
  const label = connectorCallsLabel(calls, t);
  if (!label || !calls) return null;
  return <span data-bots-task-connector-calls={calls.some((c) => c.reached) ? 'reached' : 'counting'} title={label} className={className}>{`${prefix}${label}`}</span>;
}

/** The checks of a task's reported PRs, one phrase each: "PR #42: checks
 *  passed", "PR #42: checks failed: lint". Null for none. Pure. */
export function prGradesLabel(grades: BotTaskView['prGrades'], now: number, t: T): string | null {
  if (!grades || grades.length === 0) return null;
  return grades.map((g) => {
    const shown = shownPrGrade(g, now);
    if (shown === 'red' && g.failing?.length) return t('botsPage.task.prGrade.redNamed', { number: g.prNumber, names: g.failing.join(', ') });
    return t(`botsPage.task.prGrade.${shown}`, { number: g.prNumber });
  }).join(' · ');
}

/** The reported PRs' checks as one muted line: main's reading, not the agent's. */
export function TaskPrGrades({ grades, t, className }: { grades: BotTaskView['prGrades']; t: T; className: string }) {
  const label = prGradesLabel(grades, Date.now(), t);
  if (!label || !grades) return null;
  return <span data-bots-task-pr-grades={grades.map((g) => shownPrGrade(g, Date.now())).join(' ')} title={label} className={className}>{label}</span>;
}

/** The Sidebar's status mark for a tree row's state. */
const ROW_STATUS: Record<BotTreeRow['state'], AgentStatus> = {
  starting: 'running',
  running: 'running',
  needsYou: 'awaiting_input',
  error: 'error',
  // Reported for review: still open, so no done check and no colour.
  review: 'idle',
  done: 'complete',
  failed: 'error',
  // Stopped by the owner: no colour, no mark (red is for errors).
  cancelled: 'idle',
  // No task of it is known: never a done check.
  notRunning: 'idle',
};

/** A tree row's state in words. */
export function treeRowState(row: BotTreeRow, t: T): string {
  switch (row.state) {
    case 'starting': return t('botsPage.worker.starting');
    case 'running': return t('botsPage.worker.running');
    case 'needsYou': return t(row.firstQuestion ? 'botsPage.worker.firstQuestion' : row.needsInput ? 'botsPage.worker.needsInput' : 'botsPage.worker.waiting');
    case 'error': return t('botsPage.worker.errored');
    case 'review': return t(row.workerPaused ? 'botsPage.worker.inReviewPaused' : 'botsPage.worker.inReview');
    case 'done': return t('botsPage.worker.done');
    case 'failed': return t('botsPage.worker.failed');
    case 'cancelled': return t('taskStatus.cancelled');
    case 'notRunning': return t('botsPage.worker.notRunning');
  }
}

/** A tree row's state with its folder note, as the row's label and the
 *  worker panel's header say it. */
export function treeRowLabel(row: BotTreeRow, t: T): string {
  return [treeRowState(row, t), row.folderKept ? t('botsPage.worker.folderKept') : null, verificationLabel(row.verification, t)]
    .filter(Boolean).join(' · ');
}

function TreeRow({ row, selected, t, onOpen }: { row: BotTreeRow; selected: boolean; t: T; onOpen: () => void }) {
  const meta = useStore((s) => s.workspaces.find((w) => w.id === row.workspaceId)?.metadata);
  const state = treeRowState(row, t);
  // The row's name carries the call count too: the line under it is not
  // part of the button's label.
  const label = [treeRowLabel(row, t), connectorCallsLabel(row.connectorCalls, t), prGradesLabel(row.prGrades, Date.now(), t)].filter(Boolean).join(' · ');
  const needsYou = row.state === 'needsYou';
  const asks = row.firstQuestion ? state : row.summary;
  return (
    <button
      type="button"
      data-bots-worker={row.workspaceId}
      data-worker-state={row.state}
      data-worker-needs-input={row.needsInput ? 'true' : undefined}
      aria-current={selected ? 'true' : undefined}
      aria-label={`${row.title}, ${label}`}
      title={`${row.title} · ${label}`}
      onClick={onOpen}
      className={`wmux-bots-tree-row ${selected ? 'is-selected' : ''} ${FOCUS_RING}`}
    >
      <span className="mt-1 flex-none">
        <StatusMarkView status={ROW_STATUS[row.state]} quiet={!needsYou} label={state} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1">
          <span className="flex-none text-[var(--text-muted)]" aria-hidden="true"><IconFanOut size={10} /></span>
          {/* The worker shown in the panel reads in the title weight, as the
              Sidebar marks its focused task: no second fill inside the group. */}
          <span className={`min-w-0 truncate text-[12px] ${selected ? 'font-[var(--title-weight,500)] text-[var(--text-main)]' : row.state === 'done' || row.state === 'failed' || row.state === 'cancelled' ? 'text-[var(--text-sub)]' : 'text-[var(--text-main)]'}`}>{row.title}</span>
        </span>
        {/* What a worker waiting on input asks, in the needs-you text. */}
        {asks && (
          <span data-bots-worker-summary title={asks} className="mt-0.5 block truncate text-[11px] text-[var(--attention-text)]">{asks}</span>
        )}
        {row.state === 'running' && <WorkerRowNow workspaceId={row.workspaceId} targets={!!row.targets} t={t} />}
        {/* A reported non-code task's evidence, as the rail says it. */}
        <TaskVerification verification={row.verification} t={t} className="mt-0.5 block truncate text-[11px] text-[var(--accent-yellow)]" />
        {/* Its capped connections' calls, a neutral record. */}
        <TaskConnectorCalls calls={row.connectorCalls} t={t} className="mt-0.5 block truncate text-[11px] text-[var(--text-muted)]" />
        {/* Its reported PRs' checks, as main read them after the report. */}
        <TaskPrGrades grades={row.prGrades} t={t} className="mt-0.5 block truncate text-[11px] text-[var(--text-muted)]" />
        {/* A neutral note, not an error: the folder waits for its changes. */}
        {row.folderKept && (
          <span data-bots-worker-folder-kept className="mt-0.5 block truncate text-[11px] text-[var(--text-muted)]">{t('botsPage.worker.folderKept')}</span>
        )}
        {meta?.gitBranch && (
          <span className="mt-0.5 flex min-w-0 items-center gap-2 text-[11px] leading-4 tabular-nums text-[color-mix(in_srgb,var(--text-main)_45%,transparent)]" data-bots-worker-branch>
            <span className="min-w-0 truncate">
              <span className="mr-1 inline-flex align-[-2px]" aria-hidden="true"><IconGitBranch size={12} /></span>
              {meta.gitBranch}
            </span>
            {/* The diff counts only: the git line's own clean dot would be a
                second dot on a row whose state mark leads it. */}
            {(meta.gitSync?.added ?? 0) > 0 && <span data-git-diff="added" className="shrink-0 font-mono" style={{ color: 'var(--accent-green)' }}>+{meta.gitSync!.added}</span>}
            {(meta.gitSync?.removed ?? 0) > 0 && <span data-git-diff="removed" className="shrink-0 font-mono" style={{ color: 'var(--accent-red)' }}>−{meta.gitSync!.removed}</span>}
          </span>
        )}
      </span>
    </button>
  );
}

/** The fold toggle on a bot's row: a chevron and how many workers it has. */
export function TreeToggle({ count, expanded, controls, name, t, onToggle }: {
  count: number;
  expanded: boolean;
  controls: string;
  name: string;
  t: T;
  onToggle: () => void;
}) {
  const label = t(expanded ? 'botsPage.worker.collapse' : 'botsPage.worker.expand', { name, count });
  return (
    <button
      type="button"
      data-bots-tree-toggle
      aria-expanded={expanded}
      aria-controls={expanded ? controls : undefined}
      aria-label={label}
      title={label}
      onClick={onToggle}
      className={`wmux-bots-tree-toggle ${FOCUS_RING}`}
    >
      <span className="tabular-nums">{count}</span>
      <span className="inline-flex transition-transform duration-150" style={{ transform: expanded ? 'rotate(90deg)' : undefined }} aria-hidden="true">
        <IconChevron size={8} />
      </span>
    </button>
  );
}

export default function BotsWorkerTree({ id, rows, name, shownId, t, onOpen }: {
  id: string;
  rows: readonly BotTreeRow[];
  /** The bot's name (the group's accessible name). */
  name: string;
  /** The worker shown in the panel for this bot, or null. */
  shownId: string | null;
  t: T;
  onOpen: (workspaceId: string) => void;
}) {
  return (
    <div id={id} role="group" aria-label={t('botsPage.worker.treeOf', { name })} className="wmux-bots-tree" data-bots-tree>
      {rows.map((row) => (
        <TreeRow key={row.workspaceId} row={row} selected={shownId === row.workspaceId} t={t} onOpen={() => onOpen(row.workspaceId)} />
      ))}
    </div>
  );
}
