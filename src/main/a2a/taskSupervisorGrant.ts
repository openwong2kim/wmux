// The task supervisor grant (shared/a2aTaskSupervisor.ts), as main holds it.
//
// Main's memory is the canonical copy. Settings is its only writer (IPC
// A2A_TASK_SUPERVISOR_SET); a change is in force only once the daemon has
// acknowledged it, and is then stored as a plain file plus a safeStorage-
// sealed copy of the same bytes. The files are read once, at boot, and only a
// plain file that matches its sealed copy is honoured; otherwise there is no
// grant, the files are removed and the person is told once. Nothing reads
// them after boot.
//
// Epochs only rise, across restarts too: each set takes at least the current
// time in milliseconds.

import fs from 'node:fs';
import path from 'node:path';
import { isTaskSupervisorWorkspaceId, parseTaskSupervisorGrant, type TaskSupervisorGrant, type TaskSupervisorSetResult } from '../../shared/a2aTaskSupervisor';
import type { SecretCrypto } from '../factory/secretStore';

export const TASK_SUPERVISOR_FILE = 'a2a-task-supervisor.json';
export const TASK_SUPERVISOR_SEALED_FILE = 'a2a-task-supervisor.sealed';

export const TASK_SUPERVISOR_BOOT_NOTICE =
  'The task supervisor setting was changed outside wmux and is off. Choose it again in Settings.';

export const TASK_SUPERVISOR_STORE_FAILED_NOTICE =
  'The task supervisor setting could not be saved. The previous choice may come back after wmux restarts.';

/** Shown at boot when a stored grant is restored. */
export function taskSupervisorRestoredNotice(workspaceName: string): string {
  return `The task supervisor is "${workspaceName}", as set before wmux restarted. Change it in Settings.`;
}

/** Delay before retry `attempt` (1-based) of a push the daemon did not acknowledge. */
export function taskSupervisorRetryDelayMs(attempt: number): number {
  return Math.min(250 * 2 ** (attempt - 1), 30_000);
}

export interface TaskSupervisorGrantDeps {
  /** The directory holding the two files (the wmux dir). */
  dir: string;
  crypto: SecretCrypto;
  /** Push `grant` to the daemon; resolves on its ack, throws when it is refused or unreachable. */
  send(grant: TaskSupervisorGrant): Promise<void>;
  /** Tell the person (the boot check, a restored grant, a store that could not be undone). */
  notify(text: string): void;
  /** A workspace's name for a notice; its id when unknown. */
  workspaceName?(workspaceId: string): string | undefined;
  log?(message: string): void;
  now?(): number;
  /** Wait before a retry; a timer by default. */
  wait?(ms: number): Promise<void>;
}

interface StoredFile {
  version: 1;
  epoch: number;
  grant: TaskSupervisorGrant;
}

const defaultWait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });

export class TaskSupervisorGrantStore {
  private grant: TaskSupervisorGrant = null;
  private epoch = 0;
  /** Sets run one after another. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Bumped by every push; a retry stops once a newer push exists. */
  private pushSeq = 0;
  /** Workspaces removed this session: never granted again. */
  private readonly removed = new Set<string>();

  constructor(private readonly deps: TaskSupervisorGrantDeps) {}

  private get plainPath(): string { return path.join(this.deps.dir, TASK_SUPERVISOR_FILE); }
  private get sealedPath(): string { return path.join(this.deps.dir, TASK_SUPERVISOR_SEALED_FILE); }

  get(): TaskSupervisorGrant {
    return this.grant;
  }

  /** Read the stored grant once, at boot. Anything but a plain file that matches its sealed copy is no grant. */
  loadAtBoot(): void {
    const plain = readStored(this.plainPath);
    const sealed = readStored(this.sealedPath);
    // Both absent is a first run; a file that exists but cannot be read is not.
    if (plain === ABSENT && sealed === ABSENT) return;
    const stored = this.verify(textOf(plain), textOf(sealed));
    if (stored) {
      this.epoch = stored.epoch;
      this.grant = stored.grant;
      if (stored.grant) {
        const name = this.deps.workspaceName?.(stored.grant.workspaceId) || stored.grant.workspaceId;
        this.deps.notify(taskSupervisorRestoredNotice(name));
      }
      return;
    }
    this.deps.log?.('task supervisor: the stored setting did not match its sealed copy; no supervisor');
    // Removed, so the same files are not honoured at a later boot either.
    this.invalidateStored();
    this.deps.notify(TASK_SUPERVISOR_BOOT_NOTICE);
  }

  private verify(plain: string | null, sealed: string | null): StoredFile | null {
    if (plain === null || sealed === null || this.deps.crypto.state() !== 'ok') return null;
    let unsealed: string;
    try {
      unsealed = this.deps.crypto.decrypt(Buffer.from(sealed, 'base64'));
    } catch {
      return null;
    }
    if (unsealed !== plain) return null;
    try {
      const raw = JSON.parse(plain) as Record<string, unknown>;
      const grant = parseTaskSupervisorGrant(raw?.grant);
      const epoch = raw?.epoch;
      if (raw?.version !== 1 || grant === undefined || typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) return null;
      if (grant && grant.epoch !== epoch) return null;
      return { version: 1, epoch, grant };
    } catch {
      return null;
    }
  }

  private nextEpoch(): number {
    this.epoch = Math.max(this.epoch + 1, Math.floor((this.deps.now ?? Date.now)()));
    return this.epoch;
  }

  /**
   * Settings' SET: `workspaceId` (or null for none). Resolves once the daemon
   * has acknowledged it. A refusal or an unreachable daemon leaves no grant.
   */
  set(workspaceId: unknown): Promise<TaskSupervisorSetResult> {
    return this.enqueue(() => this.applySet(workspaceId));
  }

  private async applySet(workspaceId: unknown): Promise<TaskSupervisorSetResult> {
    if (workspaceId !== null && !isTaskSupervisorWorkspaceId(workspaceId)) {
      return { ok: false, grant: null, error: 'workspaceId must be a workspace id or null' };
    }
    if (workspaceId !== null && this.removed.has(workspaceId)) {
      return { ok: false, grant: null, error: 'that workspace was removed' };
    }
    const next: TaskSupervisorGrant = workspaceId === null ? null : { workspaceId, epoch: this.nextEpoch() };
    if (next === null) this.nextEpoch();
    ++this.pushSeq;
    try {
      await this.deps.send(next);
      if (next !== null && this.removed.has(next.workspaceId)) throw new Error('that workspace was removed');
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.nextEpoch();
      this.grant = null;
      this.persist(null);
      // The daemon may hold the old grant or have applied this one before failing to answer: it is asked for none until it acknowledges.
      void this.pushUntilAcked(null);
      return { ok: false, grant: null, error };
    }
    this.grant = next;
    return { ok: true, grant: next, persisted: this.persist(next) };
  }

  /**
   * Send the grant in force again, retrying until the daemon acknowledges or a
   * newer push replaces it (a daemon that starts holds none, and one that
   * outlived main may hold an old one).
   */
  async resend(): Promise<void> {
    // Started after any set in flight, so it sends the value that set left.
    const started = await this.enqueue(async () => ({ loop: this.pushUntilAcked(this.grant) }));
    await started.loop;
  }

  /** A workspace was removed: the grant naming it ends at once, in memory and on disk; the daemon is told after. */
  clearIfWorkspace(workspaceId: string): void {
    this.removed.add(workspaceId);
    if (this.grant?.workspaceId !== workspaceId) return;
    this.nextEpoch();
    this.grant = null;
    this.persist(null);
    void this.resend();
  }

  /** Send `grant` until acknowledged; stops, unsent, as soon as a newer push exists. */
  private async pushUntilAcked(grant: TaskSupervisorGrant): Promise<void> {
    const seq = ++this.pushSeq;
    const wait = this.deps.wait ?? defaultWait;
    for (let attempt = 1; ; attempt++) {
      if (seq !== this.pushSeq) return;
      try {
        await this.deps.send(grant);
        return;
      } catch (err) {
        this.deps.log?.(`task supervisor: daemon push failed (attempt ${attempt}): ${err instanceof Error ? err.message : String(err)}`);
      }
      await wait(taskSupervisorRetryDelayMs(attempt));
    }
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /**
   * Store `grant` (none included, so the epoch keeps counting) with its sealed
   * copy; true when both were written. Without sealing nothing is stored and a
   * grant is kept in memory only.
   */
  private persist(grant: TaskSupervisorGrant): boolean {
    try {
      if (this.deps.crypto.state() !== 'ok') {
        removeIfPresent(this.plainPath);
        removeIfPresent(this.sealedPath);
        return grant === null;
      }
      const plain = JSON.stringify({ version: 1, epoch: this.epoch, grant } satisfies StoredFile);
      const sealed = this.deps.crypto.encrypt(plain).toString('base64');
      fs.mkdirSync(this.deps.dir, { recursive: true });
      writeFileAtomic(this.sealedPath, sealed);
      writeFileAtomic(this.plainPath, plain);
      return true;
    } catch (err) {
      this.deps.log?.(`task supervisor: could not store the setting: ${err instanceof Error ? err.message : String(err)}`);
      this.invalidateStored();
      return false;
    }
  }

  /** Remove the stored pair, so the next boot finds none; say so when even that fails. */
  private invalidateStored(): void {
    try {
      removeIfPresent(this.plainPath);
      removeIfPresent(this.sealedPath);
    } catch (err) {
      this.deps.log?.(`task supervisor: could not remove the stored setting: ${err instanceof Error ? err.message : String(err)}`);
      this.deps.notify(TASK_SUPERVISOR_STORE_FAILED_NOTICE);
    }
  }
}

const ABSENT = Symbol('absent');
const UNREADABLE = Symbol('unreadable');
type StoredRead = string | typeof ABSENT | typeof UNREADABLE;

function readStored(file: string): StoredRead {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? ABSENT : UNREADABLE;
  }
}

function textOf(read: StoredRead): string | null {
  return typeof read === 'string' ? read : null;
}

function removeIfPresent(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

function writeFileAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

let store: TaskSupervisorGrantStore | null = null;

/** Make main's store and read the stored grant (once, at boot). */
export function initTaskSupervisorGrant(deps: TaskSupervisorGrantDeps): TaskSupervisorGrantStore {
  store = new TaskSupervisorGrantStore(deps);
  store.loadAtBoot();
  return store;
}

export function getTaskSupervisorGrant(): TaskSupervisorGrantStore | null {
  return store;
}
