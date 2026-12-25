// ─── The connections the agent of a pane was given ─────────────────────────
//
// By the owner (Connectors, a terminal) or as a bot's worker, with a sign-in or a
// key. A message to that agent could have it look things up there, so a pane is
// handed for typing only to a bot that has every one of them itself. For the
// pane's whole life, also once the agent's access is over: it still knows what it
// read. Memory only.

import type { Connector } from '../../shared/botConnector';
import { CONNECTOR_SERVICES } from '../../shared/connectorServices';
import { getConnectorStore } from '../factory/connectorStore';

const panes = new Map<string, Map<string, string>>();

export function noteAppPane(ptyId: string, connections: readonly Pick<Connector, 'id' | 'name' | 'remote'>[]): void {
  const at = panes.get(ptyId) ?? new Map<string, string>();
  for (const c of connections) at.set(c.id, CONNECTOR_SERVICES.find((s) => s.url === c.remote?.url)?.name ?? c.name);
  if (at.size > 0) panes.set(ptyId, at);
}

/** Those of them the bot does not have now, by name. */
export function appsNotOf(ptyId: string, botId: string): string[] {
  const at = panes.get(ptyId);
  if (!at) return [];
  const has = new Set((getConnectorStore()?.forBot(botId) ?? []).map((c) => c.id));
  return [...at].filter(([id]) => !has.has(id)).map(([, name]) => name);
}

/** Test-only. */
export function __resetAppPanesForTesting(): void { panes.clear(); }
