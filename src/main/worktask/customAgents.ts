// ─── Custom agents (Settings → Roles & fan-out → Custom agents) ───────────────
//
// Operator data, kept main-side next to fanout-presets.json and for the same
// reason: a custom agent decides which executable a role or a fan-out preset
// row runs, so only the Settings IPC writes it. No pipe, A2A, phone or
// remote-spawn handler reads a definition from its caller.
//
// A missing file is no custom agents. A file that exists but cannot be parsed
// is also none: a preset row naming one is then dropped (and shown in
// Settings) rather than launched on a guess.

import fs from 'node:fs';
import path from 'node:path';
import { getWmuxDir } from '../../daemon/config';
import { atomicWriteJSON } from '../../daemon/util/atomicWrite';
import type { CustomAgentUse } from './fanoutPresets';
import {
  CUSTOM_AGENTS_FILE_MAX,
  customAgentStem,
  normalizeCustomAgentExtension,
  normalizeCustomAgentExtensions,
  normalizeCustomAgentsReport,
  validateCustomAgents,
  type CustomAgent,
  type CustomAgentExtension,
  type CustomAgentDropped,
  type CustomAgentIssue,
} from '../../shared/customAgents';

export function getCustomAgentsPath(dir: string = getWmuxDir()): string {
  return path.join(dir, 'custom-agents.json');
}

type CustomAgentsReport = {
  agents: CustomAgent[];
  dropped: CustomAgentDropped[];
  unreadable?: true;
  /** No file was there when read. A save replaces the file by renaming, so
   *  this can be the moment between two renames: never read as a deletion. */
  absent?: true;
  /** Per-agent extensions by stem (the file's top-level `extensions`). */
  extensions?: Record<string, CustomAgentExtension>;
};

/** The last read per file, keyed by its mtime and size: input.send consults
 *  the list on every line typed into a role-bound pane. */
const cache = new Map<string, { mtimeMs: number; size: number; report: CustomAgentsReport }>();

/**
 * Every stem any read listed this session, in any folder: it only grows. A
 * stem here is a custom agent's for the rest of the session, whatever the file
 * says later (customAgentApprovals.ts).
 */
const seenStems = new Set<string>();

export function seenCustomAgentStems(): ReadonlySet<string> {
  return seenStems;
}

/** Record stems as custom agents' for the session (a backup's, read at boot). */
export function noteCustomAgentStems(agents: readonly CustomAgent[]): void {
  for (const a of agents) seenStems.add(customAgentStem(a));
}

/** The custom agents in force plus what could not be kept (shown in Settings). */
export function loadCustomAgentsReport(dir?: string): CustomAgentsReport {
  const report = readCustomAgentsReport(dir);
  noteCustomAgentStems(report.agents);
  return report;
}

function readCustomAgentsReport(dir?: string): CustomAgentsReport {
  const p = getCustomAgentsPath(dir);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(p);
  } catch (err) {
    cache.delete(p);
    // Only a missing file is no custom agents; one that cannot be read now is
    // unreadable, never read as every agent deleted.
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? { agents: [], dropped: [], absent: true } : { agents: [], dropped: [], unreadable: true };
  }
  const hit = cache.get(p);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.report;
  let read: ReturnType<typeof readCapped>;
  try {
    read = readCapped(p);
  } catch (err) {
    cache.delete(p);
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? { agents: [], dropped: [], absent: true } : { agents: [], dropped: [], unreadable: true };
  }
  let report: CustomAgentsReport;
  try {
    if (read.text === undefined) throw new Error('custom-agents.json is too large');
    const raw = JSON.parse(read.text) as { agents?: unknown; extensions?: unknown };
    report = normalizeCustomAgentsReport(raw?.agents, { platform: process.platform });
    const extensions = normalizeCustomAgentExtensions(raw?.extensions, report.agents);
    if (Object.keys(extensions).length > 0) report.extensions = extensions;
  } catch {
    report = { agents: [], dropped: [], unreadable: true };
  }
  // Keyed by what was read, not by the stat before it.
  cache.set(p, { mtimeMs: read.mtimeMs, size: read.size, report });
  return report;
}

/** The file's text, read through one descriptor so the size checked is the
 *  size read. The daemon reads this file too: an oversized one is unreadable. */
function readCapped(p: string): { mtimeMs: number; size: number; text?: string } {
  const fd = fs.openSync(p, 'r');
  try {
    const { mtimeMs, size } = fs.fstatSync(fd);
    if (size > CUSTOM_AGENTS_FILE_MAX) return { mtimeMs, size };
    const buf = Buffer.alloc(size);
    // readSync may return fewer bytes than asked: read until the end.
    let off = 0;
    while (off < size) {
      const n = fs.readSync(fd, buf, off, size - off, off);
      if (n === 0) break;
      off += n;
    }
    return { mtimeMs, size, text: buf.toString('utf8', 0, off) };
  } finally {
    fs.closeSync(fd);
  }
}

export function loadCustomAgents(dir?: string): CustomAgent[] {
  return loadCustomAgentsReport(dir).agents;
}

/**
 * Replace the whole list. Strict: the first problem is reported and nothing is
 * written. `inUse` names the stems something still launches (the saved fan-out
 * presets); dropping or renaming one of those is refused, so a preset row never
 * points at an agent that is gone.
 */
export async function saveCustomAgents(
  input: unknown,
  inUse: ReadonlyMap<string, CustomAgentUse>,
  dir?: string,
  /** Settings' extensions by stem, replacing the file's; absent = keep them. */
  extensionsInput?: unknown,
): Promise<{ ok: true; agents: CustomAgent[]; extensions: Record<string, CustomAgentExtension> } | ({ ok: false } & CustomAgentIssue)> {
  const v = validateCustomAgents(input, { platform: process.platform });
  if (!v.ok) return v;
  // Strict, like the list: one refused extension refuses the save.
  let given: Record<string, CustomAgentExtension> | undefined;
  if (extensionsInput !== undefined) {
    if (extensionsInput === null || typeof extensionsInput !== 'object' || Array.isArray(extensionsInput)) {
      return { ok: false, code: 'not-object', params: {}, error: 'extensions must be an object' };
    }
    given = {};
    for (const [stem, raw] of Object.entries(extensionsInput as Record<string, unknown>)) {
      const agent = v.agents.find((a) => customAgentStem(a) === stem);
      if (!agent) continue;
      const r = normalizeCustomAgentExtension(raw, agent.name);
      if (!r.ok) return r;
      if (Object.keys(r.extension).length > 0) given[stem] = r.extension;
    }
  }
  const before = loadCustomAgents(dir);
  for (const [stem, use] of inUse) {
    const next = v.agents.find((a) => customAgentStem(a) === stem);
    if (!next) {
      const by = use.users.join(', ');
      return { ok: false, code: 'agent-in-use', params: { stem, by }, error: `"${stem}" is still used by ${by}` };
    }
    // A pinned model goes after the model flag: a changed or removed flag would
    // drop those rows on the next load, and their pins with them.
    const old = before.find((a) => customAgentStem(a) === stem);
    if (use.modelPins.length > 0 && (old?.modelFlag ?? '') !== (next.modelFlag ?? '')) {
      const by = use.modelPins.join(', ');
      return { ok: false, code: 'model-in-use', params: { stem, by }, error: `"${stem}" has a model pinned by ${by}; its model flag cannot change` };
    }
    // A preset row running it unattended runs exactly these flags: changing
    // them changes what that preset does, and clearing them drops its switch.
    if (use.unattendedPins.length > 0 && (old?.unattendedFlags ?? '') !== (next.unattendedFlags ?? '')) {
      const by = use.unattendedPins.join(', ');
      return { ok: false, code: 'unattended-in-use', params: { stem, by }, error: `"${stem}" runs unattended in ${by}; its unattended flags cannot change` };
    }
  }
  const p = getCustomAgentsPath(dir);
  // One backup of what is being replaced: entries the loader dropped stay
  // recoverable from here.
  if (fs.existsSync(p)) {
    try {
      fs.copyFileSync(p, `${p}.bak`);
    } catch {
      // best-effort — the new list is still written
    }
  }
  // The extensions of the agents still listed are kept (the Settings list
  // carries none of them).
  const extensions = given ?? normalizeCustomAgentExtensions(loadCustomAgentsReport(dir).extensions ?? {}, v.agents);
  const hasExtensions = Object.keys(extensions).length > 0;
  await atomicWriteJSON(p, hasExtensions ? { agents: v.agents, extensions } : { agents: v.agents });
  // What was just written is what is in force, whatever the clock's resolution.
  try {
    const stat = fs.statSync(p);
    cache.set(p, { mtimeMs: stat.mtimeMs, size: stat.size, report: { agents: v.agents, dropped: [], ...(hasExtensions ? { extensions } : {}) } });
  } catch {
    cache.delete(p);
  }
  return { ok: true, agents: v.agents, extensions };
}
