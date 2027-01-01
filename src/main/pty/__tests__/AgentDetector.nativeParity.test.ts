// The native row scan (line_scan.rs, `line-scan-v2`) against the TS split it
// stands in for. Every detector the AgentDetector test files make here is four:
// the native scan and the TS split fed what the test feeds, and the two again
// fed each read cut at seeded random points. After every call the pairs must
// have emitted the same events and returned the same values, and hold the same
// state. The recorded PTY fixtures run through two such pairs as well.
//
// Runs where the terminal core is built (WMUX_TERMINAL_CORE_MODULE; CI's unit
// lane sets it); skipped elsewhere.
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import type { AgentDetector as RealDetector } from '../AgentDetector';
import { nativeLineScanCritical } from '../agentDetectorNative';
import { CRITICAL_PATTERNS, hasElevatedRisk } from '../../../shared/criticalPatterns';
// Each of these files' tests, every detector in them four detectors (see the
// top); without the core they run as they do on their own.
import './AgentDetector.test';
import './AgentDetector.quietApproval.test';
import './AgentDetector.trustedIdentity.test';
import './AgentDetector.qwen.test';
import './AgentDetector.hintTail.test';

/** Run against the native scan: the core offers it, and the run did not ask for the TS split (WMUX_DETECTOR_SCAN=ts). */
function nativeRun(): ReturnType<typeof nativeLineScanCritical> {
  return process.env.WMUX_DETECTOR_SCAN === 'ts' ? null : nativeLineScanCritical();
}
const native = nativeRun();

/** mulberry32: seeded, so a failure replays. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `data` cut at random points: mostly small pieces, sometimes one byte, sometimes large. */
function pieces(data: string, next: () => number): string[] {
  const out: string[] = [];
  for (let at = 0; at < data.length;) {
    const r = next();
    const size = r < 0.2 ? 1 : r < 0.8 ? 1 + Math.floor(next() * 64) : 1 + Math.floor(next() * 2048);
    out.push(data.slice(at, at + size));
    at += size;
  }
  return out;
}

/** The state the row scan may change, as one comparable value. */
function state(d: RealDetector): string {
  const s = d as unknown as Record<string, unknown>;
  const keys = ['lineBuffer', 'lastAgent', 'lastScreenAgent', 'trustedAgent', 'shellPromptSinceOwner', 'frameTail',
    'claudeBannerSeen', 'claudePromptSeen', 'claudePromptEvidence', 'kiroChromeSeen', 'kiroPromptSeen', 'kiroPromptEvidence',
    'dialogRow', 'dialogQuestion', 'approvalRecheckRequested', 'approvalHintAt', 'approvalEmittedInFeed'];
  return JSON.stringify([
    keys.map((k) => s[k]),
    [...(s.activeAgents as Set<string>)],
    [...(s.lastEmittedFor as Map<string, string>)],
    [...(s.criticalSeen as Map<string, number>)],
    [...(s.approvalArmed as Set<string>)],
    [...(s.approvalReadySlugs as Set<string>)],
  ]);
}

/** A detector forced onto one path. */
function make(Real: typeof RealDetector, options: ConstructorParameters<typeof RealDetector>[0], path: 'native' | 'ts'): RealDetector {
  const previous = process.env.WMUX_DETECTOR_SCAN;
  if (path === 'ts') process.env.WMUX_DETECTOR_SCAN = 'ts';
  else delete process.env.WMUX_DETECTOR_SCAN;
  try {
    const d = new Real(options);
    const scanning = (d as unknown as { lineScan: unknown }).lineScan !== null;
    if (scanning !== (path === 'native')) throw new Error(`the ${path} detector did not get the ${path} path`);
    return d;
  } finally {
    if (previous === undefined) delete process.env.WMUX_DETECTOR_SCAN;
    else process.env.WMUX_DETECTOR_SCAN = previous;
  }
}

/** Everything one detector emits, in order. */
function record(d: RealDetector): string[] {
  const log: string[] = [];
  d.onEvent((e) => log.push(`event ${JSON.stringify(e)}`));
  d.onCritical((e) => log.push(`critical ${JSON.stringify(e)}`));
  return log;
}

let parityChecks = 0;

/**
 * A usage-limit report as logged. Its reset time is the usage scanner's
 * reading of its own clock (it keeps the Date.now it was made with, out of
 * reach of atOneTime): whether it has one is compared, not its value.
 */
function usage(e: { resetsAt?: number }): string {
  return `usage ${JSON.stringify({ ...e, resetsAt: e.resetsAt === undefined ? undefined : 'set' })}`;
}

/** `call` with the clock stopped, so the four detectors of one call read the same time. */
function atOneTime<T>(call: () => T): T {
  const now = Date.now;
  const at = now();
  Date.now = () => at;
  try { return call(); } finally { Date.now = now; }
}

// Each detector here is four, and some of these tests feed a capture in many pieces.
vi.setConfig({ testTimeout: 60_000 });

vi.mock('../AgentDetector', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../AgentDetector')>();
  const Real = mod.AgentDetector;
  // Asked here: the imports above load this module before the file's body runs.
  // A run that asked for the TS split gets the real detector, unwrapped.
  if (process.env.WMUX_DETECTOR_SCAN === 'ts' || !(await import('../agentDetectorNative')).nativeLineScanCritical()) return mod;
  let seed = 0x9a11;

  /** Four detectors: what the test feeds (native, ts), and each read cut at random (native, ts). */
  class ParityDetector extends Real {
    private readonly ts: RealDetector;
    private readonly cutNative: RealDetector;
    private readonly cutTs: RealDetector;
    private readonly logs: string[][];
    private readonly next: () => number;
    // Subscribers of the kinds whose presence changes what the detector reads.
    private usageSubscribers = 0;
    private interruptSubscribers = 0;
    // Inside one of its own calls: the detector calls some public methods on
    // itself (resetEmissionState, clearTrustedIdentity, …), which its twins
    // make on themselves too; only the test's calls are mirrored.
    private depth = 0;
    private readonly mirrorUnsubscribe: { usage: Array<() => void>; interrupt: Array<() => void> } = { usage: [], interrupt: [] };

    constructor(options: ConstructorParameters<typeof RealDetector>[0] = {}) {
      super(options);
      // One test may ask for the TS split for its own detector (a run that
      // asks for it gets no parity detectors): then all four are TS.
      if ((this as unknown as { lineScan: unknown }).lineScan === null && process.env.WMUX_DETECTOR_SCAN !== 'ts') {
        throw new Error('the parity detector did not get the native path');
      }
      this.ts = make(Real, options, 'ts');
      this.cutNative = make(Real, options, process.env.WMUX_DETECTOR_SCAN === 'ts' ? 'ts' : 'native');
      this.cutTs = make(Real, options, 'ts');
      this.logs = [record(this), record(this.ts), record(this.cutNative), record(this.cutTs)];
      this.next = rng(seed++);
    }

    private check(what: string): void {
      parityChecks++;
      const [a, b, c, d] = this.logs;
      expect(b.join('\n'), `${what}: the TS split emitted otherwise`).toBe(a.join('\n'));
      expect(state(this.ts), `${what}: the TS split holds other state`).toBe(state(this));
      expect(d.join('\n'), `${what} (cut at random): the TS split emitted otherwise`).toBe(c.join('\n'));
      expect(state(this.cutTs), `${what} (cut at random): the TS split holds other state`).toBe(state(this.cutNative));
    }

    private all<T>(call: (d: RealDetector) => T, primary: () => T, what: string): T {
      if (this.depth > 0) return primary();
      this.depth++;
      let value: T;
      let values: T[];
      try {
        [value, values] = atOneTime(() => [primary(), [this.ts, this.cutNative, this.cutTs].map(call)] as const);
      } finally { this.depth--; }
      expect(values[0], `${what}: the TS split returned otherwise`).toEqual(value);
      expect(values[2], `${what} (cut at random): the TS split returned otherwise`).toEqual(values[1]);
      this.check(what);
      return value;
    }

    override feed(data: string, at?: number): void {
      this.depth++;
      try {
        atOneTime(() => {
          super.feed(data, at);
          this.ts.feed(data, at);
          for (const piece of pieces(data, this.next)) {
            this.cutNative.feed(piece, at);
            this.cutTs.feed(piece, at);
          }
        });
      } finally { this.depth--; }
      this.check(`feed ${JSON.stringify(data.slice(0, 80))}`);
    }

    override onUsageLimit(callback: Parameters<RealDetector['onUsageLimit']>[0]): () => void {
      const off = super.onUsageLimit(callback);
      if (this.usageSubscribers++ === 0) {
        this.mirrorUnsubscribe.usage = [this.ts, this.cutNative, this.cutTs].map((d, i) =>
          d.onUsageLimit((e) => this.logs[i + 1].push(usage(e))));
        this.mirrorUnsubscribe.usage.push(super.onUsageLimit((e) => this.logs[0].push(usage(e))));
      }
      return () => {
        off();
        if (--this.usageSubscribers === 0) for (const unsubscribe of this.mirrorUnsubscribe.usage) unsubscribe();
      };
    }

    override onInterrupted(callback: Parameters<RealDetector['onInterrupted']>[0]): () => void {
      const off = super.onInterrupted(callback);
      if (this.interruptSubscribers++ === 0) {
        this.mirrorUnsubscribe.interrupt = [this.ts, this.cutNative, this.cutTs].map((d, i) =>
          d.onInterrupted((e) => this.logs[i + 1].push(`interrupted ${JSON.stringify(e)}`)));
        this.mirrorUnsubscribe.interrupt.push(super.onInterrupted((e) => this.logs[0].push(`interrupted ${JSON.stringify(e)}`)));
      }
      return () => {
        off();
        if (--this.interruptSubscribers === 0) for (const unsubscribe of this.mirrorUnsubscribe.interrupt) unsubscribe();
      };
    }

    override seedTrustedIdentity(slug: Parameters<RealDetector['seedTrustedIdentity']>[0], expectedEpoch: number): boolean {
      return this.all((d) => d.seedTrustedIdentity(slug, expectedEpoch), () => super.seedTrustedIdentity(slug, expectedEpoch), `seed ${slug}`);
    }

    override clearTrustedIdentity(): void {
      this.all((d) => d.clearTrustedIdentity(), () => super.clearTrustedIdentity(), 'clearTrustedIdentity');
    }

    override invalidateApprovalScreen(): void {
      this.all((d) => d.invalidateApprovalScreen(), () => super.invalidateApprovalScreen(), 'invalidateApprovalScreen');
    }

    override resetEmissionState(): void {
      this.all((d) => d.resetEmissionState(), () => super.resetEmissionState(), 'resetEmissionState');
    }

    override takeApprovalRecheckRequest(): boolean {
      return this.all((d) => d.takeApprovalRecheckRequest(), () => super.takeApprovalRecheckRequest(), 'takeApprovalRecheckRequest');
    }

    // The TS twin reads what the test's read returned to the native one, call
    // for call; the cut pair does not read the screen (the test's read may
    // count its calls), so it is compared only with itself.
    override async revalidateApprovalScreen(read: Parameters<RealDetector['revalidateApprovalScreen']>[0]): Promise<boolean> {
      const tape: Array<ReturnType<typeof read>> = [];
      const waiting: Array<() => void> = [];
      let done = false;
      const recorded = (): ReturnType<typeof read> => {
        const p = read();
        tape.push(p);
        for (const wake of waiting.splice(0)) wake();
        return p;
      };
      let played = 0;
      const replay = async (): ReturnType<typeof read> => {
        const k = played++;
        while (tape.length <= k) {
          if (done) throw new Error('the TS split read the screen more often than the native one');
          await new Promise<void>((resolve) => waiting.push(resolve));
        }
        return tape[k];
      };
      const twin = this.ts.revalidateApprovalScreen(replay);
      // No depth: it calls none of the mirrored methods, and the test may call
      // them while it waits on the read.
      const value = await super.revalidateApprovalScreen(recorded);
      done = true;
      for (const wake of waiting.splice(0)) wake();
      const twinValue = await twin;
      expect(twinValue, 'revalidateApprovalScreen: the TS split returned otherwise').toBe(value);
      expect(played, 'revalidateApprovalScreen: the TS split read the screen otherwise').toBe(tape.length);
      this.check('revalidateApprovalScreen');
      return value;
    }
  }
  return { ...mod, AgentDetector: ParityDetector };
});

describe.skipIf(!native)('the native row scan against the TS split', () => {
  it('checks every critical pattern, saying yes to everything the patterns match', () => {
    if (!native) return;
    expect(native.labels).toEqual(CRITICAL_PATTERNS.map((p) => p.label));
    const words = ['git', 'push', 'reset', 'clean', '--hard', '--force', '-f', '-r', '-rf', '-fr', 'rm', 'rd', 'rmdir', 'del', 'erase', 'ri',
      'Remove-Item', '-Recurse', '-R:$true', '\u2013recurse', '-Force', '-fo', '/s', '/S', '/q', '/s/q', 'rd/s', 'cmd', '/c', '/k', 'powershell',
      '-Command', '-c', 'pwsh', 'DROP', 'TABLE', 'DATABASE', 'delete', 'from', 'TRUNCATE', 'npm', 'publish', 'terraform', 'destroy',
      'kubectl', 'x', 'é', 'C:\\bin\\rd', '"', "'", '`', ';', '|', '&', '(', ')', '{', '}', '\t', '\u00a0', '\ufeff', '_', 'grep', 'echo',
      'branch', '-D', '-d', 'mkfs', 'mkfs.ext4', 'dd', 'of=/dev/sdb', 'of=/dev/null', '>', '/dev/sda', '2>&1', '-fdx', '-xfd', '-nfd', '--dry-run',
      '-uf', 'aws', 's3', 'sync', '--delete', '--recursive', '--dryrun', 'gsutil', '-m', 'rclone', 'purge', 'r:x'];
    const next = rng(0xc417);
    let critical = 0;
    for (let i = 0; i < 30000; i++) {
      const n = 1 + Math.floor(next() * 9);
      let text = '';
      for (let j = 0; j < n; j++) text += (j && next() < 0.8 ? ' ' : '') + words[Math.floor(next() * words.length)];
      const js = hasElevatedRisk(text);
      if (js) {
        critical++;
        expect(native.matches(text), JSON.stringify(text)).toBe(true);
      }
    }
    // The generator reaches the patterns often enough to mean something.
    expect(critical).toBeGreaterThan(1500);
  });

  it('reads the recorded PTY fixtures the same, cut at random', async () => {
    const { AgentDetector } = await import('../AgentDetector');
    const dir = path.join(__dirname, '../../../daemon/__fixtures__/pty-chunks');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl.gz'));
    expect(files).toHaveLength(4);
    for (const file of files) {
      const text = gunzipSync(fs.readFileSync(path.join(dir, file))).toString('utf8').trim().split('\n').slice(1)
        .map((line) => JSON.parse(line) as { b64?: string }).filter((r) => r.b64)
        .map((r) => Buffer.from(r.b64 ?? '', 'base64').toString('utf8')).join('');
      for (const launchBoundaries of [false, true]) {
        // The splash first, so the gate opens and the patterns read the rest.
        const d = new AgentDetector({ launchBoundaries });
        // Subscribed, so the detector reads usage-limit and interrupted rows too.
        d.onUsageLimit(vi.fn());
        d.onInterrupted(vi.fn());
        d.feed('\u001b]0;✳ Claude Code\u0007 ▐▛███▜▌   Claude Code v2.1.323\r\n');
        const next = rng(file.length * 31 + Number(launchBoundaries));
        for (const piece of pieces(text, next)) {
          d.feed(piece);
          d.takeApprovalRecheckRequest();
        }
      }
    }
  });

  // A delayed pump (terminalPty COALESCE_MS) hands the detector several reads
  // joined into one: the fixtures fed in fine reads and in random joins of
  // them must emit the same events and leave the same state.
  it('reads the recorded PTY fixtures the same when reads are joined into larger batches', async () => {
    const { AgentDetector } = await import('../AgentDetector');
    const dir = path.join(__dirname, '../../../daemon/__fixtures__/pty-chunks');
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl.gz'))) {
      const text = gunzipSync(fs.readFileSync(path.join(dir, file))).toString('utf8').trim().split('\n').slice(1)
        .map((line) => JSON.parse(line) as { b64?: string }).filter((r) => r.b64)
        .map((r) => Buffer.from(r.b64 ?? '', 'base64').toString('utf8')).join('');
      const next = rng(file.length * 17);
      const fine = pieces(text, next);
      // Runs of 1 to 40 consecutive reads joined, as one delayed pump takes them.
      const joined: string[] = [];
      for (let at = 0; at < fine.length;) {
        const run = 1 + Math.floor(next() * 40);
        joined.push(fine.slice(at, at + run).join(''));
        at += run;
      }
      expect(joined.join('')).toBe(text);
      const run = (reads: string[]) => {
        const d = new AgentDetector({ launchBoundaries: true });
        const log = record(d);
        d.onUsageLimit((e) => log.push(usage(e)));
        d.onInterrupted(vi.fn());
        d.feed('\u001b]0;✳ Claude Code\u0007 ▐▛███▜▌   Claude Code v2.1.323\r\n');
        for (const read of reads) { d.feed(read); d.takeApprovalRecheckRequest(); }
        return { log: log.join('\n'), state: state(d) };
      };
      // One clock for both runs: the state holds times (approvalHintAt).
      const [a, b] = atOneTime(() => [run(fine), run(joined)]);
      expect(a.log, `${file}: the fixture emits something`).not.toBe('');
      expect(b.log, `${file}: joined reads emitted otherwise`).toBe(a.log);
      expect(b.state, `${file}: joined reads hold other state`).toBe(a.state);
    }
  });
});

describe.skipIf(!native)('the parity checks', () => {
  it('ran over the imported tests', () => {
    expect(parityChecks).toBeGreaterThan(1000);
  });
});
