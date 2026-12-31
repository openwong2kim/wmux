// Layout does not run in jsdom, so this reads the stylesheet: the bot's
// settings page in the chat's place, the chat header's right end.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const css = readFileSync(path.join(__dirname, '..', 'bots.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

function rule(selector: string): string {
  const m = new RegExp(`(^|[}\\s])${selector.replace(/[.-]/g, (c) => `\\${c}`)}\\s*\\{([^{}]*)\\}`).exec(css);
  if (!m) throw new Error(`no rule for ${selector}`);
  return m[2];
}

describe('bots.css', () => {
  it('a bot\'s settings page is laid out in the chat\'s place, and what is closed or has nothing to save is not there', () => {
    expect(rule('.wmux-bots-chat')).toMatch(/position:\s*relative/);
    expect(rule('.wmux-bots-round.wmux-bot-settings-back')).toMatch(/position:\s*absolute/);
    expect(rule('.wmux-bot-settings-scroll')).toMatch(/overflow-y:\s*auto/);
    // Their own display would win over the hidden attribute.
    expect(css).toMatch(/\.wmux-bot-settings-advanced\[hidden\],\s*\.wmux-bot-settings \[data-row-body\]\[hidden\],[^{}]*\{ display: none; \}/);
    expect(css).toMatch(/\.wmux-bot-settings-foot\[hidden\] \{ display: none; \}/);
    // The model list is drawn in its row: the card must not cut it.
    expect(rule('.wmux-bot-settings .wmux-bots-group-rows')).toMatch(/overflow:\s*visible/);
    // The old section nav and profile popover are gone.
    expect(css).not.toMatch(/\.wmux-bot-settings-nav|\.wmux-bots-profile/);
  });

  it('the chat header\'s workers button shows only in the one-column layout, mirroring the back button', () => {
    expect(rule('.wmux-bots-head-workers')).toMatch(/display:\s*none/);
    expect(rule('.wmux-bots-hero-end')).toMatch(/margin-left:\s*auto/);
    expect(rule('.wmux-bots-round.wmux-bots-hero-back')).toMatch(/display:\s*none/);
    const narrow = css.indexOf('@container bots (max-width: 799px) {');
    expect(narrow).toBeGreaterThan(-1);
    expect(css.indexOf('.wmux-bots-head-workers { display: inline-flex; }', narrow)).toBeGreaterThan(narrow);
  });

  it('one of Work and Files is left where the chat column is narrow, the pressed one while the files show', () => {
    expect(rule('.wmux-bots-chat')).toMatch(/container-name:\s*botscolumn/);
    const narrow = css.indexOf('@container botscolumn (max-width: 559px) {');
    expect(narrow).toBeGreaterThan(-1);
    expect(css.indexOf("[data-bots-files-open][aria-pressed='false']:not([data-alone]) { display: none; }", narrow)).toBeGreaterThan(narrow);
  });

  it('the worker panel draws no pane done, notification or glow ring (Workspaces keeps them)', () => {
    expect(css).toMatch(/\.wmux-bots-worker-panes \.pane-complete-blink::after,\s*\.wmux-bots-worker-panes \.notification-ring::before,\s*\.wmux-bots-worker-panes \.pane-flash::after \{ display: none; \}/);
    expect(css).toMatch(/\.wmux-bots-worker-panes \.pane-ring-glow \{ box-shadow: none; opacity: 1;/);
  });
});
