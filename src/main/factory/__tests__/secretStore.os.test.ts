// The bot secret store, its redaction and its single-use worker grants.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const safeStorage = vi.hoisted(() => ({
  isEncryptionAvailable: vi.fn(() => true),
  encryptString: vi.fn((plain: string) => Buffer.from(`enc:${Buffer.from(plain, 'utf8').reverse().toString('hex')}`)),
  decryptString: vi.fn((cipher: Buffer) => Buffer.from(cipher.toString().slice(4), 'hex').reverse().toString('utf8')),
}));
vi.mock('electron', () => ({ safeStorage }));

import { SecretStore, electronSecretCrypto, type SecretCrypto, type SecretCryptoState } from '../secretStore';
import {
  __resetRedactedSecretsForTesting,
  redactStoredSecretEdges,
  redactStoredSecrets,
  redactStoredSecretsDeep,
  secretForms,
  setRedactedSecrets,
} from '../secretRedaction';
import {
  __resetSecretGrantsForTesting,
  askingKeys,
  botMayUseKeys,
  mintSecretGrant,
  parseSecretNames,
  resolveSecretGrant,
  revokeSecretGrant,
  secretEnvForCreate,
  secretNamesRefusal,
  setSecretGrantSource,
} from '../secretGrants';
import { isBotSecretName } from '../../../shared/botSecret';
import { SecretStore as OldSecretStore } from './fixtures/secretStore.v4.20.0';
import { SECRET_USES_LIMITS, SecretUseLog } from '../vaultLog';
import { isVaultLocked } from '../vaultLock';
import { beginBotWorkerSpawn, botWorkerForCreate } from '../../agents/botWorkerMergeGuard';

const VALUE = 'npm_AbCdEf0123456789xyz';
const OWNER = { actor: 'owner', purpose: 'connection_check' } as const;

/** A reversible stand-in for safeStorage: never the plaintext on disk. */
function fakeCrypto(state: SecretCryptoState = 'ok'): SecretCrypto & { setState(s: SecretCryptoState): void } {
  let current = state;
  return {
    setState(s) { current = s; },
    state: () => current,
    encrypt: (plain) => Buffer.from(`enc:${Buffer.from(plain, 'utf8').reverse().toString('hex')}`),
    decrypt: (cipher) => {
      const text = cipher.toString();
      if (!text.startsWith('enc:')) throw new Error('bad cipher');
      return Buffer.from(text.slice(4), 'hex').reverse().toString('utf8');
    },
  };
}

let dir = '';
let file = '';

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-w4-secrets-'));
  file = path.join(dir, 'factory', 'secrets.json');
  __resetRedactedSecretsForTesting();
  __resetSecretGrantsForTesting();
});

afterEach(() => {
  setSecretGrantSource(null);
  __resetRedactedSecretsForTesting();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('secret names', () => {
  it('takes credential-shaped upper-case env names only', () => {
    for (const ok of ['NPM_TOKEN', 'OPENAI_API_KEY', 'DEPLOY_SECRET', 'DB_PASSWORD']) expect(isBotSecretName(ok)).toBe(true);
    // Not credential-shaped, not upper snake case, or reserved.
    for (const bad of ['PATH', 'HOME', 'NODE_OPTIONS', 'npm_token', 'MY_NAME', 'WMUX_AUTH_TOKEN', 'X', '', 42]) {
      expect(isBotSecretName(bad)).toBe(false);
    }
  });

  it('a fan-out names 1..16 distinct valid names', () => {
    expect(parseSecretNames(['NPM_TOKEN'])).toEqual(['NPM_TOKEN']);
    expect(parseSecretNames([])).toBeNull();
    expect(parseSecretNames(['NPM_TOKEN', 'NPM_TOKEN'])).toBeNull();
    expect(parseSecretNames(['PATH'])).toBeNull();
    expect(parseSecretNames(Array.from({ length: 17 }, (_, i) => `K${i}_TOKEN`))).toBeNull();
    expect(parseSecretNames('NPM_TOKEN')).toBeNull();
  });
});

describe('SecretStore', () => {
  it('writes safeStorage ciphertext to a 0600 file and never the value', () => {
    const store = new SecretStore({ file, crypto: fakeCrypto() });
    store.load();
    const r = store.set('NPM_TOKEN', VALUE, { label: 'npm publish token', requestedBy: 'bot-0000abcd' });
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r)).not.toContain(VALUE);
    const text = fs.readFileSync(file, 'utf8');
    expect(text).not.toContain(VALUE);
    const parsed = JSON.parse(text);
    expect(parsed.version).toBe(1);
    // Asked for by a bot: its record is with its rule, its ciphertext alone here.
    const rules = fs.readFileSync(path.join(dir, 'factory', 'secret-rules.json'), 'utf8');
    expect(rules).not.toContain(VALUE);
    const [item] = JSON.parse(rules).items;
    expect(parsed).toMatchObject({ secrets: [], retired: [{ name: 'NPM_TOKEN', cipher: item.cipher }] });
    expect(item).toMatchObject({ name: 'NPM_TOKEN', label: 'npm publish token', requestedBy: 'bot-0000abcd' });
    expect(typeof item.cipher).toBe('string');
    if (process.platform !== 'win32') for (const f of [file, path.join(dir, 'factory', 'secret-rules.json')]) expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(store.list())).not.toContain(VALUE);
  });

  it('decrypts on load and serves values only to main', () => {
    const crypto = fakeCrypto();
    new SecretStore({ file, crypto }).load();
    const a = new SecretStore({ file, crypto });
    a.load();
    a.set('NPM_TOKEN', VALUE);
    const b = new SecretStore({ file, crypto });
    b.load();
    expect(b.has('NPM_TOKEN')).toBe(true);
    expect(b.release({ names: ['NPM_TOKEN'] }, OWNER)).toMatchObject({ ok: true, env: { NPM_TOKEN: VALUE } });
    expect(b.release({ names: ['NPM_TOKEN', 'GH_TOKEN'] }, OWNER)).toEqual({ ok: false, refusal: { code: 'missing', names: ['GH_TOKEN'] } });
  });

  it('refuses to store when encryption is unavailable or the Linux backend is basic_text', () => {
    const crypto = fakeCrypto('basic_text');
    const store = new SecretStore({ file, crypto });
    store.load();
    const r = store.set('NPM_TOKEN', VALUE);
    expect(r).toMatchObject({ ok: false, code: 'basic_text' });
    expect(fs.existsSync(file)).toBe(false);
    crypto.setState('unavailable');
    expect(store.set('NPM_TOKEN', VALUE)).toMatchObject({ ok: false, code: 'encryption_unavailable' });
    expect(fs.existsSync(file)).toBe(false);
    expect(store.has('NPM_TOKEN')).toBe(false);
  });

  it('refuses a non-credential name and a value out of bounds', () => {
    const store = new SecretStore({ file, crypto: fakeCrypto() });
    store.load();
    expect(store.set('MY_NAME', VALUE)).toMatchObject({ ok: false, code: 'invalid_name' });
    expect(store.set('PATH', VALUE)).toMatchObject({ ok: false, code: 'invalid_name' });
    expect(store.set('NPM_TOKEN', 'short')).toMatchObject({ ok: false, code: 'invalid_value' });
    expect(store.set('NPM_TOKEN', 42)).toMatchObject({ ok: false, code: 'invalid_value' });
    expect(fs.existsSync(file)).toBe(false);
  });

  it('refuses before load and records use; delete removes the value (still redacted: see below)', () => {
    const store = new SecretStore({ file, crypto: fakeCrypto(), now: () => 1000 });
    expect(store.set('NPM_TOKEN', VALUE)).toMatchObject({ ok: false, code: 'not_loaded' });
    store.load();
    store.set('NPM_TOKEN', VALUE);
    store.markUsed(['NPM_TOKEN'], 'bot-0000abcd');
    expect(store.list()[0].lastUsed).toEqual({ botId: 'bot-0000abcd', at: 1000 });
    expect(redactStoredSecrets(`x ${VALUE} y`)).toBe('x [secret:NPM_TOKEN] y');
    expect(store.delete('NPM_TOKEN')).toBe(true);
    expect(store.list()).toEqual([]);
    expect(store.has('NPM_TOKEN')).toBe(false);
  });

  it('keeps redacting a replaced or deleted value (workers started before still hold it)', () => {
    const store = new SecretStore({ file, crypto: fakeCrypto() });
    store.load();
    store.set('NPM_TOKEN', VALUE);
    store.set('NPM_TOKEN', 'npm_SecondValue987654321');
    expect(redactStoredSecrets(`${VALUE} npm_SecondValue987654321`)).toBe('[secret:NPM_TOKEN] [secret:NPM_TOKEN]');
    store.delete('NPM_TOKEN');
    expect(redactStoredSecrets(`${VALUE} npm_SecondValue987654321`)).toBe('[secret:NPM_TOKEN] [secret:NPM_TOKEN]');
  });

  it('a replaced or deleted value stays redacted after a restart, never kept in clear', () => {
    let now = 1_000;
    const store = new SecretStore({ file, crypto: fakeCrypto(), now: () => now });
    store.load();
    store.set('NPM_TOKEN', VALUE);
    store.set('NPM_TOKEN', 'npm_SecondValue987654321');
    store.set('GH_TOKEN', 'ghp_ThirdValue1234567890');
    store.delete('GH_TOKEN');
    const text = fs.readFileSync(file, 'utf8');
    for (const v of [VALUE, 'npm_SecondValue987654321', 'ghp_ThirdValue1234567890']) expect(text).not.toContain(v);
    __resetRedactedSecretsForTesting();
    const again = new SecretStore({ file, crypto: fakeCrypto(), now: () => now });
    again.load();
    expect(again.list().map((e) => e.name)).toEqual(['NPM_TOKEN']);
    expect(redactStoredSecrets(`${VALUE} ghp_ThirdValue1234567890`)).toBe('[secret:NPM_TOKEN] [secret:GH_TOKEN]');
    // Past the keep window a retired value is no longer matched.
    now += 31 * 24 * 3600_000;
    __resetRedactedSecretsForTesting();
    const later = new SecretStore({ file, crypto: fakeCrypto(), now: () => now });
    later.load();
    expect(redactStoredSecrets(VALUE)).toBe(VALUE);
    expect(redactStoredSecrets('npm_SecondValue987654321')).toBe('[secret:NPM_TOKEN]');
  });

  it('a retired value is kept while this run cannot decrypt it, and masked again once one can', () => {
    const crypto = fakeCrypto();
    const store = new SecretStore({ file, crypto });
    store.load();
    store.set('NPM_TOKEN', VALUE);
    store.set('NPM_TOKEN', 'npm_SecondValue987654321');
    __resetRedactedSecretsForTesting();
    // A run where the keychain is unavailable: nothing decrypts, nothing is lost.
    const locked = fakeCrypto('unavailable');
    const blind = new SecretStore({ file, crypto: locked, log: () => undefined });
    blind.load();
    locked.setState('ok');
    blind.set('GH_TOKEN', 'ghp_ThirdValue1234567890');
    __resetRedactedSecretsForTesting();
    const again = new SecretStore({ file, crypto: fakeCrypto() });
    again.load();
    expect(redactStoredSecrets(VALUE)).toBe('[secret:NPM_TOKEN]');
  });

  it('never keeps a label that holds the value, and refuses a value that is not well-formed text', () => {
    const store = new SecretStore({ file, crypto: fakeCrypto() });
    store.load();
    const r = store.set('NPM_TOKEN', VALUE, { label: `key ${VALUE}` });
    expect(r.ok && r.entry.label).toBeFalsy();
    expect(fs.readFileSync(file, 'utf8')).not.toContain(VALUE);
    expect(store.set('GH_TOKEN', `abcdefgh\ud800xyz`)).toMatchObject({ ok: false, code: 'invalid_value' });
  });

  it('an unreadable or other-version file is never written over', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const content of ['{not json', JSON.stringify({ version: 2, secrets: [] })]) {
      fs.writeFileSync(file, content);
      const store = new SecretStore({ file, crypto: fakeCrypto(), log: () => undefined });
      store.load();
      expect(store.set('NPM_TOKEN', VALUE)).toMatchObject({ ok: false, code: 'store_unreadable' });
      expect(store.storeRefusal()).toMatchObject({ code: 'store_unreadable' });
      expect(fs.readFileSync(file, 'utf8')).toBe(content);
    }
  });

  describe('keychain use (Electron safeStorage)', () => {
    beforeEach(() => {
      safeStorage.isEncryptionAvailable.mockClear().mockReturnValue(true);
      safeStorage.encryptString.mockClear();
      safeStorage.decryptString.mockClear();
    });

    it('a store with no secrets loads without calling safeStorage', () => {
      for (const content of [null, JSON.stringify({ version: 1, secrets: [] })]) {
        if (content !== null) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, content);
        }
        const store = new SecretStore({ file, crypto: electronSecretCrypto() });
        store.load();
        expect(store.isLoaded).toBe(true);
        expect(store.list()).toEqual([]);
      }
      expect(safeStorage.isEncryptionAvailable).not.toHaveBeenCalled();
      expect(safeStorage.decryptString).not.toHaveBeenCalled();
    });

    it('the first write still checks, and refuses when encryption is unavailable', () => {
      const store = new SecretStore({ file, crypto: electronSecretCrypto() });
      store.load();
      safeStorage.isEncryptionAvailable.mockReturnValue(false);
      expect(store.set('NPM_TOKEN', VALUE)).toEqual({
        ok: false,
        code: 'encryption_unavailable',
        message: 'This system offers no encrypted storage for wmux, so the key was not saved.',
      });
      expect(safeStorage.isEncryptionAvailable).toHaveBeenCalledTimes(1);
      expect(safeStorage.encryptString).not.toHaveBeenCalled();
      expect(fs.existsSync(file)).toBe(false);
    });

    it('a store with secrets still checks once and decrypts them on load', () => {
      const writer = new SecretStore({ file, crypto: electronSecretCrypto() });
      writer.load();
      expect(writer.set('NPM_TOKEN', VALUE).ok).toBe(true);
      expect(writer.set('GH_TOKEN', `${VALUE}2`).ok).toBe(true);
      safeStorage.isEncryptionAvailable.mockClear();
      const store = new SecretStore({ file, crypto: electronSecretCrypto() });
      store.load();
      expect(safeStorage.isEncryptionAvailable).toHaveBeenCalledTimes(1);
      expect(safeStorage.decryptString).toHaveBeenCalledTimes(2);
      expect(store.release({ names: ['NPM_TOKEN', 'GH_TOKEN'] }, OWNER)).toMatchObject({ ok: true, env: { NPM_TOKEN: VALUE, GH_TOKEN: `${VALUE}2` } });
    });
  });

  it('keeps an undecryptable entry listed but unusable', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, secrets: [{ name: 'NPM_TOKEN', cipher: Buffer.from('garbage').toString('base64'), createdAt: 1, updatedAt: 1 }] }));
    const store = new SecretStore({ file, crypto: fakeCrypto(), log: () => undefined });
    store.load();
    expect(store.list().map((e) => e.name)).toEqual(['NPM_TOKEN']);
    expect(store.has('NPM_TOKEN')).toBe(false);
  });
});

describe('redaction', () => {
  beforeEach(() => setRedactedSecrets([{ name: 'NPM_TOKEN', value: VALUE }]));

  it('replaces the value and its common encodings', () => {
    for (const form of secretForms(VALUE)) {
      expect(redactStoredSecrets(`before ${form} after`)).toBe('before [secret:NPM_TOKEN] after');
    }
    expect(secretForms(VALUE)).toContain(Buffer.from(VALUE).toString('base64'));
    expect(secretForms(VALUE)).toContain(Buffer.from(VALUE).toString('hex'));
  });

  it('replaces a value a terminal wrapped across lines', () => {
    const wrapped = `$ echo $NPM_TOKEN\r\n${VALUE.slice(0, 7)}\r\n${VALUE.slice(7)}\r\n$ `;
    const out = redactStoredSecrets(wrapped);
    expect(out).not.toContain(VALUE.slice(7));
    expect(out).toContain('[secret:NPM_TOKEN]');
    expect(out.startsWith('$ echo $NPM_TOKEN')).toBe(true);
  });

  it('walks nested results and keeps the reference when nothing matches', () => {
    const clean = { a: ['x', { b: 'y' }] };
    expect(redactStoredSecretsDeep(clean)).toBe(clean);
    const dirty = { screen: { text: `ok ${VALUE}` }, lines: [VALUE], n: 3 };
    expect(JSON.stringify(redactStoredSecretsDeep(dirty))).not.toContain(VALUE);
    expect(redactStoredSecretsDeep(dirty).n).toBe(3);
  });

  it('redacts object keys too', () => {
    const out = redactStoredSecretsDeep({ [VALUE]: true, nested: { [`x${VALUE}`]: 1 } });
    expect(JSON.stringify(out)).not.toContain(VALUE);
  });

  it('a window of a longer text that starts or ends inside a value masks that piece', () => {
    // The last row of a value wrapped across rows, then the prompt.
    expect(redactStoredSecretEdges(`${VALUE.slice(8)}\r\n$ `)).toBe('[secret:NPM_TOKEN]\r\n$ ');
    // A piece of it that wrapped again inside the window.
    expect(redactStoredSecretEdges(`${VALUE.slice(4, 12)}\r\n${VALUE.slice(12)}\r\nok`)).toBe('[secret:NPM_TOKEN]\r\nok');
    // A window that ends inside a value.
    expect(redactStoredSecretEdges(`$ echo\r\n${VALUE.slice(0, 10)}`)).toBe('$ echo\r\n[secret:NPM_TOKEN]');
    // A whole value anywhere, as always; ordinary text and very short pieces stay.
    expect(redactStoredSecretEdges(`a ${VALUE} b`)).toBe('a [secret:NPM_TOKEN] b');
    expect(redactStoredSecretEdges('xyz plain text')).toBe('xyz plain text');
    expect(redactStoredSecretEdges(`${VALUE.slice(-5)} next`)).toBe(`${VALUE.slice(-5)} next`);
    // A one-row window of the middle of a value.
    expect(redactStoredSecretEdges(VALUE.slice(2, 20))).toBe('[secret:NPM_TOKEN]');
    // A window wholly inside a long value: its lines are masked.
    setRedactedSecrets([{ name: 'DEPLOY_KEY', value: `-----BEGIN KEY-----\n${'A1b2C3d4'.repeat(8)}\n${'Z9y8X7w6'.repeat(8)}\n-----END KEY-----` }]);
    expect(redactStoredSecretEdges(`  ${'Z9y8X7w6'.repeat(8)}\nnext`)).toBe('  [secret:DEPLOY_KEY]\nnext');
    expect(redactStoredSecretEdges(`cfg.ts:12:${'A1b2C3d4'.repeat(8)}`)).toBe('cfg.ts:12:[secret:DEPLOY_KEY]');
    expect(redactStoredSecretEdges(`${'A1b2C3d4'.repeat(2)}`.slice(2, 12))).toBe(`${'A1b2C3d4'.repeat(2)}`.slice(2, 12));
    setRedactedSecrets([{ name: 'NPM_TOKEN', value: VALUE }]);
    // Only on request in the deep walk: a screen read asks for it.
    expect(redactStoredSecretsDeep({ lines: [VALUE.slice(9)] })).toEqual({ lines: [VALUE.slice(9)] });
    expect(redactStoredSecretsDeep({ lines: [VALUE.slice(9)] }, { edges: true })).toEqual({ lines: ['[secret:NPM_TOKEN]'] });
  });

  it('is the identity with nothing stored', () => {
    setRedactedSecrets([]);
    expect(redactStoredSecrets(VALUE)).toBe(VALUE);
  });
});

describe('a key\'s rule', () => {
  const A = 'bot-0000abcd';
  const B = 'bot-0000ffff';
  const rulesOf = () => JSON.parse(fs.readFileSync(path.join(dir, 'factory', 'secret-rules.json'), 'utf8'));
  const usesText = () => { try { return fs.readFileSync(path.join(dir, 'factory', 'secret-uses', 'uses.jsonl'), 'utf8'); } catch { return ''; } };
  const open = (now?: () => number, uses?: SecretUseLog) => {
    const s = new SecretStore({ file, crypto: fakeCrypto(), log: () => undefined, ...(now ? { now } : {}), ...(uses ? { uses } : {}) });
    s.load();
    return s;
  };
  const code = (s: SecretStore, botId?: string) => s.refusal({ names: ['NPM_TOKEN'], ...(botId ? { botId } : {}) })?.code ?? null;

  it('a new key is for the bot that asked; one no bot asked for, and one stored before the rules, are every bot\'s', () => {
    const s = open();
    s.set('NPM_TOKEN', VALUE, { requestedBy: A });
    s.set('GH_TOKEN', `${VALUE}2`);
    expect([code(s, A), code(s, B), code(s)]).toEqual([null, 'not_yours', null]);
    expect(s.refusal({ names: ['GH_TOKEN'], botId: B })).toBeNull();
    // Replacing it on another bot's card lets that bot in, and keeps who asked first.
    s.set('NPM_TOKEN', `${VALUE}3`, { requestedBy: B });
    expect(s.list().find((e) => e.name === 'NPM_TOKEN')).toMatchObject({ requestedBy: A, bots: [A, B] });
    s.setRule('NPM_TOKEN', { bots: [] });
    expect([code(open(), A), code(open(), B)]).toEqual(['not_yours', 'not_yours']);
    s.setRule('NPM_TOKEN', { bots: null });
    expect(code(open(), B)).toBeNull();
    expect(rulesOf().items).toEqual([]);

    const old = new OldSecretStore({ file, crypto: fakeCrypto() });
    old.load();
    old.set('NPM_TOKEN', VALUE, { requestedBy: A });
    const again = open();
    expect(code(again, B)).toBeNull();
    again.set('NPM_TOKEN', `${VALUE}4`, { requestedBy: A });
    expect(code(again, B)).toBeNull();
  });

  it('ends at its end date, for the owner too; a value entered after it starts without one', () => {
    let now = 1_000_000;
    const s = open(() => now);
    s.set('NPM_TOKEN', VALUE, { requestedBy: A });
    s.setRule('NPM_TOKEN', { endsAt: now + 10 });
    expect(code(s, A)).toBeNull();
    now += 10;
    expect([code(s, A), code(s)]).toEqual(['ended', 'ended']);
    expect(redactStoredSecrets(VALUE)).toBe('[secret:NPM_TOKEN]');
    s.set('NPM_TOKEN', `${VALUE}2`, { requestedBy: A });
    expect([code(s, A), code(s, B)]).toEqual([null, 'not_yours']);
  });

  it('wmux 4.20.0 on the same files masks a restricted key and never gives it out, and its rule is intact back here', () => {
    const s = open();
    s.set('NPM_TOKEN', VALUE, { requestedBy: A });
    s.set('GH_TOKEN', `${VALUE}-open`);
    const old = new OldSecretStore({ file, crypto: fakeCrypto() });
    old.load();
    expect(old.values(['NPM_TOKEN'])).toEqual({ ok: false, missing: ['NPM_TOKEN'] });
    expect(redactStoredSecrets(`x ${VALUE} y`)).toBe('x [secret:NPM_TOKEN] y');
    old.markUsed(['GH_TOKEN'], B);
    old.set('PYPI_TOKEN', 'pypi-0123456789');
    const back = open();
    expect([code(back, A), code(back, B)]).toEqual([null, 'not_yours']);
    expect(back.release({ names: ['NPM_TOKEN'], botId: A }, { actor: 'bot', purpose: 'worker' })).toMatchObject({ ok: true, env: { NPM_TOKEN: VALUE } });
    // The name stored again there: the newer value, still under the rule.
    const later = new OldSecretStore({ file, crypto: fakeCrypto(), now: () => Date.now() + 1000 });
    later.load();
    later.set('NPM_TOKEN', `${VALUE}-new`);
    const both = open();
    expect(code(both, B)).toBe('not_yours');
    expect(both.release({ names: ['NPM_TOKEN'], botId: A }, { actor: 'bot', purpose: 'worker' })).toMatchObject({ ok: true, env: { NPM_TOKEN: `${VALUE}-new` } });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).secrets.map((e: { name: string }) => e.name)).not.toContain('NPM_TOKEN');
    expect(redactStoredSecrets(VALUE)).toBe('[secret:NPM_TOKEN]');
  });

  it('is still there after 40 days in an older wmux, which drops the masking entry after 30', () => {
    const day = 24 * 3600_000;
    const start = Date.now();
    open().set('NPM_TOKEN', VALUE, { requestedBy: A });
    const old = new OldSecretStore({ file, crypto: fakeCrypto(), now: () => start + 40 * day });
    old.load();
    old.set('GH_TOKEN', `${VALUE}-open`);
    expect(fs.readFileSync(file, 'utf8')).not.toContain('NPM_TOKEN');
    const back = open(() => start + 41 * day);
    expect([code(back, A), code(back, B)]).toEqual([null, 'not_yours']);
    // Opening it here wrote the masking entry again, dated now.
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).retired).toEqual([expect.objectContaining({ name: 'NPM_TOKEN', at: start + 41 * day })]);
  });

  it('Lock all: every key is refused, a connection\'s too, across a restart and in an older wmux, until it is unlocked', () => {
    const s = open();
    s.set('NPM_TOKEN', VALUE, { requestedBy: A });
    s.set('GH_TOKEN', `${VALUE}-open`);
    s.set('API_KEY', `${VALUE}-conn`, { connectorId: 'con-0000000a' });
    const given = s.release({ names: ['GH_TOKEN'], botId: B }, { actor: 'bot', purpose: 'worker' });
    expect(s.lock(true)).toEqual({ ok: true, saved: true });
    const all = (x: SecretStore) => [code(x, A), x.refusal({ names: ['GH_TOKEN'], botId: B })?.code, x.refusal({ names: [], connectionNames: ['API_KEY'] })?.code, x.refusal({ names: [] })?.code];
    expect(all(s)).toEqual(['locked', 'locked', 'locked', 'locked']);
    expect(s.release({ names: [] }, OWNER)).toMatchObject({ ok: false, refusal: { code: 'locked' } });
    expect(given.ok && given.again()).toBeNull();
    // Whose each is does not change; a key can still be stored.
    expect([s.accessRefusal({ names: ['NPM_TOKEN'], botId: B })?.code, s.accessRefusal({ names: ['GH_TOKEN'], botId: B })]).toEqual(['not_yours', null]);
    expect(s.set('PYPI_TOKEN', 'pypi-0123456789')).toMatchObject({ ok: true });

    const old = new OldSecretStore({ file, crypto: fakeCrypto() });
    old.load();
    for (const n of ['NPM_TOKEN', 'GH_TOKEN', 'API_KEY', 'PYPI_TOKEN']) expect(old.values([n])).toEqual({ ok: false, missing: [n] });
    expect(redactStoredSecrets(`${VALUE}-open pypi-0123456789`)).toBe('[secret:GH_TOKEN] [secret:PYPI_TOKEN]');
    old.set('NEW_TOKEN', 'new-0123456789');
    old.markUsed(['NEW_TOKEN'], B);

    const back = open();
    expect(back.locked).toMatchObject({ saved: true });
    expect([...all(back), back.refusal({ names: ['NEW_TOKEN'], botId: B })?.code]).toEqual(['locked', 'locked', 'locked', 'locked', 'locked']);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).secrets).toEqual([]);
    expect(back.lock(false)).toEqual({ ok: true, saved: true });
    expect(given.ok && given.again()).toBeNull();
    const free = open();
    expect(free.locked).toBeNull();
    expect([code(free, A), code(free, B), free.refusal({ names: ['GH_TOKEN', 'PYPI_TOKEN', 'NEW_TOKEN'], botId: B }), free.refusal({ names: [], connectionNames: ['API_KEY'] })]).toEqual([null, 'not_yours', null, null]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'factory', 'secret-rules.json'), 'utf8')).items.map((i: { name: string }) => i.name)).toEqual(['NPM_TOKEN']);
  });

  it('a lock with no key stored is kept too; one that cannot be written holds until the run ends, and a saved one stays when its unlock cannot', () => {
    const empty = open();
    expect(empty.lock(true)).toEqual({ ok: true, saved: true });
    const again = open();
    expect(again.locked).toMatchObject({ saved: true });
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
    try {
      expect(again.lock(false)).toMatchObject({ ok: false, code: 'write_failed' });
      expect(again.refusal({ names: [] })?.code).toBe('locked');
    } finally {
      rename.mockRestore();
    }
    expect(again.lock(false)).toMatchObject({ ok: true });
    again.set('NPM_TOKEN', VALUE);
    fs.writeFileSync(path.join(dir, 'factory', 'secret-rules.json'), '{');
    const broken = open();
    expect(broken.lock(true)).toEqual({ ok: true, saved: true });
    broken.markUsed(['NPM_TOKEN'], A);
    expect(fs.readFileSync(path.join(dir, 'factory', 'secret-rules.json'), 'utf8')).toBe('{');
    expect(code(open(), A)).toBe('locked');
    expect(broken.lock(false)).toMatchObject({ ok: true });
    expect([code(broken, A), code(open(), A)]).toEqual([null, null]);
  });

  it('the lock outlives a rules file that is lost or broken, for sign-ins too', () => {
    const rules = path.join(dir, 'factory', 'secret-rules.json');
    for (const lose of [() => fs.rmSync(rules), () => fs.writeFileSync(rules, '{')]) {
      const s = open();
      s.lock(true);
      lose();
      const back = open();
      expect([back.locked?.saved, back.refusal({ names: [] })?.code, isVaultLocked()]).toEqual([true, 'locked', true]);
      expect(back.lock(false)).toMatchObject({ ok: true });
      expect([open().locked, isVaultLocked()]).toEqual([null, false]);
      fs.rmSync(rules, { force: true });
    }
  });

  it('a lock made while the rules file could not be read holds when that file reads fine again; a lock in one file is written to both', () => {
    const rules = path.join(dir, 'factory', 'secret-rules.json');
    const s = open();
    s.set('NPM_TOKEN', VALUE, { requestedBy: A });
    s.set('GH_TOKEN', `${VALUE}-open`);
    const good = fs.readFileSync(rules, 'utf8');
    fs.writeFileSync(rules, '{');
    const broken = open();
    expect(broken.lock(true)).toEqual({ ok: true, saved: true });
    expect(broken.rulesRefusal()?.message).toMatch(/removing it deletes them/);
    fs.writeFileSync(rules, good);
    const back = open();
    expect([code(back, A), back.refusal({ names: ['GH_TOKEN'] })?.code]).toEqual(['locked', 'locked']);
    const both = () => [fs.readFileSync(rules, 'utf8'), fs.readFileSync(file, 'utf8')].map((x) => !!JSON.parse(x).locked);
    expect(both()).toEqual([true, true]);
    // An older wmux drops the copy when it writes the keys file.
    const old = new OldSecretStore({ file, crypto: fakeCrypto() });
    old.load();
    old.set('NEW_TOKEN', 'new-0123456789');
    expect(both()).toEqual([true, false]);
    expect(open().locked).not.toBeNull();
    expect(both()).toEqual([true, true]);
    expect(open().lock(false)).toMatchObject({ ok: true });
    expect([...both(), open().locked]).toEqual([false, false, null]);
    expect(open().rulesRefusal()).toBeNull();
  });

  it('a lock that could not be saved is written by no later rollback, and never comes back once unlocked', () => {
    const s = open();
    s.set('NPM_TOKEN', VALUE);
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (String(to) === file) throw new Error('EPERM'); rename(from, to); });
    try {
      expect(s.lock(true)).toEqual({ ok: true, saved: false });
      expect(s.set('GH_TOKEN', `${VALUE}-open`)).toMatchObject({ ok: false });
      expect(open().locked).toBeNull();
    } finally {
      spy.mockRestore();
    }
    expect(s.lock(false)).toMatchObject({ ok: true });
    expect([open().locked, code(open(), A)]).toEqual([null, null]);
  });

  it('stopped at any point, a lock and an unlock leave the keys refused or as they were, never half given out', () => {
    for (const on of [true, false]) {
      for (let at = 0; at < 3; at += 1) {
        fs.rmSync(path.join(dir, 'factory'), { recursive: true, force: true });
        const s = open();
        s.set('NPM_TOKEN', VALUE, { requestedBy: A });
        s.set('GH_TOKEN', `${VALUE}-open`);
        if (!on) s.lock(true);
        const rename = fs.renameSync;
        let n = 0;
        // A crash: from the write `at` on, nothing reaches the disk.
        const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (n >= at) throw new Error('crash'); n += 1; rename(from, to); });
        s.lock(on);
        spy.mockRestore();
        const back = open();
        expect([on, at, code(back, B)]).toEqual([on, at, back.locked ? 'locked' : 'not_yours']);
        back.lock(false);
        expect(back.release({ names: ['GH_TOKEN'], botId: B }, { actor: 'bot', purpose: 'worker' })).toMatchObject({ ok: true, env: { GH_TOKEN: `${VALUE}-open` } });
        expect(code(back, A)).toBeNull();
      }
    }
  });

  it('a missing or broken rules file refuses the restricted keys, and a broken one is never written over', () => {
    const s = open();
    s.set('NPM_TOKEN', VALUE, { requestedBy: A });
    s.set('GH_TOKEN', `${VALUE}-open`);
    const rules = path.join(dir, 'factory', 'secret-rules.json');
    const good = fs.readFileSync(rules, 'utf8');
    for (const bad of ['{', '{"version":2,"items":[]}', '{"version":1,"items":[{"name":"NPM_TOKEN"}]}']) {
      fs.writeFileSync(rules, bad);
      const b = open();
      expect(code(b, A)).toBe('rules_unreadable');
      expect(b.refusal({ names: ['GH_TOKEN'], botId: B })).toBeNull();
      expect([b.rulesRefusal()?.code, b.ruleLost('NPM_TOKEN'), b.ruleLost('GH_TOKEN')]).toEqual(['store_unreadable', true, false]);
      expect(b.set('NPM_TOKEN', VALUE)).toMatchObject({ ok: false, code: 'store_unreadable' });
      expect(b.set('NEW_TOKEN', VALUE, { requestedBy: A })).toMatchObject({ ok: false, code: 'store_unreadable' });
      b.markUsed(['GH_TOKEN'], A);
      expect(fs.readFileSync(rules, 'utf8')).toBe(bad);
      expect(redactStoredSecrets(VALUE)).toBe('[secret:NPM_TOKEN]');
    }
    fs.writeFileSync(rules, good);
    expect(code(open(), A)).toBeNull();
    fs.rmSync(rules);
    expect(code(open(), A)).toBe('missing');
  });

  it('a rule this version cannot read still refuses its key after Lock all and an unlock', () => {
    const rules = path.join(dir, 'factory', 'secret-rules.json');
    for (const rule of [[], { ask: true }]) {
      const s = open();
      s.set('NPM_TOKEN', VALUE, { requestedBy: A });
      s.lock(true);
      const raw = JSON.parse(fs.readFileSync(rules, 'utf8'));
      raw.items[0].rule = rule;
      fs.writeFileSync(rules, JSON.stringify(raw));
      const locked = open();
      expect(locked.lock(false)).toMatchObject({ ok: true });
      for (const x of [locked, open()]) expect(x.release({ names: ['NPM_TOKEN'], botId: A }, { actor: 'bot', purpose: 'worker' }).ok).toBe(false);
      open().delete('NPM_TOKEN');
    }
  });

  it('a rule from a newer wmux refuses the key, is kept as it is, and is not changed here', () => {
    open().set('NPM_TOKEN', VALUE, { requestedBy: A });
    const rules = path.join(dir, 'factory', 'secret-rules.json');
    const raw = rulesOf();
    raw.items[0].rule.askFirst = true;
    fs.writeFileSync(rules, JSON.stringify(raw));
    const s = open();
    expect(code(s, A)).toBe('unknown_rule');
    expect(s.setRule('NPM_TOKEN', { bots: null }).ok).toBe(false);
    s.set('GH_TOKEN', `${VALUE}-open`, { requestedBy: B });
    expect(rulesOf().items.find((i: { name: string }) => i.name === 'NPM_TOKEN').rule).toEqual({ bots: [A], askFirst: true });
  });

  it('for an agent that holds it already, a key deleted since counts as one that asks, and its name is told to a bot that may use it only', () => {
    const s = open();
    setSecretGrantSource(() => s);
    s.set('NPM_TOKEN', VALUE);
    s.set('GH_TOKEN', `${VALUE}-open`);
    s.set('MAIL_TOKEN', `${VALUE}-mail`, { connectorId: 'con-0000000a' });
    expect(s.setRule('NPM_TOKEN', { bots: [A], ask: true }).ok).toBe(true);
    expect(askingKeys(['NPM_TOKEN', 'GH_TOKEN'])).toEqual(['NPM_TOKEN']);
    expect([botMayUseKeys(A, ['NPM_TOKEN']), botMayUseKeys(B, ['NPM_TOKEN']), botMayUseKeys(A, ['NPM_TOKEN', 'MAIL_TOKEN'])]).toEqual([true, false, false]);
    s.delete('NPM_TOKEN');
    expect(askingKeys(['NPM_TOKEN', 'GH_TOKEN'])).toEqual(['NPM_TOKEN']);
    expect(botMayUseKeys(A, ['NPM_TOKEN'])).toBe(false);
  });

  it('for an agent that holds it already, a key whose rule this version does not know counts as one that asks', () => {
    open().set('NPM_TOKEN', VALUE, { requestedBy: A });
    const raw = rulesOf();
    raw.items[0].rule.later = true;
    fs.writeFileSync(path.join(dir, 'factory', 'secret-rules.json'), JSON.stringify(raw));
    const s = open();
    setSecretGrantSource(() => s);
    expect(askingKeys(['NPM_TOKEN'])).toEqual(['NPM_TOKEN']);
    expect(botMayUseKeys(A, ['NPM_TOKEN'])).toBe(false);
  });

  it('opening a key never puts more in the keys file than an older wmux reads, and none past that is dropped here', () => {
    open().set('NPM_TOKEN', VALUE, { requestedBy: A });
    const old = new OldSecretStore({ file, crypto: fakeCrypto() });
    old.load();
    for (let i = 0; i < 64; i += 1) expect(old.set(`K${i}_TOKEN`, `${VALUE}-${i}`).ok).toBe(true);
    const s = open();
    expect(s.setRule('NPM_TOKEN', { bots: null })).toMatchObject({ ok: false, code: 'too_many' });
    s.markUsed(['K0_TOKEN'], A);
    expect(open().list()).toHaveLength(65);
    s.delete('K1_TOKEN');
    expect(s.setRule('NPM_TOKEN', { bots: null }).ok).toBe(true);
    expect(code(open(), B)).toBeNull();
  });

  it('a change that did not reach the disk changes nothing, and a move cut short keeps the rule', () => {
    const s = open();
    s.set('NPM_TOKEN', VALUE, { requestedBy: A });
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('secret-rules.json')) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      rename(from, to);
    });
    try {
      expect(s.setRule('NPM_TOKEN', { bots: null }).ok).toBe(false);
    } finally {
      spy.mockRestore();
    }
    // Now in both files: the keys file already had it for every bot.
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).secrets).toHaveLength(1);
    expect([code(s, B), code(open(), B)]).toEqual(['not_yours', 'not_yours']);
  });

  it('a use is on disk before the value: names, bot, task, purpose, never a value; the title masked', () => {
    const s = open();
    s.set('NPM_TOKEN', VALUE, { requestedBy: A });
    const r = s.release({ names: ['NPM_TOKEN'], botId: A }, { actor: 'bot', purpose: 'worker', taskId: 'wtask-1', title: `use ${VALUE}\nnow` });
    expect(r.ok).toBe(true);
    const line = JSON.parse(usesText());
    expect(line).toMatchObject({ v: 1, actor: 'bot', purpose: 'worker', botId: A, taskId: 'wtask-1', items: ['NPM_TOKEN'], title: 'use [secret:NPM_TOKEN] now' });
    if (process.platform !== 'win32') expect(fs.statSync(path.join(dir, 'factory', 'secret-uses', 'uses.jsonl')).mode & 0o777).toBe(0o600);
    // A lease asks again with no new line, and is refused once the rule says so.
    if (!r.ok) return;
    expect(r.again()).toEqual({ NPM_TOKEN: VALUE });
    s.setRule('NPM_TOKEN', { bots: [] });
    expect(r.again()).toBeNull();
    expect(usesText().trim().split('\n')).toHaveLength(1);
  });

  it('a stored value wrapped over two lines in the title, or with spaces of its own, does not reach the line', () => {
    const s = open();
    s.set('NPM_TOKEN', 'abcdefghijklmnop', { requestedBy: A });
    s.set('PASS_TOKEN', 'one two three four', { requestedBy: A });
    const titles = ['use abcdefgh\nijklmnop now', 'use abcdefgh  \r\n\t  ijklmnop now', 'use one two\n three four now'].map((title) => {
      s.release({ names: ['NPM_TOKEN'], botId: A }, { actor: 'bot', purpose: 'worker', taskId: 'wtask-1', title });
      return JSON.parse(usesText().trim().split('\n').at(-1) as string).title;
    });
    expect(titles).toEqual(['use [secret:NPM_TOKEN] now', 'use [secret:NPM_TOKEN] now', 'use [secret:PASS_TOKEN] now']);
  });

  it('no line, no value: a full disk, a line cut short or a failed sync refuses, leaves whole lines, and asks for no new key', () => {
    const full = () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
    let io: Partial<typeof fs> = {};
    const uses = new SecretUseLog(path.join(dir, 'factory', 'secret-uses'), Date.now, new Proxy(fs, { get: (t, k) => (io as Record<string | symbol, unknown>)[k] ?? Reflect.get(t, k) }), () => undefined);
    const s = open(undefined, uses);
    s.set('NPM_TOKEN', VALUE, { requestedBy: A });
    const ask = { names: ['NPM_TOKEN'], botId: A };
    expect(s.release(ask, { actor: 'bot', purpose: 'worker' }).ok).toBe(true);
    const before = usesText();
    let writes = 0;
    const partial = ((fd: number, b: Buffer, off: number, _len: number, at: number) => (writes++ === 0 ? fs.writeSync(fd, b, off, 5, at) : full())) as unknown as typeof fs.writeSync;
    setSecretGrantSource(() => s);
    for (const broken of [{ writeSync: full as never }, { writeSync: partial }, { fsyncSync: full }, { openSync: full as never }]) {
      io = broken;
      writes = 0;
      expect(s.release(ask, { actor: 'bot', purpose: 'worker' })).toEqual({ ok: false, refusal: { code: 'log_unwritable', names: ['NPM_TOKEN'] } });
      expect(usesText()).toBe(before);
      writes = 0;
      const why = mintSecretGrant({ botId: A, taskId: 't', ownerWorkspaceId: 'w', cwd: dir, names: ['NPM_TOKEN'] });
      expect(why).toMatchObject({ ok: false, reason: expect.stringMatching(/record of their use.*do not ask for it with secret_request/) });
      expect(usesText()).toBe(before);
    }
    io = {};
    expect(s.readyRefusal(ask)).toBeNull();
    expect(usesText()).toBe(before);
  });

  it('keeps a bounded number of files, and a move that fails does not stop the line', () => {
    const d = path.join(dir, 'uses');
    fs.mkdirSync(d);
    const newest = path.join(d, 'uses.jsonl');
    const fill = () => fs.writeFileSync(newest, `${'x'.repeat(SECRET_USES_LIMITS.FILE_MAX_BYTES - 1)}\n`);
    const uses = new SecretUseLog(d);
    for (let i = 0; i < 7; i += 1) {
      fill();
      expect(uses.record({ actor: 'owner', purpose: 'terminal' })).toBeTruthy();
    }
    expect(fs.readdirSync(d)).toHaveLength(SECRET_USES_LIMITS.FILES);
    fill();
    const stuck = new SecretUseLog(d, Date.now, { ...fs, renameSync: () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } }, () => undefined);
    expect(stuck.record({ actor: 'owner', purpose: 'terminal' })).toBeTruthy();
    expect(fs.statSync(newest).size).toBeGreaterThan(SECRET_USES_LIMITS.FILE_MAX_BYTES);
  });

  it('tells when a bot last read each app itself: only reads that ran, its own, and nothing older than a file it cannot read', async () => {
    const d = path.join(dir, 'reads');
    fs.mkdirSync(d);
    let at = 1_000;
    const uses = new SecretUseLog(d, () => at++, fs, () => undefined);
    expect(await uses.lastReads(A)).toEqual({});
    const read = (botId: string, name: string, calls?: number) => uses.record({ actor: 'bot', purpose: 'bot_read', botId, signIns: [name], ...(calls === undefined ? {} : { calls }) });
    read(A, 'Mail', 2);
    read(A, 'Mail', 1);
    // Before a read there is a line too, and one that called nothing read nothing.
    read(A, 'Mail');
    read(A, 'Calendar', 0);
    read('bot-0000000f', 'Calendar', 1);
    uses.record({ actor: 'bot', purpose: 'worker_connection', botId: A, taskId: 't1', signIns: ['Notes'] });
    expect(await uses.lastReads(A)).toEqual({ Mail: 1_001 });
    fs.writeFileSync(path.join(d, 'uses.2.jsonl'), `${JSON.stringify({ id: 'o', at: 5, botId: A, purpose: 'bot_read', signIns: ['Drive'], calls: 1 })}\n`);
    expect(await uses.lastReads(A)).toEqual({ Mail: 1_001, Drive: 5 });
    fs.mkdirSync(path.join(d, 'uses.1.jsonl'));
    expect(await uses.lastReads(A)).toEqual({ Mail: 1_001 });
  });

  it('tells what one bot\'s workers were given, over all its files, and where that begins', async () => {
    const d = path.join(dir, 'uses');
    fs.mkdirSync(d);
    let at = 1_000;
    const uses = new SecretUseLog(d, () => at++, fs, () => undefined);
    expect(await uses.usesOfBot(A, 0)).toEqual({ uses: [] });
    uses.record({ actor: 'bot', purpose: 'worker', botId: A, taskId: 't1', title: 'One', items: ['K1'] });
    const lost = uses.record({ actor: 'bot', purpose: 'worker', botId: A, taskId: 't2', items: ['K2'] });
    uses.launchFailed(lost as string);
    uses.record({ actor: 'bot', purpose: 'worker_connection', botId: A, taskId: 't1', signIns: ['Mail'] });
    uses.record({ actor: 'bot', purpose: 'tool_list', botId: A, signIns: ['Mail'] });
    uses.record({ actor: 'owner', purpose: 'terminal', items: ['K3'] });
    uses.record({ actor: 'bot', purpose: 'worker', botId: 'bot-0000000f', taskId: 't9', items: ['K9'] });
    uses.notAllowed({ botId: A, items: ['K4'], titles: ['No'], outcome: 'refused' });
    const both = [{ at: 1_003, taskId: 't1', items: [], signIns: ['Mail'] }, { at: 1_000, taskId: 't1', title: 'One', items: ['K1'], signIns: [] }];
    expect(await uses.usesOfBot(A, 0)).toEqual({ uses: both });
    expect((await uses.usesOfBot(A, 1_001)).uses).toHaveLength(1);
    const file = (n: number) => path.join(d, `uses.${n}.jsonl`);
    for (let n = 1; n < SECRET_USES_LIMITS.FILES; n += 1) fs.writeFileSync(file(n), `${JSON.stringify({ id: `f${n}`, at: 900 - n })}\n`);
    expect(await uses.usesOfBot(A, 0)).toEqual({ uses: both, since: 896 });
    expect((await uses.usesOfBot(A, 950)).since).toBeUndefined();
    // A rotated file is read once, also after it moved a number up.
    const read: string[] = [];
    let opened = (_name: string): void => undefined;
    const real = fs.promises.open;
    const open = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await real(...args);
      const name = path.basename(String(args[0]));
      const readFile = handle.readFile.bind(handle);
      handle.readFile = ((...a: Parameters<typeof readFile>) => { read.push(name); return readFile(...a); }) as typeof handle.readFile;
      opened(name);
      return handle;
    });
    fs.renameSync(file(4), path.join(d, 'gone'));
    fs.renameSync(file(3), file(4));
    expect((await uses.usesOfBot(A, 0)).uses).toEqual(both);
    expect(read).toEqual(['uses.jsonl']);
    fs.renameSync(path.join(d, 'gone'), file(3));
    // One replaced between its opening and its reading is not remembered as the other.
    const line = (id: string) => `${JSON.stringify({ id, at: 800, actor: 'bot', purpose: 'worker', botId: A, taskId: id })}\n`;
    fs.writeFileSync(file(1), line('first'));
    opened = (name) => {
      if (name !== 'uses.1.jsonl') return;
      opened = () => undefined;
      fs.renameSync(file(1), path.join(d, 'moved'));
      fs.writeFileSync(file(1), line('second'));
    };
    const fresh = new SecretUseLog(d, () => at++, fs, () => undefined);
    const of = async () => (await fresh.usesOfBot(A, 0)).uses.map((u) => u.taskId).filter((id) => id !== 't1');
    expect(await of()).toEqual(['first']);
    expect(await of()).toEqual(['second']);
    open.mockRestore();
    // A damaged line counts up to the next one written, or else the file's last write.
    fs.writeFileSync(file(2), `cut sho\n${JSON.stringify({ id: 'n', at: 950 })}\n`);
    expect(await fresh.usesOfBot(A, 940)).toMatchObject({ since: 950 });
    expect(await fresh.usesOfBot(A, 960)).not.toHaveProperty('since');
    fs.appendFileSync(file(2), 'cut sho');
    const last = await fresh.usesOfBot(A, 0);
    expect(last.since).toBe(fs.statSync(file(2)).mtimeMs);
    expect(last).not.toHaveProperty('unread');
  });

  it('a move cut short leaves a gap the next one fills, and no older file is lost to it', () => {
    const d = path.join(dir, 'uses');
    fs.mkdirSync(d);
    const at = (n: number) => path.join(d, n === 0 ? 'uses.jsonl' : `uses.${n}.jsonl`);
    for (let n = 0; n < SECRET_USES_LIMITS.FILES; n += 1) fs.writeFileSync(at(n), n === 0 ? `${'x'.repeat(SECRET_USES_LIMITS.FILE_MAX_BYTES - 1)}\n` : `file ${n}\n`);
    let busy = true;
    const uses = new SecretUseLog(d, Date.now, { ...fs, renameSync: (from: fs.PathLike, to: fs.PathLike) => {
      if (busy && from === at(0)) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      fs.renameSync(from, to);
    } }, () => undefined);
    const record = () => expect(uses.record({ actor: 'owner', purpose: 'terminal' })).toBeTruthy();
    for (let i = 0; i < 4; i += 1) record();
    // Only the oldest went, once.
    expect([2, 3, 4].map((n) => fs.readFileSync(at(n), 'utf8'))).toEqual(['file 1\n', 'file 2\n', 'file 3\n']);
    busy = false;
    record();
    expect(fs.statSync(at(1)).size).toBeGreaterThan(SECRET_USES_LIMITS.FILE_MAX_BYTES);
    expect([2, 3, 4].map((n) => fs.readFileSync(at(n), 'utf8'))).toEqual(['file 1\n', 'file 2\n', 'file 3\n']);
  });

  it('both files are synced before they take their names', () => {
    const s = open();
    const order: string[] = [];
    const [sync, rename] = [fs.fsyncSync, fs.renameSync];
    const spies = [
      vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => { order.push(`sync ${fs.fstatSync(fd).size > 0}`); sync(fd); }),
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { order.push(path.basename(String(to))); rename(from, to); }),
    ];
    try {
      s.set('NPM_TOKEN', VALUE, { requestedBy: A });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(order).toEqual(['sync true', 'secret-rules.json', 'sync true', path.basename(file)]);
  });

  it('while the rules cannot be read, a connection\'s key replaced lately still works', () => {
    const s = open();
    s.set('API_KEY', `${VALUE}-one`, { connectorId: 'con-0000000a' });
    s.set('API_KEY', `${VALUE}-two`, { connectorId: 'con-0000000a' });
    fs.writeFileSync(path.join(dir, 'factory', 'secret-rules.json'), '{');
    expect(open().refusal({ names: [], connectionNames: ['API_KEY'] })).toBeNull();
  });

  it('only the store reads a stored value: no other file calls for one', () => {
    const root = path.join(process.cwd(), 'src');
    const hits: string[] = [];
    const walk = (at: string): void => {
      for (const e of fs.readdirSync(at, { withFileTypes: true })) {
        const p = path.join(at, e.name);
        if (e.isDirectory()) { if (e.name !== '__tests__') walk(p); }
        else if (/\.tsx?$/.test(e.name) && /getSecretStore\(\)\??\.values\(|new SecretStore\(/.test(fs.readFileSync(p, 'utf8'))) hits.push(path.relative(root, p).split(path.sep).join('/'));
      }
    };
    walk(root);
    // The one place that makes it; `values` itself is private (TypeScript).
    expect(hits).toEqual(['main/pipe/handlers/botSecret.rpc.ts']);
  });
});

describe('secret grants', () => {
  const worktree = path.join(os.tmpdir(), 'wtask-x');
  let store: SecretStore;
  beforeEach(() => {
    store = new SecretStore({ file, crypto: fakeCrypto() });
    store.load();
    store.set('NPM_TOKEN', VALUE);
    setSecretGrantSource(() => store);
  });

  const me = { botId: 'bot-0000abcd', taskId: 'wtask-t-10000000' };
  const mint = () => {
    const r = mintSecretGrant({ ...me, ownerWorkspaceId: 'ws-1', cwd: worktree, names: ['NPM_TOKEN'], title: 'Publish it' });
    if (!r.ok) throw new Error(r.reason);
    return r.id;
  };
  const spawn = { strictBotWorker: true, fanoutTaskOf: 'ws-1', cwd: worktree, spawns: [me] };

  it('resolves once, for the bot worker launch it was minted for, and records the use', () => {
    const id = mint();
    expect(id).toMatch(/^sg-/);
    expect(resolveSecretGrant(id, spawn)).toEqual({ ok: true, env: { NPM_TOKEN: VALUE }, botId: 'bot-0000abcd', names: ['NPM_TOKEN'] });
    expect(resolveSecretGrant(id, spawn)).toMatchObject({ ok: false });
    expect(store.list()[0].lastUsed?.botId).toBe('bot-0000abcd');
  });

  it('Lock all voids what was minted before it, unlocked again since or not; its refusal leads to no key request', () => {
    const [first, second] = [mint(), mint()];
    store.lock(true);
    expect(resolveSecretGrant(first, spawn)).toMatchObject({ ok: false, reason: expect.stringMatching(/the owner locked all keys.*do not ask for a key with secret_request/) });
    store.lock(false);
    expect(resolveSecretGrant(second, spawn)).toMatchObject({ ok: false, reason: expect.stringMatching(/locked all keys while it was starting/) });
    expect(resolveSecretGrant(mint(), spawn).ok).toBe(true);
  });

  it('a rule changed after the mint refuses the launch, and a launch that failed is noted beside its use', () => {
    const lines = () => fs.readFileSync(path.join(dir, 'factory', 'secret-uses', 'uses.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const late = mint();
    store.setRule('NPM_TOKEN', { bots: ['bot-0000ffff'] });
    expect(resolveSecretGrant(late, spawn)).toMatchObject({ ok: false, reason: expect.stringMatching(/not for you to use yet: NPM_TOKEN.*lets the owner allow you/) });
    expect(secretNamesRefusal({ botId: me.botId, names: ['NPM_TOKEN'] })?.message).not.toMatch(/not stored/);
    store.setRule('NPM_TOKEN', { bots: null });
    const id = mint();
    expect(resolveSecretGrant(id, spawn).ok).toBe(true);
    revokeSecretGrant(id, true);
    const [used, failed] = lines();
    expect(used).toMatchObject({ purpose: 'worker', title: 'Publish it', taskId: me.taskId });
    expect(failed).toMatchObject({ id: used.id, outcome: 'launch_failed' });
  });

  it('refuses another workspace, folder, bot or task, a non-bot create, and is consumed by the failed look', () => {
    for (const wrong of [
      { ...spawn, fanoutTaskOf: 'ws-2' },
      { ...spawn, cwd: path.join(os.tmpdir(), 'elsewhere') },
      { ...spawn, strictBotWorker: false },
      { ...spawn, spawns: [{ ...me, botId: 'bot-0000ffff' }] },
      { ...spawn, spawns: [{ ...me, taskId: 'wtask-t-20000000' }] },
      { ...spawn, spawns: [] },
      { strictBotWorker: true, fanoutTaskOf: 'ws-1', cwd: worktree },
    ]) {
      const id = mint();
      expect(resolveSecretGrant(id, wrong).ok).toBe(false);
      expect(resolveSecretGrant(id, spawn).ok).toBe(false);
    }
    expect(resolveSecretGrant('sg-notminted0123456789', spawn).ok).toBe(false);
    expect(resolveSecretGrant(42, spawn).ok).toBe(false);
  });

  it('expires', () => {
    let now = 1_000;
    __resetSecretGrantsForTesting(() => now);
    const id = mint();
    now += 5 * 60_000;
    expect(resolveSecretGrant(id, spawn)).toMatchObject({ ok: false, reason: expect.stringMatching(/expired|unknown/) });
  });

  it('is not minted for a name that is not stored, and a fan-out naming one is refused', () => {
    expect(mintSecretGrant({ ...me, ownerWorkspaceId: 'ws-1', cwd: worktree, names: ['GH_TOKEN'] })).toMatchObject({ ok: false, reason: expect.stringMatching(/not stored: GH_TOKEN/) });
    expect(mintSecretGrant({ ...me, taskId: '', ownerWorkspaceId: 'ws-1', cwd: worktree, names: ['NPM_TOKEN'] })).toMatchObject({ ok: false });
    expect(secretNamesRefusal({ botId: me.botId, names: ['GH_TOKEN'] })?.message).toMatch(/not stored: GH_TOKEN/);
    expect(secretNamesRefusal({ botId: me.botId, names: ['NPM_TOKEN'] })).toBeNull();
    setSecretGrantSource(null);
    expect(secretNamesRefusal({ botId: me.botId, names: ['NPM_TOKEN'] })?.message).toMatch(/not running/);
  });

  it('the in-flight spawn mark carries main\'s bot and task for the fan-out launch only, until released', () => {
    const release = beginBotWorkerSpawn('ws-1', worktree, me);
    const create = { workspaceId: 'ws-task', cwd: worktree, fanoutTaskOf: 'ws-1' };
    expect(botWorkerForCreate(create, { isBotTaskWorkspace: () => false })).toEqual({ workspaceId: 'ws-task', strict: true, ownerWorkspaceId: 'ws-1', spawns: [me] });
    const id = mint();
    expect(secretEnvForCreate({ ...create, secretGrant: id }, botWorkerForCreate(create, { isBotTaskWorkspace: () => false }))).toEqual({ NPM_TOKEN: VALUE });
    release();
    expect(botWorkerForCreate(create, { isBotTaskWorkspace: () => false, dir })).toBeNull();
  });

  it('pty:create stage: no grant, no secrets; a bad grant fails the create', () => {
    expect(secretEnvForCreate({ cwd: worktree }, null)).toBeUndefined();
    expect(() => secretEnvForCreate({ secretGrant: 'sg-notminted0123456789', fanoutTaskOf: 'ws-1', cwd: worktree }, { strict: true })).toThrow(/PTY_CREATE/);
    const id = mint();
    expect(() => secretEnvForCreate({ secretGrant: id, fanoutTaskOf: 'ws-1', cwd: worktree }, null)).toThrow(/bot worker/);
    const ok = mint();
    expect(() => secretEnvForCreate({ secretGrant: mint(), fanoutTaskOf: 'ws-1', cwd: worktree }, { strict: true })).toThrow(/another bot or task/);
    expect(secretEnvForCreate({ secretGrant: ok, fanoutTaskOf: 'ws-1', cwd: worktree }, { strict: true, spawns: [me] })).toEqual({ NPM_TOKEN: VALUE });
  });
});
