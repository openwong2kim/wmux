import { useEffect, useState } from 'react';
import type { BotBarAct, BotBarState } from '../../shared/botPages';
import Button from '../components/ui/Button';

/** The address with its host standing out: the one line that says whose page this is. */
function Address({ url }: { url: string }) {
  // Without a host (about:blank) it is all the last part, the one that is cut.
  let parts: [string, string, string];
  try {
    const { protocol, host, pathname, search, hash } = new URL(url);
    if (!host) throw new Error('no host');
    parts = [`${protocol}//`, host, `${pathname}${search}${hash}`];
  } catch {
    parts = ['', '', url];
  }
  return (
    <span className="bot-page-address" data-bot-page-address title={url}>
      <span>{parts[0]}</span>
      {/* Cut at its start when it must be: whose site it is stands at the end. */}
      <strong><bdi dir="ltr">{parts[1]}</bdi></strong>
      <span className="bot-page-path">{parts[2]}</span>
    </span>
  );
}

/**
 * What a person sees above a bot's page they opened. While the window is open
 * the page is theirs and the bot waits, so there is no Take over here.
 */
export default function BotPageBar() {
  const [state, setState] = useState<BotBarState | null>(null);
  useEffect(() => {
    const off = window.botPageAPI.onState((next) => {
      document.documentElement.setAttribute('data-theme', next.look.theme);
      setState(next);
    });
    window.botPageAPI.ready();
    return off;
  }, []);
  if (!state) return null;
  const { words } = state.look;
  const { request } = state;
  const act = (what: BotBarAct) => () => window.botPageAPI.act(what, request?.id);
  return (
    <>
      <div className="bot-page-row">
        <Address url={state.url} />
        <span className="bot-page-held">{words.held}</span>
        <Button size="sm" data-bot-page-hand-back onClick={act('handBack')}>{words.handBack}</Button>
      </div>
      {state.outside && (
        <div className="bot-page-row" role="status" data-bot-page-outside>
          <span className="bot-page-prompt" title={words.outside}>{words.outside}</span>
        </div>
      )}
      {request && (
        <div className="bot-page-row bot-page-help" role="status">
          <span className="bot-page-dot" aria-hidden="true" />
          {/* The agent's words: text, never markup. */}
          <span className="bot-page-prompt" title={request.prompt}>{request.prompt}</span>
          <Button size="sm" data-bot-page-cancel onClick={act('cancel')}>{words.cancel}</Button>
          <Button size="sm" variant="primary" data-bot-page-done onClick={act('done')}>{words.done}</Button>
        </div>
      )}
    </>
  );
}
