// wmux's entries in the `hooks` key of a CLI's JSON settings file (the
// `settings-hooks-key` strategy: Qwen Code, Gemini CLI). Pure: text in, text
// or a refusal out; compatHookInstall.ts reads and writes the file.
//
// The settings file is the user's. wmux owns only the leaves it wrote: a
// command hook named `wmux` whose command the caller's `owned` test accepts
// (the shared bridge for this flavour). Everything else stays as it was:
// other keys, other hooks, other groups, the order of events. A group wmux
// added holds only its own leaf and no matcher (lifecycle events match all).
//
// A file that is not plain JSON (comments, trailing commas) or whose `hooks`
// is not an object of arrays is never rewritten: install answers with the
// entries to add by hand, status reads it as malformed. Keys the caller names
// as settings rather than events (`nonEventKeys`: Gemini CLI's pre-0.26
// `hooks.enabled`) are not arrays; they are skipped and kept as they are.

/** The name every wmux leaf carries. */
export const WMUX_HOOK_NAME = 'wmux';

export type JsonHookEventState = 'absent' | 'current' | 'stale';

export type JsonHookPlan =
  | { kind: 'write'; text: string | null }
  | { kind: 'manual'; lines: readonly string[] }
  | { kind: 'malformed' };

type Leaf = Record<string, unknown>;
type Group = { hooks?: unknown } & Record<string, unknown>;

function safeReviver(key: string, value: unknown): unknown {
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
  return value;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The parsed settings and their `hooks`, or null when the file is not one
 *  wmux edits (not JSON, not an object, `hooks` not an object of arrays apart
 *  from `nonEventKeys`, whose values stay in `hooks` untouched). */
function parse(text: string | null, nonEventKeys: readonly string[]): { root: Record<string, unknown>; hooks: Record<string, unknown[]> } | null {
  if (text === null || text.trim() === '') return { root: {}, hooks: {} };
  let root: unknown;
  try {
    root = JSON.parse(text, safeReviver);
  } catch {
    return null;
  }
  if (!isObject(root)) return null;
  if (root.hooks === undefined) return { root, hooks: {} };
  if (!isObject(root.hooks)) return null;
  for (const [key, groups] of Object.entries(root.hooks)) {
    if (nonEventKeys.includes(key)) continue;
    if (!Array.isArray(groups) || groups.some((g) => !isObject(g) || (g.hooks !== undefined && !Array.isArray(g.hooks)))) return null;
  }
  return { root, hooks: root.hooks as Record<string, unknown[]> };
}

/** wmux's leaf for one event. */
export function jsonHookLeaf(command: string, timeout: number): Leaf {
  return { type: 'command', command, name: WMUX_HOOK_NAME, timeout };
}

function isOwnedLeaf(leaf: unknown, owned: (command: string) => boolean): boolean {
  return isObject(leaf) && leaf.name === WMUX_HOOK_NAME && leaf.type === 'command' && typeof leaf.command === 'string' && owned(leaf.command);
}

const leavesOf = (group: unknown): unknown[] => (isObject(group) && Array.isArray(group.hooks) ? group.hooks : []);

/** Each registered event's state, or null when the file is not one wmux edits. */
export function inspectJsonHooks(
  text: string | null,
  events: readonly string[],
  leafFor: (event: string) => Leaf,
  owned: (command: string) => boolean,
  nonEventKeys: readonly string[] = [],
): Record<string, JsonHookEventState> | null {
  const parsed = parse(text, nonEventKeys);
  return parsed ? eventStates(parsed.hooks, events, leafFor, owned) : null;
}

function eventStates(
  hooks: Record<string, unknown[]>,
  events: readonly string[],
  leafFor: (event: string) => Leaf,
  owned: (command: string) => boolean,
): Record<string, JsonHookEventState> {
  const out: Record<string, JsonHookEventState> = {};
  for (const event of events) {
    const mine = (hooks[event] ?? []).flatMap(leavesOf).filter((l) => isOwnedLeaf(l, owned));
    out[event] = mine.length === 0 ? 'absent' : mine.length === 1 && JSON.stringify(mine[0]) === JSON.stringify(leafFor(event)) ? 'current' : 'stale';
  }
  return out;
}

/** The groups of one event without wmux's leaves; a group left empty goes. */
function withoutOwned(groups: readonly unknown[], owned: (command: string) => boolean): unknown[] {
  const out: unknown[] = [];
  for (const group of groups) {
    const leaves = leavesOf(group);
    const kept = leaves.filter((l) => !isOwnedLeaf(l, owned));
    if (kept.length === leaves.length) out.push(group);
    else if (kept.length > 0) out.push({ ...(group as Group), hooks: kept });
  }
  return out;
}

function serialize(root: Record<string, unknown>): string {
  return `${JSON.stringify(root, null, 2)}\n`;
}

/** The text with wmux's leaf on every event (null text: nothing to change). */
export function planJsonHooksInstall(
  text: string | null,
  events: readonly string[],
  leafFor: (event: string) => Leaf,
  owned: (command: string) => boolean,
  nonEventKeys: readonly string[] = [],
): JsonHookPlan {
  const parsed = parse(text, nonEventKeys);
  if (!parsed) return { kind: 'manual', lines: manualLines(events, leafFor) };
  if (Object.values(eventStates(parsed.hooks, events, leafFor, owned)).every((v) => v === 'current')) return { kind: 'write', text: null };
  const hooks: Record<string, unknown[]> = { ...parsed.hooks };
  for (const event of events) {
    hooks[event] = [...withoutOwned(hooks[event] ?? [], owned), { hooks: [leafFor(event)] }];
  }
  return { kind: 'write', text: serialize({ ...parsed.root, hooks }) };
}

/** The text without wmux's leaves (null text: nothing to change). */
export function planJsonHooksRemove(
  text: string | null,
  events: readonly string[],
  owned: (command: string) => boolean,
  nonEventKeys: readonly string[] = [],
): JsonHookPlan {
  if (text === null) return { kind: 'write', text: null };
  const parsed = parse(text, nonEventKeys);
  if (!parsed) return { kind: 'malformed' };
  let changed = false;
  const hooks: Record<string, unknown[]> = {};
  for (const [event, groups] of Object.entries(parsed.hooks)) {
    if (nonEventKeys.includes(event)) {
      hooks[event] = groups;
      continue;
    }
    const kept = events.includes(event) ? withoutOwned(groups, owned) : groups;
    if (kept.length !== groups.length || kept.some((g, i) => g !== groups[i])) changed = true;
    // An event wmux emptied goes; one the user left empty stays as it was.
    if (kept.length > 0 || groups.length === 0) hooks[event] = kept;
  }
  if (!changed) return { kind: 'write', text: null };
  const root = { ...parsed.root };
  if (Object.keys(hooks).length > 0) root.hooks = hooks;
  else delete root.hooks;
  return { kind: 'write', text: serialize(root) };
}

/** The entries to add by hand, one line per event. */
function manualLines(events: readonly string[], leafFor: (event: string) => Leaf): string[] {
  return events.map((event) => `"${event}": [{ "hooks": [${JSON.stringify(leafFor(event))}] }]`);
}
