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

// Wider than the form that opens: whatever looks like one is taken out, also
// one that a length limit cut off at the end.
const IN_TEXT = /\[([^[\]\n]+)\]\(\s*wmux:(?:message\/[^()\s]*\s*\)|[^()\s]*$)/g;

/** `text` with the label of each such link in the link's place. Pure. */
export function withoutMessageLinks(text: string): string {
  return text.includes('](') ? text.replace(IN_TEXT, '$1') : text;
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
