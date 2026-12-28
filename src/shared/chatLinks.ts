// Where a bare web address in a chat message ends. The chat makes a link of
// what this matches (renderer BrainMarkdown.tsx), and what may show an address
// only whole asks the same pattern (main/connectors/appReader.ts).

/** An address without the sentence's end after it. Parentheses belong to it
 *  when they are closed inside it ("/wiki/Foo_(bar)"). */
export const CHAT_URL = /https?:\/\/[^\s<>()[\]]*(?:\([^\s<>()[\]]*\)[^\s<>()[\]]*)*(?:\([^\s<>()[\]]*\)|[^\s<>()[\].,;:!?'"])/;

const AT_START = new RegExp(`^${CHAT_URL.source}`);

/** The address the chat reads at the start of `text`, or null. Pure. */
export function chatUrlAt(text: string): string | null {
  return AT_START.exec(text)?.[0] ?? null;
}
