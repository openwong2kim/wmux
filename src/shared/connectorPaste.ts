// Adapted from stablyai/orca@99b483726 (src/shared/bot-tool-paste.ts,
// src/shared/mcp/mcp-add-command-paste.ts, src/shared/mcp/agent-mcp-config-entry.ts,
// src/shared/bot-tools.ts [botToolNameFrom],
// src/shared/source-control/ai/generation/commit-message-prompt.ts [tokenizeCustomCommandTemplate],
// src/shared/shell/launch/command-environment.ts [extractLeadingEnvAssignments]), MIT,
// Copyright (c) 2026 Lovecast Inc. See THIRD_PARTY_NOTICES.md.
//
// ─── Paste-to-add for bot connections ──────────────────────────────────────
//
// Reads what the owner pastes into the connection dialog (an `mcpServers`
// JSON block or one entry of it, `claude mcp add` / `claude mcp add-json` /
// `codex mcp add` lines, a URL, or a start command) into connection drafts
// for the dialog to show. Pure: nothing is saved here, and main checks every
// field again on save (botConnector.ts parseConnectorShape, connector.rpc.ts).
//
// Values the paste holds for keys go to `keyValues`, under key names, never
// into the draft. A refusal names a field, a variable, a header, an entry or
// an argument number, never a value or a slice of the paste.

import {
  CONNECTOR_LIMITS,
  CONNECTOR_NAME_RE,
  commandRefusal,
  isConnectorUrl,
  isCredentialHeader,
  isRefusedConnectorEnvKey,
  isReservedConnectorName,
  parseConnectorShape,
  type ConnectorDraft,
  type ConnectorSecret,
} from './botConnector';
import { isBotSecretName } from './botSecret';
import { isCredentialEnvKey } from './envFilter';
import { secretValueKind } from './secretGuard';

export type ConnectorPasteRefusalCode =
  | 'empty'
  | 'badJson'
  | 'none'
  | 'badCommand'
  | 'variable'
  | 'badAddCommand'
  | 'unsupported'
  | 'unsupportedKey'
  | 'badEntry'
  | 'command'
  | 'badUrl'
  | 'urlValue'
  | 'argValue'
  | 'envValue'
  | 'envRefused'
  | 'keyName'
  | 'headerValue'
  | 'invalid';

/** Why a paste (or one entry of it) was not read. `subject` is a name the
 *  paste gave (an entry, variable, header or key name) or an argument
 *  number; never a value. */
export interface ConnectorPasteRefusal {
  code: ConnectorPasteRefusalCode;
  subject?: string;
}

export interface PastedConnector {
  /** Off, no tools picked and no bots: the dialog's review fills those in. */
  draft: ConnectorDraft;
  /** Values for the draft's keys that the paste held, by key name. A key
   *  the paste names with a placeholder has no value here. */
  keyValues: Record<string, string>;
}

export type ConnectorPasteResult =
  | { ok: true; servers: PastedConnector[]; skipped: Array<{ name: string; refusal: ConnectorPasteRefusal }> }
  | { ok: false; refusal: ConnectorPasteRefusal };

const MESSAGES: Record<ConnectorPasteRefusalCode, string> = {
  empty: 'Paste a server config, an mcp add line, a URL or a start command.',
  badJson: 'Check the pasted JSON: it does not parse. Comments and trailing commas are not supported.',
  none: 'No server found that wmux can add.',
  badCommand: 'Use one start command per line with balanced quotes. Shell expressions are not supported.',
  variable: 'Put the values themselves in the command: wmux does not fill in $VARIABLES.',
  badAddCommand: 'Check the mcp add command: it needs a name and a URL or a command.',
  unsupported: 'wmux cannot add this server as written: it uses its own OAuth client or a token read from the environment.',
  unsupportedKey: 'The server uses {subject}, which wmux cannot carry.',
  badEntry: 'The entry {subject} is not a server wmux can read.',
  command: 'The command cannot be used: use a program name or an absolute path, with no shell syntax.',
  badUrl: 'The URL must be https (or http to this computer), with no user name, password or #fragment.',
  urlValue: 'The URL holds a key or a placeholder. Send keys in a header instead.',
  argValue: 'Argument {subject} holds a key or a placeholder. Pass keys in a variable instead.',
  envValue: '{subject} holds a key or a placeholder, but its name is not a key name.',
  envRefused: '{subject} may not be set by a connection.',
  keyName: '{subject} cannot be stored as a key.',
  headerValue: 'The header {subject} holds a key or a placeholder, but it is not a credential header.',
  invalid: 'The pasted server has a {subject} value a connection cannot hold.',
};

/** The English words for a refusal (the dialog uses its own locale). */
export function connectorPasteMessage(r: ConnectorPasteRefusal): string {
  if (r.code === 'badEntry' && !r.subject) return 'The pasted entry is not a server wmux can read.';
  return MESSAGES[r.code].replace('{subject}', r.subject ?? '');
}

class PasteRefusal extends Error {
  constructor(readonly refusal: ConnectorPasteRefusal) {
    super(refusal.code);
  }
}

function refuse(code: ConnectorPasteRefusalCode, subject?: string): never {
  throw new PasteRefusal(subject === undefined ? { code } : { code, subject });
}

// ── Tokenizing a command line ─────────────────────────────────────────────

interface Tokenized {
  tokens: string[];
  /** Operators, comments, expansions or escapes a shell would read
   *  differently from this tokenizer. */
  diverges: boolean;
}

/** POSIX-style quotes and escapes only; never expands anything. `literal`
 *  keeps Windows path separators. Null on an unclosed quote. */
function tokenize(line: string, backslashEscapes: boolean): Tokenized | null {
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let diverges = false;
  let quote: '"' | "'" | null = null;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (quote) {
      if (backslashEscapes && ch === '\\' && quote === '"' && i + 1 < line.length) {
        diverges ||= !'$`"\\'.includes(line[i + 1]);
        current += line[i + 1];
        i += 2;
        continue;
      }
      diverges ||= quote === '"' && (ch === '`' || (ch === '$' && '({'.includes(line[i + 1] ?? '\0')));
      if (ch === quote) {
        quote = null;
        i++;
        inToken = true;
        continue;
      }
      current += ch;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      i++;
      continue;
    }
    if (backslashEscapes && ch === '\\' && i + 1 < line.length) {
      diverges ||= line[i + 1] === '\n';
      current += line[i + 1];
      inToken = true;
      i += 2;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      i++;
      continue;
    }
    diverges ||= backslashEscapes && ch === '\\' && i + 1 >= line.length;
    diverges ||= ';&|<>`'.includes(ch) || (ch === '#' && !inToken) || (ch === '$' && '({\'"'.includes(line[i + 1] ?? '\0'));
    // Pathname and tilde expansion: the shell would rewrite the word.
    diverges ||= '*?['.includes(ch) || (ch === '~' && !inToken);
    current += ch;
    inToken = true;
    i++;
  }
  if (quote) return null;
  if (inToken) tokens.push(current);
  return { tokens, diverges };
}

/** A `$NAME` the shell would fill in: outside single quotes, respecting
 *  double quotes and escapes. */
function expandsVariable(line: string, backslashEscapes: boolean): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (backslashEscapes && ch === '\\' && i + 1 < line.length && (quote === null || '$`"\\'.includes(line[i + 1]))) {
      i += 1;
      continue;
    }
    if (ch === '$' && /[A-Za-z_0-9@*#?$!-]/.test(line[i + 1] ?? '')) return true;
    if (quote === '"') {
      if (ch === '"') quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    }
  }
  return false;
}

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const HEADER_LINE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+:/;
const URL_LIKE = /^https?:\/\//i;

function leadingEnv(tokens: readonly string[]): { env: Record<string, string>; rest: string[] } {
  const env: Record<string, string> = {};
  let index = 0;
  for (const token of tokens) {
    if (!ENV_ASSIGNMENT.test(token)) break;
    const eq = token.indexOf('=');
    env[token.slice(0, eq)] = token.slice(eq + 1);
    index++;
  }
  return { env, rest: tokens.slice(index) };
}

// ── One server as the agents' configs spell it ────────────────────────────

type Fields =
  | { kind: 'stdio'; command: string; args: string[]; env: Record<string, string> }
  | { kind: 'remote'; transport: 'http' | 'sse'; url: string; headers: Record<string, string> };

interface RawServer {
  /** The entry's key, as the paste wrote it ('' when it gave none). */
  configName: string;
  fields: Fields;
  /** One entry of a JSON block: refused alone, the others are kept. */
  fromBlock?: boolean;
}

function record(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function stringMap(v: unknown): Record<string, string> | null {
  if (v === undefined) return {};
  const r = record(v);
  if (!r) return null;
  const out: Record<string, string> = {};
  for (const [k, item] of Object.entries(r)) {
    if (typeof item !== 'string') return null;
    out[k] = item;
  }
  return out;
}

function stringList(v: unknown): string[] | null {
  if (v === undefined) return [];
  return Array.isArray(v) && v.every((s) => typeof s === 'string') ? [...v] : null;
}

// Keys read into a connection, and keys that change nothing about what the
// server does. Anything else (tool filters, OAuth clients, working folders,
// token files) changes the server, so the entry is refused rather than
// carried without it.
const READ_KEYS = new Set(['command', 'args', 'env', 'url', 'httpUrl', 'serverUrl', 'headers']);
const HARMLESS_KEYS = new Set(['type', 'transport', 'enabled', 'disabled', 'timeout', 'description']);

/** The fields of one `mcpServers` entry. Throws a refusal naming `name`. */
function entryFields(name: string, raw: unknown): Fields {
  const entry = record(raw);
  if (!entry) return refuse('badEntry', name || undefined);
  for (const [key, value] of Object.entries(entry)) {
    if (READ_KEYS.has(key) || HARMLESS_KEYS.has(key)) continue;
    // Copilot writes `tools: ["*"]` for every tool.
    if (key === 'tools' && Array.isArray(value) && value.length === 1 && value[0] === '*') continue;
    refuse('unsupportedKey', key);
  }
  const type = entry.type ?? entry.transport;
  if (typeof entry.command === 'string') {
    // `local` is Copilot's name for stdio.
    if (type !== undefined && type !== 'stdio' && type !== 'local') refuse('badEntry', name || undefined);
    const args = stringList(entry.args);
    const env = stringMap(entry.env);
    if (!args || !env) return refuse('badEntry', name || undefined);
    return { kind: 'stdio', command: entry.command, args, env };
  }
  let transport: 'http' | 'sse';
  if (type === undefined || type === 'http' || type === 'streamable-http' || type === 'streamableHttp') transport = 'http';
  else if (type === 'sse') transport = 'sse';
  else return refuse('badEntry', name || undefined);
  // Untyped `httpUrl` is Gemini's streamable HTTP and wins over `url`; a
  // typed entry that has both would connect to `url`, so it is refused.
  let url: unknown;
  if (entry.httpUrl !== undefined) {
    if (type !== undefined && (entry.url ?? entry.serverUrl) !== undefined) refuse('badEntry', name || undefined);
    if (transport === 'sse') refuse('badEntry', name || undefined);
    url = entry.httpUrl;
  } else {
    url = entry.url ?? entry.serverUrl;
  }
  const headers = stringMap(entry.headers);
  if (typeof url !== 'string' || !headers) return refuse('badEntry', name || undefined);
  return { kind: 'remote', transport, url, headers };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return refuse('badJson');
  }
}

/** The servers a JSON paste names: a block (`mcpServers` or `servers`), a
 *  bare entry, a map of entries, or one copied `"name": {…}` fragment. */
function jsonServers(text: string, skipped: Array<{ name: string; refusal: ConnectorPasteRefusal }>): RawServer[] {
  const root = record(parseJson(text.startsWith('"') ? `{${text}}` : text));
  if (!root) return refuse('badJson');
  const read = (entries: Record<string, unknown>): RawServer[] => Object.entries(entries).flatMap(([name, raw]) => {
    try {
      return [{ configName: name, fields: entryFields(name, raw), fromBlock: true }];
    } catch (e) {
      if (!(e instanceof PasteRefusal)) throw e;
      skipped.push({ name, refusal: e.refusal });
      return [];
    }
  });
  const block = root.mcpServers ?? root.servers;
  if (block !== undefined) {
    const entries = record(block);
    return entries ? read(entries) : refuse('badJson');
  }
  if (typeof root.command === 'string' || typeof root.url === 'string' || typeof root.httpUrl === 'string' || typeof root.serverUrl === 'string') {
    return [{ configName: '', fields: entryFields('', root) }];
  }
  return read(root);
}

// ── `mcp add` lines ───────────────────────────────────────────────────────

function splitLongFlag(token: string): [string, string | undefined] {
  if (!token.startsWith('--')) return [token, undefined];
  const eq = token.indexOf('=');
  return eq === -1 ? [token, undefined] : [token.slice(0, eq), token.slice(eq + 1)];
}

function requiredValue(tokens: readonly string[], index: number, inline: string | undefined): string {
  const value = inline ?? tokens[index + 1];
  if (value === undefined || value === '') refuse('badAddCommand');
  return value;
}

// A pre-registered OAuth client of the agent's own.
const isOAuthClientFlag = (flag: string): boolean => flag === '--client-id' || flag === '--client-secret' || flag === '--callback-port';

function assignment(token: string | undefined): [string, string] {
  if (token === undefined || !ENV_ASSIGNMENT.test(token)) refuse('badAddCommand');
  const at = token.indexOf('=');
  return [token.slice(0, at), token.slice(at + 1)];
}

function headerPair(token: string | undefined): [string, string] {
  if (token === undefined || !HEADER_LINE.test(token)) refuse('badAddCommand');
  const at = token.indexOf(':');
  return [token.slice(0, at), token.slice(at + 1).trim()];
}

function named(name: string | undefined, raw: Record<string, unknown>): RawServer {
  if (name === undefined) refuse('badAddCommand');
  return { configName: name, fields: entryFields(name, raw) };
}

// Claude's -e and -H take every value up to the next flag, so the command
// follows `--`.
function claudeAdd(tokens: readonly string[]): RawServer {
  const positional: string[] = [];
  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  let transport: string | undefined;
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === '--') {
      positional.push(...tokens.slice(index + 1));
      break;
    }
    // Once a command is named, later words are its own arguments; a URL
    // takes none.
    const remoteTarget = transport === undefined ? URL_LIKE.test(positional[1] ?? '') : transport !== 'stdio';
    if ((positional.length >= 2 && !remoteTarget) || !token.startsWith('-')) {
      positional.push(token);
      index += 1;
      continue;
    }
    const [flag, inline] = splitLongFlag(token);
    const value = (): string => {
      const next = requiredValue(tokens, index, inline);
      index += inline === undefined ? 2 : 1;
      return next;
    };
    const values = (matches: (word: string) => boolean): string[] => {
      const first = requiredValue(tokens, index, inline);
      index += inline === undefined ? 2 : 1;
      if (inline !== undefined) return [first];
      const taken = [first];
      while (index < tokens.length && matches(tokens[index])) {
        taken.push(tokens[index]);
        index += 1;
      }
      return taken;
    };
    switch (flag) {
      case '-t':
      case '--transport':
        transport = value();
        break;
      case '-s':
      case '--scope':
        value();
        break;
      case '-e':
      case '--env':
        for (const word of values((next) => ENV_ASSIGNMENT.test(next))) {
          const [k, v] = assignment(word);
          env[k] = v;
        }
        break;
      case '-H':
      case '--header':
        for (const word of values((next) => HEADER_LINE.test(next) && !URL_LIKE.test(next))) {
          const [k, v] = headerPair(word);
          headers[k] = v;
        }
        break;
      default:
        refuse(isOAuthClientFlag(flag) ? 'unsupported' : 'badAddCommand');
    }
  }
  const [name, target, ...args] = positional;
  if (target === undefined) refuse('badAddCommand');
  const remote = transport === undefined ? URL_LIKE.test(target) : transport !== 'stdio';
  if (remote) {
    if (args.length > 0 || Object.keys(env).length > 0) refuse('badAddCommand');
    return named(name, { type: transport ?? 'http', url: target, headers });
  }
  if (Object.keys(headers).length > 0) refuse('badAddCommand');
  return named(name, { type: 'stdio', command: target, args, env });
}

function claudeAddJson(tokens: readonly string[]): RawServer {
  const positional: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === '--') {
      positional.push(...tokens.slice(index + 1));
      break;
    }
    if (!token.startsWith('-')) {
      positional.push(token);
      continue;
    }
    const [flag, inline] = splitLongFlag(token);
    if (flag === '-s' || flag === '--scope') {
      requiredValue(tokens, index, inline);
      if (inline === undefined) index += 1;
      continue;
    }
    refuse(isOAuthClientFlag(flag) ? 'unsupported' : 'badAddCommand');
  }
  const [name, json, ...rest] = positional;
  if (json === undefined || rest.length > 0) refuse('badAddCommand');
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    refuse('badAddCommand');
  }
  const entry = record(raw);
  if (!entry) return refuse('badAddCommand');
  return named(name, entry);
}

// Codex: `codex mcp add <name> [--env K=V]... (--url <url> | -- <command> [args]...)`.
function codexAdd(tokens: readonly string[]): RawServer {
  let name: string | undefined;
  let url: string | undefined;
  const env: Record<string, string> = {};
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === '--') {
      const [command, ...args] = tokens.slice(index + 1);
      if (url !== undefined || command === undefined) refuse('badAddCommand');
      return named(name, { command, args, env });
    }
    const [flag, inline] = splitLongFlag(token);
    const value = (): string => {
      const next = requiredValue(tokens, index, inline);
      if (inline === undefined) index += 1;
      return next;
    };
    if (flag === '--env') {
      const [k, v] = assignment(value());
      env[k] = v;
    } else if (flag === '--url') {
      url = value();
    } else if (flag === '--bearer-token-env-var') {
      // The token comes from Codex's own environment.
      refuse('unsupported');
    } else if (!token.startsWith('-') && name === undefined) {
      name = token;
    } else {
      refuse('badAddCommand');
    }
  }
  if (url === undefined || Object.keys(env).length > 0) refuse('badAddCommand');
  return named(name, { type: 'http', url });
}

/** The `mcp add` lines read, by their first and third words. */
const ADD_LINES: ReadonlyMap<string, (tokens: readonly string[]) => RawServer> = new Map([
  ['claude add', claudeAdd],
  ['claude add-json', claudeAddJson],
  ['codex add', codexAdd],
]);

/** One pasted line: an `mcp add` line, a URL or a start command. */
function lineServer(line: string, platform: NodeJS.Platform): RawServer {
  const backslashEscapes = platform !== 'win32';
  if (URL_LIKE.test(line) && !/\s/.test(line)) {
    return { configName: '', fields: { kind: 'remote', transport: 'http', url: line, headers: {} } };
  }
  const parsed = tokenize(line, backslashEscapes);
  if (!parsed || parsed.diverges) return refuse('badCommand');
  if (expandsVariable(line, backslashEscapes)) return refuse('variable');
  // `<cli> mcp <verb>`: the CLI's own words, read by that CLI's rules.
  const [cli, mcp, verb] = parsed.tokens;
  const read = mcp === 'mcp' ? ADD_LINES.get(`${cli} ${verb}`) : undefined;
  if (read) return read(parsed.tokens.slice(3));
  const { env, rest: words } = leadingEnv(parsed.tokens);
  const [command, ...args] = words;
  if (command === undefined) return refuse('badCommand');
  return { configName: '', fields: { kind: 'stdio', command, args, env } };
}

// ── Names ─────────────────────────────────────────────────────────────────

// Words a package or host name carries that say nothing about which tool it is.
const NAME_NOISE = new Set(['mcp', 'server', 'servers', 'api', 'www', 'app', 'com', 'io', 'dev', 'ai']);

/** A connection name from any text: lower-case words joined by single
 *  hyphens, starting with a letter, at most 32 characters. */
function connectorNameOf(text: string): string | null {
  let name = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+/, '').slice(0, 32).replace(/-+$/, '');
  if (!CONNECTOR_NAME_RE.test(name)) return null;
  if (isReservedConnectorName(name)) {
    name = `my-${name}`.slice(0, 32).replace(/-+$/, '');
    if (!CONNECTOR_NAME_RE.test(name) || isReservedConnectorName(name)) return null;
  }
  return name;
}

const meaningful = (words: readonly string[]): string =>
  words.map((w) => w.toLowerCase().replace(/[^a-z0-9]/g, '')).filter((w) => w && !NAME_NOISE.has(w)).join('-');

/** A short name from a URL's host or a command's package:
 *  mcp.notion.com → notion, @sentry/mcp-server → sentry. */
function nameFromDetail(fields: Fields): string | null {
  if (fields.kind === 'remote') {
    try {
      return connectorNameOf(meaningful(new URL(fields.url).hostname.split('.')));
    } catch {
      return null;
    }
  }
  const pkg = fields.args.find((a) => !a.startsWith('-')) ?? fields.command.split(/[\\/]/).pop() ?? '';
  const [scope, base] = pkg.startsWith('@') ? pkg.slice(1).split('/') : [undefined, pkg];
  const words = (base ?? '').replace(/@[^@]*$/, '').split(/[-_.]/);
  return connectorNameOf(meaningful(words)) ?? connectorNameOf(meaningful([scope ?? '']));
}

/** `name`, or the first of name-2, name-3… that nothing in `taken` uses. */
function freeName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = `${name.slice(0, 32 - suffix.length).replace(/-+$/, '')}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

// ── Into a connection draft ───────────────────────────────────────────────

/** A value that stands for one the owner fills in: `${VAR}`, `$VAR`,
 *  `<YOUR_TOKEN>`, `your-api-key`… */
function isPlaceholder(v: string): boolean {
  return v.includes('${') || /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(v) || /^<[^<>]+>$/.test(v) || /^\[[^\]]+\]$/.test(v)
    || /^(your|insert|replace|enter|paste)[-_ ]/i.test(v) || /^x{4,}$/i.test(v);
}

const holdsKey = (v: string): boolean => secretValueKind(v) !== null;

/** `name`, or a numbered key name (still read as a credential) that
 *  nothing in `used` holds. */
function uniqueKeyName(name: string, used: ReadonlySet<string>): string {
  if (!used.has(name)) return name;
  for (let n = 2; ; n++) {
    const candidate = `${name.slice(0, 54).replace(/_+$/, '')}_${n}_KEY`;
    if (!used.has(candidate)) return candidate;
  }
}

/** A key name made from the connection name and a header name. */
function mintedKeyName(connectorName: string, header: string, bearer: boolean): string {
  const base = `${connectorName}_${bearer ? 'MCP_TOKEN' : header}`.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
  return isBotSecretName(base) ? base : `${base}_KEY`;
}

function toDraft(name: string, fields: Fields, platform: NodeJS.Platform): PastedConnector {
  const secrets: ConnectorSecret[] = [];
  const keyValues: Record<string, string> = {};
  const keyed = (given: ConnectorSecret, value: string): void => {
    let secret = given;
    if (!isBotSecretName(secret.secret)) refuse('keyName', secret.secret);
    // A variable's key name is the variable itself; a minted one is renamed.
    if (secrets.some((s) => s.secret === secret.secret)) {
      if (secret.as === 'env') refuse('keyName', secret.secret);
      secret = { ...secret, secret: uniqueKeyName(secret.secret, new Set(secrets.map((s) => s.secret))) };
    }
    secrets.push(secret);
    if (!isPlaceholder(value)) keyValues[secret.secret] = value;
  };
  const base = {
    name,
    secrets,
    tools: { mode: 'listed' as const, allowed: [] },
    scope: { kind: 'bots' as const, botIds: [] },
    enabled: false,
  };
  if (fields.kind === 'stdio') {
    if (commandRefusal(fields.command.trim(), platform) || holdsKey(fields.command)) refuse('command');
    if (fields.args.length > CONNECTOR_LIMITS.ARGS) refuse('badCommand');
    fields.args.forEach((a, i) => {
      if (isPlaceholder(a) || holdsKey(a)) refuse('argValue', String(i + 1));
    });
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(fields.env)) {
      if (isRefusedConnectorEnvKey(k)) refuse('envRefused', k);
      if (isCredentialEnvKey(k)) {
        keyed({ secret: k, as: 'env' }, v);
        continue;
      }
      if (isPlaceholder(v) || holdsKey(v)) refuse('envValue', k);
      env[k] = v;
    }
    return { draft: { ...base, transport: 'stdio', stdio: { command: fields.command.trim(), args: fields.args, env } }, keyValues };
  }
  if (isPlaceholder(fields.url) || holdsKey(fields.url)) refuse('urlValue');
  if (!isConnectorUrl(fields.url)) refuse('badUrl');
  const headers: Record<string, string> = {};
  for (const [k, raw] of Object.entries(fields.headers)) {
    const v = raw.trim();
    if (isCredentialHeader(k)) {
      const bearer = /^authorization$/i.test(k) && /^bearer\s+/i.test(v);
      const value = bearer ? v.replace(/^bearer\s+/i, '') : v;
      keyed({ secret: mintedKeyName(name, k, bearer), as: 'header', header: k, scheme: bearer ? 'bearer' : 'raw' }, value);
      continue;
    }
    if (isPlaceholder(v) || holdsKey(v)) refuse('headerValue', k);
    headers[k] = v;
  }
  return { draft: { ...base, transport: fields.transport, remote: { url: fields.url, headers } }, keyValues };
}

/**
 * The connections a paste names, as drafts for the dialog to review, under
 * names free in `taken` (the library's). A later server with a name already
 * read replaces the earlier one. Entries of a JSON block that cannot be read
 * are listed in `skipped`; a paste with none readable is refused. Pure.
 */
export function parseConnectorPaste(
  source: string,
  platform: NodeJS.Platform = process.platform,
  taken: ReadonlySet<string> = new Set(),
): ConnectorPasteResult {
  const text = source.trim();
  if (text === '') return { ok: false, refusal: { code: 'empty' } };
  const skipped: Array<{ name: string; refusal: ConnectorPasteRefusal }> = [];
  try {
    let raws: RawServer[];
    // A quoted executable path (a Windows "Program Files" one) is a command,
    // not a JSON fragment.
    if (text.startsWith('{') || /^"[^"\\]*"\s*:/.test(text)) {
      raws = jsonServers(text, skipped);
    } else if (text.startsWith('[')) {
      return { ok: false, refusal: { code: 'badJson' } };
    } else {
      raws = text
        // A shell line continuation joins the lines exactly where it sits.
        .replace(/\\\r?\n/g, '')
        .split(/\r?\n/)
        .map((line) => line.trim().replace(/^\$\s+/, ''))
        .filter((line) => line !== '' && !line.startsWith('#'))
        .map((line) => lineServer(line, platform));
    }
    const byName = new Map<string, PastedConnector>();
    for (const raw of raws) {
      const name = connectorNameOf(raw.configName) ?? nameFromDetail(raw.fields) ?? 'server';
      try {
        const pasted = toDraft(name, raw.fields, platform);
        // What main would refuse on save is refused here, by field.
        const shape = parseConnectorShape(pasted.draft, platform);
        if (!shape.ok) refuse('invalid', shape.field);
        byName.set(name, pasted);
      } catch (e) {
        if (!(e instanceof PasteRefusal) || !raw.fromBlock) throw e;
        skipped.push({ name: raw.configName, refusal: e.refusal });
      }
    }
    if (byName.size === 0) return { ok: false, refusal: skipped[0]?.refusal ?? { code: 'none' } };
    const used = new Set(taken);
    const servers = [...byName.values()].map((s) => {
      const name = freeName(s.draft.name, used);
      used.add(name);
      if (name === s.draft.name) return s;
      // Minted header key names follow the connection's final name.
      const renamed = renameKeys(s, name);
      return { ...renamed, draft: { ...renamed.draft, name } };
    });
    return { ok: true, servers, skipped };
  } catch (e) {
    if (e instanceof PasteRefusal) return { ok: false, refusal: e.refusal };
    throw e;
  }
}

/** A remote draft's minted key names, made again from `name`. */
function renameKeys(s: PastedConnector, name: string): PastedConnector {
  const keyValues: Record<string, string> = {};
  const used = new Set<string>();
  const secrets = s.draft.secrets.map((sec) => {
    if (sec.as !== 'header') {
      used.add(sec.secret);
      if (sec.secret in s.keyValues) keyValues[sec.secret] = s.keyValues[sec.secret];
      return sec;
    }
    const secret = uniqueKeyName(mintedKeyName(name, sec.header, sec.scheme === 'bearer' && /^authorization$/i.test(sec.header)), used);
    used.add(secret);
    if (sec.secret in s.keyValues) keyValues[secret] = s.keyValues[sec.secret];
    return { ...sec, secret };
  });
  return { draft: { ...s.draft, secrets }, keyValues };
}
