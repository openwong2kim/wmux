// The app's calls about the person's own push relay (shared/pushRelay.ts).
// App only: DaemonPipeServer refuses them from any other connection.

import { PUSH_RELAY_RPC, type PushRelayChange, type PushTestAnswer } from '../../shared/pushRelay';
import type { PushSender } from './PushSender';
import type { RelaySettings, SettingChange } from './RelaySettings';

export interface PushRelayRpcDeps {
  onRpc: (method: string, handler: (params: Record<string, unknown>) => Promise<unknown>) => void;
  settings: RelaySettings;
  sender: Pick<PushSender, 'deliver'>;
  /** The phones that registered for notifications. */
  phones: () => Array<{ deviceId: string; name: string }>;
  /** The relay or the switch was changed. */
  onChanged: () => void;
}

export function registerPushRelayRpc({ onRpc, settings, sender, phones, onChanged }: PushRelayRpcDeps): void {
  let running: Promise<PushTestAnswer> | null = null;
  const changed = (refused: SettingChange): PushRelayChange => {
    if (refused) return { ok: false, reason: refused };
    running = null; // It asks the relay there was before.
    onChanged();
    return { ok: true, status: settings.view() };
  };

  onRpc(PUSH_RELAY_RPC.status, async () => settings.view());
  onRpc(PUSH_RELAY_RPC.save, async (params) => changed(settings.save(params['relayUrl'], params['relaySecret'])));
  onRpc(PUSH_RELAY_RPC.setOn, async (params) => {
    // Explicit boolean only: a malformed call never turns push on.
    if (typeof params['on'] !== 'boolean') throw new Error('on must be true or false');
    return changed(settings.setOn(params['on']));
  });
  onRpc(PUSH_RELAY_RPC.remove, async () => changed(settings.remove()));

  onRpc(PUSH_RELAY_RPC.test, () => {
    // A second press joins the test that is under way.
    const joined = running ??= test();
    return joined.finally(() => { if (running === joined) running = null; });
  });

  async function test(): Promise<PushTestAnswer> {
    const names = new Map(phones().map((p) => [p.deviceId, p.name]));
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
