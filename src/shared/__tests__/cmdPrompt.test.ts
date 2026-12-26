import { describe, expect, it } from 'vitest';
import { CMD_CWD_PROMPT_PREFIX, reportCmdCwd } from '../cmdPrompt';

describe('reportCmdCwd', () => {
  it('puts the folder report in front of the prompt, the person\'s own one included', () => {
    const plain: Record<string, string> = {};
    reportCmdCwd(plain);
    expect(plain).toEqual({ PROMPT: '$E]7;file:///$P$E\\$P$G' });
    const own = { Prompt: '[$T] $P$_$G ' };
    reportCmdCwd(own);
    expect(own).toEqual({ Prompt: `${CMD_CWD_PROMPT_PREFIX}[$T] $P$_$G ` });
  });

  it('adds it once to an environment that has it already (a recovered pane)', () => {
    const env: Record<string, string> = { PROMPT: '$G' };
    reportCmdCwd(env);
    reportCmdCwd(env);
    expect(env.PROMPT).toBe(`${CMD_CWD_PROMPT_PREFIX}$G`);
  });

  it('leaves a pane that opted out of shell integration alone', () => {
    const env: Record<string, string> = { WMUX_SHELL_INTEGRATION: '0', PROMPT: '$G' };
    reportCmdCwd(env);
    expect(env.PROMPT).toBe('$G');
  });
});
