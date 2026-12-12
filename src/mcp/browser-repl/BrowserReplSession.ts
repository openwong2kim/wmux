/**
 * One `browser_repl` runtime per MCP connection: a worker thread that holds
 * the script's globals between calls, plus the run queue in front of it. The
 * worker runs in a child process of its own (runnerProcess.ts), started on the
 * first run.
 *
 * Runs are serialized. Two concurrent `browser_repl` calls on one connection
 * would otherwise interleave their `browser.*` calls on the same page — each
 * script's snapshot invalidated by the other's clicks — with nothing in either
 * result to show it happened.
 *
 * A timeout terminates the worker. That is the only way to stop a synchronous
 * loop, and it costs the script's state; the outcome says so and the next run
 * starts a fresh worker. Handler calls still in flight when the worker dies
 * run to completion (a half-finished click is worse than a finished one) and
 * their results are dropped — but the next run waits for them to land first,
 * or the dead run's late click would slip between the new run's snapshot and
 * its own click, which is exactly the interleaving the queue exists to stop.
 */
import { OutputBuffer, truncateText, type TruncatedText } from '../repl/truncate';
import type { BridgeCall } from './bridge';
import {
  RunHintCollector,
  RunImageCollector,
  lateCallRefusal,
  type RunImage,
} from './runCollect';
import { RunnerProcess } from './runnerProcess';

export const CONSOLE_CAP_BYTES = 32 * 1024;
export const RESULT_CAP_BYTES = 16 * 1024;
/** Ledger lines kept per run; a snapshot loop must not turn the result into megabytes. */
export const LEDGER_MAX_LINES = 200;
export {
  HINT_CAP_BYTES,
  HINT_LINE_MAX_BYTES,
  HINT_MAX_LINES,
  RUN_IMAGE_MAX,
  RUN_IMAGE_TOTAL_BYTES,
} from './runCollect';
/** Worker startup is local and fast; anything slower is a broken runtime. */
const READY_TIMEOUT_MS = 10_000;

function workerFailureMessage(err: unknown): string {
  try {
    if (err instanceof Error) return err.message;
    if (err && typeof err === 'object' && 'message' in err) {
      const message = err.message;
      if (typeof message === 'string') return message;
    }
    return String(err);
  } catch {
    return 'unprintable worker error';
  }
}

export interface BrowserReplRunOutcome {
  readonly ok: boolean;
  readonly elapsedMs: number;
  /** One line per `browser.*` call, in order, including refused/failed ones; capped at LEDGER_MAX_LINES. */
  readonly ledger: readonly string[];
  /** Every `browser.*` call the run made, including the ones the ledger elided. */
  readonly callCount: number;
  /**
   * `[replay]`/`[skill]` hint lines the calls carried, deduped, each prefixed
   * with the ledger number of the call that produced it, in first-seen order.
   * A direct browser_X call shows these to the model; inside a run the model is
   * the snippet's author, so the run reports them once at the end.
   */
  readonly hints?: readonly string[];
  /** Hint lines dropped by the caps; the result says so rather than truncating in silence. */
  readonly hintsElided?: number;
  /** Images the run's calls returned and this result carries, in id order. */
  readonly images?: readonly RunImage[];
  /** Images a call produced that the per-run caps kept out of the result. */
  readonly imagesElided?: number;
  readonly console: TruncatedText;
  readonly result?: TruncatedText;
  readonly error?: string;
  /**
   * The ledger number of the first `browser.*` call that FAILED, and its name.
   *
   * A snippet that throws at step 40 used to report only the exception, and the
   * 39 calls that had already succeeded were left for the caller to count off
   * the ledger by hand — or, when the throw came from somewhere else entirely,
   * to look for a failed step that was never there (#1360). Absent when every
   * call the run made succeeded.
   */
  readonly failedStep?: number;
  readonly failedCall?: string;
  /** True when the run was killed by the deadline; the worker is gone. */
  readonly timedOut: boolean;
  /** True when this run started a new worker (first run, or after a timeout/crash). */
  readonly freshRuntime: boolean;
  /** Why the previous worker was gone, when this run had to start a new one. */
  readonly previousDeath?: string;
}

interface WorkerMessage {
  type: string;
  id?: number;
  callId?: number;
  /** Id of the run whose evaluation made the call, set by the worker. */
  runId?: number;
  name?: string;
  args?: Record<string, unknown>;
  ok?: boolean;
  result?: string;
  error?: string;
  text?: string;
}

export class BrowserReplSession {
  private worker: RunnerProcess | null = null;
  private ready: Promise<void> | null = null;
  private previousDeath: string | undefined;
  private tail: Promise<unknown> = Promise.resolve();
  private nextRunId = 1;
  private disposed = false;
  private lastUsedAt = Date.now();
  private runsInFlight = 0;
  /** Handler calls started by a run that is over (timed out or crashed). */
  private readonly straggling = new Set<Promise<unknown>>();
  /** Id of the run currently executing, if any; stray calls outside it are refused. */
  private activeRunId: number | null = null;

  /** `owner` is who the session's runners count against (runnerProcess.ts): the
   *  agent's connection under the broker, the server otherwise. */
  constructor(
    private readonly tools: readonly string[],
    private readonly owner?: object,
  ) {}

  get lastUsed(): number {
    return this.lastUsedAt;
  }

  get busy(): boolean {
    return this.runsInFlight > 0;
  }

  /**
   * Queue a run; resolves when it and every run queued before it are done.
   * `bridge` is per run because the call's surfaceId default and captured
   * connection scope belong to that call, not to the session.
   */
  run(code: string, timeoutMs: number, bridge: BridgeCall): Promise<BrowserReplRunOutcome> {
    if (this.disposed) return Promise.reject(new Error('browser_repl session is disposed'));
    this.runsInFlight++;
    const next = this.tail.then(
      () => this.execute(code, timeoutMs, bridge),
      () => this.execute(code, timeoutMs, bridge),
    );
    // The caller gets `next` with its rejection intact; the chain itself must
    // swallow it, or a rejected last run is an unhandled rejection that takes
    // the whole server process down.
    this.tail = next.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      this.runsInFlight--;
      this.lastUsedAt = Date.now();
    });
    return next;
  }

  /** Kill the worker; queued runs reject. Idempotent. */
  dispose(): void {
    this.disposed = true;
    this.killWorker('disposed');
  }

  private killWorker(reason: string): void {
    const worker = this.worker;
    this.worker = null;
    this.ready = null;
    if (worker) {
      this.previousDeath = reason;
      worker.removeAllListeners();
      void worker.terminate().catch(() => { /* already gone */ });
    }
  }

  /** Throws when no runner can be started (the server's cap). */
  private ensureWorker(): { worker: RunnerProcess; ready: Promise<void>; fresh: boolean } {
    if (this.worker && this.ready) return { worker: this.worker, ready: this.ready, fresh: false };
    const worker = new RunnerProcess(this.owner);
    this.worker = worker;
    // Between runs no run-scoped listener is attached, so a worker that dies
    // then would be found only by the next run's timeout. Notice it now and
    // let that run start a fresh worker instead.
    // Before it is ready, a death is the start failing: the ready promise
    // reports that, not as a death between runs.
    let started = false;
    const onIdleDeath = (reason: string) => {
      if (started && this.activeRunId === null && this.worker === worker) this.killWorker(reason);
    };
    worker.on('error', (err) => onIdleDeath(
      `crashed between runs: ${workerFailureMessage(err)}`,
    ));
    worker.on('exit', (code) => onIdleDeath(`exited between runs (code ${code})`));
    this.ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('browser_repl worker did not start')), READY_TIMEOUT_MS);
      const onMessage = (msg: WorkerMessage) => {
        if (msg?.type === 'ready') {
          started = true;
          clearTimeout(timer);
          worker.off('message', onMessage);
          resolve();
        }
      };
      worker.on('message', onMessage);
      worker.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      // A runner that dies before it is ready says so now, with its code.
      worker.once('exit', (code: number) => {
        clearTimeout(timer);
        reject(new Error(`browser_repl runtime exited during startup (code ${code})`));
      });
      worker.postMessage({ type: 'init', tools: this.tools });
    });
    // A `browser.*` call that arrives with no run active — a setTimeout or an
    // un-awaited promise left behind by the previous run — gets an immediate
    // refusal instead of silence: no listener would otherwise answer it, the
    // worker-side promise would hang forever, and the browser must not be
    // driven by code whose run already reported back.
    worker.on('message', (msg: WorkerMessage) => {
      if (this.activeRunId !== null || msg?.type !== 'call' || this.worker !== worker) return;
      worker.postMessage({
        type: 'callResult',
        callId: msg.callId,
        ok: false,
        error: lateCallRefusal(typeof msg.name === 'string' ? msg.name : '?', 'browser_repl'),
      });
    });
    return { worker, ready: this.ready, fresh: true };
  }

  private async waitBeforeRun(work: Promise<unknown>, timeoutMs: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        work.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async execute(code: string, timeoutMs: number, bridge: BridgeCall): Promise<BrowserReplRunOutcome> {
    if (this.disposed) throw new Error('browser_repl session is disposed');
    const started = Date.now();
    const ledger: string[] = [];
    let callCount = 0;
    // First failure only: the snippet may catch and carry on, and the step that
    // broke the flow is the one the caller is looking for.
    let failedStep: number | undefined;
    let failedCall: string | undefined;
    const record = (line: string, failure?: string) => {
      callCount++;
      if (ledger.length < LEDGER_MAX_LINES) ledger.push(line);
      if (failure !== undefined && failedStep === undefined) {
        failedStep = callCount;
        failedCall = failure;
      }
    };
    const hintCollector = new RunHintCollector();
    const hints = hintCollector.lines;
    const images = new RunImageCollector();
    const consoleBuf = new OutputBuffer(CONSOLE_CAP_BYTES);
    const notStarted = (error: string): BrowserReplRunOutcome => ({
      ledger, hints, freshRuntime: false, callCount: 0, ok: false, elapsedMs: Date.now() - started,
      console: consoleBuf.render(), error, timedOut: false,
    });

    // Let the previous run's in-flight browser calls land before choosing a
    // worker. The idle worker can exit while we wait for a call to finish.
    if (this.straggling.size > 0) {
      const landed = await this.waitBeforeRun(Promise.allSettled(this.straggling), timeoutMs);
      if (this.disposed) throw new Error('browser_repl session is disposed');
      if (!landed) {
        return notStarted(
          `a browser call started by the previous (killed) run is still running after ${timeoutMs}ms; ` +
            'this run did not start — retry once it finishes',
        );
      }
    }

    // After the exit report, a run would reach a dead worker. Wait for close
    // to return its slot and record the idle death before starting a new one.
    const closing = this.worker?.closingAfterExitReport;
    if (closing) {
      const closed = await this.waitBeforeRun(closing, Math.min(timeoutMs, READY_TIMEOUT_MS));
      if (this.disposed) throw new Error('browser_repl session is disposed');
      if (!closed) {
        this.killWorker('did not close after reporting worker exit');
        return notStarted('the previous browser_repl runtime did not close in time. This run did not start.');
      }
    }
    const previousDeath = this.previousDeath;
    this.previousDeath = undefined;
    let runner: { worker: RunnerProcess; ready: Promise<void>; fresh: boolean };
    try {
      runner = this.ensureWorker();
    } catch (error) {
      this.previousDeath = previousDeath;
      return notStarted(`browser_repl: ${error instanceof Error ? error.message : String(error)}`);
    }
    const { worker, ready, fresh } = runner;
    const base = { ledger, hints, freshRuntime: fresh, previousDeath: fresh ? previousDeath : undefined };
    const withHintCount = () => ({
      ...base,
      hintsElided: hintCollector.elided,
      images: images.images,
      imagesElided: images.elided,
    });
    /** The first failed call, folded into every outcome shape below. */
    const failure = () => ({
      ...(failedStep !== undefined && { failedStep, failedCall }),
    });
    const abort = (error: string) => ({
      ...withHintCount(),
      ...failure(),
      callCount,
      ok: false,
      elapsedMs: Date.now() - started,
      console: consoleBuf.render(),
      error,
      timedOut: false,
    });

    try {
      await ready;
    } catch (error) {
      this.killWorker('failed to start');
      return abort(`browser_repl runtime failed to start: ${error instanceof Error ? error.message : String(error)}`);
    }

    const id = this.nextRunId++;
    const inFlight = new Set<Promise<unknown>>();

    return new Promise<BrowserReplRunOutcome>((resolve) => {
      let settled = false;
      const finish = (
        outcome: Omit<BrowserReplRunOutcome, 'ledger' | 'hints' | 'hintsElided' | 'callCount' | 'freshRuntime' | 'previousDeath' | 'elapsedMs' | 'console' | 'failedStep' | 'failedCall'>,
      ) => {
        if (settled) return;
        settled = true;
        // Nothing can ride in this result any more: a later image would be an
        // id in the script's value naming a block no reader ever sees.
        images.close();
        this.activeRunId = null;
        clearTimeout(timer);
        worker.off('message', onMessage);
        worker.off('error', onError);
        worker.off('exit', onExit);
        for (const pending of inFlight) {
          this.straggling.add(pending);
          void pending.finally(() => this.straggling.delete(pending));
        }
        resolve({ ...withHintCount(), ...failure(), ...outcome, callCount, elapsedMs: Date.now() - started, console: consoleBuf.render() });
      };

      const timer = setTimeout(() => {
        this.killWorker(`stopped by the ${timeoutMs}ms timeout`);
        finish({
          ok: false,
          error: `the code was stopped by the ${timeoutMs}ms timeout`,
          timedOut: true,
        });
      }, timeoutMs);

      const onMessage = (msg: WorkerMessage) => {
        if (!msg || typeof msg !== 'object') return;
        switch (msg.type) {
          case 'console':
            if (typeof msg.text === 'string') consoleBuf.append(Buffer.from(msg.text, 'utf8'));
            return;
          case 'call': {
            const callId = msg.callId;
            const name = typeof msg.name === 'string' ? msg.name : '';
            // A timer left by an earlier run fires during this one carrying its
            // own run's id. Executing it here would drive the page between this
            // run's steps and record it into this run's action trace.
            if (msg.runId !== id) {
              worker.postMessage({ type: 'callResult', callId, ok: false, error: lateCallRefusal(name || '?', 'browser_repl') });
              return;
            }
            const args = msg.args && typeof msg.args === 'object' ? msg.args : {};
            const reply = (message: Record<string, unknown>) => {
              // After a timeout the worker is gone; the handler ran to
              // completion for the page's sake and the reply has nowhere to go.
              if (settled || this.worker !== worker) return;
              worker.postMessage({ type: 'callResult', callId, ...message });
            };
            const pending = bridge(name, args).then(
              (outcome) => {
                record(outcome.ledger, outcome.ok ? undefined : name);
                if (!outcome.ok) {
                  reply({ ok: false, error: outcome.error });
                  return;
                }
                // The run is over: its outcome has been handed back already, so
                // a late hint would be appended to an array nobody reads again.
                if (!settled) hintCollector.record(outcome.hints, callCount);
                const mark = images.offer(outcome.images, callCount);
                reply({ ok: true, value: { ...outcome.value, ...mark } });
              },
              // The bridge reports handler failures as outcomes; a rejection here
              // is a bug in the bridge itself. Still answer, or the script hangs.
              (error: unknown) => {
                const message = error instanceof Error ? error.message : String(error);
                record(`${name}(…) THREW ${message}`, name);
                reply({ ok: false, error: `browser.${name}: bridge failure: ${message}` });
              },
            );
            inFlight.add(pending);
            void pending.finally(() => inFlight.delete(pending));
            return;
          }
          case 'result':
            if (msg.id !== id) return;
            if (msg.ok) {
              finish({
                ok: true,
                result: truncateText(typeof msg.result === 'string' ? msg.result : '', RESULT_CAP_BYTES),
                timedOut: false,
              });
            } else {
              finish({ ok: false, error: typeof msg.error === 'string' ? msg.error : 'unknown error', timedOut: false });
            }
            return;
          default:
            return;
        }
      };
      const onError = (err: unknown) => {
        const message = workerFailureMessage(err);
        this.killWorker(`crashed: ${message}`);
        finish({ ok: false, error: `browser_repl runtime crashed: ${message}`, timedOut: false });
      };
      const onExit = (exitCode: number) => {
        if (settled) return;
        this.killWorker(`exited with code ${exitCode}`);
        finish({ ok: false, error: `browser_repl runtime exited (code ${exitCode})`, timedOut: false });
      };

      worker.on('message', onMessage);
      worker.on('error', onError);
      worker.on('exit', onExit);
      this.activeRunId = id;
      worker.postMessage({ type: 'run', id, code });
    });
  }
}
