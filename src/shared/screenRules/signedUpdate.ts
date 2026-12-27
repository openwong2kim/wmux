// The way a screen rules update gets in (Node side: main and the daemon).
//
//   main ──https──▶ <wmux dir>/screen-rules.json ──▶ main and the daemon
//
// Only main fetches, and it writes the file only once the update verified and
// is newer than the one it has. Each process that reads the file verifies it
// again, so the file is never trusted for having been written. Nothing is
// taken from anyone but a key in remote.ts; with none there, all of this does
// nothing. An update that is refused changes nothing: the rules in force
// stay, and those are the bundled ones unless an update was accepted before.
import { createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { worstRows } from './patternCost';
import { SCREEN_RULES_KEYS, SCREEN_RULES_URL } from './remote';
import { addedFlags, applyScreenRules, parseScreenRulesUpdate, screenRulesRevision, type ParsedScreenRulesUpdate, type ScreenRulesUpdate } from './update';

export const SCREEN_RULES_FILE_NAME = 'screen-rules.json';
/** A signed file larger than this is not read. */
export const SIGNED_MAX_BYTES = 256 * 1024;
/** In front of the signed text, so a signature made for anything else is never one of these. */
const SIGNED_CONTEXT = 'wmux screen rules v1\n';
/** How long all the slowest rows of one update may take together. */
export const COST_BUDGET_MS = 300;
/** How often a process looks whether the file changed. */
const FILE_POLL_MS = 30_000;
/** The first request after a start, and then how often. */
const FETCH_FIRST_MS = 5 * 60_000;
const FETCH_EVERY_MS = 6 * 60 * 60_000;
const FETCH_TIMEOUT_MS = 15_000;

/** The file: `payload` is the update's JSON text exactly as it was signed. */
export interface SignedScreenRules {
  key: string;
  /** Ed25519 over the context line and the payload's UTF-8 bytes, base64. */
  signature: string;
  payload: string;
}

/** The bytes a signature covers. */
export function signedBytes(payload: string): Buffer {
  return Buffer.from(SIGNED_CONTEXT + payload, 'utf8');
}

/** Whether the added patterns get through the slowest rows they can be given within the budget. A pattern that does not return is stopped. */
export function patternsAreFast(update: ScreenRulesUpdate, budgetMs = COST_BUDGET_MS): boolean {
  const rules = Object.entries(update.rules).map(([key, { add }]) => {
    const flags = addedFlags(key);
    return { pattern: add, flags, rows: worstRows(add, flags) };
  });
  try {
    // A regular expression cannot be interrupted from its own thread, except by the time limit on a script.
    vm.runInNewContext(
      'for (const { pattern, flags, rows } of JSON.parse(rules)) { const re = new RegExp(pattern, flags); for (const row of rows) re.test(row); }',
      { rules: JSON.stringify(rules) },
      { timeout: budgetMs },
    );
    return true;
  } catch {
    return false;
  }
}

/** Read a signed file's text: the signature first, and nothing in it is looked at before it holds. */
export function verifySignedScreenRules(text: string, keys: Readonly<Record<string, string>> = SCREEN_RULES_KEYS): ParsedScreenRulesUpdate {
  const refuse = (reason: string): ParsedScreenRulesUpdate => ({ ok: false, reason });
  if (Buffer.byteLength(text, 'utf8') > SIGNED_MAX_BYTES) return refuse('is too large');
  let signed: Partial<SignedScreenRules> | null;
  try {
    signed = JSON.parse(text) as Partial<SignedScreenRules> | null;
  } catch {
    return refuse('is not JSON');
  }
  if (typeof signed?.key !== 'string' || typeof signed.signature !== 'string' || typeof signed.payload !== 'string') return refuse('is not a signed update');
  if (!Object.hasOwn(keys, signed.key)) return refuse('is signed by an unknown key');
  let holds = false;
  try {
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: keys[signed.key] }, format: 'jwk' });
    holds = verify(null, signedBytes(signed.payload), key, Buffer.from(signed.signature, 'base64'));
  } catch { /* a malformed key or signature holds nothing */ }
  if (!holds) return refuse('has a signature that does not hold');
  let payload: unknown;
  try {
    payload = JSON.parse(signed.payload);
  } catch {
    return refuse('holds no JSON');
  }
  const parsed = parseScreenRulesUpdate(payload);
  if (parsed.ok && !patternsAreFast(parsed.update)) return refuse('has a pattern that is too slow');
  return parsed;
}

type Log = (level: 'info' | 'warn', message: string) => void;

export interface ScreenRulesOptions {
  /** The wmux data directory. */
  dir: string;
  log: Log;
  /** Tests pass their own; the app has remote.ts. */
  keys?: Readonly<Record<string, string>>;
}

/** The file's text, or null when there is none. Throws when there is one that cannot be read now. */
function readFile(file: string): string | null {
  try {
    if (fs.statSync(file).size > SIGNED_MAX_BYTES) return '';
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Put the file's update in force, if it verifies and is not older than the rules in force; no file: the bundled rules. One that cannot be read changes nothing. */
export function loadScreenRules({ dir, log, keys = SCREEN_RULES_KEYS }: ScreenRulesOptions): void {
  let text: string | null;
  try {
    text = readFile(path.join(dir, SCREEN_RULES_FILE_NAME));
  } catch (error) {
    log('warn', `[screen-rules] the update file cannot be read; keeping revision ${screenRulesRevision()}: ${String(error)}`);
    return;
  }
  if (text === null) {
    applyScreenRules(null);
    return;
  }
  const read = verifySignedScreenRules(text, keys);
  if (!read.ok) {
    log('warn', `[screen-rules] the update file ${read.reason}; keeping revision ${screenRulesRevision()}`);
    return;
  }
  if (read.update.revision < screenRulesRevision()) {
    log('info', `[screen-rules] update ${read.update.revision} is older than revision ${screenRulesRevision()} in force`);
    return;
  }
  log('info', `[screen-rules] revision ${applyScreenRules(read.update)} in force`);
}

/** Load the file now and again whenever it changes. With no key to verify one, nothing is read. Returns the stop. */
export function followScreenRules(options: ScreenRulesOptions): () => void {
  if (!Object.keys(options.keys ?? SCREEN_RULES_KEYS).length) return () => undefined;
  const file = path.join(options.dir, SCREEN_RULES_FILE_NAME);
  const load = (): void => loadScreenRules(options);
  load();
  fs.watchFile(file, { interval: FILE_POLL_MS, persistent: false }, load);
  return () => fs.unwatchFile(file, load);
}

export interface FetchScreenRulesOptions extends ScreenRulesOptions {
  url: string;
  fetch: (url: string, init: { redirect: 'error'; signal: AbortSignal; cache: 'no-store' }) => Promise<Pick<Response, 'ok' | 'status' | 'body'>>;
}

/** Ask for the update once, and keep it when it verifies and is newer than the one on disk and the bundled rules. */
export async function fetchScreenRules(options: FetchScreenRulesOptions): Promise<'kept' | 'current' | 'refused' | 'failed'> {
  const { dir, log, url, keys = SCREEN_RULES_KEYS } = options;
  if (!url.startsWith('https://')) return 'refused';
  let text: string;
  try {
    const response = await options.fetch(url, { redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), cache: 'no-store' });
    if (!response.ok || !response.body) return 'failed';
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > SIGNED_MAX_BYTES) return 'refused';
      chunks.push(chunk);
    }
    text = Buffer.concat(chunks).toString('utf8');
  } catch {
    return 'failed';
  }
  const read = verifySignedScreenRules(text, keys);
  if (!read.ok) {
    log('warn', `[screen-rules] the fetched update ${read.reason}`);
    return 'refused';
  }
  const file = path.join(dir, SCREEN_RULES_FILE_NAME);
  let onDisk: string | null;
  try {
    onDisk = readFile(file);
  } catch (error) {
    // It may be newer than this one.
    log('warn', `[screen-rules] the update file cannot be read: ${String(error)}`);
    return 'failed';
  }
  const held = onDisk === null ? null : verifySignedScreenRules(onDisk, keys);
  // Never back to an older one, whoever serves it: a signed update stays signed for good.
  if (read.update.revision <= Math.max(screenRulesRevision(), held?.ok ? held.update.revision : 0)) return 'current';
  const next = `${file}.${process.pid}.tmp`;
  try {
    await fs.promises.writeFile(next, text, { mode: 0o600 });
    await fs.promises.rename(next, file);
  } catch (error) {
    log('warn', `[screen-rules] could not save the update: ${String(error)}`);
    await fs.promises.rm(next, { force: true }).catch(() => undefined);
    return 'failed';
  }
  return 'kept';
}

/** Main: ask for updates while the app runs. With no address or no key, nothing is ever asked. Returns the stop. */
export function startScreenRulesFetch(options: Omit<FetchScreenRulesOptions, 'url'> & { url?: string | null }): () => void {
  const url = options.url === undefined ? SCREEN_RULES_URL : options.url;
  if (!url || !Object.keys(options.keys ?? SCREEN_RULES_KEYS).length) return () => undefined;
  const run = (): void => { void fetchScreenRules({ ...options, url }).then((result) => { if (result === 'kept') loadScreenRules(options); }); };
  const first = setTimeout(run, FETCH_FIRST_MS);
  const every = setInterval(run, FETCH_EVERY_MS);
  first.unref?.();
  every.unref?.();
  return () => { clearTimeout(first); clearInterval(every); };
}
