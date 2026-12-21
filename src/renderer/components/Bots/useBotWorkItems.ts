// A bot's work items for its 1:1's cards (botsItems.ts): read on open and
// again on every bot event (main sends one when an item changes), one read
// at a time with one more queued. A failed read keeps what was shown. With
// no bridge, or no bot, the list stays empty.
import { useEffect, useState } from 'react';
import type { ElectronAPI } from '../../../preload/preload';
import type { WorkItemView } from '../../../shared/botWorkItem';

type Bridge = Partial<Pick<ElectronAPI['factory'], 'workItemsList' | 'onBotEvent'>>;
// Read at each call: the preload bridge, or a test's stub.
const bridge = (): Bridge | undefined => (globalThis as { electronAPI?: { factory?: Bridge } }).electronAPI?.factory;

const EMPTY: WorkItemView[] = [];

export function useBotWorkItems(botId: string | null, workspaceId: string | null): WorkItemView[] {
  const [items, setItems] = useState<{ key: string; items: WorkItemView[] } | null>(null);
  const key = botId && workspaceId ? `${workspaceId}\u0000${botId}` : '';
  useEffect(() => {
    const list = bridge()?.workItemsList;
    if (!key || !botId || !workspaceId || !list) return;
    let live = true;
    let running = false;
    let again = false;
    const read = async () => {
      if (running) { again = true; return; }
      running = true;
      try {
        do {
          again = false;
          const r = await list({ botId, workspaceId }).catch(() => null);
          if (!live) return;
          if (r?.ok) setItems({ key, items: r.items });
        } while (again && live);
      } finally {
        running = false;
      }
    };
    void read();
    const off = bridge()?.onBotEvent?.(() => void read());
    return () => { live = false; off?.(); };
  }, [key, botId, workspaceId]);
  // Another bot's items never show while its own read is out.
  return items && items.key === key ? items.items : EMPTY;
}
