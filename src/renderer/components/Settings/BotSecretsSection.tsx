// ─── Settings › Bots: keys, and the bot the phone talks to ─────────────────
//
// Keys: the secrets bots asked for — the name, which bot's worker used it
// last and when, Enter again (the same dialog a request opens, or the
// connection it is of), Delete (asked in place). Never a value: main sends names
// and use only (Room/botSecrets.ts). Re-read on every bot event (main pushes
// `secrets-changed` there). Lock all keys: a switch over every key and
// connection sign-in; while it is on, how many running workers already hold
// a key, and Stop them.
//
// The phone's bot: a pin (factory settings `phoneBotId`), or Automatic —
// the oldest Coordinator, else the HQ room's first bot (main/factory/
// phoneBot.ts).
import { useCallback, useEffect, useState } from 'react';
import { SettingRow, SettingsSection, SettingNote } from './SettingsLayout';
import Button from '../ui/Button';
import Switch from '../ui/Switch';
import Select from '../ui/Select';
import { InlineConfirm } from '../Bots/InlineConfirm';
import { useFactoryBots } from '../Room/useFactoryBots';
import { getFactoryBotPort } from '../Room/factoryPorts';
import { formatCardTime } from '../Room/roomFormat';
import { getBotConnectorPort, useBotConnectors, type BotConnectorPort } from '../Room/botConnectors';
import { getBotSecretPort, type BotSecretPort, type SecretRow } from '../Room/botSecrets';
import { Detail, KeyDialog, secretErrorText } from '../Room/OwnerRequestAnswers';
import type { ConnectorView } from '../../../shared/botConnector';
import { ConnectionDialog } from './ConnectionDialog';
import type { KeysLock } from '../../../shared/botSecret';

type T = (key: string, vars?: Record<string, string | number>) => string;

export function PhoneBotSelect({ t, value, disabled, onChange }: {
  t: T;
  value: string | undefined;
  disabled: boolean;
  onChange: (botId: string | null) => void;
}): React.ReactElement {
  const bots = useFactoryBots(null);
  return (
    <Select
      disabled={disabled}
      data-testid="factory-phone-bot"
      aria-label={t('settings.factory.phoneBot')}
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value || null)}
    >
      <option value="">{t('settings.factory.phoneBotAuto')}</option>
      {bots.map((row) => <option key={row.bot.id} value={row.bot.id}>{row.bot.name}</option>)}
    </Select>
  );
}

export function BotSecretsSection({ t, port = getBotSecretPort(), connectorPort = getBotConnectorPort(), now }: { t: T; port?: BotSecretPort; connectorPort?: BotConnectorPort; now?: number }): React.ReactElement | null {
  const bots = useFactoryBots(null);
  const { connectors } = useBotConnectors(connectorPort);
  // The key entered again, and the connection it is of, as they were when it
  // was opened. One that closes late does not close another opened since.
  const [again, setAgain] = useState<{ row: SecretRow; connection?: ConnectorView } | null>(null);
  const closeAgain = () => setAgain((cur) => (cur === again ? null : cur));
  const [rows, setRows] = useState<SecretRow[]>([]);
  const [cannotStore, setCannotStore] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [locked, setLocked] = useState<KeysLock | null>(null);
  // Whether the lock is on is not known before the first read.
  const [known, setKnown] = useState(false);
  const [unread, setUnread] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopped, setStopped] = useState<string | null>(null);

  const load = useCallback(() => {
    if (!port.available) return;
    port.list().then((r) => {
      setUnread(!r?.ok);
      if (!r?.ok) return;
      setRows(r.secrets);
      setLocked(r.locked ?? null);
      setKnown(true);
      // Never left asking behind a row that went away.
      if (!r.locked?.holders) setStopping(false);
      setCannotStore(r.cannotStore ? (r.cannotStore.code === 'basic_text' ? t('botSecret.noKeyring') : r.cannotStore.code === 'rules_unreadable' ? t('settings.factory.keysRulesUnreadable') : r.cannotStore.code === 'store_unreadable' ? r.cannotStore.message : t('botSecret.noEncryption')) : null);
    }, () => setUnread(true));
  }, [port, t]);

  useEffect(() => {
    load();
    return getFactoryBotPort().subscribe(load);
  }, [load]);

  if (!port.available) return null;
  const botName = (id: string): string => bots.find((b) => b.bot.id === id)?.bot.name || t('botSecret.unknownBot');

  const connectionOf = (row: SecretRow): ConnectorView | undefined => connectors.find((c) => c.secrets.some((s) => s.secret === row.name));
  const used = (row: SecretRow): string => (row.lastUsed
    ? t('settings.factory.keyUsed', { bot: botName(row.lastUsed.botId), when: formatCardTime(row.lastUsed.at, now) })
    : t('settings.factory.keyNeverUsed'));
  const forBots = (row: SecretRow): string | null => (!row.bots ? null
    : row.bots.length > 0 ? t('settings.factory.keyBots', { bots: row.bots.map(botName).join(', ') }) : t('settings.factory.keyNoBots'));
  const store = async (name: string, value: string): Promise<string | null> => {
    const r = await port.set({ name, value });
    load();
    return r.ok ? null : secretErrorText(r, t);
  };

  const remove = async (name: string) => {
    setBusy(true);
    try {
      await port.delete(name);
    } finally {
      setBusy(false);
      setConfirming(null);
      load();
    }
  };

  const lock = async (on: boolean) => {
    setBusy(true);
    setStopped(null);
    setStopping(false);
    try {
      const r = await port.lock(on);
      setFailed(r.ok ? null : r.message);
    } catch (err) {
      setFailed(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      load();
    }
  };

  const stopHolders = async () => {
    setBusy(true);
    try {
      const r = await port.stopHolders();
      setFailed(r.ok ? null : r.message);
      setStopped(r.ok ? t(r.left > 0 ? 'settings.factory.keysStoppedSome' : 'settings.factory.keysStopped', { stopped: r.stopped, left: r.left }) : null);
    } catch (err) {
      setFailed(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setStopping(false);
      load();
    }
  };

  const setRule = async (req: Parameters<BotSecretPort['rule']>[0]) => {
    setBusy(true);
    try {
      const r = await port.rule(req);
      setFailed(r.ok ? null : r.message);
    } catch (err) {
      setFailed(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      load();
    }
  };

  return (
    <SettingsSection id="factorykeys" title={t('settings.factory.keys')} description={t('settings.factory.keysDesc')} data-testid="factory-keys">
      {cannotStore && <SettingNote tone="warning">{cannotStore}</SettingNote>}
      {failed && <SettingNote tone="warning">{failed}</SettingNote>}
      <SettingRow label={t('settings.factory.keysLock')} description={t('settings.factory.keysLockDesc')}>
        <Switch checked={!!locked} disabled={busy || !known} onCheckedChange={(on) => void lock(on)} aria-label={t('settings.factory.keysLock')} data-testid="factory-keys-lock" />
      </SettingRow>
      {!known && unread && <SettingNote tone="warning">{t('settings.factory.keysLockUnread')}</SettingNote>}
      <SettingNote>{t('settings.factory.keysLockScope')}</SettingNote>
      {locked && !locked.saved && <SettingNote tone="warning">{t('settings.factory.keysLockUnsaved')}</SettingNote>}
      {locked && locked.holders > 0 && (
        <div className="settings-row flex flex-wrap items-center gap-2" data-testid="factory-keys-holders">
          <span className="min-w-0 flex-1 text-[12px] text-[var(--text-sub)]">{t('settings.factory.keysHeld', { count: locked.holders })}</span>
          {stopping ? (
            <InlineConfirm
              text={t('settings.factory.keysStopConfirm')}
              confirmLabel={t('settings.factory.keysStop')}
              cancelLabel={t('botSecret.cancel')}
              busy={busy}
              onConfirm={() => void stopHolders()}
              onCancel={() => setStopping(false)}
              testId="factory-keys-stop"
            />
          ) : (
            <Button size="sm" variant="destructive" disabled={busy} data-testid="factory-keys-stop" onClick={() => setStopping(true)}>{t('settings.factory.keysStop')}</Button>
          )}
        </div>
      )}
      {stopped && <SettingNote role="status" data-testid="factory-keys-stopped">{stopped}</SettingNote>}
      {rows.length === 0 && <SettingNote>{t('settings.factory.keysEmpty')}</SettingNote>}
      {rows.length > 0 && <SettingNote>{t('settings.factory.keyAskNote')}</SettingNote>}
      {rows.map((row) => (
        <div key={row.name} className="settings-row" data-factory-key={row.name}>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="font-mono text-[13px] text-[var(--text-main)]">{row.name}</span>
              <span className="text-[11px] text-[var(--text-sub)]">
                {row.connections && row.connections.length > 0 && `${t('settings.factory.keyConnection', { names: row.connections.join(', ') })} · `}
                {!row.usable
                  ? t('settings.factory.keyUnusable')
                  : used(row)}
              </span>
              {row.cut && <span className="text-[11px] text-[var(--text-sub)]" data-testid={`factory-key-cut-${row.name}`}>{t('botSecret.keyCut')}</span>}
              {row.bots && (
                <span className="text-[11px] text-[var(--text-sub)]" data-testid={`factory-key-bots-${row.name}`}>
                  {forBots(row)}
                </span>
              )}
            </div>
            {row.bots && confirming !== row.name && (
              <Button size="sm" variant="secondary" disabled={busy} data-testid={`factory-key-open-${row.name}`} aria-label={t('settings.factory.keyOpenNamed', { name: row.name })} onClick={() => void setRule({ name: row.name, bots: null })}>
                {t('settings.factory.keyOpen')}
              </Button>
            )}
            {confirming !== row.name && (row.connectorId === undefined || connectionOf(row)) && (
              <Button size="sm" variant="secondary" disabled={busy} data-testid={`factory-key-again-${row.name}`} aria-label={t('settings.factory.keyAgainNamed', { name: row.name })} onClick={() => setAgain({ row, connection: connectionOf(row) })}>
                {t('settings.factory.keyAgain')}
              </Button>
            )}
            {confirming === row.name ? (
              <InlineConfirm
                text={t('settings.factory.keyDeleteConfirm', { name: row.name })}
                confirmLabel={t('settings.factory.keyDelete')}
                cancelLabel={t('botSecret.cancel')}
                busy={busy}
                onConfirm={() => void remove(row.name)}
                onCancel={() => setConfirming(null)}
                testId={`factory-key-${row.name}`}
              />
            ) : (
              <Button size="sm" variant="destructive" data-testid={`factory-key-delete-${row.name}`} aria-label={t('settings.factory.keyDeleteNamed', { name: row.name })} onClick={() => setConfirming(row.name)}>
                {t('settings.factory.keyDelete')}
              </Button>
            )}
          </div>
          <label className="mt-1.5 flex items-center gap-2 text-[12px] text-[var(--text-sub)]">
            <Switch checked={!!row.ask} disabled={busy} onCheckedChange={(on) => void setRule({ name: row.name, ask: on })} aria-label={t('settings.factory.keyAskNamed', { name: row.name })} data-testid={`factory-key-ask-${row.name}`} />
            <span>{t('settings.factory.keyAsk')}</span>
          </label>
        </div>
      ))}
      {again && (again.connection
        ? <ConnectionDialog t={t} bots={bots} editing={again.connection} replaceKey={again.row.name} onClose={() => { closeAgain(); load(); }} port={connectorPort} />
        : (
          <KeyDialog title={t('settings.factory.keyAgainTitle')} description={t('settings.factory.keyAgainDesc')} t={t} save={(value) => store(again.row.name, value)} onClose={closeAgain}>
            {again.row.label && <Detail label={t('botSecret.what')}>{again.row.label}</Detail>}
            <Detail label={t('settings.factory.keyUse')}>{[used(again.row), forBots(again.row)].filter(Boolean).join('\n')}</Detail>
            <Detail label={t('botSecret.envName')} mono>{again.row.name}</Detail>
          </KeyDialog>
        ))}
    </SettingsSection>
  );
}
