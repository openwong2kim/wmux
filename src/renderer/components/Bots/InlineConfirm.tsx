// An in-place confirm for a destructive step on the Bots page (never a
// window dialog): what will happen, Cancel, and the final confirm — the one
// place the solid red button is drawn (DESIGN.md › Buttons). A step that
// destroys nothing (turning the bots on to add one) confirms with the
// primary instead. The confirm takes focus, so Enter confirms and Escape
// cancels. The repeats of a held Enter or Space do not confirm: they can belong to
// the press that opened this.
import { useEffect, useRef } from 'react';
import Button from '../ui/Button';

export function InlineConfirm({ text, confirmLabel, cancelLabel, busy, onConfirm, onCancel, testId, tone = 'danger' }: {
  text: string;
  confirmLabel: string;
  cancelLabel: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  /** Prefix for the parts' test ids (`<id>-confirm`, `<id>-cancel`). */
  testId: string;
  /** The final confirm's look: the solid red (default) or the primary. */
  tone?: 'danger' | 'primary';
}): React.ReactElement {
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { confirmRef.current?.focus(); }, []);
  return (
    <div
      role="group"
      aria-label={text}
      data-testid={`${testId}-confirm-row`}
      className="flex flex-col gap-1.5"
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }}
    >
      <p className="text-[12px] leading-snug text-[var(--text-sub)]">{text}</p>
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        <Button size="sm" variant="ghost" data-testid={`${testId}-cancel`} disabled={busy} onClick={onCancel}>{cancelLabel}</Button>
        <Button
          ref={confirmRef}
          size="sm"
          variant={tone}
          data-testid={`${testId}-confirm`}
          disabled={busy}
          onClick={onConfirm}
          onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && e.repeat) e.preventDefault(); }}
        >
          {confirmLabel}
        </Button>
      </div>
    </div>
  );
}
