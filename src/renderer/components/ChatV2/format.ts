// Adapted from MonoCode (hardbeat920/monocode@6bd432ca, src/features/sessions/ui/AgentTranscript.tsx), MIT License, Copyright (c) 2026 Nick
//
// Turn footer wording: `<model> worked for 2m 5s · 3:41 PM`.
import { claudeModelLabel } from '../../../shared/claudeModels';
import { HARNESS_TITLE, type HarnessId } from '../../../shared/chatv2/session';
import { S } from './strings';

export function formatElapsed(elapsedMs: number | null | undefined): string | null {
  if (elapsedMs == null) return null;
  const totalSec = Math.max(1, Math.round(elapsedMs / 1000));
  return S.elapsed(Math.floor(totalSec / 60), totalSec % 60);
}

/** Wall-clock stamp for a finished turn, in the reader's own locale. */
export function formatClockTime(epochMs: number): string {
  return new Date(epochMs).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/** The model a turn ran on, as people call it ('' = the agent's default). */
export function turnModelLabel(harness: HarnessId, modelId: string | undefined): string {
  if (!modelId) return HARNESS_TITLE[harness];
  return harness === 'claude' ? claudeModelLabel(modelId) : modelId;
}

export function formatWorkingDuration(elapsedMs: number | null, modelName: string, done: boolean): string {
  const elapsed = formatElapsed(elapsedMs);
  if (!done && elapsed != null) return S.workingFor(modelName, elapsed);
  const verb = done ? 'worked' : 'working';
  if (elapsed == null) return done ? `${modelName} ${verb}` : `${modelName} ${verb}…`;
  return `${modelName} ${verb} for ${elapsed}`;
}

// A finished call reads in the past tense ("Edited a.ts"); "Read" is both.
const PAST: Record<string, string> = { Read: 'read', Edit: 'edited', Write: 'wrote', Delete: 'deleted', Move: 'moved', Find: 'searched', Fetch: 'fetched', Run: 'ran', List: 'listed' };
// A call in flight that already has a verb reads in the present ("Reading a.ts", not "Running Read a.ts").
const PRESENT: Record<string, string> = { Read: 'reading', Edit: 'editing', Write: 'writing', Delete: 'deleting', Move: 'moving', Find: 'searching', Fetch: 'fetching', List: 'listing' };

/**
 * A tool title split for the two-tone line: the verb (semibold) and what it
 * acted on. A raw shell command has no verb of its own, so it gets one; a
 * call still in flight reads "Running <command or tool>".
 */
export function toolLabelParts(title: string, opts: { command: boolean; running: boolean }): { verb: string; object: string } {
  const text = title.trim();
  const space = text.search(/\s/);
  const first = space < 0 ? text : text.slice(0, space);
  const object = space < 0 ? '' : text.slice(space).trim();
  if (opts.running) return !opts.command && PRESENT[first] ? { verb: S.verb(PRESENT[first]), object } : { verb: S.verb('running'), object: text };
  if (opts.command) return { verb: S.verb('ran'), object: text };
  return { verb: PAST[first] ? S.verb(PAST[first]) : first, object };
}

/** An absolute path for a preview path the agent may have given relative to its cwd. */
export function absolutePath(path: string, cwd: string): string {
  if (/^(\/|[A-Za-z]:[\\/]|\\\\)/.test(path) || !cwd) return path;
  return `${cwd.replace(/[\\/]+$/, '')}/${path.replace(/^\.\//, '')}`;
}

export { relativeToCwd } from '../../../shared/chatv2/paths';
