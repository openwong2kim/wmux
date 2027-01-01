// What a phone is shown of a permission request, and whether it may allow it.
// A phone draws plain text over as many lines as it needs, so it gets the whole
// request (`request.text`); the agent's own file tools are named by file and
// size, as their content is the work itself. A request it cannot be shown whole
// is view-only there: it can be denied, and is allowed at the computer.
import fs from 'node:fs/promises';
import path from 'node:path';
import { nativeText } from '../../approvals/terminalPrompt';
import { pathText } from './codex/codexProtocol';
import type { ChatV2DriverDecision } from './types';

/** One file the agent's own file tool changes, as its input tells it. Counts only when the input has them. */
export interface PhoneFileEdit {
  kind: 'edit' | 'write' | 'delete';
  path: string;
  /** An edit that also moves the file. */
  movePath?: string;
  added?: number;
  removed?: number;
  /** The edit is made wherever its text is found. */
  everywhere?: boolean;
  /** What is changed in the file, when that is not its lines: `cell 3`. */
  part?: string;
}

/** How long the disk gets to say where a path leads. */
const PATH_CHECK_MS = 1_000;

const lines = (count: number): string => `${count} ${count === 1 ? 'line' : 'lines'}`;

/** The real path of `target`, through its nearest existing folder; null when a link leads nowhere. */
async function realPath(target: string): Promise<{ path: string; exists: boolean } | null> {
  const missing: string[] = [];
  for (let at = target; ; at = path.dirname(at)) {
    try {
      return { path: path.join(await fs.realpath(at), ...missing), exists: missing.length === 0 };
    } catch {
      if (await fs.lstat(at).then(() => true, () => false)) return null;
      if (path.dirname(at) === at) return null;
      missing.unshift(path.basename(at));
    }
  }
}

interface Place { inside: boolean; exists: boolean | undefined; shown: string }

async function placeOf(file: string, cwd: string): Promise<Place> {
  const unknown: Place = { inside: false, exists: undefined, shown: file };
  const target = path.resolve(cwd, file);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), PATH_CHECK_MS); });
  try {
    const found = await Promise.race([Promise.all([realPath(target), fs.realpath(cwd)]), late]);
    if (!found?.[0]) return unknown;
    const [real, root] = [found[0], found[1]];
    const below = path.relative(root, real.path);
    const inside = below !== '..' && !below.startsWith(`..${path.sep}`) && !path.isAbsolute(below);
    const written = path.relative(cwd, target);
    return { inside, exists: real.exists, shown: inside ? ((written.startsWith('..') ? below : written) || file) : file };
  } catch {
    return unknown;
  } finally {
    clearTimeout(timer);
  }
}

/** One file as one line: `Edit src/a.ts, +3 −1`, `Write src/a.ts, 40 lines, replaces the file`. */
async function fileLine(edit: PhoneFileEdit, cwd: string): Promise<{ line: string; inside: boolean }> {
  const from = await placeOf(edit.path, cwd);
  const to = edit.movePath === undefined ? undefined : await placeOf(edit.movePath, cwd);
  const verb = edit.kind === 'write' ? 'Write' : edit.kind === 'delete' ? 'Delete' : 'Edit';
  const { added, removed } = edit;
  const size = edit.kind === 'edit'
    ? [...(edit.part ? [edit.part] : []), ...(added === undefined || removed === undefined ? [] : [`+${added} −${removed}`])]
    : [lines((edit.kind === 'write' ? added : removed) ?? 0)];
  const over = edit.kind === 'write' ? from : to;
  return {
    line: [
      `${verb} ${pathText(from.shown)}${to ? ` → ${pathText(to.shown)}` : ''}`,
      ...size,
      ...(edit.everywhere ? ['in every place'] : []),
      ...(!over ? [] : over.exists ? ['replaces the file'] : over.exists === undefined ? ['may replace a file'] : edit.kind === 'write' ? ['new file'] : []),
    ].join(', '),
    inside: from.inside && (to?.inside ?? true),
  };
}

export interface PhoneRequest { summary: string; phoneText: string; viewOnly: boolean }

/** The text a phone shows for a permission, its short form for every other place, and whether the phone may only look and deny. */
export async function phoneRequest(
  decision: Extract<ChatV2DriverDecision, { kind: 'permission' }>,
  cwd: string,
): Promise<PhoneRequest> {
  const { request, files } = decision;
  const named = files ? await Promise.all(files.edits.map((edit) => fileLine(edit, cwd))) : [];
  const asked = files ? [...named.map((file) => file.line), ...files.rest].join('\n') : request.text;
  const { text, whole } = nativeText(asked);
  const away = named.some((file) => !file.inside) || (decision.folder !== undefined && !(await placeOf(decision.folder, cwd)).inside);
  return {
    // One line: a break is a mark there, not nothing.
    summary: (files ? asked : decision.summary).trim().replace(/\n/g, ' ↵ ').replace(/\t/g, ' '),
    phoneText: text,
    viewOnly: !whole || request.unsandboxed === true || decision.phonePartial === true || away,
  };
}
