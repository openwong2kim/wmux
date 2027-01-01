import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PUSH_RELAY_FILE, RelaySettings, relayFromEnv } from '../RelaySettings';

const MINE = 'https://mine.example';
const SECRET = 'my-own-secret';
const ENV = { WMUX_PUSH_RELAY_URL: 'https://env.example', WMUX_PUSH_RELAY_SECRET: 'env-secret' };
const FROM_ENV = { relayUrl: 'https://env.example', relaySecret: 'env-secret' };

let dir: string;
const file = (): string => path.join(dir, PUSH_RELAY_FILE);
const open = (env: NodeJS.ProcessEnv = {}, over: Partial<ConstructorParameters<typeof RelaySettings>[0]> = {}): RelaySettings =>
  new RelaySettings({ dir, env, scheduleHarden: () => undefined, ...over });

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-relay-settings-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('RelaySettings — what decides', () => {
  it('★ the switch, then the relay in Settings, then the environment, then off', () => {
    const settings = open(ENV);
    expect(settings.current()).toEqual(FROM_ENV);
    expect(settings.view()).toEqual({ off: null, source: 'environment', relayUrl: 'https://env.example', on: true, killSwitch: false });

    expect(settings.save(MINE, SECRET)).toBeNull();
    expect(settings.current()).toEqual({ relayUrl: MINE, relaySecret: SECRET });
    expect(settings.view()).toEqual({ off: null, source: 'settings', relayUrl: MINE, on: true, killSwitch: false });

    expect(settings.setOn(false)).toBeNull();
    expect(settings.current()).toBeNull();
    expect(settings.view()).toEqual({ off: 'switched-off', source: 'settings', relayUrl: MINE, on: false, killSwitch: false });

    // What was off stays off.
    expect(settings.remove()).toBeNull();
    expect(settings.current()).toBeNull();
    expect(settings.view()).toEqual({ off: 'switched-off', source: 'environment', relayUrl: 'https://env.example', on: false, killSwitch: false });
    expect(settings.setOn(true)).toBeNull();
    expect(settings.current()).toEqual(FROM_ENV);

    const none = open({});
    expect(none.current()).toBeNull();
    expect(none.view()).toEqual({ off: 'no-relay', source: null, relayUrl: null, on: true, killSwitch: false });
  });

  it('the switch turns the environment\'s relay off too, and keeps it off after a restart', () => {
    expect(open(ENV).setOn(false)).toBeNull();
    const again = open(ENV);
    expect(again.current()).toBeNull();
    expect(again.view()).toMatchObject({ off: 'switched-off', source: 'environment' });
    expect(again.setOn(true)).toBeNull();
    expect(again.current()).toEqual(FROM_ENV);
  });

  it('WMUX_PUSH=0 is said beside the rest, and hides none of it', () => {
    expect(open({ ...ENV, WMUX_PUSH: '0' }).view()).toMatchObject({ killSwitch: true, off: null, source: 'environment' });
    fs.writeFileSync(file(), '{');
    expect(open({ WMUX_PUSH: '0' }).view()).toMatchObject({ killSwitch: true, off: 'unreadable' });
  });

  it('survives a restart', () => {
    open().save(MINE, SECRET);
    expect(open().current()).toEqual({ relayUrl: MINE, relaySecret: SECRET });
  });
});

describe('RelaySettings — a file that cannot be read', () => {
  it('★ is off, and never falls through to the environment', () => {
    for (const text of [
      '', '{', 'null', '[]', '{"v":2,"on":true}', '{"v":1}', '{"v":1,"on":"true"}',
      `{"v":1,"on":true,"relayUrl":"${MINE}"}`, '{"v":1,"on":true,"relaySecret":"s"}',
      '{"v":1,"on":true,"relayUrl":"http://mine.example","relaySecret":"s"}',
      `{"v":1,"on":true,"relayUrl":"${MINE}","relaySecret":"two\\nlines"}`,
    ]) {
      fs.writeFileSync(file(), text);
      const log = vi.fn();
      const settings = open(ENV, { log });
      expect(settings.current(), text).toBeNull();
      expect(settings.view(), text).toEqual({ off: 'unreadable', source: null, relayUrl: null, on: false, killSwitch: false });
      expect(settings.setOn(true), text).toBe('unreadable');
      expect(settings.current(), text).toBeNull();
      expect(log, text).toHaveBeenCalledExactlyOnceWith('warn', `[push] off: ${PUSH_RELAY_FILE} cannot be read`);
    }
  });

  it('a folder in its place is no missing file', () => {
    fs.mkdirSync(file());
    expect(open(ENV).current()).toBeNull();
  });

  it('is read again until it can be', () => {
    fs.writeFileSync(file(), '');
    const settings = open();
    expect(settings.current()).toBeNull();
    fs.writeFileSync(file(), JSON.stringify({ v: 1, on: true, relayUrl: MINE, relaySecret: SECRET }));
    expect(settings.current()).toEqual({ relayUrl: MINE, relaySecret: SECRET });
  });

  it('a relay entered anew, or removed, puts it right', () => {
    fs.writeFileSync(file(), '{');
    const settings = open(ENV);
    expect(settings.save(MINE, undefined)).toBe('secret-needed');
    expect(settings.save(MINE, SECRET)).toBeNull();
    expect(settings.current()).toEqual({ relayUrl: MINE, relaySecret: SECRET });
    fs.writeFileSync(file(), '{');
    expect(open(ENV).remove()).toBeNull();
    // The switch could not be read, so push does not start by itself.
    expect(open(ENV).view()).toMatchObject({ off: 'switched-off', source: 'environment' });
  });
});

describe('RelaySettings — the secret and its address', () => {
  it('★ another address needs the secret again', () => {
    const settings = open();
    expect(settings.save(MINE, undefined)).toBe('secret-needed');
    settings.save(MINE, SECRET);
    for (const other of ['https://other.example', `${MINE}:8443`, `${MINE}/relay`, 'https://mine.example.org']) {
      expect(settings.save(other, undefined), other).toBe('secret-needed');
      expect(settings.current()).toEqual({ relayUrl: MINE, relaySecret: SECRET });
    }
  });

  it('★ the environment\'s secret is not taken for a relay in Settings, even at its address', () => {
    expect(open(ENV).save(ENV.WMUX_PUSH_RELAY_URL, undefined)).toBe('secret-needed');
  });

  it('the same address in another spelling keeps it', () => {
    const settings = open();
    settings.save(MINE, SECRET);
    for (const same of [`${MINE}/`, ' HTTPS://Mine.Example ', `${MINE}:443`]) expect(settings.save(same, undefined), same).toBeNull();
    expect(settings.current()).toEqual({ relayUrl: MINE, relaySecret: SECRET });
  });

  it('★ refuses an address no secret may be sent to', () => {
    const settings = open();
    for (const bad of [
      undefined, 7, '', 'mine.example', 'http://mine.example', 'ftp://localhost', 'http://localhost.example', 'http://127.0.0.1.example',
      'http://[::ffff:192.0.2.1]', 'https://user:pass@mine.example', 'https://mine.example/?token=x', 'https://mine.example/#x', `https://mine.example/${'a'.repeat(2048)}`,
    ]) expect(settings.save(bad, SECRET), String(bad).slice(0, 60)).toBe('bad-address');
    for (const good of ['http://localhost:8787', 'http://127.0.0.1:8787', 'http://[::1]:8787']) expect(settings.save(good, SECRET), good).toBeNull();
  });

  it('refuses a secret that is no single word, and trims what was pasted around it', () => {
    const settings = open();
    for (const bad of ['', '  ', 'two words', 'two\nlines', 'é', null, 7, 'x'.repeat(513)]) expect(settings.save(MINE, bad)).toBe('bad-secret');
    expect(settings.save(MINE, `${SECRET}\n`)).toBeNull();
    expect(settings.current()?.relaySecret).toBe(SECRET);
  });

  it.skipIf(process.platform === 'win32')('is readable by this user only, also where it was not', () => {
    fs.writeFileSync(file(), '{"v":1,"on":true}', { mode: 0o644 });
    open().save(MINE, SECRET);
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
  });

  it('a removed relay leaves no secret in the folder', () => {
    const settings = open();
    settings.save(MINE, SECRET);
    settings.remove();
    for (const name of fs.readdirSync(dir)) expect(fs.readFileSync(path.join(dir, name), 'utf8')).not.toContain(SECRET);
  });

  it('an address too long once encoded is refused, not lost at the next start', () => {
    expect(open().save(`${MINE}/${'가'.repeat(400)}`, SECRET)).toBe('bad-address');
  });

  it.skipIf(process.platform === 'win32')('★ a write that fails leaves the saved relay on disk', () => {
    const settings = open();
    settings.save(MINE, SECRET);
    fs.mkdirSync(`${file()}.bak-new`); // where the new file is written first
    expect(settings.save('https://other.example', 'other-secret')).toBe('not-saved');
    expect(open().current()).toEqual({ relayUrl: MINE, relaySecret: SECRET });
  });

  it('a write that fails changes nothing, and its message is not logged', () => {
    const log = vi.fn();
    let broken = false;
    const settings = open({}, {
      log,
      write: (p, text) => {
        if (broken) throw Object.assign(new Error(`could not write ${text}`), { code: 'ENOSPC' });
        fs.writeFileSync(p, text);
      },
    });
    settings.save(MINE, SECRET);
    broken = true;
    expect(settings.save('https://other.example', 'other-secret')).toBe('not-saved');
    expect(settings.setOn(false)).toBe('not-saved');
    expect(settings.current()).toEqual({ relayUrl: MINE, relaySecret: SECRET });
    expect(log.mock.calls).toEqual([1, 2].map(() => ['warn', `[push] ${PUSH_RELAY_FILE} not written (ENOSPC)`]));
  });
});

describe('the environment\'s relay', () => {
  it('★ takes both variables', () => {
    const { WMUX_PUSH_RELAY_URL: url } = ENV;
    expect(relayFromEnv(ENV)).toEqual(FROM_ENV);
    for (const env of [{}, { WMUX_PUSH_RELAY_URL: url }, { WMUX_PUSH_RELAY_URL: url, WMUX_PUSH_RELAY_SECRET: '' }, { WMUX_PUSH_RELAY_SECRET: 's' }]) {
      expect(relayFromEnv(env)).toBeNull();
    }
  });

  it('an unsafe address is off, and said once without the address or the secret', () => {
    const log = vi.fn();
    const settings = open({ WMUX_PUSH_RELAY_URL: 'http://relay.example/private?token=hidden', WMUX_PUSH_RELAY_SECRET: 'sensitive-secret' }, { log });
    expect(settings.current()).toBeNull();
    expect(settings.view()).toMatchObject({ off: 'no-relay', relayUrl: null });
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/relay\.example|hidden|sensitive-secret/);
  });
});
