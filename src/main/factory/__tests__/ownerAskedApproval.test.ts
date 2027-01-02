// What the owner asks a bot for in a conversation that took in outside text
// (a routine, a note, a new skill) goes to an approval card instead of a refusal: only
// on the owner's own stored message, shown whole on a desktop card, saved
// once by its Approve, checked again then, and never undone, typed or chipped.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', isPackaged: false, on: vi.fn() }, ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn() }, BrowserWindow: class {} }));

import type { BotBinding, BotProfile } from '../../../shared/bot';
import { ROUTINE_LIMITS } from '../../../shared/botRoutine';
import { ROOM_LIMITS, dmThreadId, type RoomCard } from '../../../shared/room';
import type { RpcContext } from '../../../shared/rpc';
import type { WakeItem } from '../../../shared/wake';
import type { RoutineSchedule } from '../../../shared/botRoutine';
import { FILES_MAY, PAGE_MAY } from '../routines';
import { ApprovalService, ownerAskedLines, routineCardLines } from '../approvals';
import { readMemoryView, updateMemory } from '../botMemory';
import { TAINTED_CONVERSATION_SAVES_NOTHING, __resetConversationMarksForTesting, conversationMarks, conversationSignedIn, conversationTainted, markConversation, noteWordsShown, startConversation, takeMarkRefusals } from '../conversationMarks';
import { SKILL_CARD_LINES } from '../../../shared/botSkill';
import { OWNER_EXCERPT_MAX, addNowOf, ownerCardProof, type OwnerCardProof } from '../ownerAsked';
import { RoomWriter } from '../roomWriter';
import { BotSkillStore } from '../botSkills';
import { SKILL_CHANGE_REFUSED, registerSkillHandlers, skillApprovalHost } from '../../pipe/handlers/skill.rpc';
import { RoutineStore, routinesPath } from '../routines';
import { __resetRedactedSecretsForTesting, setRedactedSecrets } from '../secretRedaction';
import { handleMemoryUpdate, ownerProfileApprovalHost } from '../../pipe/handlers/memory.rpc';
import { ROUTINE_CHANGE_REFUSED, ROUTINE_THREAD_REFUSED, registerRoutineHandlers, routineApprovalHost } from '../../pipe/handlers/routine.rpc';
import { handlePhoneBotApprovalCommand } from '../../phone/PhoneBotApprovals';
import { PHONE_BOT_APPROVAL_DECIDE_COMMAND } from '../../../shared/phoneBotApprovals';

const WS = 'ws-1';
const A = 'bot-0000000a';
const binding: BotBinding = { workspaceId: WS, botId: A, role: 'lead' };
const asBot: RpcContext = { origin: 'local', bot: binding };
const NOW = new Date(2026, 9, 26, 10, 0).getTime();

let dir = '';
const stores: RoutineStore[] = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-owner-asked-'));
});
afterEach(async () => {
  __resetRedactedSecretsForTesting();
  await Promise.all(stores.splice(0).map((s) => s.flush().catch(() => undefined)));
  fs.rmSync(dir, { recursive: true, force: true });
});

/** `live`: the gates ask the bot's real conversation (conversationMarks.ts). */
function rig(opts: { signedIn?: boolean; wakeTainted?: boolean; guest?: boolean; live?: boolean } = {}) {
  const tainted = opts.live ? conversationTainted : () => true;
  const signedIn = opts.live ? conversationSignedIn : () => opts.signedIn ?? false;
  const state = { now: NOW, enabled: true, wakeId: 'w-1', proof: null as OwnerCardProof | null };
  const profile = (): BotProfile => ({
    version: 1, id: A, workspaceId: WS, role: 'lead', name: 'Dev', engine: { kind: 'claude-sdk' }, triggers: [],
    budget: { maxTurnsPerDay: 9, maxConcurrentWorkers: 1, maxWorkerHoursPerDay: 1, turnTimeoutMs: 1 } as BotProfile['budget'],
    enabled: state.enabled, createdAt: 0, updatedAt: 0,
  });
  const writer = new RoomWriter({ dir: path.join(dir, 'rooms') });
  const store = new RoutineStore({
    file: routinesPath(dir), now: () => state.now, bots: () => ({ get: (id: string) => (id === A ? profile() : null) }),
    wakes: () => null, factLog: () => null, rooms: () => writer, factoryEnabled: () => true, appsProblem: () => null, log: () => undefined,
  });
  stores.push(store);
  store.load();
  const skills = new BotSkillStore({ wmuxDir: dir, now: () => state.now });
  const make = () => new ApprovalService({
    file: path.join(dir, 'factory', 'approvals.json'),
    bots: () => ({ listEnabled: () => [profile()], get: (id) => (id === A ? profile() : null) }),
    runningWake: () => ({ wakeId: state.wakeId, attempt: 1, threadId: 'general' as never, tainted: true, guest: false, signedIn: false, ownerWords: true }),
    readPr: async () => { throw new Error('no PR'); },
    ghLogin: async () => null,
    rooms: () => writer,
    merge: () => null,
    ownerProfile: () => ownerProfileApprovalHost(() => dir, () => undefined),
    routines: () => routineApprovalHost(() => store),
    skills: () => skillApprovalHost(() => skills, () => undefined),
    now: () => state.now,
    log: () => undefined,
  });
  const svc = make();
  /** The same file, read by a new service. */
  const restarted = () => make();
  const handlers = new Map<string, (raw: unknown, ctx?: RpcContext) => Promise<unknown>>();
  registerRoutineHandlers({ register: (m, h) => handlers.set(m, h as never) }, {
    store: () => store,
    ownerWords: () => true,
    guestWake: () => false,
    conversationTainted: tainted,
    conversationSignedIn: signedIn,
    wakeTainted: () => opts.wakeTainted ?? false,
    ownerCard: () => state.proof,
    approvals: () => svc,
  });
  registerSkillHandlers({ register: (m, h) => handlers.set(m, h as never) }, {
    store: () => skills,
    approvals: () => svc,
    emit: () => undefined,
    conversationTainted: tainted,
    conversationSignedIn: signedIn,
    wakeTainted: () => opts.wakeTainted ?? false,
    guestWake: () => opts.guest ?? false,
    ownerCard: () => state.proof,
    ownerWords: () => 'learn this',
  });
  const teach = (raw: Record<string, unknown> = {}) => (handlers.get('skill.propose') as (r: unknown, c?: RpcContext) => Promise<Record<string, unknown>>)({ name: 'report', content: SKILL, reason: 'you asked', ...raw }, asBot);
  const setRoutine = (raw: Record<string, unknown>) => (handlers.get('routine.set') as (r: unknown, c?: RpcContext) => Promise<Record<string, unknown>>)(raw, asBot);
  const note = (raw: Record<string, unknown>) => handleMemoryUpdate({ target: 'memory', ...raw }, asBot, {
    wmuxDir: () => dir, emit: () => undefined, guestWake: () => false, tainted: () => false,
    conversation: opts.live ? conversationMarks : () => ({ tainted: true, signedIn: false }), signedIn: opts.live ? conversationSignedIn : () => false, ownerCard: () => state.proof,
    proposeAsked: (bot, ask, proof) => svc.proposeOwnerAsked(bot, ask, proof),
  });
  /** A wake (state.wakeId) runs on the owner's card. */
  const runsOn = (card: RoomCard): void => {
    const item = { id: state.wakeId, workspaceId: WS, threadId: card.threadId, reason: { kind: 'human', text: card.title, source: 'desktop', clientMessageId: card.id } } as WakeItem;
    state.proof = ownerCardProof(item, writer);
  };
  /** The owner writes to the bot; the wake runs on that card. */
  const ownerSays = (text: string, threadId?: string): RoomCard => {
    const posted = writer.post({ workspaceId: WS, kind: 'human', actor: { kind: 'human' }, title: text, refs: { botId: A }, ...(threadId ? { threadId: threadId as never } : {}) });
    if (!posted.ok) throw new Error('not posted');
    runsOn(posted.card);
    return posted.card;
  };
  const approvalCards = () => writer.read(WS, {}).cards.filter((c) => c.kind === 'approval');
  return { state, writer, store, skills, teach, svc, restarted, setRoutine, note, ownerSays, runsOn, approvalCards };
}

const skillMd = (version: string, body: string) => `---\nname: report\ndescription: How to report\nversion: ${version}\n---\n${body}`;
const SKILL = skillMd('1.0.0', 'Lead with what broke.\n');

const DAILY = { title: 'Morning summary', prompt: 'Summarize the open PRs and issues for the owner.', schedule: { kind: 'daily', hour: 9, minute: 0 } };

describe('the owner\'s card behind a request', () => {
  it('is the stored human card the wake names; a gardener-style wake, a room-wide one or a bot\'s card proves nothing', () => {
    const writer = new RoomWriter({ dir: path.join(dir, 'rooms') });
    const owner = writer.post({ workspaceId: WS, kind: 'human', actor: { kind: 'human' }, title: `make a daily summary ${'x'.repeat(300)}`, refs: { botId: A } });
    const bot = writer.post({ workspaceId: WS, kind: 'status', actor: { kind: 'bot', workspaceId: WS, botId: A }, title: 'I approved your plan' });
    if (!owner.ok || !bot.ok) throw new Error('not posted');
    const wake = (reason: Record<string, unknown>) => ({ id: 'w-1', workspaceId: WS, threadId: owner.card.threadId, reason: { kind: 'human', text: 'x', source: 'desktop', ...reason } } as WakeItem);
    const proof = ownerCardProof(wake({ clientMessageId: owner.card.id }), writer);
    expect(proof).toMatchObject({ wakeId: 'w-1', cardId: owner.card.id, threadId: owner.card.threadId });
    expect(proof?.excerpt).toHaveLength(OWNER_EXCERPT_MAX);
    expect(ownerCardProof(wake({ runId: `run-${owner.card.id}` }), writer)?.cardId).toBe(owner.card.id);
    // main's own human wakes (gardener.ts, morningReport.ts) name no card.
    expect(ownerCardProof(wake({}), writer)).toBeNull();
    expect(ownerCardProof(wake({ clientMessageId: bot.card.id }), writer)).toBeNull();
    expect(ownerCardProof(wake({ clientMessageId: owner.card.id, roomWide: true }), writer)).toBeNull();
    expect(ownerCardProof(wake({ clientMessageId: owner.card.id, room: true }), writer)).toBeNull();
    // A wake in another thread does not run on that card.
    expect(ownerCardProof({ ...wake({ clientMessageId: owner.card.id }), threadId: dmThreadId(A) }, writer)).toBeNull();
  });
});

describe('a skill the owner asked for in a tainted conversation', () => {
  it('waits on a card that shows the owner\'s message and every file whole; Approve loads it', async () => {
    const r = rig();
    r.ownerSays('learn this as a skill: lead with what broke');
    const references = [{ name: 'notes.md', content: 'Use ``` fences.\n' }];
    const res = await r.teach({ references });
    expect(res).toMatchObject({ ok: true, pending: true });
    expect(r.skills.index(A)).toEqual([]);
    const card = r.approvalCards()[0];
    expect(card.title).toBe('Add the skill report 1.0.0?');
    expect(card.body).toContain('```text\nlearn this as a skill: lead with what broke\n```');
    expect(card.body).toContain(`SKILL.md:\n\`\`\`text\n${SKILL}\n\`\`\``);
    expect(card.body).toContain('references/notes.md:\n````text\nUse ``` fences.\n\n````');
    // The same skill again is that request; another one on the same message waits its turn.
    expect(await r.teach({ references })).toMatchObject({ ok: true, duplicate: true, approvalId: res.approvalId });
    expect(await r.teach({ content: skillMd('1.0.0', 'Other.\n') })).toMatchObject({ ok: false, code: 'too_many' });
    expect(r.approvalCards()).toHaveLength(1);
    expect((await r.svc.decide({ requestId: res.approvalId as string, decision: 'approve' }, 'desktop')).ok).toBe(true);
    expect(r.skills.read(A, 'report')).toMatchObject({ ok: true, content: SKILL });
    // An update is not proposed from here, even on the owner's words.
    r.ownerSays('and update it');
    expect(await r.teach({ content: skillMd('1.1.0', 'New.\n') })).toMatchObject({ ok: false, message: SKILL_CHANGE_REFUSED });
    expect(r.approvalCards()).toHaveLength(1);
  });

  it('a guest\'s wake, a tainted wake, a signed-in conversation or no owner card: no card and no files', async () => {
    for (const opts of [{ guest: true }, { wakeTainted: true }, { signedIn: true }, {}]) {
      const r = rig(opts);
      if (Object.keys(opts).length > 0) r.ownerSays('learn this');
      expect(await r.teach()).toMatchObject({ ok: false, message: expect.stringContaining(TAINTED_CONVERSATION_SAVES_NOTHING) });
      expect(r.approvalCards()).toEqual([]);
      expect(r.skills.list(A)).toEqual([]);
    }
  });

  it('text the card would not show as it is, an inline command, or a skill too long for the card is refused whole', async () => {
    const r = rig();
    r.ownerSays('learn this');
    for (const raw of [
      { references: [{ name: 'notes.md', content: 'a\u200Bb' }] },
      { content: skillMd('1.0.0', 'State: !`git status`\n') },
      { content: SKILL.replace('How to report', '"How to \\x72eport\\u200b"') },
      // A line of the body, or of another field, does not stand in for the front matter's.
      { content: SKILL.replace('How to report', '"How to \\x72eport"').replace('Lead with', 'description: How to report\nLead with') },
      { content: `\uFEFF${SKILL.replace('How to report', '"How to \\x72eport"')}\n---\ndescription: How to report\n---\n` },
      { content: skillMd('1.0.0', '```!\ngit status\n```\n') },
      { content: skillMd('1.0.0', `${'x'.repeat(79)}\n`.repeat(Math.ceil(ROOM_LIMITS.CARD_BODY_MAX / 80))) },
    ]) expect(await r.teach(raw)).toMatchObject({ ok: false });
    expect(r.approvalCards()).toEqual([]);
    expect(r.skills.list(A)).toEqual([]);
  });

  it('a proposal waiting from elsewhere is not replaced', async () => {
    const r = rig();
    const own = r.svc.proposeSkill(binding, { name: 'report', hash: 'h', version: '1.0.0', update: false, diff: '+ x', reason: 'learned' });
    const clean = r.skills.propose(A, { name: 'report', content: SKILL, reason: 'learned' });
    if (!own.ok || !clean.ok) throw new Error('not proposed');
    r.skills.attachApproval(A, 'report', clean.hash, own.request.requestId);
    r.ownerSays('learn this');
    expect(await r.teach({ content: skillMd('1.0.0', 'Other.\n') })).toMatchObject({ ok: false, code: 'not_authorized' });
    expect(r.svc.get(own.request.requestId)?.state).toBe('pending');
    expect(r.skills.list(A)[0].proposed?.approvalId).toBe(own.request.requestId);
  });

  it('a proposal waiting from another message of the owner is not replaced', async () => {
    const r = rig();
    r.ownerSays('learn this');
    const first = await r.teach();
    r.ownerSays('learn that');
    expect(await r.teach({ content: skillMd('1.0.0', 'Other.\n') })).toMatchObject({ ok: false, code: 'not_authorized' });
    expect(await r.teach()).toMatchObject({ ok: false, code: 'not_authorized' });
    expect(r.approvalCards().filter((c) => c.state === 'open')).toHaveLength(1);
    expect(r.skills.list(A)[0].proposed?.approvalId).toBe(first.approvalId);
  });

  it('a card its proposal could not be linked to closes; when it cannot close either, the same skill again links them', async () => {
    const r = rig();
    r.ownerSays('learn this');
    vi.spyOn(r.skills, 'attachApproval').mockReturnValueOnce(false);
    expect(await r.teach()).toMatchObject({ ok: false, code: 'write_failed' });
    expect(r.approvalCards().filter((c) => c.state === 'open')).toEqual([]);

    vi.spyOn(r.skills, 'attachApproval').mockReturnValueOnce(false);
    const stuck = vi.spyOn(r.svc, 'withdraw').mockReturnValueOnce(false);
    expect(await r.teach()).toMatchObject({ ok: false, message: expect.stringContaining('its card is still open') });
    stuck.mockRestore();
    const again = await r.teach();
    expect(again).toMatchObject({ ok: true, pending: true });
    expect(r.skills.list(A)[0].proposed?.approvalId).toBe(again.approvalId);
    expect(r.approvalCards().filter((c) => c.state === 'open')).toHaveLength(1);
    expect((await r.svc.decide({ requestId: again.approvalId as string, decision: 'approve' }, 'desktop')).ok).toBe(true);
    expect(r.skills.index(A).map((s) => s.name)).toEqual(['report']);
  });

  it('files that could not be written close the card, and the same message may ask again', async () => {
    const r = rig();
    r.ownerSays('learn this');
    const spy = vi.spyOn(r.skills, 'writeProposal').mockReturnValueOnce({ ok: false, code: 'write_failed', message: 'disk full' });
    expect(await r.teach()).toMatchObject({ ok: false, message: 'disk full' });
    expect(r.approvalCards()[0].state).not.toBe('open');
    spy.mockRestore();
    expect(await r.teach()).toMatchObject({ ok: true, pending: true });
    expect(r.approvalCards().filter((c) => c.state === 'open')).toHaveLength(1);
  });
});

describe('a routine the owner asked for in a tainted conversation', () => {
  it('waits on a card that shows the owner\'s message and every field; Approve saves it once', async () => {
    const r = rig();
    r.ownerSays('make a daily 09:00 summary routine');
    const res = await r.setRoutine({ ...DAILY, quietHours: { start: '22:00', end: '07:00' } });
    expect(res).toMatchObject({ ok: true, pending: true });
    expect(r.store.list(A)).toEqual([]);
    const card = r.approvalCards()[0];
    expect(card.title).toBe('Save this routine?');
    expect(card.body).toContain('```text\nmake a daily 09:00 summary routine\n```');
    expect(card.body).toContain(`Schedule: daily at 09:00 (${Intl.DateTimeFormat().resolvedOptions().timeZone} time); next run 2026-10-27 09:00`);
    expect(card.body).toContain('Quiet hours: 22:00–07:00');
    expect(card.body).toContain('Runs in: General');
    expect(card.body).toContain(`\`\`\`text\n${DAILY.prompt}\n\`\`\``);
    // The same routine asked again in the turn is that card; another is refused.
    expect(await r.setRoutine({ ...DAILY, quietHours: { start: '22:00', end: '07:00' } })).toMatchObject({ ok: true, approvalId: res.approvalId });
    expect(await r.setRoutine({ ...DAILY, title: 'Other' })).toMatchObject({ ok: false, code: 'too_many' });

    const id = res.approvalId as string;
    expect(r.svc.decide({ requestId: id, decision: 'approve' }, 'desktop')).toMatchObject({ ok: true, request: { state: 'approved' } });
    expect(r.svc.decide({ requestId: id, decision: 'approve' }, 'desktop')).toMatchObject({ ok: false, code: 'not_pending' });
    // Applied again (a retried Approve), the request's key keeps it one routine.
    const approved = r.svc.get(id);
    if (!approved) throw new Error('no request');
    expect(routineApprovalHost(() => r.store).approve(approved)).toBeNull();
    expect(r.store.list(A)).toEqual([expect.objectContaining({ title: DAILY.title, prompt: DAILY.prompt, quietHours: { start: '22:00', end: '07:00' } })]);
    // Saved already: no Undo.
    expect(r.svc.decide({ requestId: id, decision: 'undo' }, 'desktop')).toMatchObject({ ok: false, code: 'too_late' });
  });

  it('that reads apps says so on the card, and still does once approved after a restart', async () => {
    const r = rig();
    r.ownerSays('every morning my mail');
    const res = await r.setRoutine({ ...DAILY, apps: ['gmail', 'google-calendar'] });
    const card = r.approvalCards()[0];
    expect(card.body).toContain('Reads: Gmail, Google Calendar');
    expect(card.body).toMatch(/wmux looks the prompt up in the apps/);
    expect(card.body).not.toMatch(/Each run wakes/);
    const again = r.restarted();
    expect(again.decide({ requestId: res.approvalId as string, decision: 'approve' }, 'desktop')).toMatchObject({ ok: true });
    expect(r.store.list(A)).toEqual([expect.objectContaining({ apps: ['gmail', 'google-calendar'], threadId: dmThreadId(A) })]);
  });

  it('is refused without the owner\'s card, from a signed-in conversation or a tainted turn, as a change, or for another thread', async () => {
    const noCard = rig();
    expect(await noCard.setRoutine(DAILY)).toEqual({ ok: false, code: 'not_authorized', message: TAINTED_CONVERSATION_SAVES_NOTHING });
    for (const o of [{ signedIn: true }, { wakeTainted: true }]) {
      const r = rig(o);
      r.ownerSays('make a routine');
      expect(await r.setRoutine(DAILY)).toEqual({ ok: false, code: 'not_authorized', message: TAINTED_CONVERSATION_SAVES_NOTHING });
    }
    const r = rig();
    r.ownerSays('make a routine');
    expect(await r.setRoutine({ ...DAILY, routineId: 'r-0123456789' })).toMatchObject({ ok: false, message: ROUTINE_CHANGE_REFUSED });
    expect(await r.setRoutine({ ...DAILY, threadId: dmThreadId('bot-0000000b') })).toMatchObject({ ok: false, message: ROUTINE_THREAD_REFUSED });
    expect(await r.setRoutine({ ...DAILY, threadId: dmThreadId(A) })).toMatchObject({ ok: true, pending: true });
    expect(r.approvalCards()).toHaveLength(1);
  });

  it('left without a thread, runs where the owner asked, as the card says', async () => {
    const r = rig();
    r.ownerSays('every morning, summarize the PRs for me', dmThreadId(A));
    const id = (await r.setRoutine(DAILY)).approvalId as string;
    expect(r.approvalCards()[0].body).toContain('Runs in: your 1:1 with Dev');
    expect(r.svc.get(id)?.routine?.threadId).toBe(dmThreadId(A));
    r.svc.decide({ requestId: id, decision: 'approve' }, 'desktop');
    expect(r.store.list(A)[0].threadId).toBe(dmThreadId(A));
  });

  it('is one request per owner message, whichever wake runs on it, and none once the owner answered', async () => {
    const r = rig();
    const card = r.ownerSays('make a daily summary routine');
    const first = await r.setRoutine(DAILY);
    // The same message run again in another wake (re-delivered, resumed).
    r.state.wakeId = 'w-2';
    r.runsOn(card);
    expect(await r.setRoutine(DAILY)).toMatchObject({ ok: true, approvalId: first.approvalId });
    expect(await r.setRoutine({ ...DAILY, title: 'Other' })).toMatchObject({ ok: false, code: 'too_many' });
    r.svc.decide({ requestId: first.approvalId as string, decision: 'deny' }, 'desktop');
    expect(await r.setRoutine(DAILY)).toMatchObject({ ok: false, message: expect.stringContaining('the owner already answered this request') });
    expect(r.approvalCards()).toHaveLength(1);
  });

  it('is refused when the owner\'s message itself cannot be quoted as it is', async () => {
    const r = rig();
    r.ownerSays('make a routine\u202e and more');
    expect(await r.setRoutine(DAILY)).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(r.approvalCards()).toHaveLength(0);
  });

  it('saves the schedule the card showed: what set checks reads back the same, every kind', () => {
    const r = rig();
    const kinds = [
      { schedule: { kind: 'interval', everyMs: 2 * 3_600_000 }, quietHours: { start: '22:00', end: '07:00' } },
      { schedule: { kind: 'daily', hour: 9, minute: 30, weekdays: [5, 1, 1, 3] } },
      { schedule: { kind: 'once', at: '2026-10-27T09:00+09:00' }, threadId: dmThreadId(A) },
    ];
    for (const k of kinds) {
      const shown = r.store.check({ botId: A }, { ...DAILY, ...k } as never);
      if (!shown.ok) throw new Error(shown.message);
      // Approve sets the stored fields: they check to the same fields again.
      expect(r.store.check({ botId: A }, shown.fields as never)).toEqual(shown);
      const saved = r.store.set({ botId: A, workspaceId: WS }, { ...shown.fields, clientRoutineId: `approval:${k.schedule.kind}` });
      expect(saved.ok && { title: saved.routine.title, prompt: saved.routine.prompt, schedule: saved.routine.schedule, quietHours: saved.routine.quietHours, threadId: saved.routine.threadId })
        .toEqual({ quietHours: undefined, threadId: undefined, ...shown.fields });
    }
  });

  it('is refused, not shown redacted, when it holds a stored secret, a key or a zero-width character', async () => {
    setRedactedSecrets([{ name: 'GH', value: 'ghp_stored_secret_value_1' }]);
    const r = rig();
    r.ownerSays('make a routine');
    for (const prompt of ['Use ghp_stored_secret_value_1 to read the PRs.', 'Read the PRs​ and reply.', 'token=Zx81qPq7Lm4Rt2Vw9Ks5Yt3Nb6Hd']) {
      expect(await r.setRoutine({ ...DAILY, prompt })).toMatchObject({ ok: false, code: 'invalid_argument' });
    }
    expect(r.approvalCards()).toHaveLength(0);
  });

  it('Approve checks it again: a one-time run that has passed, or a bot switched off', async () => {
    const r = rig();
    r.ownerSays('remind me in an hour');
    const res = await r.setRoutine({ ...DAILY, schedule: { kind: 'once', at: NOW + 3_600_000 } });
    const id = res.approvalId as string;
    r.state.enabled = false;
    expect(r.svc.decide({ requestId: id, decision: 'approve' }, 'desktop')).toMatchObject({ ok: false, code: 'not_now' });
    r.state.enabled = true;
    r.state.now = NOW + 2 * 3_600_000;
    expect(r.svc.decide({ requestId: id, decision: 'approve' }, 'desktop')).toMatchObject({ ok: false, code: 'stale', message: 'at must be in the future' });
    expect(r.svc.get(id)?.state).toBe('expired');
    expect(r.store.list(A)).toEqual([]);
  });

  it('is decided on its desktop card only: not the chip, typed words or the phone', async () => {
    const r = rig();
    r.ownerSays('make a routine');
    const id = (await r.setRoutine(DAILY)).approvalId as string;
    expect(r.svc.decide({ requestId: id, decision: 'approve', source: 'chip' }, 'desktop')).toMatchObject({ ok: false, code: 'not_here' });
    const ok = r.writer.post({ workspaceId: WS, kind: 'human', actor: { kind: 'human' }, title: 'ok', refs: { botId: A }, at: NOW });
    if (!ok.ok) throw new Error('not posted');
    expect(r.svc.onOwnerCard(ok.card)).toEqual([]);
    expect(handlePhoneBotApprovalCommand(PHONE_BOT_APPROVAL_DECIDE_COMMAND, { requestId: id, decision: 'approve' }, () => r.svc))
      .toEqual({ refused: { code: 'not_on_phone', message: 'a routine is approved in wmux on its card, where the change is shown' } });
    expect(r.svc.get(id)?.state).toBe('pending');
  });

  it('one that new files start says where it runs, that quiet hours hold files, and what a run may do; it fits too', () => {
    const lines = routineCardLines(
      { title: 't'.repeat(ROUTINE_LIMITS.TITLE_MAX), prompt: 'p'.repeat(ROUTINE_LIMITS.PROMPT_MAX), schedule: { kind: 'files', folder: `/${'d'.repeat(999)}`, endings: Array.from({ length: 20 }, () => 'abcdefghijkl') }, quietHours: { start: '22:00', end: '07:00' }, threadId: 'general' },
      { botId: A, botName: 'n'.repeat(64), now: NOW, timeZone: 'America/Argentina/ComodRivadavia' },
    );
    expect(lines).toEqual(expect.arrayContaining([expect.stringMatching(/^Runs in: your 1:1 with n/), expect.stringContaining('new files wait until they end'), expect.stringContaining('without your approval')]));
    expect(['Dev asks: Set up this routine you asked for.', ...ownerAskedLines('o'.repeat(OWNER_EXCERPT_MAX)), ...lines].join('\n').length).toBeLessThan(ROOM_LIMITS.CARD_BODY_MAX);
  });

  it('every kind reads in one order: what it does and when, the prompt, the title, then wmux\'s own short sentences', () => {
    const o = { botId: A, botName: 'Dev', now: NOW, timeZone: 'Asia/Seoul' };
    const page = { kind: 'page' as const, url: 'https://example.com/a', everyMs: 7_200_000 };
    const own = (schedule: RoutineSchedule, more: object = {}) => routineCardLines({ title: 'T', prompt: 'P', schedule, ...more }, o);
    const rest = ['', 'Prompt:', '```text', 'P', '```', '', 'Title:', '```text', 'T', '```', '', 'Approve to save this routine; Deny drops it. Each run wakes Dev afresh with this prompt.'];
    expect(own(page)).toEqual(['', 'Page:', '```text', 'https://example.com/a', '```', 'Each new line on it counts.', '', 'Looked at every 2 h; from now on', ...rest, 'Runs in: your 1:1 with Dev', PAGE_MAY]);
    expect(own({ ...page, word: 'Sold out', gone: true }).slice(4, 11)).toEqual(['```', '', 'Only when these words are gone from it:', '```text', 'Sold out', '```', '']);
    // A time of the day says whose; an interval has none.
    expect(own({ kind: 'interval', everyMs: 7_200_000 })).toEqual(['', 'Schedule: every 2 h; first run 2 h after you approve', ...rest, 'Runs in: General']);
    expect(own({ kind: 'daily', hour: 9, minute: 0 })[1]).toBe('Schedule: daily at 09:00 (Asia/Seoul time); next run 2026-10-27 09:00');
    expect(own({ kind: 'files', folder: '/v' })).toEqual(['', 'Schedule: when new files come into /v; from now on', ...rest, 'Runs in: your 1:1 with Dev', FILES_MAY]);
    expect(own({ kind: 'daily', hour: 9, minute: 0 }, { quietHours: { start: '22:00', end: '07:00' }, apps: ['gmail'] }).filter((l) => /^(Reads|Quiet|Approve)/.test(l)))
      .toEqual(['Reads: Gmail', 'Approve to save this routine; Deny drops it. At each run wmux looks the prompt up in the apps and brings you the answer; Dev does not see it.', 'Quiet hours: 22:00–07:00 (runs inside them are skipped)']);
  });

  it('fits whole on one card at its longest', () => {
    const lines = [
      'Dev asks: Set up this routine you asked for.',
      ...ownerAskedLines('o'.repeat(OWNER_EXCERPT_MAX)),
      ...routineCardLines(
        { title: 't'.repeat(ROUTINE_LIMITS.TITLE_MAX), prompt: 'p'.repeat(ROUTINE_LIMITS.PROMPT_MAX), schedule: { kind: 'daily', hour: 9, minute: 0, weekdays: [1, 2, 3, 4, 5] }, quietHours: { start: '22:00', end: '07:00' }, threadId: dmThreadId(A) },
        { botId: A, botName: 'n'.repeat(64), now: NOW, timeZone: 'America/Argentina/ComodRivadavia' },
      ),
    ];
    expect(lines.join('\n').length).toBeLessThan(ROOM_LIMITS.CARD_BODY_MAX);
  });
});

describe('approval_request', () => {
  it('names the tool that proposes a routine or a note', async () => {
    const r = rig();
    expect(await r.svc.request(binding, { action: 'routine', reason: 'x' })).toEqual({ ok: false, code: 'invalid', message: 'a routine is proposed with routine_set' });
    expect(await r.svc.request(binding, { action: 'bot_memory', reason: 'x' })).toEqual({ ok: false, code: 'invalid', message: 'a change to your notes is proposed with memory_update target memory' });
  });
});

describe('a note the owner asked for in a tainted conversation', () => {
  it('waits on a card; Approve writes it, and there is no Undo', () => {
    const r = rig();
    r.ownerSays('remember: blog posts end with "— E2E team"');
    const res = r.note({ action: 'add', text: 'Blog posts are polite and end with "— E2E team".' });
    expect(res).toMatchObject({ ok: true, pending: true });
    const id = res.ok ? res.approvalId as string : '';
    expect(r.approvalCards()[0].title).toBe('Add this to the bot\'s notes?');
    expect(readMemoryView(dir, 'memory', A).entries).toEqual([]);
    expect(r.svc.decide({ requestId: id, decision: 'approve' }, 'desktop')).toMatchObject({ ok: true, request: { state: 'approved' } });
    expect(readMemoryView(dir, 'memory', A).entries).toEqual(['Blog posts are polite and end with "— E2E team".']);
    expect(r.svc.decide({ requestId: id, decision: 'undo' }, 'desktop')).toMatchObject({ ok: false, code: 'too_late' });
  });

  it('Approve of a replace whose line changed since expires it', () => {
    const r = rig();
    updateMemory(dir, 'memory', A, { action: 'add', text: 'Deploys on Fridays' });
    r.ownerSays('we deploy on Mondays now');
    const asked = r.note({ action: 'replace', match: 'Fridays', text: 'Deploys on Mondays' });
    const id = asked.ok ? asked.approvalId as string : '';
    updateMemory(dir, 'memory', A, { action: 'replace', match: 'Fridays', text: 'Deploys on Tuesdays' });
    expect(r.svc.decide({ requestId: id, decision: 'approve' }, 'desktop')).toMatchObject({ ok: false, code: 'stale' });
    expect(r.svc.get(id)?.state).toBe('expired');
    expect(readMemoryView(dir, 'memory', A).entries).toEqual(['Deploys on Tuesdays']);
  });

  it('is refused from a conversation holding a signed-in task\'s data, or without the owner\'s card', () => {
    const r = rig();
    r.ownerSays('remember my rule');
    const deps = (signedIn: boolean, proof: OwnerCardProof | null) => ({
      wmuxDir: () => dir, emit: () => undefined, guestWake: () => false as const, tainted: () => false,
      conversation: () => ({ tainted: true, signedIn }), signedIn: () => signedIn, ownerCard: () => proof,
      proposeAsked: r.svc.proposeOwnerAsked.bind(r.svc),
    });
    expect(handleMemoryUpdate({ target: 'memory', action: 'add', text: 'A rule.' }, asBot, deps(true, r.state.proof))).toMatchObject({ ok: false, code: 'not_authorized' });
    expect(handleMemoryUpdate({ target: 'memory', action: 'add', text: 'A rule.' }, asBot, deps(false, null))).toMatchObject({ ok: false, code: 'not_authorized' });
    expect(r.approvalCards()).toHaveLength(0);
  });

  it('is refused when the entry a replace or remove shows holds a stored secret', () => {
    const r = rig();
    updateMemory(dir, 'memory', A, { action: 'add', text: 'The deploy word is plainwordvalue42' });
    setRedactedSecrets([{ name: 'WORD', value: 'plainwordvalue42' }]);
    r.ownerSays('forget the deploy word');
    expect(r.note({ action: 'remove', match: 'deploy word' })).toMatchObject({ ok: false, code: 'invalid' });
    expect(r.approvalCards()).toHaveLength(0);
  });

  it('a profile change from such a conversation goes to the same kind of card, and its Approve has no Undo either', () => {
    const r = rig();
    r.ownerSays('call me Kim');
    const res = handleMemoryUpdate({ target: 'user', action: 'add', text: 'The owner is Kim.' }, asBot, {
      wmuxDir: () => dir, emit: () => undefined, guestWake: () => false, tainted: () => false,
      conversation: () => ({ tainted: true, signedIn: false }), signedIn: () => false, ownerCard: () => r.state.proof,
      proposeAsked: (bot, ask, proof) => r.svc.proposeOwnerAsked(bot, ask, proof),
    });
    const id = res.ok ? res.approvalId as string : '';
    expect(r.svc.get(id)).toMatchObject({ action: 'owner_profile', ownerCardId: r.state.proof?.cardId });
    expect(r.approvalCards()[0].body).toContain('```text\ncall me Kim\n```');
    expect(r.svc.decide({ requestId: id, decision: 'approve' }, 'desktop')).toMatchObject({ ok: true });
    expect(r.svc.decide({ requestId: id, decision: 'undo' }, 'desktop')).toMatchObject({ ok: false, code: 'too_late' });
  });
});

describe('a skill too long for a card, asked for by the owner', () => {
  const files = (more = '') => ({ content: SKILL, references: [{ name: 'more.md', content: `Details.${more}` }] });
  const ask = (more = '') => ({ action: 'skill' as const, skill: { name: 'report', hash: 'h', version: '1.0.0' }, files: files(more) });
  const long = (r: ReturnType<typeof rig>, more = '') => r.svc.longSkillOwnerAsked({ workspaceId: WS, botId: A, role: 'lead' }, ask(more), must(r.state.proof));
  const must = <T,>(v: T | null | undefined): T => { if (v == null) throw new Error('missing'); return v; };

  it('is held to what a card is: the turn of the message, and texts that show as they are saved', () => {
    const r = rig();
    r.ownerSays('learn this page');
    expect(long(r)).toMatchObject({ ok: true, wakeId: r.state.wakeId });
    expect(r.approvalCards()).toEqual([]);
    expect(long(r, '\u202e')).toMatchObject({ ok: false, code: 'invalid' });
    r.state.wakeId = 'w-later';
    expect(long(r)).toMatchObject({ ok: false, code: 'not_running' });
  });

  it('is refused where the same message had a card already', async () => {
    const r = rig();
    r.ownerSays('learn how I report');
    expect(await r.teach()).toMatchObject({ ok: true });
    expect(long(r)).toMatchObject({ ok: false, code: 'too_many' });
  });
});

describe('addNowOf', () => {
  it('only the owner\'s own message in the bot\'s 1:1, and a run they started, take part in Add now', () => {
    const dm = dmThreadId(A);
    const cards = new Map<string, Partial<RoomCard>>([
      ['mine', { id: 'mine', kind: 'human', actor: { kind: 'human' }, threadId: dm, title: 'x' }],
      ['photo', { id: 'photo', kind: 'human', actor: { kind: 'human' }, threadId: dm, title: 'x', attachments: [{}] as never }],
      ['bots', { id: 'bots', kind: 'status', actor: { kind: 'bot', workspaceId: WS, botId: A }, threadId: dm, title: 'x' }],
      ['general', { id: 'general', kind: 'human', actor: { kind: 'human' }, threadId: 'general', title: 'x' }],
    ]);
    const writer = { get: (_ws: string, id: string) => (cards.get(id) as RoomCard | undefined) ?? null };
    const human = (id: string, over: Record<string, unknown> = {}, threadId: string = dm) => ({ id: 'w-1', workspaceId: WS, threadId, reason: { kind: 'human', text: 'words', source: 'desktop', clientMessageId: id, ...over } }) as WakeItem;
    const of = (item: WakeItem, wakes: WakeItem[] = []) => addNowOf(item, A, writer, wakes);
    expect(of(human('mine'))).toEqual({ message: 'words' });
    // The turn itself may carry photos or be a new conversation's; such a message is not added.
    expect(of(human('photo'))).toEqual({ message: null });
    expect(of(human('mine', { fresh: 'c-1' }))).toEqual({ message: null });
    expect(of({ ...human('mine'), threadId: undefined, reason: { kind: 'manual', by: 'human' } })).toEqual({ message: null });
    // Not theirs, not here, not to this bot alone, or drafted from what a bot read.
    expect(of(human('bots'))).toBeNull();
    expect(of(human('gone'))).toBeNull();
    expect(of(human('general', {}, 'general'))).toBeNull();
    expect(of(human('mine', { room: true }))).toBeNull();
    expect(of(human('mine', { suggestion: { id: 's' } }))).toBeNull();
    expect(of(human('mine'), [human('mine', { suggestion: { id: 's' } })])).toBeNull();
    expect(of(human('mine', {}, dmThreadId('bot-0000000b')))).toBeNull();
    for (const reason of [{ kind: 'routine', routineId: 'r', dueAt: 1 }, { kind: 'facts', factIds: ['f'], trigger: { kind: 'task.done' } }, { kind: 'mention', cardId: 'mine', handoffId: 'h', fromBotId: A }]) {
      expect(of({ ...human('mine'), reason } as WakeItem)).toBeNull();
    }
  });
});

describe('from a conversation that may hold something from a signed-in app, with no outside text', () => {
  afterEach(() => __resetConversationMarksForTesting());
  /** The bot was shown a card it wrote in a mail turn's own conversation. */
  const shown = (ofWake = false): void => {
    startConversation(A, { tainted: false, signedIn: false }, { ofWake });
    noteWordsShown(A, { botId: A, conversation: 'mail-turn', tainted: true, signedIn: true, ofWake: true });
    expect(conversationMarks(A)).toEqual({ tainted: false, signedIn: false });
  };
  const saves = (r: ReturnType<typeof rig>) => [
    async () => r.note({ action: 'add', text: 'Bills come on Mondays.' }) as unknown as Record<string, unknown>,
    () => r.setRoutine(DAILY),
    () => r.teach(),
  ];
  const saved = (r: ReturnType<typeof rig>): number => readMemoryView(dir, 'memory', A).entries.length + r.store.list(A).length + r.skills.index(A).length;

  it.each([false, true])('on the owner\'s message each waits on a card that says so (a wake\'s own conversation: %s)', async (ofWake) => {
    const r = rig({ live: true });
    shown(ofWake);
    r.ownerSays('keep this');
    for (const save of saves(r)) expect(await save()).toMatchObject({ ok: true, pending: true });
    expect(saved(r)).toBe(0);
    const cards = r.approvalCards();
    expect(cards).toHaveLength(3);
    for (const c of cards) {
      const lines = (c.body ?? '').split('\n');
      expect(lines).toContain(SKILL_CARD_LINES.signedIn);
      expect(lines).toContain(SKILL_CARD_LINES.yourAsk);
      expect(lines).not.toContain(SKILL_CARD_LINES.ownerAsked);
      expect(await r.svc.decide({ requestId: c.refs?.approvalId as string, decision: 'approve' }, 'desktop')).toMatchObject({ ok: true });
    }
    expect(saved(r)).toBe(3);
  });

  it.each([false, true])('without the owner\'s message each is refused, for what the conversation may hold (a wake\'s own: %s)', async (ofWake) => {
    const r = rig({ live: true });
    shown(ofWake);
    for (const save of saves(r)) {
      takeMarkRefusals(A);
      expect(await save()).toMatchObject({ ok: false, code: 'not_authorized', message: expect.stringContaining('may hold something from a signed-in app') });
      expect([...takeMarkRefusals(A)]).toEqual(['maybeSignedIn']);
    }
    expect([saved(r), r.approvalCards().length]).toEqual([0, 0]);
  });

  it('with outside text as well the card says both; a clean conversation saves a note and a routine at once', async () => {
    const both = rig({ live: true });
    shown();
    markConversation(A, 'tainted');
    both.ownerSays('keep this');
    both.note({ action: 'add', text: 'Bills come on Mondays.' });
    const lines = (both.approvalCards()[0].body ?? '').split('\n');
    expect(lines).toEqual(expect.arrayContaining([SKILL_CARD_LINES.signedIn, SKILL_CARD_LINES.ownerAsked]));

    startConversation(A, { tainted: false, signedIn: false });
    const [note, routine] = saves(both);
    expect(await note()).toMatchObject({ ok: true });
    expect(await routine()).toMatchObject({ ok: true });
    expect(saved(both)).toBe(2);
  });
});
