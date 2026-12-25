// === LanLinkServer — isolated net.Server + per-connection state machine (PR-4) ===
//
// The INBOUND network surface. An ISOLATED net.Server (its OWN admission counters,
// NEVER shared with the control-pipe DaemonPipeServer — sharing would let an
// unpaired attacker starve local control RPC, G1) bound to the configured NIC.
// Per-connection lifecycle: ADMITTED -> HANDSHAKE (PAKE or reconnect) -> AEAD.
// AEAD-GATES-ALL-BYTES (G7): zero app/router/inbox processing before the
// handshake completes. Inbound app records terminate in the durable inbox
// (decode -> router -> sanitize -> dedup -> inbox.append -> nudge); there is NO
// RpcContext, NO RpcRouter, NO execute path — the daemon execute-wall (source
// scan over src/daemon/**) proves it structurally.
//
// Imports node builtins + sibling lanlink files + shared types ONLY. No src/main.

import net from 'node:net';
import os from 'node:os';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { LANLINK_CONFIG_CHANGED, type LanLinkController } from './controller';
import { pairWithPeer, sendToPeer } from './client';
import { assertLanBindAddress, enumerateNics } from './bindGuard';
import type { LanLinkInbox } from './inbox';
import { PeerStore } from './peers';
import { FrameReader, encodeFrame, decodeAppMessage, type FrameType } from './wire';
import { AeadSealer, AeadOpener, type Direction, type SessionKeys } from './aead';
import {
  PairingResponder,
  reconnectResponder,
  parseReconnectHello,
  deterministicUuid,
  PAIR_TTL_MS,
  PAIR_FAIL_BURN,
  PIN_LEN,
} from './pairing';
import { admitKind } from './router';
import { sanitizeRemoteText, sanitizeRemotePeerName, hasResidualControl } from './sanitize';
import { readNetCategory, type NetCategoryResult } from './netCategory';
import {
  LANLINK_DEFAULT_PORT,
  type InboxRecord,
  type LanLinkNic,
  type LanLinkRuntimeStatus,
  type LanLinkStopReason,
  type NicInfo,
} from '../../shared/lanlink';

export const DEFAULT_PORT = LANLINK_DEFAULT_PORT;

const HANDSHAKE_TIMEOUT_MS = 5_000; // absolute, NOT reset by byte arrival (slow-loris)
const IDLE_TIMEOUT_MS = 60_000;
const MAX_CONNECTIONS_TOTAL = 8;
const MAX_CONNECTIONS_PER_IP = 2;
const MAX_NEW_CONN_PER_SEC = 10;
const MAX_RECORDS_PER_SEC = 50; // post-AEAD per-connection record-rate cap (paired-peer flood)

const PAKE_HELLO: FrameType = 0x01;
const PAKE2: FrameType = 0x02;
const CONFIRM: FrameType = 0x03;
const RECONNECT_HELLO: FrameType = 0x04;
const RECONNECT2: FrameType = 0x05;
const AEAD_RECORD: FrameType = 0x10;

/** The NIC's address is compared this often (no category read). */
const LIVENESS_MS = 10_000;
/** While listening, the network category is read again this often. */
const RECHECK_MS = 60_000;
/** While refused, the network is read again after these delays, then every 60 s. */
const RETRY_DELAYS_MS = [5_000, 15_000, 60_000];

export interface LanLinkServerDeps {
  inbox: LanLinkInbox;
  controller: LanLinkController;
  nudge: (seq: number) => void;
  peers: PeerStore;
  selfName: string;
  /** Injectable interface snapshot source (tests). Defaults to a live read. */
  ifaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  /** Injectable network-category read (tests). Defaults to readNetCategory: the
   *  Windows connection profile of the address, 'not-applicable' elsewhere. A
   *  rejection means the category could not be read. */
  netCategory?: (ip: string) => Promise<NetCategoryResult>;
  /** Injectable net.createServer (tests). */
  createServer?: (onConn: (s: net.Socket) => void) => net.Server;
  /** Called when the listener's state may have changed (a reconcile finished,
   *  a re-read closed it). The daemon broadcasts it so the UI re-reads status. */
  onStatusChange?: () => void;
}

// 'handshake-reconnect' is intentionally absent: the reconnect path is fully
// synchronous (no scrypt, no event-loop yield), so a connection never rests in an
// intermediate reconnect state — onReconnectHello goes admitted -> aead in one tick.
type ConnState = 'admitted' | 'handshake-pake' | 'aead' | 'dead';

interface Conn {
  socket: net.Socket;
  ip: string;
  state: ConnState;
  reader: FrameReader;
  pumping: boolean;
  deadline: NodeJS.Timeout | null;
  pairing: PairingResponder | null;
  sealer: AeadSealer | null;
  opener: AeadOpener | null;
  peerUuid: string | null;
  recordCount: number;
  recordResetAt: number;
}

function monoNow(): number {
  return performance.now();
}

export class LanLinkServer {
  private readonly deps: LanLinkServerDeps;
  private readonly ifaces: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  private readonly netCategory: (ip: string) => Promise<NetCategoryResult>;
  private readonly createServer: (onConn: (s: net.Socket) => void) => net.Server;

  private status: { enabled: boolean; nic: LanLinkNic | null; port: number | null };
  private server: net.Server | null = null;
  private boundIp: string | null = null;
  private boundPort: number | null = null;
  private livenessTimer: NodeJS.Timeout | null = null;
  private categoryTimer: NodeJS.Timeout | null = null;
  private retryAttempt = 0;
  private pendingPasses = 0;
  private reconcileChain: Promise<void> = Promise.resolve();
  private runtime: Omit<LanLinkRuntimeStatus, 'checking'> = { listening: false, stopReason: null };
  /** The last listen error's code (EADDRINUSE…), reported with a 'listen-failed' stop. */
  private listenErrorCode: string | null = null;
  private lastAttempt: { ip: string | null; port: number | null } = { ip: null, port: null };
  private disposed = false;

  // Admission (ISOLATED — never the control pipe's counters).
  private readonly conns = new Set<Conn>();
  private readonly connsByIp = new Map<string, number>();
  private newConnWindow = { count: 0, resetAt: 0 };

  // Pairing window (server-global; MAX_PAKE_IN_FLIGHT = 1).
  private pairingPin: string | null = null;
  private pairingDeadlineMono: number | null = null;
  private windowFailCount = 0;
  private pakeInFlight = false;

  constructor(deps: LanLinkServerDeps) {
    this.deps = deps;
    this.ifaces = deps.ifaces ?? (() => os.networkInterfaces());
    this.netCategory = deps.netCategory ?? ((ip) => readNetCategory(ip));
    this.createServer = deps.createServer ?? ((onConn) => net.createServer(onConn));
    console.log(
      `[LanLinkServer] network category reader: ${
        deps.netCategory
          ? 'injected'
          : process.platform === 'win32'
            ? 'Windows connection profile'
            : 'none (this OS has no network category)'
      }`,
    );

    const s = deps.controller.getStatus(); // 'changed' does NOT fire at boot — read initial state
    this.status = { enabled: s.enabled, nic: s.nic, port: s.port };
    deps.controller.on(LANLINK_CONFIG_CHANGED, (cfg: { enabled: boolean; nic: LanLinkNic | null; port?: number }) => {
      // Always a fresh object: a pass that awaited the category read compares
      // identities to tell whether the config changed under it.
      this.status = { enabled: cfg.enabled, nic: cfg.nic, port: cfg.port ?? null };
      this.retryAttempt = 0;
      this.scheduleReconcile();
    });
    if (this.status.enabled) this.scheduleReconcile();
  }

  // ── lifecycle (serialized, C14) ─────────────────────────────────────────────

  /** Queue an operation on the one chain every bind, close and category read runs on. */
  private enqueue(op: () => Promise<void>): void {
    this.reconcileChain = this.reconcileChain.then(op).catch((err) => {
      console.error('[LanLinkServer] reconcile failed:', err);
    });
  }

  private scheduleReconcile(): void {
    this.pendingPasses += 1;
    this.enqueue(async () => {
      try {
        await this.doReconcile();
      } finally {
        this.pendingPasses -= 1;
        this.notifyStatus();
      }
    });
  }

  /** Resolves once the chain is idle, including passes queued by the ones it waited for. */
  async settled(): Promise<void> {
    let chain: Promise<void>;
    do {
      chain = this.reconcileChain;
      await chain;
    } while (chain !== this.reconcileChain);
  }

  /** Whether a listener is open, why not when LanLink is on but closed, and whether a pass is still deciding. */
  runtimeStatus(): LanLinkRuntimeStatus {
    return { ...this.runtime, checking: this.pendingPasses > 0 };
  }

  private stayStopped(reason: LanLinkStopReason | null): void {
    this.runtime = { listening: false, stopReason: reason, ...(reason === 'listen-failed' ? { listenErrorCode: this.listenErrorCode } : {}) };
  }

  /** What the firewall probe needs: the bound address and port. */
  firewallFacts(): { listening: boolean; ip: string | null; port: number | null } {
    const listening = this.runtime.listening;
    return { listening, ip: listening ? this.boundIp : null, port: listening ? this.boundPort : null };
  }

  /** The address and port the last bind tried, for a listen-failed explanation. */
  lastBindAttempt(): { ip: string | null; port: number | null } {
    return { ...this.lastAttempt };
  }

  private notifyStatus(): void {
    if (this.disposed) return;
    try {
      this.deps.onStatusChange?.();
    } catch (err) {
      console.warn('[LanLinkServer] status notify failed:', err instanceof Error ? err.message : err);
    }
  }

  private async doReconcile(): Promise<void> {
    // Always close first so a NIC/port/address change rebinds cleanly.
    this.stopWatching();
    await this.closeServer();
    this.listenErrorCode = null;
    this.stayStopped(null);
    const status = this.status;
    const nic = status.nic;
    if (this.disposed || !status.enabled || !nic) return;
    const ip = this.resolveIp(enumerateNics(this.ifaces()), nic);
    // Watch the NIC whether or not this pass listens: an address change (DHCP
    // renew, another network, the NIC coming back) is evaluated again, network
    // category included.
    this.startLiveness(nic, ip);
    if (!ip) {
      console.warn('[LanLinkServer] selected NIC has no live external IPv4 — staying stopped');
      this.stayStopped('no-address');
      return;
    }
    const refused = await this.categoryStopReason(ip);
    // A config change or dispose during the read queued its own reconcile (or
    // ended the server); this pass must not open a listener behind it.
    if (this.disposed || this.status !== status) return;
    if (refused) {
      this.refuse(refused);
      return;
    }
    const snap = this.ifaces();
    if (this.resolveIp(enumerateNics(snap), nic) !== ip) {
      // The address moved while the category was read: evaluate the new one.
      this.scheduleReconcile();
      return;
    }
    let opened = false;
    try {
      opened = await this.listenOn(ip, snap);
    } catch (err) {
      // assertLanBindAddress / listen pre-conditions failed -> stay stopped (C2).
      console.warn('[LanLinkServer] bind aborted, staying stopped:', err instanceof Error ? err.message : err);
    }
    if (opened) return;
    await this.closeServer();
    if (this.disposed) return;
    this.refuse('listen-failed');
  }

  /**
   * Stay closed for `reason` and read the network again later: 5 s, 15 s, then
   * every 60 s. Right after a network change Windows can still be classifying
   * it, and a read can fail once; neither should keep LanLink closed until it
   * is turned off and on. The retry is a full reconcile, so it opens only
   * after a fresh read allows it.
   */
  private refuse(reason: LanLinkStopReason): void {
    this.stayStopped(reason);
    const delay = RETRY_DELAYS_MS[Math.min(this.retryAttempt, RETRY_DELAYS_MS.length - 1)];
    this.retryAttempt += 1;
    this.armCategoryTimer(delay, () => this.scheduleReconcile());
  }

  /**
   * LanLink listens only on a network Windows classifies as Private or Domain.
   * Public, no profile and a failed or timed-out read all keep it closed. macOS and Linux
   * have no such category ('not-applicable'); there the NIC choice is the gate.
   */
  private async categoryStopReason(ip: string): Promise<LanLinkStopReason | null> {
    let category: NetCategoryResult;
    const started = performance.now();
    try {
      category = await this.netCategory(ip);
    } catch (err) {
      console.warn('[LanLinkServer] could not read the network category, staying stopped:', err instanceof Error ? err.message : err);
      return 'network-check-failed';
    }
    console.log(`[LanLinkServer] network category: ${category} (${Math.round(performance.now() - started)} ms)`);
    switch (category) {
      case 'Private':
      case 'Domain':
      case 'not-applicable':
        return null;
      case 'Public':
        console.warn('[LanLinkServer] refusing to listen on a Public-category network');
        return 'network-public';
      default:
        console.warn('[LanLinkServer] the selected NIC has no network profile — staying stopped');
        return 'network-unknown';
    }
  }

  /**
   * The ONLY place net.Server.listen() appears. One pinned ifaces snapshot (C14).
   * Resolves true once the socket is listening, false when it failed or was
   * closed first: `listening` is reported only after the OS accepted the bind.
   */
  private listenOn(ip: string, snap: NodeJS.Dict<os.NetworkInterfaceInfo[]>): Promise<boolean> {
    assertLanBindAddress(ip, snap); // C2 fail-closed — throws to abort, caught by doReconcile
    const port = this.status.port ?? DEFAULT_PORT;
    const server = this.createServer((s) => this.onConn(s));
    // OS-level accept throttle so libuv stops accepting past the cap BEFORE the
    // app-level admission gate allocates a socket + runs onConn — mitigates an
    // accept-flood that would otherwise churn the event loop (G1). Mirrors
    // DaemonPipeServer.maxConnections.
    server.maxConnections = MAX_CONNECTIONS_TOTAL;
    this.server = server;
    this.boundIp = ip;
    this.boundPort = port;
    this.lastAttempt = { ip, port };
    return new Promise((resolve) => {
      let opened = false;
      server.on('error', (err) => {
        // C14: wired BEFORE listen; any listen error -> stop, never wildcard.
        if (!opened) {
          console.warn('[LanLinkServer] listen error, staying stopped:', err.message);
          this.listenErrorCode = (err as NodeJS.ErrnoException).code ?? null;
          resolve(false); // the pass closes it and retries later
          return;
        }
        // A listener that was open failed later. One a later reconcile already
        // replaced is ignored.
        if (this.server !== server) return;
        console.warn('[LanLinkServer] listener error, closing:', err.message);
        this.listenErrorCode = (err as NodeJS.ErrnoException).code ?? null;
        void this.closeServer();
        if (this.disposed) return;
        this.refuse('listen-failed');
        this.notifyStatus();
      });
      server.once('close', () => {
        if (!opened) resolve(false);
      });
      server.once('listening', () => {
        if (this.disposed || this.server !== server) {
          resolve(false);
          return;
        }
        opened = true;
        this.retryAttempt = 0;
        this.runtime = { listening: true, stopReason: null };
        this.armCategoryTimer(RECHECK_MS, () => this.enqueue(() => this.recheck()));
        resolve(true);
      });
      server.listen(port, ip);
    });
  }

  /**
   * While listening, read the network category again every 60 s on the same
   * chain as every reconcile, so reads never overlap and the next one is armed
   * only after this one finishes. A network re-classified to Public while the
   * address stays the same closes the listener here.
   */
  private async recheck(): Promise<void> {
    const server = this.server;
    const ip = this.boundIp;
    const status = this.status;
    if (this.disposed || !server || !ip || !this.runtime.listening) return;
    const refused = await this.categoryStopReason(ip);
    if (this.disposed || this.server !== server || this.status !== status) return;
    if (!refused) {
      this.armCategoryTimer(RECHECK_MS, () => this.enqueue(() => this.recheck()));
      return;
    }
    console.warn('[LanLinkServer] the network no longer allows listening — closing');
    await this.closeServer();
    if (this.disposed) return;
    this.refuse(refused);
    this.notifyStatus();
  }

  private resolveIp(nics: NicInfo[], nic: LanLinkNic): string | null {
    const match = nics.find((n) => n.name === nic.name && n.mac === nic.mac);
    if (!match) return null;
    // Deterministic pick: exclude link-local 169.254/16, then lowest address — so
    // the pairing-time and listen-time addresses agree.
    const usable = match.addresses.filter((a) => !a.startsWith('169.254.')).sort();
    return usable[0] ?? null;
  }

  /**
   * Every 10 s, compare the NIC's live address with the one the last reconcile
   * evaluated (bound or refused). A change reconciles, which reads the network
   * category again. The tick itself never reads the category (that read spawns
   * powershell.exe); the 60 s re-read while listening and the retry while
   * refused do.
   */
  private startLiveness(nic: LanLinkNic, evaluatedIp: string | null): void {
    this.clearLiveness();
    if (this.disposed) return;
    this.livenessTimer = setInterval(() => {
      const ip = this.resolveIp(enumerateNics(this.ifaces()), nic);
      if (ip !== evaluatedIp) {
        // The address changed (DHCP renew, another network) OR the NIC vanished
        // or came back. doReconcile closes any old listener and re-resolves —
        // rebinding to the new address if its network allows it, or staying
        // stopped. Never a wildcard; listenOn re-asserts the address (C2/C14).
        console.warn('[LanLinkServer] selected NIC address changed — reconciling');
        this.retryAttempt = 0;
        this.scheduleReconcile();
      }
    }, LIVENESS_MS);
    this.livenessTimer.unref?.();
  }

  private clearLiveness(): void {
    if (this.livenessTimer) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = null;
    }
  }

  /** One timer for the next category read: the 60 s re-read while listening, or the retry while refused. */
  private armCategoryTimer(ms: number, fire: () => void): void {
    this.clearCategoryTimer();
    if (this.disposed) return;
    this.categoryTimer = setTimeout(() => {
      this.categoryTimer = null;
      fire();
    }, ms);
    this.categoryTimer.unref?.();
  }

  private clearCategoryTimer(): void {
    if (this.categoryTimer) {
      clearTimeout(this.categoryTimer);
      this.categoryTimer = null;
    }
  }

  private stopWatching(): void {
    this.clearLiveness();
    this.clearCategoryTimer();
  }

  private closeServer(): Promise<void> {
    for (const conn of [...this.conns]) this.destroy(conn);
    const server = this.server;
    this.server = null;
    this.boundIp = null;
    this.boundPort = null;
    if (!server) return Promise.resolve();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  dispose(): void {
    this.disposed = true;
    this.cancelPairing();
    this.stopWatching();
    void this.closeServer();
    // AFTER the listener teardown: closing connections runs destroy(), whose own
    // flushSeen would otherwise re-dirty the store behind a dispose that already
    // flushed — once per connection, each a synchronous win32 ACL shell-out.
    this.deps.peers.dispose();
    this.stayStopped(null);
  }

  // ── pairing window (C6) ─────────────────────────────────────────────────────

  enterPairingMode(pin: string, ttlMs: number = PAIR_TTL_MS): void {
    this.pairingPin = pin;
    this.pairingDeadlineMono = monoNow() + ttlMs;
    this.windowFailCount = 0;
  }

  cancelPairing(): void {
    this.pairingPin = null;
    this.pairingDeadlineMono = null;
    this.windowFailCount = 0;
  }

  isPairingActive(): boolean {
    return (
      this.pairingPin !== null &&
      this.pairingDeadlineMono !== null &&
      monoNow() < this.pairingDeadlineMono &&
      this.windowFailCount < PAIR_FAIL_BURN
    );
  }

  pairingStatus(): { active: boolean; expiresInMs: number | null; failCount: number } {
    const active = this.isPairingActive();
    const expiresInMs =
      active && this.pairingDeadlineMono !== null ? Math.max(0, Math.round(this.pairingDeadlineMono - monoNow())) : null;
    return { active, expiresInMs, failCount: this.windowFailCount };
  }

  private noteWindowFailure(): void {
    this.windowFailCount += 1;
    if (this.windowFailCount >= PAIR_FAIL_BURN) this.cancelPairing(); // disarm entirely (C6)
  }

  /** Revoke + destroy live connections of that peer (C13). */
  revokePeer(peerUuid: string): void {
    try {
      this.deps.peers.revoke(peerUuid);
    } finally {
      // In a finally: a store that could not WRITE the revocation still dropped
      // the peer from memory, and cutting its live connections is the half of C13
      // that takes effect immediately. Letting the throw skip this loop would
      // leave a revoked peer streaming records into the inbox.
      for (const conn of [...this.conns]) {
        if (conn.peerUuid === peerUuid) this.destroy(conn);
      }
    }
  }

  // ── control surface (driven by the daemon control pipe) ─────────────────────

  /** Mint a fresh 6-digit PIN and arm the pairing window. */
  beginPairing(): { pin: string; expiresInMs: number | null } {
    this.deps.peers.prepareForPairing(); // throws before a PIN is shown
    const pin = String(crypto.randomInt(0, 1_000_000)).padStart(PIN_LEN, '0');
    this.enterPairingMode(pin);
    return { pin, expiresInMs: this.pairingStatus().expiresInMs };
  }

  /** Paired peers, secrets stripped (for lanlink.peers.list). */
  listPeers(): Array<{ peerUuid: string; peerName: string; pairedAt: number; lastSeenAt: number; burned: boolean }> {
    return this.deps.peers.list().map((p) => ({
      peerUuid: p.peerUuid,
      peerName: p.peerName,
      pairedAt: p.pairedAt,
      lastSeenAt: p.lastSeenAt,
      burned: p.burned,
    }));
  }

  /** OUTBOUND: join a pairing the peer armed (initiator side). */
  joinPeer(host: string, port: number, pin: string): Promise<{ peerUuid: string; peerName: string }> {
    return pairWithPeer({ host, port, pin, selfName: this.deps.selfName, peers: this.deps.peers }).then((r) => ({
      peerUuid: r.peerUuid,
      peerName: r.peerName,
    }));
  }

  /** OUTBOUND: send one read-only message to a paired peer (reconnect + AEAD). */
  async sendMessage(host: string, port: number, peerUuid: string, text: string): Promise<void> {
    await sendToPeer({ host, port, peerUuid, peers: this.deps.peers, selfName: this.deps.selfName, text });
  }

  // ── connection handling ─────────────────────────────────────────────────────

  private onConn(socket: net.Socket): void {
    const ip = socket.remoteAddress ?? 'unknown';
    const now = Date.now();
    if (now > this.newConnWindow.resetAt) this.newConnWindow = { count: 0, resetAt: now + 1000 };
    this.newConnWindow.count += 1;
    if (this.newConnWindow.count > MAX_NEW_CONN_PER_SEC) {
      socket.destroy();
      return;
    }
    if (this.conns.size >= MAX_CONNECTIONS_TOTAL) {
      socket.destroy();
      return;
    }
    if ((this.connsByIp.get(ip) ?? 0) >= MAX_CONNECTIONS_PER_IP) {
      socket.destroy();
      return;
    }

    const conn: Conn = {
      socket,
      ip,
      state: 'admitted',
      reader: new FrameReader(),
      pumping: false,
      deadline: null,
      pairing: null,
      sealer: null,
      opener: null,
      peerUuid: null,
      recordCount: 0,
      recordResetAt: 0,
    };
    this.conns.add(conn);
    this.connsByIp.set(ip, (this.connsByIp.get(ip) ?? 0) + 1);
    // ABSOLUTE handshake deadline — not reset by byte arrival (slow-loris, G1).
    conn.deadline = setTimeout(() => this.destroy(conn), HANDSHAKE_TIMEOUT_MS);
    conn.deadline.unref?.();

    socket.on('data', (chunk: Buffer) => {
      try {
        conn.reader.push(chunk);
      } catch {
        this.destroy(conn); // backlog / frame-size violation (G1)
        return;
      }
      void this.pump(conn);
    });
    socket.on('close', () => this.destroy(conn));
    socket.on('error', () => this.destroy(conn));
  }

  /** Read conn.state through a function boundary so TS does not narrow the literal
   *  across await points (destroy() can flip it to 'dead' during a scrypt await). */
  private isDead(conn: Conn): boolean {
    return conn.state === 'dead';
  }

  private async pump(conn: Conn): Promise<void> {
    if (conn.pumping || this.isDead(conn)) return;
    conn.pumping = true;
    try {
      let frame: { type: FrameType; body: Buffer } | null;
      while (!this.isDead(conn) && (frame = conn.reader.next()) !== null) {
        await this.handleFrame(conn, frame);
      }
    } catch {
      // Broad wall (C11): WireError / any unexpected throw -> destroy, never crash.
      this.destroy(conn);
    } finally {
      conn.pumping = false;
    }
  }

  private async handleFrame(conn: Conn, frame: { type: FrameType; body: Buffer }): Promise<void> {
    switch (conn.state) {
      case 'admitted':
        if (frame.type === PAKE_HELLO) return this.onPakeHello(conn, frame.body);
        if (frame.type === RECONNECT_HELLO) return this.onReconnectHello(conn, frame.body);
        this.destroy(conn); // G7: only handshake-init frames in ADMITTED
        return;
      case 'handshake-pake':
        if (frame.type === CONFIRM) return this.onConfirm(conn, frame.body);
        this.destroy(conn);
        return;
      case 'aead':
        if (frame.type === AEAD_RECORD) return this.onAeadRecord(conn, frame.body);
        this.destroy(conn); // G7: no cleartext handshake frame after AEAD
        return;
      default:
        this.destroy(conn);
    }
  }

  private async onPakeHello(conn: Conn, body: Buffer): Promise<void> {
    // Window-gated BEFORE any crypto (C5/G7): no scrypt on unauthenticated bytes
    // outside an armed window, and only one scrypt in flight.
    if (!this.isPairingActive() || this.pakeInFlight) {
      this.destroy(conn);
      return;
    }
    // Hold pakeInFlight for the ENTIRE scrypt lifetime (C5 fix): a mid-scrypt
    // socket close must NOT free the slot early, or an attacker could close-and-
    // retry to pile unbounded concurrent scrypt jobs onto the libuv pool and
    // starve the machine-local control pipe (G1). The slot is released only after
    // the scrypt promise settles, below — never in destroy().
    this.pakeInFlight = true;
    conn.state = 'handshake-pake';
    conn.pairing = new PairingResponder(this.pairingPin as string, this.deps.selfName);
    let pake2: Buffer;
    try {
      pake2 = await conn.pairing.onHello(body); // scrypt runs here (async threadpool)
    } catch {
      // bad point / DH throw / malformed hello -> unified failure (window-burn).
      this.pakeInFlight = false;
      this.noteWindowFailure();
      this.destroy(conn);
      return;
    }
    this.pakeInFlight = false; // scrypt settled -> the next PAKE may start
    if (this.isDead(conn)) {
      // Closed mid-scrypt: count the abandoned handshake so churn burns the window.
      this.noteWindowFailure();
      return;
    }
    // Re-check the window AFTER the async scrypt (codex): it may have expired (TTL)
    // or been disarmed while scrypt ran — don't continue a handshake into a closed
    // window.
    if (!this.isPairingActive()) {
      this.destroy(conn);
      return;
    }
    this.send(conn, PAKE2, pake2);
  }

  private onConfirm(conn: Conn, body: Buffer): void {
    if (!conn.pairing) {
      this.destroy(conn);
      return;
    }
    let r: ReturnType<PairingResponder['onConfirm']>;
    try {
      r = conn.pairing.onConfirm(body);
    } catch {
      this.noteWindowFailure(); // wrong PIN / MAC mismatch
      this.destroy(conn);
      return;
    }

    // Complete every deterministic, locally fallible response step BEFORE the
    // durable peer commit. In particular, packaged runtimes can throw while
    // constructing ChaCha20-Poly1305 or sealing/encoding the first AEAD record.
    // Persisting first made those failures a permanent responder-only half-pair.
    let opener: AeadOpener;
    let sealer: AeadSealer;
    let responseFrame: Buffer;
    try {
      opener = new AeadOpener(r.sessionKeys.c2sKey, 1);
      sealer = new AeadSealer(r.sessionKeys.s2cKey, 2);
      responseFrame = encodeFrame(AEAD_RECORD, sealer.seal(r.respMac));
    } catch (err) {
      console.error('[LanLinkServer] pairing response preparation failed, not pairing:', err instanceof Error ? err.message : err);
      this.destroy(conn);
      return;
    }

    // Keep a rollback for the remaining synchronous activation/write window. The
    // rollback restores the exact previous store (including a re-pair or an LRU
    // eviction), unlike revoke(peerUuid), which could destroy valid prior state.
    let commit: ReturnType<PeerStore['commitPaired']>;
    try {
      commit = this.deps.peers.commitPaired(r.result);
    } catch (err) {
      console.error('[LanLinkServer] pairing commit failed, not pairing:', err instanceof Error ? err.message : err);
      this.destroy(conn);
      return;
    }

    let stage = 'AEAD activation';
    try {
      this.activateAead(conn, r.result.peerUuid, opener, sealer);
      stage = 'confirmation write';
      if (conn.state === 'dead' || conn.socket.destroyed) throw new Error('connection closed before confirmation write');
      // Use the sealer that prepared responseFrame: its counter is already 1.
      // Constructing a fresh sealer here would reuse nonce/counter 1.
      conn.socket.write(responseFrame);
    } catch (err) {
      let rollbackError: unknown = null;
      try {
        commit.rollback();
      } catch (rollbackErr) {
        rollbackError = rollbackErr;
      }
      if (rollbackError === null) {
        console.error(`[LanLinkServer] pairing ${stage} failed; durable pairing rolled back:`, err instanceof Error ? err.message : err);
      } else {
        console.error(`[LanLinkServer] pairing ${stage} failed and rollback was not durable:`, err instanceof Error ? err.message : err);
        console.error(
          '[LanLinkServer] pairing rollback persistence failed; in-memory state was restored, but the tentative disk generation may survive recovery and reload after restart:',
          rollbackError instanceof Error ? rollbackError.message : rollbackError,
        );
      }
      this.destroy(conn);
    }
  }

  private onReconnectHello(conn: Conn, body: Buffer): void {
    let parsed: ReturnType<typeof parseReconnectHello>;
    try {
      parsed = parseReconnectHello(body);
    } catch {
      this.destroy(conn);
      return;
    }
    const secret = this.deps.peers.secretOf(parsed.peerUuid); // null if missing/burned/revoked
    if (!secret) {
      this.destroy(conn); // before any crypto (C3)
      return;
    }
    try {
      const { sessionKeys, reconnect2Body } = reconnectResponder(secret, parsed.ephPubRaw, parsed.connNonce);
      this.establishAead(conn, parsed.peerUuid, sessionKeys);
      this.send(conn, RECONNECT2, reconnect2Body);
    } catch {
      this.destroy(conn);
    }
  }

  private establishAead(conn: Conn, peerUuid: string, keys: SessionKeys): void {
    // Responder: opens c2s (joiner->host), seals s2c (host->joiner).
    const c2s: Direction = 1;
    const s2c: Direction = 2;
    this.activateAead(conn, peerUuid, new AeadOpener(keys.c2sKey, c2s), new AeadSealer(keys.s2cKey, s2c));
  }

  private activateAead(conn: Conn, peerUuid: string, opener: AeadOpener, sealer: AeadSealer): void {
    conn.opener = opener;
    conn.sealer = sealer;
    conn.peerUuid = peerUuid;
    conn.state = 'aead';
    if (conn.deadline) {
      clearTimeout(conn.deadline);
      conn.deadline = null;
    }
    conn.socket.setTimeout(IDLE_TIMEOUT_MS, () => this.destroy(conn));
  }

  private onAeadRecord(conn: Conn, body: Buffer): void {
    // Post-AEAD per-connection record-rate cap: even an authenticated, paired peer
    // cannot spin synchronous fsync'd inbox appends past this rate.
    const now = Date.now();
    if (now > conn.recordResetAt) {
      conn.recordCount = 0;
      conn.recordResetAt = now + 1000;
    }
    if (++conn.recordCount > MAX_RECORDS_PER_SEC) {
      this.destroy(conn);
      return;
    }
    const peerUuid = conn.peerUuid as string;
    // C13 live-revoke gate: a peer revoked mid-stream stops delivering immediately.
    if (!this.deps.peers.get(peerUuid)) {
      this.destroy(conn);
      return;
    }
    let pt: Buffer;
    try {
      pt = conn.opener!.open(body);
    } catch {
      // crypto failure (tag/replay/short) on an authenticated channel: drop the
      // connection. NOT a per-peer burn — could be transient corruption, and a
      // real peer must not be burned for it.
      this.destroy(conn);
      return;
    }
    let msg: ReturnType<typeof decodeAppMessage>;
    let kind: string;
    try {
      msg = decodeAppMessage(pt);
      kind = admitKind(msg.kind);
    } catch {
      // An AUTHENTICATED peer sent a disallowed/malformed app message -> misbehaving.
      // Bounded by the per-peer steady-state burn (C6) so a paired-but-hostile peer
      // cannot flood garbage indefinitely.
      this.deps.peers.noteSteadyStateAuthFail(peerUuid);
      this.destroy(conn);
      return;
    }
    void kind; // admitted; the inbox stores text only, not the kind
    const text = sanitizeRemoteText(msg.text);
    const peerName = sanitizeRemotePeerName(msg.peerName);
    if (hasResidualControl(text) || hasResidualControl(peerName)) {
      return; // C16 defense-in-depth: drop the record, keep the connection
    }
    const id = deterministicUuid(`${peerUuid}:${msg.senderSeq}`);
    // C8 cross-connection dedup: a duplicate/replayed senderSeq is not re-delivered
    // (the AEAD counter is intra-connection only). Re-ACK with the SAME id so a
    // retrying sender (who didn't get the first ACK) still commits — idempotent.
    if (msg.senderSeq <= this.deps.peers.highWater(peerUuid)) {
      this.send(conn, AEAD_RECORD, conn.sealer!.seal(Buffer.from(JSON.stringify({ ack: id }), 'utf8')));
      return;
    }
    const rec: Omit<InboxRecord, 'seq'> = {
      id,
      origin: 'remote',
      peerName,
      text,
      receivedAt: Date.now(),
      ...(msg.state !== undefined ? { state: msg.state } : {}),
    };
    // Ack ordering (non-negotiable): durable append+fsync BEFORE high-water bump,
    // app-ACK, and nudge.
    const { seq } = this.deps.inbox.append(rec);
    // noteSeen FIRST (#665): it only stages lastSeenAt in memory, so the durable
    // bumpHighWater right after carries it out in the same whole-store write. The
    // other order left a refresh pending after every record — one extra write per
    // connection teardown, which for the message-per-connection send path meant
    // the record still cost two.
    this.deps.peers.noteSeen(peerUuid);
    this.deps.peers.bumpHighWater(peerUuid, msg.senderSeq);
    // App-level AEAD-sealed ACK (after the durable write).
    this.send(conn, AEAD_RECORD, conn.sealer!.seal(Buffer.from(JSON.stringify({ ack: id }), 'utf8')));
    this.deps.nudge(seq);
  }

  private send(conn: Conn, type: FrameType, body: Buffer): void {
    if (conn.state === 'dead' || conn.socket.destroyed) return;
    try {
      conn.socket.write(encodeFrame(type, body));
    } catch {
      this.destroy(conn);
    }
  }

  private destroy(conn: Conn): void {
    if (conn.state === 'dead') return;
    conn.state = 'dead';
    // NOTE: destroy() deliberately does NOT touch pakeInFlight — the slot is owned
    // by onPakeHello for the scrypt lifetime and released there (C5 fix). Freeing
    // it here on a mid-scrypt close is exactly the close-and-retry starvation hole.
    if (conn.deadline) {
      clearTimeout(conn.deadline);
      conn.deadline = null;
    }
    try {
      conn.socket.destroy();
    } catch {
      /* ignore */
    }
    if (this.conns.delete(conn)) {
      const n = (this.connsByIp.get(conn.ip) ?? 1) - 1;
      if (n <= 0) this.connsByIp.delete(conn.ip);
      else this.connsByIp.set(conn.ip, n);
    }
    // Settle the peer's coalesced lastSeenAt now that its stream is over (#665).
    // No-op unless a refresh is actually pending, and flushSeen never throws.
    if (conn.peerUuid) this.deps.peers.flushSeen();
  }

  /** True if a paired peer has a live AEAD connection (PeerStore eviction guard). */
  hasLiveConn(peerUuid: string): boolean {
    for (const c of this.conns) {
      if (c.peerUuid === peerUuid && c.state === 'aead') return true;
    }
    return false;
  }

  // ── test/diagnostic accessors ───────────────────────────────────────────────

  /** Whether the listener is currently bound (test/diagnostics). */
  isListening(): boolean {
    return this.server !== null;
  }

  boundAddress(): { ip: string; port: number } | null {
    return this.boundIp && this.boundPort ? { ip: this.boundIp, port: this.boundPort } : null;
  }
}
