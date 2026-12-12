import { ipcMain } from 'electron';
import { IPC } from '../../../shared/constants';
import { readPaneCloseSettings, writePaneCloseSettings, type PaneCloseSettings } from '../../../shared/paneCloseSettings';
import { wrapHandler } from '../wrapHandler';
import { createNativePaneStop, type NativePaneStop } from '../../../daemon/nativePaneStop';

/** The slice of DaemonClient the push uses. */
export interface PaneCloseDaemon {
  rpc(method: 'daemon.paneClose.set', params: Record<string, unknown>): Promise<unknown>;
}

/** Tells the daemon the saved "Keep background processes when a pane closes":
 *  on each change and at every connect (main/index.ts), so every close it is
 *  told about, the app's or a phone's, follows it. An older daemon has no such
 *  method; it keeps its own behaviour. */
export function pushPaneCloseSetting(client: PaneCloseDaemon, settings: PaneCloseSettings = readPaneCloseSettings()): Promise<void> {
  return client.rpc('daemon.paneClose.set', { keepBackgroundProcesses: settings.keepBackgroundProcesses }).then(() => undefined, () => undefined);
}

/** With no daemon (its disconnect), panes run in this process: on Windows its
 *  own terminal core stops them (nativePaneStop.ts), so it gets the setting. */
function localPaneStop(): NativePaneStop {
  return createNativePaneStop({ log: (level, message) => (level === 'warn' ? console.warn : console.log)(message) });
}

export function registerPaneCloseHandlers(daemonClient?: PaneCloseDaemon, local: () => Pick<NativePaneStop, 'setKeep' | 'disarm'> = localPaneStop): () => void {
  const localStop = daemonClient ? null : local();
  localStop?.setKeep(readPaneCloseSettings().keepBackgroundProcesses);
  ipcMain.removeHandler(IPC.PANE_CLOSE_SETTINGS_GET);
  ipcMain.removeHandler(IPC.PANE_CLOSE_SETTINGS_SET);
  ipcMain.handle(IPC.PANE_CLOSE_SETTINGS_GET, wrapHandler(IPC.PANE_CLOSE_SETTINGS_GET, async () => readPaneCloseSettings()));
  ipcMain.handle(IPC.PANE_CLOSE_SETTINGS_SET, wrapHandler(IPC.PANE_CLOSE_SETTINGS_SET, async (_event, settings: PaneCloseSettings) => {
    writePaneCloseSettings(settings);
    const saved = readPaneCloseSettings();
    if (daemonClient) await pushPaneCloseSetting(daemonClient, saved);
    localStop?.setKeep(saved.keepBackgroundProcesses);
    return saved;
  }));
  return () => {
    ipcMain.removeHandler(IPC.PANE_CLOSE_SETTINGS_GET);
    ipcMain.removeHandler(IPC.PANE_CLOSE_SETTINGS_SET);
  };
}
