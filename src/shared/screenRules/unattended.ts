// Claude Code's first question in bypassPermissions, asked once: whether it may
// work without asking. No trust question, but drawn like one, before any banner,
// with unnumbered choices, `No, exit` first. Nobody answers it for the owner; it
// is known so that a pane which stands there is told as one that waits.
//
// Captured: daemon/approvals/__tests__/fixtures/terminal-prompts/
// claude-bypass-warning-menu.json (2.1.283). 2.1.358 writes the key row in small
// letters. `STREAM` reads the output, where cells drawn by cursor moves lose
// their spaces; `SCREEN` reads the grid's rows.

/** Said of a pane that stands at it; what a pane's question is compared with. */
export const UNATTENDED_QUESTION = 'Claude asks once whether it may work without questions';

export const UNATTENDED_STREAM = {
  question: /WARNING:\s*Claude\s*Code\s*running\s*in\s*Bypass\s*Permissions/,
  end: /[Ee]nter\s*to\s*confirm\s*·\s*[Ee]sc\s*to\s*cancel/,
} as const;

export const UNATTENDED_SCREEN = {
  question: /^WARNING: Claude Code running in Bypass Permissions/,
  footer: /^enter to confirm · esc to cancel$/i,
} as const;
