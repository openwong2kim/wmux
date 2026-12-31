// ─── What a bot's use of a key is for, on its approval card ────────────────
//
// Under a `key_use` approval card: the keys, the connections the task gets
// and where each leads, and every task with its whole text as its worker
// reads it, open while the card waits for its answer. The text is the bot's
// own words, shown as plain text and never cut (main asks nothing it could not
// show whole, factory/keyAsk.ts); a long one scrolls in its box, with a line
// saying how much is below.
import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ApprovalKeyUse } from '../../../shared/botApproval';
import { FOCUS_RING } from '../focusRing';

type T = (key: string, vars?: Record<string, string | number>) => string;

/** The text box's line height, and the lines it shows before it scrolls. */
const LINE_PX = 18;
const BOX_LINES = 12;

/** The kinds of worker a bot can start (botFanoutPresets.ts), worded. */
const WORKER_KINDS: ReadonlySet<string> = new Set(['default', 'research', 'verify', 'repro', 'maintain']);

function TextBox({ id, text, t }: { id: string; text: string; t: T }): React.ReactElement {
  const box = useRef<HTMLPreElement>(null);
  const [below, setBelow] = useState<{ lines: number; scrolls: boolean }>({ lines: 0, scrolls: false });
  const measure = useCallback(() => {
    const el = box.current;
    if (!el) return;
    const lines = Math.max(0, Math.round((el.scrollHeight - el.clientHeight - el.scrollTop) / LINE_PX));
    const scrolls = el.scrollHeight - el.clientHeight >= LINE_PX / 2;
    setBelow((b) => (b.lines === lines && b.scrolls === scrolls ? b : { lines, scrolls }));
  }, []);
  useLayoutEffect(() => {
    measure();
    if (!box.current || typeof ResizeObserver === 'undefined') return undefined;
    const seen = new ResizeObserver(measure);
    seen.observe(box.current);
    return () => seen.disconnect();
  }, [measure, text]);
  return (
    <div id={id} className="flex flex-col gap-0.5">
      <pre
        ref={box}
        data-key-use-text
        tabIndex={0}
        onScroll={measure}
        style={{ lineHeight: `${LINE_PX}px`, maxHeight: LINE_PX * BOX_LINES + 14 }}
        className={`m-0 overflow-y-auto whitespace-pre-wrap break-words rounded-[var(--chip-radius)] border border-[var(--line)] px-2 py-1.5 font-mono text-[12px] text-[var(--text-main)] ${FOCUS_RING}`}
      >
        {text}
      </pre>
      {/* Keeps its place at the end of the text, so the buttons do not move. */}
      {below.scrolls && (
        <span data-key-use-below className={`text-[11px] text-[var(--text-muted)] ${below.lines > 0 ? '' : 'invisible'}`}>{t('room.approval.keyUse.below', { count: below.lines })}</span>
      )}
    </div>
  );
}

function TaskText({ task, pending, t }: { task: ApprovalKeyUse['tasks'][number]; pending: boolean; t: T }): React.ReactElement {
  const [choice, setChoice] = useState<boolean | null>(null);
  const open = choice ?? pending;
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
          onClick={() => setChoice(!open)}
          className={`self-start text-[12px] text-[var(--text-sub)] underline decoration-[var(--line-strong)] underline-offset-2 hover:text-[var(--text-main)] ${FOCUS_RING}`}
        >
          {t(open ? 'room.approval.keyUse.hideText' : 'room.approval.keyUse.showText')}
        </button>
      )}
      {task.text && open && <TextBox id={id} text={task.text} t={t} />}
    </li>
  );
}

export function KeyUseDetails({ use, pending, t }: { use: ApprovalKeyUse; pending: boolean; t: T }): React.ReactElement {
  return (
    <div data-key-use className="flex flex-col gap-1.5">
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-[12px] text-[var(--text-sub)]">
        {use.keys.map((k) => (
          <li key={k.name} data-key-use-key className="break-words">
            <span className="font-mono text-[var(--text-main)]">{k.name}</span>
            {k.connection ? ` · ${t('room.approval.keyUse.ofConnection', { name: k.connection })}` : ''}
          </li>
        ))}
        {use.also && use.also.length > 0 && (
          <li data-key-use-also className="break-words">
            {t('room.approval.keyUse.also')} <span className="font-mono text-[var(--text-main)]">{use.also.join(', ')}</span>
          </li>
        )}
        {use.connections.map((c) => (
          <li key={c.name} data-key-use-connection className="wmux-bots-fact break-all">
            {t('room.approval.keyUse.connection', { name: c.name })} <span className="font-mono">{c.address}</span>
          </li>
        ))}
        {use.preset && (
          <li data-key-use-preset className="wmux-bots-fact break-words">
            {t('room.approval.keyUse.preset')} {WORKER_KINDS.has(use.preset) ? t(`room.approval.keyUse.kind.${use.preset}`) : <span className="font-mono">{use.preset}</span>}
          </li>
        )}
        {use.repo && <li data-key-use-repo className="wmux-bots-fact break-all">{t('room.approval.keyUse.repo')} <span className="font-mono">{use.repo}</span></li>}
        {use.thread && <li className="wmux-bots-fact break-all">{t('room.approval.keyUse.thread')} <span className="font-mono">{use.thread}</span></li>}
        {use.checkout && <li className="wmux-bots-fact break-all">{t('room.approval.keyUse.checkout')} <span className="font-mono">{use.checkout}</span></li>}
      </ul>
      <span data-key-use-words className="text-[11px] text-[var(--text-muted)]">{t('room.approval.keyUse.botWords')}</span>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {use.tasks.map((task, i) => <TaskText key={i} task={task} pending={pending} t={t} />)}
      </ul>
    </div>
  );
}
