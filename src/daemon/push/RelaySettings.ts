// Which push relay the daemon sends through: the person's own, entered in
// Settings, or else the one the environment names.
//
// The daemon keeps the setting, since it sends with the app closed. The
// address, its secret and the switch are one file, so a secret is never read
// beside an address it was not entered for.

import fs from 'node:fs';
import path from 'node:path';
import { scheduleTokenFileReHarden, secureWriteTokenFile } from '../../shared/security';
import type { PushRelayChange, PushRelayStatus } from '../../shared/pushRelay';

export const PUSH_RELAY_FILE = 'push-relay.json';

/** A relay and the secret that was entered for it. */
export interface RelayAddress {
  relayUrl: string;
  /** Absent = none is sent. */
  relaySecret?: string;
}

interface Setting {
  on: boolean;
  relay: Required<RelayAddress> | null;
}

const ADDRESS_MAX = 2048;
/** It goes into a header: one line of printable ASCII. */
const SECRET_RE = /^[\x21-\x7e]{1,512}$/;

/**
 * One spelling per address, or null for one no secret may be sent to. Plain
 * HTTP is only permitted for local relay development.
 */
function cleanAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return null;
  // Nothing that could itself be a secret: the address is shown in Settings.
  if (url.username || url.password || url.search || url.hash) return null;
  const address = `${url.origin}${url.pathname}`.replace(/\/+$/, '');
  return address.length > ADDRESS_MAX ? null : address;
}

/**
 * The relay the environment names. The two variables are one bundle: with only
 * one of them set, push is off.
 */
export function relayFromEnv(env: NodeJS.ProcessEnv): RelayAddress | null {
  const relayUrl = cleanAddress(env.WMUX_PUSH_RELAY_URL);
  const relaySecret = env.WMUX_PUSH_RELAY_SECRET;
  return relayUrl && relaySecret ? { relayUrl, relaySecret } : null;
}

export interface RelaySettingsOptions {
  /** The wmux data folder. */
  dir: string;
  env: NodeJS.ProcessEnv;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** Test seams. */
  write?: (filePath: string, text: string) => void;
  scheduleHarden?: (filePath: string) => void;
}

export class RelaySettings {
  private readonly filePath: string;
  private readonly opts: RelaySettingsOptions;
  /** Null while the file cannot be read: push is off then, whatever the environment says. */
  private setting: Setting | null = null;
  private saidUnreadable = false;

  constructor(opts: RelaySettingsOptions) {
    this.opts = opts;
    this.filePath = path.join(opts.dir, PUSH_RELAY_FILE);
    if (opts.env.WMUX_PUSH_RELAY_URL && opts.env.WMUX_PUSH_RELAY_SECRET && !relayFromEnv(opts.env)) {
      opts.log?.('warn', '[push] WMUX_PUSH_RELAY_URL is not used: it must be a plain HTTPS address, or HTTP on this computer');
    }
    if (this.load()?.relay) (opts.scheduleHarden ?? scheduleTokenFileReHarden)(this.filePath);
  }

  /** The relay to send through now, or null. Asked for each send, so a change needs no restart. */
  current(): RelayAddress | null {
    const setting = this.load();
    if (!setting?.on) return null;
    return setting.relay ?? relayFromEnv(this.opts.env);
  }

  /** What Settings may show. Never the secret. */
  view(): PushRelayStatus {
    const setting = this.load();
    const relay = setting ? setting.relay ?? relayFromEnv(this.opts.env) : null;
    return {
      off: this.opts.env.WMUX_PUSH === '0' ? 'kill-switch'
        : !setting ? 'unreadable'
          : !relay ? 'no-relay'
            : !setting.on ? 'switched-off' : null,
      source: !relay ? null : setting?.relay ? 'settings' : 'environment',
      relayUrl: relay?.relayUrl ?? null,
      on: setting?.on ?? false,
    };
  }

  /** Save a relay and turn push on. Without a secret, the saved one stays if the address does. */
  save(address: unknown, secret: unknown): SettingChange {
    const relayUrl = cleanAddress(address);
    if (!relayUrl) return 'bad-address';
    const saved = this.load()?.relay;
    let relaySecret: string;
    if (secret === undefined) {
      if (saved?.relayUrl !== relayUrl) return 'secret-needed';
      relaySecret = saved.relaySecret;
    } else {
      relaySecret = typeof secret === 'string' ? secret.trim() : '';
      if (!SECRET_RE.test(relaySecret)) return 'bad-secret';
    }
    return this.store({ on: true, relay: { relayUrl, relaySecret } });
  }

  setOn(on: boolean): SettingChange {
    const setting = this.load();
    return setting ? this.store({ ...setting, on }) : 'unreadable';
  }

  /** Forget the relay and its secret. What was off stays off: removing one must not start the environment's. */
  remove(): SettingChange {
    return this.store({ on: this.load()?.on ?? false, relay: null });
  }

  private store(next: Setting): SettingChange {
    try {
      const text = JSON.stringify({ v: 1, on: next.on, ...(next.relay ?? {}) });
      (this.opts.write ?? replaceFile)(this.filePath, text);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      this.opts.log?.('warn', `[push] ${PUSH_RELAY_FILE} not written${code ? ` (${code})` : ''}`);
      return 'not-saved';
    }
    this.setting = next;
    this.saidUnreadable = false;
    return null;
  }

  /** The setting, read until it could be read once: this daemon is its only writer. */
  private load(): Setting | null {
    if (this.setting) return this.setting;
    try {
      this.setting = parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch (err) {
      // Only a missing file means that nothing was set.
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') this.setting = { on: true, relay: null };
    }
    if (!this.setting && !this.saidUnreadable) {
      this.opts.log?.('warn', `[push] off: ${PUSH_RELAY_FILE} cannot be read`);
      this.saidUnreadable = true;
    }
    return this.setting;
  }
}

/**
 * Whole or not at all: a full disk must not cost the saved relay. On Windows
 * `secureWriteTokenFile` swaps the file by itself. The `.bak` name keeps a
 * leftover out of a fenced worker's reach (workerFenceDataDirSecrets).
 */
function replaceFile(filePath: string, text: string): void {
  if (process.platform === 'win32') return secureWriteTokenFile(filePath, text);
  const next = `${filePath}.bak-new`;
  try {
    secureWriteTokenFile(next, text);
    fs.renameSync(next, filePath);
  } catch (err) {
    fs.rmSync(next, { force: true });
    throw err;
  }
}

/** Why a change was refused, or null when it is done. */
export type SettingChange = Extract<PushRelayChange, { ok: false }>['reason'] | null;

function parse(text: string): Setting | null {
  const raw = JSON.parse(text) as Record<string, unknown> | null;
  if (raw?.['v'] !== 1 || typeof raw['on'] !== 'boolean') return null;
  const { on, relayUrl, relaySecret } = raw as { on: boolean; relayUrl?: unknown; relaySecret?: unknown };
  if (relayUrl === undefined && relaySecret === undefined) return { on, relay: null };
  if (typeof relayUrl !== 'string' || cleanAddress(relayUrl) !== relayUrl) return null;
  if (typeof relaySecret !== 'string' || !SECRET_RE.test(relaySecret)) return null;
  return { on, relay: { relayUrl, relaySecret } };
}
