// ─── The owner's inbox marks (shared/inbox.ts) ─────────────────────────────
//
// `<wmuxDir>/factory/inbox-marks.json`: the owner's read, archive and snooze
// marks by inbox key, never the items themselves (main/factory/
// inboxSources.ts gathers those from their own stores at each read). Written
// only by the main window's INBOX_MARK (ipc/handlers/inbox.handler.ts); the
// factory module below starts and stops the store and registers no pipe
// method, so no bot, MCP client or phone reaches it.

import path from 'node:path';
import { INBOX_LIMITS, applyInboxPatch, inboxKeyKind, pruneInboxMarks, type InboxItem, type InboxMark, type InboxMarkPatch, type InboxMarkRefusal } from '../../shared/inbox';
import { registerFactoryRpcModule } from './factoryHost';
import { createFilePersister, readVersionedFile, type FilePersister } from './versionedFile';

export const INBOX_MARKS_FILE_VERSION = 1;

const time = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

/** A stored mark, or null when it is not one. Pure. */
export function cleanInboxMark(raw: unknown): InboxMark | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const at = time(r.at);
  if (at === undefined) return null;
  const mark: InboxMark = { at };
  const read = time(r.read);
  const archived = time(r.archived);
  const snoozeUntil = time(r.snoozeUntil);
  if (read !== undefined) mark.read = read;
  if (archived !== undefined) mark.archived = archived;
  if (snoozeUntil !== undefined) mark.snoozeUntil = snoozeUntil;
  if (typeof r.snoozeSig === 'string' && r.snoozeSig.length > 0 && r.snoozeSig.length <= INBOX_LIMITS.SIG_MAX) mark.snoozeSig = r.snoozeSig;
  return mark;
}

export class InboxMarkStore {
  private marks: Readonly<Record<string, InboxMark>> = {};
  private readonly persister: FilePersister;
  /** Set when the file could not be read: no mark is kept or written, so a
   *  file another build wrote is never overwritten. */
  private unreadable = false;

  constructor(private readonly opts: { file: string }) {
    this.persister = createFilePersister(opts.file, () => ({ version: INBOX_MARKS_FILE_VERSION, marks: this.marks }));
  }

  /** Throws when the file exists but cannot be read (it is then never
   *  written over: the store stays empty and read-only). */
  load(): void {
    let raw: Record<string, unknown> | null;
    try {
      raw = readVersionedFile(this.opts.file, INBOX_MARKS_FILE_VERSION);
    } catch (err) {
      this.unreadable = true;
      throw err;
    }
    if (raw && (!raw.marks || typeof raw.marks !== 'object' || Array.isArray(raw.marks))) {
      // A file of this version whose marks are not a map is not ours to rewrite.
      this.unreadable = true;
      throw new Error(`${this.opts.file} has no marks map`);
    }
    const stored = (raw?.marks ?? {}) as Record<string, unknown>;
    const marks: Record<string, InboxMark> = {};
    for (const [key, value] of Object.entries(stored)) {
      const mark = inboxKeyKind(key) ? cleanInboxMark(value) : null;
      if (mark) marks[key] = mark;
    }
    this.marks = marks;
  }

  get readOnly(): boolean {
    return this.unreadable;
  }

  all(): Readonly<Record<string, InboxMark>> {
    return this.marks;
  }

  /** Apply each patch in order against the items listed now (`itemOf`:
   *  null when the key names nothing listed). One write for the batch. */
  patch(patches: readonly InboxMarkPatch[], itemOf: (key: string) => InboxItem | null, now: number): Array<{ key: string; ok: true } | { key: string; ok: false; code: InboxMarkRefusal }> {
    if (this.unreadable) return patches.map((p) => ({ key: p.key, ok: false as const, code: 'invalid_argument' as const }));
    let marks = this.marks;
    const results: Array<{ key: string; ok: true } | { key: string; ok: false; code: InboxMarkRefusal }> = [];
    for (const p of patches) {
      const r = applyInboxPatch(marks, p, itemOf(p.key), now);
      if (r.ok) {
        marks = r.marks;
        results.push({ key: p.key, ok: true });
      } else {
        results.push({ key: p.key, ok: false, code: r.code });
      }
    }
    if (marks !== this.marks) {
      this.marks = pruneInboxMarks(marks, () => undefined, now);
      this.save();
    }
    return results;
  }

  /** Drop marks past the TTL or whose item is gone (`live`: undefined for a
   *  key whose kind the caller does not list). Writes only on a change. */
  prune(live: (key: string) => boolean | undefined, now: number): void {
    if (this.unreadable) return;
    const next = pruneInboxMarks(this.marks, live, now);
    if (next === this.marks) return;
    this.marks = next;
    this.save();
  }

  private save(): void {
    void this.persister.schedule().catch((err) => console.warn(`[factory] inbox-marks.json write failed: ${String(err)}`));
  }

  flush(): Promise<void> {
    return this.persister.settled();
  }
}

let current: InboxMarkStore | null = null;

export function getInboxMarks(): InboxMarkStore | null {
  return current;
}

/** Test-only. */
export function setInboxMarksForTests(store: InboxMarkStore | null): void {
  current = store;
}

registerFactoryRpcModule('inbox', (_router, deps) => ({
  start() {
    const store = new InboxMarkStore({ file: path.join(deps.wmuxDir(), 'factory', 'inbox-marks.json') });
    try {
      store.load();
    } catch (err) {
      // Listed without marks, and never written: a file this build cannot
      // read (another version) is not overwritten.
      console.warn(`[factory] inbox marks: the file could not be read; marks are read-only: ${String(err)}`);
    }
    current = store;
  },
  async dispose() {
    const store = current;
    current = null;
    await store?.flush();
  },
}));
