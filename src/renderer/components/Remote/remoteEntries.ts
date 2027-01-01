import type { WebDeviceSummary, WebTerminalInfo } from '../../../shared/web';
import { webIsExposed } from '../../../shared/web';
import type { RemoteHostPublic, RemoteHostStatus } from '../../../shared/remoteHosts';
import type { LanLinkPeerSummary } from '../../../shared/lanlink';
import type { Workspace } from '../../../shared/types';
import type { AgentSlug } from '../../../shared/events';
import { getWorkspaceLeafPanes } from '../../../shared/paneUtils';
import { activeAgentSlug, leafDisplayName } from '../../utils/paneNaming';
import { pcIconState } from '../PcRail/pcRailModel';

/**
 * One row of the Remote page: a device paired with this machine, a host this
 * machine connects to, or a LAN peer. Built only from data the app already
 * reads; anything it does not know stays null and is shown as "unknown".
 * Never carries a token, a secret or a full id — `shortId` is a 6-character
 * stub for telling same-named rows apart.
 */
export interface RemoteEntry {
  key: string;
  /** The full id, for row actions only. Never rendered. */
  id: string;
  kind: 'phone' | 'computer' | 'device' | 'host' | 'peer';
  name: string;
  shortId: string;
  /** Holding a live connection right now — the only case that earns a live dot. */
  live: boolean;
  status: 'online' | 'offline' | 'blocked' | 'unknown' | RemoteHostStatus;
  lastSeenAt: number | null;
  /**
   * What it has open right now, by name. Null when nothing reports it (a
   * daemon too old to say); [] when it is watching nothing this PC can name.
   */
  viewing: string[] | null;
  /** May it type? null when unknown; 'messages' for message-only peers. */
  access: 'input' | 'input-when-on' | 'view' | 'messages' | null;
  /** A device whose typing grant was never set (a record older than grants). */
  grantImplicit?: boolean;
  /** Near its end for lack of use: days not used, and days on which a use still saves it. */
  unused?: { days: number; daysLeft: number };
  /** Host rows: the address, scheme and host only (never a credential). */
  address?: string;
}

export function shortId(id: string): string {
  return id.replace(/[^a-z0-9]/gi, '').slice(0, 6).toLowerCase();
}

export interface RemoteSources {
  devices: WebDeviceSummary[] | null;
  info: WebTerminalInfo | null;
  hosts: RemoteHostPublic[] | null;
  /**
   * Each host's state from the PC rail feed (the same one the PC switcher
   * reads), and when that feed last answered. One source, so the page and
   * the switcher can never disagree about a host.
   */
  hostStatus: Record<string, RemoteHostStatus>;
  hostSeenAt: Record<string, number | null>;
  peers: LanLinkPeerSummary[] | null;
  /** Names of the remote workspaces this app has open, per host id. */
  openByHost: Record<string, string[]>;
  /** pty session id → "workspace / pane", for what a phone is viewing. */
  paneNameByPty?: Record<string, string>;
}

/**
 * Every local pane's "workspace / pane" name, keyed by the pty session id of
 * each of its surfaces (a daemon session id is the renderer's ptyId).
 */
export function paneNamesByPty(
  workspaces: readonly Workspace[],
  paneLabel?: Record<string, string>,
  surfaceAgent?: Record<string, { slug?: AgentSlug }>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const ws of workspaces) {
    for (const leaf of getWorkspaceLeafPanes(ws)) {
      const name = `${ws.name} / ${leafDisplayName(paneLabel, ws, leaf, activeAgentSlug(surfaceAgent, leaf))}`;
      for (const surface of leaf.surfaces) if (surface.ptyId) out[surface.ptyId] = name;
    }
  }
  return out;
}

/** How long a device that ended for lack of use keeps its row, with Pair again. */
export const ENDED_ROW_MS = 30 * 24 * 60 * 60_000;

/**
 * Devices that ended after 90 days without use, newest first. Not entries:
 * they are connected to nothing and count nowhere. A revoked one has no row.
 */
export function endedDevices(devices: readonly WebDeviceSummary[] | null, now: number): WebDeviceSummary[] {
  return (devices ?? [])
    .filter((d) => d.endedBy === 'unused' && d.revokedAt !== undefined && now - d.revokedAt < ENDED_ROW_MS)
    .sort((a, b) => (b.revokedAt as number) - (a.revokedAt as number));
}

export function buildRemoteEntries(src: RemoteSources): RemoteEntry[] {
  const serverInput = src.info?.allowInput === true;
  const devices: RemoteEntry[] = (src.devices ?? [])
    .filter((d) => !d.revokedAt)
    .map((d) => ({
      key: `device:${d.deviceId}`,
      id: d.deviceId,
      kind: d.kind === 'phone' ? 'phone' : d.kind === 'computer' ? 'computer' : 'device',
      name: d.name,
      shortId: shortId(d.deviceId),
      live: d.activeNow === true,
      status: d.activeNow ? 'online' : 'offline',
      lastSeenAt: d.lastSeenAt > 0 ? d.lastSeenAt : null,
      // Ids this PC cannot name (a pane closed since) are dropped; an older
      // daemon that does not report the field leaves it unknown.
      viewing: d.viewingSessions === undefined
        ? null
        : [...new Set(d.viewingSessions.map((id) => src.paneNameByPty?.[id]).filter((n): n is string => !!n))],
      access: !d.allowInput ? 'view' : serverInput ? 'input' : 'input-when-on',
      ...(d.inputGrantImplicit ? { grantImplicit: true } : {}),
      ...(d.unused ? { unused: d.unused } : {}),
    }));
  const hosts: RemoteEntry[] = (src.hosts ?? []).map((h) => {
    const raw = src.hostStatus[h.id] ?? 'reachable';
    const lastSeenAt = src.hostSeenAt[h.id] ?? null;
    // Not answered yet stays "unknown" (the switcher's "Not checked yet").
    const state = pcIconState({ status: raw, lastSeenAt });
    const status = state === 'unchecked' ? 'unknown' : raw;
    // An SSH host's stored origin (wmux-ssh://<id>) is no address: name its ssh destination.
    let address = h.ssh?.alias ?? h.origin;
    if (!h.ssh) try { address = new URL(h.origin).host; } catch { /* keep the stored origin */ }
    return {
      key: `host:${h.id}`,
      id: h.id,
      kind: 'host',
      name: h.label,
      shortId: shortId(h.id),
      // Answering right now (through its tunnel, for an SSH host): the dot matches the word.
      live: state === 'online',
      status,
      lastSeenAt,
      viewing: src.openByHost[h.id] ?? [],
      access: h.allowInput === undefined ? null : h.allowInput ? 'input' : 'view',
      address,
    };
  });
  const peers: RemoteEntry[] = (src.peers ?? []).map((p) => ({
    key: `peer:${p.peerUuid}`,
    id: p.peerUuid,
    kind: 'peer',
    name: p.peerName,
    shortId: shortId(p.peerUuid),
    live: false,
    status: p.burned ? 'blocked' : 'unknown',
    lastSeenAt: p.lastSeenAt > 0 ? p.lastSeenAt : null,
    viewing: null,
    // LanLink carries messages only; it cannot reach a pane.
    access: 'messages',
  }));
  const byRecent = (a: RemoteEntry, b: RemoteEntry) =>
    Number(b.live) - Number(a.live) || (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0);
  return [...devices.sort(byRecent), ...hosts.sort(byRecent), ...peers.sort(byRecent)];
}

export type ServerReach = 'off' | 'local' | 'lan' | 'tailscale' | 'unknown';

export function serverReach(info: WebTerminalInfo | null): ServerReach {
  if (!info) return 'unknown';
  // A daemon that did not answer reports `{ running: false, error }`.
  if (!info.running) return info.error ? 'unknown' : 'off';
  if (info.tailscale) return 'tailscale';
  return webIsExposed(info) ? 'lan' : 'local';
}
