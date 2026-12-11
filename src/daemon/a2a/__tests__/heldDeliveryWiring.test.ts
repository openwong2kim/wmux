// The daemon's held-delivery stamps live in module maps in daemon/index.ts,
// which cannot run in a unit test: each is cleared with its pane, and the
// session-start count is fed from the hook path. Source-text checks.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const src = readFileSync(path.join(__dirname, '..', '..', 'index.ts'), 'utf8');

describe('held delivery stamps in daemon/index.ts', () => {
  it('prunes a gone pane\'s agent stamp in the gone-session sweep', () => {
    expect(src).toMatch(/for \(const known of heldAgentStamps\.keys\(\)\) if \(!sessionManager\.getSession\(known\)\) heldAgentStamps\.delete\(known\);/);
  });

  it('drops a pane\'s stamp and session-start count when the session is destroyed', () => {
    expect(src).toMatch(/sessionManager\.on\('session:destroyed', \(payload: \{ id: string \}\) => \{ heldAgentStamps\.delete\(payload\.id\); heldSessionStarts\.delete\(payload\.id\); \}\);/);
  });

  it('resets a pane\'s agent stamp and session-start count on its agent\'s death or relaunch edge', () => {
    expect(src).toMatch(/if \(!state\.alive \|\| state\.replacedLive\) \{ heldAgentStamps\.delete\(sessionId\); heldSessionStarts\.delete\(sessionId\); \}/);
  });

  it('counts each pane-exact session start but a compaction, and hands the count to the store', () => {
    expect(src).toMatch(/signal\.kind === 'agent\.session_start' && signal\.ptyId === sessionId && signal\.payload\?\.\['source'\] !== 'compact'/);
    expect(src).toMatch(/sessionStart: \(ptyId\) => heldSessionStarts\.get\(ptyId\)/);
  });
});
