import { useT } from '../../hooks/useT';
import { IconInfo } from '../icons';

/**
 * Says that this chat follows the agent running in the terminal (chat 1): an
 * info mark, its words in the tooltip and the accessible name. Focusable, so
 * the fact is reachable without a pointer. Chat 2 says its kind on the pane's
 * Terminal / Chat switch.
 */
export function ChatKindMark() {
  const t = useT();
  const words = `${t('chat.kind.terminal')}. ${t('chat.kind.terminalHint')}`;
  return <span className="wmux-chat-kind" data-chat-kind="terminal" role="img" tabIndex={0} aria-label={words} title={words}><IconInfo size={14} /></span>;
}
