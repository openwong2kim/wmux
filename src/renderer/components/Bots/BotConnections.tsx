// ─── A bot's settings: its connections ──────────────────────────────────────
//
// Every enabled connection in the shared library, ticked where this bot's
// workers get it: an every-bot one unticked is turned off for this bot alone,
// one picked for some bots is ticked by adding this bot to its scope. A tick
// that gives the bot a connection which reaches anything asks first
// (BotReachConfirm); an untick, or a connection with no tool picked, acts at
// once. Add connection opens the dialog with the scope set to this bot; the
// library itself is edited in Settings › Bots › Connections.
import { Fragment, useEffect, useRef, useState } from 'react';
import Checkbox from '../ui/Checkbox';
import Button from '../ui/Button';
import type { FactoryBotRow } from '../Room/factoryPorts';
import { useFactoryBots } from '../Room/useFactoryBots';
import { getBotConnectorPort, useBotConnectors, type BotConnectorPort } from '../Room/botConnectors';
import type { ConnectorView } from '../../../shared/botConnector';
import { ConnectionDialog } from '../Settings/ConnectionDialog';
import { BotReachConfirm, tickNeedsConfirm } from './BotReachConfirm';
import { InlineConfirm } from './InlineConfirm';
import { botEngineGatesTools } from '../../../shared/bot';
import type { BotAppReads } from '../../../shared/botActivity';
import type { BotRoutine } from '../../../shared/botRoutine';
import { CONNECTOR_SERVICES, isAppOf } from '../../../shared/connectorServices';
import { useStore } from '../../stores';
import { useBotRoutines } from '../Schedules/BotRoutines';
import { formatWhen } from '../Schedules/format';
import { FOCUS_RING } from '../focusRing';

type T = (key: string, vars?: Record<string, string | number>) => string;

/** The library's enabled connections, in library order, each with whether
 *  it applies to `botId`: an every-bot one unless switched off for it, a
 *  picked one when its scope names it. Pure. */
export function profileConnections(lib: readonly ConnectorView[], botId: string): Array<{ c: ConnectorView; source: 'all' | 'bot'; on: boolean }> {
  const out: Array<{ c: ConnectorView; source: 'all' | 'bot'; on: boolean }> = [];
  for (const c of lib) {
    if (!c.enabled) continue;
    if (c.scope.kind === 'all') out.push({ c, source: 'all', on: !c.offFor.includes(botId) });
    else out.push({ c, source: 'bot', on: c.scope.botIds.includes(botId) });
  }
  return out;
}

interface Api { platform?: string; factory?: { appReads?: (botId: string) => Promise<BotAppReads> } }
const api = (): Api | undefined => (window as unknown as { electronAPI?: Api }).electronAPI;

/** When the bot last read each app itself, by the connection's name; asked again
 *  when the library changes. Nothing until main answered. */
function useAppReads(botId: string, connectors: readonly ConnectorView[]): Readonly<Record<string, number>> {
  const [reads, setReads] = useState<Readonly<Record<string, number>>>({});
  useEffect(() => {
    let alive = true;
    api()?.factory?.appReads?.(botId).then((r) => { if (alive && r.ok) setReads(r.reads); }, () => undefined);
    return () => { alive = false; };
  }, [botId, connectors]);
  return reads;
}

/** Under a connected app the bot looks things up in by itself: when it does. */
function ReadsLine({ routines, last, t }: { routines: readonly BotRoutine[]; last: number | undefined; t: T }): React.ReactElement {
  return (
    <p className="m-0 break-words text-[11px] text-[var(--text-muted)]" data-bot-connection-reads>
      {t('botsPage.profile.reads')}
      {routines.length > 0 && ` · ${t('botsPage.profile.readsRoutine')} `}
      {routines.map((r, i) => (
        <Fragment key={r.id}>
          {i > 0 && ', '}
          <button type="button" data-bot-connection-routine={r.id} onClick={() => useStore.getState().openRoutineInSchedules(r.id)} className={`underline underline-offset-2 hover:text-[var(--text-main)] ${FOCUS_RING}`}>{r.title}</button>
        </Fragment>
      ))}
      {last !== undefined && ` · ${t('botsPage.profile.readsLast', { when: formatWhen(last) })}`}
    </p>
  );
}

export function BotConnections({ row, t, port = getBotConnectorPort() }: { row: FactoryBotRow; t: T; port?: BotConnectorPort }): React.ReactElement | null {
  const { connectors } = useBotConnectors(port);
  const bots = useFactoryBots(null);
  const [adding, setAdding] = useState(false);
  // The tick waiting on the reach confirm, by connection id: the confirm
  // always shows, and turns on, the library's current record, by its
  // current scope. Edit connection closes the confirm and opens that
  // connection's dialog; the owner ticks again on what the edit saved.
  const [asking, setAsking] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  // An app a routine reads: unticked only once its owner knows what that does.
  const [taking, setTaking] = useState<string | null>(null);
  const routines = useBotRoutines()?.routines;
  const reads = useAppReads(row.bot.id, connectors);
  // Each Turn on's answer applies only while its own confirm is still open.
  const request = useRef(0);
  const live = (id: string | null) => (id ? connectors.find((c) => c.id === id && c.enabled) ?? null : null);
  const current = live(asking);
  const edited = live(editingId);
  // A connection removed or switched off meanwhile: nothing to ask or edit.
  useEffect(() => {
    if (asking && !current) setAsking(null);
    if (editingId && !edited) setEditingId(null);
  }, [asking, current, editingId, edited]);
  if (!port.available) return null;
  const botId = row.bot.id;
  const list = profileConnections(connectors, botId);
  const itself = botEngineGatesTools(row.bot.engine) && api()?.platform !== 'win32';
  const appOf = (c: ConnectorView) => (itself ? CONNECTOR_SERVICES.find((s) => isAppOf(c, s)) : undefined);
  const readBy = (c: ConnectorView): BotRoutine[] => {
    const app = appOf(c);
    return app ? (routines ?? []).filter((r) => r.botId === botId && r.state === 'active' && r.apps?.includes(app.id)) : [];
  };
  // A picked connection gains or loses this bot in its scope (the library
  // keeps it either way).
  const setPicked = (c: ConnectorView, on: boolean) => {
    if (c.scope.kind !== 'bots') return Promise.resolve({ ok: true as const });
    const { createdAt: _c, updatedAt: _u, offFor: _o, missingKeys: _m, ...draft } = c;
    const others = c.scope.botIds.filter((id) => id !== botId);
    return port.save({ connector: { ...draft, scope: { kind: 'bots', botIds: on ? [...others, botId] : others } } });
  };
  const turn = (c: ConnectorView, source: 'all' | 'bot', on: boolean): Promise<{ ok: boolean; message?: string }> =>
    (source === 'all' ? port.setOffForBot({ id: c.id, botId, off: !on }) : setPicked(c, on));
  const ask = (id: string | null) => {
    request.current += 1;
    setRefused(null);
    setAsking(id);
  };
  const tick = (c: ConnectorView, source: 'all' | 'bot', on: boolean) => {
    setTaking(null);
    if (on && tickNeedsConfirm(c)) ask(c.id);
    else if (!on && readBy(c).length > 0) setTaking(c.id);
    else void turn(c, source, on);
  };
  const confirm = async () => {
    if (!current) return;
    const mine = request.current;
    const res = await turn(current, current.scope.kind === 'all' ? 'all' : 'bot', true)
      .catch((err: unknown) => ({ ok: false, message: String(err) }));
    if (request.current !== mine) return;
    if (res.ok) ask(null);
    else setRefused(res.message ?? t('botReach.refused'));
  };
  return (
    <div className="flex flex-col gap-2 text-[12px]" data-bots-profile-connections>
      <p className="text-[var(--text-muted)]">{t('botsPage.profile.connectionsEmpty')}</p>
      <ul className="flex flex-col gap-1.5">
        {list.map(({ c, source, on }) => (
          <li key={c.id} data-bot-connection={c.name} className="flex flex-col gap-0.5">
            <div className="flex items-center gap-2">
              <Checkbox
                checked={on}
                aria-label={t('botsPage.profile.connectionOnForBot', { name: c.name })}
                data-testid={`bot-connection-on-${c.name}`}
                onCheckedChange={(v) => tick(c, source, v)}
              />
              <span className={`min-w-0 flex-1 truncate ${on ? 'text-[var(--text-main)]' : 'text-[var(--text-muted)]'}`}>
                {c.name}
                {c.purpose && <span className="text-[var(--text-muted)]">{` · ${c.purpose}`}</span>}
                {source === 'all' && <span className="text-[var(--text-muted)]">{` · ${t('botsPage.profile.connectionAllBots')}`}</span>}
              </span>
            </div>
            {on && appOf(c) && <div className="pl-6"><ReadsLine routines={readBy(c)} last={reads[c.name]} t={t} /></div>}
            {on && taking === c.id && (
              <InlineConfirm
                testId="bot-connection-off"
                tone="primary"
                busy={false}
                text={t('botsPage.profile.readsOff', { app: appOf(c)?.name ?? c.name, routines: readBy(c).map((r) => r.title).join(', ') })}
                confirmLabel={t('botsPage.profile.readsOffConfirm')}
                cancelLabel={t('common.cancel')}
                onCancel={() => setTaking(null)}
                onConfirm={() => { setTaking(null); void turn(c, source, false); }}
              />
            )}
          </li>
        ))}
      </ul>
      <div>
        <Button size="sm" variant="secondary" data-testid="bot-connection-add" onClick={() => setAdding(true)}>{t('settings.factory.connections.add')}</Button>
      </div>
      {adding && <ConnectionDialog t={t} bots={bots} presetBotId={botId} onClose={() => setAdding(false)} port={port} />}
      {current && (
        <BotReachConfirm
          t={t}
          connector={current}
          connectionName={current.name}
          botName={row.bot.name}
          refused={refused}
          onCancel={() => ask(null)}
          onConfirm={() => void confirm()}
          onEdit={() => { setEditingId(current.id); ask(null); }}
        />
      )}
      {edited && <ConnectionDialog t={t} bots={bots} editing={edited} onClose={() => setEditingId(null)} port={port} />}
    </div>
  );
}
