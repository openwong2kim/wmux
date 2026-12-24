import { describe, expect, it } from 'vitest';
import { mayReadGitDir } from '../networkServers';

/** With the real `net use`; what it prints for a mapped drive is in networkRepository.win32.test.ts. */
describe.runIf(process.platform === 'win32')('the drives of this computer', () => {
  it('are listed in time: a server none of them leads to is known as one', async () => {
    expect(await mayReadGitDir('\\\\wmux-test.invalid\\share\\repo\\.git', 'C:\\work')).toBe(false);
  });
});
