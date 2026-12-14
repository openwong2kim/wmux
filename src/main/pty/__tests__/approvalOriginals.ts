// The approval patterns exactly as they were written in their readers before
// they moved to screenRules/approval (#1904, screen detection as data), copied
// byte for byte from the source at the move. A frozen record, not a second
// source of truth: approval.test.ts checks the table holds exactly these
// (source and flags), and approvalCorpus.os.test.ts counts each one's hits.

export const APPROVAL_ORIGINALS = [
  { id: 'claude.line.proceed', from: 'src/main/pty/AgentDetector.ts:362', pattern: /^[\s│║┃═━─┄┅┆┇┈┉╭╮╯╰╔╗╝╚┌┐┘└·]*Do\s*you\s*want\s*to\s*proceed\?[\s│║┃═━─┄┅┆┇┈┉╭╮╯╰╔╗╝╚┌┐┘└·]*$/ },
  { id: 'claude.line.allowTool', from: 'src/main/pty/AgentDetector.ts:363', pattern: /^[\s│║┃═━─┄┅┆┇┈┉╭╮╯╰╔╗╝╚┌┐┘└·]*Allow\s*tool\s*use\s*for\s*(?:[A-Z][A-Za-z]+|mcp__[A-Za-z0-9-]+__[A-Za-z0-9_-]+)\??[\s│║┃═━─┄┅┆┇┈┉╭╮╯╰╔╗╝╚┌┐┘└·]*$/ },
  { id: 'claude.line.editQuestion', from: 'src/main/pty/AgentDetector.ts:383', pattern: /^[\s│║┃═━─╌╍┄┅┆┇┈┉╭╮╯╰╔╗╝╚┌┐┘└·]*Do\s*you\s*want\s*to\s*(?:create|overwrite|make\s*this\s*edit\s*to)\s*\S[^?]*\?[\s│║┃═━─╌╍┄┅┆┇┈┉╭╮╯╰╔╗╝╚┌┐┘└·]*$/ },
  { id: 'claude.line.editVerb', from: 'src/main/pty/AgentDetector.ts:384', pattern: /^[\s│║┃═━─╌╍┄┅┆┇┈┉╭╮╯╰╔╗╝╚┌┐┘└·]*Do\s*you\s*want\s*to\s*(?:create|overwrite|make\s*this\s*edit\s*to)[\s│║┃═━─╌╍┄┅┆┇┈┉╭╮╯╰╔╗╝╚┌┐┘└·]*$/ },
  { id: 'codex.line.runCommand', from: 'src/main/pty/AgentDetector.ts:473', pattern: /^\s*Would you like to run the following command\?\s*$/ },
  { id: 'codex.line.makeEdits', from: 'src/main/pty/AgentDetector.ts:474', pattern: /^\s*Would you like to make the following edits\?\s*$/ },
  { id: 'qwen.line.waiting', from: 'src/main/pty/AgentDetector.ts:542', pattern: /(?<=^[⠀-⣿]\s*)Waiting\s*for\s*user\s*confirmation\.\.\.$/ },
  { id: 'qwen.screen.end', from: 'src/main/pty/approvalScreen.ts:157', pattern: /^[\u2800-\u28ff]\s*Waiting\s+for\s+user\s+confirmation\.\.\.$/ },
  { id: 'qwen.screen.question', from: 'src/main/pty/approvalScreen.ts:170', pattern: /^(?:Allow execution of: .+[?…]|Apply this change\?)$/ },
  { id: 'codex.screen.question', from: 'src/main/pty/approvalScreen.ts:180', pattern: /^Would you like to (?:run the following command|make the following edits)\?$/ },
  { id: 'codex.screen.end', from: 'src/main/pty/approvalScreen.ts:181', pattern: /^Press enter to confirm or esc to cancel$/i },
  { id: 'opencode.screen.footer', from: 'src/main/pty/approvalScreen.ts:203', pattern: /^Allow once\s+Allow always\s+Reject\s+ctrl\+f fullscreen\s+⇆ select\s+enter confirm$/i },
  { id: 'claude.onScreen.boxRule', from: 'src/daemon/approvals/approvalOnScreen.ts:36', pattern: /^─{8,}\s*$/ },
  { id: 'claude.onScreen.boxPrompt', from: 'src/daemon/approvals/approvalOnScreen.ts:38', pattern: /^[❯>](?:\s|$)/ },
  { id: 'claude.onScreen.choiceRow', from: 'src/daemon/approvals/approvalOnScreen.ts:41', pattern: /^\s*\d{1,2}[.)]\s+\S/ },
  { id: 'claude.screenReader.keyStart', from: 'src/daemon/approvals/screenReaderKeyRow.ts:34', pattern: /^(?:Select with numbers\b|Enter y\/n:)/ },
  { id: 'claude.screenReader.yesNoRow', from: 'src/daemon/approvals/screenReaderKeyRow.ts:43', pattern: /^Entery\/n:\S?$/ },
  { id: 'claude.screenReader.keyHint', from: 'src/daemon/approvals/screenReaderKeyRow.ts:45', pattern: /^(?:Enter to confirm · )?Esc to cancel$/ },
  { id: 'claude.screenReader.transcriptRow', from: 'src/daemon/approvals/screenReaderKeyRow.ts:81', pattern: /^(?:you|claude|tool|tool error): / },
] as const;
