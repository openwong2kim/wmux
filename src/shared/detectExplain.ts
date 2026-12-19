// Why a pane shows its agent state (#1904): the evidence the daemon recorded
// for a pane's status, read back through `daemon.detect.explain`.
//
// Privacy: every string an entry holds comes from a set fixed at compile time
// (a rule id, a pattern row's static message, a hook signal kind, or one of the
// unions below). No screen text, title, cwd or matched substring is ever stored.
//
// Pure and dependency-free apart from type imports: the daemon records with it
// and the CLI reads its shapes.

import type { AgentStatus } from './types';
import type { AgentSignalKind } from './hooks/signal-types';

/** Daemon-only pipe RPC (string-dispatched, not part of the RpcMethod union). */
export const DETECT_EXPLAIN_RPC = 'daemon.detect.explain';

/** Entries kept per pane; the oldest go first. */
export const DETECT_EXPLAIN_CAPACITY = 32;

/** A status an input can report (`idle` is the absence of one). */
export type EvidenceStatus = Exclude<AgentStatus, 'idle'>;

/** Which input reported the status. */
export type EvidenceSource =
  /** The agent's own lifecycle hook. */
  | 'hook'
  /** A screen pattern the agent detector matched. */
  | 'detector'
  /** The agent's own status report (OSC 7501 or an out-of-band report). */
  | 'program'
  /** The agent's window title. */
  | 'title'
  /** A running title opening or closing a turn. */
  | 'spinner'
  /** Output going quiet while the program had said it was settled. */
  | 'silence'
  /** A person's input (an answer, a submit) or the dialog's owner going away. */
  | 'input'
  /** The agent's transcript. */
  | 'transcript';

/** What the daemon did with the report. */
export type EvidenceOutcome =
  /** It set the pane's status. */
  | 'applied'
  /** The agent's own status report owns the pane, so a screen read was ignored. */
  | 'muted-by-program'
  /** The dialog was already open from the title or the program: not told twice. */
  | 'same-dialog'
  /** The agent's hooks govern the pane and overruled the screen read. */
  | 'veto'
  /** Held until a completion window confirms it. */
  | 'pending'
  /** Recorded as a trace only, not broadcast as a notification. */
  | 'internal'
  /** The pane's process or hook identity contradicts the screen read. */
  | 'suppressed-identity';

/** Which branch of the daemon's status decision produced the answer. */
export type StatusBranch = 'awaiting' | 'settled' | 'program-working' | 'activity' | 'idle';

/** One recorded report. Repeats in a row are coalesced (`count`, `lastT`). */
export interface EvidenceEntry {
  /** First time, epoch ms. */
  t: number;
  /** Latest time of a coalesced repeat, epoch ms. */
  lastT: number;
  count: number;
  source: EvidenceSource;
  status: EvidenceStatus;
  /** A screen rule id (a screenRules table key, a `<slug>.detector.<name>` id, or a fixed `detector.*` id). */
  rule?: string;
  /** The matched pattern row's static message. */
  label?: string;
  /** The hook signal kind. */
  kind?: AgentSignalKind;
  outcome: EvidenceOutcome;
}

/** A report before the ring stamps it. */
export type EvidenceInput = Omit<EvidenceEntry, 'lastT' | 'count'>;

/** `daemon.detect.explain` `{ id }` result for a live session. */
export interface DetectExplainResult {
  sessionId: string;
  status: AgentStatus;
  branch: StatusBranch;
  /** The display name the detector last saw, or null. */
  agentName: string | null;
  identity: { slug: string; source: 'hook' | 'process' | 'screen' } | null;
  /** Newest first. */
  evidence: EvidenceEntry[];
  capacity: number;
}

export type DetectExplainResponse = DetectExplainResult | { error: 'no-session' };

function sameReport(a: EvidenceEntry, b: EvidenceInput): boolean {
  return a.source === b.source && a.status === b.status && a.rule === b.rule
    && a.label === b.label && a.kind === b.kind && a.outcome === b.outcome;
}

/** A fixed-size ring of evidence entries that coalesces a report repeating the newest one. */
export class EvidenceRing {
  private readonly slots: (EvidenceEntry | undefined)[];
  /** Index the next new entry goes to. */
  private next = 0;
  private size = 0;

  constructor(readonly capacity = DETECT_EXPLAIN_CAPACITY) {
    this.slots = new Array<EvidenceEntry | undefined>(capacity);
  }

  push(input: EvidenceInput): void {
    const newest = this.size > 0 ? this.slots[(this.next - 1 + this.capacity) % this.capacity] : undefined;
    if (newest && sameReport(newest, input)) {
      newest.count++;
      newest.lastT = Math.max(newest.lastT, input.t);
      return;
    }
    const entry: EvidenceEntry = { t: input.t, lastT: input.t, count: 1, source: input.source, status: input.status, outcome: input.outcome };
    if (input.rule !== undefined) entry.rule = input.rule;
    if (input.label !== undefined) entry.label = input.label;
    if (input.kind !== undefined) entry.kind = input.kind;
    this.slots[this.next] = entry;
    this.next = (this.next + 1) % this.capacity;
    if (this.size < this.capacity) this.size++;
  }

  /** Copies, newest first. */
  snapshot(): EvidenceEntry[] {
    const out: EvidenceEntry[] = [];
    for (let i = 1; i <= this.size; i++) {
      const entry = this.slots[(this.next - i + this.capacity) % this.capacity];
      if (entry) out.push({ ...entry });
    }
    return out;
  }

  clear(): void {
    this.slots.fill(undefined);
    this.next = 0;
    this.size = 0;
  }
}
