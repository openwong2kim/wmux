/**
 * The push that warns a phone before it loses its access for lack of use
 * (web/unusedDevices.ts). A plain banner: nothing in it can be answered, and
 * the app needs to know nothing about it.
 */
import { createHash } from 'node:crypto';
import type { PushPayload } from '../../shared/push/pushEnvelope';
import type { PushSender } from './PushSender';

/**
 * Each computer knows a phone by an id of its own, so two computers' banners do
 * not replace each other. Hashed: the relay and Apple can read a collapse id.
 */
const collapseId = (deviceId: string): string => `unused-${createHash('sha256').update(deviceId).digest('hex').slice(0, 16)}`;

export function buildUnusedWarningPayload(computer: string, unusedDays: number): PushPayload {
  return {
    title: `wmux on ${computer.replace(/\.local$/i, '').slice(0, 64) || 'your computer'}`,
    body: `This phone has not opened wmux for ${unusedDays} days. Open it while it is connected to this computer to keep its access.`,
    kind: 'unused_warning',
  };
}

export interface UnusedWarningDeps {
  sender: Pick<PushSender, 'deliver'>;
  /** DeviceStore.noteUnusedWarning. */
  note: (deviceId: string) => boolean;
  computer: () => string;
  log: (level: 'info' | 'warn', message: string) => void;
}

/**
 * Noted only when Apple accepted it, since the phone may end 14 days after.
 * Otherwise the store asks again the next day; until then the phone
 * stays. Never rejects.
 */
export async function sendUnusedWarning(deps: UnusedWarningDeps, deviceId: string, unusedDays: number): Promise<void> {
  try {
    const results = await deps.sender.deliver(buildUnusedWarningPayload(deps.computer(), unusedDays), {
      deviceIds: [deviceId],
      collapseId: collapseId(deviceId),
      once: true,
    });
    if (results?.some((r) => r.deviceId === deviceId && r.result === 'delivered') && deps.note(deviceId)) {
      deps.log('info', `[push] ${deviceId} was warned: not used for ${unusedDays} days`);
    }
  } catch (err) {
    deps.log('warn', `[push] the warning for ${deviceId} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
