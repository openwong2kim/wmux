/**
 * #2398 — the pane shells a daemon started die with it.
 *
 * Nothing tied a pane's process tree to the daemon's lifetime, so a daemon that
 * crashed or was force-killed left every pane shell running (and the wsl.exe
 * of every WSL pane). Each crash made the next start worse: the next daemon
 * spawns a fresh set while the orphans keep their memory.
 *
 * One Job Object per daemon, with KILL_ON_JOB_CLOSE | BREAKAWAY_OK. The daemon
 * holds its only handle (not inheritable, never duplicated), so when the daemon
 * dies for any reason the job closes and Windows ends every process in it.
 *
 * The daemon joins the job itself at startup, before it spawns anything
 * (enter()). Every process it creates from then on is in the job from
 * CreateProcess, and so is everything those start. Assigning each shell after
 * the spawn instead left a gap: node-pty 1.2.0-beta creates the shell inside
 * conptyNative.connect(), once the conout worker is ready, and reports its pid
 * only after the output pipe connects an I/O turn later; anything the shell
 * started before the daemon's contain() ran was never in the job, since
 * AssignProcessToJobObject does not take a process's existing children.
 *
 * So the job holds more than pane shells: the conhost/OpenConsole of each
 * pseudoconsole, chat agents, git and gh helpers, probes. They end with a
 * crashed daemon too, which is what an orphan of a dead daemon would have
 * been anyway. A program that must outlive wmux asks to leave with
 * CREATE_BREAKAWAY_FROM_JOB, which BREAKAWAY_OK allows: the shared Codex
 * app-server that `codex app-server daemon start` launches does exactly that
 * (observed with codex 0.162.1), so it keeps serving other clients.
 *
 * A clean exit (quit, update, B′ replacement) disarms the job the moment it
 * decides to exit, before any shutdown phase that a caller's kill budget could
 * cut short: it clears KILL_ON_JOB_CLOSE, so programs started from a pane on
 * purpose (`start`, a background server) survive it as they always have.
 * Owner decision on #2398 (§6-11): they die only when the daemon crashes or is
 * force-killed.
 *
 * Where the daemon cannot join (an outer job that refuses nesting, a native
 * call that throws), each node-pty pane shell is assigned once it is spawned
 * (contain()), the gap above included. Which process a pid names is checked
 * before it is assigned. node-pty closes its handle on the shell as soon as
 * the shell exits, so a shell that exits at once can free its pid before the
 * session registers, and the pid can then name another process. The job opens
 * the pid and, through that one handle (which pins the process, so the pid
 * cannot change hands meanwhile), requires the process to be the daemon's own
 * child created no earlier than the spawn began: the parent pid from
 * NtQueryInformationProcess, the creation time from GetProcessTimes. Nothing is
 * looked up by pid again and no process snapshot is taken, so a recovery burst
 * of panes costs a few syscalls each. Observed on Windows 11 with node-pty
 * 1.2.0-beta.15, for the in-box ConPTY and the bundled conpty.dll alike: the
 * shell's parent is the daemon (CreateProcess runs in the daemon), and
 * conhost.exe/OpenConsole.exe is its sibling, not its parent. The creation time
 * rules out a process that still names our pid as its parent from before this
 * daemon owned that pid (Windows never re-parents an orphan).
 *
 * Limits of what it guarantees:
 * - A WSL pane's wsl.exe is contained, but not wslhost.exe: that one is a
 *   child of wslservice.exe, not of the pane. The Linux side ends when the
 *   wsl.exe relay closes.
 * - BREAKAWAY_OK lets a program that asks for CREATE_BREAKAWAY_FROM_JOB leave;
 *   without it such a program would fail to start at all.
 * - Per pane only: OpenConsole/conhost are started by CreatePseudoConsole
 *   before the shell exists, so they stay outside (they exit when the daemon's
 *   pseudoconsole handles close), and a shell that cannot be opened,
 *   identified or assigned (an elevated process, one already in a job that
 *   refuses nesting) stays uncontained, as before; the create never fails
 *   over it. A native call that throws turns the job off for the daemon's life
 *   instead of failing the create.
 * The Rust backend puts each pane in its own kill-on-close job already
 * (psuedocon.rs), and creates the pane's shell out of this job where it allows
 * breakaway (#3776): the pane reaper then decides what a crash ends
 * (nativePaneStop.ts). Per pane, the two cannot be mixed, so its panes are
 * skipped by the caller.
 */

export interface JobNative {
  /**
   * A new unnamed job, or null (with the error code) when it cannot be made.
   * Its handle is not inheritable (no security attributes): a child holding
   * one would keep the job open after the daemon died.
   */
  createJob(): { job: bigint } | { error: number };
  /** Set KILL_ON_JOB_CLOSE (always with BREAKAWAY_OK). 0 on success, else the error code. */
  setKillOnClose(job: bigint, kill: boolean): number;
  /** Assign the calling process (the daemon). 0 on success, else the error code. */
  assignSelf(job: bigint): number;
  /** Open a process to identify and assign it. */
  open(pid: number): { handle: bigint } | { error: number };
  /** Parent pid and creation time (FILETIME) of an opened process, read through its handle. */
  identify(handle: bigint): { ppid: number; createdAt: bigint } | { error: string };
  /** Assign an opened process. 0 on success, else the error code. */
  assign(job: bigint, handle: bigint): number;
  close(handle: bigint): void;
  /** The system clock creation times are stamped in (FILETIME, 100 ns units). */
  now(): bigint;
}

/**
 * 'inherit': the daemon is in the job, so is everything it creates.
 * 'per-pane': each node-pty pane shell is assigned after its spawn.
 * 'off': no job (not Windows, koffi missing, the job could not be made).
 */
export type PaneJobMode = 'inherit' | 'per-pane' | 'off';

export interface PaneJob {
  /**
   * At daemon startup, before anything is spawned: make the job and put the
   * daemon in it. Where that is refused, contain() assigns each pane shell
   * instead. Never throws.
   */
  enter(): void;
  /**
   * Read right before a pane shell is spawned and handed to contain(): the
   * shell must be created no earlier. Null where there is no job, or nothing
   * to check (the daemon is in the job). Never throws.
   */
  spawnMark(): bigint | null;
  /** Put a pane shell the daemon just spawned in the job. Never throws. */
  contain(pid: number, spawnMark: bigint | null): void;
  /** The job's handle once the daemon is in it, else null. */
  daemonJob(): bigint | null;
  /** Before a clean exit: closing the job no longer ends what is in it. Never throws. */
  disarm(): void;
  /** Ping diagnostics: how shells join the job, shells in it, and shells it could not take. */
  stats(): { mode: PaneJobMode; contained: number; failed: number };
}

const KILL_ON_JOB_CLOSE = 0x2000;
const BREAKAWAY_OK = 0x800;
/** JobObjectExtendedLimitInformation. */
const EXTENDED_LIMIT_INFORMATION = 9;
/** sizeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION) on 64-bit Windows. */
export const EXTENDED_LIMIT_INFORMATION_SIZE = 144;
/** Offset of BasicLimitInformation.LimitFlags in that struct. */
const LIMIT_FLAGS_OFFSET = 16;
/**
 * PROCESS_SET_QUOTA | PROCESS_TERMINATE, what AssignProcessToJobObject needs,
 * and PROCESS_QUERY_LIMITED_INFORMATION for the identity reads.
 */
const OPEN_ACCESS = 0x0100 | 0x0001 | 0x1000;
/** ProcessBasicInformation. */
const PROCESS_BASIC_INFORMATION_CLASS = 0;
/**
 * sizeof(PROCESS_BASIC_INFORMATION) on 64-bit Windows (x64 and arm64 share the
 * layout): ExitStatus (4, padded to 8), PebBaseAddress, AffinityMask,
 * BasePriority (4, padded to 8), UniqueProcessId, InheritedFromUniqueProcessId.
 */
export const PROCESS_BASIC_INFORMATION_SIZE = 48;
/** Offset of InheritedFromUniqueProcessId, the parent pid. */
export const PARENT_PID_OFFSET = 40;

/** The limit block SetInformationJobObject takes, with only LimitFlags set. */
export function extendedLimitInformation(kill: boolean): Buffer {
  const info = Buffer.alloc(EXTENDED_LIMIT_INFORMATION_SIZE);
  info.writeUInt32LE(kill ? KILL_ON_JOB_CLOSE | BREAKAWAY_OK : BREAKAWAY_OK, LIMIT_FLAGS_OFFSET);
  return info;
}

interface Kernel32 {
  CreateJobObjectW(attributes: null, name: null): bigint;
  SetInformationJobObject(job: bigint, infoClass: number, info: Buffer, length: number): number;
  OpenProcess(access: number, inherit: number, pid: number): bigint;
  AssignProcessToJobObject(job: bigint, process: bigint): number;
  CloseHandle(handle: bigint): number;
  GetCurrentProcess(): bigint;
  GetLastError(): number;
  GetProcessTimes(handle: bigint, creation: Buffer, exit: Buffer, kernel: Buffer, user: Buffer): number;
  GetSystemTimeAsFileTime(out: Buffer): void;
  NtQueryInformationProcess(handle: bigint, infoClass: number, info: Buffer, length: number, returned: null): number;
}

/** The kernel32 and ntdll calls through koffi, or null where they cannot be loaded. */
export function loadJobNative(warn: (message: string) => void): JobNative | null {
  if (process.platform !== 'win32') return null;
  if (process.arch !== 'x64' && process.arch !== 'arm64') return null;
  let k: Kernel32;
  try {
    // Runtime require, external to the bundle like node-pty (winSnapshotNative.ts).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const koffi = require('koffi') as { load(name: string): { func(name: string, result: string, args: string[]): unknown } };
    const kernel32 = koffi.load('kernel32.dll');
    const ntdll = koffi.load('ntdll.dll');
    k = {
      CreateJobObjectW: kernel32.func('CreateJobObjectW', 'int64', ['void *', 'void *']) as Kernel32['CreateJobObjectW'],
      SetInformationJobObject: kernel32.func('SetInformationJobObject', 'int', ['int64', 'int', 'void *', 'uint32']) as Kernel32['SetInformationJobObject'],
      OpenProcess: kernel32.func('OpenProcess', 'int64', ['uint32', 'int', 'uint32']) as Kernel32['OpenProcess'],
      AssignProcessToJobObject: kernel32.func('AssignProcessToJobObject', 'int', ['int64', 'int64']) as Kernel32['AssignProcessToJobObject'],
      CloseHandle: kernel32.func('CloseHandle', 'int', ['int64']) as Kernel32['CloseHandle'],
      GetCurrentProcess: kernel32.func('GetCurrentProcess', 'int64', []) as Kernel32['GetCurrentProcess'],
      GetLastError: kernel32.func('GetLastError', 'uint32', []) as Kernel32['GetLastError'],
      GetProcessTimes: kernel32.func('GetProcessTimes', 'int', ['int64', 'void *', 'void *', 'void *', 'void *']) as Kernel32['GetProcessTimes'],
      GetSystemTimeAsFileTime: kernel32.func('GetSystemTimeAsFileTime', 'void', ['void *']) as Kernel32['GetSystemTimeAsFileTime'],
      NtQueryInformationProcess: ntdll.func('NtQueryInformationProcess', 'int32', ['int64', 'int', 'void *', 'uint32', 'void *']) as Kernel32['NtQueryInformationProcess'],
    };
  } catch (err) {
    warn(`koffi load failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  // GetLastError through koffi reads the failed call's own error: koffi saves
  // the thread's last error after every call it makes and puts it back before
  // the next (2.6.10+), so nothing Node or V8 runs in between can change it.
  const setLimits = (job: bigint, kill: boolean): number => {
    const info = extendedLimitInformation(kill);
    return k.SetInformationJobObject(job, EXTENDED_LIMIT_INFORMATION, info, info.length) ? 0 : k.GetLastError() || -1;
  };
  return {
    createJob() {
      const job = BigInt(k.CreateJobObjectW(null, null));
      if (job === 0n) return { error: k.GetLastError() || -1 };
      const error = setLimits(job, true);
      if (error) {
        k.CloseHandle(job);
        return { error };
      }
      return { job };
    },
    setKillOnClose: setLimits,
    assignSelf: (job) => (k.AssignProcessToJobObject(job, BigInt(k.GetCurrentProcess())) ? 0 : k.GetLastError() || -1),
    open(pid) {
      const handle = BigInt(k.OpenProcess(OPEN_ACCESS, 0, pid));
      return handle === 0n ? { error: k.GetLastError() || -1 } : { handle };
    },
    identify(handle) {
      const basic = Buffer.alloc(PROCESS_BASIC_INFORMATION_SIZE);
      const status = k.NtQueryInformationProcess(handle, PROCESS_BASIC_INFORMATION_CLASS, basic, basic.length, null);
      if (status !== 0) return { error: `NtQueryInformationProcess status 0x${(status >>> 0).toString(16)}` };
      const creation = Buffer.alloc(8);
      if (!k.GetProcessTimes(handle, creation, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8))) {
        return { error: `GetProcessTimes error ${k.GetLastError()}` };
      }
      return { ppid: Number(basic.readBigUInt64LE(PARENT_PID_OFFSET)), createdAt: creation.readBigUInt64LE(0) };
    },
    assign: (job, handle) => (k.AssignProcessToJobObject(job, handle) ? 0 : k.GetLastError() || -1),
    close(handle) {
      k.CloseHandle(handle);
    },
    // GetSystemTimeAsFileTime: the same coarse clock process creation times
    // are stamped in, so a shell created after a mark never reads as earlier.
    now() {
      const out = Buffer.alloc(8);
      k.GetSystemTimeAsFileTime(out);
      return out.readBigUInt64LE(0);
    },
  };
}

export function createPaneJob(opts: {
  log: (level: 'info' | 'warn', message: string) => void;
  /** Tests inject a fake; null disables the job (non-Windows, koffi missing). */
  native?: () => JobNative | null;
  /** The pid a pane shell's parent must be. Defaults to this process. */
  daemonPid?: number;
}): PaneJob {
  const loadNative = opts.native ?? (() => loadJobNative((m) => opts.log('warn', `[pane-job] ${m}`)));
  const daemonPid = opts.daemonPid ?? process.pid;
  let native: JobNative | null | undefined;
  let job: bigint | null = null;
  let disabled = false;
  let armed = true;
  /** The daemon is in the job: what it spawns is in it from CreateProcess. */
  let inherit = false;
  let contained = 0;
  let failed = 0;
  // One line per distinct refusal, so a machine that refuses every pane logs once.
  const reported = new Set<string>();

  const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

  const nativeOrNull = (): JobNative | null => {
    if (native === undefined) native = loadNative();
    if (!native) disabled = true;
    return native;
  };

  const ensureJob = (): bigint | null => {
    if (job !== null || disabled) return job;
    const n = nativeOrNull();
    if (!n) return null;
    const made = n.createJob();
    if ('error' in made) {
      disabled = true;
      opts.log('warn', `[pane-job] could not create the job (error ${made.error}); pane shells are not tied to the daemon`);
      return null;
    }
    job = made.job;
    opts.log('info', '[pane-job] pane shells end with the daemon (kill-on-close job)');
    return job;
  };

  /** A shell left outside the job, logged once per kind of reason. */
  const refuse = (pid: number, kind: string, why: string): void => {
    failed++;
    if (reported.has(kind)) return;
    reported.add(kind);
    opts.log('warn', `[pane-job] pid ${pid} not contained (${why}); it outlives a crashed daemon`);
  };

  /** A native call threw: the job is off for this daemon's life, and the create goes on. */
  const fail = (what: string, err: unknown): void => {
    disabled = true;
    if (reported.has('throw')) return;
    reported.add('throw');
    opts.log('warn', `[pane-job] ${what} threw (${errorText(err)}); pane shells are no longer tied to the daemon`);
  };

  return {
    enter() {
      if (!armed || disabled || inherit) return;
      try {
        const j = ensureJob();
        if (j === null || !native) return;
        const error = native.assignSelf(j);
        if (error === 0) {
          inherit = true;
          opts.log('info', '[pane-job] the daemon is in the job: everything it starts is, from creation');
        } else {
          opts.log('warn', `[pane-job] the daemon could not join the job (error ${error}); pane shells are assigned one by one`);
        }
      } catch (err) {
        // Without a job there is nothing to fall back to.
        if (job === null) fail('creating the job', err);
        else opts.log('warn', `[pane-job] joining the job threw (${errorText(err)}); pane shells are assigned one by one`);
      }
    },
    daemonJob: () => (inherit ? job : null),
    spawnMark() {
      if (disabled || inherit) return null;
      try {
        return nativeOrNull()?.now() ?? null;
      } catch (err) {
        fail('reading the clock', err);
        return null;
      }
    },
    contain(pid, spawnMark) {
      if (!armed || disabled || !Number.isInteger(pid) || pid <= 0) return;
      if (inherit) {
        // Skipped, not repeated: node-pty created the shell from inside the
        // job and asks for no breakaway, so it is a member already. Assigning
        // again would be a no-op that still opens a pid that may have changed
        // hands. Counted as what it is: a shell started inside the job.
        contained++;
        return;
      }
      try {
        const j = ensureJob();
        if (j === null || !native) return;
        if (spawnMark === null) {
          refuse(pid, 'mark', 'its spawn time is unknown');
          return;
        }
        const opened = native.open(pid);
        if ('error' in opened) {
          refuse(pid, `error:${opened.error}`, `error ${opened.error}`);
          return;
        }
        try {
          // Read through the handle assign takes, never by pid again.
          const who = native.identify(opened.handle);
          if ('error' in who) refuse(pid, 'unread', `its parent and creation time cannot be read (${who.error})`);
          else if (who.ppid !== daemonPid) refuse(pid, 'parent', `its parent is pid ${who.ppid}, not the daemon`);
          else if (who.createdAt < spawnMark) refuse(pid, 'created', 'it was created before the spawn');
          else {
            const error = native.assign(j, opened.handle);
            if (error === 0) contained++;
            else refuse(pid, `error:${error}`, `error ${error}`);
          }
        } finally {
          native.close(opened.handle);
        }
      } catch (err) {
        failed++;
        fail(`containing pid ${pid}`, err);
      }
    },
    disarm() {
      armed = false;
      if (job === null || !native) return;
      try {
        let error = native.setKillOnClose(job, false);
        if (error) {
          // Still armed, the exit would end everything the panes started.
          opts.log('warn', `[pane-job] could not disarm the job (error ${error}); trying once more`);
          error = native.setKillOnClose(job, false);
        }
        if (error) opts.log('warn', `[pane-job] could not disarm the job (error ${error}); programs started from panes end with the daemon`);
        else opts.log('info', '[pane-job] disarmed for a clean exit');
      } catch (err) {
        opts.log('warn', `[pane-job] disarming threw (${errorText(err)}); programs started from panes end with the daemon`);
      }
    },
    stats: () => ({ mode: disabled ? 'off' : inherit ? 'inherit' : 'per-pane', contained, failed }),
  };
}
