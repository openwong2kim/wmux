// Adapted from MonoCode (hardbeat920/monocode@6bd432ca, src/app/shell/Sidebar.tsx), MIT License, Copyright (c) 2026 Nick
import { FleetHandLine, handTitle } from '../Pane/HandChip';
import { handOfPty, useHandState } from '../Bots/botHands';
import { memo, useId, useMemo } from 'react';
import type { FleetPane, FleetRow } from '../../stores/selectors/fleet';
import { fleetRow, fleetTargetPtyId, GENERIC_TERMINAL_TITLE, selectLatestCompletionEvidenceTask } from '../../stores/selectors/fleet';
import type { WorkTask } from '../../../shared/workTask';
import type { Task } from '../../../shared/types';
import { isVerifiedItem } from '../../../shared/completionEvidence';
import { AGENT_STATUS_ICON } from '../Sidebar/agentStatusIcon';
import { useT } from '../../hooks/useT';
import { getLocale, t } from '../../i18n';
import { useStore } from '../../stores';
import { IconCheck, IconChevronDir, IconExternalLink, IconReview, IconX } from '../icons';
import { fleetTitle, stoppedByLabel } from './fleetPresentation';
import { LeaseWord, leaseLabel, leaseTitle } from '../LeaseMarker';
import { paneLeasesOf } from '../../stores/slices/leasesSlice';
import { nowDoingLine } from './nowDoing';
import { fleetRequesterText } from '../../utils/fanoutProvenance';
import { useShallow } from 'zustand/react/shallow';
import { formatIdle, IDLE_SHOW_AFTER_MS } from '../../utils/idleTime';
import { useUsageLimitNow } from '../Pane/UsageLimitChip';
import { usageLimitFleetDetail, usageLimitView } from '../Pane/usageLimitPresentation';
import { AGENT_IDENTITIES } from '../../../shared/agentIdentity';
import type { TurnStopper } from '../../../shared/hooks/signal-types';

interface FleetCardProps {
  card: FleetPane;
  focused: boolean;
  /** A2: card를 인자로 받는다 — 부모가 안정적인 단일 콜백(useCallback)을 그대로
   *  내릴 수 있어 memo(FleetCard)가 실효한다(카드마다 새 화살표 생성 회피). */
  onJump: (card: FleetPane) => void;
  /** The title of the open ticket this pane is working on; it names the row. */
  ticketTitle?: string;
  /** That ticket's "From To hand out" line, when it was picked from there. */
  ticketLine?: string;
  /** Section, detail and elapsed time from `groupFleetPanes`. Absent (tests,
   *  stand-alone renders) → derived from the card alone. */
  row?: FleetRow;
  /** Status differs from what Fleet showed when it was last closed. */
  changed?: boolean;
  /** An error row's last error line from its terminal tail, if any. */
  errorLine?: string;
  /** A Check row (error, stopped, unconfirmed) opens its detail in place
   *  instead of jumping; absent → it jumps like any row. */
  onInspect?: (card: FleetPane) => void;
  onFocus?: () => void;
  /** TASK-6 — per-pane agent resource attribution: summed RAM (bytes) of this
   *  pane's shell + descendant tree, and the heaviest child's image name. Only
   *  present on Windows with a live agent; undefined ⇒ no chip. */
  resource?: { rss: number; image?: string };
  /** The device the row runs on, named in its context line (the list grouped
   *  by device names it on Needs you rows, which sit under no device head). */
  device?: string;
  /** The row sits under its own device's head: no "@host" origin glyph. */
  hideHost?: boolean;
  /** When this waiting agent's prompt cache is expected to go cold
   *  (promptCacheWarmth); absent → no cache tooltip. */
  cacheWarmUntil?: number;
  /** Fleet's minute clock, read against `cacheWarmUntil`. */
  now?: number;
  /** Who stopped this pane's interrupted turn (Claude Code's Interrupt hook). */
  stoppedBy?: TurnStopper;
}

// TASK-6 — a bare process image ("claude.exe", "node.exe") shortened to a human
// agent label for the chip. Falls back to the raw name minus a trailing .exe.
function agentLabel(image: string | undefined): string {
  if (!image) return t('fleet.agent');
  const base = image.replace(/\.exe$/i, '').toLowerCase();
  if (base === 'claude') return 'Claude';
  if (base === 'node') return 'Node';
  if (base === 'codex') return 'Codex';
  if (base === 'python' || base === 'python3') return 'Python';
  return image.replace(/\.exe$/i, '');
}

// TASK-6 — bytes → compact "370 MB" / "1.2 GB". Working-set is reported in
// bytes; the chip shows whole MB (or one decimal GB) so it reads at a glance.
function formatRss(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

const AGENT_DISPLAY_BY_NAME = new Map<string, string>(
  AGENT_IDENTITIES.flatMap((a) => [[a.slug, a.display], [a.display.toLowerCase(), a.display]]),
);

/** One name per agent: a terminal title or detector name that is a known
 *  agent ("claude", "✳ Claude Code") reads as its display name. */
export function agentDisplayName(raw: string): string {
  const clean = raw.replace(/^[✳✻✽✶✢◐◑*]\s*/, '').trim();
  return AGENT_DISPLAY_BY_NAME.get(clean.toLowerCase()) ?? clean;
}

/** The agent a row names: the detected agent, else a terminal title that
 *  names one. A shell's name ("Zsh") is not an agent, so it names nothing. */
export function fleetAgentName(card: Pick<FleetPane, 'agentName' | 'surfaceType' | 'title'>): string {
  if (card.agentName) return agentDisplayName(card.agentName);
  if (card.surfaceType !== 'terminal') return card.surfaceType;
  const name = agentDisplayName(card.title);
  return GENERIC_TERMINAL_TITLE.test(name) && !AGENT_DISPLAY_BY_NAME.has(name.toLowerCase()) ? '' : name;
}

/** An accessible name clips agent text so a long question does not drown it. */
function clipForLabel(text: string): string {
  const chars = Array.from(text);
  return chars.length <= 80 ? text : `${chars.slice(0, 79).join('')}…`;
}

/**
 * 사이클 C — fan-out 미션 라인(순수 prop-구동, 테스트 가능). 매칭 미션이 없으면
 * null(기존 카드 확장 — 신규 UI 표면 아님). status로 색·취소선을 인코딩한다.
 */
export function FleetCardMissionLine({ mission }: { mission: WorkTask | undefined }): React.ReactElement | null {
  if (!mission) return null;
  const isOpen = mission.status === 'open';
  return (
    <div
      className="flex items-center gap-1.5 min-w-0 text-[12px] font-mono"
      data-fleet-mission
      data-mission-status={mission.status}
      title={`Mission: ${mission.title} (${mission.status})`}
    >
      <span
        className="w-1.5 h-1.5 rounded-full flex-shrink-0"
        style={{ backgroundColor: isOpen ? 'var(--accent-green)' : 'var(--text-muted)' }}
      />
      <span className={`truncate ${isOpen ? 'text-[var(--text-sub)]' : 'text-[var(--text-muted)] line-through'}`}>
        {mission.title}
      </span>
    </div>
  );
}

/**
 * The latest completed job's reported checks, separate from turn completion.
 * A failed check takes precedence over passed items; only an entirely verified
 * set gets a green check. Missing evidence is explicit. These are the agent's
 * reports, not an independent test run by wmux.
 */
export function FleetCardEvidenceBadge({ task, id }: { task: Task | undefined; id?: string }): React.ReactElement | null {
  const t = useT();
  if (!task || task.status.state !== 'completed') return null;
  const evidence = task.status.evidence;
  const items = evidence?.items ?? [];
  const total = items.length;
  const verified = items.filter(isVerifiedItem).length;
  const failed = items.filter((item) => item.kind === 'command' && item.status === 'failed').length;
  const state = total === 0 ? 'missing' : failed > 0 ? 'failed'
    : verified === total ? 'verified' : verified > 0 ? 'partial' : 'unverified';
  const label = t(`fleet.evidence.${state}`, { verified, total, failed });
  const color = state === 'failed' ? 'var(--accent-red)'
    : state === 'verified' ? 'var(--accent-green)' : 'var(--text-muted)';
  const Mark = state === 'failed' ? IconX : state === 'verified' ? IconCheck : IconReview;
  const detail = [
    t('fleet.evidence.reportedByAgent', { title: task.metadata.title }),
    label,
    evidence?.summary,
    ...items.map((item) => `${t(`fleet.evidence.item.${item.status}`)}: ${item.kind === 'command' ? `${item.command} — ` : ''}${item.summary}`),
  ].filter(Boolean).join('\n');
  return (
    <span
      id={id}
      className="flex items-center gap-1 min-w-0 text-[12px] font-mono"
      data-fleet-evidence
      data-evidence-verified={verified}
      data-evidence-total={total}
      data-evidence-state={state}
      title={detail}
      aria-label={detail}
    >
      <span
        className="flex-shrink-0"
        style={{ color }}
        aria-hidden="true"
      >
        <Mark size={12} />
      </span>
      <span className="truncate text-[var(--text-muted)]">
        {label}
      </span>
    </span>
  );
}

/** One agent's row. Terminal output belongs in the detail area, never here. */
function FleetCard({ card, focused, onJump, resource, row: rowProp, changed, onFocus, ticketTitle, ticketLine, errorLine, onInspect, device, hideHost, cacheWarmUntil, now, stoppedBy }: FleetCardProps) {
  const t = useT();
  const evidenceId = useId();
  const icon = AGENT_STATUS_ICON[card.agentStatus];
  const mission = useStore((s) => s.missionByPaneGroup[card.workspaceId]);
  const evidenceTask = useStore((s) =>
    selectLatestCompletionEvidenceTask(s.a2aTasks, card.workspaceId, card.paneId, card.isActivePane),
  );
  const displayName = ticketTitle || fleetTitle(card, mission);
  const role = useStore((s) => s.paneRole[card.paneId]);
  // Named resource leases the pane holds or waits for (shared/leases): plain text, not a state.
  const leasesByPty = useStore((s) => s.leasesByPty);
  const leases = useMemo(() => paneLeasesOf(leasesByPty, [card.ptyId, card.attentionPtyId]), [leasesByPty, card.ptyId, card.attentionPtyId]);
  const lease = leaseLabel(leases);
  // A fan-out task names who asked for it in every section, not only once it
  // is ready to review. Undefined for a workspace that is not a task.
  const requester = useStore(useShallow((s) => fleetRequesterText(s, card.workspaceId, t)));
  const agentName = fleetAgentName(card);
  const supervision = card.supervision;
  const supervisionStopped = supervision?.status === 'stopped';
  const supervisionLabel = supervision
    ? `${supervisionStopped ? 'supervision stopped' : 'supervised'}, ${supervision.restartCount} restart${
        supervision.restartCount === 1 ? '' : 's'
      }`
    : '';
  const row = rowProp ?? fleetRow(card);
  // A waiting pane with no question is idle, not a request for input.
  const isAwaitingInput = card.agentStatus === 'awaiting_input' || row.detailSource === 'question';
  // A waiting pane with no question sits in Idle; label and colour it as idle
  // so no red needs-you dot appears inside the Idle section.
  const quietWaiting = card.agentStatus === 'waiting' && row.section === 'idle';
  // Waiting out a usage limit: a clock, muted — not an error, not a request.
  // A Codex pane waiting on its provider reads the same way, with its own word.
  const usageWaiting = (!!card.usageLimitWaiting || !!card.providerWaiting) && !card.unverifiable
    && card.agentStatus !== 'running' && card.agentStatus !== 'awaiting_input';
  // An interrupted turn reads Stopped, on the idle colour; its line says who
  // stopped it (the status column is one short word wide).
  const stopped = isAwaitingInput ? undefined : stoppedByLabel(stoppedBy, card.agentStatus, t);
  const statusLabel = card.unverifiable ? t('fleet.status.unconfirmed')
    : usageWaiting ? t(card.usageLimitWaiting ? 'usageLimit.waiting' : 'providerWait.waiting')
    : card.agentStatus === 'complete' ? t('fleet.status.turnComplete')
    : stopped ? t('fleet.status.stopped')
    : quietWaiting ? t('workspace.agentIdle') : t(icon.labelKey);
  // Unconfirmed reuses the sidebar's hollow accent ring (.sidebar-dot-unverifiable):
  // the pane still claims to be working, nothing backs the claim.
  const statusColor = card.unverifiable ? 'var(--accent)'
    : usageWaiting ? 'var(--text-muted)'
    : card.agentStatus === 'idle' || quietWaiting ? 'var(--text-sub)' : icon.dotVar;
  // A pane held at its usage limit says so instead of a generic error detail.
  const usageLimit = useStore((s) => s.usageLimits[fleetTargetPtyId(card)] ?? (card.ptyId ? s.usageLimits[card.ptyId] : undefined));
  const limitNow = useUsageLimitNow(!!usageLimit);
  // Kept past the turn's end, so a finished row can say what it did last.
  const lastActivity = useStore((s) => s.surfaceLastActivity[fleetTargetPtyId(card)]);
  const line = stopped ? { text: stopped, kind: 'status' as const } : nowDoingLine(row, lastActivity, t, errorLine);
  const detail = usageLimit
    ? usageLimitFleetDetail(usageLimitView(usageLimit, limitNow, getLocale()), t)
    : line.text;
  const elapsed = row.idleForMs !== undefined && row.idleForMs >= IDLE_SHOW_AFTER_MS
    ? formatIdle(row.idleForMs) : undefined;
  const checks = !isAwaitingInput && card.agentStatus !== 'complete'
    && (card.agentStatus === 'error' || !!card.unverifiable || supervisionStopped);
  const action = isAwaitingInput ? t('fleet.action.respond')
    : card.agentStatus === 'complete' ? t('fleet.action.result')
    : checks ? t('fleet.action.inspect')
    : t('fleet.action.open');
  // Machine evidence (a tool line, an error line) reads in the activity mono.
  const showActivity = line.kind === 'now' || line.kind === 'last' || line.kind === 'error';
  // Name, status, place, and what it asks (or the error it printed), clipped:
  // the verb and the rest of the row are one arrow key away in the detail.
  const said = !usageLimit && (line.kind === 'question' || line.kind === 'error') ? clipForLabel(detail) : '';
  // Hover only: when the waiting agent's prompt cache is expected to go cold.
  const cacheHint = cacheWarmUntil === undefined ? undefined
    : cacheWarmUntil > (now ?? Date.now())
      ? t('fleet.cacheWarmUntil', { time: new Date(cacheWarmUntil).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' }) })
      : t('fleet.cacheLikelyCold');

  // The hand-off FleetHandLine draws, in words, for the card's name.
  const hands = useHandState();
  const handed = handOfPty(hands, card.ptyId) ?? handOfPty(hands, card.attentionPtyId);
  return (
    <button
      type="button"
      role="option"
      aria-selected={focused}
      aria-describedby={card.agentStatus === 'complete' && evidenceTask ? evidenceId : undefined}
      aria-label={[displayName, stopped ?? statusLabel, card.workspaceName, device ?? card.remote?.hostLabel,
        changed ? t('fleet.changedSinceSeen') : '', leaseTitle(leases), handed ? handTitle(handed, t) : '', said].filter(Boolean).join(', ')}
      title={cacheHint}
      data-fleet-cache={cacheWarmUntil === undefined ? undefined : cacheWarmUntil > (now ?? Date.now()) ? 'warm' : 'cold'}
      tabIndex={focused ? 0 : -1}
      onFocus={onFocus}
      onClick={() => (checks && onInspect ? onInspect(card) : onJump(card))}
      data-fleet-card
      data-status={card.agentStatus}
      data-unverifiable={card.unverifiable || undefined}
      data-stopped-by={stopped ? stoppedBy : undefined}
      data-pty-id={card.ptyId}
      data-fleet-key={card.paneId}
      data-workspace-id={card.workspaceId}
      data-workspace-name={card.workspaceName}
      className="wmux-fleet-card"
    >
      <span className="wmux-fleet-status" style={{ color: statusColor }}>
        {usageWaiting ? (
          <svg className="flex-none" width="10" height="10" viewBox="0 0 9 9" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" aria-hidden="true" data-shape="clock">
            <circle cx="4.5" cy="4.5" r="3.6" />
            <polyline points="4.5,2.5 4.5,4.6 5.9,5.5" />
          </svg>
        ) : (
          <span
            aria-hidden="true"
            className={`wmux-fleet-dot ${card.unverifiable ? 'is-unconfirmed' : icon.glowClass}`}
            data-shape={icon.shape}
            style={{ color: statusColor }}
          >{icon.shape === 'cross' ? '×' : null}</span>
        )}
        <span>{statusLabel}</span>
      </span>
      <span className="wmux-fleet-identity">
        <span className="wmux-fleet-name" title={displayName}>
          {card.remote && !hideHost && (
            // #1343 — origin glyph: this agent runs on another host. Identical
            // rendition to the sidebar roster's badge (#1163) so the same agent
            // reads the same in both rosters: steel, not accent (DESIGN.md — a
            // provenance marker must never spend an amber point), shape carries
            // the meaning, host name lives in the label and the tooltip.
            <span
              data-fleet-remote
              className="inline-flex mr-1 align-middle text-[var(--text-muted)]"
              title={`@${card.remote.hostLabel}`}
              aria-hidden="true"
            >
              <IconExternalLink size={10} />
            </span>
          )}
          {displayName}
          {changed && <span data-fleet-changed className="wmux-fleet-changed" aria-hidden="true" />}
        </span>
        <span className="wmux-fleet-context" title={card.cwd || card.workspaceName}>
          {device && <span data-fleet-device>{device}</span>}
          {displayName !== card.workspaceName && <span>{card.workspaceName}</span>}
          {agentName && agentName !== displayName && <span>{agentName}</span>}
          {card.stashed && <span>{t('fleet.stashed')}</span>}
          {/* The operator-assigned role (Role… in the row menu): plain text, not a state. */}
          {role && <span data-fleet-chip="role" title={t('deck.fleetPreferredRole')}>{role}</span>}
          {lease && <span data-fleet-lease className="flex min-w-0" title={leaseTitle(leases)}><LeaseWord leases={leases} /></span>}
          <FleetHandLine ptyIds={[card.ptyId, card.attentionPtyId]} />
          {resource && resource.rss > 0 && (
            <span data-fleet-resource data-rss-bytes={resource.rss} title={`${agentLabel(resource.image)}: ${formatRss(resource.rss)}`}>
              {formatRss(resource.rss)}
            </span>
          )}
          {supervision && (
            <span data-fleet-supervision data-supervision-status={supervision.status}
              style={{ color: supervisionStopped ? 'var(--accent-red)' : undefined }} title={supervisionLabel}>
              {`${supervisionStopped ? '⟳!' : '⟳'}${supervision.restartCount > 0 ? ` ${supervision.restartCount}` : ''}`}
            </span>
          )}
        </span>
        {requester && <span className="wmux-fleet-requester" data-fleet-requester title={requester.text}>{requester.text}</span>}
        {ticketLine && <span className="wmux-fleet-requester" data-fleet-hand-out-line title={ticketLine}>{ticketLine}</span>}
      </span>
      <span className="wmux-fleet-progress">
        <span className={`wmux-fleet-detail${showActivity && !usageLimit ? ' is-activity' : ''}${line.kind === 'question' && !usageLimit ? ' is-question' : ''}`}
          data-fleet-activity={(showActivity && !usageLimit) || undefined}
          data-fleet-now={usageLimit ? undefined : line.kind}
          data-fleet-usage-limit={usageLimit ? 'true' : undefined}
          title={usageLimit?.message ? `${detail}\n${usageLimit.message}` : detail || undefined}>
          {/* The agent's own question reads as speech. */}
          {line.kind === 'question' && !usageLimit ? `“${detail}”` : detail}
        </span>
        <span className="wmux-fleet-meta">
          {card.agentStatus === 'complete' && <FleetCardEvidenceBadge task={evidenceTask} id={evidenceId} />}
          {elapsed && <span data-fleet-elapsed>{elapsed}</span>}
        </span>
      </span>
      <span className="wmux-fleet-action" aria-hidden="true">
        <span>{action}</span><IconChevronDir dir="right" size={12} />
      </span>
    </button>
  );
}

export default memo(FleetCard);
