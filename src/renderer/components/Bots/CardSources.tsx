// The pages a bot's web searches returned in the turn that wrote a card
// (RoomCard.sources, main-written), as links under it: one line of site
// names, the first few, the rest behind a count.
import { useState } from 'react';
import type { RoomCard } from '../../../shared/room';
import { FOCUS_RING } from '../focusRing';

type T = (key: string, vars?: Record<string, string | number>) => string;

/** Shown before "and n more". */
const FIRST = 3;

function host(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

export function CardSources({ card, t }: { card: Pick<RoomCard, 'sources'>; t: T }): React.ReactElement | null {
  const [all, setAll] = useState(false);
  const sources = card.sources ?? [];
  if (sources.length === 0) return null;
  const rest = sources.length - FIRST;
  return (
    <div className="wmux-bots-sources" data-bots-sources>
      <span>{t('bots.web.sources')}</span>
      {(all ? sources : sources.slice(0, FIRST)).map((s) => (
        <a key={s.url} href={s.url} target="_blank" rel="noopener noreferrer" title={`${s.title}\n${s.url}`} onClick={(e) => { e.preventDefault(); window.open(s.url, '_blank'); }} className={`hover:underline ${FOCUS_RING}`}>
          {host(s.url)}
        </a>
      ))}
      {!all && rest > 0 && (
        <button type="button" data-bots-sources-more onClick={() => setAll(true)} className={`hover:underline ${FOCUS_RING}`}>
          {t('bots.web.moreSources', { n: rest })}
        </button>
      )}
    </div>
  );
}
