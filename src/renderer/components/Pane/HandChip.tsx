// Pane-header chip for a pane the owner handed a bot (shared/botHand.ts).
// It sits in the tab strip's flow beside the other state chips: the bot's
// avatar, then "Watching" muted or "Typing" in the Drive colour (colour is
// the state: the bot may type here). It opens a card with the bot's name,
// the end time, the last message it sent, Extend and Take back.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../../hooks/useT';
import { FOCUS_RING } from '../focusRing';
import { placePopover } from '../AgentToolbar/placePopover';
import Popover, { PopoverSection } from '../ui/Popover';
import Button from '../ui/Button';
import BotAvatar from '../Room/BotAvatar';
import type { HandGrant, HandedPane, HandLogEntry } from '../../../shared/botHand';
import { HAND_LIMITS } from '../../../shared/botHand';
import { getBotHandPort, handOfPty, reloadHandGrants, useHandState, type HandBot } from '../Bots/botHands';

export const HAND_CARD_WIDTH = 300;

/** The CSS colour of a level's state word: Drive's is the caution token;
 *  Watch stays muted. One place, so the token is changed in one line. */
export const HAND_DRIVE_COLOR = 'var(--accent-yellow)';

type Anchor = { top: number; left: number; right: number; bottom: number };

/** "15:04", local time. Pure. */
export function handClock(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** The newest send to this pane, or null. Pure. */
export function lastSendTo(grant: HandGrant, ptyId: string): HandLogEntry | null {
  for (let i = grant.log.length - 1; i >= 0; i--) if (grant.log[i].ptyId === ptyId) return grant.log[i];
  return null;
}

/** The end time an Extend sets: 30 minutes past the current end, never
 *  more than a day from now. Pure. */
export function extendedUntil(until: number, now: number): number {
  return Math.min(until + 30 * 60_000, now + HAND_LIMITS.UNTIL_MAX_MS);
}

export function HandCard({ grant, pane, bot, anchor, triggerRef, onClose, now = Date.now }: {
  grant: HandGrant;
  pane: HandedPane;
  bot: HandBot | null;
  anchor: Anchor;
  triggerRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  now?: () => number;
}) {
  const t = useT();
  const cardRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(170);
  const [busy, setBusy] = useState(false);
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
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('mousedown', onDown);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose, triggerRef]);

  const port = getBotHandPort();
  const name = bot?.name ?? t('hand.aBot');
  const drive = pane.level === 'drive';
  const title = t(drive ? 'hand.card.drive' : 'hand.card.watch', { bot: name, time: handClock(grant.until) });
  const last = drive ? lastSendTo(grant, pane.ptyId) : null;
  const pos = placePopover(anchor, { width: HAND_CARD_WIDTH, height });
  const act = async (fn: () => Promise<{ ok: boolean; message?: string }>, close: boolean) => {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    const res = await fn().catch(() => ({ ok: false, message: t('hand.card.failed') }));
    setBusy(false);
    reloadHandGrants();
    if (res.ok) { if (close) onClose(); } else setFailed(res.message ?? t('hand.card.failed'));
  };
  const canExtend = extendedUntil(grant.until, now()) > grant.until;

  return createPortal(
    <Popover
      ref={cardRef}
      padded
      aria-label={title}
      data-hand-card={pane.level}
      className="fixed"
      style={{ top: pos.top, left: pos.left, width: HAND_CARD_WIDTH, zIndex: 'var(--z-popover-top)' }}
      onClick={(e) => e.stopPropagation()}
    >
      <PopoverSection title={title}>
        {drive && (
          last ? (
            <div data-hand-last-send className="text-[12px]">
              <p className="text-[var(--text-muted)]">{t(last.ok ? 'hand.card.lastSend' : 'hand.card.lastRefused', { time: handClock(last.at) })}</p>
              <p className="mt-0.5 line-clamp-3 whitespace-pre-wrap break-words text-[var(--text-sub)]">{last.text}</p>
              {last.reason?.endsWith(':pasted') && <p data-hand-left-unsent className="mt-0.5 text-[var(--text-sub)]">{t('hand.card.leftUnsent', { bot: name })}</p>}
            </div>
          ) : <p className="text-[12px] text-[var(--text-muted)]">{t('hand.card.noSends')}</p>
        )}
        {!drive && <p className="text-[12px] text-[var(--text-muted)]">{t('hand.card.watchBody')}</p>}
        {failed && <p className="mt-1 text-[12px] text-[var(--text-sub)]" role="status" data-hand-failed>{failed}</p>}
        <div className="mt-2 flex items-center gap-1">
          <Button size="sm" variant="primary" disabled={busy} onClick={() => { void act(() => port.takeBack({ ptyId: pane.ptyId }), true); }} data-hand-action="take-back">
            {t('hand.card.takeBack')}
          </Button>
          <Button size="sm" variant="secondary" disabled={busy || !canExtend} onClick={() => { void act(() => port.extend({ grantId: grant.grantId, until: extendedUntil(grant.until, now()) }), false); }} data-hand-action="extend">
            {t('hand.card.extend')}
          </Button>
          <Button size="sm" variant="ghost" onClick={onClose} data-hand-action="close">{t('hand.card.close')}</Button>
        </div>
      </PopoverSection>
    </Popover>,
    document.body,
  );
}

/** "Release helper can type here until 15:00" (or "can read this pane"):
 *  a handed pane's tooltip, and its part of a row's or card's accessible
 *  name. Pure. */
export function handTitle(held: { grant: HandGrant; pane: HandedPane; bot: HandBot | null }, t: (k: string, v?: Record<string, string | number>) => string): string {
  return t(held.pane.level === 'drive' ? 'hand.card.drive' : 'hand.card.watch', { bot: held.bot?.name ?? t('hand.aBot'), time: handClock(held.grant.until) });
}

/** The state word and avatar a handed pane shows (shared with Fleet). */
export function HandFace({ bot, level, t }: { bot: HandBot | null; level: HandedPane['level']; t: (k: string) => string }) {
  return (
    <>
      {bot && <span className="shrink-0 flex" aria-hidden="true"><BotAvatar bot={bot} size={14} /></span>}
      <span
        className="truncate"
        aria-hidden="true"
        data-hand-word={level}
        style={{ color: level === 'drive' ? HAND_DRIVE_COLOR : 'var(--text-muted)' }}
      >
        {t(level === 'drive' ? 'hand.chip.typing' : 'hand.chip.watching')}
      </span>
    </>
  );
}

/** The sidebar roster's marker for a handed pane: "· Typing" or
 *  "· Watching" after the row's trailer, the bot named in the tooltip. */
export function HandRowMarker({ ptyId }: { ptyId: string | null | undefined }) {
  const t = useT();
  const held = handOfPty(useHandState(), ptyId);
  if (!held) return null;
  const title = handTitle(held, t);
  return (
    <>
      <span className="flex-none text-[11px] text-[var(--text-muted)]">·</span>
      <span className="flex min-w-0 max-w-[45%] flex-initial items-center gap-1 overflow-hidden text-[11px]" title={title} aria-label={title} role="img" data-hand-row={held.pane.level}>
        <HandFace bot={held.bot} level={held.pane.level} t={t} />
      </span>
    </>
  );
}

/** Fleet's line for a handed pane: the state word, then the bot's name. */
export function FleetHandLine({ ptyIds }: { ptyIds: ReadonlyArray<string | null | undefined> }) {
  const t = useT();
  const hands = useHandState();
  const held = ptyIds.map((id) => handOfPty(hands, id)).find((h) => h !== null) ?? null;
  if (!held) return null;
  const name = held.bot?.name ?? t('hand.aBot');
  const title = handTitle(held, t);
  return (
    <span data-fleet-hand={held.pane.level} className="flex min-w-0 items-center gap-1" title={title}>
      <HandFace bot={held.bot} level={held.pane.level} t={t} />
      <span className="min-w-0 truncate">{name}</span>
    </span>
  );
}

export default function HandChip({ ptyId, readOnly = false }: { ptyId: string | undefined; readOnly?: boolean }) {
  const t = useT();
  const hands = useHandState();
  const held = handOfPty(hands, ptyId);
  const btnRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  // The card belongs to one hand-off of one pane: it goes when the pane is
  // not handed, or the chip now shows another pane or grant (a tab switch).
  // An update to the same grant (an extension, a send) keeps it open.
  const identity = held ? `${ptyId}|${held.grant.grantId}` : null;
  useEffect(() => { setAnchor(null); }, [identity]);
  if (!held || !ptyId) return null;
  const title = handTitle(held, t);
  const face = <HandFace bot={held.bot} level={held.pane.level} t={t} />;
  return (
    <span
      data-hand-chip={held.pane.level}
      className="shrink min-w-0 overflow-hidden flex items-center text-[11px] select-none"
      onClick={(e) => e.stopPropagation()}
    >
      {readOnly ? (
        <span className="flex items-center gap-1 min-w-0 px-1" title={title} aria-label={title} role="img">{face}</span>
      ) : (
        <button
          ref={btnRef}
          type="button"
          className={`${FOCUS_RING} flex items-center gap-1 min-w-0 px-1 h-6 rounded-[var(--chip-radius)] hover:bg-[var(--selection-hover)] hover:[--text-muted:var(--text-subtle)]`}
          title={title}
          aria-label={title}
          aria-haspopup="dialog"
          aria-expanded={!!anchor}
          onClick={(e) => {
            if (anchor) { setAnchor(null); return; }
            setAnchor(e.currentTarget.getBoundingClientRect());
          }}
          data-hand-action="card"
        >
          {face}
        </button>
      )}
      {anchor && !readOnly && (
        <HandCard grant={held.grant} pane={held.pane} bot={held.bot} anchor={anchor} triggerRef={btnRef} onClose={() => setAnchor(null)} />
      )}
    </span>
  );
}
