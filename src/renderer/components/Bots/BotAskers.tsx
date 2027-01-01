// ─── A bot's "Who can ask" rows on its settings page ───────────────────────
//
// Whose issues and PRs on the bot's repository may wake it
// (shared/botAskers.ts): the mode (the trusted authors of Settings › Factory
// plus the people let in here, only the owner, or only the people listed
// here), the people list with each one's repository and a Remove, an add
// field for the bot's repository, and, for `these`, a start from the trusted
// authors. A grant for another repository (the bot moved) matches nothing
// and says so. Part of the page's draft: the footer's Save sends it, and
// asks first when it lets someone new in (AskerGrantConfirm). A bot whose
// engine cannot hold its tools back takes the default mode or only the
// owner, nothing more, and says why. Guests and handoffs are told, not set,
// here. Without a repository nobody's issues reach it: the mode, one line that
// says so, and what is left of an earlier list.
import { useState } from 'react';
import type { BotProfile } from '../../../shared/bot';
import { botEngineGatesTools, isOwnHermesEngine } from '../../../shared/bot';
import type { BotAskerMode, BotAskers as BotAskersValue } from '../../../shared/botAskers';
import { wakesOnUntrustedAuthors } from '../../../shared/botPackage';
import { normalizeRepoKey } from '../../../shared/repoKey';
import type { HandleState } from '../../../shared/githubMention';
import Button from '../ui/Button';
import Input from '../ui/Input';
import SegmentedControl from '../ui/SegmentedControl';
import { repoKeyLabel } from '../Settings/FactoryTab';
import { activeGrants, addPerson, copyTrusted, removeGrant, setMode } from './botAskersForm';

type T = (key: string, vars?: Record<string, string | number>) => string;

const MODES: readonly BotAskerMode[] = ['everyone-trusted', 'only-me', 'these'];

/** Why only the default mode or only-me is offered, or null. */
export function askersEngineLimit(bot: Pick<BotProfile, 'engine' | 'name'>, t: T): string | null {
  if (isOwnHermesEngine(bot.engine)) return t('botsPage.askers.engineHermes', { bot: bot.name });
  if (!botEngineGatesTools(bot.engine)) return t('botsPage.askers.engineNoGate', { bot: bot.name });
  return null;
}

/** Who may give the bot work, in one line. Without a trusted author's mark on
 *  its triggers the default mode wakes it for anyone (shared/botPackage.ts). */
export function askersLine(bot: BotProfile, value: BotAskersValue, trusted: readonly string[] | null, t: T): string {
  const repo = normalizeRepoKey(bot.repo?.repoKey);
  if (!repo) return t('botsPage.askers.line.noRepo');
  if (value.mode === 'everyone-trusted' && wakesOnUntrustedAuthors(bot.triggers)) return t('botsPage.askers.line.anyone');
  const people = activeGrants(value).filter((g) => g.repoKey === repo).length;
  return t(`botsPage.askers.line.${value.mode}`, { authors: trusted?.length ?? '…', people });
}

export function BotAskers({ bot, value, onChange, trusted, t, handle, now = Date.now }: {
  bot: BotProfile;
  /** Its mention handle on its repository (shared/githubMention.ts botHandles). */
  handle?: HandleState;
  value: BotAskersValue;
  onChange: (next: BotAskersValue) => void;
  /** The trusted authors (Settings › Factory); null while unread. */
  trusted: readonly string[] | null;
  t: T;
  now?: () => number;
}): React.ReactElement {
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | null>(null);
  const repo = normalizeRepoKey(bot.repo?.repoKey);
  const limit = askersEngineLimit(bot, t);
  const grants = activeGrants(value);
  const add = () => {
    const r = addPerson(value, typed, repo ?? undefined, now());
    if (!r.ok) { setError(t(`botsPage.askers.error.${r.error}`)); return; }
    onChange(r.askers);
    setTyped('');
    setError(null);
  };
  return (
    <div className="flex flex-col gap-2" data-bot-askers={value.mode}>
      <SegmentedControl
        value={value.mode}
        ariaLabel={t('botsPage.askers.title')}
        data-testid="bot-askers-mode"
        className="self-start"
        options={MODES.map((m) => ({ value: m, label: t(`botsPage.askers.mode.${m}`), disabled: !!limit && m === 'these' && value.mode !== 'these' }))}
        onValueChange={(m) => { onChange(setMode(value, m)); setError(null); }}
      />
      {!repo && <p data-bot-askers-no-repo className="text-[12px] leading-snug text-[var(--text-sub)]">{t('botsPage.askers.noRepo')}</p>}
      {repo && <p data-bot-askers-help className="text-[12px] leading-snug text-[var(--text-sub)]">
        {t(`botsPage.askers.help.${value.mode}`, { count: trusted?.length ?? 0 })}
      </p>}
      {limit && <p data-bot-askers-limit className="text-[11px] text-[var(--text-muted)]">{limit}</p>}
      {value.mode !== 'only-me' && (grants.length > 0 || !limit) && (
        <div className="flex flex-col gap-1.5">
          {grants.length > 0 && (
            <ul className="m-0 list-none rounded-[8px] border border-[var(--line)] p-0" data-bot-askers-people>
              {grants.map((g, i) => {
                const here = g.repoKey === repo;
                return (
                  <li key={`${g.identity} ${g.repoKey}`} data-bot-asker={g.identity} data-bot-asker-here={here ? 'true' : 'false'} className={`flex min-w-0 items-center gap-2 px-2.5 py-1.5 ${i > 0 ? 'border-t border-[var(--line)]' : ''}`}>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-mono text-[12px] text-[var(--text-main)]">{g.identity}</span>
                      <span className="block truncate text-[11px] text-[var(--text-muted)]">
                        {here ? t('botsPage.askers.forRepo', { repo: repoKeyLabel(g.repoKey) }) : t('botsPage.askers.forOldRepo', { repo: repoKeyLabel(g.repoKey) })}
                      </span>
                    </span>
                    <Button size="sm" variant="ghost" data-testid="bot-asker-remove" onClick={() => onChange(removeGrant(value, g))}>{t('botsPage.askers.remove')}</Button>
                  </li>
                );
              })}
            </ul>
          )}
          {!limit && repo && (
            <div className="flex items-center gap-1.5">
              <Input
                data-testid="bot-askers-add-input"
                aria-label={t('botsPage.askers.addLabel')}
                placeholder={t('botsPage.askers.addPlaceholder', { host: repo.split('/')[0] })}
                value={typed}
                onChange={(e) => { setTyped(e.target.value); setError(null); }}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); add(); }
                }}
                className="min-w-0 flex-1 text-[13px]"
              />
              <Button size="sm" variant="secondary" data-testid="bot-askers-add" disabled={!typed.trim()} onClick={add}>{t('botsPage.askers.add')}</Button>
              {value.mode === 'these' && trusted && trusted.length > 0 && (
                <Button size="sm" variant="ghost" data-testid="bot-askers-copy" onClick={() => onChange(copyTrusted(value, trusted, repo, now()))}>
                  {t('botsPage.askers.copyTrusted')}
                </Button>
              )}
            </div>
          )}
          {error && <p role="alert" className="text-[11px] text-[var(--accent-red)]">{error}</p>}
        </div>
      )}
      {/* Off GitHub by name the page cannot tell a GitLab host from a GitHub
          Enterprise one gh is signed in to (the watch can): it says nothing. */}
      {repo && handle && !(handle.kind === 'none' && handle.reason === 'forge') && (
        <p data-bot-askers-handle={handle.kind === 'handle' ? handle.handle : handle.reason} className="text-[12px] leading-snug text-[var(--text-sub)]">
          {handle.kind === 'handle'
            ? <>{t('botsPage.askers.mention')} <code className="font-mono">{`/wmux ${handle.handle} …`}</code></>
            : t(`botsPage.askers.noHandle.${handle.reason as Exclude<typeof handle.reason, 'forge' | 'no-repo'>}`)}
        </p>
      )}
      {repo && <p data-bot-askers-notes className="text-[11px] leading-snug text-[var(--text-muted)]">{t('botsPage.askers.notes')}</p>}
    </div>
  );
}
