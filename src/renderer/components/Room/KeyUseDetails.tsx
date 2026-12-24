// ─── What a bot's use of a key is for, on its approval card ────────────────
//
// Under a `key_use` approval card: the keys, the connections the task gets
// and where each leads, and every task with its whole text as its worker
// reads it, folded under its title. The text is the bot's own words, shown
// as plain text and never cut (main asks nothing it could not show whole,
// factory/keyAsk.ts).
import { useId, useState } from 'react';
import type { ApprovalKeyUse } from '../../../shared/botApproval';
import { FOCUS_RING } from '../focusRing';

type T = (key: string, vars?: Record<string, string | number>) => string;

function TaskText({ task, t }: { task: ApprovalKeyUse['tasks'][number]; t: T }): React.ReactElement {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <li data-key-use-task className="flex flex-col gap-1">
      <span className="text-[13px] text-[var(--text-main)] break-words">{task.title}</span>
      {task.files && task.files.length > 0 && (
        <span className="text-[11px] text-[var(--text-sub)] break-words">{t('room.approval.keyUse.files', { files: task.files.join(', ') })}</span>
      )}
      {task.text && (
        <button
          type="button"
          data-key-use-toggle
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
          className={`self-start text-[12px] text-[var(--text-sub)] underline decoration-[var(--line-strong)] underline-offset-2 hover:text-[var(--text-main)] ${FOCUS_RING}`}
        >
          {t(open ? 'room.approval.keyUse.hideText' : 'room.approval.keyUse.showText')}
        </button>
      )}
      {open && (
        <div id={id} className="flex flex-col gap-0.5">
          <span className="text-[11px] text-[var(--text-muted)]">{t('room.approval.keyUse.botWords')}</span>
          <pre
            data-key-use-text
            tabIndex={0}
            className={`m-0 max-h-80 overflow-y-auto whitespace-pre-wrap break-words rounded-[var(--chip-radius)] border border-[var(--line)] px-2 py-1.5 font-mono text-[12px] text-[var(--text-main)] ${FOCUS_RING}`}
          >
            {task.text}
          </pre>
        </div>
      )}
    </li>
  );
}

export function KeyUseDetails({ use, t }: { use: ApprovalKeyUse; t: T }): React.ReactElement {
  return (
    <div data-key-use className="flex flex-col gap-1.5">
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-[12px] text-[var(--text-sub)]">
        {use.keys.map((k) => (
          <li key={k.name} data-key-use-key className="break-words">
            <span className="font-mono text-[var(--text-main)]">{k.name}</span>
            {k.connection ? ` · ${t('room.approval.keyUse.ofConnection', { name: k.connection })}` : ''}
          </li>
        ))}
        {use.connections.map((c) => (
          <li key={c.name} data-key-use-connection className="break-all">
            {t('room.approval.keyUse.connection', { name: c.name })} <span className="font-mono">{c.address}</span>
          </li>
        ))}
        {use.preset && (
          <li data-key-use-preset className="break-words">
            {t('room.approval.keyUse.preset')} <span className="font-mono">{use.preset}</span>{use.preset === 'research' ? ` · ${t('room.approval.keyUse.presetResearch')}` : ''}
          </li>
        )}
        {use.thread && <li className="break-all">{t('room.approval.keyUse.thread')} <span className="font-mono">{use.thread}</span></li>}
        {use.checkout && <li className="break-all">{t('room.approval.keyUse.checkout')} <span className="font-mono">{use.checkout}</span></li>}
      </ul>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {use.tasks.map((task, i) => <TaskText key={i} task={task} t={t} />)}
      </ul>
    </div>
  );
}
