import { useEffect, useState } from 'react';
import { useT } from '../../hooks/useT';
import SegmentedControl from '../ui/SegmentedControl';
import { SettingNote, SettingRow } from './SettingsLayout';
import type { BrokerSetting, BrokerSettingPayload } from '../../../shared/mcpBroker';

/** How often an open row reads the payload again while the broker could still stop. */
export const BROKER_ROW_REFRESH_MS = 15_000;

interface BrokerSettingApi {
  brokerSetting?: () => Promise<BrokerSettingPayload>;
  setBrokerSetting?: (setting: BrokerSetting) => Promise<BrokerSettingPayload>;
}

/**
 * Settings › Claude Code › MCP servers: the shared MCP process (broker).
 * Default follows the platform, On and Off decide it; WMUX_MCP_BROKER in the
 * app's environment still wins and the row says so. A change applies from the
 * next wmux start, and the row says that too while the two differ. Where no
 * agent can connect to the process, it says only that: On changes nothing.
 */
export function BrokerSettingRow({ api }: { api?: BrokerSettingApi }) {
  const t = useT();
  const [state, setState] = useState<BrokerSettingPayload | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void api?.brokerSetting?.().then(
      (s) => { if (live) setState(s); },
      () => { if (live) setLoadFailed(true); },
    );
    return () => { live = false; };
  }, [api]);

  // The broker can stop after the row loaded (its self-check gives up about a
  // minute after start, or its pipe turns out held elsewhere), so re-read
  // while it runs and has not stopped.
  const mayStop = !!state && state.running.on && state.hostsSessions && !state.peerUnavailable && !state.pathOccupied;
  useEffect(() => {
    if (!mayStop || !api?.brokerSetting) return;
    let live = true;
    const timer = setInterval(() => {
      void api.brokerSetting?.().then((s) => { if (live) setState(s); }, () => undefined);
    }, BROKER_ROW_REFRESH_MS);
    return () => { live = false; clearInterval(timer); };
  }, [api, mayStop]);

  if (!api?.brokerSetting || !api.setBrokerSetting) return null;
  if (!state) {
    return loadFailed ? (
      <SettingRow id="mcpbroker" label={t('settings.mcpBroker')} description={t('settings.mcpBrokerUnavailable')} data-testid="settings-mcp-broker" />
    ) : null;
  }

  const change = async (setting: BrokerSetting) => {
    setError(null);
    try {
      setState(await api.setBrokerSetting!(setting));
    } catch {
      setError(t('settings.mcpBrokerSaveFailed'));
    }
  };

  const options: { value: BrokerSetting; label: string }[] = [
    { value: 'default', label: t(state.platformDefaultOn ? 'settings.mcpBrokerDefaultOn' : 'settings.mcpBrokerDefaultOff') },
    { value: 'on', label: t('settings.mcpBrokerOn') },
    { value: 'off', label: t('settings.mcpBrokerOff') },
  ];

  return (
    <>
      <SettingRow id="mcpbroker" label={t('settings.mcpBroker')} description={t('settings.mcpBrokerDesc')} data-testid="settings-mcp-broker">
        <SegmentedControl value={state.saved} options={options} onValueChange={(v) => void change(v)} ariaLabel={t('settings.mcpBroker')} />
      </SettingRow>
      {state.peerUnavailable && (
        <SettingNote tone="warning" data-testid="settings-mcp-broker-peer">{t('settings.mcpBrokerPeerUnavailable')}</SettingNote>
      )}
      {state.pathOccupied && (
        <SettingNote tone="warning" data-testid="settings-mcp-broker-occupied">{t('settings.mcpBrokerPathOccupied')}</SettingNote>
      )}
      {state.hostsSessions === false ? (
        <SettingNote data-testid="settings-mcp-broker-unreachable">{t('settings.mcpBrokerUnreachable')}</SettingNote>
      ) : state.env !== 'unset' ? (
        <SettingNote data-testid="settings-mcp-broker-env">
          {/* The value as set: false, off or no decide just as 0 does. An app
              that sends no value set 0 or 1. */}
          {t(state.env === 'on' ? 'settings.mcpBrokerEnvOn' : 'settings.mcpBrokerEnvOff', { value: state.envValue ?? (state.env === 'on' ? '1' : '0') })}
        </SettingNote>
      ) : state.next.on !== state.running.on ? (
        <SettingNote data-testid="settings-mcp-broker-restart">
          {t(state.next.on ? 'settings.mcpBrokerRestartOn' : 'settings.mcpBrokerRestartOff')}
        </SettingNote>
      ) : null}
      {/* With WMUX_MCP_BROKER set the default does not apply, so the file note would be wrong. */}
      {state.problem && state.env === 'unset' && <SettingNote tone="warning">{t('settings.mcpBrokerFileProblem')}</SettingNote>}
      {error && <SettingNote tone="danger" role="alert">{error}</SettingNote>}
    </>
  );
}
