import type { ConnectorKeyRefusal } from './connectorCheck';
export const CONNECTOR_TERMINAL_IPC = 'connectors:terminal';
/** `reason`: the connection's keys or sign-in could not be used. */
export type ConnectorTerminalResult = { ok: true } | { ok: false; reason?: ConnectorKeyRefusal };
export interface ConnectorTerminalContext {
  workspaces: Array<{ id: string; name: string }>;
  panes: Array<{ id: string; name?: string; workspaceId: string; ptyIds: string[] }>;
}
