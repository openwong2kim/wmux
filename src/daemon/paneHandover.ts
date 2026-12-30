/**
 * Panes that move to the next daemon (docs/internal/pane-handover.md).
 *
 * The daemon that ends stops reading its panes and writes down where they are.
 * On Windows it copies them into the pane reaper, which outlives it; the next
 * daemon takes them there and tells the reaper so. On macOS and Linux the next
 * daemon is the same process: the daemon calls execve, and its panes stay its
 * children. All panes move, or none: a daemon that cannot move them all goes
 * on as it was.
 *
 * A Windows daemon that crashes leaves its panes too (standByForCrash): the
 * reaper holds all of each pane from its start and writes the same file. It
 * knows no session ids, so its panes are found by their shells' pids.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { HandedPane, NativePaneHolder, NativeTerminalCore, PanesHeld } from '../shared/nativeTerminalCore';
import type { PtyHandover } from '../shared/terminalPty';

/** How long the reaper keeps panes no daemon has come for. The next daemon takes them within
 *  a second or two of its start; a slow machine during an update gets a minute. */
export const HANDOVER_GRACE_MS = 60_000;
/** How long the output already read may take to reach the rings. */
const LEAVE_TIMEOUT_MS = 3_000;

type Native = Pick<NativeTerminalCore, 'holdPanes' | 'unholdPanes' | 'paneReaperPid'>;

/** Who holds the panes between the two daemons: the reaper, or this process itself. */
export function paneHolding(core: Native, platform: NodeJS.Platform = process.platform): Native {
  if (platform === 'win32') return core;
  return {
    paneReaperPid: () => process.pid,
    holdPanes: () => ({ pid: process.pid, created: '', event: '' }),
    unholdPanes: () => undefined,
  };
}

/** What a daemon turns into on macOS and Linux. */
export interface NextDaemon { file: string; args: string[]; env: Record<string, string> }

/** The caller's description of the next daemon, or null when it is not a whole one. */
export function parseNextDaemon(raw: unknown): NextDaemon | null {
  const next = raw as Partial<NextDaemon> | null | undefined;
  const text = (v: unknown): v is string => typeof v === 'string' && !v.includes('\0');
  if (!next || !text(next.file) || !path.isAbsolute(next.file) || !Array.isArray(next.args) || !next.args.every(text)) return null;
  if (!next.env || typeof next.env !== 'object' || !Object.values(next.env).every(text)) return null;
  return { file: next.file, args: next.args, env: next.env };
}

export interface LeavingPane {
  id: string;
  /** The pane's shell. The next daemon checks that it got this one. */
  pid: number;
  handover?: PtyHandover;
}

interface HandedRecord { id: string; pid: number; handles: string[]; partial: string }
interface HandoverFile { version: 1; crashed?: boolean; holder: PanesHeld; panes: HandedRecord[] }

export type LeaveResult =
  | { ok: true; panes: number; letGo: () => void }
  /** `again`: only just now, e.g. a pane that opened or closed meanwhile. */
  | { ok: false; reason: string; again?: true };

/**
 * Stop reading every pane and leave them with the reaper. On `ok`, nothing may
 * fail any more: the caller saves the rings, calls `letGo` and ends the
 * process. Otherwise every pane is read on, as before the call.
 */
export async function leavePanes(opts: {
  /** Read again after the wait: a pane that came or went meanwhile calls the move off. */
  panes: () => LeavingPane[];
  native: Native;
  file: string;
  /** Asked again after the wait: why the panes may not leave after all, or null. */
  blocker?: () => string | null;
  graceMs?: number;
  leaveTimeoutMs?: number;
}): Promise<LeaveResult> {
  const { native, file } = opts;
  const reaper = native.paneReaperPid?.();
  if (!native.holdPanes || !reaper) return { ok: false, reason: 'no pane reaper runs' };
  const panes = opts.panes();
  const fixed = panes.find((p) => !p.handover);
  if (fixed) return { ok: false, reason: `pane ${fixed.id} cannot move` };

  const given: Array<{ pane: LeavingPane; handed: HandedPane }> = [];
  let holding = false;
  const callOff = (reason: string, again?: true): LeaveResult => {
    if (holding) native.unholdPanes?.();
    for (const { pane, handed } of given) {
      try { pane.handover!.takeBack(reaper, handed); } catch { /* the reaper ended: so did its copies */ }
    }
    for (const pane of panes) {
      // One that exited meanwhile does not throw. This one shows no output until its own next try.
      try { pane.handover!.resumeOutput(); } catch (err) { reason += `; pane ${pane.id} is not read on: ${err instanceof Error ? err.message : String(err)}`; }
    }
    return { ok: false, reason, ...(again ? { again } : {}) };
  };

  let timer: NodeJS.Timeout | undefined;
  let left: boolean;
  try {
    left = await Promise.race([
      Promise.all(panes.map((p) => p.handover!.leaveOutput())).then(() => true),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), opts.leaveTimeoutMs ?? LEAVE_TIMEOUT_MS); }),
    ]);
  } catch (err) {
    return callOff(err instanceof Error ? err.message : String(err));
  } finally { clearTimeout(timer); }
  // From here to the return everything is synchronous: no pane can appear or end unseen.
  const blocked = opts.blocker?.();
  if (blocked) return callOff(blocked);
  if (!left) return callOff('a pane did not stop reading in time', true);
  const now = opts.panes();
  if (now.length !== panes.length || now.some((p, i) => p.pid !== panes[i].pid)) return callOff('the panes changed meanwhile', true);
  try {
    for (const pane of panes) {
      const handed = pane.handover!.handOver(reaper);
      if (!handed) return callOff(`pane ${pane.id} cannot move now`, true);
      given.push({ pane, handed });
    }
    const holder = native.holdPanes(opts.graceMs ?? HANDOVER_GRACE_MS);
    holding = true;
    const content: HandoverFile = {
      version: 1,
      holder,
      panes: given.map(({ pane, handed }) => ({ id: pane.id, pid: pane.pid, handles: handed.handles, partial: handed.partial.toString('base64') })),
    };
    // Written whole beside it first: a cut file must not read as fewer panes.
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(content), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  } catch (err) {
    return callOff(err instanceof Error ? err.message : String(err));
  }
  return {
    ok: true,
    panes: given.length,
    letGo: () => { for (const { pane } of given) pane.handover!.letGo(); },
  };
}

type LeftPane = { pid: number; pane: HandedPane };

export interface PanesToTake {
  holder: NativePaneHolder;
  /** The last daemon crashed: what it had not saved is lost, and so is what only it knew. */
  crashed: boolean;
  /** By session id, or by the shell's pid after a crash. */
  panes: ReadonlyMap<string | number, LeftPane>;
  /** What it left of this session. No two sessions get the same pane. */
  of: (session: { id: string }) => LeftPane | undefined;
  /** Every pane was taken or given up: the reaper ends, and with it the copies nobody took. */
  done: () => boolean;
}

/** The parts of a session record that say whose a pane is. */
type PaneOwner = { id: string; pid: number; state: string; pidCreatedAtFt?: string };

/**
 * After a crash a pane is known by its shell's pid alone, and Windows gives a
 * pid out again: a session that ended long ago can carry it too. So each pane
 * goes to one session, by id: one whose recorded creation time is the
 * shell's, else one without a time to compare, a running one before a
 * suspended one (which a pane that still runs can be marked as).
 */
function ownersAfterCrash(panes: Iterable<LeftPane>, sessions: readonly PaneOwner[], createdAt: (pid: number) => string | null): Map<string, LeftPane> {
  const owners = new Map<string, LeftPane>();
  for (const left of panes) {
    const now = createdAt(left.pid);
    const proven = (s: PaneOwner): boolean => now !== null && s.pidCreatedAtFt === now;
    const runs = (s: PaneOwner): boolean => s.state === 'attached' || s.state === 'detached';
    const [owner] = sessions
      .filter((s) => s.pid === left.pid && s.state !== 'dead' && (proven(s) || now === null || !s.pidCreatedAtFt))
      .sort((a, b) => Number(proven(b)) - Number(proven(a)) || Number(runs(b)) - Number(runs(a)));
    if (owner) owners.set(owner.id, left);
  }
  return owners;
}

/**
 * The shells that go on in a taken pane. No cleanup may stop one of them, also
 * not for another record that names the same pid: an old one, from before
 * Windows gave the pid out again. A pane nobody owns is not among them.
 */
export function keptShellPids(left: Pick<PanesToTake, 'of'> | null, sessions: readonly { id: string; pid: number }[]): ReadonlySet<number> {
  return new Set(left ? sessions.filter((s) => left.of(s)).map((s) => s.pid) : []);
}

/** What the daemon before this one left. Read once: the file is gone afterwards. Null when it left nothing usable. */
export function takePanes(opts: {
  file: string;
  open: (pid: number, created: string) => NativePaneHolder;
  log: (level: 'info' | 'warn', message: string) => void;
  sessions: readonly PaneOwner[];
  /** The creation time (FILETIME) of the process `pid` now, or null when it cannot be read. */
  createdAt: (pid: number) => string | null;
}): PanesToTake | null {
  let text: string;
  try { text = fs.readFileSync(opts.file, 'utf8'); } catch { return null; }
  // Who removes the file has the panes: at the end of its wait the reaper does, and stops them.
  try { fs.unlinkSync(opts.file); } catch (err) {
    opts.log('warn', `[handover] the panes the last daemon left cannot be claimed (${String(err)}); they are restored instead`);
    return null;
  }
  try {
    const content = parseHandover(JSON.parse(text));
    if (!content) throw new Error('not a handover file');
    const holder = opts.open(content.holder.pid, content.holder.created);
    const crashed = content.crashed === true;
    const panes = new Map<string | number, LeftPane>(content.panes.map((p) => [
      crashed ? p.pid : p.id,
      { pid: p.pid, pane: { handles: p.handles, partial: Buffer.from(p.partial, 'base64') } },
    ]));
    const byId: ReadonlyMap<string | number, LeftPane> = crashed ? ownersAfterCrash(panes.values(), opts.sessions, opts.createdAt) : panes;
    return {
      holder,
      crashed,
      panes,
      of: ({ id }) => byId.get(id),
      done: () => holder.taken(content.holder.event),
    };
  } catch (err) {
    opts.log('warn', `[handover] the panes the last daemon left cannot be taken (${err instanceof Error ? err.message : String(err)}); they are restored instead`);
    return null;
  }
}

function parseHandover(raw: unknown): HandoverFile | null {
  const file = raw as Partial<HandoverFile> | null;
  const holder = file?.holder;
  if (file?.version !== 1 || !Array.isArray(file.panes)) return null;
  if (!holder || !Number.isInteger(holder.pid) || typeof holder.created !== 'string' || typeof holder.event !== 'string') return null;
  // The reaper's own file names neither the session nor a cut character.
  const panes = file.crashed === true ? file.panes.map((p) => ({ ...p, id: '', partial: '' })) : file.panes;
  const whole = panes.every((p) => typeof p?.id === 'string' && Number.isInteger(p.pid) && typeof p.partial === 'string'
    && Array.isArray(p.handles) && p.handles.every((h) => typeof h === 'string'));
  return whole ? { ...(file as HandoverFile), panes } : null;
}

/** How long a daemon that took panes from a crashed one must run before a crash of its own leaves them again. */
export const CRASH_LOOP_MS = 60_000;

/**
 * From now on, a crash of this daemon leaves its panes to the next one. A pane
 * whose output crashes the daemon would crash each next one too, so after a
 * crash this waits: a second one soon after ends the panes, as before.
 */
export function standByForCrash(opts: {
  native: Pick<NativeTerminalCore, 'standByForCrash'>;
  file: string;
  daemonJob: () => bigint | null;
  afterCrash: boolean;
  log: (level: 'info' | 'warn', message: string) => void;
  graceMs?: number;
}): void {
  if (!opts.native.standByForCrash) return;
  // Written for a daemon before this one, which did not end by it.
  try { fs.rmSync(`${opts.file}.end`, { force: true }); } catch { /* a crash then ends the panes */ }
  const start = (): void => {
    try {
      opts.native.standByForCrash!(opts.graceMs ?? HANDOVER_GRACE_MS, opts.file, opts.daemonJob()?.toString());
      opts.log('info', '[handover] panes outlive a crash of this daemon');
    } catch (err) {
      opts.log('warn', `[handover] panes end with a crash of this daemon (${err instanceof Error ? err.message : String(err)})`);
    }
  };
  if (opts.afterCrash) setTimeout(start, CRASH_LOOP_MS).unref();
  else start();
}
