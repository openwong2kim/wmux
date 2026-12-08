// Fleet's "Answered" group: agent permission dialogs (`terminal_prompt`) that
// were answered, in the pane or from another device, with the option picked
// when the daemon could prove it (daemon/approvals/deskAnswer.ts). Main builds
// the view from the daemon's recently settled records
// (main/ipc/handlers/answeredApproval.handler.ts). History only: nothing here
// is answerable.

/** What the picked option did, as the daemon read it off the option's label. */
export type AnsweredChoiceScope = 'once' | 'session' | 'rule' | 'mode' | 'deny';

export interface AnsweredApprovalView {
  id: string;
  /** The pane (pty) the dialog was on. */
  sessionId: string;
  workspaceId?: string;
  agent: string;
  toolName?: string;
  /** The command or path the dialog asked about (agent-authored, capped: render as text). */
  summary?: string;
  answeredAt: number;
  /** `desk`: input typed into the pane answered it. `remote`: an answer sent through wmux. */
  where: 'desk' | 'remote';
  /** A remote answer's approve or decline. */
  decision?: 'approve' | 'deny';
  /** Who sent a remote answer (a device label). */
  resolvedBy?: string;
  /** The picked option's label, as the dialog drew it (agent-authored, capped: render as text). */
  choiceLabel?: string;
  choiceScope?: AnsweredChoiceScope;
  /** With `choiceScope: 'rule'`: the rule saved (agent-authored, capped: render as text). */
  savedRule?: string;
}
