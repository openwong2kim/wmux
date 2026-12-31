// What the bot asked this worker, on top of its panel
// (shared/taskAsked.ts). Plain text: the words may come from outside.
import { useEffect, useId, useState } from 'react';
import type { TaskAsked } from '../../../shared/taskAsked';
import { FOCUS_RING } from '../focusRing';
import { IconChevron } from '../icons';

type T = (key: string, vars?: Record<string, string | number>) => string;

const READ_MS = 10_000;

export function WorkerAsked({ taskId, t }: { taskId: string; t: T }) {
  const [asked, setAsked] = useState<TaskAsked | null>(null);
  const [open, setOpen] = useState(true);
  const textId = useId();
  // Read again while it is open: the bot may write to the worker meanwhile.
  useEffect(() => {
    let live = true;
    const read = () => {
      if (!document.hidden) void window.electronAPI?.factory?.taskAsked?.(taskId)?.then((r) => { if (live) setAsked(r); }, () => undefined);
    };
    read();
    document.addEventListener('visibilitychange', read);
    const timer = open ? setInterval(read, READ_MS) : undefined;
    return () => { live = false; clearInterval(timer); document.removeEventListener('visibilitychange', read); };
  }, [taskId, open]);
  if (!asked?.ok) return null;
  return (
    <div className="mt-3" data-bots-worker-asked>
      <button
        type="button"
        data-bots-worker-asked-toggle
        aria-expanded={open}
        aria-controls={open ? textId : undefined}
        onClick={() => setOpen((v) => !v)}
        className={`wmux-bots-work-toggle -ml-1.5 ${FOCUS_RING}`}
      >
        {t(asked.later ? 'botsPage.asked.start' : 'botsPage.asked.title')}
        <span aria-hidden="true" className={`wmux-bots-work-chevron ${open ? 'is-open' : ''}`}><IconChevron size={10} /></span>
      </button>
      {open && (
        <div id={textId} tabIndex={0} className={`wmux-bots-worker-asked ${FOCUS_RING}`} data-bots-worker-asked-text>
          {asked.text}
          {asked.cut && <p className="mt-2 text-[var(--text-muted)]" data-bots-worker-asked-cut>{t('botsPage.asked.cut')}</p>}
        </div>
      )}
    </div>
  );
}
