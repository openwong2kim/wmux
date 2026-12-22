// The sign-in continue and the usage-limit hold are two switches: read from the
// daemon's RPC handlers, which no unit test can run on their own.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { UsageLimitRegistry } from '../../usageLimit/UsageLimitRegistry';
import { AuthResumeRegistry } from '../AuthResumeRegistry';

const src = fs.readFileSync(path.resolve(__dirname, '..', '..', 'index.ts'), 'utf8');
const handler = (method: string): string => {
  const at = src.indexOf(`pipeServer.onRpc('${method}'`);
  expect(at).toBeGreaterThan(0);
  return src.slice(at, src.indexOf('\n  });', at));
};

describe('the sign-in continue and the usage-limit switch', () => {
  it('neither RPC reaches the other registry', () => {
    expect(handler('daemon.agentAuth.setContinue')).toMatch(/authResume\.configure\(/);
    expect(handler('daemon.agentAuth.setContinue')).not.toMatch(/usageLimits/);
    expect(handler('daemon.usageLimit.update')).toMatch(/usageLimits\?\.update\(/);
    expect(handler('daemon.usageLimit.update')).not.toMatch(/authResume/);
  });

  it('a pane with both keeps each choice', async () => {
    const sent: string[] = [];
    const identity = { slug: 'claude' as const, incarnationId: 'i' };
    const limits = new UsageLimitRegistry({ broadcast: () => undefined, identify: () => identity, deliverContinue: async () => 'sent' });
    const auth = new AuthResumeRegistry({ identify: () => ({ ...identity, pid: 1 }), deliverContinue: async (id) => { sent.push(id); return 'sent'; } });
    try {
      limits.noteTranscriptLimit('p', "You've hit your limit");
      await limits.update('p', { autoResume: false });
      auth.noteLost('p', 'claude:');
      auth.configure(true, new Map());
      expect(limits.get('p')?.autoResume).toBe(false);
      await limits.update('p', { autoResume: false });
      auth.noteSignedIn('claude:');
      await auth.tick();
      expect(sent).toEqual(['p']);
      expect(limits.get('p')?.autoResume).toBe(false);
    } finally {
      limits.dispose();
      auth.dispose();
    }
  });

  it("a pane started with its own key or token gives no evidence and is never continued", () => {
    expect(src).toMatch(/const hasOwnSignIn = [^\n]*meta\.signInEnv === true;/);
    expect(src).toMatch(/continuesAfterSignIn\(signal\.agent\) && !hasOwnSignIn\(sessionId\)/);
    expect(src).toMatch(/continuesAfterSignIn\(data\.signal\.agent\) && data\.signal\.ptyId === sessionId && !hasOwnSignIn\(sessionId\)/);
    expect(src).toMatch(/if \(!found \|\| hasOwnSignIn\(id\)/);
    // Its failure must not withdraw the account's evidence either.
    expect(src).toMatch(/if \(origin === 'turn' && [^\n]*meta\.signInEnv !== true\) authResume\?\.noteLost\(/);
  });

  it("a continue refused before anything was typed is 'busy', and only then", () => {
    const at = src.indexOf('const deliverContinueMessage = async');
    const body = src.slice(at, src.indexOf('\n  };', at));
    expect(body).toMatch(/stage === 'submit' \? stillWanted\(\)\s*: \(stillWanted\(\) && [^\n]*hasDraft\(\) !== true\) \|\| 'busy'/);
  });

  it('another conversation in the pane, an interrupted turn and a copied conversation reach the registry', () => {
    expect(src).toMatch(/isFreshSessionSource\([^\n]*authResume\?\.forget\(sessionId\)/);
    // Outside the decision filter: an interrupted Stop is often 'internal'.
    expect(src).toMatch(/\|\| \(interrupted && data\.signal\.ptyId === sessionId\)\) authResume\?\.noteOtherFailure\(/);
    expect(src).toMatch(/if \(result\.ok && 'cwd' in result\) authResume\?\.noteCopied\(id\)/);
  });
});
