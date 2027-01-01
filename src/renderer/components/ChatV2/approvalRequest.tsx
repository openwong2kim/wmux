// What an approval asks, as its card shows it: the text the daemon wrote out
// (`ApprovalRequest`), read whole when the block holds a part of it, drawn so
// that every character of it can be seen, and followed to its end.
import type React from 'react';
import { Fragment, memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ApprovalRequest } from '../../../shared/chatv2/session';
import { utf8Bytes } from '../../../shared/chatv2/limits';
import { quotePath } from '../../../shared/chatv2/paths';
import { splitHiddenCharacters } from '../../../shared/companyFile';
import { hasCriticalRisk, hasCriticalRiskIn } from '../../../shared/criticalPatterns';
import { isSelfRunningPath } from '../../../shared/selfRunningPaths';
import type { BodyRead } from './controller';
import { S } from './strings';

/** The daemon's fixed names (`ApprovalRequest.tool`). A connector's always starts with `mcp__`. */
const SHELLS: ReadonlySet<string> = new Set(['Bash', 'PowerShell', 'Shell', 'Shell input']);
const FILE_TOOLS: ReadonlySet<string> = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

export const isShell = (tool: string): boolean => SHELLS.has(tool);

export function requestTitle(tool: string): string {
  if (tool === 'Shell input') return S.approveInput;
  if (SHELLS.has(tool)) return S.approveCommand;
  if (FILE_TOOLS.has(tool)) return S.approveEdit;
  if (tool === 'Permissions') return S.approvePermissions;
  return S.approveTool(piecesOf(tool).map((piece) => piece.text).join(''));
}

// --- what can destroy ------------------------------------------------------

/** What only this card marks besides the shared list, which panes and phones go by too: common enough there to cry wolf. */
const CARD_ONLY = /\brm\s+(?:-\w*[rf]|--recursive|--force)|\bchmod\s+-R\b|\bsudo\b|\bkill(?:all)?\s+-9\b/i;

/**
 * Whether the request names something that can destroy data or history: Deny
 * becomes the default. It never blocks. Of the agent's own file tools only the
 * path is read: a document that mentions `rm -rf` runs nothing, and a git hook
 * or an agent's settings run by themselves.
 */
export function isDestructive(tool: string, text: string, links?: Links): boolean {
  const fields = requestFields(tool, text);
  if (FILE_TOOLS.has(tool)) return hasCriticalRisk(...changedPaths(tool, text, links)) || runsByItself(tool, text, links);
  // The values as they are too: JSON writes a line break or a quote inside one as two characters.
  const texts = [text, ...strings(fields?.map(([, value]) => value))];
  return hasCriticalRiskIn(tool === 'PowerShell' ? 'powershell' : 'any', ...texts) || texts.some((each) => CARD_ONLY.test(each));
}

type Links = NonNullable<ApprovalRequest['links']>;

/** Whether a file the request changes runs by itself, or decides what does. */
export function runsByItself(tool: string, text: string, links?: Links): boolean {
  return FILE_TOOLS.has(tool) && changedPaths(tool, text, links).some(isSelfRunningPath);
}

/** The files a file tool's request names: in its path field, or each on a line of its own (`fileChangeRequest` in codexProtocol.ts). And where a link leads. */
function changedPaths(tool: string, text: string, links: Links = []): string[] {
  const fields = requestFields(tool, text);
  const real = links.map((link) => link.leadsTo);
  if (fields) return real.concat(strings(fields.filter(([name]) => name.endsWith('_path')).map(([, value]) => value)));
  return real.concat([...text.matchAll(/^(?:Create or replace|Delete|Edit) (.+)$/gm)]
    .flatMap(([, named]) => named.replace(/ \(created or replaced\)$/, '').split(' → ').map((path) => path.replace(/^"|"$/g, ''))));
}

/** Every string inside a value; `names`: what its fields are called as well. */
function strings(value: unknown, names = false): string[] {
  const found: string[] = [];
  const left = [value];
  while (left.length) {
    const next = left.pop();
    if (typeof next === 'string') found.push(next);
    else if (next && typeof next === 'object') for (const [name, inner] of Object.entries(next)) { left.push(inner); if (names && !Array.isArray(next)) found.push(name); }
  }
  return found;
}

// --- what is said about it -------------------------------------------------

const KNOWN: ReadonlySet<string> = new Set<keyof ApprovalRequest>(['tool', 'text', 'complete', 'incomplete', 'unsandboxed', 'commandChars', 'links', 'bytes', 'digest']);

/** Why the text may not be all of it, a sentence each. A reason or a field this window does not know counts as one. */
export function requestNotes(request: ApprovalRequest): string[] {
  const said = new Map<string, string>([
    ['loading', S.requestLoading], ['missing', S.requestMissing], ['unknown-field', S.requestUnknownField], ['may-carry-permissions', S.requestMayCarry], ['too-long', S.requestTooLong],
    ['links-unchecked', S.requestLinksUnchecked],
  ]);
  const notes = (request.complete ? [] : request.incomplete ?? ['']).map((why) => said.get(why) ?? S.partOfRequest);
  if (Object.keys(request).some((key) => !KNOWN.has(key))) notes.push(S.partOfRequest);
  return [...new Set(notes)];
}

/** Ten empty lines, or as many blanks in a row: they push what follows out of view. */
const WIDE_GAP = /\n(?:[ \t\r]*\n){10}|[ \t]{200}/;

/** The fields of the agent's own file tools. */
const FILE_TOOL_FIELDS: Record<string, readonly string[]> = {
  Edit: ['file_path', 'old_string', 'new_string', 'replace_all'],
  MultiEdit: ['file_path', 'edits'],
  Write: ['file_path', 'content'],
  NotebookEdit: ['notebook_path', 'new_source', 'cell_id', 'cell_type', 'edit_mode'],
};

/** What a shell call may carry without a second look. */
const PLAIN_OPTION = /^(?:timeout|run_in_background): [\w.]+$/;

/**
 * Whether a whole request that is not red has to be seen to its end, because of
 * how it is made: several things are asked one after the other, a part is
 * missing or not known, or the text (the name of a field too) hides something. Any other may be allowed
 * with lines still below.
 */
export function endMatters(request: ApprovalRequest, text: string): boolean {
  const { tool, complete, incomplete, commandChars } = request;
  // What a connector sends cannot be taken back.
  if (tool === 'Permissions' || tool.startsWith('mcp__')) return true;
  if (!complete && (incomplete ?? ['missing']).some((why) => why !== 'may-carry-permissions' && why !== 'links-unchecked')) return true;
  if (Object.keys(request).some((key) => !KNOWN.has(key))) return true;
  if (commandChars !== undefined && !text.slice(commandChars + 1).split('\n').every((line) => PLAIN_OPTION.test(line))) return true;
  const fields = requestFields(tool, text);
  // A change written out as a text names each file on a line of its own; a line of a diff starts with its mark.
  if (FILE_TOOLS.has(tool) && !fields && (text.match(/^(?:Create or replace|Delete|Edit) /gm)?.length ?? 0) > 1) return true;
  if (fields && FILE_TOOLS.has(tool) && fields.some(([name]) => !FILE_TOOL_FIELDS[tool]?.includes(name))) return true;
  const plain = windowsLineEnds(tool, text);
  const values = fields ? fields.flatMap(([name, value]) => [name, ...strings(value, true)]) : [text];
  return values.some((value) => WIDE_GAP.test(value) || piecesOf(plain ? value.replaceAll('\r\n', '\n') : value).some((piece) => piece.kind === 'mark'));
}

// --- reading it whole ------------------------------------------------------

export type ReadBody = (blockId: string, field: 'request', offset: number, digest: string) => Promise<BodyRead | null>;

export interface WholeRequest {
  /** What can be shown now: the block's part, or what was read. */
  text: string;
  /** The block holds only a part of it. */
  cut: boolean;
  /** `text` is all of it: its size is the one the daemon gave. */
  whole: boolean;
  /** `rest`: a very long one stopped on the way and goes on when asked. */
  state: 'idle' | 'loading' | 'failed' | 'rest';
  load: () => void;
}

/** One request's text. The caller is keyed on its digest, so a text raised again starts over. */
export function useWholeRequest(blockId: string, request: ApprovalRequest | undefined, readBody: ReadBody | undefined): WholeRequest {
  const cut = useMemo(() => !!request && utf8Bytes(request.text) !== request.bytes, [request]);
  const [read, setRead] = useState<{ text: string; next: number; state: WholeRequest['state']; whole: boolean }>({ text: '', next: 0, state: 'idle', whole: false });
  const load = () => {
    if (!request || read.state === 'loading' || read.whole) return;
    setRead({ ...read, state: 'loading' });
    void (readBody?.(blockId, 'request', read.next, request.digest) ?? Promise.resolve(null)).catch(() => null).then((page) => {
      const text = read.text + (page?.text ?? '');
      if (!page || page.stopped) {
        setRead({ text, next: page?.nextOffset ?? read.next, state: page?.stopped === 'limit' ? 'rest' : 'failed', whole: false });
        return;
      }
      const whole = utf8Bytes(text) === request.bytes;
      // Another size than announced: nothing of it counts, and the next try starts over.
      setRead(whole ? { text, next: 0, state: 'idle', whole } : { text: '', next: 0, state: 'failed', whole });
    });
  };
  return { text: read.text || (request?.text ?? ''), cut, whole: !cut || read.whole, state: read.state, load };
}

/** Whether the end of something has been on the screen, past every box that clips it. Undefined until it was looked at. */
export function useSeenEnd(isEnd: (end: HTMLElement) => boolean = () => true): [(end: HTMLElement | null) => void, boolean | undefined] {
  const [seen, setSeen] = useState<boolean>();
  const stop = useRef<() => void>(() => undefined);
  const end = useCallback((el: HTMLElement | null) => {
    stop.current();
    stop.current = () => undefined;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    let again: ReturnType<typeof setInterval> | undefined;
    const observer = new IntersectionObserver((entries) => {
      clearInterval(again);
      const inView = !!entries.at(-1)?.isIntersecting;
      const look = () => {
        const now = inView && isEnd(el);
        if (now) clearInterval(again);
        setSeen((was) => was || now);
      };
      // In view, but not the end of the text as it is laid out now: a wider pane can change that.
      if (inView && !isEnd(el)) again = setInterval(look, 300);
      look();
    });
    observer.observe(el);
    stop.current = () => { clearInterval(again); observer.disconnect(); };
  }, []);
  return [end, seen];
}

/**
 * Whether `end`, drawn after a text, is where the text ends: the engine stops
 * laying out past a height, and then puts what follows over what it left out.
 * Nothing may be cut off sideways either.
 */
export function textEndsAt(end: HTMLElement): boolean {
  const box = end.parentElement;
  if (!box || box.scrollWidth > box.clientWidth + 1) return false;
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  walker.currentNode = end;
  for (let node = walker.previousNode(); node; node = walker.previousNode()) {
    const last = (node.nodeValue ?? '').trimEnd().length;
    if (!last) continue;
    const range = document.createRange();
    range.setStart(node, last - 1);
    range.setEnd(node, last);
    const at = range.getBoundingClientRect();
    // The rectangle is as high as the font, which can reach past its line: half of what it has more.
    const line = parseFloat(getComputedStyle(node.parentElement ?? box).lineHeight) || at.height;
    const over = Math.max(0, (at.height - line) / 2);
    return at.height > 0 && at.bottom - over <= end.getBoundingClientRect().top + 1;
  }
  return true;
}

// --- drawing it ------------------------------------------------------------

/** Pieces drawn as their own element; past them the rest is one string with its marks inline. */
const PIECES_STYLED_MAX = 6000;

const mark = (c: string): string => `\u27e8U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}\u27e9`;

/** Blanks that are no space to a shell, and a carriage return wherever it stands (splitHiddenCharacters takes CRLF for a line end). */
const OTHER_BLANKS = /([\r\u2800]|(?! )\p{Zs})/u;
/** A word of a right-to-left script, or the blanks a line ends in. */
const WORD_OR_TAIL = /([\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]+|(?<![ \t])[ \t]+(?=\n|$))/u;

/** What one drawn character may take in UTF-16 units. A longer one never wraps, and the text past the edge is lost. */
const CLUSTER_MAX = 16;
const MAY_CLUSTER = /[\u0080-\uffff]{16,}/;
const clusters = new Intl.Segmenter('en', { granularity: 'grapheme' });

type Piece = { kind: 'text' | 'mark' | 'rtl' | 'tail' | 'break'; text: string };

/** `breaks`: each line end gets a sign, so a line that only wrapped does not pass for one. */
function piecesOf(text: string, breaks = false): Piece[] {
  const pieces: Piece[] = [];
  const add = (kind: Piece['kind'], part: string) => { if (part) pieces.push({ kind, text: part }); };
  /** A drawn character of more parts than any script needs: its first parts, then the others as their code points. */
  const addDrawn = (kind: 'text' | 'rtl', part: string) => {
    if (!MAY_CLUSTER.test(part)) { add(kind, part); return; }
    let from = 0;
    for (const { segment, index } of clusters.segment(part)) {
      if (segment.length <= CLUSTER_MAX) continue;
      let kept = '';
      const rest: string[] = [];
      for (const c of segment) if (!rest.length && kept.length + c.length <= CLUSTER_MAX) kept += c; else rest.push(c);
      add(kind, part.slice(from, index) + kept);
      for (const c of rest) add('mark', mark(c));
      from = index + segment.length;
    }
    add(kind, part.slice(from));
  };
  const addText = (part: string) => {
    if (!breaks) { addDrawn('text', part); return; }
    // The sign itself, written in the text, is no line end.
    part.split(/(\n|\u21b5)/).forEach((line, i) => (i % 2 === 0 ? addDrawn('text', line) : add(line === '\n' ? 'break' : 'mark', line === '\n' ? line : mark(line))));
  };
  text.split(OTHER_BLANKS).forEach((outer, i) => {
    if (i % 2) { add('mark', mark(outer)); return; }
    splitHiddenCharacters(outer).forEach((inner, j) => {
      if (j % 2) { add('mark', mark(inner)); return; }
      inner.split(WORD_OR_TAIL).forEach((part, k) => {
        if (k % 2 === 0) addText(part);
        else if (/^[ \t]/.test(part)) add('tail', part);
        else addDrawn('rtl', part);
      });
    });
  });
  return pieces;
}

/**
 * Text as it is and in its own order: a character a reader would not see is
 * shown as its code point, blanks at a line's end are tinted, and each
 * right-to-left word stands on its own, so two of them do not change places.
 */
export function Marked({ text, breaks }: { text: string; breaks?: boolean }) {
  const pieces = piecesOf(text, breaks);
  const rest = pieces.slice(PIECES_STYLED_MAX);
  return (
    <>
      {pieces.slice(0, PIECES_STYLED_MAX).map((piece, i) => {
        if (piece.kind === 'mark') return <span key={i} data-hidden-char>{piece.text}</span>;
        if (piece.kind === 'tail') return <span key={i} data-blank-tail>{piece.text}</span>;
        if (piece.kind === 'rtl') return <bdi key={i}>{piece.text}</bdi>;
        if (piece.kind === 'break') return <Fragment key={i}><span data-line-break />{piece.text}</Fragment>;
        return <Fragment key={i}>{piece.text}</Fragment>;
      })}
      {rest.length > 0 && <bdo dir="ltr">{rest.map((piece) => (piece.kind === 'break' ? '\u21b5\n' : piece.text)).join('')}</bdo>}
    </>
  );
}

/** The input's fields, when `text` is a JSON object and nothing else: writing them out again gives the same text (compact when the daemon found it too large to indent). */
export function requestFields(tool: string, text: string): Array<[string, unknown]> | null {
  if (SHELLS.has(tool) || !text.startsWith('{')) return null;
  try {
    const input = JSON.parse(text) as Record<string, unknown>;
    const fields = Object.entries(input);
    return fields.length && (JSON.stringify(input, null, 2) === text || JSON.stringify(input) === text) ? fields : null;
  } catch { return null; }
}

const SHORT_JSON = 80;

/** The fields of a file tool that are a file's text. */
const FILE_TEXTS: ReadonlySet<string> = new Set(['old_string', 'new_string', 'content']);

/** A value up to this long stands above the longer ones. */
const SHORT_VALUE = 200;

/** Where a field stands: a file's path, then what is short, then the long ones, the longest last. A file's own texts keep their order. */
function fieldRank(tool: string, [name, value]: [string, unknown]): number {
  if (FILE_TOOLS.has(tool) && (name === 'file_path' || name === 'notebook_path')) return 0;
  if (FILE_TOOLS.has(tool) && FILE_TEXTS.has(name)) return Infinity;
  const shown = typeof value === 'string' ? value : JSON.stringify(value);
  return shown.length > SHORT_VALUE || shown.includes('\n') ? 1 + shown.length : 1;
}

/** A string as it is, unless its quotes say something: that it is empty, ends in a space or has quotes of its own, or (`string` unknown) that it is no number, list or flag. */
function fieldText(value: unknown, string: boolean, indent: boolean): string {
  if (typeof value !== 'string') {
    const line = JSON.stringify(value);
    return !indent || line.length <= SHORT_JSON ? line : JSON.stringify(value, null, 2);
  }
  if (value.includes('\n')) return value;
  return value === '' || value.startsWith('"') || /\s$/.test(value) || (!string && /^(?:true|false|null)$|^[-\d[{]/.test(value)) ? JSON.stringify(value) : value;
}

/** A file's path as it is, in quotes where its ends would not show. Never as JSON, which doubles a backslash. */
const pathField = (path: string): string => (/^\s|\s$|^"|^$/.test(path) ? quotePath(path) : path);

function Field({ name, label, kind, children }: { name: string; label: React.ReactNode; kind?: 'add' | 'del'; children: React.ReactNode }) {
  return (
    <div className="wmux-chatv2-field" data-field={name}>
      <span className="wmux-chatv2-field-name">{label}</span>
      <span className="wmux-chatv2-field-value" data-kind={kind}>{children}</span>
    </div>
  );
}

/** The file a link leads to, after the path as it is written. */
const LeadsTo = ({ path }: { path: string }) => <span data-leads-to>{' → '}<Marked text={path} /></span>;

/**
 * Whether an edit's texts have Windows line ends and no other: the card says so
 * once instead of marking every line. Texts that differ in their line ends keep
 * the marks, and so does everything that is not a file's text: a path, or a
 * command, where a carriage return changes what runs.
 */
export function windowsLineEnds(tool: string, text: string): boolean {
  if (!FILE_TOOLS.has(tool)) return false;
  const broken = strings(requestFields(tool, text)?.filter(([name]) => FILE_TEXTS.has(name)).map(([, value]) => value)).filter((value) => /[\r\n]/.test(value));
  return broken.length > 0 && broken.every((value) => !/\r(?!\n)|(?<!\r)\n/.test(value));
}

/** Memoized: the card draws again for its timer and its buttons, a long text does not. */
export const RequestText = memo(function RequestText({ tool, text, commandChars, links, plainLineEnds = false }: { tool: string; text: string; commandChars?: number; links?: Links; plainLineEnds?: boolean }) {
  const fields = useMemo(() => requestFields(tool, text), [tool, text]);
  // The command, then what goes with it, apart: a line of a command can read like a field.
  if (commandChars !== undefined) {
    return (
      <>
        <Field name="command" label={S.fieldCommand}><Marked text={text.slice(0, commandChars)} breaks /></Field>
        {text.length > commandChars && <Field name="options" label={S.fieldOptions}><Marked text={text.slice(commandChars + 1)} breaks /></Field>}
      </>
    );
  }
  if (!fields) {
    return (
      <>
        {links?.map(({ path, leadsTo }) => <Field key={path} name="link" label={S.fieldFile}><Marked text={path} /><LeadsTo path={leadsTo} /></Field>)}
        <Marked text={text} breaks={SHELLS.has(tool)} />
      </>
    );
  }
  // The agent chooses the order of its fields. What a long text is for, or goes to, stands above it.
  const ordered = fields.map((field) => ({ field, at: fieldRank(tool, field) })).sort((a, b) => a.at - b.at).map(({ field }) => field);
  // A map: a field can have any name, `constructor` too, and one named like a label here (`File`) keeps its quotes.
  const known = FILE_TOOLS.has(tool) ? fileFields() : new Map<string, FieldName>();
  return (
    <>
      {ordered.map(([name, given]) => {
        const value = plainLineEnds && typeof given === 'string' && FILE_TEXTS.has(name) ? given.replaceAll('\r\n', '\n') : given;
        const [label, kind] = known.get(name) ?? [];
        const shown = typeof value === 'string' && FILE_TOOLS.has(tool) && name.endsWith('_path') ? pathField(value) : fieldText(value, !!label, text.startsWith('{\n'));
        // A last line end shows as nothing: it gets a sign of its own.
        const ended = shown === value && shown.endsWith('\n');
        return (
          <Field key={name} name={name} kind={kind} label={label ?? <Marked text={known.size === 0 && /^[\w.-]+$/.test(name) ? name : JSON.stringify(name)} />}>
            <Marked text={ended ? shown.slice(0, -1) : shown} breaks={typeof given === 'string' && !FILE_TOOLS.has(tool)} />
            {ended && <span data-hidden-char>{'\u21b5'}</span>}
            {name.endsWith('_path') && links?.filter((link) => link.path === given).map((link) => <LeadsTo key={link.path} path={link.leadsTo} />)}
          </Field>
        );
      })}
    </>
  );
});

type FieldName = [label: string, kind?: 'add' | 'del'];

/** The fields of the agent's own file tools that have a name in the reader's language. */
const fileFields = (): Map<string, FieldName> => new Map<string, FieldName>([
  ['file_path', [S.fieldFile]], ['notebook_path', [S.fieldFile]], ['old_string', [S.fieldBefore, 'del']], ['new_string', [S.fieldAfter, 'add']], ['content', [S.fieldContent]],
]);

export interface LinesOf {
  /** Lines still below what the box shows. */
  below: number;
  /** There were some: what says so keeps its place. */
  wasBelow: boolean;
  /** Lines the box has room for. */
  room: number;
}

/** What a box shows of its text, as its lines are high. Measured before the first paint, so what depends on it is laid out when the end is first looked for. */
export function useLinesOf(box: React.RefObject<HTMLElement | null>, text: string): LinesOf {
  const [lines, setLines] = useState<LinesOf>({ below: 0, wasBelow: false, room: 0 });
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => {
      const style = getComputedStyle(el);
      const high = parseFloat(style.lineHeight) || 22;
      const rest = el.scrollHeight - el.clientHeight - el.scrollTop - (parseFloat(style.paddingBottom) || 0);
      // A line counts once more than a sliver of it is hidden.
      const below = Math.max(0, Math.ceil((rest - 4) / high));
      const room = Math.floor((el.clientHeight - (parseFloat(style.paddingTop) || 0)) / high);
      setLines((was) => (was.below === below && was.room === room ? was : { below, wasBelow: was.wasBelow || below > 0, room }));
    };
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(el);
    return () => { el.removeEventListener('scroll', measure); observer?.disconnect(); };
  }, [box, text]);
  return lines;
}
