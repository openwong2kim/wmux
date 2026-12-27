// ─── The record of stored keys' use — `<wmuxDir>/factory/secret-uses/` ──────
//
// One JSON line for each time main gives a stored key or a connection's
// sign-in out, written and synced to disk BEFORE the value is: names, the
// bot, the task, when and what for, never a value. A line that cannot be
// written means the value is not given (secretStore.ts `release`). A line
// cut short (a full disk) is taken back, so the file holds whole lines.
//
// `uses.jsonl` is the newest file; past FILE_MAX_BYTES it becomes
// `uses.1.jsonl`, and so on; the oldest is dropped. A move that fails leaves
// the newest file growing and is tried again at the next line.

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { redactSecrets } from '../../shared/redactSecrets';
import { redactStoredSecrets } from './secretRedaction';
import { KEYS_LOCKED } from './vaultAccess';
import { isVaultLocked } from './vaultLock';

export const SECRET_USES_DIRNAME = 'secret-uses';
export const SECRET_USES_LIMITS = { FILE_MAX_BYTES: 1024 * 1024, FILES: 5, TITLE_MAX: 200 } as const;

export type SecretUsePurpose =
  /** A worker's first launch; its task's worker started again. */
  | 'worker' | 'resume'
  /** The owner's Check on a connection, and a connection in their terminal. */
  | 'connection_check' | 'terminal'
  /** The tools of a signed-in connection, listed before its task starts. */
  | 'tool_list'
  /** A signed-in connection's gateway opened for a worker. */
  | 'worker_connection'
  /** A question a bot's owner asked, looked up in a connected app
   *  (connectors/appReader.ts): once before it, once after with what ran. */
  | 'bot_read';

export interface SecretUse {
  actor: 'bot' | 'owner';
  purpose: SecretUsePurpose;
  botId?: string;
  taskId?: string;
  /** The task's title. */
  title?: string;
  /** Stored keys, by name. */
  items?: readonly string[];
  /** Connections whose sign-in is used, by name. */
  signIns?: readonly string[];
  /** The tools that ran, by name, and how many calls. */
  tools?: readonly string[];
  calls?: number;
  /** The owner was asked about this use: when they said yes, or that they
   *  started the worker again themselves. */
  allowed?: { at: number } | { by: 'owner_resume' };
}

/** One time a bot's worker was given keys or a connection's sign-in: names only. */
export interface BotKeyUse {
  at: number;
  taskId?: string;
  title?: string;
  items: string[];
  signIns: string[];
}

/** The purposes that give something to a bot's worker. */
const GIVEN_TO_WORKER: ReadonlySet<unknown> = new Set<SecretUsePurpose>(['worker', 'resume', 'worker_connection']);
const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((n): n is string => typeof n === 'string') : []);

type Fs = Pick<typeof fs, 'mkdirSync' | 'openSync' | 'fstatSync' | 'readSync' | 'writeSync' | 'fsyncSync' | 'ftruncateSync' | 'closeSync' | 'renameSync' | 'lstatSync' | 'readFileSync'>;

/** A title as a line holds it: stored values are masked as the title has them
 *  (also wrapped over two lines), without the indent of a wrapped line, and
 *  with the white space joined (a value that has spaces of its own). */
function cleanTitle(raw: string | undefined): string {
  if (!raw) return '';
  const unindented = redactStoredSecrets(raw).replace(/\s*[\r\n\u2028\u2029]\s*/g, '\n');
  return redactSecrets(redactStoredSecrets(redactStoredSecrets(unindented).replace(/\s+/g, ' ').trim())).slice(0, SECRET_USES_LIMITS.TITLE_MAX);
}

type UseLine = Record<string, unknown> & { id: string; at: number };

export class SecretUseLog {
  private readonly rotated = new Map<string, { lines: UseLine[]; tornUpTo: number }>();

  constructor(
    private readonly dir: string,
    private readonly now: () => number = Date.now,
    private readonly io: Fs = fs,
    private readonly warn: (msg: string) => void = (m) => console.warn(`[factory] secret uses: ${m}`),
  ) {}

  /** Record one use. Its id, or null when it is not on disk: then nothing
   *  may be given out. */
  record(use: SecretUse): string | null {
    const id = randomBytes(6).toString('hex');
    const title = cleanTitle(use.title);
    return this.write({
      v: 1, id, at: this.now(), actor: use.actor, purpose: use.purpose,
      ...(use.botId ? { botId: use.botId } : {}), ...(use.taskId ? { taskId: use.taskId } : {}), ...(title ? { title } : {}),
      ...(use.items?.length ? { items: [...use.items] } : {}), ...(use.signIns?.length ? { signIns: [...use.signIns] } : {}),
      ...(use.tools?.length ? { tools: [...use.tools] } : {}), ...(use.calls !== undefined ? { calls: use.calls } : {}),
      ...(use.allowed ? { allowed: use.allowed } : {}),
    }) ? id : null;
  }

  /** A line for a use the owner was asked about that did not happen: they
   *  said no, or the question ended unanswered. Best effort. */
  notAllowed(ask: { botId: string; items: readonly string[]; titles: readonly string[]; outcome: 'refused' | 'lapsed' }): void {
    this.write({ v: 1, id: randomBytes(6).toString('hex'), at: this.now(), actor: 'bot', botId: ask.botId, items: [...ask.items], title: cleanTitle(ask.titles.join(', ')), outcome: ask.outcome });
  }

  /** A later line for the use `id`: its worker's launch reported a failure.
   *  Best effort. */
  launchFailed(id: string): void {
    this.write({ v: 1, id, at: this.now(), outcome: 'launch_failed' });
  }

  /** The task's worker starts in a new pane, its old one gone, or its pane
   *  came back as a fresh shell: what the old shell was given is held no
   *  longer. False: that could not be written. */
  paneReplaced(taskId: string): boolean {
    return !this.tasksGivenKeys().has(taskId) || this.write({ v: 1, id: randomBytes(6).toString('hex'), at: this.now(), taskId, outcome: 'pane_replaced' });
  }

  /** Whether a line can be written now (as much as the longest one is
   *  written and taken back): asked before a task is prepared, so that a
   *  refusal leaves no task folder behind. */
  writable(): boolean {
    return this.append(Buffer.alloc(2048, 0x20), true);
  }

  /** The tasks whose workers were given keys, as far back as the files go: a
   *  launch that reported a failure left none. */
  tasksGivenKeys(): Set<string> {
    return new Set(this.keysGiven().keys());
  }

  /** Those tasks, each with the names of the keys its worker was given. */
  keysGiven(): Map<string, string[]> {
    const uses = new Map<string, { taskId: string; items: string[] }>();
    for (let n = SECRET_USES_LIMITS.FILES - 1; n >= 0; n -= 1) {
      let text: string;
      try {
        text = this.io.readFileSync(this.file(n), 'utf8');
      } catch {
        continue;
      }
      for (const line of text.split('\n')) {
        let l: { id?: unknown; taskId?: unknown; items?: unknown; purpose?: unknown; outcome?: unknown };
        try {
          l = JSON.parse(line) ?? {};
        } catch {
          continue;
        }
        if (typeof l.id !== 'string') continue;
        if (l.outcome === 'launch_failed') uses.delete(l.id);
        else if (l.outcome === 'pane_replaced') {
          for (const [id, u] of uses) if (u.taskId === l.taskId) uses.delete(id);
        }
        else if ((l.purpose === 'worker' || l.purpose === 'resume') && typeof l.taskId === 'string' && Array.isArray(l.items) && l.items.length > 0) uses.set(l.id, { taskId: l.taskId, items: l.items.filter((n): n is string => typeof n === 'string') });
      }
    }
    const given = new Map<string, string[]>();
    for (const u of uses.values()) given.set(u.taskId, [...new Set([...(given.get(u.taskId) ?? []), ...u.items])]);
    return given;
  }

  /** What the workers of one bot were given since `after`, for the owner's
   *  Activity list: a use whose launch failed is none (`failedToo`: it is one),
   *  one the owner refused neither. `since`: older lines were dropped, or one of them could not be
   *  read; `unread`: a file could not be. Newest file first, so that a move meanwhile makes a
   *  line read twice (once kept), never missed. */
  async usesOfBot(botId: string, after: number, failedToo = false): Promise<{ uses: BotKeyUse[]; since?: number; unread?: true }> {
    const uses = new Map<string, BotKeyUse>();
    const failed = new Set<string>();
    let unread = false;
    let tornUpTo = 0;
    let oldest = Infinity;
    let files = 0;
    for (let n = 0; n < SECRET_USES_LIMITS.FILES; n += 1) {
      let read: { lines: UseLine[]; tornUpTo: number };
      try {
        read = await this.linesOf(n);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') unread = true;
        continue;
      }
      files += 1;
      tornUpTo = Math.max(tornUpTo, read.tornUpTo);
      for (const l of read.lines) {
        const { id, at } = l;
        oldest = Math.min(oldest, at);
        if (l.outcome === 'launch_failed') failed.add(id);
        if (l.botId !== botId || at < after || !GIVEN_TO_WORKER.has(l.purpose)) continue;
        uses.set(id, {
          at,
          ...(typeof l.taskId === 'string' ? { taskId: l.taskId } : {}),
          ...(typeof l.title === 'string' ? { title: cleanTitle(l.title) } : {}),
          items: names(l.items),
          signIns: names(l.signIns),
        });
      }
    }
    if (!failedToo) for (const id of failed) uses.delete(id);
    const since = Math.max(tornUpTo, files >= SECRET_USES_LIMITS.FILES ? oldest : 0);
    return {
      uses: [...uses.values()].sort((a, b) => b.at - a.at),
      ...(since > after ? { since } : {}),
      ...(unread ? { unread: true as const } : {}),
    };
  }

  /** When a bot last read each connected app itself (`bot_read` with calls), by
   *  the connection's name. A file that cannot be read ends the search: what is
   *  only in older ones may not be the last. */
  async lastReads(botId: string): Promise<Record<string, number>> {
    const last = new Map<string, number>();
    for (let n = 0; n < SECRET_USES_LIMITS.FILES; n += 1) {
      let lines: UseLine[];
      try {
        ({ lines } = await this.linesOf(n));
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        break;
      }
      for (const l of lines) {
        if (l.botId !== botId || l.purpose !== 'bot_read' || !(Number(l.calls) > 0)) continue;
        for (const name of names(l.signIns)) last.set(name, Math.max(l.at, last.get(name) ?? 0));
      }
    }
    return Object.fromEntries(last);
  }

  /** The lines of file `n`. A rotated one is not written again: it is read
   *  once, also after it moved a number up. */
  private async linesOf(n: number): Promise<{ lines: UseLine[]; tornUpTo: number }> {
    // One handle for both: a rotation in between would name another file's.
    const fh = await fs.promises.open(this.file(n), 'r');
    let key: string;
    let text: string;
    let writtenBy: number;
    try {
      const st = await fh.stat();
      key = `${st.ino}:${st.size}:${st.mtimeMs}`;
      const known = n > 0 ? this.rotated.get(key) : undefined;
      if (known) return known;
      writtenBy = st.mtimeMs;
      text = await fh.readFile('utf8');
    } finally {
      await fh.close();
    }
    const read: { lines: UseLine[]; tornUpTo: number } = { lines: [], tornUpTo: 0 };
    let torn = false;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const l = JSON.parse(line) as UseLine;
        if (typeof l?.id !== 'string' || typeof l.at !== 'number') throw new Error('not a use');
        read.lines.push(l);
        // Each line is written as it happens: a torn one before this one was.
        if (torn) read.tornUpTo = l.at;
        torn = false;
      } catch {
        torn = true;
      }
    }
    if (torn) read.tornUpTo = writtenBy;
    if (n > 0) {
      this.rotated.set(key, read);
      while (this.rotated.size >= SECRET_USES_LIMITS.FILES) this.rotated.delete(this.rotated.keys().next().value as string);
    }
    return read;
  }

  private file(n: number): string {
    return path.join(this.dir, n === 0 ? 'uses.jsonl' : `uses.${n}.jsonl`);
  }

  private write(line: Record<string, unknown>): boolean {
    return this.append(Buffer.from(`${JSON.stringify(line)}\n`, 'utf8'), false);
  }

  private append(line: Buffer, probe: boolean): boolean {
    let fd: number | null = null;
    try {
      this.io.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      fd = this.open();
      let size = this.io.fstatSync(fd).size;
      if (!probe && size > 0 && size + line.length > SECRET_USES_LIMITS.FILE_MAX_BYTES) {
        this.io.closeSync(fd);
        fd = null;
        this.rotate();
        fd = this.open();
        size = this.io.fstatSync(fd).size;
      }
      // After a line a crash cut short, on a line of its own.
      const last = Buffer.alloc(1);
      const torn = size > 0 && this.io.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
      const bytes = torn ? Buffer.concat([Buffer.from('\n'), line]) : line;
      try {
        for (let done = 0; done < bytes.length;) {
          const n = this.io.writeSync(fd, bytes, done, bytes.length - done, size + done);
          if (n <= 0) throw new Error('nothing written');
          done += n;
        }
        this.io.fsyncSync(fd);
      } catch (err) {
        try { this.io.ftruncateSync(fd, size); } catch { /* the next line starts on its own */ }
        throw err;
      }
      if (probe) this.io.ftruncateSync(fd, size);
      return true;
    } catch (err) {
      this.warn(`not written: ${(err as NodeJS.ErrnoException)?.code ?? 'error'}`);
      return false;
    } finally {
      if (fd !== null) {
        try { this.io.closeSync(fd); } catch { /* the line is synced */ }
      }
    }
  }

  private open(): number {
    return this.io.openSync(this.file(0), fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600);
  }

  private exists(n: number): boolean {
    try {
      this.io.lstatSync(this.file(n));
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
    }
  }

  /** Move each file one number up, into the lowest free number: a move cut
   *  short leaves a gap, and the next one fills it without moving (and
   *  losing) the older files again. */
  private rotate(): void {
    let free = 1;
    while (free < SECRET_USES_LIMITS.FILES - 1 && this.exists(free)) free += 1;
    for (let n = free - 1; n >= 0; n -= 1) {
      try {
        this.io.renameSync(this.file(n), this.file(n + 1));
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') continue;
        this.warn(`not rotated: ${code ?? 'error'}`);
        return;
      }
    }
  }
}

let current: SecretUseLog | null = null;

/** The running app's log (set with the key store), or null. */
export function getSecretUseLog(): SecretUseLog | null {
  return current;
}

export function setSecretUseLog(next: SecretUseLog | null): void {
  current = next;
}

/** Record a use of a connection's sign-in. False: do not use it
 *  (signInNotUsed says why). */
export function recordSignInUse(use: SecretUse): boolean {
  return !isVaultLocked() && !!current && current.record(use) !== null;
}

/** What a recorded use came to, once it is over: gives nothing out, so it is
 *  written after Lock all too. Best effort. */
export function noteSignInUsed(use: SecretUse): void {
  current?.record(use);
}

/** Why a sign-in is not used: the owner's lock, else its record. */
export function signInNotUsed(): string {
  return isVaultLocked() ? KEYS_LOCKED : SIGN_IN_USE_UNRECORDED;
}

export const SIGN_IN_USE_UNRECORDED = 'the record of its use (factory/secret-uses) cannot be written, for example on a full disk; tell the owner';
