// What a phone is shown of a permission request, and whether it may allow it.
// A phone draws plain text over as many lines as it needs, so it gets the whole
// request (`request.text`); the agent's own file tools are named by file and
// size, as their content is the work itself. A request it cannot be shown whole
// is view-only there: it can be denied, and is allowed at the computer.
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ApprovalRequest } from '../../../shared/chatv2/session';
import { pathBreaksLine } from '../../../shared/chatv2/paths';
import { isSelfRunningPath } from '../../../shared/selfRunningPaths';
import { nativeText } from '../../approvals/terminalPrompt';
import { gateInputIsCritical } from '../../hooks/HookIngest';
import { UNWRITTEN } from './approvalRequest';
import { pathText } from './codex/codexProtocol';
import type { ChatV2DriverDecision } from './types';

/** One file the agent's own file tool changes, as its input tells it. Counts only when the input has them. */
export interface PhoneFileEdit {
  kind: 'edit' | 'write' | 'delete';
  path: string;
  /** The tool may read `path` as another one than it is written (`~/a`, a space at an end): where it leads is not known. */
  unclear?: boolean;
  /** An edit that also moves the file. */
  movePath?: string;
  added?: number;
  removed?: number;
  /** The counts are the most it can be, not counted to the end. */
  atMost?: boolean;
  /** An edit that makes the file. */
  creates?: boolean;
  /** The edit is made wherever its text is found. */
  everywhere?: boolean;
  /** What is changed in the file, when that is not its lines: `cell 3`. */
  part?: string;
}

/** How long the disk gets to say where a path leads. */
const PATH_CHECK_MS = 1_000;

const lines = (count: number): string => `${count} ${count === 1 ? 'line' : 'lines'}`;

const WINDOWS = process.platform === 'win32';

/** `\\?\C:\w` is `C:\w`, written so that Windows takes every name in it as it is. */
const plain = (file: string): string => (WINDOWS ? file.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, '') : file);

/** Whether Windows may take `file` for another one: it drops a dot or a space at the end of a name, and reads what follows a second colon as a part of the file. */
function windowsMayReadOtherwise(file: string): boolean {
  return WINDOWS && plain(file) === file && (file.slice(2).includes(':') || file.split(/[\\/]+/).some((name) => name !== '.' && name !== '..' && /[. ]$/.test(name)));
}

/** A network share other than the chat's own: not looked up before the request is answered. */
function otherShare(target: string, cwd: string): boolean {
  const root = path.parse(target).root;
  return WINDOWS && /^[\\/]{2}/.test(root) && root.toLowerCase() !== path.parse(path.resolve(cwd)).root.toLowerCase();
}

/** The same path, as the disk compares names: Windows and macOS keep the case of a name and do not tell two by it. */
function samePath(a: string, b: string): boolean {
  const name = (each: string): string => (process.platform === 'linux' ? each.normalize() : each.normalize().toLowerCase());
  return name(a) === name(b);
}

/** Links to files that are not there, followed one after the other, before it is a loop. */
const LINKS_MAX = 40;

/** `renames`: it is itself a link, to a name that differs by case alone. */
interface Real { path: string; exists: boolean; renames?: boolean }

/** What one request looks up on the disk. `folders`: each folder once, however many of the files are in it. */
interface Disk { cwd: string; chat: Promise<string>; folders: Map<string, Promise<Real | null>>; waitMs: number }

function realFolder(folder: string, disk: Disk): Promise<Real | null> {
  let found = disk.folders.get(folder);
  if (!found) {
    found = realPath(folder, disk);
    disk.folders.set(folder, found);
  }
  return found;
}

/** The real path of `target`, through its nearest existing folder and any link to a file that is not there yet; null when it cannot be told. */
async function realPath(target: string, disk: Disk, links = 0): Promise<Real | null> {
  if (otherShare(target, disk.cwd)) return null;
  try {
    return { path: await fs.realpath(target), exists: true };
  } catch {
    const parent = path.dirname(target);
    if (await fs.lstat(target).then(() => true, () => false)) {
      const leadsTo = links < LINKS_MAX ? await fs.readlink(target).catch(() => null) : null;
      if (leadsTo === null) return null;
      // A relative one starts from the folder the link is really in.
      const folder = await fs.realpath(parent).catch(() => null);
      return folder === null ? null : realPath(path.resolve(folder, leadsTo), disk, links + 1);
    }
    if (parent === target) return null;
    const folder = await realFolder(parent, disk);
    return folder && { path: path.join(folder.path, path.basename(target)), exists: false };
  }
}

/** The same for a file: in a folder that is not there, it is not there either. */
async function realFile(target: string, disk: Disk): Promise<Real | null> {
  const folder = path.dirname(target) === target || otherShare(target, disk.cwd) ? null : await realFolder(path.dirname(target), disk);
  if (folder && !folder.exists) return { path: path.join(folder.path, path.basename(target)), exists: false };
  const real = await realPath(target, disk);
  const [name, realName] = [path.basename(target), path.basename(real?.path ?? target)];
  if (!real || name.normalize() === realName.normalize() || !samePath(name, realName)) return real;
  // On a disk that tells case apart these are two files.
  return { ...real, renames: await fs.lstat(target).then((stat) => stat.isSymbolicLink(), () => false) };
}

/** `shown`: relative to the chat's folder when inside it, and with the file a link leads to. `paths`: as written, and really. `leadsTo`: the real one, through a link. `late`: the disk did not say in time. */
interface Place { inside: boolean; exists: boolean | undefined; shown: string; paths: string[]; leadsTo?: string; late?: boolean }

async function placeOf(file: string, disk: Disk): Promise<Place> {
  const { cwd, chat } = disk;
  const target = path.resolve(cwd, plain(file));
  const unknown: Place = { inside: false, exists: undefined, shown: pathText(file), paths: [file, target] };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), disk.waitMs); });
  try {
    const found = await Promise.race([Promise.all([realFile(target, disk), chat]), late]);
    if (!found) return { ...unknown, late: true };
    if (!found[0]) return unknown;
    const [real, root] = [found[0], found[1]];
    const below = path.relative(root, real.path);
    const inside = below !== '..' && !below.startsWith(`..${path.sep}`) && !path.isAbsolute(below);
    const fromChat = path.relative(cwd, target);
    const written = inside && !fromChat.startsWith('..') ? fromChat || file : file;
    const leads = inside ? below || real.path : real.path;
    // A link above the chat's folder alone is none of the file's.
    const linked = real.renames || (!samePath(target, real.path) && !samePath(fromChat, below));
    return { inside, exists: real.exists, shown: linked ? `${pathText(written)} → ${pathText(leads)}` : pathText(written), paths: [file, target, real.path], ...(linked ? { leadsTo: real.path } : {}) };
  } catch {
    return unknown;
  } finally {
    clearTimeout(timer);
  }
}

type Links = NonNullable<ApprovalRequest['links']>;

/** One file as one line: `Edit src/a.ts, +3 −1`, `Write src/a.ts, 40 lines, replaces the file`. */
async function fileLine(edit: PhoneFileEdit, disk: Disk): Promise<{ line: string; inside: boolean; paths: string[]; links: Links; late: boolean }> {
  const [from, to] = await Promise.all([placeOf(edit.path, disk), edit.movePath === undefined ? undefined : placeOf(edit.movePath, disk)]);
  // Shown as it is written, and not as this daemon would read it.
  const unclear = { inside: false, exists: undefined, leadsTo: undefined };
  if (edit.unclear || windowsMayReadOtherwise(edit.path)) Object.assign(from, unclear, { shown: pathText(edit.path) });
  if (to && edit.movePath !== undefined && windowsMayReadOtherwise(edit.movePath)) Object.assign(to, unclear, { shown: pathText(edit.movePath) });
  const verb = edit.kind === 'write' ? 'Write' : edit.kind === 'delete' ? 'Delete' : to ? 'Move' : 'Edit';
  const { added, removed } = edit;
  const size = edit.kind === 'edit'
    ? [...(edit.part ? [edit.part] : []), ...(added === undefined || removed === undefined ? [] : [added || removed ? `${edit.atMost ? 'up to ' : ''}+${added} −${removed}` : 'line breaks only'])]
    : [lines((edit.kind === 'write' ? added : removed) ?? 0)];
  const over = edit.kind === 'write' || edit.creates ? from : to;
  return {
    line: [
      `${verb} ${from.shown}${to ? ` to ${to.shown}` : ''}`,
      ...size,
      ...(edit.everywhere ? ['in every place'] : []),
      ...(!over ? [] : over.exists ? ['replaces the file'] : over.exists === undefined ? ['may replace a file'] : to ? [] : ['new file']),
    ].join(', '),
    inside: from.inside && (to?.inside ?? true) && !pathBreaksLine(edit.path + (edit.movePath ?? '')),
    paths: [...from.paths, ...(to?.paths ?? [])],
    links: [[edit.path, from.leadsTo], [edit.movePath, to?.leadsTo]].flatMap(([written, leadsTo]) => (written && leadsTo ? [{ path: written, leadsTo }] : [])),
    late: !!from.late || !!to?.late,
  };
}

/** `critical`: one of the files is, by its path alone. `late`: where one leads was not known in time. */
export interface PhoneRequest { summary: string; phoneText: string; viewOnly: boolean; critical: boolean; links: Links; late: boolean }

/** The text a phone shows for a permission, its short form for every other place, and whether the phone may only look and deny. */
export async function phoneRequest(
  decision: Extract<ChatV2DriverDecision, { kind: 'permission' }>,
  cwd: string,
  waitMs = PATH_CHECK_MS,
): Promise<PhoneRequest> {
  const { request, files } = decision;
  // The chat's folder, looked up once for all files. Each of them takes a failure for itself.
  const chat = fs.realpath(cwd);
  chat.catch(() => undefined);
  const disk: Disk = { cwd, chat, folders: new Map(), waitMs };
  const named = files ? await Promise.all(files.edits.map((edit) => fileLine(edit, disk))) : [];
  const asked = files ? [...named.map((file) => file.line), ...files.rest].join('\n') : request.text;
  const { text, whole } = nativeText(asked);
  const paths = named.flatMap((file) => file.paths);
  const away = named.some((file) => !file.inside) || (decision.folder !== undefined && (windowsMayReadOtherwise(decision.folder) || !(await placeOf(decision.folder, disk)).inside));
  return {
    // One line: a break is a mark there, not nothing.
    summary: (files ? asked : decision.summary).slice(0, 1_000).trim().replace(/\n/g, ' ↵ ').replace(/\t/g, ' '),
    phoneText: text,
    viewOnly: !whole || request.unsandboxed === true || decision.phonePartial === true || away || asked.includes(UNWRITTEN),
    critical: paths.some(isSelfRunningPath) || gateInputIsCritical({ tool_input: paths }),
    links: named.flatMap((file) => file.links),
    late: named.some((file) => file.late),
  };
}
