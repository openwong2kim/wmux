// ─── The Bots page's shared parts (DESIGN.md › Bots › Shared parts) ───────
//
// The pieces the conversation, its cards, the side panel and the bot's
// settings are built from. The looks live in bots.css:
//
//   RoundButton  a 36px round icon button on the raised fill; `pill`: its
//                label in words on a neutral fill
//   GroupCard    a filled card with an optional head over raised rows
//   .wmux-bots-look    on a surface: its type, and its `Button`s as pills
//   .wmux-bots-tile    a row's 36px icon tile
//   .wmux-bots-bubble  a message
import { forwardRef } from 'react';
import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from 'react';
import { FOCUS_RING } from '../focusRing';
import { Icon } from '../icons';

export interface RoundButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** The accessible name, and the tooltip unless `title` says more. */
  label: string;
  /** Pressed: its panel, menu or field is open. */
  open?: boolean;
  /** No raised fill until hover: a menu beside the header's own actions. */
  quiet?: boolean;
  /** Shows its label in place of an icon. */
  pill?: boolean;
}

export const RoundButton = forwardRef<HTMLButtonElement, RoundButtonProps>(function RoundButton(
  { label, open = false, quiet = false, pill = false, className = '', title, children, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      aria-label={pill ? undefined : label}
      title={title ?? label}
      className={`wmux-bots-round${quiet ? ' is-quiet' : ''}${pill ? ' is-pill' : ''}${open ? ' is-open' : ''} ${FOCUS_RING}${className ? ` ${className}` : ''}`}
      {...rest}
    >
      {pill ? label : children}
    </button>
  );
});

export interface GroupCardProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  /** What the rows are; also the card's accessible name when it is text. */
  head?: ReactNode;
  /** At the head's right end: one quiet text button. */
  action?: ReactNode;
  children: ReactNode;
}

export function GroupCard({ head, action, children, className = '', ...rest }: GroupCardProps): React.ReactElement {
  return (
    <section aria-label={typeof head === 'string' ? head : undefined} className={`wmux-bots-group${className ? ` ${className}` : ''}`} {...rest}>
      {(head || action) && (
        <header className="wmux-bots-group-head">
          <span className="min-w-0 truncate">{head}</span>
          {action}
        </header>
      )}
      <div className="wmux-bots-group-rows">{children}</div>
    </section>
  );
}

/** Back to the list (or to the chat). */
export function IconBack({ size = 18 }: { size?: number }) {
  return <Icon size={size}><polyline points="8.6,3 4.6,7 8.6,11" /></Icon>;
}

/** The bot's settings: two sliders. */
export function IconSliders({ size = 18 }: { size?: number }) {
  return (
    <Icon size={size}>
      <path d="M2.2 4.2h5.2M10 4.2h1.8M2.2 9.8H4M6.6 9.8h5.2" />
      <circle cx="8.7" cy="4.2" r="1.3" /><circle cx="5.3" cy="9.8" r="1.3" />
    </Icon>
  );
}
