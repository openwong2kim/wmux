// What a bot asked each worker, `<wmuxDir>/factory/task-asks/<taskId>.json`
// (shared/taskAsked.ts): only the bot's own words, not the preset's or
// wmux's notes. Main writes it right before the launch and it lies outside
// the task's folder, which its worker can write to: what the owner reads
// here is what the bot wrote. The folder is closed to workers
// (botWorkerFence.ts) and, with all of wmux's data, to a bot's own tools.
//
// Masked before it is written and again when it is read. Best effort: words
// that cannot be kept never hold up a task. A file goes with its task's row
// in the ledger.
import fs from 'node:fs';
import path from 'node:path';
import { withoutHiddenText } from '../../shared/botTextScan';
import { LEDGER_TERMINAL_RETENTION_MS } from '../../shared/ledger';
import { redactSecrets } from '../../shared/redactSecrets';
import { TASK_ASKED_MAX, type TaskAsked } from '../../shared/taskAsked';
import { redactStoredSecrets } from './secretRedaction';

export const TASK_ASKS_DIRNAME = 'task-asks';
const FILE_RE = /^(wtask-[A-Za-z0-9_-]{1,80})\.json$/;
/** A task's row is written after its launch: a younger file is left alone. */
const SETTLE_MS = 3600_000;

const mask = (text: string): string => redactSecrets(redactStoredSecrets(text));
const clean = (text: string): string => mask(withoutHiddenText(mask(text).replace(/\r\n?/g, '\n'))).trim();

export class TaskAsks {
  constructor(private readonly dir: string, private readonly log: (line: string) => void = (l) => console.warn(l)) {}

  private file(taskId: string): string | null {
    return FILE_RE.test(`${taskId}.json`) ? path.join(this.dir, `${taskId}.json`) : null;
  }

  /** Keep the words a bot starts a task with. */
  keep(taskId: string, words: string): void {
    const text = clean(words);
    if (text) this.write(taskId, { text: text.slice(0, TASK_ASKED_MAX), ...(text.length > TASK_ASKED_MAX ? { cut: true } : {}) });
  }

  /** The bot wrote to the worker again: what is kept is only the start. */
  wroteAgain(taskId: string): void {
    const had = this.read(taskId);
    if (had.ok && !had.later) this.write(taskId, { text: had.text, ...(had.cut ? { cut: true } : {}), later: true });
  }

  read(taskId: string): TaskAsked {
    const file = this.file(taskId);
    if (!file) return { ok: false };
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: unknown; text?: unknown; cut?: unknown; later?: unknown };
      if (raw?.version !== 1 || typeof raw.text !== 'string') return { ok: false };
      return { ok: true, text: clean(raw.text), ...(raw.cut === true ? { cut: true as const } : {}), ...(raw.later === true ? { later: true as const } : {}) };
    } catch {
      return { ok: false };
    }
  }

  /** Drop the files of tasks the ledger has no row of any more. A row of up
   *  to `lostUpTo` may be missing though its task goes on: those files stay
   *  as long after it as an ended task's row would. */
  sweep(has: (taskId: string) => boolean, lostUpTo = 0, now: number = Date.now()): void {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names) {
      const taskId = FILE_RE.exec(name)?.[1];
      if (!taskId || has(taskId)) continue;
      try {
        const file = path.join(this.dir, name);
        const at = fs.statSync(file).mtimeMs;
        if (now - at < SETTLE_MS || (at <= lostUpTo && now - lostUpTo < LEDGER_TERMINAL_RETENTION_MS)) continue;
        fs.rmSync(file, { force: true });
      } catch { /* the next sweep */ }
    }
  }

  private write(taskId: string, body: Record<string, unknown>): void {
    const file = this.file(taskId);
    if (!file) return;
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, JSON.stringify({ version: 1, ...body }), { mode: 0o600 });
    } catch (err) {
      this.log(`[factory] what task ${taskId} was asked is not kept: ${(err as NodeJS.ErrnoException)?.code ?? 'error'}`);
    }
  }
}

let current: TaskAsks | null = null;

/** The running app's store (taskAsksModule.ts), or null. */
export function getTaskAsks(): TaskAsks | null {
  return current;
}

export function setTaskAsks(next: TaskAsks | null): void {
  current = next;
}
