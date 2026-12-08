// Pane-header chip for a pane whose process tree is paused (shared/paneTreeUsage).
// It sits in the tab strip's flow where "Seems stuck" sits: a pause glyph and
// "Paused · 14 GB" in --text-sub, no colour (a pause is a state the owner
// chose, not an error). It opens the usage-limit card's popover with Resume,
// Stop the tree… (confirmed in the card) and Close.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useStore } from '../../stores';
import { useT } from '../../hooks/useT';
import { FOCUS_RING } from '../focusRing';
import { placePopover } from '../AgentToolbar/placePopover';
import Popover, { PopoverSection } from '../ui/Popover';
import Button from '../ui/Button';
import { IconPause } from '../icons';
import { pausedChipSize } from '../../stores/slices/paneTreePauseSlice';
import { formatMemoryBytes } from '../../../shared/machineHealth';
import type { PaneTreeAction, PaneTreePausedInfo } from '../../../shared/paneTreeUsage';

export const PANE_TREE_CARD_WIDTH = 300;

type Anchor = { top: number; left: number; right: number; bottom: number };

export function PaneTreePausedCard({ ptyId, info, anchor, triggerRef, onClose }: {
  ptyId: string;
  info: PaneTreePausedInfo;
  anchor: Anchor;
  triggerRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const t = useT();
  const cardRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(150);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  useLayoutEffect(() => {
    const h = cardRef.current?.offsetHeight;
    if (h && h !== height) setHeight(h);
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const target = e.target as Node;
      if (cardRef.current?.contains(target) || triggerRef?.current?.contains(target)) {
        e.preventDefault();
        e.stopPropagation();
      }
      onClose();
    };
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (cardRef.current?.contains(target) || triggerRef?.current?.contains(target)) return;
      onClose();
    };
    // Capture on keydown: the terminal swallows keys.
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('mousedown', onDown);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose, triggerRef]);

  const api = window.electronAPI?.paneTree;
  const pos = placePopover(anchor, { width: PANE_TREE_CARD_WIDTH, height });
  const act = async (action: PaneTreeAction) => {
    if (!api || busy) return;
    setBusy(true);
    setFailed(null);
    const res = await api.act(action, ptyId).catch(() => ({ ok: false as const, code: 'unknown' }));
    setBusy(false);
    if (res.ok) onClose();
    else { setConfirming(false); setFailed(res.code); }
  };
  const title = t(info.by === 'auto' ? 'paneTree.titleAuto' : 'paneTree.titleUser');
  const body = typeof info.bytes === 'number' && typeof info.count === 'number'
    ? t('paneTree.body', { count: info.count, size: formatMemoryBytes(info.bytes) })
    : t('paneTree.bodyNoSize');

  return createPortal(
    <Popover
      ref={cardRef}
      padded
      aria-label={title}
      data-pane-tree-card={info.by === 'auto' ? 'auto' : 'user'}
      className="fixed"
      style={{ top: pos.top, left: pos.left, width: PANE_TREE_CARD_WIDTH, zIndex: 'var(--z-popover-top)' }}
      onClick={(e) => e.stopPropagation()}
    >
      <PopoverSection title={title}>
        <p className="text-[12px] text-[var(--text-sub)]">{confirming ? t('paneTree.stopConfirm') : body}</p>
        {failed && <p className="mt-1 text-[12px] text-[var(--text-sub)]" role="status" data-pane-tree-failed>{t('paneTree.failed', { code: failed })}</p>}
        <div className="mt-2 flex items-center gap-1">
          {confirming ? (
            <>
              <Button size="sm" variant="secondary" disabled={!api || busy} onClick={() => { void act('stop'); }} data-pane-tree-action="stop-confirm">
                {t('paneTree.stopConfirmYes')}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(false)} data-pane-tree-action="cancel">
                {t('paneTree.cancel')}
              </Button>
            </>
          ) : (
            <>
              <Button size="sm" variant="primary" disabled={!api || busy} onClick={() => { void act('resume'); }} data-pane-tree-action="resume">
                {t('paneTree.resume')}
              </Button>
              <Button size="sm" variant="secondary" disabled={!api || busy} onClick={() => setConfirming(true)} data-pane-tree-action="stop">
                {t('paneTree.stop')}
              </Button>
              <Button size="sm" variant="ghost" onClick={onClose} data-pane-tree-action="close">
                {t('paneTree.close')}
              </Button>
            </>
          )}
        </div>
      </PopoverSection>
    </Popover>,
    document.body,
  );
}

export default function PaneTreePausedChip({ ptyId, readOnly = false }: {
  ptyId: string | undefined;
  readOnly?: boolean;
}) {
  const t = useT();
  const info = useStore((s) => (ptyId ? s.paneTreePaused[ptyId] : undefined));
  const btnRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  // The card belongs to one pause: it goes when the pane is no longer paused.
  useEffect(() => { if (!info) setAnchor(null); }, [info]);
  if (!info || !ptyId) return null;
  const size = pausedChipSize(info);
  const label = size ? t('paneTree.labelSize', { size }) : t('paneTree.label');
  const title = t(info.by === 'auto' ? 'paneTree.titleAuto' : 'paneTree.titleUser');
  const face = (
    <>
      <span className="shrink-0 flex" aria-hidden="true"><IconPause size={11} /></span>
      <span className="truncate" aria-hidden="true">{label}</span>
    </>
  );
  return (
    <span
      data-pane-tree-paused={info.by === 'auto' ? 'auto' : 'user'}
      className="shrink min-w-0 overflow-hidden flex items-center text-[11px] text-[var(--text-sub)] select-none"
      onClick={(e) => e.stopPropagation()}
    >
      {readOnly ? (
        <span className="flex items-center gap-1 min-w-0 px-1" title={title} aria-label={`${label}: ${title}`} role="img">{face}</span>
      ) : (
        <button
          ref={btnRef}
          type="button"
          className={`${FOCUS_RING} flex items-center gap-1 min-w-0 px-1 h-6 rounded-[var(--chip-radius)] hover:bg-[var(--selection-hover)] hover:[--text-muted:var(--text-subtle)]`}
          title={title}
          aria-label={`${t('paneTree.openCard')}: ${label}`}
          aria-haspopup="dialog"
          aria-expanded={!!anchor}
          onClick={(e) => {
            if (anchor) { setAnchor(null); return; }
            setAnchor(e.currentTarget.getBoundingClientRect());
          }}
          data-pane-tree-action="card"
        >
          {face}
        </button>
      )}
      {anchor && !readOnly && (
        <PaneTreePausedCard ptyId={ptyId} info={info} anchor={anchor} triggerRef={btnRef} onClose={() => setAnchor(null)} />
      )}
    </span>
  );
}
