// ProjectConfigStore — discovery + trust gate for per-project `wmux.json` (X5).
//
// Discovery: walk UP from a workspace's cwd looking for `wmux.json`, stopping
// at the repo boundary (a directory containing `.git` — file or dir, so linked
// worktrees count), the filesystem root, or a depth cap. "Open this repo →
// get its layout" semantics without configuring anything.
//
// Trust: `wmux.json` is CHECKED INTO THE REPO, so a malicious PR can edit it.
// Nothing executes until the user explicitly trusts the file, and the grant is
// bound to a sha256 of the exact bytes the user reviewed — any later edit
// demotes the project to 'stale' (display-only) until re-approved. Decisions
// persist in `~/.wmux/project-trust.json` (atomicWriteJSON, same crash-safety
// as PluginTrustStore; a separate file because plugin trust is keyed by client
// NAME while project trust is keyed by PATH+CONTENT).
//
// 'denied' is sticky for the path regardless of content changes — a user who
// said "never run things from this repo" shouldn't be re-prompted by every
// edit; the sidebar badge remains the explicit re-evaluation entry point.

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { atomicWriteJSON, atomicReadJSON } from '../../daemon/util/atomicWrite';
import { getWmuxHomeDir } from '../../shared/constants';
import { DRIVE_SILENT_TEXT } from '../../shared/driveLanes';
import { DRIVE_PATIENCE_MS, folderAnswers } from '../pty/networkRepo';
import {
  normalizeWmuxProjectConfig,
  PROJECT_CONFIG_MAX_FILE_BYTES,
  WMUX_PROJECT_CONFIG_FILENAME,
  type ProjectConfigState,
  type ProjectConfigText,
  type ProjectTrustState,
  type WmuxProjectConfig,
} from '../../shared/wmuxProjectConfig';

export type { ProjectConfigState, ProjectTrustState };

export const PROJECT_TRUST_SCHEMA_VERSION = 1 as const;

/** Walk no further than this many directories above the starting cwd. */
export const PROJECT_CONFIG_MAX_WALK_DEPTH = 16;

/** Trust DB growth guard. Every record is a user decision (no auto-seeded
 * entries), so unlike PluginTrustStore there is no eviction — we just refuse
 * to add NEW roots past the cap (existing roots stay updatable). */
export const MAX_PROJECT_TRUST_ENTRIES = 512;

export interface ProjectTrustRecord {
  status: 'trusted' | 'denied';
  /** sha256 (hex) of the wmux.json bytes the user reviewed when deciding. */
  contentHash: string;
  decidedAt: number;
  /**
   * Unattended reboot-survival consent (Minimal design 2026-07-01). The user
   * gave a SEPARATE, explicit approval (a distinct checkbox in the trust dialog)
   * for this project's declared unattended panes to restore their captured
   * permission mode on reboot — up to and including `--dangerously-skip-permissions`.
   * Bound to THESE bytes (same record, same contentHash): a changed file goes
   * 'stale' and this no longer applies. Only meaningful when status='trusted';
   * a 'denied' record forces this false. Absent on old records → false.
   */
  unattended?: boolean;
  /** When the unattended consent was last set (audit; ms). */
  unattendedDecidedAt?: number;
  /**
   * The decision was made with the new workspace preparation on screen (the
   * setup command and the copy settings, `fanout.setup` / `fanout.copy` /
   * `fanout.copyIntoAutomated`). A record written before the trust dialog
   * listed them lacks it and does not cover them: they are skipped with
   * reason `needs-review` (commands and layout keep their approval).
   */
  prepReviewed?: true;
  /**
   * The decision was made with the file's company on screen, or wmux wrote
   * the company here. Only on a 'trusted' record. Without it the company does
   * not start from this grant: it is reviewed first (companyNeedsReview).
   */
  companyReviewed?: true;
}

export interface ProjectTrustDb {
  schemaVersion: number;
  projects: Record<string, ProjectTrustRecord>;
}

export function getProjectTrustPath(): string {
  return `${getWmuxHomeDir()}/project-trust.json`;
}

/** Canonical trust-DB key for a project root. Windows paths are
 * case-insensitive, so lowercase; trailing separators stripped. */
export function normalizeProjectRoot(dir: string): string {
  let resolved = path.resolve(dir);
  // Strip trailing separators except for bare drive roots ("C:\").
  while (resolved.length > 3 && (resolved.endsWith('\\') || resolved.endsWith('/'))) {
    resolved = resolved.slice(0, -1);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function newProjectMap(): Record<string, ProjectTrustRecord> {
  // Null prototype so a hostile root path like "__proto__" can't collide
  // with Object.prototype (same defense as PluginTrustStore).
  return Object.create(null);
}

function emptyDb(): ProjectTrustDb {
  return { schemaVersion: PROJECT_TRUST_SCHEMA_VERSION, projects: newProjectMap() };
}

function normalizeRecord(raw: unknown): ProjectTrustRecord | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Partial<ProjectTrustRecord>;
  if (r.status !== 'trusted' && r.status !== 'denied') return undefined;
  if (typeof r.contentHash !== 'string' || !/^[0-9a-f]{64}$/.test(r.contentHash)) return undefined;
  const decidedAt = typeof r.decidedAt === 'number' && Number.isFinite(r.decidedAt) ? r.decidedAt : 0;
  const rec: ProjectTrustRecord = { status: r.status, contentHash: r.contentHash, decidedAt };
  if (r.prepReviewed === true) rec.prepReviewed = true;
  if (r.status === 'trusted' && r.companyReviewed === true) rec.companyReviewed = true;
  // Unattended consent only survives on a 'trusted' record and only as a strict
  // boolean true — a denied record or a garbage value can never grant it.
  if (r.status === 'trusted' && r.unattended === true) {
    rec.unattended = true;
    if (typeof r.unattendedDecidedAt === 'number' && Number.isFinite(r.unattendedDecidedAt)) {
      rec.unattendedDecidedAt = r.unattendedDecidedAt;
    }
  }
  return rec;
}

interface ConfigCacheEntry {
  mtimeMs: number;
  size: number;
  contentHash: string;
  config: WmuxProjectConfig | undefined;
}

export interface ProjectConfigStoreOptions {
  /** Override the trust-DB entry cap (default MAX_PROJECT_TRUST_ENTRIES). */
  entryCap?: number;
}

export class ProjectConfigStore {
  private readonly trustPath: string;
  private readonly entryCap: number;
  private trustCache: ProjectTrustDb | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  /** Parse cache keyed by configPath; invalidated by mtime+size change. */
  private readonly configCache = new Map<string, ConfigCacheEntry>();

  constructor(trustPath: string = getProjectTrustPath(), options: ProjectConfigStoreOptions = {}) {
    this.trustPath = trustPath;
    this.entryCap =
      typeof options.entryCap === 'number' && options.entryCap > 0
        ? Math.floor(options.entryCap)
        : MAX_PROJECT_TRUST_ENTRIES;
  }

  // ── Discovery ──────────────────────────────────────────────────────────────

  /** Find the nearest wmux.json at/above `startCwd` (repo-boundary aware).
   * Returns the directory that holds it, or null. */
  findConfigDir(startCwd: string): string | null {
    let dir: string;
    try {
      dir = path.resolve(startCwd);
      if (!fs.statSync(dir).isDirectory()) return null;
    } catch {
      return null;
    }
    for (let i = 0; i <= PROJECT_CONFIG_MAX_WALK_DEPTH; i++) {
      const candidate = path.join(dir, WMUX_PROJECT_CONFIG_FILENAME);
      try {
        if (fs.statSync(candidate).isFile()) return dir;
      } catch {
        // not here — keep walking
      }
      // Repo boundary: a `.git` entry (dir, or file for linked worktrees)
      // means `dir` IS the project root — don't escape into parent repos
      // or unrelated directories above it.
      try {
        fs.statSync(path.join(dir, '.git'));
        return null;
      } catch {
        // no .git here — continue up
      }
      const parent = path.dirname(dir);
      if (parent === dir) return null; // filesystem root
      dir = parent;
    }
    return null;
  }

  /** Read + parse wmux.json in `dir`, with an mtime+size cache. */
  private readConfig(dir: string): { contentHash: string; config: WmuxProjectConfig | undefined } | null {
    const configPath = path.join(dir, WMUX_PROJECT_CONFIG_FILENAME);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(configPath);
    } catch {
      return null;
    }
    if (!stat.isFile() || stat.size > PROJECT_CONFIG_MAX_FILE_BYTES) return null;

    const cached = this.configCache.get(configPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return { contentHash: cached.contentHash, config: cached.config };
    }

    let raw: Buffer;
    try {
      raw = fs.readFileSync(configPath);
    } catch {
      return null;
    }
    const contentHash = sha256Hex(raw);
    let config: WmuxProjectConfig | undefined;
    try {
      config = normalizeWmuxProjectConfig(JSON.parse(raw.toString('utf8')));
    } catch {
      config = undefined; // invalid JSON → found-but-invalid
    }
    this.configCache.set(configPath, { mtimeMs: stat.mtimeMs, size: stat.size, contentHash, config });
    return { contentHash, config };
  }

  /** The wmux.json `getState` reads for `dir`, whole, with the hash of the
   *  bytes returned (read now, not from the cache). It is decoded as getState
   *  decodes it: bytes that are not UTF-8 become U+FFFD, and a byte-order mark
   *  is kept. `dir` is taken as given, not trimmed: it is the folder of a
   *  configPath. */
  readText(dir: string): ProjectConfigText | null {
    if (typeof dir !== 'string' || dir.length === 0) return null;
    const found = this.findConfigDir(dir);
    if (found === null) return null;
    const configPath = path.join(found, WMUX_PROJECT_CONFIG_FILENAME);
    let raw: Buffer;
    try {
      const stat = fs.statSync(configPath);
      if (!stat.isFile() || stat.size > PROJECT_CONFIG_MAX_FILE_BYTES) return null;
      raw = fs.readFileSync(configPath);
    } catch {
      return null;
    }
    // It may have grown between the stat and the read.
    if (raw.length > PROJECT_CONFIG_MAX_FILE_BYTES) return null;
    return { configPath, contentHash: sha256Hex(raw), text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(raw) };
  }

  // ── State for the renderer ─────────────────────────────────────────────────

  async getState(cwd: string): Promise<ProjectConfigState> {
    if (typeof cwd !== 'string' || cwd.trim().length === 0) return { found: false };
    // Asked for every folder a workspace goes to. The looks below hold this
    // thread up, so a drive that does not answer is not looked at.
    if (!(await folderAnswers(cwd.trim(), DRIVE_PATIENCE_MS))) throw new Error(DRIVE_SILENT_TEXT);
    const dir = this.findConfigDir(cwd.trim());
    if (dir === null) return { found: false };
    const read = this.readConfig(dir);
    if (read === null) return { found: false };

    const root = normalizeProjectRoot(dir);
    const configPath = path.join(dir, WMUX_PROJECT_CONFIG_FILENAME);
    if (read.config === undefined) {
      // Exists but unusable — surfaced so the renderer can hint at a typo
      // instead of silently doing nothing.
      return { found: true, root, configPath, invalid: true, contentHash: read.contentHash };
    }

    const record = await this.getRecord(root);
    let trust: ProjectTrustState;
    if (!record) trust = 'untrusted';
    else if (record.status === 'denied') trust = 'denied';
    else trust = record.contentHash === read.contentHash ? 'trusted' : 'stale';

    // Surface the unattended consent ONLY when the live bytes are currently
    // trusted — a 'stale' record's consent was for old content, so the funnel
    // must not restore permissions against a file the user hasn't re-reviewed.
    const unattended = trust === 'trusted' && record?.unattended === true;
    // Only meaningful while trusted: whether the grant covers the setup command and the copy settings.
    const prepReviewed = trust === 'trusted' ? record?.prepReviewed === true : undefined;
    const companyReviewed = trust === 'trusted' ? record?.companyReviewed === true : undefined;

    return {
      found: true, root, configPath, config: read.config, contentHash: read.contentHash, trust, unattended,
      ...(prepReviewed !== undefined ? { prepReviewed } : {}),
      ...(companyReviewed !== undefined ? { companyReviewed } : {}),
    };
  }

  // ── Trust DB ───────────────────────────────────────────────────────────────

  private async load(): Promise<ProjectTrustDb> {
    if (this.trustCache) return this.trustCache;
    try {
      const parsed = await atomicReadJSON<ProjectTrustDb>(this.trustPath);
      this.trustCache = this.normalizeDb(parsed);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(`[ProjectConfigStore] trust load failed, starting empty: ${String(err)}`);
      this.trustCache = emptyDb();
    }
    return this.trustCache;
  }

  private normalizeDb(parsed: ProjectTrustDb | null): ProjectTrustDb {
    if (!parsed || typeof parsed !== 'object') return emptyDb();
    const source = parsed.projects && typeof parsed.projects === 'object'
      ? (parsed.projects as Record<string, unknown>)
      : {};
    const projects = newProjectMap();
    for (const key of Object.keys(source)) {
      if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
      const rec = normalizeRecord(source[key]);
      if (rec) projects[key] = rec;
    }
    return { schemaVersion: PROJECT_TRUST_SCHEMA_VERSION, projects };
  }

  async getRecord(root: string): Promise<ProjectTrustRecord | undefined> {
    const db = await this.load();
    const key = normalizeProjectRoot(root);
    return Object.prototype.hasOwnProperty.call(db.projects, key) ? db.projects[key] : undefined;
  }

  /** What the grant on these bytes holds; both false unless they are trusted. */
  async grantFor(root: string, contentHash: string): Promise<{ unattended: boolean; companyReviewed: boolean }> {
    const rec = await this.getRecord(root);
    const same = rec?.status === 'trusted' && rec.contentHash === contentHash;
    return { unattended: same && rec?.unattended === true, companyReviewed: same && rec?.companyReviewed === true };
  }

  /**
   * Persist a user decision. `contentHash` must be the hash the approval UI
   * DISPLAYED — if the file changed while the dialog was open, the grant
   * binds to the reviewed bytes and the live file evaluates as 'stale',
   * never silently approving unseen content.
   *
   * `unattended` is the EXPLICIT (required) unattended reboot-survival consent.
   * It is written as part of the SAME record (full replace, never a merge) so a
   * re-trust of new/changed bytes can never carry a prior unattended grant
   * forward silently — the caller must pass the checkbox's current value every
   * time. A 'denied' decision forces it false.
   *
   * `companyReviewed` says the approving surface showed the file's company
   * (or wmux wrote it), with the same rule: explicit every time, never carried
   * forward, forced false by 'denied'.
   */
  async setDecision(
    root: string,
    status: 'trusted' | 'denied',
    contentHash: string,
    unattended: boolean,
    companyReviewed = false,
  ): Promise<void> {
    if (!/^[0-9a-f]{64}$/.test(contentHash)) throw new Error('Invalid content hash');
    const key = normalizeProjectRoot(root);
    const now = Date.now();
    await this.mutate((db) => {
      const exists = Object.prototype.hasOwnProperty.call(db.projects, key);
      if (!exists && Object.keys(db.projects).length >= this.entryCap) {
        throw new Error('Project trust DB is full');
      }
      // The trust dialog lists the setup command and the copy settings now, so every new decision covers them.
      const record: ProjectTrustRecord = { status, contentHash, decidedAt: now, prepReviewed: true };
      if (status === 'trusted' && unattended === true) {
        record.unattended = true;
        // Re-approving the same bytes (the setup and copy settings) keeps when the
        // unattended consent itself was given.
        const prev = exists ? db.projects[key] : undefined;
        const same = prev?.status === 'trusted' && prev.contentHash === contentHash && prev.unattended === true;
        record.unattendedDecidedAt = same && prev?.unattendedDecidedAt !== undefined ? prev.unattendedDecidedAt : now;
      }
      if (status === 'trusted' && companyReviewed === true) record.companyReviewed = true;
      db.projects[key] = record;
    });
  }

  /** Forget a decision (the "revoke" path in the sidebar badge menu). */
  async clearDecision(root: string): Promise<void> {
    const key = normalizeProjectRoot(root);
    await this.mutate((db) => {
      delete db.projects[key];
    });
  }

  // Serialise mutations behind a write chain (PluginTrustStore pattern) so
  // concurrent IPC calls can't interleave load→mutate→write cycles.
  private async mutate(fn: (db: ProjectTrustDb) => void): Promise<void> {
    const run = this.writeChain.then(async () => {
      const db = await this.load();
      fn(db);
      this.trustCache = db;
      await atomicWriteJSON(this.trustPath, db);
    });
    // Keep the chain alive on failure but propagate the error to THIS caller.
    this.writeChain = run.catch(() => undefined);
    return run;
  }
}

let storeInstance: ProjectConfigStore | null = null;

export function getProjectConfigStore(): ProjectConfigStore {
  if (!storeInstance) storeInstance = new ProjectConfigStore();
  return storeInstance;
}

/** Test seam. */
export function resetProjectConfigStoreForTest(): void {
  storeInstance = null;
}
