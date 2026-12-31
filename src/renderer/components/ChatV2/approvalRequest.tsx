// What an approval asks, as its card shows it: the text the daemon wrote out
// (`ApprovalRequest`), read whole when the block holds a part of it, drawn so
// that every character of it can be seen, and followed to its end.
import type React from 'react';
import { Fragment, memo, useCallback, useMemo, useRef, useState } from 'react';
import type { ApprovalRequest } from '../../../shared/chatv2/session';
import { utf8Bytes } from '../../../shared/chatv2/limits';
import { splitHiddenCharacters } from '../../../shared/companyFile';
import { hasCriticalRisk, hasCriticalRiskIn } from '../../../shared/criticalPatterns';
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
  return S.approveTool(splitHiddenCharacters(tool).map((part, i) => (i % 2 ? mark(part) : part)).join(''));
}

// --- what can destroy ------------------------------------------------------

/** What only this card marks besides the shared list, which panes and phones go by too. */
const CARD_ONLY = /\brm\s+(?:-\w*[rf]|--recursive|--force)|\bgit\s+(?:clean\s+-\w*f|branch\s+-D)|\bmkfs\b|\bdd\s+if=|\bchmod\s+-R\b|\bsudo\b|\bkill(?:all)?\s+-9\b|>\s*\/dev\/(?:sd|disk)/i;

/** `git push` with `-f` later on its line; one look at each line. */
function pushesWithForce(text: string): boolean {
  return text.split('\n').some((line) => {
    const at = line.search(/\bgit\s+push\b/i);
    return at >= 0 && /\s-f\b/i.test(line.slice(at));
  });
}

/**
 * Whether the request names something that can destroy data or history: Deny
 * becomes the default. It never blocks. Of the agent's own file tools only the
 * path is read: a document that mentions `rm -rf` runs nothing.
 */
export function isDestructive(tool: string, text: string): boolean {
  const fields = requestFields(tool, text);
  if (FILE_TOOLS.has(tool)) return hasCriticalRisk(...strings(fields?.filter(([name]) => name.endsWith('_path')).map(([, value]) => value)));
  // The values as they are too: JSON writes a line break or a quote inside one as two characters.
  const texts = [text, ...strings(fields?.map(([, value]) => value))];
  return hasCriticalRiskIn(tool === 'PowerShell' ? 'powershell' : 'any', ...texts) || texts.some((each) => CARD_ONLY.test(each) || pushesWithForce(each));
}

function strings(value: unknown): string[] {
  const found: string[] = [];
  const left = [value];
  while (left.length) {
    const next = left.pop();
    if (typeof next === 'string') found.push(next);
    else if (next && typeof next === 'object') for (const inner of Object.values(next)) left.push(inner);
  }
  return found;
}

// --- what is said about it -------------------------------------------------

const KNOWN: ReadonlySet<string> = new Set<keyof ApprovalRequest>(['tool', 'text', 'complete', 'incomplete', 'unsandboxed', 'commandChars', 'bytes', 'digest']);

/** Why the text may not be all of it, a sentence each. A reason or a field this window does not know counts as one. */
export function requestNotes(request: ApprovalRequest): string[] {
  const said: Partial<Record<string, string>> = {
    loading: S.requestLoading, missing: S.requestMissing, 'unknown-field': S.requestUnknownField, 'may-carry-permissions': S.requestMayCarry,
  };
  const notes = (request.complete ? [] : request.incomplete ?? ['']).map((why) => said[why] ?? S.partOfRequest);
  if (Object.keys(request).some((key) => !KNOWN.has(key))) notes.push(S.partOfRequest);
  return [...new Set(notes)];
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

/** Whether the end of the text has been on the screen, past every box that clips it. Undefined until it was looked at. */
export function useSeenEnd(): [(end: HTMLElement | null) => void, boolean | undefined] {
  const [seen, setSeen] = useState<boolean>();
  const observer = useRef<IntersectionObserver | null>(null);
  const end = useCallback((el: HTMLElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    observer.current = new IntersectionObserver((entries) => {
      const now = entries.some((entry) => entry.isIntersecting);
      setSeen((was) => was || now);
    });
    observer.current.observe(el);
  }, []);
  return [end, seen];
}

// --- drawing it ------------------------------------------------------------

/** Marks drawn as their own element; past them the rest is one string with its marks inline. */
const MARKS_STYLED_MAX = 2000;

const mark = (c: string): string => `\u27e8U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}\u27e9`;

/** Text as it is, with each character a reader would not see (or that reorders what they see) shown as its code point. */
function Marked({ text }: { text: string }) {
  const parts = splitHiddenCharacters(text);
  const styled = parts.slice(0, 2 * MARKS_STYLED_MAX + 1);
  return (
    <>
      {styled.map((part, i) => (i % 2 ? <span key={i} data-hidden-char>{mark(part)}</span> : <Fragment key={i}>{part}</Fragment>))}
      {parts.slice(styled.length).map((part, i) => (i % 2 ? part : mark(part))).join('')}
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

/** A string as it is, unless its quotes say something: that it is empty or ends in a space, or (`string` unknown) that it is no number, list or flag. */
function fieldText(value: unknown, string: boolean, indent: boolean): string {
  if (typeof value !== 'string') {
    const line = JSON.stringify(value);
    return !indent || line.length <= SHORT_JSON ? line : JSON.stringify(value, null, 2);
  }
  if (value.includes('\n')) return value;
  return value === '' || /\s$/.test(value) || (!string && /^(?:true|false|null)$|^[-\d["{]/.test(value)) ? JSON.stringify(value) : value;
}

function Field({ name, label, kind, children }: { name: string; label: React.ReactNode; kind?: 'add' | 'del'; children: React.ReactNode }) {
  return (
    <div className="wmux-chatv2-field" data-field={name}>
      <span className="wmux-chatv2-field-name">{label}</span>
      <span className="wmux-chatv2-field-value" data-kind={kind}>{children}</span>
    </div>
  );
}

/** Memoized: the card draws again for its timer and its buttons, a long text does not. */
export const RequestText = memo(function RequestText({ tool, text, commandChars }: { tool: string; text: string; commandChars?: number }) {
  const fields = useMemo(() => requestFields(tool, text), [tool, text]);
  // The command, then what goes with it, apart: a line of a command can read like a field.
  if (commandChars !== undefined) {
    return (
      <>
        <Field name="command" label={S.fieldCommand}><Marked text={text.slice(0, commandChars)} /></Field>
        {text.length > commandChars && <Field name="options" label={S.fieldOptions}><Marked text={text.slice(commandChars + 1)} /></Field>}
      </>
    );
  }
  if (!fields) return <Marked text={text} />;
  const known = FILE_TOOLS.has(tool) ? fileFields() : {};
  return (
    <>
      {fields.map(([name, value]) => {
        const [label, kind] = known[name] ?? [];
        return (
          <Field key={name} name={name} kind={kind} label={label ?? <Marked text={/^[\w.-]+$/.test(name) ? name : JSON.stringify(name)} />}>
            <Marked text={fieldText(value, !!label, text.startsWith('{\n'))} />
          </Field>
        );
      })}
    </>
  );
});

/** The fields of the agent's own file tools that have a name in the reader's language. */
const fileFields = (): Partial<Record<string, [string, ('add' | 'del')?]>> => ({
  file_path: [S.fieldFile], notebook_path: [S.fieldFile], old_string: [S.fieldBefore, 'del'], new_string: [S.fieldAfter, 'add'], content: [S.fieldContent],
});

export function sizeText(bytes: number): string {
  const kb = Math.max(1, Math.round(bytes / 1024));
  return kb < 1024 ? `${kb} KB` : `${(kb / 1024).toFixed(1)} MB`;
}
