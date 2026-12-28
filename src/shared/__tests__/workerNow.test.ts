import { describe, expect, it } from 'vitest';
import { summarizeActivity } from '../activitySummary';
import { WORKER_TARGET_MAX, joinSteps, workerStep } from '../workerNow';

const ran = (command: string) => workerStep(summarizeActivity('Bash', { command }));

describe('what a worker does, in words', () => {
  it('names the program of a command, the subcommand of a known few, and no argument', () => {
    const names = { 'npm test --token abc': 'npm test', 'git commit -m x': 'git commit', 'git -C x commit': 'git', 'npm run build': 'npm run', 'npm Hunter2': 'npm', 'npx vitest': 'npx', 'make secret': 'make', 'gpg passphrase': 'gpg', 'npm test;id': 'npm' };
    for (const [command, target] of Object.entries(names)) expect(ran(command), command).toEqual({ verb: 'ran', target });
    expect(ran('/usr/local/bin/gh pr list')).toEqual({ verb: 'ran', target: 'gh' });
    const secret = 'q7Zk2LmX9vB4';
    for (const command of [`curl -H "Authorization: Bearer ${secret}"`, `API_TOKEN=${secret} npm publish`, `mysql -p${secret}`, `API_TOKEN="${secret} ${secret}" run`, `"${secret}`,
      `PASS="correct ${secret} staple" gpg -d x`, `PASS='a ${secret} b' x`, `PASS=a\\ ${secret} x`, `A=1 PASS=$(gh ${secret} token) curl`, `PASS=\`${secret} b\` c`]) {
      expect(JSON.stringify(ran(command)), command).not.toContain(secret);
    }
    expect(ran('PASS="correct horse battery" gpg')).toEqual({ verb: 'ran', target: '' });
    expect(ran('CI=1 NODE_ENV=test npm test')).toEqual({ verb: 'ran', target: 'npm test' });
    expect(ran('$(echo x) y')).toEqual({ verb: 'ran', target: '' });
  });

  it('shows a file as one plain, short line', () => {
    const edit = (name: string) => workerStep(summarizeActivity('Edit', { file_path: `/a/${name}` }));
    expect(edit('foo.ts')).toEqual({ verb: 'edited', target: 'foo.ts' });
    expect(edit('a\u202Egnp.exe\u061C\u200B\nb.ts')?.target).toBe('agnp.exe b.ts');
    expect([...(edit('x'.repeat(70))?.target ?? '')]).toHaveLength(WORKER_TARGET_MAX);
    expect(workerStep('')).toBeNull();
    expect(workerStep(undefined)).toBeNull();
  });

  it('joins the same verb in a row', () => {
    const read = (target: string) => ({ verb: 'read' as const, target });
    expect(joinSteps([read('a'), read('b'), { verb: 'ran', target: 'npm' }, read('c')])).toEqual([
      { verb: 'read', target: 'b', count: 2 }, { verb: 'ran', target: 'npm', count: 1 }, { verb: 'read', target: 'c', count: 1 },
    ]);
  });
});
