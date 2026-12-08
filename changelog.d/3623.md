### Fixed

- **A cancelled tool call is no longer read as a refusal.** When a Claude
  Code turn is aborted around a tool call, Claude Code marks that call
  `cancelled`, but the agent is told "the user doesn't want to take this
  action". wmux now records such a call as cancelled: a pane's
  `lastRefusal` in `pane.list` carries `kind: "cancelled"`, and a bot
  worker's turn that stopped on one reports "stopped after a cancelled tool
  call (the turn was aborted; nobody refused it)". Before, the call either
  went unread or could be reported as the person's own refusal.
