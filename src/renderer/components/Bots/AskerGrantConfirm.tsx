// Adapted from stablyai/orca@0d01757c8 (src/shared/bots/bot-access-reach.ts, src/shared/bots/bot-access-copy.ts), MIT
//
// ─── The confirm Allow… shows before someone may ask a bot ─────────────────
//
// Letting a person wake a bot with their issues and PRs gives their words a
// turn of that bot. The confirm says what such a turn can do, one row each
// (shared/botReach.ts askerGrantConfirm), then, where its workers could be
// given keys, what the owner could narrow. Words only, no colour: the tier
// is said, never painted. The counts are read when it opens and again when
// Allow is pressed; if they changed meanwhile the confirm shows the new rows
// and asks again.
import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import Dialog, { DialogBody, DialogFooter, DialogHeader } from '../ui/Dialog';
import Button from '../ui/Button';
import { isSignInService } from '../../../shared/connectorServices';
import {
  askerGrantAdvice,
  askerGrantConfirm,
  askerGrantRowCopy,
  type AskerGrantFacts,
} from '../../../shared/botReach';
import { getBotSecretPort, type BotSecretPort } from '../Room/botSecrets';
import { getBotConnectorPort, type BotConnectorPort } from '../Room/botConnectors';
import { profileConnections } from './BotConnections';

type T = (key: string, vars?: Record<string, string | number>) => string;

/** The confirm's counts for one bot, read now from main. */
export async function readAskerGrantCounts(
  botId: string,
  ports: { secrets?: BotSecretPort; connectors?: BotConnectorPort } = {},
): Promise<Pick<AskerGrantFacts, 'storedKeys' | 'keyConnections'>> {
  const secrets = ports.secrets ?? getBotSecretPort();
  const connectors = ports.connectors ?? getBotConnectorPort();
  const [keys, lib] = await Promise.all([
    secrets.available ? secrets.list().catch(() => null) : Promise.resolve(null),
    connectors.available ? connectors.list().catch(() => null) : Promise.resolve(null),
  ]);
  // A build without keys or connections has none to give. A read that
  // failed is not none: it throws, and the confirm takes no Allow.
  if (secrets.available && !(keys && keys.ok)) throw new Error('stored keys could not be read');
  if (connectors.available && !(lib && lib.ok)) throw new Error('connections could not be read');
  const storedKeys = keys && keys.ok ? keys.secrets.filter((s) => (!s.bots || s.bots.includes(botId)) && (s.endsAt === undefined || Date.now() < s.endsAt)).length : 0;
  const keyConnections = lib && lib.ok
    ? profileConnections(lib.connectors, botId).filter(({ c, on }) => on && c.secrets.length > 0 && !isSignInService(c)).length
    : 0;
  return { storedKeys, keyConnections };
}

type Counts = Pick<AskerGrantFacts, 'storedKeys' | 'keyConnections'>;

export function AskerGrantConfirm({ t, botId, botName, facts, refused, busy, onConfirm, onCancel, onOpenSettings, readCounts = readAskerGrantCounts }: {
  t: T;
  botId: string;
  botName: string;
  /** Everything but the counts this reads itself. */
  facts: Omit<AskerGrantFacts, 'storedKeys' | 'keyConnections'>;
  /** Why the last Allow was refused (the dialog stays open). */
  refused?: string | null;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  /** Open the bot's settings (offered with the advice). */
  onOpenSettings?: () => void;
  readCounts?: (botId: string) => Promise<Counts>;
}): ReactElement {
  const [counts, setCounts] = useState<Counts | null>(null);
  const [failed, setFailed] = useState(false);
  const [changed, setChanged] = useState(false);
  const [checking, setChecking] = useState(false);
  // Closed while Allow was reading the counts again: it grants nothing.
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    readCounts(botId).then((c) => { if (live.current) setCounts(c); }, () => { if (live.current) setFailed(true); });
    return () => { live.current = false; };
  }, [botId, readCounts]);
  const all: AskerGrantFacts | null = counts ? { ...facts, ...counts } : null;
  const view = all ? askerGrantConfirm(all) : null;
  const fixes = all && view?.tier === 'high' ? askerGrantAdvice(all) : [];
  // Focus lands on Cancel: a stray Enter lets no one in.
  const cancelRef = useRef<HTMLButtonElement>(null);
  const allow = async () => {
    if (!counts || checking) return;
    setChecking(true);
    // Read again: a key or a connection added since it opened asks again.
    let now: Counts;
    try {
      now = await readCounts(botId);
    } catch {
      if (live.current) { setFailed(true); setChecking(false); }
      return;
    }
    if (!live.current) return;
    setChecking(false);
    if (now.storedKeys !== counts.storedKeys || now.keyConnections !== counts.keyConnections) {
      setCounts(now);
      setChanged(true);
      return;
    }
    onConfirm();
  };
  return (
    <Dialog role="alertdialog" width={480} onClose={onCancel} initialFocusRef={cancelRef} data-testid="asker-grant-confirm">
      <DialogHeader
        title={t('botReach.asker.title', { identity: facts.identity, bot: botName })}
        description={view ? t(view.tier === 'high' ? 'botReach.asker.tierHigh' : 'botReach.asker.tierMedium') : undefined}
      />
      <DialogBody>
        <div className="flex flex-col gap-3">
          {view && (
            <ul className="m-0 list-none rounded-[12px] border border-[var(--line)] p-0" data-testid="asker-grant-rows" data-asker-tier={view.tier}>
              {view.rows.map((row, i) => {
                const { id, values } = askerGrantRowCopy(row);
                return (
                  <li key={row.kind} data-asker-row={row.kind} className={`px-3 py-2 text-[13px] leading-snug text-[var(--text-main)] ${i > 0 ? 'border-t border-[var(--line)]' : ''}`}>
                    {t(`botReach.asker.${id}`, { ...values, ...(typeof values.repo === 'string' ? { repo: values.repo.replace(/^github\.com\//, '') } : {}), bot: botName })}
                  </li>
                );
              })}
            </ul>
          )}
          {failed && <p role="alert" data-testid="asker-grant-unreadable" className="m-0 text-[12px] text-[var(--text-sub)]">{t('botReach.asker.unreadable')}</p>}
          {changed && <p role="status" data-testid="asker-grant-changed" className="m-0 text-[12px] text-[var(--text-sub)]">{t('botReach.asker.changed')}</p>}
          {refused && <p role="alert" data-testid="asker-grant-refused" className="m-0 text-[12px] text-[var(--text-sub)]">{refused}</p>}
          {fixes.length > 0 && (
            <div className="flex flex-col gap-1" data-testid="asker-grant-advice">
              <span className="text-[13px] font-medium text-[var(--text-main)]">{t('botReach.asker.adviceHeading')}</span>
              <ul className="m-0 list-disc pl-5 text-[12px] leading-snug text-[var(--text-sub)]">
                {fixes.map((fix) => <li key={fix} data-fix={fix}>{t(fix === 'remove-keys' ? 'botReach.asker.fixRemoveKeys' : 'botReach.asker.fixUntickConnections', { bot: botName })}</li>)}
              </ul>
            </div>
          )}
        </div>
      </DialogBody>
      <DialogFooter>
        {fixes.length > 0 && onOpenSettings && (
          <Button size="md" variant="ghost" data-testid="asker-grant-settings" onClick={onOpenSettings}>{t('botReach.asker.openSettings')}</Button>
        )}
        <Button ref={cancelRef} size="md" variant="secondary" data-testid="asker-grant-cancel" onClick={onCancel}>{t('botReach.cancel')}</Button>
        <Button size="md" variant="primary" data-testid="asker-grant-allow" disabled={!view || failed || checking || busy} onClick={() => void allow()}>{t('botReach.asker.allow')}</Button>
      </DialogFooter>
    </Dialog>
  );
}
