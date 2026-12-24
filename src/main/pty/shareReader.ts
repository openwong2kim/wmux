import { spawn, type ChildProcess } from 'node:child_process';
import { packagedNativeHelper } from '../../shared/nativeHelper';
import type { Probe, ProbeAnswer, ProbeIo } from './gitContextWatch';

/**
 * #2407 — reads for the git watcher, off this process's fs threadpool.
 *
 * A read on a WSL share waits on the distro's 9P server. Done here, a hung one
 * holds one of libuv's four fs threads until the server answers, and no
 * deadline or cancel can free it: four hung distros would stall every fs call
 * the daemon (or main) makes. So a share's reads go to a small reader process
 * per distro, which is simply killed when a read misses its deadline and is
 * started again on the next read. A worker thread would not do: the pool is
 * per process.
 *
 * Each reader is a queue: one read at a time is handed to its process, so a
 * wedged distro parks one read, not a pile of them. A read whose caller no
 * longer wants it (the pane closed or moved on) leaves the queue at once and
 * is never handed over.
 *
 * The trade-off is head-of-line blocking within one distro: a read already
 * handed over is not killed when its caller lets go (a pane cd'ing during a
 * walk would otherwise respawn the process on every move), so the next read
 * there waits for its answer or its deadline: at most SHARE_READ_DEADLINE_MS
 * (5 s). Its answer, if one comes, is dropped. Other distros are unaffected.
 */
export interface ProbeReader {
  /**
   * Answers `probe` once the reads queued before it are done. Rejects at once
   * when `signal` aborts (the caller no longer wants it: a queued read is
   * taken out of the queue, one being read is let go), and when the read
   * misses its deadline or the reader dies.
   */
  read(probe: Probe, signal?: AbortSignal): Promise<ProbeAnswer>;
  /** Reads asked for and still wanted: queued, or being read. */
  readonly outstanding: number;
  /** Rejects every read and stops the reader for good. */
  close(): void;
}

/**
 * A reader for one share (a distro name), for one Windows drive or network
 * share (`z:`, `\\server\share`; only the daemon tells them apart), or for
 * every other path ('').
 */
export type ProbeReaderFactory = (share: string) => ProbeReader;

/**
 * How long one read may take, from when it is handed over (not from when it
 * was queued), before it fails and the reader's process is replaced.
 */
export const SHARE_READ_DEADLINE_MS = 5_000;

interface QueuedRead {
  probe: Probe;
  resolve(answer: ProbeAnswer): void;
  reject(error: Error): void;
}

/**
 * The queue every reader shares; a subclass says how one read is answered
 * (`ask`) and what is done with a read that missed its deadline (`abandon`).
 */
abstract class QueuedProbeReader implements ProbeReader {
  private queue: QueuedRead[] = [];
  /** The read handed over, or null once it is let go (its caller cancelled). */
  private reading: QueuedRead | null = null;
  /** A read is handed over and has neither answered nor missed its deadline. */
  private busy = false;
  private deadline: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(private readonly deadlineMs: number) {}

  get outstanding(): number {
    return this.queue.length + (this.reading ? 1 : 0);
  }

  read(probe: Probe, signal?: AbortSignal): Promise<ProbeAnswer> {
    if (this.closed) return Promise.reject(new Error('reader closed'));
    if (signal?.aborted) return Promise.reject(new Error('read cancelled'));
    return new Promise<ProbeAnswer>((resolve, reject) => {
      const onAbort = () => {
        const at = this.queue.indexOf(entry);
        if (at >= 0) this.queue.splice(at, 1);
        else if (this.reading === entry) this.reading = null;
        else return;
        reject(new Error('read cancelled'));
      };
      const done = () => signal?.removeEventListener('abort', onAbort);
      const entry: QueuedRead = {
        probe,
        resolve: (answer) => { done(); resolve(answer); },
        reject: (error) => { done(); reject(error); },
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.queue.push(entry);
      this.next();
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.deadline) clearTimeout(this.deadline);
    const reason = new Error('reader closed');
    const reading = this.reading;
    this.reading = null;
    for (const entry of [...(reading ? [reading] : []), ...this.queue.splice(0)]) entry.reject(reason);
    this.stop();
  }

  /** Answers one read. Called with at most one read out at a time. */
  protected abstract ask(probe: Probe): Promise<ProbeAnswer>;
  /** The read handed over missed its deadline: give up on whatever is reading it. */
  protected abstract abandon(): void;
  /** Stops for good: the reader was closed. */
  protected abstract stop(): void;
  /** Nothing is queued or being read. */
  protected idle(): void { /* nothing to let go by default */ }

  private next(): void {
    if (this.busy || this.closed) return;
    const entry = this.queue.shift();
    if (!entry) { this.idle(); return; }
    this.busy = true;
    this.reading = entry;
    let over = false;
    const finish = (settle: (entry: QueuedRead) => void) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      this.deadline = null;
      this.busy = false;
      // Let go (cancelled) or closed meanwhile: nobody waits on the answer.
      if (this.reading === entry) {
        this.reading = null;
        settle(entry);
      }
      this.next();
    };
    const timer = setTimeout(() => {
      if (over) return;
      this.abandon();
      finish((e) => e.reject(new Error(`no answer within ${this.deadlineMs} ms`)));
    }, this.deadlineMs);
    timer.unref?.();
    this.deadline = timer;
    let asked: Promise<ProbeAnswer>;
    try {
      asked = this.ask(entry.probe);
    } catch (err) {
      asked = Promise.reject(err);
    }
    asked.then(
      (answer) => finish((e) => e.resolve(answer)),
      (error: unknown) => finish((e) => e.reject(error instanceof Error ? error : new Error(String(error)))),
    );
  }
}

/**
 * The reader process. Requests and answers are one JSON object per line,
 * `{id, op, path}` → `{id, answer}`; a path is only ever data, never part of
 * the script. Answers follow the watcher's ProbeAnswer contract. It exits
 * when its stdin closes, so a parent that dies leaves no reader behind.
 */
/** A `tail` probe answers at most this many bytes. */
export const TAIL_MAX_BYTES = 64 * 1024;

export const SHARE_READER_SOURCE = `
'use strict';
const fs = require('fs');
const kind = (st) => (st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other');
const TAIL_MAX_BYTES = ${TAIL_MAX_BYTES};
async function tail(p, from) {
  const fh = await fs.promises.open(p, 'r');
  try {
    const st = await fh.stat();
    const start = Math.max(0, Math.min(Number.isSafeInteger(from) ? from : st.size, st.size));
    const buf = Buffer.alloc(Math.min(TAIL_MAX_BYTES, st.size - start));
    const { bytesRead } = buf.length > 0 ? await fh.read(buf, 0, buf.length, start) : { bytesRead: 0 };
    return JSON.stringify({ size: st.size, ino: st.ino, bytes: buf.subarray(0, bytesRead).toString('base64') });
  } finally {
    await fh.close();
  }
}
async function answer(op, p, from) {
  try {
    if (op === 'tail') return await tail(p, from);
    if (op === 'read') return await fs.promises.readFile(p, 'utf8');
    if (op === 'realpath') return await fs.promises.realpath(p);
    if (op === 'open') { await (await fs.promises.opendir(p)).close(); return 'opened'; }
    return kind(await fs.promises.stat(p));
  } catch (err) {
    if (op !== 'stat') return null;
    return err && (err.code === 'ENOENT' || err.code === 'ENOTDIR') ? 'missing' : 'error';
  }
}
let pending = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  pending += chunk;
  for (let i = pending.indexOf('\\n'); i >= 0; i = pending.indexOf('\\n')) {
    const line = pending.slice(0, i);
    pending = pending.slice(i + 1);
    let req;
    try { req = JSON.parse(line); } catch { continue; }
    if (!req || typeof req.path !== 'string') continue;
    answer(req.op, req.path, req.from).then((a) => process.stdout.write(JSON.stringify({ id: req.id, answer: a }) + '\\n'));
  }
});
// Not process.exit, which waits for a read that is stuck.
process.stdin.on('end', () => process.kill(process.pid, 'SIGKILL'));
process.stdout.on('error', () => process.exit(0));
`;

/**
 * This process's own runtime as plain node, the way the app runs its other
 * helpers: Electron (the daemon's and main's runtime) honours
 * ELECTRON_RUN_AS_NODE, which the RunAsNode fuse keeps available in the
 * packaged app, and a plain node binary ignores it.
 */
function readerCommand(): { command: string; env: NodeJS.ProcessEnv } {
  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  delete env.NODE_OPTIONS;
  return { command: process.execPath, env };
}

/**
 * How often in a row each helper ended, failed to start or stayed silent
 * before it was ready, for every reader in this process. After such a failure
 * the reader's next process is the script; one ready line clears the count,
 * so a passing shortage or a sleep costs one start, while a helper that never
 * works (missing, or older than the subcommand) is left alone after a few.
 * A failure counts only for a try started after the last counted one, so
 * readers that miss the deadline in one slow moment (the host and two WSL
 * distros at once) count once, and the helper is tried again later.
 */
const helperFailures = new Map<string, number>();
const HELPER_MAX_FAILURES = 3;
const helperKey = (helper: readonly string[]): string => helper.join('\0');

/** The packaged native reader's command line, or null in a build that ships none. */
function nativeReaderCommand(): string[] | null {
  const exe = packagedNativeHelper();
  return exe ? [exe, 'path-reader'] : null;
}

/**
 * A reader process for one share, started on first use (see ProbeReader). It
 * is the packaged `wmux-native path-reader` (core/wmux-native/src/path_reader.rs)
 * where the build ships one, else SHARE_READER_SOURCE under this process's own
 * runtime. The native one first writes `{"ready":1}`; until it has, the
 * helper is on trial (see giveUpHelper).
 */
export class ChildProbeReader extends QueuedProbeReader {
  private child: ChildProcess | null = null;
  /** Bumped whenever the process is let go: a retired one is never listened to. */
  private generation = 0;
  private nextId = 0;
  private waiting: { id: number; line: string; resolve(answer: ProbeAnswer): void; reject(error: Error): void } | null = null;
  /** Processes started so far — observability/testing only. */
  starts = 0;
  /** Processes killed for a missed deadline — observability/testing only. */
  kills = 0;

  private idleTimer: NodeJS.Timeout | null = null;
  /** The helper the live process runs, until it says it is ready; else null. */
  private onTrial: readonly string[] | null = null;
  /** The helper just failed: the next process is the script. */
  private scriptNext = false;
  /** The helper's failure count when this reader last started it (see helperFailures). */
  private failuresAtStart = 0;

  /**
   * @param idleMs Lets the process go after this long with nothing to read
   *   (the next read starts a new one). Omitted, it lives until closed or killed.
   * @param helper The native helper's command line, or null for the script.
   *   Defaults to the packaged one, except when a test brings its own script.
   */
  constructor(
    deadlineMs = SHARE_READ_DEADLINE_MS,
    private readonly source = SHARE_READER_SOURCE,
    private readonly idleMs?: number,
    private readonly helper: readonly string[] | null = source === SHARE_READER_SOURCE ? nativeReaderCommand() : null,
  ) {
    super(deadlineMs);
  }

  /** The live process's pid, if one is running — testing only. */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  protected ask(probe: Probe): Promise<ProbeAnswer> {
    this.clearIdle();
    const child = this.child ?? this.start();
    const id = ++this.nextId;
    return new Promise<ProbeAnswer>((resolve, reject) => {
      const line = `${JSON.stringify({ id, op: probe.op, path: probe.path, ...(probe.from !== undefined ? { from: probe.from } : {}) })}\n`;
      this.waiting = { id, line, resolve, reject };
      child.stdin?.write(line);
    });
  }

  /**
   * The process is stuck in the share. Kill it and forget it; the next read
   * starts a new one. Not waiting for its exit on purpose: a process parked
   * in 9P I/O can stay in a terminating state until that I/O returns.
   */
  protected abandon(): void {
    if (!this.child) return;
    this.kills++;
    // Not even its first line in all that time.
    if (this.onTrial) this.helperFailed(this.onTrial);
    this.retire(new Error('reader replaced after a missed deadline'));
  }

  protected stop(): void {
    this.clearIdle();
    this.retire(new Error('reader closed'));
  }

  protected idle(): void {
    if (this.idleMs === undefined || !this.child) return;
    this.clearIdle();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.outstanding === 0) this.retire(new Error('reader idle'));
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private start(): ChildProcess {
    const generation = ++this.generation;
    const { command, env } = readerCommand();
    const failures = this.helper ? helperFailures.get(helperKey(this.helper)) ?? 0 : 0;
    const helper = this.helper && !this.scriptNext && failures < HELPER_MAX_FAILURES ? this.helper : null;
    this.scriptNext = false;
    this.failuresAtStart = failures;
    const [file, ...args] = helper ?? [command, '-e', this.source];
    let child: ChildProcess;
    try {
      child = spawn(file, args, { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch (err) {
      // Some refusals (a file of the wrong format, a Windows policy) throw here
      // instead of raising 'error'.
      if (!helper) throw err;
      this.helperFailed(helper);
      return this.start();
    }
    this.child = child;
    this.onTrial = helper;
    this.starts++;
    let buffered = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (generation !== this.generation) return;
      buffered += chunk;
      for (let i = buffered.indexOf('\n'); i >= 0; i = buffered.indexOf('\n')) {
        const line = buffered.slice(0, i);
        buffered = buffered.slice(i + 1);
        let reply: { id?: unknown; answer?: unknown; ready?: unknown };
        try { reply = JSON.parse(line) as typeof reply; } catch { continue; }
        if (this.onTrial) {
          // Only the ready line ends the trial: other output proves nothing.
          if (reply?.ready !== 1) continue;
          helperFailures.delete(helperKey(this.onTrial));
          this.onTrial = null;
        }
        const waiting = this.waiting;
        if (waiting && reply.id === waiting.id) {
          this.waiting = null;
          waiting.resolve(reply.answer as ProbeAnswer);
        }
      }
    });
    // After a kill, the next write can hit a closed pipe.
    child.stdin?.on('error', () => undefined);
    const gone = () => {
      if (generation !== this.generation) return;
      if (this.onTrial) this.giveUpHelper(this.onTrial);
      else this.retire(new Error('reader exited'));
    };
    child.on('exit', gone);
    child.on('error', gone);
    // Never what keeps this process alive.
    child.unref();
    (child.stdin as unknown as { unref?: () => void } | null)?.unref?.();
    (child.stdout as unknown as { unref?: () => void } | null)?.unref?.();
    return child;
  }

  /** The helper ended before it was ready: the script takes over the read it was given. */
  private giveUpHelper(helper: readonly string[]): void {
    this.helperFailed(helper);
    const waiting = this.waiting;
    this.waiting = null;
    this.retire(new Error('reader exited'));
    if (!waiting) return;
    this.waiting = waiting;
    try {
      this.start().stdin?.write(waiting.line);
    } catch (err) {
      // From an event handler: nobody above to catch it.
      this.waiting = null;
      waiting.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private helperFailed(helper: readonly string[]): void {
    const key = helperKey(helper);
    const failures = helperFailures.get(key) ?? 0;
    // Another reader's try that failed in the same moment already counted.
    if (failures === this.failuresAtStart) helperFailures.set(key, failures + 1);
    this.scriptNext = true;
  }

  /** Lets the process go (killing only this one, by its handle) and fails its read. */
  private retire(reason: Error): void {
    const child = this.child;
    const waiting = this.waiting;
    this.child = null;
    this.waiting = null;
    this.onTrial = null;
    this.generation++;
    waiting?.reject(reason);
    try { child?.kill(); } catch { /* already gone */ }
  }
}

/**
 * The same contract for a path off any share (a host drive), answered in this
 * process: local disk does not hang the pool the way a share can. Also the
 * test seam: `answer` is any ProbeIo.
 */
export class InProcessProbeReader extends QueuedProbeReader {
  constructor(
    private readonly answer: ProbeIo,
    deadlineMs = SHARE_READ_DEADLINE_MS,
  ) {
    super(deadlineMs);
  }

  protected ask(probe: Probe): Promise<ProbeAnswer> {
    return this.answer(probe);
  }

  protected abandon(): void {
    // Nothing to stop: the read is this process's own, and its answer is dropped.
  }

  protected stop(): void {
    // Likewise.
  }
}
