// ─── The owner's answers to an access request card ─────────────────────────
//
// Under an `access_request` card, from the requests main holds
// (accessRequestsStore.ts), never from the card's text: one row per person
// the bot did not let ask it, each with what they opened (repo#n, a link
// built from the record's own fields), how often they asked and when; while
// open, Deny, Not now and Allow… — Allow opens the reach confirm
// (AskerGrantConfirm) first. A bot on an engine that cannot hold its tools
// back, or the owner's own Hermes, gets no Allow and says why. A closed row
// says what became of it. Every answer goes to main (access.decide), which
// decides whether it counts.
import { useEffect, useState } from 'react';
import type { RoomCard as RoomCardData } from '../../../shared/room';
import type { AccessRequestView } from '../../../shared/botAskers';
import { botEngineGatesTools, isOwnHermesEngine } from '../../../shared/bot';
import Button from '../ui/Button';
import { useStore } from '../../stores';
import { useFactoryBots } from './useFactoryBots';
import { accessApi, cardRequests, refreshAccessRequests, useAccessRequests, type AccessApi } from './accessRequestsStore';
import { formatCardTime } from './roomFormat';
import { AskerGrantConfirm } from '../Bots/AskerGrantConfirm';

type T = (key: string, vars?: Record<string, string | number>) => string;

/** What the person opened, as `repo#n`, and its web page when the forge has one. Pure. */
export function accessSubject(r: Pick<AccessRequestView, 'repoKey' | 'ref'>): { text: string; url: string | null } {
  const comment = r.ref.comment;
  const n = r.ref.pr ?? r.ref.issue;
  const repo = r.repoKey.replace(/^github\.com\//, '');
  const text = n !== undefined ? `${repo}#${n}` : repo;
  // Built from the record's own validated fields (a normalised repo key and
  // a number), and only on github.com: another host may be GitHub
  // Enterprise or GitLab, whose page paths differ, so it stays plain text.
  const github = r.repoKey.startsWith('github.com/');
  const page = github && n !== undefined ? `https://${r.repoKey}/${r.ref.pr !== undefined ? 'pull' : 'issues'}/${n}` : null;
  // A mention links its comment.
  const url = page && comment !== undefined ? `${page}#issuecomment-${comment}` : page;
  return { text, url };
}

function Row({ r, t, canAnswer, allow, noAllow, onAllow, api }: {
  r: AccessRequestView;
  t: T;
  canAnswer: boolean;
  /** Allow… is offered: the bot is known and can take a grant. */
  allow: boolean;
  /** Why this bot takes no Allow, or null. */
  noAllow: string | null;
  onAllow: (r: AccessRequestView) => void;
  api: AccessApi | null;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const subject = accessSubject(r);
  const decide = async (decision: 'deny' | 'dismiss') => {
    if (!api || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.decide(r.id, decision);
      if (!res.ok) setError(res.message ?? null);
      await refreshAccessRequests();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const what = t(r.kind === 'mention.received' ? 'room.access.mentioned' : r.ref.pr !== undefined ? 'room.access.openedPr' : 'room.access.openedIssue');
  return (
    <li data-access-request={r.id} data-access-state={r.state} className="flex flex-col gap-1 py-1.5">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-[13px]">
        <span className="font-mono text-[var(--text-main)]" data-access-identity>{r.identity}</span>
        <span className="text-[var(--text-sub)]">{what}</span>
        {subject.url
          ? <a href={subject.url} target="_blank" rel="noreferrer" className="text-[var(--text-main)] underline decoration-[var(--line-strong)] underline-offset-2">{subject.text}</a>
          : <span className="text-[var(--text-main)]">{subject.text}</span>}
      </div>
      <span className="text-[11px] text-[var(--text-muted)] tabular-nums">
        {r.count > 1 ? t('room.access.askedTimes', { count: r.count, when: formatCardTime(r.lastAt) }) : t('room.access.askedOnce', { when: formatCardTime(r.lastAt) })}
      </span>
      {r.state === 'open' && canAnswer && (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant="dangerTinted" data-testid="access-deny" disabled={busy} onClick={() => void decide('deny')}>{t('room.access.deny')}</Button>
          <Button size="sm" variant="secondary" data-testid="access-dismiss" disabled={busy} onClick={() => void decide('dismiss')}>{t('room.access.notNow')}</Button>
          {allow && <Button size="sm" variant="secondary" data-testid="access-allow" disabled={busy} onClick={() => onAllow(r)}>{t('room.access.allow')}</Button>}
        </div>
      )}
      {r.state === 'open' && noAllow && <p data-access-no-allow className="text-[11px] text-[var(--text-muted)]">{noAllow}</p>}
      {r.state !== 'open' && <p data-access-closed className="text-[12px] text-[var(--text-muted)]">{t(`room.access.state.${r.state}`)}</p>}
      {error && <p role="alert" className="text-[11px] text-[var(--accent-red)]">{error}</p>}
    </li>
  );
}

export function AccessRequestAnswers({ card, t, api, readOnly = false }: {
  card: RoomCardData;
  t: T;
  /** Tests: the access bridge. */
  api?: AccessApi | null;
  /** The bots are paused: the rows show, nothing is answered. */
  readOnly?: boolean;
}): React.ReactElement | null {
  // Read again whenever main changes the card: its state, or a touch when an
  // ask joined or was bumped (changedSeq).
  const { list, overflow, loaded } = useAccessRequests(`${card.id}:${card.state ?? ''}:${card.changedSeq ?? card.seq}`);
  const bots = useFactoryBots(null);
  const bridge = api === undefined ? accessApi() : api;
  const [granting, setGranting] = useState<AccessRequestView | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The bots paused (read-only): nothing is answered, an open confirm too.
  useEffect(() => { if (readOnly) setGranting(null); }, [readOnly]);
  const rows = cardRequests(list, card.id);
  if (!loaded && rows.length === 0) return null;
  const botId = rows[0]?.botId;
  const row = bots.find((b) => b.bot.id === botId);
  const bot = row?.bot;
  const noAllow = !bot ? null
    : isOwnHermesEngine(bot.engine) ? t('room.access.noAllowHermes', { bot: bot.name })
      : !botEngineGatesTools(bot.engine) ? t('room.access.noAllowEngine', { bot: bot.name })
        : null;
  const more = botId && card.state === 'open' ? overflow[botId] ?? 0 : 0;
  const allow = async () => {
    if (!bridge || !granting || busy || readOnly) return;
    setBusy(true);
    setRefused(null);
    try {
      const r = await bridge.decide(granting.id, 'allow');
      if (r.ok) setGranting(null);
      else setRefused(r.message ?? null);
      await refreshAccessRequests();
    } catch (err) {
      setRefused(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  // Every bot it could hand work to: handoffs reach bots in other workspaces too.
  const otherBots = bot ? bots.filter((b) => b.bot.id !== bot.id).length : 0;
  return (
    <div data-access-answers={card.id} className="mt-1.5 flex flex-col">
      <ul className="m-0 list-none divide-y divide-[var(--line)] p-0">
        {rows.map((r) => (
          <Row key={r.id} r={r} t={t} api={bridge} canAnswer={!!bridge && !readOnly} allow={!!bot && !noAllow} noAllow={noAllow} onAllow={(req) => { setRefused(null); setGranting(req); }} />
        ))}
      </ul>
      {more > 0 && <p data-access-more className="mt-1 text-[11px] text-[var(--text-muted)]">{t('room.access.more', { count: more })}</p>}
      {granting && bot && !noAllow && !readOnly && (
        <AskerGrantConfirm
          t={t}
          botId={bot.id}
          botName={bot.name}
          facts={{ identity: granting.identity, repoKey: granting.repoKey, otherBots, onlyMe: bot.askers?.mode === 'only-me' }}
          refused={refused}
          busy={busy}
          onConfirm={() => void allow()}
          onCancel={() => setGranting(null)}
          onOpenSettings={() => { setGranting(null); useStore.getState().openBotSettings(bot.id); }}
        />
      )}
    </div>
  );
}
