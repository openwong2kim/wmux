// ─── Custom agent approvals ──────────────────────────────────────────────────
//
// A custom agent (custom-agents.json) is a program the operator named, and the
// file can be written by anything that can write the wmux folder, a pane's
// agent included. So no custom agent launches until the person has approved
// that exact definition in a native dialog main opens itself:
// - the approval covers customAgentApprovalText (command, arguments, flags,
//   extensions, platform); any change to them asks again;
// - the dialog's answer is read here only; no IPC or pipe call carries a
//   decision, and Settings can only ask for the dialog to be shown;
// - approvals are kept as one file sealed with safeStorage (SecretCrypto),
//   read at boot; a file that does not unseal is no approvals. With sealing
//   unavailable they last for the session;
// - a launch path never waits on the dialog: it is refused at once
//   (`needs-approval`) and the dialog is opened beside it, once per definition
//   and not again in the session once cancelled (Settings can still ask);
// - an allowed agent starts only by its own launch line, not by another
//   program of the same name;
// - an allowed agent that is deleted leaves a tombstone: its stem is refused
//   as `removed`, never typed, and the agent asks again if it is re-added.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { launcherStem } from '../../shared/agentResume';
import { splitModelEnvMarker } from '../../shared/workerLaunch';
import {
  customAgentApprovalText,
  customAgentLaunchLine,
  customAgentStem,
  findCustomAgent,
  normalizeCustomAgentsReport,
  type CustomAgent,
  type CustomAgentExtension,
} from '../../shared/customAgents';
import type { SecretCrypto } from '../factory/secretStore';
import { getCustomAgentsPath, loadCustomAgentsReport } from './customAgents';

export const CUSTOM_AGENT_APPROVALS_FILE = 'custom-agent-approvals.sealed';

/** What the dialog shows; its answer is true only for an explicit Allow. */
export interface CustomAgentApprovalPrompt {
  name: string;
  /** The exact line a launch types first. */
  line: string;
  /** `<line> <picker>`, when the agent has a session picker. */
  resumeLine?: string;
  platform: string;
}

export interface CustomAgentApprovalDeps {
  /** The wmux folder (the sealed file, and custom-agents.json). */
  dir: string;
  crypto: SecretCrypto;
  /** Show the native dialog; resolves true only when the person allowed it. */
  ask(prompt: CustomAgentApprovalPrompt): Promise<boolean>;
  platform?: string;
  log?(message: string): void;
}

export type CustomAgentLaunchVerdict =
  | { ok: true; agent?: CustomAgent }
  | { ok: false; reason: 'needs-approval' | 'removed'; name: string; error: string };

export type CustomAgentApprovalState = 'approved' | 'needs-approval';

const fingerprintOf = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The tombstone an approval becomes once its agent leaves the file. */
const REMOVED = 'removed';

export class CustomAgentApprovals {
  /** stem → the fingerprint approved for it, or REMOVED once the agent was
   *  deleted: its stem is then refused, and a re-added agent asks again. */
  private approved = new Map<string, string>();
  /** Fingerprints whose dialog is open. */
  private asking = new Set<string>();
  /** Fingerprints the person cancelled this session: a launch does not open
   *  their dialog again (Settings still can). */
  private declined = new Set<string>();
  /** The sealed file could not be written this session: approvals made now last for it only. */
  private storeFailed = false;
  /** Stems listed by the last read that could be trusted, this session. */
  private lastListed = new Set<string>();
  private readonly platform: string;

  constructor(private readonly deps: CustomAgentApprovalDeps) {
    this.platform = deps.platform ?? process.platform;
  }

  private get sealedPath(): string { return path.join(this.deps.dir, CUSTOM_AGENT_APPROVALS_FILE); }

  /** Whether approvals outlive this session. */
  persistent(): boolean {
    return this.deps.crypto.state() === 'ok' && !this.storeFailed;
  }

  private sealable(): boolean {
    return this.deps.crypto.state() === 'ok';
  }

  /** Read the sealed approvals once, at boot. Anything that does not unseal is none. */
  loadAtBoot(): void {
    let sealed: string;
    try {
      sealed = fs.readFileSync(this.sealedPath, 'utf8');
    } catch {
      return;
    }
    if (!this.sealable()) return;
    try {
      const raw = JSON.parse(this.deps.crypto.decrypt(Buffer.from(sealed, 'base64'))) as { version?: unknown; approved?: unknown };
      if (raw?.version !== 1 || !raw.approved || typeof raw.approved !== 'object' || Array.isArray(raw.approved)) throw new Error('shape');
      for (const [stem, fp] of Object.entries(raw.approved as Record<string, unknown>)) {
        if (typeof fp === 'string' && (fp === REMOVED || /^[0-9a-f]{64}$/.test(fp)) && launcherStem(stem) === stem) this.approved.set(stem, fp);
      }
    } catch {
      this.approved.clear();
      this.deps.log?.('custom agents: the stored approvals did not unseal; every custom agent asks again');
    }
  }

  private fingerprint(agent: CustomAgent, extension: CustomAgentExtension | undefined): string {
    return fingerprintOf(customAgentApprovalText(agent, extension, this.platform));
  }

  state(agent: CustomAgent, extension?: CustomAgentExtension): CustomAgentApprovalState {
    return this.approved.get(customAgentStem(agent)) === this.fingerprint(agent, extension) ? 'approved' : 'needs-approval';
  }

  /**
   * Open the dialog for this definition, unless it is approved or its dialog
   * is already open. Resolves with the state once the person answered (or at
   * once). The only way an approval is made.
   */
  async request(agent: CustomAgent, extension?: CustomAgentExtension): Promise<CustomAgentApprovalState> {
    const fp = this.fingerprint(agent, extension);
    const stem = customAgentStem(agent);
    if (this.approved.get(stem) === fp) return 'approved';
    if (this.asking.has(fp)) return 'needs-approval';
    this.asking.add(fp);
    try {
      const line = customAgentLaunchLine(agent);
      const allowed = await this.deps.ask({
        name: agent.name,
        line,
        ...(extension?.resume ? { resumeLine: `${line} ${extension.resume.picker}` } : {}),
        platform: this.platform,
      });
      if (allowed !== true) {
        this.declined.add(fp);
        return 'needs-approval';
      }
      // What was shown is what is approved: a definition changed while the
      // dialog was open has another fingerprint and asks again.
      this.declined.delete(fp);
      this.approved.set(stem, fp);
      this.store();
      return 'approved';
    } catch {
      return 'needs-approval';
    } finally {
      this.asking.delete(fp);
    }
  }

  private store(): void {
    if (!this.sealable()) return;
    try {
      const text = JSON.stringify({ version: 1, approved: Object.fromEntries(this.approved) });
      fs.writeFileSync(this.sealedPath, this.deps.crypto.encrypt(text).toString('base64'), { mode: 0o600 });
      this.storeFailed = false;
    } catch (err) {
      this.storeFailed = true;
      this.deps.log?.(`custom agents: the approval could not be stored (${String(err)}); it lasts for this session`);
    }
  }

  /** The file's list; an approval whose agent left it becomes a tombstone. */
  private report(): ReturnType<typeof loadCustomAgentsReport> {
    const report = loadCustomAgentsReport(this.deps.dir);
    // An unreadable or missing file lists nothing: that is not a deletion.
    if (report.unreadable || report.absent) {
      // Nothing read yet this session: the stems the last save replaced (its
      // backup) still name custom agents.
      if (this.lastListed.size === 0) this.lastListed = backupStems(this.deps.dir);
      return report;
    }
    const listed = new Set(report.agents.map((a) => customAgentStem(a)));
    this.lastListed = listed;
    let changed = false;
    for (const [stem, fp] of this.approved) {
      if (fp !== REMOVED && !listed.has(stem)) { this.approved.set(stem, REMOVED); changed = true; }
    }
    if (changed) this.store();
    return report;
  }

  /**
   * Whether a launch of the custom agent `stem` may go ahead now, typing
   * `line` when given. Not a custom agent: ok with no agent. A listed,
   * approved one: ok, when `line` starts with exactly its launch line. A listed
   * one not approved: refused, and its dialog opened (not awaited) unless the
   * person cancelled it this session. A deleted one: refused as removed.
   */
  check(stem: string, line?: string): CustomAgentLaunchVerdict {
    const key = stem.toLowerCase();
    const report = this.report();
    const agent = findCustomAgent(key, report.agents);
    // Without a list to trust, every stem wmux knew as a custom agent (by an
    // approval or a tombstone, or listed earlier this session) is refused.
    if (!agent && (report.unreadable || report.absent) && (this.approved.has(key) || this.lastListed.has(key))) {
      return { ok: false, reason: 'needs-approval', name: key, error: `custom-agents.json cannot be read; the custom agent "${key}" is not started` };
    }
    if (!agent) {
      if (this.approved.get(key) !== REMOVED) return { ok: true };
      return { ok: false, reason: 'removed', name: key, error: `the custom agent "${key}" was removed; it is not started` };
    }
    const extension = report.extensions?.[customAgentStem(agent)];
    if (this.state(agent, extension) === 'approved') {
      if (line === undefined || startsWithWords(line, customAgentLaunchLine(agent))) return { ok: true, agent };
      return {
        ok: false,
        reason: 'needs-approval',
        name: agent.name,
        error: `the line does not start the custom agent "${agent.name}" the way it was allowed to start`,
      };
    }
    if (!this.declined.has(this.fingerprint(agent, extension))) void this.request(agent, extension);
    return {
      ok: false,
      reason: 'needs-approval',
      name: agent.name,
      error: `the custom agent "${agent.name}" has not been allowed to start; allow it in Settings › Roles & fan-out › Custom agents`,
    };
  }

  /** The stems in the file with their state, for Settings. */
  states(): Record<string, CustomAgentApprovalState> {
    const report = this.report();
    return Object.fromEntries(report.agents.map((a) => [customAgentStem(a), this.state(a, report.extensions?.[customAgentStem(a)])]));
  }

  /** Settings' "Allow…": open the dialog for a listed stem, even one cancelled before. */
  async requestByStem(stem: unknown): Promise<CustomAgentApprovalState | null> {
    if (typeof stem !== 'string') return null;
    const report = this.report();
    const agent = findCustomAgent(stem.toLowerCase(), report.agents);
    if (!agent) return null;
    return this.request(agent, report.extensions?.[customAgentStem(agent)]);
  }
}

/** The stems in the backup a save leaves (`custom-agents.json.bak`); none when it cannot be read. */
function backupStems(dir: string): Set<string> {
  try {
    const text = fs.readFileSync(`${getCustomAgentsPath(dir)}.bak`, 'utf8');
    const raw = JSON.parse(text) as { agents?: unknown };
    return new Set(normalizeCustomAgentsReport(raw?.agents).agents.map((a) => customAgentStem(a)));
  } catch {
    return new Set();
  }
}

/** Whether `line`'s words (after leading `NAME=value` ones) begin with `launch`'s. */
function startsWithWords(line: string, launch: string): boolean {
  const words = splitModelEnvMarker(line.trim()).command.trim().split(/\s+/);
  const first = words.findIndex((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
  if (first < 0) return false;
  const want = launch.split(' ');
  return want.every((w, i) => words[first + i] === w);
}

let instance: CustomAgentApprovals | null = null;

export function initCustomAgentApprovals(deps: CustomAgentApprovalDeps): CustomAgentApprovals {
  instance = new CustomAgentApprovals(deps);
  instance.loadAtBoot();
  // The list at boot is the first one trusted.
  instance.states();
  return instance;
}

/** Tests: replace or clear the instance. */
export function setCustomAgentApprovalsForTest(next: CustomAgentApprovals | null): void {
  instance = next;
}

/**
 * The launch check every custom launch path calls. Before boot set it up (a
 * CLI, a test), a custom agent is never started: the check fails closed.
 */
export function customAgentLaunchCheck(stem: string, opts: { line?: string; dir?: string } = {}): CustomAgentLaunchVerdict {
  if (instance) return instance.check(stem, opts.line);
  const report = loadCustomAgentsReport(opts.dir);
  // Which stems are custom agents cannot be told from an unreadable file.
  if (report.unreadable) return { ok: false, reason: 'needs-approval', name: stem, error: 'custom-agents.json cannot be read; no custom agent is started' };
  const agent = findCustomAgent(stem.toLowerCase(), report.agents);
  if (!agent) return { ok: true };
  return { ok: false, reason: 'needs-approval', name: agent.name, error: `the custom agent "${agent.name}" has not been allowed to start` };
}

/** The approvals instance, when boot set it up. */
export function customAgentApprovals(): CustomAgentApprovals | null {
  return instance;
}

/**
 * The launcher stem a pane line starts with, skipping leading `NAME=value`
 * assignments, for the create-path check. Null for an empty line.
 */
export function launchLineStem(line: string | undefined): string | null {
  if (!line) return null;
  // A fan-out worker's line may start with wmux's model-env marker.
  const words = splitModelEnvMarker(line.trim()).command.trim().split(/\s+/);
  const first = words.find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
  if (!first) return null;
  // A quoted launcher is unquoted for the stem only.
  return launcherStem(first.replace(/^["']|["']$/g, '')) || null;
}
