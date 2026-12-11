// The task supervisor grant (shared/a2aTaskSupervisor.ts), as main holds it.
//
// Main's memory is the canonical copy. Settings is its only writer (IPC
// A2A_TASK_SUPERVISOR_SET); a change is in force only once the daemon has
// acknowledged it, and is then stored as a plain file plus a safeStorage-
// sealed copy of the same bytes. The files are read once, at boot, and only a
// plain file that matches its sealed copy is honoured; otherwise there is no
// grant and the person is told once. Nothing reads them after boot.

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

export interface TaskSupervisorGrantDeps {
  /** The directory holding the two files (the wmux dir). */
  dir: string;
  crypto: SecretCrypto;
  /** Push `grant` to the daemon; resolves on its ack, throws when it is refused or unreachable. */
  send(grant: TaskSupervisorGrant): Promise<void>;
  /** Tell the person once (the boot check refused the stored grant). */
  notify(text: string): void;
  log?(message: string): void;
}

interface StoredFile {
  version: 1;
  epoch: number;
  grant: TaskSupervisorGrant;
}

export class TaskSupervisorGrantStore {
  private grant: TaskSupervisorGrant = null;
  private epoch = 0;
  /** Every send runs after the one before it, so the daemon ends with main's latest value. */
  private queue: Promise<unknown> = Promise.resolve();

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
      return;
    }
    this.deps.log?.('task supervisor: the stored setting did not match its sealed copy; no supervisor');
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
    this.epoch += 1;
    const next: TaskSupervisorGrant = workspaceId === null ? null : { workspaceId, epoch: this.epoch };
    try {
      await this.deps.send(next);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.grant = null;
      this.persist(null);
      // The daemon may have applied it before failing to answer: ask it for none too.
      if (next !== null) await this.deps.send(null).catch(() => undefined);
      return { ok: false, grant: null, error };
    }
    this.grant = next;
    return { ok: true, grant: next, persisted: this.persist(next) };
  }

  /** Send the grant in force again (a daemon that starts holds none, and one that outlived main may hold an old one). */
  resend(): Promise<void> {
    return this.enqueue(async () => {
      try {
        await this.deps.send(this.grant);
      } catch (err) {
        this.deps.log?.(`task supervisor: re-send failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  /** A workspace was removed: the grant naming it ends, in memory and on disk before the daemon is told. */
  clearIfWorkspace(workspaceId: string): Promise<void> {
    return this.enqueue(async () => {
      if (this.grant?.workspaceId !== workspaceId) return;
      this.epoch += 1;
      this.grant = null;
      this.persist(null);
      try {
        await this.deps.send(null);
      } catch (err) {
        this.deps.log?.(`task supervisor: clearing on the daemon failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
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

  /** Remove the stored pair after a failed store, so the next boot finds none; say so when even that fails. */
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
