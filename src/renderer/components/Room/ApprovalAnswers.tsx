// ─── The owner's answers to a bot's approval request ───────────────────────
//
// Under an `approval` card (the room dock and a Bots conversation alike),
// from the request main holds (approvalsStore.ts), never from the card's
// text: while it waits, Deny, Always allow (not for a release or a push to a
// default branch) and Approve — the one primary, with one muted line under
// them when a rule made from it could not merge by itself here (what it still
// needs); once a merge or an act (a comment, an issue, a close) is
// approved, the seconds left with Undo; then what happened (merged or done,
// or why not, in main's words and never its code — a new head needs a new
// request). Approve on an act echoes the payloadHash of the card it shows. "Started from outside text" says the bot's wake
// carried an issue's or a PR's words. Every answer goes to main
// (BOT_APPROVAL_IPC.decide), which decides whether it counts. When a press
// counts here: steadyPress.ts.
import { BOT_IMPORT_APP_NAMES } from '../../../shared/botImportApps';
import { useEffect, useState } from 'react';
import type { ApprovalAction, ApprovalRuleNeed } from '../../../shared/botApproval';
import type { RoomCard as RoomCardData } from '../../../shared/room';
import { useStore } from '../../stores';
import Button from '../ui/Button';
import { FOCUS_RING } from '../focusRing';
import { KeyUseDetails } from './KeyUseDetails';
import { useReadCards, useSteadyPress } from './steadyPress';
import { approvalPhase, approvalsApi, refreshApprovals, useApprovals, type ApprovalView, type ApprovalsApi } from './approvalsStore';

type T = (key: string, vars?: Record<string, string | number>) => string;

const RULE_NEEDS: readonly ApprovalRuleNeed[] = ['verifier', 'noChecks', 'author'];

/** Acts that cannot be taken back once approved: a release, and a command the
 *  agent itself flags as dangerous. As in the chat view, the refusal is the
 *  solid button and the go-ahead the red one. */
const DANGEROUS: ReadonlySet<ApprovalAction> = new Set<ApprovalAction>(['release', 'native_tool']);

export function ApprovalAnswers({ card, t, api, readOnly = false, now }: {
  card: RoomCardData;
  t: T;
  /** Tests: the approvals bridge. */
  api?: ApprovalsApi | null;
  /** The bots are paused: the state shows, nothing is answered. */
  readOnly?: boolean;
  now?: number;
}): React.ReactElement | null {
  const { byId } = useApprovals();
  const id = card.refs?.approvalId;
  const req = id ? byId.get(id) : undefined;
  const [tick, setTick] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const at = now ?? tick;
  const phase = approvalPhase(req, at);
  // The Undo countdown ticks once a second while it shows.
  useEffect(() => {
    if (phase.phase !== 'undo' || now !== undefined) return undefined;
    const timer = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [phase.phase, now]);
  const bridge = api === undefined ? approvalsApi() : api;
  const canAnswer = !!bridge && !readOnly;
  const steady = useSteadyPress(`${id} ${req?.payloadHash ?? ''} ${card.title}\n${card.body ?? ''}`, phase.phase === 'pending' && canAnswer, id);
  if (!id) return null;
  const decide = async (decision: 'approve' | 'deny' | 'undo' | 'always') => {
    if (!bridge || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await bridge.decide({
        requestId: id, decision, source: 'card',
        ...(decision === 'approve' && req?.payloadHash ? { payloadHash: req.payloadHash } : {}),
      });
      if (!r.ok) setError(r.message);
      await refreshApprovals();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const danger = !!req && DANGEROUS.has(req.action);
  // What an "always allow" rule from this request would still lack here.
  const needs = (req?.ruleNeeds ?? []).filter((n) => RULE_NEEDS.includes(n));
  return (
    <div data-approval-answers={id} data-approval-phase={phase.phase} className="mt-1.5 flex flex-col gap-1">
      {req?.keyUse && <KeyUseDetails use={req.keyUse} pending={phase.phase === 'pending'} t={t} />}
      {phase.phase === 'pending' && req?.keyUse?.above.map((l) => (
        <p key={l.code} data-key-use-above={l.code} className="break-words text-[11px] text-[var(--text-muted)]">{l.code === 'both' ? (
          <>
            {t(`room.approval.keyUse.${l.remembered ? 'remembers' : 'both'}${l.names.length > 0 ? '' : 'Unknown'}`, { folders: l.names.join(', ') })}
            {l.remembered && (
              <>
                {' '}
                <button type="button" data-key-use-memory onClick={() => useStore.getState().openBotSettings(req.botId, 'memory')} className={`rounded-[4px] underline hover:text-[var(--text-main)] ${FOCUS_RING}`}>{t('room.approval.keyUse.openMemory')}</button>
              </>
            )}
          </>
        )
            : l.code === 'addsFiles' ? t('room.approval.keyUse.addsFiles', { files: l.names.join(', ') })
              : l.code === 'repoIn' ? t('room.approval.keyUse.repoIn', { folder: l.folder })
              : t(`room.approval.keyUse.${l.code}`)}</p>
      ))}
      {req?.tainted && !req.keyUse && (
        <p data-approval-outside className="text-[11px] text-[var(--text-muted)]">{req.skill?.importedApp && BOT_IMPORT_APP_NAMES[req.skill.importedApp] ? t('room.approval.outsideApp', { app: BOT_IMPORT_APP_NAMES[req.skill.importedApp] }) : t(req.skill?.imported ? 'room.approval.outsideFile' : 'room.approval.outside')}</p>
      )}
      {phase.phase === 'pending' && req?.ruleSkipped && (req.ruleSkippedCondition || req.ruleSkippedText?.trim()) && (
        <p data-approval-rule-skipped className="text-[11px] text-[var(--text-muted)]">
          {t('room.approval.ruleSkipped', {
            reason: req.ruleSkippedCondition
              ? t(`room.approval.ruleCondition.${req.ruleSkippedCondition}`, { sha: (req.headSha ?? '').slice(0, 7) })
              : (req.ruleSkippedText ?? '').trim(),
          })}
        </p>
      )}
      {phase.phase === 'pending' && canAnswer && (
        <div ref={steady.ref} className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant={danger ? 'primary' : 'secondary'} data-testid="approval-deny" disabled={busy || !steady.armed} onClick={(e) => steady.press(e, () => void decide('deny'))}>{t('room.approval.deny')}</Button>
          {phase.canAlways && (
            <Button size="sm" variant="secondary" data-testid="approval-always" disabled={busy || !steady.armed || steady.unseen} title={t('room.approval.alwaysTitle')} onClick={(e) => steady.press(e, () => void decide('always'))}>
              {t('room.approval.always')}
            </Button>
          )}
          <Button size="sm" variant={danger ? 'dangerTinted' : 'primary'} data-testid="approval-approve" disabled={busy || !steady.armed || steady.unseen} onClick={(e) => steady.press(e, () => void decide('approve'))}>{t(req?.keyUse ? 'room.approval.keyUse.allow' : 'room.approval.approve')}</Button>
        </div>
      )}
      {phase.phase === 'pending' && canAnswer && steady.unseen && <p data-approval-unseen className="text-[11px] text-[var(--text-muted)]">{t('room.approval.unseen')}</p>}
      {phase.phase === 'pending' && canAnswer && phase.canAlways && !req?.ruleSkipped && needs.length > 0 && (
        <p data-approval-rule-needs className="text-[11px] text-[var(--text-muted)]">
          {t('room.approval.ruleNeeds', { needs: needs.map((n) => t(`room.approval.ruleNeed.${n}`)).join(t('room.approval.ruleNeedsJoin')) })}
        </p>
      )}
      {phase.phase === 'undo' && (
        <div className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--text-sub)]">
          <span data-approval-countdown className="tabular-nums">{t(phase.act ? 'room.approval.actIn' : 'room.approval.mergingIn', { seconds: phase.secondsLeft })}</span>
          {canAnswer && <Button size="sm" variant="secondary" data-testid="approval-undo" disabled={busy} onClick={() => void decide('undo')}>{t('room.approval.undo')}</Button>}
        </div>
      )}
      {phase.phase === 'merging' && <p className="text-[12px] text-[var(--text-sub)]">{t('room.approval.merging')}</p>}
      {phase.phase === 'running' && <p className="text-[12px] text-[var(--text-sub)]">{t(phase.checking ? 'room.approval.actChecking' : 'room.approval.actRunning')}</p>}
      {phase.phase === 'approved' && (
        <p className="text-[12px] text-[var(--text-sub)]">{t(phase.byRule ? 'room.approval.approvedByRule' : req?.keyUse ? 'room.approval.keyUse.allowed' : 'room.approval.approved')}{phase.recordedOnly ? ` · ${t('room.approval.recordedOnly')}` : ''}</p>
      )}
      {phase.phase === 'executed' && (
        <p className="text-[12px] text-[var(--accent-green)]">{t(phase.act ? 'room.approval.actDone' : phase.byRule ? 'room.approval.mergedByRule' : 'room.approval.merged')}</p>
      )}
      {phase.phase === 'refused' && (
        <p data-approval-refused className="text-[12px] text-[var(--accent-red)]">
          {phase.act
            ? phase.text ? t('room.approval.actRefused', { reason: phase.text }) : t('room.approval.actNotDone')
            : phase.headMoved ? t('room.approval.headMoved') : phase.text ? t('room.approval.refused', { reason: phase.text }) : t('room.approval.notMerged')}
        </p>
      )}
      {phase.phase === 'denied' && <p className="text-[12px] text-[var(--text-muted)]">{t('room.approval.denied')}</p>}
      {phase.phase === 'expired' && <p className="text-[12px] text-[var(--text-muted)]">{t(req?.keyUse?.closed ? `room.approval.keyUse.closed.${req.keyUse.closed}` : 'room.approval.expired')}</p>}
      {error && <p role="alert" className="text-[11px] text-[var(--accent-red)]">{error}</p>}
    </div>
  );
}

/** The composer's "Approve N pending" chip: approves, through main, the
 *  pending requests the conversation shows in this thread. One whose card has
 *  something left to read is not counted: it is answered on its card. */
export function ApprovePendingChip({ pending: all, t, api }: { pending: readonly Pick<ApprovalView, 'requestId' | 'payloadHash'>[]; t: T; api?: ApprovalsApi | null }): React.ReactElement | null {
  const [busy, setBusy] = useState(false);
  const bridge = api === undefined ? approvalsApi() : api;
  const read = useReadCards();
  const pending = all.filter((r) => read.has(r.requestId));
  const steady = useSteadyPress(pending.map((r) => `${r.requestId} ${r.payloadHash ?? ''}`).join(' '), !!bridge && pending.length > 0);
  if (!bridge || pending.length === 0) return null;
  const approveAll = async () => {
    if (busy) return;
    setBusy(true);
    try {
      for (const { requestId, payloadHash } of pending) {
        await bridge.decide({ requestId, decision: 'approve', source: 'chip', ...(payloadHash ? { payloadHash } : {}) });
      }
      await refreshApprovals();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div ref={steady.ref} className="self-start">
      <button
        type="button"
        data-testid="approve-pending-chip"
        data-approve-ids={pending.map((r) => r.requestId).join(' ')}
        disabled={busy || !steady.armed}
        onClick={(e) => steady.press(e, () => void approveAll())}
        className={`h-[26px] px-2.5 rounded-[var(--chip-radius)] bg-[var(--selection)] text-[12px] text-[var(--text-main)] hover:bg-[var(--selection-hover)] hover:[--text-muted:var(--text-subtle)] disabled:opacity-60 ${FOCUS_RING}`}
      >
        {pending.length === 1 ? t('room.approval.chipOne') : t('room.approval.chip', { count: pending.length })}
      </button>
    </div>
  );
}
