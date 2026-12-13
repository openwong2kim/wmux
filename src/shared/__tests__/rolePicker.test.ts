// Settings › Roles' agent picker reads the registry's `rolePicker` rows.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGENT_ROWS, ROLE_PICKER_AGENTS } from '../agentIdentity';

describe('the role agent picker agents', () => {
  it('are claude, codex, opencode, gemini and agy, in that order', () => {
    expect(ROLE_PICKER_AGENTS).toEqual(['claude', 'codex', 'opencode', 'gemini', 'agy']);
  });

  it('are never an agent the role binding refuses, and hold distinct positions', () => {
    const rows = AGENT_ROWS.filter((a) => a.rolePicker !== undefined);
    expect(rows.filter((a) => a.roleBinding === false).map((a) => a.slug)).toEqual([]);
    const positions = rows.map((a) => a.rolePicker);
    expect(new Set(positions).size).toBe(positions.length);
    for (const n of positions) expect(Number.isInteger(n) && (n as number) > 0).toBe(true);
  });

  it('are not listed by hand in Settings again', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../renderer/components/Settings/SettingsPanel.tsx'), 'utf8');
    expect(/ROLE_BINDING_AGENTS\s*=\s*\[/.test(src)).toBe(false);
  });
});
