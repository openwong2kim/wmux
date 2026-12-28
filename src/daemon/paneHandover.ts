/**
 * Panes that move to the next daemon (docs/internal/pane-handover.md).
 *
 * The daemon that ends stops reading its panes and writes down where they are.
 * On Windows it copies them into the pane reaper, which outlives it; the next
 * daemon takes them there and tells the reaper so. On macOS and Linux the next
 * daemon is the same process: the daemon calls execve, and its panes stay its
 * children. All panes move, or none: a daemon that cannot move them all goes
 * on as it was.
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
interface HandoverFile { version: 1; holder: PanesHeld; panes: HandedRecord[] }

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
      try { pane.handover!.resumeOutput(); } catch { /* it exited meanwhile */ }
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

export interface PanesToTake {
  holder: NativePaneHolder;
  /** By session id. */
  panes: Map<string, { pid: number; pane: HandedPane }>;
  /** Every pane was taken or given up: the reaper ends, and with it the copies nobody took. */
  done: () => boolean;
}

/** What the daemon before this one left. Read once: the file is gone afterwards. Null when it left nothing usable. */
export function takePanes(opts: {
  file: string;
  open: (pid: number, created: string) => NativePaneHolder;
  log: (level: 'info' | 'warn', message: string) => void;
}): PanesToTake | null {
  let text: string;
  try { text = fs.readFileSync(opts.file, 'utf8'); } catch { return null; }
  try { fs.unlinkSync(opts.file); } catch (err) {
    // It would be read again by a later daemon, but its holder will be gone then.
    opts.log('warn', `[handover] ${opts.file} could not be removed: ${String(err)}`);
  }
  try {
    const content = parseHandover(JSON.parse(text));
    if (!content) throw new Error('not a handover file');
    const holder = opts.open(content.holder.pid, content.holder.created);
    return {
      holder,
      panes: new Map(content.panes.map((p) => [p.id, { pid: p.pid, pane: { handles: p.handles, partial: Buffer.from(p.partial, 'base64') } }])),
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
  const whole = file.panes.every((p) => typeof p?.id === 'string' && Number.isInteger(p.pid) && typeof p.partial === 'string'
    && Array.isArray(p.handles) && p.handles.every((h) => typeof h === 'string'));
  return whole ? (file as HandoverFile) : null;
}
