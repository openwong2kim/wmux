import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertNotLiveWmuxDataDir, dataSuffix } from './constants';
import { writeJsonAtomic } from './settingsFile';
import { stripBom } from './stripBom';

// Settings → Terminal → "Keep background processes when a pane closes". Its own
// file, as labs.json: the daemon reads it when it starts, so a close from the
// web or a phone follows it before the app connects, and the app pushes each
// change (`daemon.paneClose.set`) and again at every connect.

export interface PaneCloseSettings {
  /** Off (the default): a pane close stops the processes the pane started. */
  keepBackgroundProcesses: boolean;
}

function dataDir(): string {
  assertNotLiveWmuxDataDir(os.homedir());
  return path.join(os.homedir(), `.wmux${dataSuffix()}`);
}

export function paneCloseSettingsPath(): string {
  return path.join(dataDir(), 'pane-close.json');
}

export function readPaneCloseSettings(file?: string): PaneCloseSettings {
  try {
    const saved = JSON.parse(stripBom(fs.readFileSync(file ?? paneCloseSettingsPath(), 'utf8')));
    return { keepBackgroundProcesses: saved?.keepBackgroundProcesses === true };
  } catch {
    return { keepBackgroundProcesses: false };
  }
}

export function writePaneCloseSettings(settings: PaneCloseSettings, file = paneCloseSettingsPath()): void {
  if (typeof settings?.keepBackgroundProcesses !== 'boolean') throw new Error('Invalid pane close settings');
  writeJsonAtomic(file, { keepBackgroundProcesses: settings.keepBackgroundProcesses });
}
