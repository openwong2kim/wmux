import os from 'node:os';
import { processStartTime } from '../../shared/processStartTime';
import { getProcessCreatedAtFt } from '../phantomExit';

/** Milliseconds between 1601, where a FILETIME starts, and 1970. */
const FILETIME_EPOCH_MS = 11_644_473_600_000;
/** Linux counts in ticks of this length, whatever its HZ. */
const LINUX_TICK_MS = 10;
const FUTURE_SLACK_MS = 1_000;

/**
 * When the process that has `pid` now started (epoch ms, a second off at most);
 * undefined when that cannot be read. Nor can it when it comes out in the future:
 * in some Linux containers the uptime is the container's, the ticks are the host's.
 */
export function processStartedAt(pid: number): number | undefined {
  const at = startOf(pid);
  return at !== undefined && at <= Date.now() + FUTURE_SLACK_MS ? at : undefined;
}

function startOf(pid: number): number | undefined {
  if (process.platform === 'win32') {
    const created = getProcessCreatedAtFt(pid);
    return created === null ? undefined : Number(created / 10_000n) - FILETIME_EPOCH_MS;
  }
  const start = processStartTime(pid);
  if (start === null) return undefined;
  return process.platform === 'darwin' ? Number(start / 1_000n) : Date.now() - os.uptime() * 1_000 + Number(start) * LINUX_TICK_MS;
}
