// machineHealth.spawnPolicy (Settings › Agents): what a spawn on THIS machine
// (fan-out workers, an incoming remote spawn) does under critical memory
// pressure. `warn` (the default; permissive defaults) starts it and says so;
// `hold` refuses it with a retryable reason. Anything short of critical is
// no change at all.
//
// Kept main-side in the wmux data dir like the fan-out caps
// (worktask/fanoutWorkerPolicy.ts): only the Settings IPC writes it, so an
// agent cannot lift its own brake. A missing or unreadable file is `warn`.

import fs from 'node:fs';
import path from 'node:path';
import { getWmuxDir } from '../../daemon/config';
import { atomicWriteJSON } from '../../daemon/util/atomicWrite';
import {
  DEFAULT_MACHINE_HEALTH_AUTO_PAUSE,
  DEFAULT_MACHINE_HEALTH_SPAWN_POLICY,
  isMachineHealthAutoPause,
  type MachineHealthAutoPause,
  isMachineHealthSpawnPolicy,
  machineHealthFacts,
  type MachineHealthSnapshot,
  type MachineHealthSpawnPolicy,
} from '../../shared/machineHealth';
import { getMachineHealth } from './machineHealth';

export function getMachineHealthPolicyPath(dir?: string): string {
  return path.join(dir ?? getWmuxDir(), 'machine-health.json');
}

function readPolicyFile(file: string): MachineHealthSpawnPolicy | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { spawnPolicy?: unknown };
    return isMachineHealthSpawnPolicy(raw.spawnPolicy) ? raw.spawnPolicy : null;
  } catch {
    return null;
  }
}

/**
 * The stored policy. atomicWriteJSON moves the old file to `.bak` before the
 * new one lands, so a read in between falls back to that copy: saving hold
 * over hold never reads as warn for a moment.
 */
export function loadMachineHealthSpawnPolicy(dir?: string): MachineHealthSpawnPolicy {
  const file = getMachineHealthPolicyPath(dir);
  return readPolicyFile(file) ?? readPolicyFile(`${file}.bak`) ?? DEFAULT_MACHINE_HEALTH_SPAWN_POLICY;
}

/** Persist the policy; an unknown value writes nothing. Returns what is in force.
 *  The auto-pause setting in the same file is kept. */
export async function setMachineHealthSpawnPolicy(value: unknown, dir?: string): Promise<MachineHealthSpawnPolicy> {
  if (!isMachineHealthSpawnPolicy(value)) return loadMachineHealthSpawnPolicy(dir);
  await saveSerially(() => atomicWriteJSON(getMachineHealthPolicyPath(dir), { spawnPolicy: value, autoPause: loadMachineHealthAutoPause(dir) }));
  return value;
}

// Both setters read the other field and write the whole file: one queue, so
// two saves at once cannot drop each other's field. A failed save does not
// hold up the next one.
let saving: Promise<void> = Promise.resolve();
function saveSerially(write: () => Promise<void>): Promise<void> {
  const run = saving.then(write);
  saving = run.catch(() => undefined);
  return run;
}

/** The file's value; 'off' for a readable file without one; null only when unreadable. */
function readAutoPause(file: string): MachineHealthAutoPause | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { autoPause?: unknown };
    return isMachineHealthAutoPause(raw.autoPause) ? raw.autoPause : DEFAULT_MACHINE_HEALTH_AUTO_PAUSE;
  } catch {
    return null;
  }
}

/**
 * machineHealth.autoPause, read by the daemon on each critical sample: 'off'
 * (the default, warn only) or 'pause-top'. Read like the spawn policy, with
 * the `.bak` fallback; a missing or unreadable value is 'off'.
 */
export function loadMachineHealthAutoPause(dir?: string): MachineHealthAutoPause {
  const file = getMachineHealthPolicyPath(dir);
  return readAutoPause(file) ?? readAutoPause(`${file}.bak`) ?? DEFAULT_MACHINE_HEALTH_AUTO_PAUSE;
}

/** Persist the auto-pause setting (Settings only); an unknown value writes
 *  nothing. Returns what is in force. The spawn policy in the same file is kept. */
export async function setMachineHealthAutoPause(value: unknown, dir?: string): Promise<MachineHealthAutoPause> {
  if (!isMachineHealthAutoPause(value)) return loadMachineHealthAutoPause(dir);
  await saveSerially(() => atomicWriteJSON(getMachineHealthPolicyPath(dir), { spawnPolicy: loadMachineHealthSpawnPolicy(dir), autoPause: value }));
  return value;
}

export type SpawnGateVerdict =
  | { kind: 'clear' }
  | { kind: 'warn'; warning: string }
  | { kind: 'hold'; reason: string };

/** "memory pressure is critical (swap 9.2 GB · fseventsd 24 GB)". */
function pressureText(s: MachineHealthSnapshot): string {
  const facts = machineHealthFacts(s);
  return `memory pressure is critical${facts ? ` (${facts})` : ''}`;
}

/** The verdict for one spawn of `what` ("fan-out workers", "a remote spawn"). */
export function spawnGateVerdict(
  snapshot: MachineHealthSnapshot,
  policy: MachineHealthSpawnPolicy,
  what: string,
): SpawnGateVerdict {
  if (snapshot.state !== 'critical') return { kind: 'clear' };
  if (policy === 'hold') {
    return {
      kind: 'hold',
      reason: `Not started: ${pressureText(snapshot)} on this machine, and machineHealth.spawnPolicy is hold. ` +
        `Retry once memory frees up (close idle panes or stop the hog), or set Settings › Roles & fan-out › Under memory pressure to "Start with a warning".`,
    };
  }
  return { kind: 'warn', warning: `${what} started while ${pressureText(snapshot)} on this machine; more load may stall it.` };
}

/** The verdict now, from the shared sample and the stored setting. */
export function machineHealthSpawnGate(what: string): SpawnGateVerdict {
  return spawnGateVerdict(getMachineHealth(), loadMachineHealthSpawnPolicy(), what);
}
