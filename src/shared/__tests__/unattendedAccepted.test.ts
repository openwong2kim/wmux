import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ownerAcceptedUnattended, unattendedAccepted } from '../botWorkerGuard';

let home: string;
const put = (rel: string, text: string) => { const p = path.join(home, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'accepted-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

describe('whether the owner accepted that claude works without asking', () => {
  it('is read from the owner\'s user settings, or the older place; nothing but true counts', () => {
    const claude = path.join(home, '.claude');
    expect(unattendedAccepted(claude, home)).toBe(false);
    for (const text of ['{"skipDangerousModePermissionPrompt": false}', '{"skipDangerousModePermissionPrompt": "true"}', '{"permissions": {"skipDangerousModePermissionPrompt": true}}', 'broken', '[]']) {
      put('.claude/settings.json', text);
      expect(unattendedAccepted(claude, home), text).toBe(false);
    }
    put('.claude/settings.json', '{"skipDangerousModePermissionPrompt": true}');
    expect(unattendedAccepted(claude, home)).toBe(true);
    fs.rmSync(claude, { recursive: true });
    put('.claude.json', '{"bypassPermissionsModeAccepted": 1}');
    expect(unattendedAccepted(claude, home)).toBe(false);
    put('.claude.json', '{"bypassPermissionsModeAccepted": true}');
    expect(unattendedAccepted(claude, home)).toBe(true);
  });

  it('is asked of the folder claude is told to use, not of the home beside it', () => {
    put('.claude/settings.json', '{"skipDangerousModePermissionPrompt": true}');
    put('.claude.json', '{"bypassPermissionsModeAccepted": true}');
    const other = path.join(home, 'work');
    expect(ownerAcceptedUnattended(home, {})).toBe(true);
    expect(ownerAcceptedUnattended(home, { CLAUDE_CONFIG_DIR: other })).toBe(false);
    put('work/.claude.json', '{"bypassPermissionsModeAccepted": true}');
    expect(ownerAcceptedUnattended(home, { CLAUDE_CONFIG_DIR: other })).toBe(true);
    // A path that is not whole is none.
    expect(ownerAcceptedUnattended(home, { CLAUDE_CONFIG_DIR: 'work' })).toBe(true);
  });
});
