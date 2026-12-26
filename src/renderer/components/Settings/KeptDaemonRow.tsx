import { useCallback, useEffect, useRef, useState } from 'react';
import { useT } from '../../hooks/useT';
import Button from '../ui/Button';
import Dialog, { DialogFooter, DialogHeader } from '../ui/Dialog';
import { SettingRow } from './SettingsLayout';

/** Shown only while the app is attached to an older daemon that an update kept
 *  for its running panes: which version it is, and a restart that moves the panes off it or, where that fails, ends them. */
export function KeptDaemonRow() {
  const t = useT();
  const [version, setVersion] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const generation = useRef(0);
  const cancelRef = useRef<HTMLButtonElement>(null);

  const refresh = useCallback(async () => {
    const request = ++generation.current;
    const kept = await window.electronAPI.daemon?.keptOlder?.().catch(() => null);
    if (request === generation.current) setVersion(kept?.version ?? null);
  }, []);
  useEffect(() => {
    void refresh();
    const off = window.electronAPI.daemon?.onConnected?.(() => void refresh());
    // No daemon, nothing to restart: the row comes back if the kept one does.
    const offGone = window.electronAPI.daemon?.onDisconnected?.(() => { generation.current++; setVersion(null); setConfirming(false); });
    return () => { generation.current++; off?.(); offGone?.(); };
  }, [refresh]);

  if (version === null) return null;
  const restart = () => {
    setConfirming(false);
    // The row goes once the new daemon has connected (onConnected above).
    void window.electronAPI.daemon.restartKept().then((started) => { if (!started) void refresh(); }, () => undefined);
  };
  return <>
    <SettingRow id="kept-daemon" label={t('settings.keptDaemon')} description={t('settings.keptDaemonDesc', { version })}>
      <Button variant="secondary" onClick={() => setConfirming(true)} data-kept-daemon-restart>
        {t('settings.keptDaemonRestart')}
      </Button>
    </SettingRow>
    {confirming && (
      <Dialog onClose={() => setConfirming(false)} width={400} initialFocusRef={cancelRef} closeOnBackdrop role="alertdialog" data-testid="kept-daemon-confirm">
        <DialogHeader title={t('settings.keptDaemonConfirmTitle')} description={t('settings.keptDaemonConfirmBody')} />
        <DialogFooter>
          <Button ref={cancelRef} variant="secondary" size="sm" onClick={() => setConfirming(false)}>{t('common.cancel')}</Button>
          <Button variant="primary" size="sm" onClick={restart} data-kept-daemon-confirm>{t('settings.keptDaemonConfirm')}</Button>
        </DialogFooter>
      </Dialog>
    )}
  </>;
}
