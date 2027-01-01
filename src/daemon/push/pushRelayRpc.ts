// The app's calls about the person's own push relay (shared/pushRelay.ts).
// App only: DaemonPipeServer refuses them from any other connection.

import { PUSH_RELAY_RPC, type PushRelayChange, type PushRelayStatus, type PushTestAnswer } from '../../shared/pushRelay';
import type { PushSender } from './PushSender';
import type { RelaySettings, SettingChange } from './RelaySettings';

export interface PushRelayRpcDeps {
  onRpc: (method: string, handler: (params: Record<string, unknown>) => Promise<unknown>) => void;
  settings: RelaySettings;
  sender: Pick<PushSender, 'deliver'>;
  /** The iPhones that registered for notifications. */
  phones: () => Promise<PushRelayStatus['phones']>;
}

export function registerPushRelayRpc({ onRpc, settings, sender, phones }: PushRelayRpcDeps): void {
  const status = async (): Promise<PushRelayStatus> => ({ ...settings.view(), phones: await phones() });
  const changed = async (refused: SettingChange): Promise<PushRelayChange> =>
    (refused ? { ok: false, reason: refused } : { ok: true, status: await status() });

  onRpc(PUSH_RELAY_RPC.status, status);
  onRpc(PUSH_RELAY_RPC.save, (params) => changed(settings.save(params['relayUrl'], params['relaySecret'])));
  onRpc(PUSH_RELAY_RPC.setOn, async (params) => {
    // Explicit boolean only: a malformed call never turns push on.
    if (typeof params['on'] !== 'boolean') throw new Error('on must be true or false');
    return changed(settings.setOn(params['on']));
  });
  onRpc(PUSH_RELAY_RPC.remove, () => changed(settings.remove()));

  let running: Promise<PushTestAnswer> | null = null;
  onRpc(PUSH_RELAY_RPC.test, () => {
    // A second press joins the test that is under way.
    running ??= test().finally(() => { running = null; });
    return running;
  });

  async function test(): Promise<PushTestAnswer> {
    const names = new Map((await phones()).map((p) => [p.deviceId, p.name]));
    // Straight to the sender: a person at the desk pressed it, so the hold for
    // a person at the desk does not apply.
    const results = await sender.deliver({ kind: 'test', title: 'Test from wmux', body: 'Notifications reach this iPhone.' }, { test: true });
    return {
      at: Date.now(),
      results: results?.map(({ deviceId, result, status: answered, stage, reason }) => ({
        deviceId,
        name: names.get(deviceId) ?? '',
        result,
        ...(answered !== undefined ? { status: answered } : {}),
        ...(stage ? { stage } : {}),
        ...(reason ? { reason } : {}),
      })) ?? null,
    };
  }
}
