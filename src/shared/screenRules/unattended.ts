// Claude Code's first question in bypassPermissions, asked once: whether it may
// work without asking. No trust question, but drawn like one, before any banner,
// with unnumbered choices, `No, exit` first. Nobody answers it for the owner; it
// is known so that a pane which stands there is told as one that waits.
//
// Captured: daemon/approvals/__tests__/fixtures/terminal-prompts/
// claude-bypass-warning-menu.json (2.1.283). 2.1.358 writes the key row in small
// letters. `STREAM` reads the output, where cells drawn by cursor moves lose
// their spaces; `unattendedQuestionOnScreen` reads the grid's rows.

/** Said of a pane that stands at it; what a pane's question is compared with. */
export const UNATTENDED_QUESTION = 'Claude asks once whether it may work without questions';

export const UNATTENDED_STREAM = {
  question: /WARNING:\s*Claude\s*Code\s*running\s*in\s*Bypass\s*Permissions/,
  end: /[Ee]nter\s*to\s*confirm\s*·\s*[Ee]sc\s*to\s*cancel/,
} as const;

/** The dialog from its first choice to the end of the screen, its rows joined
 *  so that a narrow pane's wraps do not matter; a label it cut with "…" too. In
 *  the screen-reader layout (2.1.358) the choices have letters, no cursor, and a
 *  key row that may hold a typed key. Written with escapes: the bundle must stay
 *  ASCII (vite.main.config.ts). */
const NO = 'No, (?:exit|e?x?i?\\u2026)';
const YES = 'Yes, (?:I accept|I? ?a?c{0,2}e?p?\\u2026)';
const CURSOR = '[\\u276f\\u203a>] ';
const NUMBER = '(?:\\d[.)] )?';
const KEYS = '(?: [Ee]nter to(?: confirm \\u00b7 [Ee]sc to cancel|[^\\u276f]*\\u2026)?)?';
const DRAWN = new RegExp(`(?:${CURSOR}${NUMBER}${NO} ${NUMBER}${YES}|${NUMBER}${NO} ${CURSOR}${NUMBER}${YES})${KEYS}$`);
const READ_OUT = new RegExp(`y\\. ${YES} n\\. ${NO} Enter y/n:(?: ?\\S)?${KEYS}$`);

/**
 * Whether this question is the live dialog at the bottom of the screen: its two
 * choices, one of them under the cursor, with nothing under them but the key
 * hint. By the choices alone: a short pane has scrolled the warning off.
 */
export function unattendedQuestionOnScreen(rows: readonly string[]): boolean {
  const text = rows.map((row) => row.replace(/[│║┃]/g, ' ')).join(' ').replace(/\s+/g, ' ').trim();
  return DRAWN.test(text) || READ_OUT.test(text);
}
