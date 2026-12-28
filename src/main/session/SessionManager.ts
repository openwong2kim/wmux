import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { SessionData } from '../../shared/types';
import type { PersistedShape } from '../metadata/MetadataStore';
import { METADATA_SCHEMA_VERSION } from '../metadata/MetadataStore';
import {
  atomicReadJSONSync,
  atomicWriteJSON,
  atomicWriteJSONSync,
  createMigrator,
  SESSION_DATA_REGISTRY,
  stateSlotsOnDisk,
} from '../../daemon/util/atomicWrite';
import { LAYOUT_HELD_TTL_HOURS } from '../../daemon/heldSessions';
import { AsyncQueue } from '../../daemon/util/AsyncQueue';
import { writeJsonAtomic } from '../../shared/settingsFile';

const DEBOUNCE_MS = 30_000;
const QUEUE_KEY = 'session';

/** Dated marker next to session.json: this profile recovered from corrupt
 *  slots, so the layout it used to hold is unknown. Honoured for
 *  LAYOUT_HELD_TTL_HOURS so holds and layout-dependent cleanup stay safe. */
export const LAYOUT_UNKNOWN_MARKER_FILE = 'session-layout-unknown.json';

export class SessionManager {
  /**
   * Resolved LAZILY (first use), never in the constructor. This class is
   * instantiated as a module-level singleton (session.handler.ts) — module
   * evaluation runs BEFORE index.ts applies WMUX_DATA_SUFFIX via
   * app.setPath('userData', …), so a constructor-captured path pins
   * session.json/metadata.json to the UN-suffixed userData dir. Every other
   * suffixed surface (pipes, daemon home, logs, tokens) is isolated, so a
   * suffixed instance (dev '-dev', bench/probe isolation, multi-instance)
   * silently reads/writes ANOTHER instance's session state — the same
   * hardcoded-shared-path class as the daemon auth-token bug fixed in #325.
   * First use is always an IPC handler or save path, well after the suffix
   * is applied, so lazy resolution is sufficient (no re-resolve needed).
   */
  private filePathCached: string | null = null;
  private get filePath(): string {
    return (this.filePathCached ??= path.join(app.getPath('userData'), 'session.json'));
  }
  /**
   * Separate file for the MetadataStore's `PersistedShape` (M0-e).
   *
   * Keeping metadata out of `session.json` is deliberate:
   *   - session.json is a large payload (workspaces + surfaces + scrollback
   *     refs) coalesced via a 30s debounce. Writing it inline on every
   *     metadata mutation would burn IO and stall the renderer.
   *   - metadata.json is small (paneId → PaneMetadata + version) and tied
   *     to a per-write sync atomic write, which is what the persist-then-
   *     publish race spec demands (#1: no subscriber may observe a state
   *     we have not durably recorded).
   *   - Corruption isolation: a torn write on metadata.json never poisons
   *     the workspace tree, and vice versa.
   *   - schema_version (M0-a + M0-f) lives inside the metadata envelope,
   *     so its evolution does not pull session.json migrations along.
   */
  /** Lazy for the same suffix-isolation reason as {@link filePath}. */
  private metadataFilePathCached: string | null = null;
  private get metadataFilePath(): string {
    return (this.metadataFilePathCached ??= path.join(app.getPath('userData'), 'metadata.json'));
  }
  private debounceTimer: NodeJS.Timeout | null = null;
  private pendingData: SessionData | null = null;
  private readonly queue = new AsyncQueue();
  // A4: 저장 순서 보증용 단조 증가 에폭. 이벤트 기반 sync save()가 커밋할 때마다
  // lastCommittedEpoch를 올린다. 비동기 쓰기(saveAsync/saveDebounced)는 스테이징
  // 시점의 에폭을 캡처하고, 실제 쓰기 직전 더 새로운 sync 커밋이 있었으면(에폭이
  // 앞서면) 자신의 오래된 스냅샷 쓰기를 건너뛴다.
  //
  // 리뷰 반영(파동 0 패널 — in-flight 역전): pre-write 검사만으로는 이미
  // `await atomicWriteJSON`에 진입한 async 쓰기가, 그 사이 발생한 sync 커밋을
  // 뒤늦은 rename으로 덮을 수 있다. 그래서 sync 커밋본을 `lastSyncCommit`으로
  // 보관하고, async 쓰기 완료 직후 "내 에폭 < 최신 sync 에폭"이면 그 sync 데이터를
  // 즉시 재기록해 복원한다(같은 큐 태스크 안 — 직렬). 최종 디스크 상태는 어떤
  // 인터리빙에서도 최신 커밋과 일치한다.
  private writeEpoch = 0;
  private lastCommittedEpoch = 0;
  private lastSyncCommit: { epoch: number; data: SessionData } | null = null;
  private priorLayoutUnknownAt: number | null = null;

  constructor() {
    // Paths deliberately NOT captured here — see the filePath getter.

    // Sync fallback for `flushSync()` on emergency exit paths
    // (Windows session-end, process crash handlers, etc.).
    this.queue.setSyncFallback(QUEUE_KEY, () => {
      if (this.pendingData !== null) {
        atomicWriteJSONSync(this.filePath, this.pendingData, {
          validate: SessionManager.isSessionData,
          rotationEnabled: true,
          durable: true,
        });
        this.pendingData = null;
      }
    });
  }

  /**
   * Atomic save: delegates to the shared atomic-write helper which
   * writes to .tmp, backs up the existing file to .bak, then renames
   * .tmp → session.json. If the process crashes mid-write, only the
   * .tmp file is corrupted; the original session.json (or .bak)
   * remains intact.
   *
   * Every session write is durable (the temp file is fsynced before the
   * rename): a hard power loss or bugcheck can otherwise replay the
   * directory entries while the file data is still zero-filled.
   *
   * Synchronous — used by IPC handlers and the Windows session-end
   * emergency path, both of which require the write to complete
   * inline. T2 keeps this signature frozen.
   */
  save(data: SessionData): void {
    // If a debounced write is queued, drop it — we're about to
    // persist a newer snapshot synchronously and do not want the
    // older async payload to overwrite it on completion.
    this.queue.clear();
    // A4: 이 sync 커밋이 어떤 이전 async 스테이징보다 최신임을 에폭으로 표식.
    const epoch = ++this.writeEpoch;
    try {
      atomicWriteJSONSync(this.filePath, data, {
        validate: SessionManager.isSessionData,
        rotationEnabled: true,
        durable: true,
      });
      this.pendingData = null;
      this.lastCommittedEpoch = epoch;
      // in-flight async 역전 복원용 보관(위 필드 주석 참조).
      this.lastSyncCommit = { epoch, data };
      // v2 RCA fix (axis A ③): log exactly which ptyIds this snapshot commits so
      // a fossil-vs-fresh persistence question is answerable from the log alone.
      console.log(`[SessionManager] save: ${SessionManager.summarizePtyIds(data)}`);
    } catch (err) {
      console.error('[SessionManager] Failed to save session:', err);
    }
  }

  /**
   * A4 (NB2 파동 0) — 비동기 주기 저장. 렌더러의 5초 크래시-세이프티 틱이 이
   * 경로를 쓴다. `save()`와 동일한 원자성(tmp+rename+.bak)이지만 main-side 쓰기가
   * 비동기라 main 이벤트 루프를 블록하지 않는다.
   *
   * 유실 창 불변: 이 경로는 debounce가 없다 — 매 5초 틱마다 즉시 비동기 쓰기를
   * 큐에 넣으므로 크래시 시 최대 유실 창은 기존 동기 5초 틱과 동일(≤5초)하다.
   * `saveDebounced`(30초)를 쓰지 않는 이유가 이것이다(창을 30초로 늘리므로).
   *
   * 정본 우선순위: 이벤트 기반 sync `save()`(ptyId 변경 — 리부트 생존 경로)가
   * 이후 발생하면 큐를 비우고 pendingData=null로 만들어 더 최신 스냅샷이 이긴다.
   * 종료 경로(flush/flushSync)는 pendingData를 동기 flush하므로 마지막 async
   * 스테이징도 디스크에 반영된다.
   */
  saveAsync(data: SessionData): void {
    this.pendingData = data;
    const epoch = ++this.writeEpoch;
    void this.queue.enqueue(QUEUE_KEY, async () => {
      await this.writeStagedAsync(epoch, 'saveAsync');
    });
  }

  /**
   * 비동기 스테이징 쓰기 공통 경로(saveAsync·saveDebounced).
   *  1) pre-write: 더 새로운 sync 커밋이 이미 있으면 stale 스냅샷 쓰기를 건너뛴다.
   *  2) write: 원자적(tmp+rename+.bak) 비동기 쓰기.
   *  3) post-write 복원(리뷰 반영): await 중 sync 커밋이 끼어들어 우리 rename이
   *     그것을 덮었다면, 보관해 둔 sync 커밋본을 즉시 재기록한다. 복원 중 또
   *     새 sync가 오면 루프가 다시 잡는다(에폭 단조 — 유한 종료).
   */
  private async writeStagedAsync(epoch: number, tag: string): Promise<void> {
    const payload = this.pendingData;
    if (payload === null) return;
    if (this.lastCommittedEpoch > epoch) {
      if (this.pendingData === payload) this.pendingData = null;
      return;
    }
    try {
      await atomicWriteJSON(this.filePath, payload, {
        validate: SessionManager.isSessionData,
        rotationEnabled: true,
        durable: true,
      });
      this.lastCommittedEpoch = Math.max(this.lastCommittedEpoch, epoch);
      if (this.pendingData === payload) {
        this.pendingData = null;
        console.log(`[SessionManager] ${tag}: ${SessionManager.summarizePtyIds(payload)}`);
      }
      // post-write 복원 루프: 우리(에폭 epoch)가 더 새로운 sync 커밋(에폭 >epoch)을
      // rename으로 덮었을 수 있다 — 그 sync 데이터를 다시 커밋해 디스크를 최신으로.
      let restoredEpoch = epoch;
      while (this.lastSyncCommit && this.lastSyncCommit.epoch > restoredEpoch) {
        const sync = this.lastSyncCommit;
        await atomicWriteJSON(this.filePath, sync.data, {
          validate: SessionManager.isSessionData,
          rotationEnabled: true,
          durable: true,
        });
        restoredEpoch = sync.epoch;
        console.log(
          `[SessionManager] ${tag}: restored newer sync commit (epoch ${sync.epoch}) over stale async write`,
        );
      }
    } catch (err) {
      console.error(`[SessionManager] Failed to save session (${tag}):`, err);
    }
  }

  /**
   * Debounced save — coalesces frequent updates (periodic scrollback
   * timestamp refreshes, etc.) over 30s. Funnels through an
   * `AsyncQueue` so overlapping debounced writes serialize safely
   * against the shared `.bak`/`.tmp` rotation.
   */
  saveDebounced(data: SessionData): void {
    this.pendingData = data;

    if (this.debounceTimer !== null) {
      return;
    }

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      const snapshot = this.pendingData;
      if (snapshot === null) return;

      // 리뷰 반영: debounce 경로도 saveAsync와 같은 에폭 가드·post-write 복원을
      // 공유한다(in-flight 역전으로 sync 커밋을 덮는 동일 레이스가 있었음).
      const epoch = ++this.writeEpoch;
      void this.queue.enqueue(QUEUE_KEY, async () => {
        await this.writeStagedAsync(epoch, 'saveDebounced');
      });
    }, DEBOUNCE_MS);
  }

  /**
   * True while this run or the dated marker next to session.json remembers a
   * clean recovery from corrupt slots. The marker lasts as long as a layout
   * hold (LAYOUT_HELD_TTL_HOURS), so later boots keep preserving the terminals
   * the lost layout may have held and skip cleanup that needs its keep set.
   */
  hasUnknownPriorLayout(now: number = Date.now()): boolean {
    const inMemory = this.priorLayoutUnknownAt;
    const marker = this.layoutUnknownMarkerTime(now);
    const latest = Math.max(inMemory ?? Number.NEGATIVE_INFINITY, marker ?? Number.NEGATIVE_INFINITY);
    return Number.isFinite(latest) && now - latest < LAYOUT_HELD_TTL_HOURS * 60 * 60 * 1000;
  }

  private get layoutUnknownMarkerPath(): string {
    return path.join(path.dirname(this.filePath), LAYOUT_UNKNOWN_MARKER_FILE);
  }

  /** Dated marker timestamp, falling back to its mtime when unreadable or
   *  malformed. Null when there is no marker; a present marker that cannot be
   *  inspected at all counts as fresh so protection never drops on an I/O error. */
  private layoutUnknownMarkerTime(now: number): number | null {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.layoutUnknownMarkerPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? null : now;
    }
    if (!stat.isFile()) return null;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.layoutUnknownMarkerPath, 'utf8'));
      const at = typeof parsed === 'object' && parsed !== null
        ? (parsed as Record<string, unknown>)['at']
        : undefined;
      if (typeof at === 'number' && Number.isFinite(at)) return at;
    } catch {
      // Unreadable or malformed marker: the modification time still dates it.
    }
    return stat.mtimeMs;
  }

  private markUnknownPriorLayout(now: number = Date.now()): void {
    this.priorLayoutUnknownAt = now;
    try {
      writeJsonAtomic(this.layoutUnknownMarkerPath, { at: now });
    } catch (err) {
      console.warn('[SessionManager] could not write layout recovery marker:', err);
    }
  }

  /** Await any queued async writes. Also cancels the pending debounce timer. */
  async flush(): Promise<void> {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
      if (this.pendingData !== null) {
        this.save(this.pendingData);
      }
    }
    await this.queue.flush();
  }

  /**
   * Process-exit friendly drain. Cancels the debounce timer and runs
   * any registered sync fallbacks for queued async writes.
   *
   * Order (T14 fix — matches StateWriter.flushSync):
   *   1. Cancel the debounce timer.
   *   2. Drive the queue's sync fallback first so a currently-running
   *      async task does not race us on `pendingData`.
   *   3. If `pendingData` is still staged after the drain, persist it
   *      inline (normal case: debounce timer had not fired yet).
   */
  flushSync(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.queue.flushSync();

    if (this.pendingData !== null) {
      const data = this.pendingData;
      this.pendingData = null;
      try {
        atomicWriteJSONSync(this.filePath, data, {
          validate: SessionManager.isSessionData,
          rotationEnabled: true,
          durable: true,
        });
        // v2 RCA fix (axis A ③): session-end's LAST write must be observable too
        // — same ptyId summary as save()/load() so a reboot postmortem can see
        // exactly what hit disk last.
        console.log(`[SessionManager] flushSync: ${SessionManager.summarizePtyIds(data)}`);
      } catch (err) {
        console.error('[SessionManager] flushSync immediate write failed:', err);
      }
    }
  }

  /**
   * #1250: the persisted auto-update toggle, as a targeted read.
   *
   * The updater needs the value before the renderer's session load runs, and
   * load() is the wrong tool: it pulls the whole workspace payload through
   * the migration machinery and logs a second load line, all for one boolean.
   * Returns null when nothing is persisted (first launch, or a locked/corrupt
   * file — the caller keeps its default rather than failing the boot).
   */
  readAutoUpdateEnabled(): boolean | null {
    try {
      const loaded = atomicReadJSONSync<SessionData>(this.filePath, {
        validate: SessionManager.isSessionData,
      });
      return loaded?.autoUpdateEnabled ?? null;
    } catch {
      return null;
    }
  }

  /** The persisted Settings › Git safety "Wait for checks before ready for
   *  review" (minutes), read at boot like the fix-cycle cap below; null when
   *  none is saved. */
  readReviewNudgeHoldMinutes(): number | null {
    try {
      const loaded = atomicReadJSONSync<SessionData>(this.filePath, {
        validate: SessionManager.isSessionData,
      });
      return typeof loaded?.reviewNudgeHoldMinutes === 'number' ? loaded.reviewNudgeHoldMinutes : null;
    } catch {
      return null;
    }
  }

  /** The persisted Settings › Git safety "Fix cycles before asking you",
   *  read at boot so the saved cap holds before the renderer restores; null
   *  when none is saved. */
  readPrFixCycleCap(): number | null {
    try {
      const loaded = atomicReadJSONSync<SessionData>(this.filePath, {
        validate: SessionManager.isSessionData,
      });
      return typeof loaded?.prFixCycleCap === 'number' ? loaded.prFixCycleCap : null;
    } catch {
      return null;
    }
  }

  /** The persisted Settings › Show pull request status choice, read at
   *  boot so a saved "off" holds before the renderer restores; null when
   *  none is saved. */
  readPrStatusEnabled(): boolean | null {
    try {
      const loaded = atomicReadJSONSync<SessionData>(this.filePath, {
        validate: SessionManager.isSessionData,
      });
      return typeof loaded?.prStatusEnabled === 'boolean' ? loaded.prStatusEnabled : null;
    } catch {
      return null;
    }
  }

  /** A saved workspace's name, read at boot for a notice; null when unknown. */
  readWorkspaceName(workspaceId: string): string | null {
    try {
      const loaded = atomicReadJSONSync<SessionData>(this.filePath, {
        validate: SessionManager.isSessionData,
      });
      const name = loaded?.workspaces.find((w) => w.id === workspaceId)?.name;
      return typeof name === 'string' && name ? name : null;
    } catch {
      return null;
    }
  }

  /** The persisted Settings › Spell check choice, read before the first
   *  window like readAutoUpdateEnabled; null when none is saved. */
  readSpellcheckEnabled(): boolean | null {
    try {
      const loaded = atomicReadJSONSync<SessionData>(this.filePath, {
        validate: SessionManager.isSessionData,
      });
      return typeof loaded?.spellcheckEnabled === 'boolean' ? loaded.spellcheckEnabled : null;
    } catch {
      return null;
    }
  }

  /**
   * The persisted window glass level, as a targeted read. The window is built
   * before the renderer loads the session, and on Windows the glass level
   * decides the window's background material at construction. Same shape as
   * readAutoUpdateEnabled; the caller whitelists the raw value. Returns null
   * when nothing is persisted, which the caller reads as the default level.
   */
  readWindowGlass(): unknown {
    try {
      const loaded = atomicReadJSONSync<SessionData>(this.filePath, {
        validate: SessionManager.isSessionData,
      });
      return loaded?.windowGlass ?? null;
    } catch {
      return null;
    }
  }

  /**
   * The glass level the renderer last applied to the window on Windows
   * (`windowGlassEffective`), read before the window exists like
   * readWindowGlass: 'off' while the theme blocks glass even though the
   * user's level is Soft or Clear. Raw value; the caller checks it. Null when
   * nothing is persisted.
   */
  readWindowGlassEffective(): unknown {
    try {
      const loaded = atomicReadJSONSync<SessionData>(this.filePath, {
        validate: SessionManager.isSessionData,
      });
      return loaded?.windowGlassEffective ?? null;
    } catch {
      return null;
    }
  }

  /**
   * The theme polarity the renderer last saved ('dark' | 'light'), read before
   * the window exists so a glass window starts in its theme's tone (see
   * initialWindowsAppearance). Raw value; the caller whitelists it.
   * `undefined` means no session could be read (a first run), and `null` a
   * session saved before the polarity was, which keeps its old start.
   */
  readWindowAppearance(): unknown {
    try {
      const loaded = atomicReadJSONSync<SessionData>(this.filePath, {
        validate: SessionManager.isSessionData,
      });
      if (!loaded) return undefined;
      return loaded.windowAppearance ?? null;
    } catch {
      return undefined;
    }
  }

  /**
   * The theme mode the renderer last saved ('light' | 'dark' | 'system'),
   * read before the window exists: a System-mode window must not start with
   * a forced appearance (see createWindow). Raw value; undefined when absent.
   */
  readThemeMode(): unknown {
    try {
      const loaded = atomicReadJSONSync<SessionData>(this.filePath, {
        validate: SessionManager.isSessionData,
      });
      return loaded?.themeMode;
    } catch {
      return undefined;
    }
  }

  /**
   * The UI locale the renderer last saved, read before the window exists so
   * its first render is in that language (shared/startLocale.ts). Raw value;
   * the caller whitelists it. Null when none could be read.
   */
  readLocale(): unknown {
    try {
      return atomicReadJSONSync<SessionData>(this.filePath, {
        validate: SessionManager.isSessionData,
      })?.locale ?? null;
    } catch {
      return null;
    }
  }

  /**
   * The persisted per-site memory toggle, as a targeted read.
   *
   * Same shape and same reasoning as readAutoUpdateEnabled: the browser RPC
   * handlers need one boolean per call and must not pull the whole workspace
   * payload through the migration machinery to get it. Returns null when
   * nothing is persisted (first launch, or a locked/corrupt file), which the
   * caller reads as the default — ON.
   */
  readSiteMemoryEnabled(): boolean | null {
    try {
      const loaded = atomicReadJSONSync<SessionData>(this.filePath, {
        validate: SessionManager.isSessionData,
      });
      return loaded?.siteMemoryEnabled ?? null;
    } catch {
      return null;
    }
  }

  /**
   * The persisted site guide pointer toggle, as a targeted read. Same shape as
   * readSiteMemoryEnabled, but null is read by the caller as OFF: this feature
   * reads files from disk on every landing and is opt-in.
   */
  readSiteGuidesEnabled(): boolean | null {
    try {
      const loaded = atomicReadJSONSync<SessionData>(this.filePath, {
        validate: SessionManager.isSessionData,
      });
      return loaded?.siteGuidesEnabled ?? null;
    } catch {
      return null;
    }
  }

  load(): SessionData | null {
    // v2 RCA fix (adversarial review): distinguish "no session file" (true
    // first launch → null) from "file exists but unreadable" (transient AV/
    // indexer lock at boot). The old catch collapsed both to null; the renderer
    // treats null as FIRST LAUNCH, sets sessionLoadedRef=true, and the very
    // next event-driven save would overwrite the user's good session.json with
    // the default empty workspace. Rethrowing instead makes the IPC reject →
    // the renderer's startup catch runs the clearAllPtyState fallback with
    // sessionLoadedRef=false, which gates ALL saves — the on-disk layout
    // survives for the next boot.
    //
    // Checked before the read: a validator rejection quarantines (moves) the
    // file during the read, and a boot-time targeted read (e.g.
    // readSpellcheckEnabled) may already have quarantined it before load runs.
    // stateSlotsOnDisk counts kept copies, so either still looks like a
    // session existed rather than a first launch.
    const hadSession = stateSlotsOnDisk(this.filePath);
    let unreadable = false;
    let migratorFailed = false;
    try {
      // T7: wire the lazy-migration hook. Production registry ships
      // as identity (v1, no steps) and `createMigrator` safely
      // short-circuits legacy payloads without a `version` marker
      // (SessionData historically shipped without one). Wiring this
      // here makes future schema revisions land without further
      // call-site changes.
      const migrator = createMigrator<SessionData>(
        SESSION_DATA_REGISTRY,
        this.filePath,
      );
      const trackedMigrator = (data: unknown, fromVersion: number): { data: SessionData; version: number } => {
        try {
          return migrator(data, fromVersion);
        } catch (err) {
          migratorFailed = true;
          throw err;
        }
      };
      const loaded = atomicReadJSONSync<SessionData>(this.filePath, {
        validate: SessionManager.isSessionData,
        migrator: trackedMigrator,
        onUnreadable: () => { unreadable = true; },
      });
      // The atomic-read helper swallows read/validate failures internally
      // (falls through the .bak chain, then returns null). A read error on
      // any slot, or a throwing migrator, means we cannot tell "corrupt" from
      // "locked/unsupported": keep refusing so a good file is never replaced.
      // Otherwise every slot was readable and invalid — nothing left to
      // salvage — so start clean and remember that the old layout is unknown.
      if (loaded === null) {
        if (unreadable || migratorFailed) {
          throw new Error('session.json exists but could not be read/validated — refusing to treat as first launch');
        }
        if (hadSession) {
          console.warn('[SessionManager] session.json and all backups are corrupt — starting a clean session');
          this.markUnknownPriorLayout();
          return null;
        }
      }
      // v2 RCA fix (axis A ③): log which ptyIds we actually loaded. Correlated
      // with the daemon's recovery log, a mismatch here is the fossil-reattach
      // signature (session.json holds a ptyId the daemon no longer has).
      console.log(`[SessionManager] load from ${path.basename(this.filePath)}: ${loaded ? SessionManager.summarizePtyIds(loaded) : '(no session file)'}`);
      return loaded;
    } catch (err) {
      console.error('[SessionManager] Failed to load session:', err);
      if (hadSession || unreadable || migratorFailed) throw err;
      return null;
    }
  }

  /** Truncation caps for the ptyId log summary — one knob, three call sites
   *  (save/load/flushSync) so the correlated log lines can never drift. */
  private static readonly LOG_MAX_IDS = 6;
  private static readonly LOG_ID_PREFIX = 16;

  /** One-line ptyId summary shared by save()/load()/flushSync() logging. */
  private static summarizePtyIds(data: SessionData): string {
    const ids = SessionManager.collectPtyIds(data);
    const shown = ids.slice(0, SessionManager.LOG_MAX_IDS).map((i) => i.slice(0, SessionManager.LOG_ID_PREFIX)).join(', ');
    return `${ids.length} pty [${shown}${ids.length > SessionManager.LOG_MAX_IDS ? ', …' : ''}]`;
  }

  /**
   * v2 RCA fix (axis A ③): enumerate every persisted surface ptyId in a
   * SessionData snapshot. Used for save/load logging, so fossil-ptyId
   * persistence and `.bak`-fallback resurrection are observable in the log,
   * and for the list of terminals the layout holds (layoutHold.ts).
   */
  static collectPtyIds(data: SessionData): string[] {
    const ids: string[] = [];
    const walk = (pane: unknown): void => {
      if (!pane || typeof pane !== 'object') return;
      const p = pane as { type?: string; surfaces?: Array<{ ptyId?: string }>; children?: unknown[] };
      if (p.type === 'leaf') {
        for (const s of p.surfaces ?? []) if (s.ptyId) ids.push(s.ptyId);
      } else if (Array.isArray(p.children)) {
        for (const c of p.children) walk(c);
      }
    };
    for (const ws of data.workspaces ?? []) {
      walk((ws as { rootPane?: unknown }).rootPane);
      // #977 — stashed panes hold live ptyIds too. A reboot postmortem that
      // cannot see them reads as "these sessions were never persisted", which
      // is exactly the wrong conclusion to draw about a pane that was alive.
      for (const entry of (ws as { stashedPanes?: unknown[] }).stashedPanes ?? []) {
        walk((entry as { pane?: unknown } | null)?.pane);
      }
    }
    return ids;
  }

  /**
   * Type guard passed to the shared atomic-read helper. Mirrors the
   * validation previously inlined in this module.
   */
  private static isSessionData(parsed: unknown): parsed is SessionData {
    if (typeof parsed !== 'object' || parsed === null) return false;
    const obj = parsed as Record<string, unknown>;
    if (!Array.isArray(obj['workspaces'])) return false;
    if (typeof obj['activeWorkspaceId'] !== 'string') return false;
    return true;
  }

  // ── Metadata persistence (M0-e) ────────────────────────────────────
  //
  // Public surface kept minimal:
  //   - saveMetadataSync(shape) — called from `MetadataStore.set/clear/
  //     onPaneDeleted` via the persist callback wired in boot. Sync so
  //     it can run inside the store's atomic critical section.
  //   - loadMetadata() — called once on boot, before any pane.list /
  //     pane.setMetadata RPCs land. Returns null on missing / corrupt /
  //     schema-mismatch; the caller falls back to a clean store.
  //
  // Atomic semantics are inherited from `atomicWriteJSONSync` / `atomicRead
  // JSONSync`: tmp + rename + .bak fallback. Validation is enforced on
  // both write (so a malformed shape never lands on disk) and read (so a
  // tampered file rejects cleanly without crashing the daemon).

  /** Sync atomic write of MetadataStore's `PersistedShape`. */
  saveMetadataSync(shape: PersistedShape): void {
    atomicWriteJSONSync(this.metadataFilePath, shape, {
      validate: SessionManager.isPersistedShape,
      rotationEnabled: true,
    });
  }

  /**
   * Read `metadata.json` from disk on boot. Returns null on missing,
   * corrupt, or schema-mismatched payload (the atomic-read helper logs
   * a warning and quarantines the file in those cases).
   */
  loadMetadata(): PersistedShape | null {
    try {
      return atomicReadJSONSync<PersistedShape>(this.metadataFilePath, {
        validate: SessionManager.isPersistedShape,
      });
    } catch (err) {
      console.error('[SessionManager] Failed to load metadata:', err);
      return null;
    }
  }

  /**
   * Type guard for the metadata envelope. Mirrors the public shape
   * exported from `MetadataStore` — duplicated here so the type guard
   * stays in lockstep with the validator the atomic-write helper runs.
   *
   * Phase 1 ships at schema_version === 1. Newer envelopes are rejected
   * at the validation layer; the caller's `MetadataStore.migrate` would
   * have been the right hook, but on-disk format changes also require
   * an explicit migration registry (M0-f / v3.1+) which has not landed.
   *
   * Codex P2 (M0-e): the inner `metadata` field is validated strictly
   * against the `PaneMetadata` runtime contract. Previously this guard
   * accepted any non-null object, so a corrupt or tampered entry such
   * as `{ label: 123 }` or `{ custom: [] }` passed validation and
   * `MetadataStore.hydrate()` cloned the invalid fields into the
   * authoritative store, leaking them to clients. We now reject the
   * envelope (return false → atomicReadJSONSync returns null → boot
   * falls back to the clean-slate path) if any field violates its
   * declared type.
   */
  private static isPersistedShape(parsed: unknown): parsed is PersistedShape {
    if (typeof parsed !== 'object' || parsed === null) return false;
    const obj = parsed as Record<string, unknown>;
    if (obj['schema_version'] !== METADATA_SCHEMA_VERSION) return false;
    if (!Array.isArray(obj['entries'])) return false;
    // Final-review follow-up (P1-8): the on-disk envelope is an `entries`
    // array, not a map. A tampered or torn-write file with two entries for
    // the same paneId would silently let `MetadataStore.hydrate()`'s
    // `map.set(paneId, …)` loop keep the *last* one, dropping the prior
    // entry's version + workspaceId without warning. We reject the whole
    // envelope here — the helper returns null, and the boot path falls
    // back to the legacy-migration / clean-slate branch in main/index.ts.
    const seenPaneIds = new Set<string>();
    for (const entry of obj['entries']) {
      if (typeof entry !== 'object' || entry === null) return false;
      const e = entry as Record<string, unknown>;
      if (typeof e['paneId'] !== 'string') return false;
      if (typeof e['workspaceId'] !== 'string') return false;
      if (typeof e['version'] !== 'number') return false;
      if (!SessionManager.isPaneMetadataShape(e['metadata'])) return false;
      const paneId = e['paneId'] as string;
      if (seenPaneIds.has(paneId)) return false;
      seenPaneIds.add(paneId);
    }
    return true;
  }

  /**
   * Strict shape check for the `PaneMetadata` runtime contract
   * (shared/types.ts). Per-field byte caps are re-enforced when the
   * store hydrates and re-sanitises — here we only gate type identity
   * so corrupt fields never reach `MetadataStore.hydrate()`.
   */
  private static isPaneMetadataShape(value: unknown): boolean {
    if (typeof value !== 'object' || value === null) return false;
    if (Array.isArray(value)) return false;
    const m = value as Record<string, unknown>;

    if (m['label'] !== undefined && typeof m['label'] !== 'string') return false;
    if (m['role'] !== undefined && typeof m['role'] !== 'string') return false;
    if (m['status'] !== undefined && typeof m['status'] !== 'string') return false;
    if (m['updatedAt'] !== undefined && typeof m['updatedAt'] !== 'number') return false;

    if (m['custom'] !== undefined) {
      const custom = m['custom'];
      if (typeof custom !== 'object' || custom === null || Array.isArray(custom)) {
        return false;
      }
      // PaneMetadata.custom is Record<string, string> — every value
      // must be a string. A tampered file with non-string values would
      // otherwise hydrate into the store as-is and break clients that
      // index `custom[k]` expecting a string.
      for (const v of Object.values(custom as Record<string, unknown>)) {
        if (typeof v !== 'string') return false;
      }
    }

    return true;
  }
}
