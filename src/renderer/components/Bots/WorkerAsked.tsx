// What the bot asked this worker, folded, on top of its panel
// (shared/taskAsked.ts). Plain text: the words may come from outside.
import { useEffect, useId, useState } from 'react';
import type { TaskAsked } from '../../../shared/taskAsked';
import { FOCUS_RING } from '../focusRing';
import { IconChevron } from '../icons';

type T = (key: string, vars?: Record<string, string | number>) => string;

export function WorkerAsked({ taskId, t }: { taskId: string; t: T }) {
  const [asked, setAsked] = useState<TaskAsked | null>(null);
  const [open, setOpen] = useState(false);
  const textId = useId();
  // Read again as it unfolds: the bot may have written to the worker since.
  useEffect(() => {
    let live = true;
    void window.electronAPI?.factory?.taskAsked?.(taskId)?.then((r) => { if (live) setAsked(r); }, () => undefined);
    return () => { live = false; };
  }, [taskId, open]);
  if (!asked?.ok) return null;
  return (
    <div className="wmux-bots-worker-now" data-bots-worker-asked>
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
