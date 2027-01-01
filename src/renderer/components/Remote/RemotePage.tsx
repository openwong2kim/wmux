import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../../stores';
import { useT } from '../../hooks/useT';
import Button from '../ui/Button';
import Dialog, { DialogBody, DialogFooter, DialogHeader } from '../ui/Dialog';
import WebToggle, { webPairUrl } from '../StatusBar/WebToggle';
import { grantFailureMessage, revokeFailureMessage } from '../StatusBar/PairedDevicesModal';
import { A2aExposureChecklist } from '../Settings/A2aExposureChecklist';
import { IconChevron, IconComputer, IconCopy, IconElbow, IconMessage, IconPhone, IconPlus, IconServer } from '../icons';
import { FOCUS_RING } from '../focusRing';
import { timeAgo } from '../../utils/timeAgo';
import type { WebDeviceSummary, WebTerminalInfo } from '../../../shared/web';
import type { RemoteHostPublic, RemoteHostStatus, RemoteWorkspaceSummary } from '../../../shared/remoteHosts';
import { remoteAttachmentKey } from '../../../shared/remoteHosts';
import type { LanLinkPeerSummary } from '../../../shared/lanlink';
import type { A2aExposureV1, A2aLinkOfferRecordV1, A2aLinkRecordV1 } from '../../../shared/a2aRemote';
import type { Workspace } from '../../../shared/types';
import { getWorkspaceLeafPanes } from '../../../shared/paneUtils';
import type { A2aRemoteHostStatus, A2aRemoteStatus } from '../../../shared/rpc';
import { buildRemoteEntries, endedDevices, paneNamesByPty, serverReach, type RemoteEntry, type ServerReach } from './remoteEntries';
import { selectRemoteInbox } from '../../stores/selectors/remoteInbox';
import { offerWaitsOnYou, selectRemoteNeedsYou } from '../../stores/slices/a2aRemoteSlice';
import { refreshA2aRemote } from '../../hooks/useA2aRemoteBridge';
import { buildPaneSnapshot } from '../../hooks/useA2aRemoteSnapshot';
import { A2aLinkRequestRow, A2aLinkRow, A2aOfferRow, A2aShareRow, type LocalNames } from './A2aLinksPanel';
import { A2aHeldRow, A2aIdentityRow } from './A2aDeliveryPanel';
import A2aLinkDialog from './A2aLinkDialog';
import RemoteConnectDialog, { type ConnectTab } from './RemoteConnectDialog';
import AddSshPcDialog from './AddSshPcDialog';
import SshHostCheckDialog from './SshHostCheckDialog';
import { sshNeedsIdentityCheck, sshNeedsPerson, type SshTunnelState } from '../../../shared/remoteHosts';
import { pcRailHostState } from '../../../shared/pcRail';
import RemoteRowMenu, { type RemoteRowMenuItem } from './RemoteRowMenu';
import TailscaleChecklist from './TailscaleChecklist';
import { FirewallDetailActions, FirewallDetailValue, FirewallNoticeView, ListenProblemView, useFirewall, useListenProblem } from './FirewallNotice';
import { isFixableVerdict } from '../../../shared/netFirewall';
import RemoteSpawnHostToggle from './RemoteSpawnHostToggle';
import { REMOTE_SPAWN_UI_ENABLED } from './remoteSpawnFlag';
import { readSpawnPolicy, saveSpawnPolicy, type SpawnPolicySaveResult } from './remoteSpawnPolicy';
import type { A2aSpawnOutgoingList, A2aSpawnOutgoingSummary, A2aSpawnPlace, A2aSpawnPolicyV1 } from '../../../shared/a2aSpawn';
import { agentRow } from '../../../shared/agentIdentity';
import RemoteSpawnAskDialog from './RemoteSpawnAskDialog';
import RemoteApprovalsRow from './RemoteApprovalsRow';
import { ApprovalsController } from './remoteApprovals';

/** How often the page re-reads the roster, the hosts and the server state. */
export const REMOTE_PAGE_POLL_MS = 10_000;

const REACH_KEY: Record<ServerReach, string> = {
  off: 'remotePage.reachOff',
  local: 'remotePage.reachLocal',
  lan: 'remotePage.reachLan',
  tailscale: 'remotePage.reachTailnet',
  unknown: 'remotePage.unknown',
};

/** The three status words the page uses for anything connected. */
type StatusWord = 'connected' | 'disconnected' | 'waiting';

const A2A_STATUS: Record<A2aRemoteHostStatus['state'], StatusWord> = {
  connected: 'connected',
  connecting: 'waiting',
  disconnected: 'disconnected',
  // Nothing is sent to it; the Needs you block says why.
  'identity-changed': 'disconnected',
};

/** A host's word, from the PC switcher's own reading of the same state. */
function hostWord(status: RemoteHostStatus | 'unknown'): StatusWord {
  if (status === 'unknown') return 'waiting';
  return pcRailHostState(status) === 'online' ? 'connected' : 'disconnected';
}

/** One line of the recent-activity list. */
interface ActivityItem {
  key: string;
  kind: 'paired' | 'revoked' | 'ended' | 'added' | 'connected' | 'disconnected';
  name: string;
  at: number;
}

/** A paired PC (A2A, either role), with the records behind it. */
interface PcRow {
  hostId: string;
  name: string;
  word: StatusWord;
  pending: number;
  lastSeenAt: number | null;
  address: string | null;
  fingerprint: string | null;
  /** This PC joined it: links can be proposed to it, `hostsRemove` drops it. */
  joined: boolean;
  /** It joined this PC: this PC sets what it can see, `peersRevoke` drops it. */
  peerId: string | null;
  identityChanged: boolean;
  links: A2aLinkRecordV1[];
}

type Confirm = { kind: 'entry' | 'pc' | 'link' | 'grant'; id: string } | null;

/**
 * How many of this PC's panes an exposure lets that PC see now: a listed pane
 * that has since closed does not count, and a workspace listed without a pane
 * list shows every pane it has.
 */
export function exposedPaneCount(exposure: A2aExposureV1 | null, workspaces: readonly Workspace[]): number {
  if (!exposure) return 0;
  let n = 0;
  for (const wsId of exposure.workspaceIds) {
    const ws = workspaces.find((w) => w.id === wsId);
    if (!ws) continue;
    const live = getWorkspaceLeafPanes(ws).map((p) => p.id);
    const listed = exposure.paneIds?.[wsId];
    n += listed ? listed.filter((id) => live.includes(id)).length : live.length;
  }
  return n;
}

/**
 * The Remote rail page: this PC's state on one line, what needs a person
 * (link requests, held work, a PC whose certificate changed), then one list
 * of every other PC with its links, the phones and what each is viewing, and
 * the message links. Web, remote-host and LanLink state is read here while
 * the page is shown; the cross-PC A2A state comes from the a2aRemote slice
 * that the app-wide bridge keeps current (this page only asks it to re-read).
 */
export default function RemotePage() {
  const t = useT();
  // Focus moves to the page title on open, so keyboard users start on this
  // page and never in the panes it covers.
  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => { titleRef.current?.focus(); }, []);
  // LAN messages wait in Fleet's inbox; this page opens it too.
  const lanMessages = useStore((s) => selectRemoteInbox({ remoteItems: s.remoteItems, remoteItemOrder: s.remoteItemOrder }).length);
  const openLanInbox = () => {
    const s = useStore.getState();
    s.setAppRoute('fleet');
    s.setFleetActiveTab('remote');
  };
  const [info, setInfo] = useState<WebTerminalInfo | null>(null);
  const [a2aStatus, setA2aStatus] = useState<A2aRemoteStatus | null>(null);
  // The A2A listener's firewall: checked when the page opens and when the
  // listener starts or moves to another port, never on the poll.
  const a2aFw = useFirewall('a2a', { enabled: a2aStatus?.listening === true, checkKey: String(a2aStatus?.port ?? '') });
  const a2aProblem = useListenProblem(
    'a2a',
    a2aStatus?.enabled && a2aStatus.lastErrorCode ? `${a2aStatus.lastErrorCode}:${a2aStatus.lastErrorPort ?? a2aStatus.port}` : null,
  );
  const [devices, setDevices] = useState<WebDeviceSummary[] | null>(null);
  const [devicesError, setDevicesError] = useState(false);
  const [hosts, setHosts] = useState<RemoteHostPublic[] | null>(null);
  const [peers, setPeers] = useState<LanLinkPeerSummary[] | null>(null);
  /**
   * What this PC lets each PC that joined it see, by hostId: the last good
   * read (null: nothing listed). A PC never read yet has no key, and its row
   * claims nothing rather than "nothing".
   */
  const [exposures, setExposures] = useState<Record<string, A2aExposureV1 | null>>({});
  /** Who may start new agents here (null: not read, or the feature is hidden). */
  const [spawnPolicy, setSpawnPolicy] = useState<A2aSpawnPolicyV1 | null>(null);
  /** What this PC asked other PCs to start, and what each lets it ask for (null: not read). */
  const [outgoing, setOutgoing] = useState<A2aSpawnOutgoingList | null>(null);
  const [spawnAsk, setSpawnAsk] = useState<{ place: A2aSpawnPlace; name: string } | null>(null);
  const [connect, setConnect] = useState<{ tab?: ConnectTab; share?: boolean } | null>(null);
  const [addSsh, setAddSsh] = useState(false);
  const [checkSsh, setCheckSsh] = useState<{ id: string; label: string } | null>(null);
  const [sshStates, setSshStates] = useState<Record<string, SshTunnelState>>({});
  const [linkDialog, setLinkDialog] = useState<{ hostId: string } | null>(null);
  const [exposure, setExposure] = useState<{ hostId: string; name: string } | null>(null);
  /** The pane another PC shared that this PC's human is accepting (the link dialog). */
  const [offerDialog, setOfferDialog] = useState<A2aLinkOfferRecordV1 | null>(null);
  const [confirming, setConfirming] = useState<Confirm>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ key: string; message: string } | null>(null);
  const [details, setDetails] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [hostWorkspaces, setHostWorkspaces] = useState<Record<string, RemoteWorkspaceSummary[] | 'loading' | 'failed'>>({});
  const [now, setNow] = useState(() => Date.now());
  const [copied, setCopied] = useState<string | null>(null);
  // Connects and disconnects seen while this page is open (a device's live
  // state turning on or off between reads) — nothing is stored.
  const [seen, setSeen] = useState<ActivityItem[]>([]);
  const lastLive = useRef<Map<string, boolean> | null>(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  // Remote approvals per paired PC (remoteApprovals.ts): the controller holds the
  // levels, a raise waiting for its confirmation and the save in flight.
  const [, setApprovalsTick] = useState(0);
  const approvals = useRef<ApprovalsController | null>(null);
  const approvalsApi = window.electronAPI?.a2aRemote;
  if (!approvals.current && approvalsApi?.approvalsGet && approvalsApi.approvalsSet) {
    approvals.current = new ApprovalsController(
      { approvalsGet: () => approvalsApi.approvalsGet(), approvalsSet: (hostId, level, expected) => approvalsApi.approvalsSet(hostId, level, expected) },
      { failed: t('remotePage.approvals.failed'), changed: t('remotePage.approvals.changed') },
      () => { if (mounted.current) setApprovalsTick((n) => n + 1); },
    );
  }

  // A failed read keeps the last list.
  const readOutgoing = useCallback(async () => {
    const read = window.electronAPI?.a2aRemote?.spawnOutgoing;
    if (!read) return;
    const v = await read().catch(() => null);
    if (mounted.current && v && Array.isArray(v.requests) && Array.isArray(v.places)) setOutgoing(v);
  }, []);
  // A request this PC sent changed, or what a PC lets it ask for: that nudge
  // rides the link-event channel, so any nudge there re-reads the list.
  useEffect(() => {
    if (!REMOTE_SPAWN_UI_ENABLED) return;
    return window.electronAPI?.a2aRemote?.onLinkEvent?.(() => void readOutgoing());
  }, [readOutgoing]);

  // Each source is read on its own so one slow or missing bridge never
  // blanks the others.
  const refresh = useCallback(async () => {
    const api = window.electronAPI;
    const reads: Promise<unknown>[] = [refreshA2aRemote()];
    if (api?.web?.status) reads.push(api.web.status().then((v) => { if (mounted.current) setInfo(v); }, () => undefined));
    if (api?.a2aRemote?.status) reads.push(api.a2aRemote.status().then((v) => {
      if (mounted.current && typeof v?.port === 'number') setA2aStatus(v);
    }, () => undefined));
    if (api?.web?.deviceList) reads.push(api.web.deviceList().then((v) => {
      if (!mounted.current) return;
      setDevices(v.devices);
      setDevicesError(Boolean(v.error));
    }, () => { if (mounted.current) setDevicesError(true); }));
    if (api?.remote?.hostsList) reads.push(api.remote.hostsList().then((v) => { if (mounted.current) setHosts(v); }, () => undefined));
    if (api?.remote?.sshStates) reads.push(api.remote.sshStates().then((v) => { if (mounted.current) setSshStates(v); }, () => undefined));
    if (api?.lanlink?.peersList) reads.push(api.lanlink.peersList().then((v) => { if (mounted.current) setPeers(v.peers); }, () => undefined));
    // A failed read keeps the last policy.
    if (REMOTE_SPAWN_UI_ENABLED) reads.push(readSpawnPolicy().then((p) => { if (mounted.current && p) setSpawnPolicy(p); }));
    if (REMOTE_SPAWN_UI_ENABLED) reads.push(readOutgoing());
    if (approvals.current) reads.push(approvals.current.load());
    await Promise.all(reads);
    // A PC that joined this one sees only what this PC lists for it.
    const exposureGet = api?.a2aRemote?.exposureGet;
    if (exposureGet) {
      const hostIds = [...new Set(useStore.getState().a2aRemote.peers.map((x) => x.hostId))];
      const got = await Promise.all(hostIds.map(async (id) => [id, await exposureGet(id).then((r) => r?.exposure ?? null, () => undefined)] as const));
      if (mounted.current) {
        setExposures((prev) => {
          const next: Record<string, A2aExposureV1 | null> = {};
          // A failed read keeps the last value (or none); a PC no longer paired drops out.
          for (const [id, e] of got) {
            if (e !== undefined) next[id] = e;
            else if (id in prev) next[id] = prev[id];
          }
          return next;
        });
      }
    }
    if (mounted.current) setNow(Date.now());
  }, [readOutgoing]);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, REMOTE_PAGE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const feed = useStore((s) => s.a2aRemote);
  const needsCount = useStore(selectRemoteNeedsYou);
  const workspaces = useStore((s) => s.workspaces);
  const paneLabel = useStore((s) => s.paneLabel);
  const surfaceAgent = useStore((s) => s.surfaceAgent);
  const names: LocalNames = useMemo(() => ({ workspaces, paneLabel, surfaceAgent }), [workspaces, paneLabel, surfaceAgent]);

  const remoteWorkspaces = useStore(useShallow((s) => s.remoteWorkspaces));
  // Host state comes from the PC rail feed, the source the PC switcher reads.
  const hostStatus = useStore((s) => s.pcRailHostStatus);
  const pcRailFeeds = useStore((s) => s.pcRailFeeds);
  const hostSeenAt = useMemo(() => {
    const out: Record<string, number | null> = {};
    for (const [id, f] of Object.entries(pcRailFeeds)) out[id] = f.fetchedAt;
    return out;
  }, [pcRailFeeds]);
  const openByHost = useMemo(() => {
    const out: Record<string, string[]> = {};
    for (const w of remoteWorkspaces) (out[w.hostId] ??= []).push(w.label || w.name || w.workspaceId.slice(0, 8));
    return out;
  }, [remoteWorkspaces]);
  const paneNameByPty = useMemo(() => paneNamesByPty(workspaces, paneLabel, surfaceAgent), [workspaces, paneLabel, surfaceAgent]);
  const entries = useMemo(
    () => buildRemoteEntries({ devices, info, hosts, hostStatus, hostSeenAt, peers, openByHost, paneNameByPty }),
    [devices, info, hosts, hostStatus, hostSeenAt, peers, openByHost, paneNameByPty],
  );
  const deviceEntries = entries.filter((e) => e.kind !== 'host' && e.kind !== 'peer');
  const hostEntries = entries.filter((e) => e.kind === 'host');
  const peerEntries = entries.filter((e) => e.kind === 'peer');

  // Every paired PC, either role: its connection, its records, its links.
  const pcs = useMemo<PcRow[]>(() => {
    const ids = [...new Set([
      ...feed.hosts.map((h) => h.hostId),
      ...feed.joined.map((h) => h.hostId),
      ...feed.peers.map((p) => p.hostId),
    ])];
    return ids.map((hostId) => {
      const st = feed.hosts.find((h) => h.hostId === hostId);
      const joined = feed.joined.find((h) => h.hostId === hostId);
      const peer = feed.peers.find((p) => p.hostId === hostId);
      const seenAt = Date.parse(joined?.lastSeenAt ?? peer?.lastSeenAt ?? '');
      return {
        hostId,
        name: st?.name || joined?.name || peer?.name || hostId.slice(0, 6),
        // No stream status (a PC that joined this one and has not connected
        // since wmux started): offline, with when it was last seen.
        word: st ? A2A_STATUS[st.state] : 'disconnected',
        pending: st?.pending ?? 0,
        lastSeenAt: Number.isFinite(seenAt) ? seenAt : null,
        address: joined?.addresses[0] ?? null,
        fingerprint: joined?.fingerprint256 ?? null,
        joined: !!joined,
        peerId: peer?.peerId ?? null,
        identityChanged: st?.state === 'identity-changed',
        links: feed.links.filter((l) => l.remote.hostId === hostId && (l.state === 'active' || l.state === 'proposed-out')),
      };
    });
  }, [feed]);
  const pcName = useCallback((hostId: string) => pcs.find((p) => p.hostId === hostId)?.name ?? hostId.slice(0, 6), [pcs]);
  const requests = feed.links.filter((l) => l.state === 'proposed-in');
  const offers = feed.offers.filter((o) => offerWaitsOnYou(o, now));
  const changedPcs = pcs.filter((p) => p.identityChanged);

  // This PC's repo for each pane a request names (the same-repo evidence).
  const [localRepos, setLocalRepos] = useState<Record<string, string>>({});
  const pendingCwds = useMemo(() => {
    const snapshot = buildPaneSnapshot({ workspaces, surfaceAgent });
    const out: Record<string, string> = {};
    for (const l of requests) {
      const pane = snapshot.workspaces.find((w) => w.id === l.local.workspaceId)?.panes.find((x) => x.paneId === l.local.paneId);
      if (pane?.cwd) out[`${l.local.workspaceId}/${l.local.paneId}`] = pane.cwd;
    }
    return out;
  }, [requests, workspaces, surfaceAgent]);
  const pendingKey = JSON.stringify(pendingCwds);
  useEffect(() => {
    let live = true;
    const repoKey = window.electronAPI?.github?.repoKey;
    if (!repoKey) return;
    void Promise.all(
      Object.entries(pendingCwds).map(async ([key, cwd]) => [key, (await repoKey(cwd).catch(() => null))?.key ?? null] as const),
    ).then((pairs) => {
      if (!live) return;
      const next: Record<string, string> = {};
      for (const [key, repo] of pairs) if (repo) next[key] = repo;
      setLocalRepos(next);
    });
    return () => { live = false; };
    // pendingKey stands in for pendingCwds (a new object every render of the store).
  }, [pendingKey]);

  const loaded = devices !== null || hosts !== null || peers !== null || feed.loaded;
  useEffect(() => {
    if (devices === null) return;
    const live = new Map(deviceEntries.map((e) => [e.key, e.live]));
    const before = lastLive.current;
    lastLive.current = live;
    if (!before) return;
    const changes: ActivityItem[] = [];
    for (const e of deviceEntries) {
      const was = before.get(e.key);
      if (was !== undefined && was !== e.live) {
        changes.push({ key: `${e.key}:${Date.now()}`, kind: e.live ? 'connected' : 'disconnected', name: e.name, at: Date.now() });
      }
    }
    if (changes.length > 0) setSeen((prev) => [...changes, ...prev].slice(0, 10));
  }, [devices]);
  // Recent activity from what the roster and host list already record
  // (paired, revoked, host added), plus the connects seen above. Newest first.
  const activity = useMemo<ActivityItem[]>(() => [
    ...seen,
    ...(devices ?? []).flatMap((d) => [
      { key: `p:${d.deviceId}`, kind: 'paired' as const, name: d.name, at: d.createdAt },
      ...(d.revokedAt ? [{ key: `r:${d.deviceId}`, kind: d.endedBy === 'unused' ? 'ended' as const : 'revoked' as const, name: d.name, at: d.revokedAt }] : []),
    ]),
    ...(hosts ?? []).map((h) => ({ key: `h:${h.id}`, kind: 'added' as const, name: h.label, at: h.addedAt })),
  ].filter((item) => item.at > 0).sort((a, b) => b.at - a.at).slice(0, 6), [seen, devices, hosts]);

  /** Run one row action; a message it returns is shown on that row. */
  const run = useCallback(async (key: string, action: () => Promise<string | null>) => {
    setBusy(key);
    setError(null);
    try {
      const message = await action();
      if (message && mounted.current) setError({ key, message });
    } catch {
      if (mounted.current) setError({ key, message: t('a2aLink.error.failed') });
    } finally {
      // Busy until the roster is read back, so a row is never offered again
      // in the state the action just changed.
      await refresh();
      if (mounted.current) {
        setBusy(null);
        setConfirming(null);
      }
    }
  }, [refresh, t]);

  const a2a = window.electronAPI?.a2aRemote;
  const linkCall = (key: string, call: () => Promise<{ ok: boolean; error?: string }>) => run(key, async () => {
    const r = await call();
    return r.ok ? null : t(`a2aLink.error.${r.error ?? 'failed'}`);
  });
  const heldCall = (key: string, call: () => Promise<{ ok: boolean }>) => run(key, async () => {
    const r = await call();
    return r.ok ? null : t('a2aDelivery.failed');
  });
  // A PC's opt-in for starting new agents saves the whole policy at once.
  const saveSpawn = useCallback(async (next: A2aSpawnPolicyV1): Promise<SpawnPolicySaveResult> => {
    setError(null);
    const r = await saveSpawnPolicy(next, t('remoteSpawn.saveFailed'));
    if (r.ok && mounted.current) setSpawnPolicy(r.policy);
    if (!r.ok && r.conflict) {
      // Changed elsewhere meanwhile: show what is saved now.
      const fresh = await readSpawnPolicy();
      if (fresh && mounted.current) setSpawnPolicy(fresh);
      return { ok: false, error: t('remoteSpawn.conflict'), conflict: true };
    }
    return r;
  }, [t]);

  const removeEntry = (entry: RemoteEntry) => run(entry.key, async () => {
    const api = window.electronAPI;
    if (entry.kind === 'host') {
      if (!api?.remote?.hostsRemove) return t('web.revokeUnavailable');
      await api.remote.hostsRemove(entry.id);
      // Main drops the host's descriptors; the renderer's mirrors are memory-only.
      for (const w of useStore.getState().remoteWorkspaces.filter((x) => x.hostId === entry.id)) {
        useStore.getState().detachRemoteWorkspace(w.key);
      }
      return null;
    }
    if (entry.kind === 'peer') {
      if (!api?.lanlink?.peersRemove) return t('web.revokeUnavailable');
      await api.lanlink.peersRemove(entry.id);
      return null;
    }
    if (!api?.web?.deviceRevoke) return t('web.revokeUnavailable');
    const res = await api.web.deviceRevoke(entry.id);
    return res.ok ? null : revokeFailureMessage(t, res);
  });

  // A phone's typing grant, changed in place: no re-pairing. Taking it away
  // also drops that device's open streams (the daemon does it), so the phone
  // re-reads its smaller grant at once.
  const setTyping = (entry: RemoteEntry, allowInput: boolean) => run(entry.key, async () => {
    const api = window.electronAPI?.web;
    if (!api?.deviceSetInput) return t('web.grantUnavailable');
    const res = await api.deviceSetInput(entry.id, allowInput);
    return res.ok ? null : grantFailureMessage(t, res);
  });

  // A PC paired either way is dropped on both records this PC holds for it.
  // The outcome is a page notice, not a row error: the row is gone after it.
  const removePc = (pc: PcRow) => run(`pc:${pc.hostId}`, async () => {
    if (!a2a) return t('settings.a2aRemoteActionFailed');
    const lines: string[] = [];
    let hostOk = true;
    let peerOk = true;
    if (pc.joined) {
      const r = await a2a.hostsRemove(pc.hostId).catch(() => null);
      hostOk = r?.ok === true;
      // Removed here, but that PC was not told: it still holds this PC's pairing.
      if (hostOk && r?.remoteRevoked !== true) lines.push(t('settings.a2aRemoteRemovedLocalOnly', { name: pc.name }));
    }
    if (pc.peerId) {
      const r = await a2a.peersRevoke(pc.peerId).catch(() => null);
      peerOk = r?.ok === true;
    }
    if (!hostOk && !peerOk) return t('settings.a2aRemoteActionFailed');
    if (!hostOk) lines.push(t('remotePage.removeHostKept', { name: pc.name }));
    if (!peerOk) lines.push(t('remotePage.removePeerKept', { name: pc.name }));
    if (mounted.current) setNotice(lines.length > 0 ? lines.join(' ') : null);
    return null;
  });

  const toggleHost = async (hostId: string) => {
    if (expanded === hostId) { setExpanded(null); return; }
    setExpanded(hostId);
    const remote = window.electronAPI?.remote;
    if (!remote?.workspacesList) return;
    setHostWorkspaces((m) => ({ ...m, [hostId]: 'loading' }));
    try {
      const res = await remote.workspacesList(hostId);
      if (!mounted.current) return;
      if (res.ok) setHostWorkspaces((m) => ({ ...m, [hostId]: res.workspaces }));
      else {
        if (res.reason === 'auth-rejected') useStore.getState().setRemoteHostAuthRejected(hostId, true);
        setHostWorkspaces((m) => ({ ...m, [hostId]: 'failed' }));
      }
    } catch {
      if (mounted.current) setHostWorkspaces((m) => ({ ...m, [hostId]: 'failed' }));
    }
  };
  const openHostWorkspace = (host: RemoteEntry, ws: RemoteWorkspaceSummary) => {
    const s = useStore.getState();
    s.attachRemoteWorkspace({
      key: remoteAttachmentKey(host.id, ws.id),
      hostId: host.id,
      hostLabel: host.name,
      workspaceId: ws.id,
      name: ws.name,
      panes: ws.panes,
    });
    s.setAppRoute('workspaces');
  };

  const reach = serverReach(info);
  const serverOn = reach !== 'off' && reach !== 'unknown';
  const address = info ? webPairUrl(info).replace(/\/pair$/, '') : '';
  const livePhones = deviceEntries.filter((e) => e.live).length;
  const livePcs = pcs.filter((p) => p.word === 'connected').length + hostEntries.filter((e) => hostWord(e.status as RemoteHostStatus | 'unknown') === 'connected').length;
  const pcTotal = pcs.length + hostEntries.length;
  const ended = endedDevices(devices, now);
  const nothing = loaded && pcTotal === 0 && deviceEntries.length === 0 && ended.length === 0 && peerEntries.length === 0;
  const summary = [
    pcTotal > 0 ? t('remotePage.sumPcs', { n: livePcs, total: pcTotal }) : '',
    deviceEntries.length > 0 ? t('remotePage.sumPhones', { n: livePhones, total: deviceEntries.length }) : '',
  ].filter(Boolean);
  const copy = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(key);
      window.setTimeout(() => setCopied(null), 1500);
    }, () => undefined);
  };
  const a2aWord = !a2aStatus ? null
    : !a2aStatus.enabled ? t('remotePage.a2aOff')
      : a2aStatus.listening
        ? a2aFw.status && isFixableVerdict(a2aFw.status.verdict)
          ? t('remotePage.a2aNoRule', { port: a2aStatus.port })
          : t('remotePage.a2aListening', { port: a2aStatus.port })
        : a2aProblem?.problem.kind === 'port-in-use'
          ? t('remotePage.a2aPortInUse', { port: a2aProblem.problem.port })
          : a2aProblem && (a2aProblem.problem.kind === 'port-reserved' || a2aProblem.problem.kind === 'port-denied')
            ? t('remotePage.a2aPortUnavailable', { port: a2aProblem.problem.port })
            : t('remotePage.a2aError', { error: a2aStatus.lastError ?? t('remotePage.unknown') });
  const a2aListenFailed = !!(a2aStatus?.enabled && a2aStatus.lastErrorCode);
  // The page's one primary: the first Accept, else Connect a PC on an empty
  // page, else a port or firewall fix.
  const pagePrimaryFree = needsCount === 0 && !nothing;
  // "Use port N" for a listener that could not bind: the listener moves there
  // (a failed bind keeps the old one), and paired PCs must be invited again.
  const moveA2aPort = async (port: number) => {
    const configure = window.electronAPI?.a2aRemote?.configure;
    if (!configure) return;
    setBusy('a2a-port');
    setError((e) => (e?.key === 'a2a-port' ? null : e));
    try {
      const next = await configure({ port }).catch(() => null);
      if (!mounted.current) return;
      if (!next || typeof next.port !== 'number') {
        setError({ key: 'a2a-port', message: t('settings.a2aRemoteActionFailed') });
        return;
      }
      setA2aStatus(next);
      // The old listener kept serving: the move itself failed.
      if (next.listening && next.port !== port) {
        setError({ key: 'a2a-port', message: t('settings.a2aRemotePortFailed', { error: next.lastError ?? t('remotePage.unknown'), port: next.port }) });
      }
    } finally {
      if (mounted.current) setBusy(null);
    }
  };
  const dialogOpen = !!(connect || linkDialog || exposure || offerDialog || spawnAsk);
  const isConfirming = (kind: NonNullable<Confirm>['kind'], id: string) => confirming?.kind === kind && confirming.id === id;
  const rowError = (key: string) => (error?.key === key ? <p className="wmux-remote-row-error" role="alert">{error.message}</p> : null);
  const statusCell = (word: StatusWord, live: boolean, since: number | null) => (
    <span className="wmux-remote-st" data-status={word}>
      <span className={`wmux-remote-dot${live ? '' : ' is-off'}`} aria-hidden="true" />
      {word === 'disconnected' && since !== null
        ? t('remotePage.disconnectedAgo', { time: timeAgo(since, now) })
        : t(`remotePage.st.${word}`)}
    </span>
  );
  const twoStep = (key: string, kind: NonNullable<Confirm>['kind'], ask: string, confirm: string, onConfirm: () => void, testId?: string) => (
    isConfirming(kind, key) ? (
      <>
        <Button size="sm" variant="ghost" onClick={() => setConfirming(null)} autoFocus>{t('remotePage.cancel')}</Button>
        <Button size="sm" variant="danger" disabled={busy !== null} onClick={onConfirm} data-remote-confirm={testId}>{confirm}</Button>
      </>
    ) : (
      <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setConfirming({ kind, id: key })} data-remote-remove={testId}>{ask}</Button>
    )
  );

  // A request this PC sent, in plain words: the agent, the folder, its state.
  const spawnLine = (r: A2aSpawnOutgoingSummary, place: A2aSpawnPlace | undefined, pc: string) => {
    const root = place?.targets?.roots.find((x) => x.id === r.rootId)?.label ?? r.rootId;
    const what = t('remoteSpawn.out.what', { agent: agentRow(r.agent)?.display ?? r.agent, folder: r.sub ? `${root}/${r.sub}` : root });
    const state = r.state === 'refused'
      ? t('remoteSpawn.out.refused', { pc, reason: t(`remoteSpawn.code.${r.code ?? 'failed'}`, { pc }) })
      : t(`remoteSpawn.out.${r.state}`, { pc });
    return `${what} · ${state}`;
  };

  // What agents on that PC may answer here, nested under its row.
  const approvalsRow = (c: ApprovalsController, pc: { hostId: string; name: string }) => (
    <RemoteApprovalsRow
      key={`approvals:${pc.hostId}`}
      hostId={pc.hostId}
      name={pc.name}
      level={c.levelOf(pc.hostId)}
      pending={c.pending[pc.hostId]?.level ?? null}
      busy={c.busy[pc.hostId] !== undefined}
      damaged={c.damaged}
      error={c.errors[pc.hostId] ?? null}
      onChange={(level) => void c.choose(pc.hostId, level)}
      onConfirm={() => void c.confirm(pc.hostId)}
      onCancel={() => c.cancel(pc.hostId)}
      t={t}
    />
  );
  const seeLabel = (count: number) => (count === 0 ? t('remotePage.perm.seesNone') : count === 1 ? t('remotePage.perm.seesOne') : t('remotePage.perm.sees', { count }));

  // Rows of the one list, by group.
  const pcRows: ReactNode[] = pcs.flatMap((pc) => {
    const key = `pc:${pc.hostId}`;
    const paneLinks = pc.links.filter((l) => l.remote.kind === 'pane').length;
    const moaLink = pc.links.some((l) => l.remote.kind === 'brain');
    const meta = [
      paneLinks > 0 ? t('remotePage.paneLinks', { count: paneLinks }) : '',
      moaLink ? t('remotePage.moaLink') : '',
      pc.pending > 0 ? t('remotePage.toSend', { count: pc.pending }) : '',
    ].filter(Boolean).join(' · ');
    // Starting an agent there: what is open, and the newest answer when it was a refusal.
    const spawnPlace = outgoing?.places.find((p) => p.hostId === pc.hostId);
    const asked = (outgoing?.requests ?? []).filter((r) => r.hostId === pc.hostId);
    const lastFinal = asked.find((r) => r.state !== 'sent' && r.state !== 'waiting');
    const spawnShown = [
      ...asked.filter((r) => r.state === 'sent' || r.state === 'waiting'),
      ...(lastFinal?.state === 'refused' ? [lastFinal] : []),
    ];
    const menu: RemoteRowMenuItem[] = [
      ...(pc.joined ? [{ id: 'link', label: t('remotePage.menu.linkPanes'), onSelect: () => setLinkDialog({ hostId: pc.hostId }) }] : []),
      ...(pc.peerId ? [{ id: 'exposure', label: t('remotePage.menu.exposure'), onSelect: () => setExposure({ hostId: pc.hostId, name: pc.name }) }] : []),
      ...(spawnPlace ? [{ id: 'spawn', label: t('remoteSpawn.ask.menu'), onSelect: () => setSpawnAsk({ place: spawnPlace, name: pc.name }) }] : []),
      { id: 'remove', label: t('remotePage.remove'), danger: true, onSelect: () => setConfirming({ kind: 'pc', id: pc.hostId }) },
    ];
    return [
      <li key={key} className="wmux-remote-row" data-remote-pc={pc.hostId} data-live={pc.word === 'connected' ? 'true' : undefined}>
        <span className="wmux-remote-ic" aria-hidden="true"><IconComputer size={16} /></span>
        <span className="wmux-remote-nm"><span className="truncate">{pc.name}</span></span>
        <span className="wmux-remote-meta">
          {pc.address && <span className="ui-code">{pc.address}</span>}
          {pc.address && meta ? ' · ' : ''}
          {meta}
        </span>
        {/* What this PC allows that PC. One slot per permission; the empty
            one is kept for starting new agents, so adding it later does not
            reshape the row. */}
        <span className="wmux-remote-perm" data-remote-perm>
          <span className="wmux-remote-perm-slot" data-perm-slot="see">{pc.peerId && pc.hostId in exposures ? seeLabel(exposedPaneCount(exposures[pc.hostId], workspaces)) : ''}</span>
          <span className="wmux-remote-perm-slot" data-perm-slot="agents">
            <RemoteSpawnHostToggle
              hostId={pc.hostId}
              name={pc.name}
              policy={spawnPolicy}
              onSave={saveSpawn}
              onError={(message) => setError({ key, message })}
            />
          </span>
        </span>
        {statusCell(pc.word, pc.word === 'connected', pc.lastSeenAt)}
        <span className="wmux-remote-acts">
          {/* A PC whose certificate changed confirms its removal in the Needs you block. */}
          {isConfirming('pc', pc.hostId) && !pc.identityChanged
            ? twoStep(pc.hostId, 'pc', '', t('remotePage.removeConfirm'), () => void removePc(pc), 'pc')
            : <RemoteRowMenu label={t('remotePage.menu.label', { name: pc.name })} items={menu} />}
        </span>
        {rowError(key)}
      </li>,
      ...(approvals.current?.loaded ? [approvalsRow(approvals.current, pc)] : []),
      ...pc.links.map((l) => (
        <A2aLinkRow
          key={l.linkId}
          link={l}
          pcName={pc.name}
          names={names}
          confirming={isConfirming('link', l.linkId)}
          busy={busy === l.linkId}
          onCheck={() => a2a && void linkCall(l.linkId, () => a2a.linksRefresh(l.linkId))}
          onAskUnlink={() => setConfirming({ kind: 'link', id: l.linkId })}
          onCancelUnlink={() => setConfirming(null)}
          onUnlink={() => a2a && void linkCall(l.linkId, () => a2a.linksRevoke(l.linkId))}
          t={t}
        />
      )),
      ...feed.offers
        .filter((o) => o.side === 'out' && (o.state === 'open' || o.state === 'claimed') && o.hostId === pc.hostId)
        .map((o) => (
          <A2aShareRow
            key={o.offerId}
            offer={o}
            pcName={pc.name}
            busy={busy === o.offerId}
            onWithdraw={() => a2a?.offersWithdraw && void linkCall(o.offerId, () => a2a.offersWithdraw(o.offerId))}
            error={rowError(o.offerId)}
            t={t}
          />
        )),
      ...spawnShown.map((r) => (
        <li key={r.spawnId} className="wmux-remote-link" data-spawn-out={r.spawnId} data-spawn-state={r.state}>
          <span className="wmux-remote-link-ln" aria-hidden="true"><IconElbow size={16} /></span>
          <span className="wmux-remote-link-what">{spawnLine(r, spawnPlace, pc.name)}</span>
        </li>
      )),
    ];
  });
  const hostRows: ReactNode[] = hostEntries.flatMap((h) => {
    const status = h.status as RemoteHostStatus | 'unknown';
    const word = hostWord(status);
    const open = expanded === h.id;
    const list = hostWorkspaces[h.id];
    const meta = [
      t('remotePage.workspaceShare'),
      h.viewing && h.viewing.length > 0 ? t('remotePage.openHere', { names: h.viewing.join(', ') }) : '',
      h.access === 'input' ? t('remotePage.canType') : h.access === 'view' ? t('remotePage.viewOnly') : '',
    ].filter(Boolean).join(' · ');
    // An SSH host whose identity changed sends nothing until someone looks.
    const sshState = sshStates[h.id];
    const identityChanged = sshNeedsPerson(sshState);
    return [
      <li key={h.key} className="wmux-remote-row" data-remote-entry="host" data-live={h.live ? 'true' : undefined}>
        <span className="wmux-remote-ic" aria-hidden="true"><IconServer size={16} /></span>
        <span className="wmux-remote-nm"><span className="truncate">{h.name}</span></span>
        <span className="wmux-remote-meta">
          {identityChanged && <span style={{ color: 'var(--attention-text)' }} data-ssh-identity-changed>{t(sshNeedsIdentityCheck(sshState) ? 'remoteSsh.identityChanged' : 'remoteSsh.needsCheck')} · </span>}
          {meta}
        </span>
        {/* "Disconnected 3h ago" only when it stopped answering; a refusal says why on its own. */}
        {statusCell(word, h.live, h.status === 'unreachable' ? h.lastSeenAt : null)}
        <span className="wmux-remote-acts">
          {identityChanged ? (
            <Button size="sm" variant="secondary" onClick={() => setCheckSsh({ id: h.id, label: h.name })} data-ssh-check={h.id}>
              {t('pcSwitcher.checkSsh')}
            </Button>
          ) : status === 'needs-repair' ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => (hosts?.some((x) => x.id === h.id && x.ssh)
                // An SSH host pairs again over ssh, not with a pasted code.
                ? setCheckSsh({ id: h.id, label: h.name })
                : useStore.getState().requestRemoteRepair(h.id))}
            >
              {t('remote.hubPairAgain')}
            </Button>
          ) : !isConfirming('entry', h.key) && (
            <Button size="sm" variant="secondary" aria-expanded={open} onClick={() => void toggleHost(h.id)} data-remote-open={h.id}>
              {t('remotePage.open')}
              <span className={`wmux-remote-chev${open ? ' is-open' : ''}`} aria-hidden="true"><IconChevron size={12} /></span>
            </Button>
          )}
          {twoStep(h.key, 'entry', t('remotePage.remove'), t('remotePage.removeConfirm'), () => void removeEntry(h), 'host')}
        </span>
        {rowError(h.key)}
      </li>,
      ...(open ? [
        list === 'loading' || list === undefined ? <li key={`${h.key}:loading`} className="wmux-remote-link"><span /><span className="wmux-remote-link-what">{t('remote.loading')}</span></li>
          : list === 'failed' ? <li key={`${h.key}:failed`} className="wmux-remote-link"><span /><span className="wmux-remote-link-what">{t('remote.workspacesFailed')}</span></li>
            : list.length === 0 ? <li key={`${h.key}:none`} className="wmux-remote-link"><span /><span className="wmux-remote-link-what">{t('remotePage.noWorkspaces')}</span></li>
              : list.map((ws) => (
                <li key={`${h.key}:${ws.id}`} className="wmux-remote-link" data-remote-workspace={ws.id}>
                  <span />
                  <span className="wmux-remote-link-what">{ws.name || ws.id.slice(0, 8)} · {t('remotePage.panes', { count: ws.panes.length })}</span>
                  <span className="wmux-remote-acts">
                    <Button size="sm" variant="ghost" onClick={() => openHostWorkspace(h, ws)}>{t('remotePage.open')}</Button>
                  </span>
                </li>
              )),
      ].flat() : []),
    ];
  });
  const pairPhone = () => useStore.getState().setPhonePairOpen(true);
  const phoneRows: ReactNode[] = deviceEntries.map((d) => {
    const meta = [
      d.kind === 'computer' ? t('web.deviceKindComputer') : '',
      d.viewing && d.viewing.length > 0 ? t('remotePage.viewingNames', { names: d.viewing.join(', ') }) : '',
      d.access === 'input' ? t('remotePage.canType') : d.access === 'input-when-on' ? t('remotePage.canTypeWhenOn') : t('remotePage.viewOnly'),
    ].filter(Boolean).join(' · ');
    return (
      <li key={d.key} className="wmux-remote-row" data-remote-entry={d.kind} data-live={d.live ? 'true' : undefined}>
        <span className="wmux-remote-ic" aria-hidden="true">{d.kind === 'computer' ? <IconComputer size={16} /> : <IconPhone size={16} />}</span>
        <span className="wmux-remote-nm"><span className="truncate">{d.name || t('web.deviceUnnamed')}</span></span>
        <span className="wmux-remote-meta" data-remote-viewing>{meta}</span>
        {statusCell(d.live ? 'connected' : 'disconnected', d.live, d.live ? null : d.lastSeenAt)}
        <span className="wmux-remote-acts">
          {isConfirming('grant', d.key) ? (
            <>
              <Button size="sm" variant="ghost" onClick={() => setConfirming(null)} autoFocus>{t('remotePage.cancel')}</Button>
              <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void setTyping(d, true)} data-remote-grant-confirm={d.id}>{t('remotePage.allowTyping')}</Button>
            </>
          ) : !isConfirming('entry', d.key) && (
            <>
              {/* A grandfathered grant can type but not approve: setting it makes it explicit. */}
              {(d.access === 'view' || d.grantImplicit) && (
                <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => {
                  // An older failure on this row would share the line the question uses.
                  if (error?.key === d.key) setError(null);
                  setConfirming({ kind: 'grant', id: d.key });
                }} data-remote-grant={d.id}>{t('remotePage.allowTyping')}</Button>
              )}
              {d.access !== 'view' && (
                <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void setTyping(d, false)} data-remote-view-only={d.id}>{t('remotePage.makeViewOnly')}</Button>
              )}
            </>
          )}
          {!isConfirming('grant', d.key) && twoStep(d.key, 'entry', t('web.revoke'), t('web.revokeConfirm'), () => void removeEntry(d), d.kind)}
        </span>
        {isConfirming('grant', d.key) && (
          <p className="wmux-remote-row-note" role="status">
            {t(info?.allowInput ? 'remotePage.allowTypingAsk' : 'remotePage.allowTypingAskInputOff', { name: d.name || t('web.deviceUnnamed') })}
          </p>
        )}
        {d.unused && !isConfirming('grant', d.key) && error?.key !== d.key && (
          <p className="wmux-remote-row-note" data-remote-unused>
            {t(d.unused.daysLeft <= 1 ? 'remotePage.unusedToday' : 'remotePage.unusedHint', { days: d.unused.days, left: d.unused.daysLeft })}
          </p>
        )}
        {rowError(d.key)}
      </li>
    );
  });
  const endedRows: ReactNode[] = ended.map((d) => {
    const computer = d.kind === 'computer';
    return (
      <li key={`ended:${d.deviceId}`} className="wmux-remote-row" data-remote-ended={d.deviceId}>
        <span className="wmux-remote-ic" aria-hidden="true">{computer ? <IconComputer size={16} /> : <IconPhone size={16} />}</span>
        <span className="wmux-remote-nm"><span className="truncate">{d.name || t('web.deviceUnnamed')}</span></span>
        <span className="wmux-remote-meta">{t(computer ? 'remotePage.endedComputer' : 'remotePage.ended')}</span>
        {statusCell('disconnected', false, null)}
        <span className="wmux-remote-acts">
          <Button size="sm" variant="secondary" onClick={computer ? () => setConnect({ tab: 'invite', share: true }) : pairPhone} data-remote-pair-again={d.deviceId}>{t('remote.pairAgain')}</Button>
        </span>
        {/* A device record does not say which A2A PC it is, so the line says "if". */}
        {computer && pcs.length > 0 && <p className="wmux-remote-row-note">{t('remotePage.endedPcStays')}</p>}
      </li>
    );
  });
  const messageRows: ReactNode[] = peerEntries.map((p) => (
    <li key={p.key} className="wmux-remote-row" data-remote-entry="peer">
      <span className="wmux-remote-ic" aria-hidden="true"><IconMessage size={16} /></span>
      <span className="wmux-remote-nm"><span className="truncate">{p.name}</span></span>
      <span className="wmux-remote-meta">
        {[
          t('remotePage.messagesOnly'),
          p.status === 'blocked' ? t('remotePage.peerRevoked') : '',
          p.lastSeenAt !== null ? t('remotePage.lastSeenAgo', { time: timeAgo(p.lastSeenAt, now) }) : '',
        ].filter(Boolean).join(' · ')}
      </span>
      {statusCell(p.status === 'blocked' ? 'disconnected' : 'waiting', false, null)}
      <span className="wmux-remote-acts">
        {twoStep(p.key, 'entry', t('remotePage.remove'), t('remotePage.removeConfirm'), () => void removeEntry(p), 'peer')}
      </span>
      {rowError(p.key)}
    </li>
  ));

  const group = (id: string, title: string, rows: ReactNode[], hint?: string) => rows.length > 0 && [
    <li key={`g:${id}`} className="wmux-remote-grp" data-remote-group={id}>
      <span>{title}</span>
      <span className="wmux-remote-count">{id === 'pcs' ? pcTotal : id === 'phones' ? deviceEntries.length : peerEntries.length}</span>
      {hint && <span className="wmux-remote-hint">{hint}</span>}
      {id === 'phones' && (
        <>
          <span className="flex-1" />
          <Button variant="ghost" size="sm" onClick={pairPhone} data-remote-pair-phone-group>
            <span className="inline-flex items-center gap-1"><IconPlus size={12} />{t('web.phonePairingAdd')}</span>
          </Button>
        </>
      )}
    </li>,
    ...rows,
  ];

  return (
    <section
      className="wmux-remote-page"
      aria-labelledby="remote-page-title"
      data-remote-page
      onKeyDown={(e) => {
        // Escape returns to Workspaces, like Fleet, Schedules and Settings.
        // Portalled dialogs bubble here through React; only keys from the
        // page's own DOM leave it (the Schedules rule).
        if (e.key !== 'Escape' || e.defaultPrevented || !e.currentTarget.contains(e.target as Node)) return;
        // The palette and the notification panel float above every page and
        // own their keys: Escape closes them first (the Settings rule).
        const above = useStore.getState();
        if (above.commandPaletteVisible || above.notificationPanelVisible) return;
        // Innermost first: an open dialog owns Escape, and an open remove /
        // revoke / unlink confirmation is cancelled before the page closes.
        if (dialogOpen) return;
        e.preventDefault();
        if (confirming) { setConfirming(null); return; }
        above.setAppRoute('workspaces');
      }}
    >
      <header className="wmux-remote-header">
        <div className="wmux-remote-head-line">
          <h1 ref={titleRef} tabIndex={-1} id="remote-page-title" className="wmux-remote-title outline-none">{t('remotePage.title')}</h1>
          <span className="flex-1" />
          {lanMessages > 0 && (
            <Button variant="secondary" size="md" onClick={openLanInbox} data-remote-lan-inbox>
              {t('fleetBoard.lan', { count: lanMessages })}
            </Button>
          )}
          <Button variant="secondary" size="md" onClick={() => setConnect({})} data-remote-connect>{t('remotePage.connect.button')}</Button>
          <Button variant="secondary" size="md" onClick={pairPhone} data-remote-pair-phone>{t('web.phonePairingOpen')}</Button>
        </div>
        <p className="wmux-remote-summary" data-remote-summary>
          {summary.length > 0 ? summary.join(' · ') : loaded ? t('remotePage.sumNothing') : ''}
        </p>
      </header>
      {devicesError && <p className="ui-note px-1" role="status">{t('web.devicesUnavailable')}</p>}
      {notice && <p className="wmux-a2a-note" data-tone="warning" role="status" data-remote-notice>{notice}</p>}

      <div className="wmux-remote-machine" data-remote-machine>
        <div className="wmux-remote-machine-line">
          <span className="wmux-remote-machine-lbl">{t('remotePage.thisComputer')}</span>
          {a2aStatus?.name && <span className="wmux-remote-machine-it ui-code">{a2aStatus.name}</span>}
          <span className="wmux-remote-machine-it" data-remote-server>
            <span className={`wmux-remote-dot${serverOn ? '' : ' is-off'}`} aria-hidden="true" />
            {t('remotePage.phoneAccess', { reach: t(REACH_KEY[reach]) })}
          </span>
          {a2aWord && (
            <span className="wmux-remote-machine-it" data-remote-a2a>
              <span className={`wmux-remote-dot${a2aStatus?.listening ? '' : ' is-off'}`} aria-hidden="true" />
              {a2aWord}
            </span>
          )}
          {/* Phone access settings: sharing, its grants and Stop. Pairing a
              phone is the Pair a phone dialog, not this button. */}
          <WebToggle variant="page" />
          <span className="flex-1" />
          <button
            type="button"
            className={`ui-btn ui-btn-ghost ui-btn-sm ${FOCUS_RING}`}
            aria-expanded={details}
            aria-controls="remote-machine-detail"
            onClick={() => setDetails((v) => !v)}
            data-remote-details
          >
            {t('remotePage.details')}
            <span className={`wmux-remote-chev${details ? ' is-open' : ''}`} aria-hidden="true"><IconChevron size={12} /></span>
          </button>
        </div>
        <TailscaleChecklist />
        {details && (
          <dl className="wmux-remote-machine-detail" id="remote-machine-detail">
            {serverOn && address && (
              <>
                <dt>{t('remotePage.address')}</dt>
                <dd><code className="ui-code" data-remote-address>{address}</code></dd>
                <dd>
                  <button type="button" className={`ui-icon-btn wmux-remote-icon-btn ${FOCUS_RING}`} aria-label={copied === 'address' ? t('web.copied') : t('remotePage.copyAddress')} title={t('remotePage.copyAddress')} onClick={() => copy('address', address)}>
                    <IconCopy size={14} />
                  </button>
                </dd>
              </>
            )}
            {serverOn && (
              <>
                <dt>{t('remotePage.input')}</dt>
                <dd>{info?.allowInput ? t('remotePage.inputOn') : t('remotePage.viewOnly')}</dd>
                <dd />
              </>
            )}
            {a2aStatus && (
              <>
                <dt>{t('remotePage.a2aPort')}</dt>
                <dd><code className="ui-code" data-remote-a2a-port>{a2aStatus.port}</code></dd>
                <dd />
              </>
            )}
            {a2aStatus?.listening && (
              <>
                <dt>{t('net.fw.detailLabel')}</dt>
                <dd><FirewallDetailValue c={a2aFw} seenAt={a2aStatus.inboundSeenAt} t={t} /></dd>
                <dd><FirewallDetailActions c={a2aFw} t={t} /></dd>
              </>
            )}
            {a2aStatus?.fingerprint256 && (
              <>
                <dt>{t('remotePage.fingerprint')}</dt>
                <dd><code className="ui-code wmux-remote-wrap" data-remote-fingerprint>{a2aStatus.fingerprint256}</code></dd>
                <dd>
                  <button type="button" className={`ui-icon-btn wmux-remote-icon-btn ${FOCUS_RING}`} aria-label={copied === 'fp' ? t('web.copied') : t('remotePage.copyFingerprint')} title={t('remotePage.copyFingerprint')} onClick={() => copy('fp', a2aStatus.fingerprint256 ?? '')}>
                    <IconCopy size={14} />
                  </button>
                </dd>
              </>
            )}
          </dl>
        )}
      </div>
      {/* The A2A listener's port and firewall problems, under the band. The
          steady "allowed" state lives in Details; here only what needs doing,
          or what a Fix just did. */}
      {(a2aListenFailed || a2aStatus?.listening) && (
        <div className="wmux-remote-fw" data-remote-firewall aria-live="polite">
          {a2aListenFailed && (
            <ListenProblemView
              report={a2aProblem}
              fallback={null}
              onUsePort={(port) => void moveA2aPort(port)}
              busy={busy !== null}
              working={busy === 'a2a-port'}
              repair
              primary={pagePrimaryFree}
              listener="a2a"
              live={false}
              t={t}
            />
          )}
          {/* Inside the live region already: no role="alert" of its own, or it is read twice. */}
          {error?.key === 'a2a-port' && <p className="wmux-remote-row-error">{error.message}</p>}
          {a2aStatus?.listening && (
            <FirewallNoticeView c={a2aFw} listener="a2a" primary={pagePrimaryFree && !a2aListenFailed} quiet seenAt={a2aStatus.inboundSeenAt} live={false} t={t} />
          )}
        </div>
      )}

      <div aria-live="polite" data-remote-needs-live>
        {needsCount > 0 && (
          <section className="wmux-remote-needs" aria-labelledby="remote-needs-title" data-remote-needs>
            <h2 id="remote-needs-title" className="wmux-remote-needs-title">
              {t('remotePage.needs.title')} <span className="wmux-remote-count">{needsCount}</span>
            </h2>
            <ul className="wmux-remote-needs-list">
              {requests.map((l, i) => (
                <A2aLinkRequestRow
                  key={l.linkId}
                  link={l}
                  pcName={pcName(l.remote.hostId)}
                  names={names}
                  localRepo={localRepos[`${l.local.workspaceId}/${l.local.paneId}`]}
                  fingerprint={pcs.find((p) => p.hostId === l.remote.hostId)?.fingerprint ?? null}
                  now={now}
                  primary={i === 0}
                  busy={busy === l.linkId}
                  onAccept={() => a2a && void linkCall(l.linkId, () => a2a.linksAccept(l.linkId))}
                  onReject={() => a2a && void linkCall(l.linkId, () => a2a.linksReject(l.linkId))}
                  t={t}
                />
              ))}
              {offers.map((o, i) => (
                <A2aOfferRow
                  key={o.offerId}
                  offer={o}
                  pcName={pcName(o.hostId)}
                  fingerprint={pcs.find((p) => p.hostId === o.hostId)?.fingerprint ?? null}
                  now={now}
                  primary={requests.length === 0 && i === 0}
                  busy={busy === o.offerId}
                  onAccept={() => setOfferDialog(o)}
                  onDecline={() => a2a?.offersDecline && void linkCall(o.offerId, () => a2a.offersDecline(o.offerId))}
                  t={t}
                />
              ))}
              {feed.held.map((task) => (
                <A2aHeldRow
                  key={task.id}
                  task={task}
                  now={now}
                  busy={busy === task.id}
                  onRetry={() => a2a && void heldCall(task.id, () => a2a.heldRetry(task.id))}
                  onReject={() => a2a && void heldCall(task.id, () => a2a.heldReject(task.id))}
                  t={t}
                />
              ))}
              {changedPcs.map((pc) => (
                <A2aIdentityRow
                  key={pc.hostId}
                  hostId={pc.hostId}
                  name={pc.name}
                  links={feed.links.filter((l) => l.remote.hostId === pc.hostId && l.state !== 'revoked' && l.state !== 'broken').length}
                  confirming={isConfirming('pc', pc.hostId)}
                  busy={busy === `pc:${pc.hostId}`}
                  // Joiner side: the other PC must send a new invite. Server side: this PC sends one.
                  onPairAgain={() => setConnect({ tab: pc.joined ? 'paste' : 'invite' })}
                  onAskRemove={() => setConfirming({ kind: 'pc', id: pc.hostId })}
                  onCancelRemove={() => setConfirming(null)}
                  onRemove={() => void removePc(pc)}
                  t={t}
                />
              ))}
            </ul>
            {error && (requests.some((l) => l.linkId === error.key) || offers.some((o) => o.offerId === error.key) || feed.held.some((x) => x.id === error.key)) && (
              <p className="wmux-remote-row-error" role="alert">{error.message}</p>
            )}
          </section>
        )}
      </div>

      {nothing ? (
        <div className="wmux-remote-empty" data-remote-empty>
          <p>{t('remotePage.emptyBody')}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant={needsCount > 0 ? 'secondary' : 'primary'} size="md" onClick={() => setConnect({})}>{t('remotePage.connect.button')}</Button>
            <Button variant="ghost" size="md" onClick={pairPhone} data-remote-pair-phone-empty>
              <span className="inline-flex items-center gap-1"><IconPlus size={12} />{t('web.phonePairingAdd')}</span>
            </Button>
          </div>
        </div>
      ) : (
        <ul className="wmux-remote-list" aria-label={t('remotePage.connections')} data-remote-list>
          {group('pcs', t('remotePage.groupPcs'), [...pcRows, ...hostRows])}
          {group('phones', t('remotePage.groupPhones'), [...phoneRows, ...endedRows])}
          {group('messages', t('remotePage.groupMessages'), messageRows, t('remotePage.groupMessagesHint'))}
        </ul>
      )}

      {activity.length > 0 && (
        <ul className="wmux-remote-list wmux-remote-activity" aria-label={t('remotePage.activity')} data-remote-activity>
          <li className="wmux-remote-grp"><span>{t('remotePage.activity')}</span></li>
          {activity.map((item) => (
            <li key={item.key} className="wmux-remote-activity-row">
              <span className="truncate">{t(`remotePage.event.${item.kind}`, { name: item.name || t('web.deviceUnnamed') })}</span>
              <span className="wmux-remote-activity-when">{timeAgo(item.at, now)}</span>
            </li>
          ))}
        </ul>
      )}

      {connect && (
        <RemoteConnectDialog
          initialTab={connect.tab}
          initialShare={connect.share}
          onA2aStatus={setA2aStatus}
          // A tick later, so the read follows the Tailscale tab's close (it may turn PC messages off again).
          onClose={() => { setConnect(null); window.setTimeout(() => { void refresh(); }, 0); }}
          onLinkPane={(hostId) => { setConnect(null); setLinkDialog({ hostId }); }}
          onAddOverSsh={() => { setConnect(null); setAddSsh(true); }}
          onLanPaired={() => { void refresh(); }}
        />
      )}
      {addSsh && <AddSshPcDialog onClose={() => { setAddSsh(false); void refresh(); }} />}
      {checkSsh && <SshHostCheckDialog hostId={checkSsh.id} label={checkSsh.label} onClose={() => { setCheckSsh(null); void refresh(); }} />}
      {linkDialog && (
        <A2aLinkDialog
          initialHostId={linkDialog.hostId}
          onClose={() => { setLinkDialog(null); void refresh(); }}
        />
      )}
      {offerDialog && (
        <A2aLinkDialog offer={offerDialog} onClose={() => { setOfferDialog(null); void refresh(); }} />
      )}
      {spawnAsk && (
        <RemoteSpawnAskDialog
          // The newest word from that PC, so a change while the dialog is open shows.
          place={outgoing?.places.find((x) => x.hostId === spawnAsk.place.hostId) ?? spawnAsk.place}
          pcName={spawnAsk.name}
          onClose={() => { setSpawnAsk(null); void refresh(); }}
        />
      )}
      {exposure && (
        <Dialog onClose={() => { setExposure(null); void refresh(); }} width={520} data-testid="remote-exposure">
          <DialogHeader title={t('remotePage.exposureTitle', { name: exposure.name })} closeLabel={t('remotePage.connect.close')} />
          <DialogBody>
            <A2aExposureChecklist hostId={exposure.hostId} pcName={exposure.name} t={t} />
          </DialogBody>
          <DialogFooter>
            <Button variant="secondary" size="md" onClick={() => { setExposure(null); void refresh(); }}>{t('remotePage.connect.done')}</Button>
          </DialogFooter>
        </Dialog>
      )}
    </section>
  );
}
