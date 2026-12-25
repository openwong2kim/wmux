import { terminalCoreSelection } from '../shared/terminalCoreSettings';
/** Opt-in native snapshot candidate. Text and ANSI have separate delivery
 * gates; unsupported requests retain the reference path. */
import path from 'node:path';
import { createRequire } from 'node:module';
import { describeNativeError, isNativeAllocFailure, nativeCorePath, type NativeFrozenRing } from '../shared/nativeTerminalCore';
import type { SnapshotRequest, SnapshotOutcome, TextSnapshotOutcome } from './HeadlessSnapshot';
import { incompleteUtf8SuffixLength } from './util/ansiStreamScan';
import { nativeScrollbackCap } from './nativeSnapshotLimits';

interface NativeTerminal {
  feed(bytes: Uint8Array): void;
  /** ANSI feed; true once the snapshot is refused for good (stop feeding).
   * An alternate screen's width change is not reported: leaving that screen
   * later in the stream lifts it, so feeding goes on. */
  feedXterm(bytes: Uint8Array, requestedScrollback: number): boolean;
  /** Every refusal family the ANSI feed met, the reported one first. Absent
   *  from a module built before it. */
  refusalFamilies?(): string[];
  feedFrozen(source: NativeFrozenRing, start: number, end: number): void;
  resize(cols: number, rows: number): void;
  /** ConPTY's resize rules (xterm's `windowsPty`). Absent from a module built
   *  before it (capability `conpty-reflow-v1`). */
  setConptyRows?(on: boolean): void;
  textSnapshot(undimmed: boolean): Omit<Extract<TextSnapshotOutcome, { ok: true }>, 'ok' | 'bytesIn' | 'durationMs'>;
  /** Payload with modes, cursor visibility and pending input tail; throws
   * `margins`, `partial-tail-overflow` or an `unsupported-*` refusal. */
  ansiSnapshot(requestedScrollback?: number): Buffer;
  dispose(): void;
}
interface NativeModule {
  nativeCoreAbiVersion(): number;
  nativeCoreCapabilities?(): string[];
  NativeTerminal: new (cols: number, rows: number, scrollback: number) => NativeTerminal;
  /** Fills this thread's parser pool (one vte parser, its 2 MiB sync buffer).
   *  Absent from a module built before it. */
  warmTerminalParsers?(): void;
}
let cached: { file: string; module: NativeModule } | undefined;
const requireNative = createRequire(path.join(process.cwd(), 'wmux-native-loader.cjs'));
function load(): NativeModule {
  const file = terminalCoreSelection() === 'rust' ? nativeCorePath() : process.env.WMUX_RUST_SNAPSHOT_MODULE;
  if (!file || !path.isAbsolute(file)) throw new Error('WMUX_RUST_SNAPSHOT_MODULE must name an absolute native module path');
  if (cached?.file !== file) {
    const module = requireNative(file) as NativeModule;
    if (typeof module.nativeCoreAbiVersion !== 'function' || module.nativeCoreAbiVersion() !== 1 || typeof module.NativeTerminal !== 'function') {
      throw new Error('Native snapshot ABI mismatch; rebuild the native-core module');
    }
    cached = { file, module };
  }
  return cached.module;
}

/**
 * Takes the snapshot parser's one infallible allocation (vte's 2 MiB sync
 * buffer, reused by every later snapshot on this thread) at daemon start,
 * while memory is not yet short (#3440). A module that cannot load, or one
 * built before the call, is left to the snapshot path, which reports it.
 */
export function warmRustSnapshot(): void {
  try { load().warmTerminalParsers?.(); }
  catch { /* the first snapshot reports a load error itself */ }
}

/**
 * Parse time a snapshot spends between two yields to the event loop. The feed
 * goes in 256 KiB slices (~1.5 ms each natively); yielding after every slice
 * made a snapshot wait one whole loop turn per slice, and under heavy output a
 * turn is tens of milliseconds, so a 3 MiB ring took ~20 times its parse time
 * while it held the shared snapshot queue (#3510). Yielding once this much
 * parse has run keeps each block near 10 ms, and spends far fewer turns.
 */
export const SNAPSHOT_YIELD_AFTER_MS = 8;

/** Yields to the event loop once SNAPSHOT_YIELD_AFTER_MS of parse ran since the last yield. */
function parseYielder(): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < SNAPSHOT_YIELD_AFTER_MS) return;
    await new Promise<void>(resolve => setImmediate(resolve));
    since = performance.now();
  };
}

export function generateRustSnapshot(req: SnapshotRequest, kind: 'ansi'): Promise<SnapshotOutcome>;
export function generateRustSnapshot(req: SnapshotRequest, kind: 'text'): Promise<TextSnapshotOutcome>;
export async function generateRustSnapshot(req: SnapshotRequest, kind: 'ansi' | 'text'): Promise<SnapshotOutcome | TextSnapshotOutcome> {
  const started = performance.now();
  let term: NativeTerminal | undefined;
  try {
    const requested = Number.isFinite(req.scrollback ?? 5000) ? Math.max(0, Math.min(100000, Math.floor(req.scrollback ?? 5000))) : 0;
    let cols = req.geometry?.start.cols ?? req.cols;
    let rows = req.geometry?.start.rows ?? req.rows;
    // An attach asks for 100k rows of history. The native grid allocates rows
    // only as output fills them, so cap it at the grid's cell limit for every
    // recorded size; the snapshot refuses a history that reached the cap.
    const scrollback = kind === 'ansi' ? Math.min(requested, nativeScrollbackCap(req)) : requested;
    const native = load();
    if (kind === 'ansi' && !native.nativeCoreCapabilities?.().includes('ansi-v3')) {
      throw new Error('Native ANSI capability missing; rebuild the native-core module');
    }
    // xterm turns reflow off below build 21376; the grid always reflows. An
    // older module lacks a ConPTY resize rule. Both refuse, and xterm replays.
    if (req.windowsPty && (!native.nativeCoreCapabilities?.().includes('conpty-reflow-v1') || (req.windowsPty.buildNumber ?? 21376) < 21376)) {
      return { ok: false, reason: 'error', detail: 'unsupported-conpty: ConPTY resize rules this module does not model' };
    }
    const nativeTerminal = new native.NativeTerminal(cols, rows, scrollback);
    term = nativeTerminal;
    if (req.windowsPty) nativeTerminal.setConptyRows?.(true);
    let carry = Buffer.alloc(0);
    const yieldToLoop = parseYielder();
    let bytesIn = 0;
    // Set once the native terminal refuses the ANSI snapshot for good and has
    // scanned its bounded stretch past the refusal for other refusal families
    // (NativeTerminal.feedXterm): parsing on would only delay the fallback.
    let refused = false;
    // A refusal already met: running out of budget during the scan past it
    // still reports that refusal, not the budget.
    const refusedAlready = (): boolean => kind === 'ansi' && (nativeTerminal.refusalFamilies?.().length ?? 0) > 0;
    const feed = async (raw: Buffer): Promise<boolean> => {
      bytesIn += raw.length;
      if (refused) return true;
      const data = carry.length ? Buffer.concat([carry, raw]) : raw;
      carry = Buffer.alloc(0);
      for (let offset = 0; offset < data.length;) {
        const end = Math.min(offset + 256 * 1024, data.length);
        const pending = incompleteUtf8SuffixLength(data.subarray(offset, end));
        const bytes = data.subarray(offset, end - pending);
        if (end === data.length) { carry = Buffer.from(data.subarray(end - pending)); offset = end; }
        else offset = end - pending;
        if (bytes.length) {
          // The ANSI feed also tracks margins, cursor visibility and the
          // pending tail natively, as ansiStreamScan does for xterm.
          if (kind !== 'ansi') nativeTerminal.feed(bytes);
          else if (nativeTerminal.feedXterm(bytes, requested)) { refused = true; return true; }
          await yieldToLoop();
        }
        if (performance.now() - started > (req.budgetMs ?? 4000)) {
          if (!refusedAlready()) return false;
          refused = true;
          return true;
        }
      }
      return true;
    };
    const resize = (c: number, r: number) => {
      c = Math.max(1, Math.floor(c)); r = Math.max(1, Math.floor(r));
      if (cols !== c || rows !== r) { nativeTerminal.resize(c, r); cols = c; rows = r; }
    };
    if (req.nativeSource) {
      if (kind !== 'text' || req.drainQueue) throw new Error('Native ring replay requires a read-only text request');
      nativeTerminal.feed(req.initial);
      const source = req.nativeSource;
      let position = 0;
      const advance = async (end: number) => {
        while (position < end) {
          const next = Math.min(position + 256 * 1024, end);
          nativeTerminal.feedFrozen(source, position, next);
          position = next;
          await yieldToLoop();
          if (performance.now() - started > (req.budgetMs ?? 4000)) return false;
        }
        return true;
      };
      for (const change of req.geometry?.changes ?? []) {
        if (!(await advance(change.offset))) return { ok: false, reason: 'budget' };
        resize(change.cols, change.rows);
      }
      if (!(await advance(source.size))) return { ok: false, reason: 'budget' };
      resize(req.cols, req.rows);
      return { ok: true, ...term.textSnapshot(req.undimmed ?? false), bytesIn: source.size + req.initial.length, durationMs: performance.now() - started };
    }
    let offset = 0;
    for (const change of req.geometry?.changes ?? []) {
      const at = Number.isFinite(change.offset) ? Math.max(offset, Math.min(req.initial.length, Math.floor(change.offset))) : offset;
      if (at > offset && !(await feed(req.initial.subarray(offset, at)))) return { ok: false, reason: 'budget' };
      offset = at; resize(change.cols, change.rows);
    }
    if (offset < req.initial.length && !(await feed(req.initial.subarray(offset)))) return { ok: false, reason: 'budget' };
    resize(req.cols, req.rows);
    for (;;) {
      const chunks = req.drainQueue?.() ?? [];
      if (!chunks.length) break;
      for (const chunk of chunks) if (!(await feed(chunk))) return { ok: false, reason: 'budget' };
    }
    if (kind === 'text') return { ok: true, ...term.textSnapshot(req.undimmed ?? false), bytesIn, durationMs: performance.now() - started };
    let core: Buffer;
    try {
      core = term.ansiSnapshot(requested); // A refusal set while feeding throws here.
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (detail === 'margins' || detail === 'partial-tail-overflow') return { ok: false, reason: detail };
      throw err;
    }
    // An incomplete UTF-8 character at the end goes out raw, as on xterm.
    return { ok: true, payload: Buffer.concat([core, carry]), bytesIn, durationMs: performance.now() - started };
  } catch (err) {
    const detail = describeNativeError(err);
    let families: string[] | undefined;
    try { families = kind === 'ansi' ? term?.refusalFamilies?.() : undefined; } catch { /* disposed or older module */ }
    // A refused allocation is told apart by its code, not by the text of `detail` (#3440).
    return { ok: false, reason: 'error', detail, ...(families?.length ? { families } : {}), ...(isNativeAllocFailure(err) ? { allocFailed: true as const } : {}) };
  } finally { term?.dispose(); }
}
