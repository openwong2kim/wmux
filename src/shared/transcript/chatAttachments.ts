/** Formats Claude Code attaches from a pasted path. */
export const CHAT_IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];
export const CHAT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const CHAT_ATTACHMENT_LIMIT = 5;

/** A path the daemon may paste into the agent: absolute, one line, an image name. */
export function validChatImagePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length >= 4096 || !/^(?:\/|[A-Za-z]:[\\/])/.test(value)) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(value)) return false;
  const dot = value.lastIndexOf('.');
  return dot > Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\')) && CHAT_IMAGE_EXTENSIONS.includes(value.slice(dot).toLowerCase());
}

export function validChatAttachments(value: unknown): value is string[] | undefined {
  return value === undefined || Array.isArray(value) && value.length <= CHAT_ATTACHMENT_LIMIT && value.every(validChatImagePath);
}

/**
 * The note naming attached files to the agent: a fixed header, then each path
 * as a JSON string on its own line, so no file name can read as more prompt.
 */
export function attachedFilesNote(files: readonly string[]): string {
  return [files.length === 1 ? 'Attached file (JSON-quoted path):' : 'Attached files (JSON-quoted paths):', ...files.map((file) => JSON.stringify(file))].join('\n');
}

const ATTACHED_FILES_RE = /(?:^|\n\n)Attached files? \(JSON-quoted paths?\):((?:\n"(?:[^"\\\n]|\\.)*")+)$/;
/** A sent message without the note at its end, and the paths the note names. */
export function splitAttachedFiles(message: string): { text: string; files: string[] } {
  const note = ATTACHED_FILES_RE.exec(message);
  if (!note) return { text: message, files: [] };
  try {
    return { text: message.slice(0, note.index), files: note[1].trim().split('\n').map((line) => String(JSON.parse(line))) };
  } catch { return { text: message, files: [] }; }
}
