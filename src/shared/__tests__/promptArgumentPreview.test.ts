// @wmux-lane unit — pure: the platform and shell are arguments, so the host OS cannot change the result.
import { describe, expect, it } from 'vitest';
import { launchLineForShell, promptArgumentPreview, promptFileArgument } from '../promptFileArgument';

const FILE = '<prompt file>';

describe('promptArgumentPreview', () => {
  it('previews the cat form on POSIX', () => {
    expect(promptArgumentPreview('claude', FILE, 'darwin', '/bin/zsh')).toBe(`"$(cat '${FILE}')"`);
  });

  it('previews the PowerShell form for an exe launcher, eliding the argv quoting stage', () => {
    expect(promptArgumentPreview('claude', FILE, 'win32', 'powershell'))
      .toBe(`"$(Get-Content -Raw -Encoding UTF8 -LiteralPath '${FILE}' | …)"`);
  });

  it('previews the file-path form for a batch launcher (#3574), as the real launch line has it', () => {
    for (const agent of ['codex.cmd', '"C:\\tools\\my wrap.BAT" --x', '& "C:\\npm\\agent.cmd"']) {
      expect(promptArgumentPreview(agent, FILE, 'win32', 'powershell'))
        .toBe(`"Read your task from this file and follow it: ${FILE}"`);
    }
    const real = launchLineForShell(`codex.cmd ${promptFileArgument('C:\\Users\\me\\task.md', 'win32')}`, 'powershell', 'win32');
    expect(real).toBe('codex.cmd "Read your task from this file and follow it: C:/Users/me/task.md"');
  });

  it("previews a cmd pane's and a WSL pane's own forms", () => {
    expect(promptArgumentPreview('claude', FILE, 'win32', 'cmd.exe'))
      .toBe(`"Read your task from this file and follow it: ${FILE}"`);
    expect(promptArgumentPreview('claude', FILE, 'win32', 'wsl.exe')).toBe(`"$(cat '${FILE}')"`);
  });
});
