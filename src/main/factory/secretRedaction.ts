// ─── Stored bot secrets, kept out of what bots and stores see ──────────────
//
// The secret store (secretStore.ts) hands this module the values it holds;
// every place a stored value could otherwise reach a bot or a wmux store
// runs its text through `redactStoredSecrets`: RPC results to a bot token
// (RpcRouter — terminal reads among them), room cards (RoomWriter), facts
// (FactLog), handoffs (HandoffRouter), task-ledger summaries (TaskLedger),
// a bot's wake prompt (BotRuntime) and main's IPC error log (wrapHandler).
//
// A value is matched exactly, in its common encodings (base64 with and
// without padding, base64url, percent-encoding, JSON string escaping, hex),
// and also when a terminal wrapped it across lines. A value that holds line
// breaks (a key file) is matched whatever breaks the text shows it with.
// Each match becomes `[secret:NAME]`. With nothing stored this is the identity.

import { BOT_SECRET_LIMITS } from '../../shared/botSecret';

/** `respelled`: not a form of the value as it is stored (respelledForms). */
interface Needle { text: string; marker: string; respelled?: true }

let needles: Needle[] = [];
/** The starts of all needles, to tell in one look that a text holds none:
 *  `flat` is asked about the text without its line breaks, `broken` (of the
 *  needles that hold a line break themselves) about the text as it is. */
let starts: { flat: RegExp | null; broken: RegExp | null } = { flat: null, broken: null };
/** Characters of a needle its start takes (every needle has VALUE_MIN). */
const START_CHARS = 16;

function startsOf(list: readonly Needle[]): RegExp | null {
  const all = new Set(list.map((n) => n.text.slice(0, START_CHARS).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  return all.size > 0 ? new RegExp([...all].join('|')) : null;
}

const LINE_BREAK = /[\r\n]/;

/** A value the store may keep: well-formed Unicode (every form can be built). Pure. */
export function isRedactableSecretValue(value: string): boolean {
  try {
    encodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
}

/** The forms of one value that are matched. Pure. */
export function secretForms(value: string): string[] {
  const forms = new Set<string>([value]);
  // A value that is not well-formed Unicode is never stored
  // (isRedactableSecretValue); its raw form is still matched.
  if (!isRedactableSecretValue(value)) return [value];
  const bytes = Buffer.from(value, 'utf8');
  const b64 = bytes.toString('base64');
  forms.add(b64);
  forms.add(b64.replace(/=+$/, ''));
  forms.add(bytes.toString('base64url'));
  forms.add(encodeURIComponent(value));
  forms.add(JSON.stringify(value).slice(1, -1));
  const hex = bytes.toString('hex');
  forms.add(hex);
  forms.add(hex.toUpperCase());
  return [...forms].filter((f) => f.length >= BOT_SECRET_LIMITS.VALUE_MIN);
}

/** A key file (PEM) stored with its breaks written as \n: a tool reads it with
 *  real ones. Null for any other value. */
function writtenOut(value: string): string | null {
  return /^\s*-----BEGIN /.test(value) && !LINE_BREAK.test(value) && value.includes('\\n') ? value.replace(/(?:\\r)?\\n/g, '\n') : null;
}

/** More forms of a value of several lines: as it is with each kind of line
 *  break, with and without those at its ends; with none, which is found in a
 *  text read without its breaks; and with spaces, as a one-line field holds it
 *  when it is pasted there. None for a value of one line, but for a key
 *  file with its breaks written out. Pure. */
export function respelledForms(value: string): string[] {
  const read = writtenOut(value);
  if (read) {
    const own = new Set(secretForms(value));
    return [...secretForms(read), ...respelledForms(read)].filter((f) => !own.has(f));
  }
  // By index: a pattern would try a long run of breaks inside again and again.
  let from = 0;
  let to = value.length;
  while (from < to && LINE_BREAK.test(value[from])) from += 1;
  while (to > from && LINE_BREAK.test(value[to - 1])) to -= 1;
  const inner = value.slice(from, to);
  if (!LINE_BREAK.test(inner) || !isRedactableSecretValue(value)) return [];
  const own = new Set(secretForms(value));
  const spelled = [value, inner].flatMap((v) => ['\n', '\r\n'].map((br) => v.replace(/\r\n|\r|\n/g, br)));
  const bare = inner.replace(/[\r\n]/g, '');
  return [...new Set([...spelled, bare, ...(bare.length >= BOT_SECRET_LIMITS.VALUE_MIN ? [inner.replace(/\r\n|\r|\n/g, ' ')] : [])].filter((v) => v.length >= BOT_SECRET_LIMITS.VALUE_MIN).flatMap(secretForms))].filter((f) => !own.has(f));
}

type RedactedEntries = ReadonlyArray<{ name: string; value: string }>;

/** Each source's values: the secret store's, the bots' Claude API key
 *  (claudeApiKey.ts), the bearers of bot workers' connection gateways
 *  (main/connectors/workerGateway.ts) and the account vault's, so none
 *  replaces another's. */
const sources = new Map<'store' | 'claudeApiKey' | 'connectorLeases' | 'accountVault', RedactedEntries>();

/** Replace the set of values matched (the secret store calls this on load,
 *  set and delete). */
export function setRedactedSecrets(entries: RedactedEntries): void {
  sources.set('store', entries);
  rebuildNeedles();
}

/** Replace the connection gateway bearers matched (workerGateway.ts): a
 *  bearer is not a stored value, so the store's set never holds it. */
export function setRedactedConnectorLeases(entries: RedactedEntries): void {
  sources.set('connectorLeases', entries);
  rebuildNeedles();
}

/** Replace the account vault's values matched (main/account/accountVault.ts). */
export function setRedactedAccountVault(entries: RedactedEntries): void {
  sources.set('accountVault', entries);
  rebuildNeedles();
}

/** Replace the bots' Claude API key matched (claudeApiKey.ts). */
export function setRedactedClaudeApiKey(entries: RedactedEntries): void {
  sources.set('claudeApiKey', entries);
  rebuildNeedles();
}

function rebuildNeedles(): void {
  const next: Needle[] = [];
  for (const e of [...sources.values()].flat()) {
    if (typeof e.value !== 'string' || e.value.length < BOT_SECRET_LIMITS.VALUE_MIN) continue;
    const marker = `[secret:${e.name}]`;
    for (const text of secretForms(e.value)) next.push({ text, marker });
    for (const text of respelledForms(e.value)) next.push({ text, marker, respelled: true });
  }
  // Longest first, so a form that contains another is replaced whole.
  next.sort((a, b) => b.text.length - a.text.length);
  needles = next;
  starts = { flat: startsOf(next.filter((n) => !LINE_BREAK.test(n.text))), broken: startsOf(next.filter((n) => LINE_BREAK.test(n.text))) };
}

/** Whether any value is being matched. */
export function hasRedactedSecrets(): boolean {
  return needles.length > 0;
}

/** `text` with every stored value replaced by its marker, including a value
 *  a line break (\r or \n) cut in two. Identity when nothing matches. */
export function redactStoredSecrets(text: string): string {
  if (needles.length === 0 || typeof text !== 'string' || text.length === 0) return text;
  if (!starts.broken?.test(text) && !starts.flat?.test(LINE_BREAK.test(text) ? text.replace(/[\r\n]/g, '') : text)) return text;
  let out = text;
  for (const n of needles) {
    if (out.includes(n.text)) out = out.split(n.text).join(n.marker);
  }
  if (!LINE_BREAK.test(out)) return out;
  // A value wrapped across lines: match on the text without line breaks and
  // cut the matching span out of the original.
  let { t: stripped, at } = withoutBreaks(out);
  for (const n of needles) {
    let from = stripped.indexOf(n.text);
    if (from < 0) continue;
    const spans: Array<[number, number]> = [];
    while (from >= 0) {
      spans.push([at[from], at[from + n.text.length - 1] + 1]);
      from = stripped.indexOf(n.text, from + n.text.length);
    }
    for (let k = spans.length - 1; k >= 0; k -= 1) {
      const [s, e] = spans[k];
      out = out.slice(0, s) + n.marker + out.slice(e);
    }
    ({ t: stripped, at } = withoutBreaks(out));
  }
  return out;
}

/** A piece of a value shorter than this at a text's edge is left as it is:
 *  too short to tell from ordinary text. */
const EDGE_FRAGMENT_MIN = 6;

function withoutBreaks(text: string): { t: string; at: number[] } {
  let t = '';
  const at: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '\r' || c === '\n') continue;
    t += c;
    at.push(i);
  }
  return { t, at };
}

/** A whole line at least this long that lies inside a value is masked. */
const INNER_LINE_MIN = 16;

/**
 * `text` redacted, and also a piece of a stored value it starts or ends
 * with (at least EDGE_FRAGMENT_MIN characters, line breaks inside it
 * skipped), and any line of at least INNER_LINE_MIN characters that lies
 * inside a value: a window cut from a longer text, such as the last rows of
 * a terminal or some lines of a file, may begin, end or lie wholly inside a
 * value. Identity when nothing matches.
 */
export function redactStoredSecretEdges(text: string): string {
  let out = redactStoredSecrets(text);
  // A piece is told by the value as it is stored: the brackets that end a key
  // file, without their line breaks, would end other files too.
  const own = needles.filter((n) => !n.respelled);
  if (own.length === 0 || typeof out !== 'string' || out.length < EDGE_FRAGMENT_MIN) return out;
  out = out.split(/(\r\n|\r|\n)/).map((line) => {
    // The line's text without its indent, or after a search result's
    // `path:line:` prefix.
    for (const core of [line.trim(), /^.*?[:-]\d+[:-](.*)$/.exec(line)?.[1]?.trim() ?? '']) {
      if (core.length < INNER_LINE_MIN) continue;
      const n = own.find((x) => x.text.length > core.length && x.text.includes(core));
      if (n) return line.replace(core, n.marker);
    }
    return line;
  }).join('');
  for (const n of own) {
    let { t, at } = withoutBreaks(out);
    if (t.length < EDGE_FRAGMENT_MIN) break;
    // The longest end of the value the text starts with.
    const head = t.slice(0, EDGE_FRAGMENT_MIN);
    for (let i = n.text.indexOf(head, 1); i > 0; i = n.text.indexOf(head, i + 1)) {
      const piece = n.text.slice(i);
      if (t.startsWith(piece)) {
        out = n.marker + out.slice(at[piece.length - 1] + 1);
        ({ t, at } = withoutBreaks(out));
        break;
      }
    }
    if (t.length < EDGE_FRAGMENT_MIN) continue;
    // The longest start of the value the text ends with.
    const tail = t.slice(-EDGE_FRAGMENT_MIN);
    for (let j = n.text.lastIndexOf(tail, n.text.length - EDGE_FRAGMENT_MIN - 1); j >= 0; j = j === 0 ? -1 : n.text.lastIndexOf(tail, j - 1)) {
      const piece = n.text.slice(0, j + EDGE_FRAGMENT_MIN);
      if (t.endsWith(piece)) {
        out = out.slice(0, at[t.length - piece.length]) + n.marker;
        break;
      }
    }
  }
  return out;
}

const MAX_DEPTH = 12;

/** A copy of `value` with every string in it (keys included) redacted; the
 *  same reference when nothing changed. Depth-capped: deeper structure is
 *  returned as-is only when nothing is stored. `edges`: each string is
 *  also cleared of a value's piece at its start or end
 *  (redactStoredSecretEdges), for results that are a window of a longer
 *  text. */
export function redactStoredSecretsDeep<T>(value: T, opts: { edges?: boolean } = {}): T {
  if (needles.length === 0) return value;
  return walk(value, 0, opts.edges === true ? redactStoredSecretEdges : redactStoredSecrets) as T;
}

function walk(value: unknown, depth: number, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (!value || typeof value !== 'object') return value;
  // Past the cap the structure is serialised and redacted as text rather than
  // passed through unseen.
  if (depth >= MAX_DEPTH) {
    let red: string;
    try {
      const json = JSON.stringify(value);
      red = redactStoredSecrets(json);
      if (red === json) return value;
    } catch {
      return value;
    }
    try {
      return JSON.parse(red);
    } catch {
      // A marker took the place of brackets: the masked text, never the original.
      return red;
    }
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((v) => {
      const r = walk(v, depth + 1, redact);
      if (r !== v) changed = true;
      return r;
    });
    return changed ? out : value;
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return value;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    // Keys too: a value used as a key is replaced like any other text.
    const key = redact(k);
    const r = walk(v, depth + 1, redact);
    if (r !== v || key !== k) changed = true;
    out[key] = r;
  }
  return changed ? out : value;
}

/** Test-only. */
export function __resetRedactedSecretsForTesting(): void {
  needles = [];
  starts = { flat: null, broken: null };
}

/** Whether an address holds a stored secret: as written, or with each valid
 *  percent-code read (one bad code hides no other), `+` as itself or, as a form
 *  writes it, a space: that before the codes, where %2B is a plus. */
export function holdsSecret(url: string): boolean {
  const plain = (s: string): string => s.replace(/(?:%[0-9a-f]{2})+/gi, (run) => Buffer.from(run.replace(/%/g, ''), 'hex').toString('utf8'));
  return [url, plain(url), plain(url.replace(/\+/g, ' '))].some((t) => redactStoredSecrets(t) !== t);
}
