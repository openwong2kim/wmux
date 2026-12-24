// #3390: a delivery's paste left unsent in an agent's input box keeps every
// later delivery out of that pane, nothing written, until the box may be clear
// again: a turn started after it, the agent's session ended, or input reached
// the pane after it (the daemon's input count). No screen read clears it, and
// a turn's end does not (the turn-end reminder fires right then).

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RpcRouter } from '../../RpcRouter';
import { registerInputRpc } from '../input.rpc';
import { shownOf, type DeliveryPresence, type UnsentPaste } from '../../../../shared/deliveryPresence';
import { companyHireNotice } from '../../../../shared/company';
import { PENDING_PER_PANE_CAP, PENDING_TEXT_MAX } from '../../../../shared/heldDelivery';
import type { BrowserWindow } from 'electron';
import type { PTYManager } from '../../../pty/PTYManager';
import { sendToRenderer } from '../_bridge';
import { mentionNudgeSettled } from '../../../../renderer/hooks/channelMentionFlush';

vi.mock('../_bridge', () => ({ sendToRenderer: vi.fn() }));

const FREE = '⏺ Done.\n\n──────────\n❯ ';
const DIALOG = 'Do you want to proceed?\n\n❯ 1. Yes\n  2. No\n\nEsc to cancel';
const PROCESS: DeliveryPresence = { tier: 'process', slug: 'claude', input: 'full', bracketedPaste: true };
/** At the Enter: the box does not show this paste (Claude collapsed or scrolled it), so it is left there. */
const NOT_SHOWN: DeliveryPresence = { tier: 'none', reason: 'composer-busy', pasteShown: false };
const REMINDER = '[wmux] 1 A2A task still waiting for you — a2a_task_query';

let clock: number;
let writes: Array<{ id: string; data: string }>;
let answers: DeliveryPresence[];
/** The daemon's draft flag per pane. */
let draft: Record<string, boolean>;
/** Input on each pane's pipe that is not a delivery's write (a person's key, an agent's terminal_send). */
let keys: Record<string, number>;
/** Reads of a pane's input count still to come back one short: a write of ours counted late. */
let lagReads: Record<string, number>;
/** How many reads each write to a pane stays uncounted for. */
let lagAfterWrite: Record<string, number>;
let logs: string[];
/** The agent the daemon names in the pane. */
let paneAgent: string;
/** What the gate reads of the screen, the last one kept (null: unreadable); empty: a free pane. */
let screens: Array<string | null>;
/** The daemon reports no input count (an older daemon). */
let noCount: boolean;
let turnStartedAt: number | undefined;
/**
 * #3393 — a daemon with the pane delivery lock: it holds an unsent paste itself. `held` is what it reports per pane,
 * `reports` what main told it, `accept` whether it takes a report. Null: an older daemon (main's own record).
 */
let daemonHold: { held: Record<string, boolean>; reports: Array<{ id: string; token: string; paste?: UnsentPaste }>; accept: boolean; dropped?: number;
  /** Its answer to a take-back (absent: a daemon without one), and the text each was asked with (undefined: a held one). */
  takeBack?: 'gone' | 'left' | 'no-box' | 'unknown'; asked?: Array<UnsentPaste | undefined>;
  /** A take-back takes this long. */
  erasing?: Promise<void>;
  /** It names main's pastes by id (absent: an older daemon): what the box holds and what it erased. */
  ids?: Record<string, { held?: string; erased: string[] }>;
  /** Its next take-back erases, but the answer is lost. */
  loseAnswer?: boolean } | null;
/** The state of every task (null: it cannot be read). */
let taskState: 'open' | 'ended' | null;
/** How many of the daemon's next agent-state reads fail (a timeout). */
let unreadable: number;
/** How many times the daemon counts each held write (its chunks that landed). */
let heldChunks: number;
/** How long the pane has had no key. */
let idleMs: number;
/** The daemon's key count epoch (a daemon started again has another). */
let epoch: string | undefined;
/** Runs on every sleep (the paste-submit delay among them): a key typed in that window. */
let onSleep: () => void;
/** Runs on every presence read, with its phase: a key typed while the Enter's is read. */
let onPresence: (phase: string) => void;
let stops: (ptyId: string) => void = () => undefined;
let dropped: (ptyId: string) => void = () => undefined;

function harness() {
  const dc = {
    isConnected: true,
    rpc: async (method: string) => (method === 'daemon.approvals.list' ? { pending: [] } : { ok: true }),
    writeToSession: (id: string, data: string) => {
      writes.push({ id, data });
      if (lagAfterWrite[id]) lagReads[id] = lagAfterWrite[id];
      return true;
    },
    getAgentState: async (id: string) => {
      if (unreadable > 0) {
        unreadable -= 1;
        throw new Error('timeout');
      }
      const lag = (lagReads[id] ?? 0) > 0 ? 1 : 0;
      if (lag) lagReads[id] -= 1;
      const count = writes.filter((w) => w.id === id).length * (daemonHold ? heldChunks : 1) + (keys[id] ?? 0) - lag;
      return {
        agentName: paneAgent, agentStatus: 'waiting', agentVerified: true, incarnationId: 'inc-1',
        inputQuiet: true, inputRevision: 1, hasDraft: draft[id] ?? false, keyInputIdleMs: idleMs,
        ...(noCount ? {} : { keyInputRevision: count }),
        ...(epoch ? { keyEpoch: epoch } : {}),
        ...(daemonHold ? { unsentPasteHeld: daemonHold.held[id] ?? false } : {}),
        ...(daemonHold?.ids ? { unsentPasteIds: daemonHold.ids[id] ?? { erased: [] } } : {}),
      };
    },
    ...(daemonHold ? {
      acquirePaneLock: async () => ({ held: true as const, token: 'tok-1' }),
      releasePaneLock: () => undefined,
      writeHeld: async (id: string, _token: string, data: string) => {
        writes.push({ id, data });
        return { ok: true as const, written: heldChunks };
      },
      ...(daemonHold.takeBack ? {
        takeBackPaste: async (id: string, _token: string, paste?: UnsentPaste) => {
          (daemonHold!.asked ??= []).push(paste);
          await daemonHold!.erasing;
          const answer = daemonHold!.takeBack!;
          if (answer === 'gone') daemonHold!.held[id] = false;
          if (answer === 'left') daemonHold!.held[id] = true;
          // Its Ctrl+Us, counted like any write.
          keys[id] = (keys[id] ?? 0) + 4;
          if (daemonHold!.ids) {
            const now = daemonHold!.ids[id] ?? { erased: [] };
            const about = paste?.pasteId ?? now.held;
            daemonHold!.ids[id] = answer === 'gone' ? { erased: [...now.erased, ...(about ? [about] : [])] } : { ...now, ...(about ? { held: about } : {}) };
          }
          if (daemonHold!.loseAnswer) {
            daemonHold!.loseAnswer = false;
            return 'unknown';
          }
          return answer;
        },
      } : {}),
      reportUnsentPaste: async (id: string, token: string, paste?: UnsentPaste) => {
        daemonHold?.reports.push({ id, token, ...(paste ? { paste } : {}) });
        // An answer lost on the way (a timeout): nothing recorded.
        if (daemonHold?.dropped) {
          daemonHold.dropped -= 1;
          return false;
        }
        if (daemonHold?.accept && !(paste?.pasteId && daemonHold.ids?.[id]?.erased.includes(paste.pasteId))) {
          daemonHold.held[id] = true;
          if (daemonHold.ids) daemonHold.ids[id] = { erased: daemonHold.ids[id]?.erased ?? [], ...(paste?.pasteId ? { held: paste.pasteId } : {}) };
        }
        return daemonHold?.accept === true;
      },
    } : {}),
  };
  return registerInputRpc(
    new RpcRouter(),
    { get: () => undefined } as unknown as PTYManager,
    () => ({}) as BrowserWindow,
    () => dc as never,
    undefined,
    undefined,
    {
      answerPolicy: async () => ({ allowed: false, reason: 'autonomy-off' }),
      deliveryPresence: async (_id, _agent, check) => {
        onPresence(check.phase);
        return answers.length > 1 ? answers.shift() : answers[0];
      },
      readScreenText: async () => {
        const text = screens.length > 1 ? screens.shift() : screens[0];
        return text === undefined ? FREE : text;
      },
      readTurnStartedAt: () => turnStartedAt,
      sleep: async (ms: number) => {
        clock += ms;
        onSleep();
      },
      now: () => clock,
      log: (line: string) => { logs.push(line); },
      readTaskState: async () => taskState,
      subscribeAgentStops: (onStop) => {
        stops = onStop;
        return () => undefined;
      },
      subscribeAgentNamed: () => () => undefined,
      pendingSetOnce: () => undefined,
      subscribeAgentRecordDropped: (onDropped) => {
        dropped = onDropped;
        return () => undefined;
      },
    },
  );
}

const written = (id = 'pty-a'): string[] => writes.filter((w) => w.id === id).map((w) => w.data);

/** A pointer pasted into pty-a and left there: the box never showed it at the Enter. */
async function leaveUnsent(wiring: ReturnType<typeof harness>): Promise<void> {
  answers = [PROCESS, PROCESS, NOT_SHOWN];
  const res = await wiring.gatedSubmit('pty-a', 'pointer', 'Claude Code');
  expect(res).toMatchObject({ ok: false, pasted: true, cleared: false, pasteShown: false });
  expect(written()).toEqual(['\x1b[200~pointer\x1b[201~']);
}

/** As leaveUnsent, on a pane that has had writes before. */
async function leaveUnsentAgain(wiring: ReturnType<typeof harness>): Promise<void> {
  answers = [PROCESS, PROCESS, NOT_SHOWN];
  expect(await wiring.gatedSubmit('pty-a', 'pointer again', 'Claude Code')).toMatchObject({ ok: false, pasted: true, cleared: false });
}

beforeEach(() => {
  clock = 1_000_000;
  writes = [];
  answers = [PROCESS];
  draft = {};
  keys = {};
  lagReads = {};
  lagAfterWrite = {};
  logs = [];
  screens = [];
  paneAgent = 'Claude Code';
  noCount = false;
  daemonHold = null;
  taskState = 'open';
  idleMs = 60_000;
  epoch = undefined;
  unreadable = 0;
  heldChunks = 1;
  onSleep = () => undefined;
  onPresence = () => undefined;
  turnStartedAt = undefined;
  vi.mocked(sendToRenderer).mockImplementation(async (_w, method) => (method === 'input.findOwnerWorkspace' ? { workspaceId: 'ws-a' } : null));
});

describe('a paste left unsent in the input box (#3390)', () => {
  it('a paste left during a running turn: after that turn ends, the reminder is refused with nothing written', async () => {
    const wiring = harness();
    turnStartedAt = clock - 5_000;
    await leaveUnsent(wiring);
    clock += 60_000;
    stops('pty-a');
    // The screen read even calls the box empty (a frame caught mid-redraw); the draft flag does not.
    answers = [PROCESS];
    draft['pty-a'] = true;
    const res = await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code');
    expect(res).toMatchObject({ ok: false, reason: 'input_mode' });
    expect((res as { detail: string }).detail).toContain('still holds an earlier message wmux pasted and did not submit');
    expect(written()).toEqual(['\x1b[200~pointer\x1b[201~']);
  });

  it('a turn started after it clears the pane, and the task stored meanwhile is then typed', async () => {
    const wiring = harness();
    await leaveUnsent(wiring);
    answers = [NOT_SHOWN];
    expect(await wiring.gatedSubmit('pty-a', 'second', 'Claude Code', { senderTaskIds: ['t-2'] })).toMatchObject({ ok: false, stored: true });
    expect(written()).toHaveLength(1);
    // Someone pressed Enter on the stuck paste: a turn starts. That alone clears the memory: with the draft flag
    // still set, what refuses a delivery now is the flag, not the memory.
    clock += 1_000;
    turnStartedAt = clock;
    answers = [PROCESS];
    draft['pty-a'] = true;
    expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: false, detail: expect.stringMatching(/already holds a draft/) });
    // The turn ends with the box empty: the stored task is typed.
    draft['pty-a'] = false;
    stops('pty-a');
    await vi.waitFor(() => expect(written()).toEqual(['\x1b[200~pointer\x1b[201~', '\x1b[200~second\x1b[201~', '\r']), { timeout: 5_000 });
  });

  it('no screen read clears it; input reaching the pane after it does, and then the usual checks decide', async () => {
    const wiring = harness();
    await leaveUnsent(wiring);
    // The composer reads empty and the draft flag is clear: still held (both come from screen reads).
    answers = [PROCESS];
    expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: false, detail: expect.stringMatching(/still holds an earlier message/) });
    // The person pressed a key in the pane (Ctrl+U): touched. The box reads empty, so the reminder is typed.
    keys['pty-a'] = 1;
    expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: true });
    expect(written()).toEqual(['\x1b[200~pointer\x1b[201~', `\x1b[200~${REMINDER}\x1b[201~`, '\r']);
  });

  it("the delivery's own write counted after the record is not a touch: still held", async () => {
    const wiring = harness();
    // The paste reaches the daemon's count only after the first read of it.
    lagAfterWrite['pty-a'] = 1;
    await leaveUnsent(wiring);
    answers = [PROCESS];
    expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: false, detail: expect.stringMatching(/still holds an earlier message/) });
    expect(written()).toEqual(['\x1b[200~pointer\x1b[201~']);
  });

  it('a paste not yet counted when it is recorded: held, logged once, and counting it later does not clear it', async () => {
    const wiring = harness();
    // Uncounted through every settle read.
    lagAfterWrite['pty-a'] = 100;
    await leaveUnsent(wiring);
    expect(logs.filter((line) => line.includes('recorded before its writes were counted'))).toHaveLength(1);
    // The daemon counts it now: still held.
    lagReads['pty-a'] = 0;
    answers = [PROCESS];
    expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: false, detail: expect.stringMatching(/still holds an earlier message/) });
    expect(written()).toEqual(['\x1b[200~pointer\x1b[201~']);
    // A key after it still clears it.
    keys['pty-a'] = 1;
    expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: true });
  });

  it('with no input count from the daemon it stays held until a turn starts; a task meanwhile is stored', async () => {
    const wiring = harness();
    noCount = true;
    await leaveUnsent(wiring);
    keys['pty-a'] = 5;
    answers = [PROCESS];
    expect(await wiring.gatedSubmit('pty-a', 'later', 'Claude Code', { senderTaskIds: ['t-3'] })).toMatchObject({ ok: false, stored: true });
    clock += 1_000;
    turnStartedAt = clock;
    expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: true });
  });

  it("another pane is never held by it; the agent's session ending, or the pane torn down, clears it", async () => {
    const wiring = harness();
    await leaveUnsent(wiring);
    // pty-a's box reads empty on screen but its draft flag is set: held. pty-b is not.
    answers = [PROCESS];
    draft['pty-a'] = true;
    expect(await wiring.gatedSubmit('pty-b', 'other pane', 'Claude Code')).toMatchObject({ ok: true });
    expect(written('pty-b')).toEqual(['\x1b[200~other pane\x1b[201~', '\r']);
    const UNSENT = /still holds an earlier message wmux pasted/;
    const DRAFT = /already holds a draft/;
    expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: false, reason: 'input_mode', detail: expect.stringMatching(UNSENT) });
    // The agent ended: the memory goes. With the draft flag still set, what refuses now is the flag, not the memory.
    wiring.agentEnded('pty-a');
    expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: false, detail: expect.stringMatching(DRAFT) });
    draft['pty-a'] = false;
    expect(await wiring.gatedSubmit('pty-a', 'after restart', 'Claude Code')).toMatchObject({ ok: true });
    // Left unsent again, then the pane is torn down: the memory goes the same way.
    await leaveUnsentAgain(wiring);
    draft['pty-a'] = true;
    answers = [PROCESS];
    expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ detail: expect.stringMatching(UNSENT) });
    dropped('pty-a');
    expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: false, detail: expect.stringMatching(DRAFT) });
  });

  it('a plain delivery is refused before the paste while the draft flag says the box holds a draft', async () => {
    const wiring = harness();
    draft['pty-a'] = true;
    expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: false, reason: 'input_mode', composerNotPlain: true });
    expect(writes).toEqual([]);
  });

  it("another agent's draft flag is not read there: it stays set until a key submits or clears the box", async () => {
    const wiring = harness();
    answers = [{ tier: 'process', slug: 'codex', input: 'full', bracketedPaste: true }];
    draft['pty-a'] = true;
    expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Codex')).toMatchObject({ ok: true });
  });

  describe('with a daemon that holds it (#3393)', () => {
    it("main reports the paste it left, under the pane's lock, and keeps no record of its own", async () => {
      daemonHold = { held: {}, reports: [], accept: true };
      const wiring = harness();
      await leaveUnsent(wiring);
      expect(daemonHold.reports).toEqual([{ id: 'pty-a', token: 'tok-1', paste: { ...shownOf('pointer'), onlyCopy: true } }]);
      expect(logs.some((line) => line.includes('recorded before its writes were counted'))).toBe(false);
      // Held by the daemon: refused, nothing written.
      answers = [PROCESS];
      expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: false, reason: 'input_mode', detail: expect.stringMatching(/still holds an earlier message/) });
      expect(written()).toEqual(['\x1b[200~pointer\x1b[201~']);
      // The daemon cleared it (a key, a turn, an exit): typed, as main has no record that would hold it.
      daemonHold.held['pty-a'] = false;
      expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: true });
    });

    it("a paste the daemon's own writer left holds main's delivery too", async () => {
      daemonHold = { held: { 'pty-a': true }, reports: [], accept: true };
      const wiring = harness();
      answers = [PROCESS];
      expect(await wiring.gatedSubmit('pty-a', 'later', 'Claude Code', { senderTaskIds: ['t-9'] })).toMatchObject({ ok: false, stored: true, composerNotPlain: true });
      expect(writes).toEqual([]);
    });

    it("the daemon's answer missing twice: whether the box is held is unknown, so nothing is typed and the delivery is kept", async () => {
      daemonHold = { held: {}, reports: [], accept: true };
      const wiring = harness();
      // Both hold reads fail; the daemon answers again by the time the delivery is stored.
      unreadable = 2;
      answers = [PROCESS];
      expect(await wiring.gatedSubmit('pty-a', 'later', 'Claude Code', { senderTaskIds: ['t-4'] })).toMatchObject({ ok: false, reason: 'gate_unavailable', stored: true, detail: expect.stringMatching(/input state could not be read/) });
      expect(writes).toEqual([]);
    });

    it("one missed answer from a stalled daemon is asked again, and the delivery goes on", async () => {
      daemonHold = { held: {}, reports: [], accept: true };
      const wiring = harness();
      unreadable = 1;
      answers = [PROCESS];
      expect(await wiring.gatedSubmit('pty-a', 'later', 'Claude Code', { senderTaskIds: ['t-5'] })).toMatchObject({ ok: true });
      expect(writes.length).toBeGreaterThan(0);
    });

    it('a report the daemon did not take falls back to main\'s own record', async () => {
      daemonHold = { held: {}, reports: [], accept: false };
      const wiring = harness();
      await leaveUnsent(wiring);
      // Asked twice, then said in the log: the daemon's own writers do not see this paste.
      expect(daemonHold.reports).toHaveLength(2);
      expect(logs.some((line) => line.includes('the daemon did not take the hold'))).toBe(true);
      answers = [PROCESS];
      expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: false, detail: expect.stringMatching(/still holds an earlier message/) });
    });

    it('tells the daemon what it left, and asks it to take that back before the next delivery, which then goes in', async () => {
      daemonHold = { held: {}, reports: [], accept: true, takeBack: 'gone' };
      const wiring = harness();
      await leaveUnsent(wiring);
      expect(daemonHold.reports).toEqual([{ id: 'pty-a', token: 'tok-1', paste: { ...shownOf('pointer'), onlyCopy: true } }]);
      expect(daemonHold.asked).toBeUndefined();
      answers = [PROCESS];
      expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: true });
      // The held paste, by no text of main's; main itself typed no Ctrl+U.
      expect(daemonHold.asked).toEqual([undefined]);
      expect(writes.some((w) => w.data === '\x15')).toBe(false);
    });

    it('a task\'s message the daemon took back whole is stored and typed later; one it did not, or no task\'s, is not', async () => {
      const SHOWN: DeliveryPresence = { tier: 'none', reason: 'not-foreground', pasteShown: true };
      for (const [takeBack, opts, stored] of [
        ['gone', { senderTaskIds: ['t-1'] }, true], ['gone', undefined, false],
        ['left', { senderTaskIds: ['t-1'] }, false], ['unknown', { senderTaskIds: ['t-1'] }, false], ['no-box', { senderTaskIds: ['t-1'] }, false],
      ] as const) {
        writes = [];
        daemonHold = { held: {}, reports: [], accept: true, takeBack };
        const wiring = harness();
        answers = [PROCESS, PROCESS, SHOWN];
        const res = await wiring.gatedSubmit('pty-a', 'a reply', 'Claude Code', opts as never);
        expect(res, takeBack).toMatchObject({ ok: false, pasted: true });
        expect((res as { stored?: true }).stored === true, takeBack).toBe(stored);
        if (!stored) continue;
        answers = [PROCESS];
        writes = [];
        keys['pty-a'] = 0;
        stops('pty-a');
        await vi.waitFor(() => expect(written()).toEqual(['\x1b[200~a reply\x1b[201~', '\r']), { timeout: 5_000 });
      }
    });

    it('a gate still undecided at the Enter: taken back whole on the daemon\'s proof and typed later; anything less stays as it was', async () => {
      const SHOWN: DeliveryPresence = { ...PROCESS, pasteShown: true } as DeliveryPresence;
      const opts = { senderTaskIds: ['t-1'] };
      for (const [takeBack, atEnter, screen, reason, asked] of [
        ['gone', SHOWN, null, 'gate_unavailable', 1],
        ['left', SHOWN, null, 'gate_unavailable', 1],
        ['no-box', SHOWN, null, 'gate_unavailable', 1],
        // The daemon does not find it in the agent's box: not asked to erase.
        ['gone', NOT_SHOWN, null, 'gate_unavailable', 0],
        // A dialog on the screen: no key at all.
        ['gone', SHOWN, DIALOG, 'approval_pending', 0],
      ] as const) {
        const name = `${takeBack} ${reason} ${asked}`;
        writes = [];
        keys = {};
        screens = [FREE, screen];
        daemonHold = { held: {}, reports: [], accept: true, takeBack };
        const wiring = harness();
        answers = [PROCESS, PROCESS, atEnter];
        const gone = takeBack === 'gone' && asked === 1;
        const res = await wiring.gatedSubmit('pty-a', 'a reply', 'Claude Code', opts);
        expect(res, name).toMatchObject({ ok: false, reason, pasted: true, ...(gone ? { cleared: true, takenBack: true, stored: true } : {}) });
        if (!gone) expect(res, name).not.toHaveProperty('stored');
        expect(daemonHold.asked ?? [], name).toHaveLength(asked);
        expect(writes.map((w) => w.data), name).toEqual(['\x1b[200~a reply\x1b[201~']);
        if (takeBack === 'left') expect(daemonHold.held['pty-a']).toBe(true);
        // Left where it is, nothing taken back: the daemon is told, as before.
        expect(daemonHold.reports, name).toHaveLength(takeBack === 'no-box' || asked === 0 ? 1 : 0);
        if (!gone) continue;
        screens = [];
        answers = [PROCESS];
        writes = [];
        keys = {};
        stops('pty-a');
        await vi.waitFor(() => expect(written()).toEqual(['\x1b[200~a reply\x1b[201~', '\r']), { timeout: 5_000 });
      }
    });

    it('a gate still undecided at the Enter: text nobody would type again stays in the box, and the daemon is not asked', async () => {
      const SHOWN: DeliveryPresence = { ...PROCESS, pasteShown: true } as DeliveryPresence;
      const fill = Array.from({ length: PENDING_PER_PANE_CAP }, (_, i) => `t-other-${i}`);
      for (const [name, text, opts, full] of [
        ['a broadcast', 'please rebase', undefined, false],
        ['a hand-off', 'please rebase', { waitQuiet: true, expectAgent: 'Claude Code', deadlineAt: clock + 60_000 }, false],
        ['too long to store', 'x'.repeat(PENDING_TEXT_MAX + 1), { senderTaskIds: ['t-1'] }, false],
        ['no room to store it', 'a reply', { senderTaskIds: ['t-1'] }, true],
      ] as const) {
        keys = {};
        writes = [];
        daemonHold = { held: {}, reports: [], accept: true, takeBack: 'gone' };
        const wiring = harness();
        if (full) {
          // Every place on the pane is another task's, stored while the gate could not be checked.
          screens = [null];
          answers = [PROCESS];
          for (const id of fill) expect(await wiring.gatedSubmit('pty-a', `text ${id}`, 'Claude Code', { senderTaskIds: [id] }), id).toMatchObject({ stored: true });
          writes = [];
        }
        screens = [FREE, null];
        answers = [PROCESS, PROCESS, SHOWN];
        const res = await wiring.gatedSubmit('pty-a', text, 'Claude Code', opts as never);
        expect(res, name).toMatchObject({ ok: false, reason: 'gate_unavailable', pasted: true });
        expect(res, name).not.toHaveProperty('takenBack');
        expect(daemonHold.asked, name).toBeUndefined();
        expect(writes.some((w) => w.data.includes('\x15')), name).toBe(false);
        // Left there, the daemon holds the pane as before.
        expect(daemonHold.reports, name).toHaveLength(1);
      }
    });

    it('a stored message whose retry meets an undecided gate is taken back and stays stored', async () => {
      const SHOWN: DeliveryPresence = { ...PROCESS, pasteShown: true } as DeliveryPresence;
      daemonHold = { held: {}, reports: [], accept: true, takeBack: 'gone' };
      const wiring = harness();
      screens = [null];
      expect(await wiring.gatedSubmit('pty-a', 'a reply', 'Claude Code', { senderTaskIds: ['t-1'] })).toMatchObject({ stored: true });
      expect(writes).toEqual([]);
      screens = [FREE, null];
      answers = [PROCESS, PROCESS, SHOWN];
      await wiring.retryPendingDeliveries('pty-a');
      expect(daemonHold.asked).toHaveLength(1);
      expect(wiring.heldCounts()).toMatchObject([{ taskId: 't-1', count: 1 }]);
    });

    it('a second message on the task that waited for the pane meanwhile stays behind the one taken back', async () => {
      let erased: () => void = () => undefined;
      daemonHold = { held: {}, reports: [], accept: true, takeBack: 'gone', erasing: new Promise((resolve) => { erased = resolve; }) };
      const wiring = harness();
      answers = [PROCESS, PROCESS, { tier: 'none', reason: 'not-foreground', pasteShown: true }];
      const opts = { senderTaskIds: ['t-1'] };
      const first = wiring.gatedSubmit('pty-a', 'reply A', 'Claude Code', opts);
      await vi.waitFor(() => expect(daemonHold?.asked).toHaveLength(1), { timeout: 5_000 });
      const second = wiring.gatedSubmit('pty-a', 'reply B', 'Claude Code', opts);
      answers = [PROCESS];
      erased();
      expect(await first).toMatchObject({ ok: false, takenBack: true, stored: true });
      expect(await second).toMatchObject({ ok: false, stored: true });
      expect(written()).toEqual(['\x1b[200~reply A\x1b[201~']);
      keys['pty-a'] = 0;
      stops('pty-a');
      await vi.waitFor(() => expect(written()).toHaveLength(3), { timeout: 5_000 });
      stops('pty-a');
      await vi.waitFor(() => expect(written().slice(1)).toEqual(['\x1b[200~reply A\x1b[201~', '\r', '\x1b[200~reply B\x1b[201~', '\r']), { timeout: 5_000 });
    });

    it('an agent replaced while the text was taken back: the message is not kept for the new one', async () => {
      for (const [name, change] of [
        ['its process ended', (w: ReturnType<typeof harness>) => w.agentEnded('pty-a')],
        ['another agent is there', () => { paneAgent = 'Codex CLI'; }],
        ['nothing changed', () => undefined],
      ] as const) {
        paneAgent = 'Claude Code';
        keys = {};
        writes = [];
        logs = [];
        let erased: () => void = () => undefined;
        daemonHold = { held: {}, reports: [], accept: true, takeBack: 'gone', erasing: new Promise((resolve) => { erased = resolve; }) };
        const wiring = harness();
        answers = [PROCESS, PROCESS, { tier: 'none', reason: 'not-foreground', pasteShown: true }];
        const sent = wiring.gatedSubmit('pty-a', 'a reply', 'Claude Code', { senderTaskIds: ['t-1'] });
        await vi.waitFor(() => expect(daemonHold?.asked).toHaveLength(1), { timeout: 5_000 });
        change(wiring);
        erased();
        const res = await sent;
        expect(res, name).toMatchObject({ ok: false, takenBack: true });
        const kept = name === 'nothing changed';
        expect((res as { stored?: true }).stored === true, name).toBe(kept);
        expect(wiring.heldCounts(), name).toHaveLength(kept ? 1 : 0);
        expect(logs.some((line) => line.includes('could not be stored')), name).toBe(!kept);
      }
    });

    it('a message too long to store does not overtake the one taken back either', async () => {
      let erased: () => void = () => undefined;
      daemonHold = { held: {}, reports: [], accept: true, takeBack: 'gone', erasing: new Promise((resolve) => { erased = resolve; }) };
      const wiring = harness();
      answers = [PROCESS, PROCESS, { tier: 'none', reason: 'not-foreground', pasteShown: true }];
      const opts = { senderTaskIds: ['t-1'] };
      const first = wiring.gatedSubmit('pty-a', 'reply A', 'Claude Code', opts);
      await vi.waitFor(() => expect(daemonHold?.asked).toHaveLength(1), { timeout: 5_000 });
      const second = wiring.gatedSubmit('pty-a', 'x'.repeat(PENDING_TEXT_MAX + 1), 'Claude Code', opts);
      answers = [PROCESS];
      erased();
      expect(await first).toMatchObject({ stored: true });
      const late = await second;
      expect(late).toMatchObject({ ok: false, detail: expect.stringMatching(/an earlier message on this task/) });
      expect(late).not.toHaveProperty('stored');
      expect(written()).toEqual(['\x1b[200~reply A\x1b[201~']);
    });

    it('says when the box may have the only copy: a broadcast or a bot\'s message, not a task, a mention or a notice', async () => {
      const leftBy = async (text: string, opts?: Record<string, unknown>): Promise<boolean> => {
        daemonHold = { held: {}, reports: [], accept: true };
        writes = [];
        const wiring = harness();
        answers = [PROCESS, PROCESS, NOT_SHOWN];
        expect(await wiring.gatedSubmit('pty-a', text, 'Claude Code', opts as never)).toMatchObject({ ok: false, pasted: true });
        const paste = daemonHold.reports[0]?.paste;
        expect(paste).toMatchObject(shownOf(text));
        return paste?.onlyCopy === true;
      };
      expect(await leftBy('please rebase')).toBe(true);
      expect(await leftBy('please rebase', { senderTaskIds: ['t-1'] })).toBe(false);
      expect(await leftBy('#general: hi', { senderMentions: [{ channelId: 'ch-1', seq: 4 }] })).toBe(false);
      expect(await leftBy(REMINDER)).toBe(false);
      expect(await leftBy(companyHireNotice({ label: 'api', owns: 'the API' } as never))).toBe(false);
      expect(await leftBy('[wmux] looks like a notice\nbut is more')).toBe(true);
    });

    it('a held paste that cannot be taken back refuses the delivery, nothing written', async () => {
      daemonHold = { held: {}, reports: [], accept: true, takeBack: 'left' };
      const wiring = harness();
      await leaveUnsent(wiring);
      answers = [PROCESS];
      const before = writes.length;
      expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: false, reason: 'input_mode', detail: expect.stringMatching(/still holds an earlier message/) });
      expect(writes).toHaveLength(before);
    });

    it('its own paste, still shown at a refused Enter, is taken back by the daemon; one Ctrl+U only without a box; an answer that did not come holds the pane', async () => {
      const SHOWN: DeliveryPresence = { tier: 'none', reason: 'not-foreground', pasteShown: true };
      for (const [takeBack, cleared, ctrlU, reported] of [['gone', true, 0, 0], ['left', false, 0, 0], ['unknown', false, 0, 1], ['no-box', true, 1, 0], [undefined, true, 1, 0]] as const) {
        writes = [];
        daemonHold = { held: {}, reports: [], accept: true, ...(takeBack ? { takeBack } : {}) };
        const wiring = harness();
        answers = [PROCESS, PROCESS, SHOWN];
        expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code'), String(takeBack)).toMatchObject({ ok: false, pasted: true, cleared });
        expect(writes.filter((w) => w.data === '\x15'), String(takeBack)).toHaveLength(ctrlU);
        expect(daemonHold.reports, String(takeBack)).toHaveLength(reported);
        if (takeBack) expect(daemonHold.asked).toEqual([shownOf(REMINDER)]);
      }
    });

    it('one lost answer to the report is asked again, and the daemon holds the paste', async () => {
      daemonHold = { held: {}, reports: [], accept: true, dropped: 1 };
      const wiring = harness();
      await leaveUnsent(wiring);
      expect(daemonHold.reports).toHaveLength(2);
      expect(daemonHold.held['pty-a']).toBe(true);
      expect(logs.some((line) => line.includes('the daemon did not take the hold'))).toBe(false);
    });
  });
});

describe('a key between the paste and the Enter on a plain delivery (#3396)', () => {
  const PASTE = `\x1b[200~${REMINDER}\x1b[201~`;
  /** One key on pty-a's pipe during the paste-submit delay, once. */
  const keyAfterPaste = (): void => {
    let typed = false;
    onSleep = () => {
      if (typed || written().length !== 1) return;
      typed = true;
      keys['pty-a'] = (keys['pty-a'] ?? 0) + 1;
    };
  };

  beforeEach(() => {
    daemonHold = { held: {}, reports: [], accept: true };
  });

  it('refuses the Enter and leaves the text (no Ctrl+U), held for the next delivery', async () => {
    const wiring = harness();
    keyAfterPaste();
    expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({
      ok: false, reason: 'user_typing', detail: 'delivery: someone typed in the target pane', pasted: true, cleared: false,
    });
    expect(written()).toEqual([PASTE]);
    expect(daemonHold?.held['pty-a']).toBe(true);
    expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: false, detail: expect.stringMatching(/still holds an earlier message/) });
    expect(written()).toEqual([PASTE]);
  });

  it('a key while the Enter\'s presence check is read, after the first count read, still holds the Enter', async () => {
    const wiring = harness();
    onPresence = (phase) => {
      if (phase === 'enter' && !keys['pty-a']) keys['pty-a'] = 1;
    };
    expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: false, reason: 'user_typing', pasted: true, cleared: false });
    expect(written()).toEqual([PASTE]);
  });

  it('with no key, the Enter is sent; its own writes, each counted per chunk, are not a key', async () => {
    const wiring = harness();
    expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: true });
    expect(written()).toEqual([PASTE, '\r']);
    heldChunks = 3;
    expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: true });
    expect(written()).toEqual([PASTE, '\r', PASTE, '\r']);
  });

  it('is not checked without the daemon\'s pane lock: a pipe write may be counted more than once', async () => {
    daemonHold = null;
    const wiring = harness();
    keyAfterPaste();
    expect(await wiring.gatedSubmit('pty-a', REMINDER, 'Claude Code')).toMatchObject({ ok: true });
    expect(written()).toEqual([PASTE, '\r']);
  });
});

describe('a message left in the box and erased later is typed again', () => {
  const T1 = { senderTaskIds: ['t-1'] };
  const T2 = { senderTaskIds: ['t-2'] };
  const paste = (text: string): string => `\x1b[200~${text}\x1b[201~`;
  const count = (text: string): number => written().filter((w) => w === paste(text)).length;
  const submitted = (): number => written().filter((w) => w === '\r').length;
  /** The daemon's own delivery (a chat send, a wake nudge) erased what the box held; main hears nothing of it. */
  const erasedByDaemon = (): void => {
    const ids = daemonHold!.ids!['pty-a'];
    daemonHold!.ids!['pty-a'] = { erased: [...ids.erased, ids.held as string] };
    daemonHold!.held['pty-a'] = false;
    keys['pty-a'] = (keys['pty-a'] ?? 0) + 4;
  };
  /** A person's key: the hold ends and the id is named nowhere. */
  const clearedByPerson = (): void => {
    daemonHold!.ids!['pty-a'] = { erased: daemonHold!.ids!['pty-a'].erased };
    daemonHold!.held['pty-a'] = false;
    keys['pty-a'] = (keys['pty-a'] ?? 0) + 1;
  };
  /** `text` pasted into pty-a and left there. */
  const leave = async (wiring: ReturnType<typeof harness>, text: string, opts: Record<string, unknown> = T1) => {
    answers = [PROCESS, PROCESS, NOT_SHOWN];
    const res = await wiring.gatedSubmit('pty-a', text, 'Claude Code', opts as never);
    answers = [PROCESS];
    expect(res).toMatchObject({ ok: false, pasted: true, cleared: false });
    return res;
  };

  beforeEach(() => {
    daemonHold = { held: {}, reports: [], accept: true, takeBack: 'gone', ids: {} };
  });

  it('is kept, counted as held, and the sender is still told it was not submitted', async () => {
    const wiring = harness();
    expect(await leave(wiring, 'A')).not.toHaveProperty('stored');
    expect(wiring.heldCounts()).toMatchObject([{ taskId: 't-1', count: 1 }]);
    // Nothing waits for the pane: neither erased nor typed, however often it is tried.
    for (let i = 0; i < 3; i++) await wiring.retryPendingDeliveries('pty-a');
    expect(daemonHold?.asked).toBeUndefined();
    expect(written()).toEqual([paste('A')]);
    expect(wiring.heldCounts()).toHaveLength(1);
  });

  it('erased by another task\'s delivery: that one goes in, then A once', async () => {
    const wiring = harness();
    await leave(wiring, 'A');
    expect(await wiring.gatedSubmit('pty-a', 'B', 'Claude Code', T2)).toMatchObject({ ok: true });
    expect(written()).toEqual([paste('A'), paste('B'), '\r']);
    stops('pty-a');
    await vi.waitFor(() => expect(written()).toEqual([paste('A'), paste('B'), '\r', paste('A'), '\r']), { timeout: 5_000 });
    await wiring.retryPendingDeliveries('pty-a');
    expect(count('A')).toBe(2);
    expect(wiring.heldCounts()).toEqual([]);
  });

  it('erased by a daemon writer: typed again once', async () => {
    const wiring = harness();
    await leave(wiring, 'A');
    erasedByDaemon();
    await wiring.retryPendingDeliveries('pty-a');
    await wiring.retryPendingDeliveries('pty-a');
    expect(written()).toEqual([paste('A'), paste('A'), '\r']);
  });

  it('cleared by a person, then B of another task left and erased: A is not typed, B once', async () => {
    const wiring = harness();
    await leave(wiring, 'A');
    clearedByPerson();
    await leave(wiring, 'B', T2);
    erasedByDaemon();
    await wiring.retryPendingDeliveries('pty-a');
    await wiring.retryPendingDeliveries('pty-a');
    expect(written()).toEqual([paste('A'), paste('B'), paste('B'), '\r']);
    expect(wiring.heldCounts()).toEqual([]);
    expect(logs.some((l) => l.includes('left the input box'))).toBe(true);
  });

  it('a second message of the same task: A is taken out and typed, then B, each submitted once', async () => {
    const wiring = harness();
    await leave(wiring, 'A');
    expect(await wiring.gatedSubmit('pty-a', 'B', 'Claude Code', T1)).toMatchObject({ ok: false, stored: true });
    await vi.waitFor(() => expect(submitted()).toBe(1), { timeout: 5_000 });
    await wiring.retryPendingDeliveries('pty-a');
    expect(written()).toEqual([paste('A'), paste('A'), '\r', paste('B'), '\r']);
    expect(wiring.heldCounts()).toEqual([]);
  });

  it('the person submitted A, then B of the same task, or the same text again: that alone, at once', async () => {
    for (const next of ['B', 'A']) {
      daemonHold = { held: {}, reports: [], accept: true, takeBack: 'gone', ids: {} };
      writes = [];
      keys = {};
      idleMs = 60_000;
      const wiring = harness();
      await leave(wiring, 'A');
      clearedByPerson();
      // Their key was a moment ago: a stored message would wait for a quiet pane.
      idleMs = 2_000;
      expect(await wiring.gatedSubmit('pty-a', next, 'Claude Code', T1), next).toMatchObject({ ok: true });
      expect(written(), next).toEqual([paste('A'), paste(next), '\r']);
      expect(wiring.heldCounts(), next).toEqual([]);
    }
  });

  it('the same text sent again while it is in the box: typed once more, also when the first try finds the pane busy', async () => {
    const wiring = harness();
    await leave(wiring, 'A');
    idleMs = 2_000;
    expect(await wiring.gatedSubmit('pty-a', 'A', 'Claude Code', T1)).toMatchObject({ stored: true });
    // The try it started waits out its quiet window (on the test's clock) and gives up, nothing taken out.
    const from = clock;
    await vi.waitFor(() => expect(clock - from).toBeGreaterThanOrEqual(1_000), { timeout: 5_000 });
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(written()).toEqual([paste('A')]);
    expect(daemonHold?.asked).toBeUndefined();
    idleMs = 60_000;
    await wiring.retryPendingDeliveries('pty-a');
    await wiring.retryPendingDeliveries('pty-a');
    expect(written()).toEqual([paste('A'), paste('A'), '\r']);
  });

  it('the last word on a task that ended, or cannot be read, goes in directly; A follows only if its task is still open', async () => {
    for (const state of ['ended', null] as const) {
      daemonHold = { held: {}, reports: [], accept: true, takeBack: 'gone', ids: {} };
      writes = [];
      keys = {};
      taskState = 'open';
      const wiring = harness();
      await leave(wiring, 'A');
      taskState = state;
      expect(await wiring.gatedSubmit('pty-a', 'done', 'Claude Code', T1), String(state)).toMatchObject({ ok: true });
      expect(written(), String(state)).toEqual([paste('A'), paste('done'), '\r']);
      taskState = 'open';
      await wiring.retryPendingDeliveries('pty-a');
      expect(count('A'), String(state)).toBe(state === null ? 2 : 1);
    }
  });

  it('the last word, sent while A is still being delivered: it goes in directly too', async () => {
    const wiring = harness();
    answers = [PROCESS, PROCESS, NOT_SHOWN];
    const first = wiring.gatedSubmit('pty-a', 'A', 'Claude Code', T1);
    const last = wiring.gatedSubmit('pty-a', 'done', 'Claude Code', T1);
    taskState = 'ended';
    expect(await first).toMatchObject({ ok: false, pasted: true });
    answers = [PROCESS];
    expect(await last).toMatchObject({ ok: true });
    expect(written()).toEqual([paste('A'), paste('done'), '\r']);
  });

  it('two follow-ups sent together keep their order behind A', async () => {
    const wiring = harness();
    await leave(wiring, 'A');
    const both = [wiring.gatedSubmit('pty-a', 'B', 'Claude Code', T1), wiring.gatedSubmit('pty-a', 'C', 'Claude Code', T1)];
    for (const r of await Promise.all(both)) expect(r).toMatchObject({ stored: true });
    for (let i = 0; i < 4; i++) {
      stops('pty-a');
      await vi.waitFor(() => expect(submitted()).toBe(Math.min(i + 1, 3)), { timeout: 5_000 });
    }
    expect(written()).toEqual([paste('A'), paste('A'), '\r', paste('B'), '\r', paste('C'), '\r']);
  });

  it('a message whose own text is gone, or whose task ended, is nothing that waits: A stays in the box', async () => {
    const wiring = harness();
    await leave(wiring, 'A');
    // B of another task takes A out, is left there itself, and the person submits it.
    await leave(wiring, 'B', T2);
    clearedByPerson();
    answers = [PROCESS, PROCESS, NOT_SHOWN];
    await wiring.retryPendingDeliveries('pty-a');
    answers = [PROCESS];
    expect(written()).toEqual([paste('A'), paste('B'), paste('A')]);
    for (let i = 0; i < 4; i++) await wiring.retryPendingDeliveries('pty-a');
    expect(count('A')).toBe(2);
    expect(wiring.heldCounts()).toMatchObject([{ taskId: 't-1', count: 1 }]);
  });

  it('one missed answer about the paste does not lose it', async () => {
    const wiring = harness();
    onPresence = (phase) => { if (phase === 'enter') unreadable = 1; };
    await leave(wiring, 'A');
    onPresence = () => undefined;
    unreadable = 0;
    expect(wiring.heldCounts()).toHaveLength(1);
  });

  it('is no longer counted once its task ended, though the text is still in the box', async () => {
    const wiring = harness();
    await leave(wiring, 'A');
    taskState = 'ended';
    await wiring.retryPendingDeliveries('pty-a');
    expect(wiring.heldCounts()).toEqual([]);
    expect(written()).toEqual([paste('A')]);
  });

  it('a message too long to store is refused with the reason and never overtakes A; A is typed, and it goes in when sent again', async () => {
    const wiring = harness();
    const long = 'x'.repeat(PENDING_TEXT_MAX + 1);
    await leave(wiring, 'A');
    const res = await wiring.gatedSubmit('pty-a', long, 'Claude Code', T1);
    expect(res).toMatchObject({ ok: false, detail: expect.stringMatching(/typed first; nothing was written\. This one is too long.*send it again/) });
    expect(res).not.toHaveProperty('stored');
    await vi.waitFor(() => expect(written()).toEqual([paste('A'), paste('A'), '\r']), { timeout: 5_000 });
    await vi.waitFor(() => expect(wiring.heldCounts()).toEqual([]), { timeout: 5_000 });
    expect(await wiring.gatedSubmit('pty-a', long, 'Claude Code', T1)).toMatchObject({ ok: true });
    expect(written().slice(3)).toEqual([paste(long), '\r']);
  });

  it('a take-back whose answer is lost still resolves', async () => {
    const wiring = harness();
    await leave(wiring, 'A');
    daemonHold!.loseAnswer = true;
    await wiring.gatedSubmit('pty-a', 'B', 'Claude Code', T2);
    await wiring.retryPendingDeliveries('pty-a');
    await wiring.retryPendingDeliveries('pty-a');
    expect(count('A')).toBe(2);
    expect(count('B')).toBe(1);
    expect(submitted()).toBe(2);
  });

  it('its own take-back answered late: kept by its id, and typed once', async () => {
    const wiring = harness();
    daemonHold!.loseAnswer = true;
    answers = [PROCESS, PROCESS, { tier: 'none', reason: 'not-foreground', pasteShown: true }];
    expect(await wiring.gatedSubmit('pty-a', 'A', 'Claude Code', T1)).toMatchObject({ ok: false, pasted: true, cleared: false });
    answers = [PROCESS];
    daemonHold!.held['pty-a'] = false;
    await wiring.retryPendingDeliveries('pty-a');
    await wiring.retryPendingDeliveries('pty-a');
    expect(written()).toEqual([paste('A'), paste('A'), '\r']);
  });

  it('a take-back that fails keeps both waiting, nothing written', async () => {
    const wiring = harness();
    await leave(wiring, 'A');
    daemonHold!.takeBack = 'left';
    expect(await wiring.gatedSubmit('pty-a', 'B', 'Claude Code', T1)).toMatchObject({ stored: true });
    await wiring.retryPendingDeliveries('pty-a');
    expect(written()).toEqual([paste('A')]);
    expect(wiring.heldCounts()).toMatchObject([{ taskId: 't-1', count: 2 }]);
  });

  it('the agent ended in between: not typed', async () => {
    const wiring = harness();
    await leave(wiring, 'A');
    wiring.agentEnded('pty-a');
    erasedByDaemon();
    await wiring.retryPendingDeliveries('pty-a');
    expect(written()).toEqual([paste('A')]);
  });

  it('not kept: an older daemon, a person\'s key, or no task\'s message', async () => {
    for (const [name, opts, before] of [
      ['an older daemon', T1, () => { delete daemonHold!.ids; }],
      ['a report not taken', T1, () => { daemonHold!.accept = false; }],
      ['no task', {}, () => undefined],
    ] as const) {
      daemonHold = { held: {}, reports: [], accept: true, takeBack: 'gone', ids: {} };
      before();
      writes = [];
      keys = {};
      const wiring = harness();
      await leave(wiring, 'A', opts as never);
      expect(wiring.heldCounts(), name).toEqual([]);
    }
    daemonHold = { held: {}, reports: [], accept: true, takeBack: 'gone', ids: {} };
    writes = [];
    keys = {};
    const wiring = harness();
    onSleep = () => { if (written().length === 1) keys['pty-a'] = 1; };
    expect(await wiring.gatedSubmit('pty-a', 'A', 'Claude Code', T1)).toMatchObject({ reason: 'user_typing', pasted: true });
    expect(wiring.heldCounts()).toEqual([]);
  });

  it('five pastes at most, those left in the box among them', async () => {
    const wiring = harness();
    await leave(wiring, 'A');
    for (let i = 0; i < 8; i++) {
      if (daemonHold!.ids!['pty-a'].held) erasedByDaemon();
      answers = [PROCESS, PROCESS, NOT_SHOWN];
      await wiring.retryPendingDeliveries('pty-a');
    }
    expect(count('A')).toBe(5);
    expect(wiring.heldCounts()).toEqual([]);
  });
});

describe('a channel mention\'s notice left in the box', () => {
  const NOTICE = '[wmux-channel] mention in #ops';
  const M1 = { senderMentions: [{ channelId: 'ch-1', seq: 4 }] };
  const PASTE = `\x1b[200~${NOTICE}\x1b[201~`;
  const send = (wiring: ReturnType<typeof harness>, opts: Record<string, unknown> = M1) => wiring.gatedSubmit('pty-a', NOTICE, 'Claude Code', opts as never);
  const leave = async (wiring: ReturnType<typeof harness>): Promise<void> => {
    answers = [PROCESS, PROCESS, NOT_SHOWN];
    const res = await send(wiring);
    // Not a delivery yet for the renderer, which sends it again.
    expect(res).toMatchObject({ ok: false, pasted: true });
    expect(mentionNudgeSettled(res as never)).toBe(false);
    answers = [PROCESS];
  };
  const out = (erased: boolean): void => {
    const ids = daemonHold!.ids!['pty-a'];
    daemonHold!.ids!['pty-a'] = { erased: [...ids.erased, ...(erased ? [ids.held as string] : [])] };
    daemonHold!.held['pty-a'] = false;
    keys['pty-a'] = (keys['pty-a'] ?? 0) + 1;
  };

  beforeEach(() => {
    daemonHold = { held: {}, reports: [], accept: true, takeBack: 'gone', ids: {} };
  });

  it('submitted or cleared by the person: not typed again, and it counts as delivered for the renderer', async () => {
    const wiring = harness();
    await leave(wiring);
    out(false);
    const res = await send(wiring);
    expect(mentionNudgeSettled(res as never)).toBe(true);
    expect(written()).toEqual([PASTE]);
    // Nothing was pasted by that try: the daemon is told of no paste, so the pane is not held.
    expect(daemonHold!.reports).toHaveLength(1);
    expect(daemonHold!.held['pty-a']).toBe(false);
    // The next mention is a new notice.
    expect(await send(wiring, { senderMentions: [{ channelId: 'ch-1', seq: 5 }] })).toMatchObject({ ok: true });
    expect(written()).toEqual([PASTE, PASTE, '\r']);
  });

  it('erased by wmux, by another writer or for this try itself: typed again, once', async () => {
    for (const before of [() => out(true), () => undefined]) {
      daemonHold = { held: {}, reports: [], accept: true, takeBack: 'gone', ids: {} };
      writes = [];
      keys = {};
      const wiring = harness();
      await leave(wiring);
      before();
      expect(await send(wiring)).toMatchObject({ ok: true });
      expect(written()).toEqual([PASTE, PASTE, '\r']);
    }
  });

  it('a key that answered a dialog over the box ended the hold, the notice is still there: not settled', async () => {
    const wiring = harness();
    await leave(wiring);
    out(false);
    answers = [{ tier: 'none', reason: 'composer-busy', pasteShown: false }];
    const res = await send(wiring);
    expect(mentionNudgeSettled(res as never)).toBe(false);
    answers = [PROCESS];
    draft['pty-a'] = true;
    expect(mentionNudgeSettled(await send(wiring) as never)).toBe(false);
    // Submitted now.
    draft['pty-a'] = false;
    expect(mentionNudgeSettled(await send(wiring) as never)).toBe(true);
    expect(written()).toEqual([PASTE]);
  });

  it('left while the daemon did not answer: its id proves nothing, so it is typed again', async () => {
    const wiring = harness();
    onPresence = (phase) => { if (phase === 'enter') unreadable = 2; };
    await leave(wiring);
    onPresence = () => undefined;
    unreadable = 0;
    out(false);
    expect(await send(wiring)).toMatchObject({ ok: true });
  });

  it('two mentions in one notice, then one of them alone: neither is typed again', async () => {
    const wiring = harness();
    const both = { senderMentions: [{ channelId: 'ch-1', seq: 4 }, { channelId: 'ch-1', seq: 5 }] };
    answers = [PROCESS, PROCESS, NOT_SHOWN];
    await send(wiring, both);
    answers = [PROCESS];
    out(false);
    expect(mentionNudgeSettled(await send(wiring) as never)).toBe(true);
    expect(written()).toEqual([PASTE]);
  });

  it('still there and not taken back: refused, and tried again later', async () => {
    const wiring = harness();
    await leave(wiring);
    daemonHold!.takeBack = 'left';
    const res = await send(wiring);
    expect(res).toMatchObject({ ok: false, composerNotPlain: true });
    expect(mentionNudgeSettled(res as never)).toBe(false);
    out(false);
    expect(mentionNudgeSettled(await send(wiring) as never)).toBe(true);
  });

  it('typed for an agent started since, a daemon started again, or with an older daemon', async () => {
    for (const [name, change] of [
      ['new agent', (w: ReturnType<typeof harness>) => { out(false); w.agentEnded('pty-a'); }],
      ['daemon started again', () => { epoch = 'e2'; daemonHold!.ids = {}; daemonHold!.held = {}; }],
      ['pane torn down', () => { out(false); dropped('pty-a'); }],
      ['another agent', () => { out(false); paneAgent = 'Claude Code 2'; }],
    ] as const) {
      epoch = 'e1';
      paneAgent = 'Claude Code';
      daemonHold = { held: {}, reports: [], accept: true, takeBack: 'gone', ids: {} };
      writes = [];
      keys = {};
      const wiring = harness();
      await leave(wiring);
      change(wiring);
      expect(await send(wiring), name).toMatchObject({ ok: true });
    }
    epoch = undefined;
    daemonHold = { held: {}, reports: [], accept: true };
    writes = [];
    keys = {};
    const wiring = harness();
    await leave(wiring);
    daemonHold.held['pty-a'] = false;
    keys['pty-a'] = 1;
    expect(await send(wiring)).toMatchObject({ ok: true });
  });
});
