/**
 * A tab of a bot's own browser profile waits for main's bot list before its
 * page is made (BrowserPanel): a restored tab of a bot that was deleted closes
 * then, and never loads. Settles once per run; a failed answer settles too.
 */
let ready = false;

export function isBotTabsReady(): boolean {
  return ready;
}

export async function botTabsReady(): Promise<void> {
  if (!ready) await Promise.resolve(window.electronAPI?.browser?.botTabsReady?.()).catch(() => undefined);
  ready = true;
}

/** Tests only. */
export function __resetBotTabsGateForTesting(): void {
  ready = false;
}
