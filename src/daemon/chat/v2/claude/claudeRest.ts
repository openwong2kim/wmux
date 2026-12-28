// Whether an idle Claude process may be stopped and its conversation resumed
// later with nothing lost (ChatV2Driver.canRest). The driver feeds it every
// stdout record; it remembers only what a new `claude --resume` would not
// bring back:
//   - work still running in the process: every task Claude reports, also the
//     `ambient` ones the driver leaves out of the transcript, and a turn
//     Claude opened by itself (a scheduled prompt);
//   - prompts it scheduled: a cron or wakeup fires only while the process is
//     up. Claude restores them on a resume, so the saved conversation is read
//     for them too, not only this process's calls;
//   - what an MCP server keeps in memory: its servers end with the process (a
//     browser server's page and sign-in), so one this process has used stays;
//   - state a start resets: a permission mode or folder other than the
//     chat's, and what a typed `/model` or the like changed.
// Measured on Claude Code 2.1.358 over stream-json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import {
  assistantToolUses,
  isSubagentMessage,
  isTerminalAgentTaskStatus,
  parseJsonLine,
  parseTaskNotification,
  parseTaskStarted,
  parseTaskUpdated,
  stringField,
  asRecord,
} from './claudeProtocol';

/** Tools whose effect lives only as long as the process, or moves the session elsewhere. */
const HOLDING_TOOLS: readonly string[] = ['CronCreate', 'ScheduleWakeup', 'EnterWorktree', 'TeamCreate'];
/** wmux's own MCP server keeps nothing itself: what its tools act on lives in the app. */
const OWN_MCP_PREFIX = 'mcp__wmux__';
/** Commands that change the running session and not the chat's own settings. */
const SESSION_COMMAND = /^\s*\/(?:model|effort|fast|add-dir|cd|permissions|config|output-style)\b/;

export class ClaudeRestGuard {
  /** Every unfinished task, by whether it outlives the turn that began it. */
  private readonly tasks = new Map<string, boolean>();
  private turnOpen = false;
  private held = false;
  private permissionMode: string | undefined;
  private cwd: string | undefined;

  /** `expectedMode`: the permission mode the process was started with. */
  constructor(private readonly expectedMode: string) {}

  /** A turn is on its way to Claude. */
  noteSend(text: string): void {
    this.turnOpen = true;
    if (SESSION_COMMAND.test(text)) this.held = true;
  }

  note(rec: Record<string, unknown>): void {
    const type = stringField(rec, 'type');
    if (type === 'assistant') {
      if (madeHoldingCall(rec) || usedMcpServer(rec)) this.held = true;
      return;
    }
    if (type === 'result') {
      if (isSubagentMessage(rec)) return;
      this.turnOpen = false;
      // What was not left in the background ended with the turn, whether or not Claude said so.
      for (const [id, stays] of this.tasks) if (!stays) this.tasks.delete(id);
      return;
    }
    if (type !== 'system') return;
    const subtype = stringField(rec, 'subtype');
    if (subtype === 'init') {
      this.turnOpen = true;
      const cwd = stringField(rec, 'cwd');
      this.cwd ??= cwd;
      if (cwd !== this.cwd) this.held = true;
    }
    if (subtype === 'init' || subtype === 'status') this.permissionMode = stringField(rec, 'permissionMode') ?? this.permissionMode;
    if (subtype === 'background_tasks_changed') {
      this.tasks.clear();
      for (const row of Array.isArray(rec.tasks) ? rec.tasks : []) {
        const id = stringField(asRecord(row) ?? {}, 'task_id');
        if (id) this.tasks.set(id, true);
      }
      return;
    }
    const started = parseTaskStarted(rec);
    if (started) {
      this.tasks.set(started.taskId, started.ambient || started.backgrounded || this.tasks.get(started.taskId) === true);
      return;
    }
    const updated = parseTaskUpdated(rec);
    if (updated) {
      if (isTerminalAgentTaskStatus(updated.status)) this.tasks.delete(updated.taskId);
      else if (updated.backgrounded !== undefined && this.tasks.has(updated.taskId)) this.tasks.set(updated.taskId, updated.backgrounded);
      return;
    }
    const notice = parseTaskNotification(rec);
    if (notice) this.tasks.delete(notice.taskId);
  }

  /** Nothing runs, is scheduled or was changed in the process, as far as it said. */
  get quiet(): boolean {
    return !this.held && !this.turnOpen && this.tasks.size === 0
      && (this.permissionMode === undefined || this.permissionMode === this.expectedMode);
  }
}

/**
 * Whether Claude saved conversation `sessionId` where `--resume` finds it
 * (`<config dir>/projects/<folder>/<id>.jsonl`), with no call in it that
 * scheduled a prompt or moved the session (HOLDING_TOOLS). False when it
 * cannot be read: a person can switch saving off (`cleanupPeriodDays: 0`) or
 * delete the file.
 */
export async function claudeConversationSaved(sessionId: string, env: Record<string, string>): Promise<boolean> {
  const configDir = env.CLAUDE_CONFIG_DIR || path.join(env.HOME || env.USERPROFILE || os.homedir(), '.claude');
  const projects = path.join(configDir, 'projects');
  try {
    // The folder's name is Claude's own encoding of the cwd; the id is unique, so it is looked for in each.
    for (const project of await fs.promises.readdir(projects)) {
      const file = path.join(projects, project, `${sessionId}.jsonl`);
      const stat = await fs.promises.stat(file).catch(() => null);
      if (stat?.isFile() && stat.size > 0) return !(await holdsCall(file));
    }
  } catch { /* unreadable: not known to be saved */ }
  return false;
}

/** Whether an assistant message in the file made one of the calls. Claude also saves its tool definitions there, which name every tool. */
async function holdsCall(file: string): Promise<boolean> {
  const input = fs.createReadStream(file, { encoding: 'utf8' });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!HOLDING_TOOLS.some((name) => line.includes(`"${name}"`))) continue;
      const rec = parseJsonLine(line);
      if (rec && madeHoldingCall(rec)) return true;
    }
    return false;
  } finally {
    lines.close();
    // close() only pauses it: left open when the scan ends early.
    input.destroy();
  }
}

function madeHoldingCall(rec: Record<string, unknown>): boolean {
  return stringField(rec, 'type') === 'assistant' && assistantToolUses(rec).some((use) => HOLDING_TOOLS.includes(use.name));
}

/** A call to an MCP server other than wmux's own. Only this process's calls count: servers of an earlier one are gone. */
function usedMcpServer(rec: Record<string, unknown>): boolean {
  return assistantToolUses(rec).some((use) => use.name.startsWith('mcp__') && !use.name.startsWith(OWN_MCP_PREFIX));
}
