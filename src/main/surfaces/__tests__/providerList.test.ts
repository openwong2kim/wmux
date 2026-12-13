// The token-usage provider list comes from the agent registry. These pin what
// each check accepted and refused when it held its own copy of the list.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertValidProviders } from '../profiles/profileValidation';
import { reconcileSurface } from '../reconcile/reconcileSurface';
import { SurfacesStore } from '../safeWrite/surfacesStore';

const ACCEPTED = ['claude', 'codex', 'agy'];
const REFUSED = ['gemini', 'opencode', 'x', 'constructor', 'Claude', ''];

describe('the providers a surface check accepts', () => {
  it('saved-profile providers: claude, codex and agy, nothing else', () => {
    for (const p of ACCEPTED) expect(assertValidProviders([p])).toEqual([p]);
    for (const p of REFUSED) expect(() => assertValidProviders([p])).toThrow(/Unknown provider/);
  });

  it('reconcile: refuses any other provider before reading anything', async () => {
    for (const p of REFUSED) {
      await expect(reconcileSurface(p as never, { readInventory: async () => { throw new Error('read'); } })).rejects.toThrow(/Unknown provider/);
    }
  });

  describe('profiles read back from disk', () => {
    let dir: string;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-list-')); });
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    it('keeps a profile for claude, codex or agy and drops one for any other provider', () => {
      const file = path.join(dir, 'surfaces.json');
      const profile = (id: string, provider: string) => ({ id, name: id, createdAt: 1, providers: { [provider]: { knownItemIds: [], disabledItemIds: [] } } });
      fs.writeFileSync(file, JSON.stringify({ version: 1, profiles: [...ACCEPTED, ...REFUSED].map((p, i) => profile(`p${i}`, p)) }));
      const store = new SurfacesStore(file);
      store.load();
      expect(store.listProfiles().map((p) => Object.keys(p.providers)[0])).toEqual(ACCEPTED);
    });
  });
});
