import { beforeEach, describe, expect, it } from 'vitest';
import type { SessionPromptScheduleResult } from '../../../shared/sessionPromptSchedule';
import { AUTH_RESUME_FORGET_MS, AUTH_RESUME_PACE_MS, AUTH_RESUME_PROBE_MS, AUTH_RESUME_RETRY_MS, AuthResumeRegistry, type AuthResumeIdentity } from '../AuthResumeRegistry';

const A = 'claude:';
const B = 'claude:/accounts/b';

describe('AuthResumeRegistry', () => {
  let clock: number;
  let pids: Record<string, number>;
  let sent: string[];
  let answers: Record<string, SessionPromptScheduleResult>;
  let reg: AuthResumeRegistry;

  /** A pane whose turn, started by a person, died on the sign-in. */
  const lose = (id: string, key = A): void => {
    reg.notePrompt(id, clock);
    clock += 1_000;
    reg.noteLost(id, key);
    clock += 1_000;
  };
  const prompt = (id: string, _key = A): void => { clock += 1_000; reg.notePrompt(id, clock); };
  const answer = (id: string, key = A): void => { clock += 1_000; reg.noteAnswer(id, key, clock); };
  const pass = async (ms = AUTH_RESUME_PACE_MS): Promise<void> => { clock += ms; await reg.tick(); };

  beforeEach(() => {
    clock = 1_000_000;
    pids = { w1: 11, w2: 12, w3: 13, caller: 14, healthy: 15 };
    sent = [];
    answers = {};
    reg = new AuthResumeRegistry({
      now: () => clock,
      identify: (id): AuthResumeIdentity | null => (pids[id] ? { slug: 'claude', incarnationId: `inc-${id}`, pid: pids[id] } : null),
      deliverContinue: async (id, expected, stillWanted) => {
        if (!stillWanted()) return 'error';
        if (expected.pid !== pids[id]) return 'session_changed';
        const result = answers[id] ?? 'sent';
        if (result === 'sent') sent.push(id);
        return result;
      },
    });
    reg.configure(true, new Map());
    for (const id of Object.keys(pids)) reg.noteAgent(id, pids[id]);
    clock += 1_000;
  });

  it("a healthy sibling's turn ends release nothing", async () => {
    lose('w1');
    prompt('healthy');
    answer('healthy');
    reg.noteAnswer('healthy', A, clock);
    await pass();
    expect(sent).toEqual([]);
  });

  it('a caller that failed and then answers a new prompt releases its workers, paced, once each', async () => {
    lose('caller');
    lose('w1');
    lose('w2');
    prompt('caller');
    await pass();
    expect(sent).toEqual([]); // a prompt alone proves nothing
    answer('caller');
    await reg.tick();
    expect(sent).toEqual(['w1']);
    await pass(AUTH_RESUME_PACE_MS - 1);
    expect(sent).toEqual(['w1']);
    await pass(1);
    expect(sent).toEqual(['w1', 'w2']);
    await pass();
    await pass(AUTH_RESUME_PROBE_MS);
    expect(sent).toEqual(['w1', 'w2']);
  });

  it('an answer from before the prompt is no proof', async () => {
    lose('caller');
    lose('w1');
    prompt('caller');
    reg.noteAnswer('caller', A, clock - 1);
    await pass();
    expect(sent).toEqual([]);
  });

  it('an answer whose prompt was never seen is proof, and the pane is not typed into later', async () => {
    lose('caller');
    lose('w1');
    reg.noteAnswer('caller', A, clock - 3_500); // a late hook of the turn that failed
    await pass();
    expect(sent).toEqual([]);
    answer('caller');
    await pass();
    await pass();
    expect(sent).toEqual(['w1']);
  });

  it('an agent relaunched in the same shell gets nothing', async () => {
    lose('w1');
    lose('w2');
    lose('caller');
    pids.w1 = 91; // replaced, and the daemon has not seen the edge yet
    pids.w2 = 92;
    reg.agentGone('w2');
    reg.noteAgent('w2', 92);
    prompt('caller');
    answer('caller');
    await pass();
    await pass();
    expect(sent).toEqual([]);
  });

  it("two accounts do not release each other's panes", async () => {
    lose('w1', A);
    lose('w2', B);
    lose('caller', B);
    prompt('caller', B);
    answer('caller', B);
    await pass();
    await pass();
    expect(sent).toEqual(['w2']);
    reg.noteSignedIn(B);
    await pass();
    expect(sent).toEqual(['w2']);
  });

  describe('after [Sign in again]', () => {
    beforeEach(() => {
      lose('w1');
      lose('w2');
      lose('w3');
    });

    it('one pane goes first and the rest wait for its answer', async () => {
      reg.noteSignedIn(A);
      await pass();
      await pass();
      expect(sent).toEqual(['w1']);
      prompt('w1');
      await pass();
      expect(sent).toEqual(['w1']);
      answer('w1');
      await pass();
      await pass();
      expect(sent).toEqual(['w1', 'w2', 'w3']);
    });

    it.each(['busy', 'folder_trust', 'unavailable', 'session_changed', 'error'] as const)('a first pane that answers %s passes its turn on', async (result) => {
      answers.w1 = result;
      reg.noteSignedIn(A);
      await pass();
      expect(sent).toEqual(['w2']);
    });

    it.each(['busy', 'unavailable'] as const)('a pane that answered %s is asked again later', async (result) => {
      answers.w1 = result;
      reg.noteSignedIn(A);
      await pass();
      prompt('w2');
      answer('w2');
      await pass();
      delete answers.w1;
      await pass(AUTH_RESUME_RETRY_MS);
      expect(sent).toEqual(['w2', 'w3', 'w1']);
    });

    it('a first pane that closes, stalls or fails on something else does not block the rest', async () => {
      reg.noteSignedIn(A);
      await pass();
      reg.drop('w1');
      await pass();
      expect(sent).toEqual(['w1', 'w2']);
      prompt('w2');
      clock += 1_000;
      reg.noteOtherFailure('w2', clock);
      await pass();
      expect(sent).toEqual(['w1', 'w2', 'w3']);
      lose('caller');
      reg.noteSignedIn(A);
      await pass(AUTH_RESUME_PROBE_MS);
      expect(sent).toEqual(['w1', 'w2', 'w3', 'caller']);
    });

    it('a first pane that fails on auth again stops everything until a person gives new evidence', async () => {
      reg.noteSignedIn(A);
      await pass();
      prompt('w1');
      reg.noteLost('w1', A);
      await pass(AUTH_RESUME_PROBE_MS);
      await pass();
      expect(sent).toEqual(['w1']);
      reg.noteSignedIn(A);
      await pass();
      expect(sent).toEqual(['w1', 'w2']);
    });
  });

  it('a pane that fails again after its continue gets no second one on the same evidence', async () => {
    lose('caller');
    lose('w1');
    prompt('caller');
    answer('caller');
    await pass();
    prompt('w1');
    reg.noteLost('w1', A);
    for (let i = 0; i < 5; i++) await pass();
    expect(sent).toEqual(['w1']);
  });

  it('a turn from before the sign-in that dies after it is continued too', async () => {
    prompt('w1');
    lose('caller');
    prompt('caller');
    answer('caller');
    clock += 1_000;
    reg.noteLost('w1', A);
    await pass();
    expect(sent).toEqual(['w1']);
  });

  it('an agent started after the losses is weak evidence, one from before is none', async () => {
    lose('w1');
    lose('w2');
    pids.fresh = 70;
    reg.noteAgent('fresh', 70);
    prompt('fresh');
    answer('fresh');
    await pass();
    await pass();
    expect(sent).toEqual(['w1']);
  });

  it('sends nothing until the app turns it on, nor after it is turned off, nor to a pane prompted again', async () => {
    reg.configure(false, new Map());
    lose('w1');
    lose('w2');
    lose('caller');
    prompt('w2');
    prompt('caller');
    answer('caller');
    await pass();
    expect(sent).toEqual([]);
    reg.configure(true, new Map());
    await pass();
    expect(sent).toEqual(['w1']);
  });

  it('a pane whose work was handed on gets nothing, until a person prompts it again', async () => {
    lose('w1');
    lose('w2');
    lose('w3');
    lose('caller');
    reg.configure(true, new Map([['w1', 'tab-9']])); // after the loss, as people do it
    reg.noteCopied('w2');
    prompt('caller');
    answer('caller');
    for (let i = 0; i < 4; i++) await pass();
    expect(sent).toEqual(['w3']);
    lose('w1'); // prompted by a person, and failed again
    lose('w2');
    reg.configure(true, new Map([['w1', 'tab-9']])); // the app restarts: the same hand-off
    reg.noteSignedIn(A);
    await pass();
    expect(sent).toEqual(['w3', 'w1']);
    reg.configure(true, new Map([['w1', 'tab-9'], ['w2', 'tab-12']])); // handed on again
    answer('w1');
    await pass();
    await pass();
    expect(sent).toEqual(['w3', 'w1']);
  });

  it('a hand-off while the continue is on its way stops it', async () => {
    lose('w1');
    reg.dispose();
    const wanted: boolean[] = [];
    reg = new AuthResumeRegistry({
      now: () => clock,
      identify: () => ({ slug: 'claude', incarnationId: 'i', pid: 1 }),
      deliverContinue: async (_id, _expected, stillWanted) => {
        wanted.push(stillWanted());
        reg.configure(true, new Map([['w1', 'tab-9']]));
        wanted.push(stillWanted());
        return 'error';
      },
    });
    reg.configure(true, new Map());
    reg.noteLost('w1', A);
    reg.noteSignedIn(A);
    await reg.tick();
    expect(wanted).toEqual([true, false]);
  });

  it('later agent starts never buy a pane a second continue; a person does', async () => {
    lose('w1');
    const start = (id: string, pid: number): void => { pids[id] = pid; reg.noteAgent(id, pid); prompt(id); answer(id); };
    start('new1', 71);
    await pass();
    expect(sent).toEqual(['w1']);
    prompt('w1');
    clock += 1_000;
    reg.noteLost('w1', A); // on another sign-in than its env says: fails whatever happens
    for (let i = 0; i < 4; i++) { start(`cron${i}`, 80 + i); await pass(); }
    expect(sent).toEqual(['w1']);
    reg.noteSignedIn(A);
    await pass();
    expect(sent).toEqual(['w1', 'w1']);
  });

  it("a loss in a pane that is not ours to continue leaves the account's evidence in place", async () => {
    lose('w1');
    reg.noteSignedIn(A);
    lose('wsl'); // no identity, and a prompt after the evidence
    await pass();
    expect(sent).toEqual(['w1']);
  });

  it('a pane moved to another conversation is forgotten', async () => {
    lose('w1');
    lose('w2');
    reg.forget('w1');
    reg.noteSignedIn(A);
    await pass();
    expect(sent).toEqual(['w2']);
  });

  it('interrupting the pane that went first lets the next one go at once, its prompt seen or not', async () => {
    lose('w1');
    lose('w2');
    reg.noteSignedIn(A);
    await pass();
    clock += 1_000;
    reg.noteOtherFailure('w1', clock);
    await pass();
    expect(sent).toEqual(['w1', 'w2']);
  });

  it('forgets a loss after 72 hours, not before', async () => {
    lose('w1');
    clock += AUTH_RESUME_FORGET_MS / 2;
    lose('w2');
    clock += AUTH_RESUME_FORGET_MS / 2;
    reg.noteSignedIn(A);
    await pass();
    expect(sent).toEqual(['w2']);
  });

  it('never registers a pane whose retry has another owner', async () => {
    delete pids.w1;
    lose('w1');
    reg.noteSignedIn(A);
    await pass();
    expect(sent).toEqual([]);
  });
});
