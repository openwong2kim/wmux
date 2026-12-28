// ─── Where a new bot works: "Works in ~/wmux/bots/Ada" ─────────────────────
//
// The first line of what a bot is given, in the first screen, Add bot and Add
// team (a repository is an extra under it). Main names the folder for the name
// as it is typed; nothing is made before the bot needs it. The line stays out
// where main cannot say.
import { useEffect, useState } from 'react';
import { getBotWorkFolderPort, onBotRootChanged, type BotWorkFolderPort } from './BotWorkFolder';

type T = (key: string, vars?: Record<string, string | number>) => string;

/** `name`: null for a team, whose bots each get a folder there. `labelled`:
 *  the label stands in the form's own column. */
export function WorksIn({ name, t, labelled = false, port: p = getBotWorkFolderPort() }: { name: string | null; t: T; labelled?: boolean; port?: Pick<BotWorkFolderPort, 'preview'> }): React.ReactElement | null {
  const typed = name?.trim() ?? '';
  const [path, setPath] = useState<string | null>(null);
  const [root, setRoot] = useState(0);
  useEffect(() => onBotRootChanged(() => setRoot((n) => n + 1)), []);
  const preview = p.preview;
  useEffect(() => {
    let live = true;
    preview?.(typed).then((r) => { if (live) setPath(r.ok ? r.path : null); }, () => { if (live) setPath(null); });
    return () => { live = false; };
  }, [preview, typed, root]);
  if (!path) return null;
  const each = typed === '';
  return (
    <div data-bot-works-in className="flex min-w-0 flex-1 items-baseline gap-2 text-[12px]">
      {(!labelled || each) && <span className="shrink-0 text-[var(--text-sub)]">{t(each ? 'bots.folder.worksInOwn' : 'bots.folder.worksIn')}</span>}
      <span className="min-w-0 truncate font-mono text-[var(--text-main)]" title={path}>{path}</span>
    </div>
  );
}
