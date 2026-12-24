import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { atomicWriteJSONSync } from '../util/atomicWrite';
import { ENV_KEYS, isBrainPty } from '../../shared/constants';
import type { HookAgentEventData } from '../hooks/HookIngest';
import type { StoredHandoffFrom } from '../../shared/phonePaneAccount';
import { storedHandoffOf } from '../phone/paneAccount';
import { turnIdOf } from '../transcript/codexTurnText';
import { storedTurnFailureOf, type TurnFailure } from '../../shared/phoneTurnFailure';
import {
  isRunHistoryEntry, RUN_HISTORY_CAP, RUN_HISTORY_FILE, RUN_HISTORY_MAX_BYTES, RUN_HISTORY_SUMMARY_MAX,
  type RunHistoryEntry,
} from './runHistoryFile';

export type { RunHistoryEntry };

interface ActiveRun { sessionId: string; workspace: string; agent: string; startedAt: number; handoffFrom?: StoredHandoffFrom }
interface HistoryFile { version: 1; entries: RunHistoryEntry[]; active: ActiveRun[] }
const CAP = RUN_HISTORY_CAP;
// eslint-disable-next-line no-control-regex
const clean = (s: string, max: number) => s.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

/** Authoritative hook outcomes, independent of the phone's connection lifetime. */
export class RunHistoryStore {
  private entries: RunHistoryEntry[] = [];
  private active = new Map<string, ActiveRun>();
  private readonly file: string;
  private dirty = false;
  /** `sessionId\0nativeTurnId` of Codex turns recorded as failed (bounded). */
  private readonly failedCodexTurns = new Set<string>();
  constructor(directory: string) {
    this.file = path.join(directory, RUN_HISTORY_FILE);
    let value: HistoryFile | undefined;
    let failure: unknown;
    for (const candidate of [this.file, this.file + '.bak']) {
      if (!fs.existsSync(candidate)) continue;
      try {
        if (fs.statSync(candidate).size > RUN_HISTORY_MAX_BYTES) throw new Error('run history exceeds size limit');
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as HistoryFile;
        if (parsed.version !== 1 || !Array.isArray(parsed.entries) || !Array.isArray(parsed.active)) throw new Error('invalid run history');
        value = parsed;
        this.dirty = candidate !== this.file;
        break;
      } catch (error) { failure = error; }
    }
    if (!value) {
      if (failure) throw failure;
      return;
    }
    this.entries = value.entries.filter(isRunHistoryEntry).slice(-CAP);
    // A malformed lineage is dropped; the entry itself is kept.
    for (const e of this.entries) if (e.handoffFrom !== undefined && !storedHandoffOf(e.handoffFrom)) delete e.handoffFrom;
    // Same rule for the failure: re-validated, and only a failed entry keeps one.
    for (const e of this.entries) {
      if (e.failure === undefined) continue;
      const failure = e.outcome === 'failed' ? storedTurnFailureOf(e.failure) : undefined;
      if (failure) e.failure = failure;
      else delete e.failure;
    }
    for (const a of value.active.slice(-256)) {
      if (a && typeof a.sessionId === 'string' && typeof a.workspace === 'string' && typeof a.agent === 'string' && Number.isFinite(a.startedAt)) {
        const handoffFrom = storedHandoffOf(a.handoffFrom);
        this.active.set(a.sessionId, {sessionId:a.sessionId,workspace:a.workspace,agent:a.agent,startedAt:a.startedAt,...(handoffFrom ? {handoffFrom} : {})});
      }
    }
  }

  list(offset = 0, limit = 100) {
    if (this.dirty) this.save();
    const newest = [...this.entries].reverse();
    const entries = newest.slice(offset, offset + limit);
    return { entries, nextOffset: offset + entries.length < newest.length ? offset + entries.length : null };
  }

  /** Record a turn's end. Returns the new entry's id when it is a completed turn's. */
  ingest(sessionId: string, env: Record<string,string>, data: HookAgentEventData, handoffFrom?: StoredHandoffFrom, failure?: TurnFailure): string | undefined {
    if (isBrainPty({id:sessionId,env})) return;
    const kind = data.signal.kind;
    if (data.source !== 'hook') return;
    const at = Number.isFinite(data.signal.ts) ? data.signal.ts : Date.now();
    const workspace = clean(env[ENV_KEYS.WORKSPACE_NAME] ?? env[ENV_KEYS.WORKSPACE_ID] ?? '', 160);
    const agent = clean(data.agent, 80);
    if (data.status === 'running' && ['agent.activity','agent.tool_started','agent.user_prompt_submit'].includes(kind)) {
      if (!this.active.has(sessionId) && this.active.size < 256) {
        this.active.set(sessionId, {sessionId,workspace,agent,startedAt:at,...(handoffFrom ? {handoffFrom} : {})});
        this.save();
      }
      return;
    }
    const outcome = kind === 'agent.stop_failure' && data.status === 'error' ? 'failed'
      : kind === 'agent.stop' && data.status === 'complete' ? 'completed' : null;
    if (!outcome || ['internal','veto','pending'].includes(data.decision ?? '')) return;
    // A Codex Stop for a turn its relay already reported failed is that same
    // turn ending, not a completion.
    const codexTurn = data.signal.agent === 'codex' ? turnIdOf(data.signal) : undefined;
    if (codexTurn && this.failedCodexTurns.has(`${sessionId}\0${codexTurn}`)) return;
    const id = createHash('sha256').update(JSON.stringify([sessionId,data.signal.agentSessionId,kind,at])).digest('hex');
    if (this.entries.some(e => e.id === id)) {
      if (this.dirty) this.save();
      return;
    }
    this.active.delete(sessionId);
    const reported = data.signal.payload.last_assistant_message;
    const summary = outcome === 'completed' && typeof reported === 'string' && reported.trim() ? reported : data.message;
    this.append({id,sessionId,workspace,agent,outcome,at,summary:clean(summary,RUN_HISTORY_SUMMARY_MAX),...(handoffFrom ? {handoffFrom} : {}),
      ...(outcome === 'failed' && failure ? {failure} : {})});
    return outcome === 'completed' ? id : undefined;
  }

  /** Give a completed entry the agent's own last words, found after it was recorded. One save, none when nothing changes. */
  setSummary(id: string, text: string) {
    const entry = this.entries.find(e => e.id === id);
    const summary = clean(text, RUN_HISTORY_SUMMARY_MAX);
    if (!entry || entry.outcome !== 'completed' || !summary || entry.summary === summary) return;
    entry.summary = summary;
    this.save();
  }

  /**
   * A Codex turn its pane's relay reported `failed` (Codex has no StopFailure
   * hook). One entry per native turn, carrying the typed failure.
   */
  codexTurnFailed(sessionId: string, env: Record<string,string>, agent: string, nativeTurnId: string, failure: TurnFailure, handoffFrom?: StoredHandoffFrom) {
    if (isBrainPty({id:sessionId,env})) return;
    const key = `${sessionId}\0${nativeTurnId}`;
    if (this.failedCodexTurns.size >= 1024) this.failedCodexTurns.clear();
    this.failedCodexTurns.add(key);
    const id = createHash('sha256').update(JSON.stringify([sessionId,'codex-turn-failed',nativeTurnId])).digest('hex');
    if (this.entries.some(e => e.id === id)) return;
    this.active.delete(sessionId);
    const workspace = clean(env[ENV_KEYS.WORKSPACE_NAME] ?? env[ENV_KEYS.WORKSPACE_ID] ?? '', 160);
    this.append({id,sessionId,workspace,agent:clean(agent,80),outcome:'failed',at:failure.at,summary:'Turn failed',
      ...(handoffFrom ? {handoffFrom} : {}),failure});
  }

  reconcileLiveSessions(live: ReadonlySet<string>) {
    for (const id of [...this.active.keys()]) {
      if (!live.has(id)) this.interrupted(id);
    }
  }

  interrupted(sessionId: string, at = Date.now()) {
    const active = this.active.get(sessionId);
    if (!active) return; // A shell exit after a completed turn is not a failure.
    this.active.delete(sessionId);
    const id = createHash('sha256').update(JSON.stringify([sessionId,active.startedAt,'interrupted'])).digest('hex');
    if (!this.entries.some(e => e.id === id)) {
      this.append({id,sessionId,workspace:active.workspace,agent:active.agent,outcome:'interrupted',at,
        summary:'The pane ended before an authoritative completion signal.',...(active.handoffFrom ? {handoffFrom:active.handoffFrom} : {})});
    }
  }

  private append(entry: RunHistoryEntry) {
    this.entries.push(entry);
    this.entries = this.entries.slice(-CAP);
    this.save();
  }
  private save() {
    this.dirty = true;
    atomicWriteJSONSync(this.file, {version:1,entries:this.entries,active:[...this.active.values()]}, {durable:true});
    this.dirty = false;
  }
}
