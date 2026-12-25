// The questions about keys (keyAsk.ts) with main's ports. Started by the
// approvals module once its store runs: a question is one of its requests.

import path from 'node:path';
import { noticeBot } from './botNotices';
import { getApprovalService } from './approvals';
import { getBotStore } from './botStore';
import { getConnectorStore } from './connectorStore';
import { getFactLog } from './factLog';
import { getHeldFanouts, onHeldFanoutsForgotten, releaseHeldFanouts } from './heldFanouts';
import { KEY_ASKS_FILENAME, KeyAsks, setKeyAsks } from './keyAsk';
import { getSecretStore } from './secretStore';
import { onVaultLocked } from './vaultLock';
import { getSecretUseLog } from './vaultLog';
import { getWakeQueue } from './wakeQueue';

/** Start them; returns the stop. */
export function startKeyAsks(wmuxDir: string): () => void {
  const asks = new KeyAsks({
    file: path.join(wmuxDir, 'factory', KEY_ASKS_FILENAME),
    approvals: getApprovalService,
    store: getSecretStore,
    uses: getSecretUseLog,
    connectors: (botId) => getConnectorStore()?.forBot(botId) ?? [],
    bot: (botId) => {
      const p = getBotStore()?.get(botId);
      return p ? { binding: { botId, workspaceId: p.workspaceId, role: p.role }, name: p.name } : null;
    },
    hold: (input) => {
      const held = getHeldFanouts()?.hold({ ...input, requireArgs: true }) != null;
      // A slot is free already, most of the time.
      if (held) releaseHeldFanouts();
      return held;
    },
    notice: (n) => {
      noticeBot({ factLog: getFactLog, wakes: getWakeQueue }, n);
    },
  });
  setKeyAsks(asks);
  asks.start();
  const offs = [onVaultLocked(() => asks.sync()), onHeldFanoutsForgotten((botId) => asks.botStopped(botId))];
  return () => {
    for (const off of offs) off();
    setKeyAsks(null);
  };
}
