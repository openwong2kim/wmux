/**
 * Opens a bot's page in its window (main/browser-session/BotPageWindow.ts).
 * For a person's click only. The bar there has no words or theme of its own.
 */
export function openBotPage(surfaceId: string, t: (key: string) => string): void {
  void window.electronAPI.browser.botPages.open(surfaceId, {
    theme: document.documentElement.getAttribute('data-theme') ?? 'tint',
    words: {
      held: t('browser.botPage.held'),
      handBack: t('browser.agent.handBack'),
      done: t('browser.help.done'),
      cancel: t('browser.help.cancel'),
      asks: t('browser.botPage.asks'),
      ok: t('browser.botPage.ok'),
      payment: t('browser.help.payment'),
      outside: t('browser.help.outside'),
    },
  });
}
