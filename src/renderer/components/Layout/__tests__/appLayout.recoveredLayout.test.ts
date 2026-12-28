/**
 * Structural lock (source-level): a corrupt-session recovery must pass
 * layoutUnknown from session.load to the company seat sweep so a clean start
 * does not sweep seats whose folders were in the lost layout.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

describe('AppLayout — corrupt-session recovery wiring (source-level)', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'AppLayout.tsx'), 'utf8');

  it('passes layoutUnknown from session.load into the company seat sweep guard', () => {
    expect(source).toMatch(/const loaded = await window\.electronAPI\.session\.load\(\);/);
    expect(source).toMatch(/const saved = loaded\.data;/);
    expect(source).toMatch(/if \(loaded\.layoutUnknown\) setSessionLayoutUnknown\(true\);/);
    expect(source).toMatch(/useCompanySeatSweep\(sessionLoaded, sessionLayoutUnknown\)/);
  });
});
