// Preload for the bar above a bot's page (main/browser-session/BotPageWindow.ts):
// what it shows, and the three things a person can press. The bot's page below
// it is a view of its own and has no preload. Main refuses these channels from
// any other sender.
import { contextBridge, ipcRenderer } from 'electron';
import { BOT_BAR_IPC, type BotBarAct, type BotBarState } from '../shared/botPages';

const botPageAPI = {
  ready: (): void => ipcRenderer.send(BOT_BAR_IPC.ready),
  /** Done and Cancel name the request they answer: the one the bar showed. */
  act: (what: BotBarAct, requestId?: string): void => ipcRenderer.send(BOT_BAR_IPC.act, what, requestId),
  onState: (callback: (state: BotBarState) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, state: BotBarState) => callback(state);
    ipcRenderer.on(BOT_BAR_IPC.state, listener);
    return () => { ipcRenderer.removeListener(BOT_BAR_IPC.state, listener); };
  },
};

contextBridge.exposeInMainWorld('botPageAPI', botPageAPI);

export type BotPageAPI = typeof botPageAPI;
