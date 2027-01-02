// A link to one kept message of the rooms: `wmux:message/<card id>`. A bot puts
// it in an answer, as [2 Dec](wmux:message/…), and only the Bots chat of the
// main window opens it. It names the card and nothing else: no workspace, no
// chat, no words. What leaves that window carries the label alone.

const LINK = /^wmux:message\/([A-Za-z0-9_-]{1,64})$/;

export const messageLink = (cardId: string): string => `wmux:message/${cardId}`;

/** The card a link leads to, or null: this exact form and no other. Pure. */
export function linkedCardId(href: string): string | null {
  return LINK.exec(href)?.[1] ?? null;
}

// Wider than the form that opens, so that no address is left however a bot
// wrote it: in <>, with a title, in capitals, or cut off at the end by a limit.
const TARGET = /\]\(\s*<?wmux:(?:message(?:\/[^()\s>]*)?>?(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)|[^()\s]*$)/gi;
/** An address that stands by itself. */
const BARE = /<?wmux:message\/[A-Za-z0-9_-]*>?/gi;

/** Where the label that ends at the end of `text` begins, or -1: its own
 *  brackets are in pairs ([secret:NAME]), and it holds no empty line. */
function labelStart(text: string): number {
  let inner = 0;
  for (let i = text.length - 1; i >= 0; i -= 1) {
    if (text[i] === '\n' && text[i - 1] === '\n') return -1;
    if ((text[i] !== '[' && text[i] !== ']') || text[i - 1] === '\\') continue;
    if (text[i] === ']') inner += 1;
    else if (inner > 0) inner -= 1;
    else return i;
  }
  return -1;
}

/** `text` with the label of each such link in the link's place. Pure. */
export function withoutMessageLinks(text: string): string {
  if (!/wmux:/i.test(text)) return text;
  let out = '';
  let from = 0;
  for (const m of text.matchAll(TARGET)) {
    out += text.slice(from, m.index);
    from = m.index + m[0].length;
    const at = labelStart(out);
    out = at < 0 ? `${out}]` : out.slice(0, at) + out.slice(at + 1);
  }
  return (out + text.slice(from)).replace(BARE, '');
}

/** The same for every text in plain data; `value` itself where there is none. */
export function plainMessageLinks<T>(value: T): T {
  if (typeof value === 'string') return withoutMessageLinks(value) as T;
  if (!value || typeof value !== 'object') return value;
  let changed = false;
  const plain = (v: unknown): unknown => { const next = plainMessageLinks(v); changed ||= next !== v; return next; };
  const out = Array.isArray(value) ? value.map(plain) : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  return changed ? (out as T) : value;
}
