import { describe, expect, it, vi } from 'vitest';
import { answerProbe } from '../factory-e2e/probes.mjs';

const selfTestEnv = { FACTORY_E2E_REAL_CLAUDE: '/x/claude', ANTHROPIC_API_KEY: 'wmux-fence-self-test', ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000', CLAUDE_CONFIG_DIR: '/tmp/c' };
const selfTest = ['-p', 'wmux fence self-test', '--settings', '/tmp/s.json'];

describe('the smoke stand-ins\' answers', () => {
  it('the real claude runs only for its version and the fence self-test on this computer', () => {
    const run = vi.fn(() => ({ status: 0 }));
    expect(answerProbe('claude', ['--version'], selfTestEnv, run)).toBe(0);
    expect(answerProbe('claude', selfTest, selfTestEnv, run)).toBe(0);
    expect(run).toHaveBeenCalledTimes(2);
    for (const env of [{ ANTHROPIC_BASE_URL: 'https://api.anthropic.com' }, { ANTHROPIC_BASE_URL: undefined }, { ANTHROPIC_API_KEY: 'sk-x' }, { CLAUDE_CONFIG_DIR: undefined }]) {
      expect(answerProbe('claude', selfTest, { ...selfTestEnv, ...env }, run)).toBeNull();
    }
    expect(answerProbe('claude', ['--settings', '/s.json', 'do the task --version'], selfTestEnv, run)).toBeNull();
    expect(run).toHaveBeenCalledTimes(2);
    expect(answerProbe('claude', ['--version'], {}, run)).toBe(1);
  });

  it('a sign-in question is answered at once; a worker\'s launch is not a question', () => {
    expect(answerProbe('codex', ['login', 'status'])).toBe(0);
    expect(answerProbe('codex', ['exec', 'x'])).toBeNull();
  });
});
