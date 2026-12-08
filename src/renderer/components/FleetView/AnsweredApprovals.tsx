// Fleet approvals tab, "Answered": the agent permission dialogs answered
// recently, collapsed by default. Each row says where it was answered and,
// only when the daemon recorded it, which option was picked, what that option
// did, and the rule it saved (shared/answeredApproval.ts). A dialog answered
// in the pane with no recorded option says exactly that; a choice is never
// inferred. History, not a call to action: muted text, no accent colour.
// Agent-authored labels, rules and summaries render as plain text.
import { useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../../stores';
import { selectWorkspaceIdName } from '../../stores/selectors/workspaceProjections';
import { useT } from '../../hooks/useT';
import type { AnsweredApprovalView } from '../../../shared/answeredApproval';

type T = ReturnType<typeof useT>;

/** Where the dialog was answered, or how, when no option was recorded. */
export function answeredWhere(row: AnsweredApprovalView, t: T): string {
  if (row.where === 'desk') {
    // Esc in the pane: declined, with no option to name.
    if (!row.choiceLabel && row.choiceScope === 'deny') return t('fleet.answered.deskDeclined');
    return t('fleet.answered.desk');
  }
  if (!row.choiceLabel && row.decision) {
    return row.decision === 'approve'
      ? t('fleet.answered.remoteApproved', { who: row.resolvedBy ?? t('fleet.answered.remoteWho') })
      : t('fleet.answered.remoteDeclined', { who: row.resolvedBy ?? t('fleet.answered.remoteWho') });
  }
  return t('fleet.answered.remote', { who: row.resolvedBy ?? t('fleet.answered.remoteWho') });
}

function AnsweredRow({ row, workspace }: { row: AnsweredApprovalView; workspace?: string }) {
  const t = useT();
  const subject = [row.toolName, row.summary].filter(Boolean).join(' — ');
  return (
    <li data-answered-row={row.id} data-answered-where={row.where} className="flex flex-col gap-0.5 py-1 min-w-0">
      <div className="flex items-baseline gap-2 min-w-0 text-[11px]">
        <span className="font-mono shrink-0 text-[var(--text-muted)]">{new Date(row.answeredAt).toLocaleTimeString()}</span>
        {workspace && <span className="shrink-0 text-[var(--text-muted)]">{workspace}</span>}
        <span className="truncate text-[var(--text-sub)]" title={subject}>{subject}</span>
      </div>
      <div className="flex flex-wrap items-baseline gap-x-2 text-[11px] text-[var(--text-muted)]">
        <span data-answered-where-text>{answeredWhere(row, t)}</span>
        {row.choiceLabel && (
          <span data-answered-label className="text-[var(--text-sub)] break-words">“{row.choiceLabel}”</span>
        )}
        {row.choiceLabel && row.choiceScope && (
          <span data-answered-scope={row.choiceScope}>{t(`fleet.answered.scope.${row.choiceScope}`)}</span>
        )}
      </div>
      {row.choiceScope === 'rule' && row.savedRule && (
        <p data-answered-rule className="text-[11px] font-mono break-all text-[var(--text-muted)]">
          {t('fleet.answered.rule', { rule: row.savedRule })}
        </p>
      )}
    </li>
  );
}

export default function AnsweredApprovals({ rows }: { rows: AnsweredApprovalView[] }) {
  const t = useT();
  const workspaces = useStore(useShallow(selectWorkspaceIdName));
  const [open, setOpen] = useState(false);
  if (rows.length === 0) return null;
  const wsName = (id?: string) => (id ? workspaces.find((w) => w.id === id)?.name : undefined);
  return (
    <section className="px-3 py-2 flex flex-col gap-1" data-answered-approvals aria-label={t('fleet.answered.title')}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        data-answered-toggle
        className="self-start text-[11px] font-semibold text-[var(--text-muted)] hover:text-[var(--text-main)] transition-colors"
      >
        <span aria-hidden="true">{open ? '▾' : '▸'}</span> {t('fleet.answered.toggle', { count: rows.length })}
      </button>
      {open && (
        <ul className="flex flex-col">
          {rows.map((row) => <AnsweredRow key={row.id} row={row} workspace={wsName(row.workspaceId)} />)}
        </ul>
      )}
    </section>
  );
}
