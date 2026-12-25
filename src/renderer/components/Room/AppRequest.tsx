// ─── A bot's request for an app, answered by the owner ─────────────────────
//
// An open `login_request` card for an app (shared/connectApp.ts) takes
// Connect…, which opens a dialog, and Not now. The dialog says in wmux's words
// what the bot would get, then follows main through the steps: the browser,
// the addresses to approve when wmux does not know them, and the list of
// reading tools to give. The bot's own reason is the first line, marked as its
// own. Every step runs in main; this shows where it stands and says what was
// pressed. Closing the dialog stops nothing.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RoomCard } from '../../../shared/room';
import { APP_LOOK_STOP_ACT, type AppCardAnswer, type AppCardRequest, type AppCardView, type AppOffer } from '../../../shared/connectApp';
import { useStore } from '../../stores';
import Dialog, { DialogBody, DialogFooter, DialogHeader } from '../ui/Dialog';
import Button from '../ui/Button';
import Checkbox from '../ui/Checkbox';
import { CONNECTORS_ROW } from '../Plugins/connectorsRow';
import { getFactoryBotPort } from './factoryPorts';
import { useFactoryBots } from './useFactoryBots';
import { googleClient } from '../../../shared/connectorServices';
import { Detail } from './OwnerRequestAnswers';
import GoogleClientGuide, { type GoogleClientValues } from '../Connectors/GoogleClientGuide';

/** Stop on the line of an app being looked up. */
export async function stopAppLook(card: Pick<RoomCard, 'workspaceId' | 'id'>): Promise<void> {
  await bridge()?.({ workspaceId: card.workspaceId, cardId: card.id, act: APP_LOOK_STOP_ACT }).catch(() => undefined);
}

type T = (key: string, vars?: Record<string, string | number>) => string;
type Press = (act: AppCardRequest['act'], more?: Pick<AppCardRequest, 'consentId' | 'offerId' | 'tools' | 'clientId' | 'clientSecret'>) => Promise<AppCardView | null>;

const POLL_MS = 1000;

function bridge(): ((req: AppCardRequest) => Promise<AppCardAnswer>) | undefined {
  return (globalThis as { electronAPI?: { factory?: { secrets?: { appCard?: (req: AppCardRequest) => Promise<AppCardAnswer> } } } }).electronAPI?.factory?.secrets?.appCard;
}

export function openConnectors(): void {
  useStore.getState().setPluginsSelection(CONNECTORS_ROW);
  useStore.getState().setAppRoute('plugins');
}

/** Where the card stands in main: read at once, on every bot event, and each
 *  second while a step runs there. */
function useAppCard(card: RoomCard): { view: AppCardView | null; error: string | null; press: Press } {
  const [view, setView] = useState<AppCardView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const { workspaceId, id: cardId } = card;
  const press = useCallback<Press>(async (act, more = {}) => {
    const n = ++latest.current;
    const r = await bridge()?.({ workspaceId, cardId, act, ...more }).catch((err: unknown) => ({ ok: false as const, code: 'error', message: err instanceof Error ? err.message : String(err) }));
    if (n !== latest.current || !r) return null;
    if (!r.ok) { setError(r.message); return null; }
    setError(null);
    setView(r.view);
    return r.view;
  }, [workspaceId, cardId]);
  useEffect(() => {
    void press('state');
    return getFactoryBotPort().subscribe(() => { void press('state'); });
  }, [press]);
  const running = view?.phase === 'sign_in' || view?.phase === 'confirm' || view?.phase === 'tools';
  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(() => { void press('state'); }, POLL_MS);
    return () => clearInterval(timer);
  }, [running, press]);
  return { view, error, press };
}

const TEXT = 'm-0 text-[13px] text-[var(--text-sub)]';

function OfferList({ offer, off, setOff, app, bot, t }: { offer: AppOffer; off: ReadonlySet<string>; setOff: (next: ReadonlySet<string>) => void; app: string; bot: string; t: T }) {
  const bots = useFactoryBots(null);
  const also = offer.alsoFor.map((id) => bots.find((b) => b.bot.id === id)?.bot.name).filter((n): n is string => !!n);
  const toggle = (name: string) => {
    const next = new Set(off);
    if (!next.delete(name)) next.add(name);
    setOff(next);
  };
  return (
    <>
      <p className={TEXT}>{t(offer.fixed ? 'appRequest.offerFixed' : 'appRequest.offer', { app, bot })}</p>
      <ul className="m-0 flex max-h-[260px] list-none flex-col gap-1.5 overflow-y-auto p-0" data-testid="app-request-tools">
        {offer.tools.map((tool) => {
          const words = <span className="min-w-0 break-words text-[13px] text-[var(--text-main)]">{tool.title ?? tool.name}{tool.title && <span className="ml-1.5 font-mono text-[11px] text-[var(--text-sub)]">{tool.name}</span>}</span>;
          return (
            <li key={tool.name}>
              {offer.fixed ? words : (
                <label className="flex cursor-pointer items-center gap-2">
                  <Checkbox checked={!off.has(tool.name)} onCheckedChange={() => toggle(tool.name)} aria-label={tool.title ?? tool.name} data-app-tool={tool.name} />
                  {words}
                </label>
              )}
            </li>
          );
        })}
      </ul>
      {offer.leftOut > 0 && <p className={TEXT} data-testid="app-request-left-out">{t('appRequest.leftOut', { count: offer.leftOut })}</p>}
      {!!offer.beyond && <p className={TEXT}>{t('appRequest.beyond', { count: offer.beyond })}</p>}
      <p className={TEXT} data-testid="app-request-connection">{t('appRequest.connection', { name: offer.connector })}</p>
      {also.length > 0 && <p className={TEXT}>{t('appRequest.alsoFor', { bots: also.join(', ') })}</p>}
      {offer.mayChange && <p className={TEXT} data-testid="app-request-may-change">{t('appRequest.mayChange', { app, bot })}</p>}
      {!!offer.wider?.length && <p className={`${TEXT} break-words`}>{t('connectors.oauth.wider', { rights: offer.wider.join(', ') })}</p>}
    </>
  );
}

export function AppRequestDialog({ card, view, error, press, t, onClose }: { card: RoomCard; view: AppCardView; error: string | null; press: Press; t: T; onClose: () => void }): React.ReactElement {
  const { bot } = view;
  const app = view.app.name;
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [values, setValues] = useState<GoogleClientValues>({ clientId: '', clientSecret: '' });
  const [otherValues, setOtherValues] = useState(false);
  const [typo, setTypo] = useState(false);
  const handed = useRef(false);
  const { phase, offer, consent } = view;
  const offerId = offer?.id;
  useEffect(() => { setOff(new Set()); }, [offerId]);
  useEffect(() => { if (phase === 'done') onClose(); }, [phase, onClose]);
  // Every look at the card after the values were sent, this answer's or a later
  // one's, comes from a main that has them: the window keeps no secret.
  useEffect(() => {
    if (!handed.current) return;
    handed.current = false;
    if (view.why === 'bad_client') return;
    setValues({ clientId: '', clientSecret: '' });
    setOtherValues(false);
  }, [view]);
  useEffect(() => { if (error) handed.current = false; }, [error]);
  const act: Press = async (...a) => {
    setBusy(true);
    try { return await press(...a); } finally { setBusy(false); }
  };
  const picked = (offer?.tools ?? []).map((x) => x.name).filter((n) => offer?.fixed || !off.has(n));
  // The setup at Google: until main has the owner's client, or for another one.
  const guide = view.app.guide === true && (!view.client || otherValues || view.why === 'bad_client');
  // Then only what helps: why, and the steps or the values main holds.
  const refused = view.why === 'client_refused' && phase === 'waiting';
  const connect = async () => {
    if (!guide) { await act('connect'); return; }
    // Read here first: the service may show the secret only once, so a slip in
    // the ID must not cost it.
    const wrong = !googleClient(values.clientId, values.clientSecret);
    setTypo(wrong);
    if (wrong) return;
    handed.current = true;
    await act('connect', values);
  };
  const toPage = (view.app.ownClient === true && !view.app.guide) || view.why === 'review' || (view.why === 'own_client' && !view.app.guide);
  let body: React.ReactNode;
  let primary: React.ReactNode = null;
  if (phase === 'offer' && offer) {
    body = <OfferList offer={offer} off={off} setOff={setOff} app={app} bot={bot} t={t} />;
    primary = <Button variant="primary" size="md" disabled={busy || picked.length === 0} data-testid="app-request-give" onClick={() => void act('give', { offerId: offer.id, tools: picked })}>{t('appRequest.give', { bot })}</Button>;
  } else if (phase === 'confirm' && consent) {
    body = (
      <>
        <p className={TEXT}>{t('appRequest.confirm', { app })}</p>
        <Detail label={t('connectors.oauth.resource')} mono>{consent.resource}</Detail>
        <Detail label={t('connectors.oauth.issuer')} mono>{consent.issuer}</Detail>
        <Detail label={t('connectors.oauth.authorizationOrigin')} mono>{consent.authorizationOrigin}</Detail>
      </>
    );
    primary = <Button variant="primary" size="md" disabled={busy} data-testid="app-request-approve" onClick={() => void act('approve', { consentId: consent.id })}>{t('connectors.oauth.approve')}</Button>;
  } else if (phase === 'sign_in' || phase === 'confirm' || phase === 'tools') {
    body = <p role="status" className={TEXT} data-testid="app-request-step">{t(phase === 'tools' ? 'appRequest.reading' : 'appRequest.browser', { app })}</p>;
  } else {
    const why = view.why && <p role="status" className="m-0 text-[13px] text-[var(--text-main)]" data-testid="app-request-why">{t(`appRequest.why.${view.why}`, { app, bot })}</p>;
    body = (
      <>
        {guide && !typo && why}
        {!guide && refused && why}
        {!refused && <p className={TEXT}>{t(view.noWorkers ? 'appRequest.whatAlone' : 'appRequest.what', { app, bot })} {t(view.signedIn && !guide ? 'appRequest.accountThere' : 'appRequest.account', { app, bot })}</p>}
        {view.app.ownClient && !view.app.guide && <p className={TEXT} data-testid="app-request-setup">{t('appRequest.setup', { app })}</p>}
        {!view.app.ownClient && !view.signedIn && view.app.broad && <p className={TEXT}>{t('appRequest.broad', { app, bot })}</p>}
        {view.app.guide && !guide && (
          <div className="flex flex-wrap items-center gap-2">
            <p className={TEXT} data-testid="app-request-client">{view.client?.from ? t('appRequest.clientFrom', { name: view.client.from }) : t('appRequest.clientPasted')}</p>
            <Button size="sm" variant="secondary" data-testid="app-request-other-values" onClick={() => setOtherValues(true)}>{t('appRequest.otherValues')}</Button>
          </div>
        )}
        {guide && !refused && <p className={TEXT} data-testid="app-request-setup">{t('appRequest.googleSetup', { app })}</p>}
        {guide && <GoogleClientGuide value={values} onChange={setValues} />}
        {view.kept && !refused && <p className={TEXT} data-testid="app-request-kept">{t('appRequest.kept', { app })}</p>}
        {typo && guide && <p role="status" className="m-0 text-[13px] text-[var(--text-main)]" data-testid="app-request-typo">{t('appRequest.why.bad_client')}</p>}
        {!guide && !refused && why}
        {view.app.guide && !refused && <p className="m-0 text-[12px] text-[var(--text-muted)]" data-testid="app-request-try">{t('appRequest.tryCall', { app })}</p>}
      </>
    );
    primary = toPage
      ? <Button variant="primary" size="md" data-testid="app-request-page" onClick={() => { onClose(); openConnectors(); }}>{t('appRequest.openPage')}</Button>
      : <Button variant="primary" size="md" disabled={busy || (guide && (!values.clientId.trim() || !values.clientSecret.trim()))} data-testid="app-request-connect" onClick={() => void connect()}>{t(view.why ? 'appRequest.again' : 'appRequest.connect')}</Button>;
  }
  const running = phase === 'sign_in' || phase === 'confirm' || phase === 'tools';
  return (
    <Dialog onClose={onClose} width={460} data-testid="app-request-dialog">
      <DialogHeader title={t('appRequest.title', { app, bot })} closeLabel={t('botSecret.close')} />
      <DialogBody>
        <div className="flex flex-col gap-3">
          {card.body && !refused && <Detail label={t('appRequest.why', { bot })}>{card.body}</Detail>}
          {body}
          {error && <p role="alert" className="m-0 text-[12px] text-[var(--accent-red)]">{error}</p>}
        </div>
      </DialogBody>
      <DialogFooter>
        {running
          ? <Button variant="ghost" size="md" disabled={busy} data-testid="app-request-cancel" onClick={() => void act('cancel')}>{t('appRequest.cancel')}</Button>
          : <Button variant="secondary" size="md" disabled={busy} data-testid="app-request-not-now-dialog" onClick={() => void act('decline')}>{t('appRequest.notNow')}</Button>}
        {view.why === 'review' && !running && <Button variant="secondary" size="md" disabled={busy} data-testid="app-request-again" onClick={() => void act('connect')}>{t('appRequest.again')}</Button>}
        {primary}
      </DialogFooter>
    </Dialog>
  );
}

export function AppRequestAnswers({ card, t }: { card: RoomCard; t: T }): React.ReactElement | null {
  const [open, setOpen] = useState(false);
  const { view, error, press } = useAppCard(card);
  const close = useCallback(() => setOpen(false), []);
  if (!view || view.phase === 'done') return error ? <p role="alert" className="m-0 mt-1.5 text-[12px] text-[var(--accent-red)]">{error}</p> : null;
  const running = view.phase === 'sign_in' || view.phase === 'confirm' || view.phase === 'tools';
  return (
    <div data-card-answers="app_request" className="mt-1.5 flex flex-wrap items-center gap-1.5">
      <Button size="sm" variant="primary" data-testid="app-request-open" onClick={() => setOpen(true)}>{t(view.phase === 'offer' ? 'appRequest.pick' : running ? 'appRequest.goOn' : 'appRequest.open')}</Button>
      <Button size="sm" variant="secondary" data-testid="app-request-not-now" onClick={() => void press('decline')}>{t('appRequest.notNow')}</Button>
      {error && !open && <p role="alert" className="m-0 w-full text-[12px] text-[var(--accent-red)]">{error}</p>}
      {open && <AppRequestDialog card={card} view={view} error={error} press={press} t={t} onClose={close} />}
    </div>
  );
}
