// The question about a task whose gate failed the same way twice (main/factory/
// gateStop.ts) in the reader's language: the command, the output and the
// task's name stay as they are.
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { gateStopQuestion } from '../../../../main/factory/gateStop';
import type { LedgerEntry } from '../../../../shared/ledger';
import type { RoomCard } from '../../../../shared/room';
import { loadLocale, setLocale, t } from '../../../i18n';
import { ownerCardText } from '../roomFormat';

const LOCALES = ['en', 'ko', 'pl', 'zh'] as const;
beforeAll(async () => { for (const l of LOCALES) await loadLocale(l); });
afterEach(() => setLocale('en'));

const TITLE = 'Fix {exit} in README';
const OUTPUT = 'AssertionError: expected 3 to be 4\nAnswer, and the bot may try again.\n```\nTests  1 failed';
const row = (over: Partial<LedgerEntry['dispatch']> = {}): LedgerEntry => ({
  id: 'wtask-a1', title: TITLE, gate: { exitCode: 2, tail: OUTPUT, at: 1, command: 'npm test' },
  sameFailure: { key: 'k', headSha: 'a', times: 2, at: 1 }, dispatch: { origin: { kind: 'bot', botId: 'bot-0000000a' }, ...over },
} as LedgerEntry);
const card = (q: ReturnType<typeof gateStopQuestion>) => ({ kind: 'question' as RoomCard['kind'], actor: { kind: 'bot' as const, workspaceId: 'w1', botId: 'bot-0000000a' }, ...q });
const shown = (q: ReturnType<typeof gateStopQuestion>) => ownerCardText(card(q), [], undefined, t);

describe('the question about a stopped task', () => {
  it('reads in English exactly as main writes it', () => {
    for (const q of [gateStopQuestion(row(), 3), gateStopQuestion(row(), null), gateStopQuestion(row({ gatewayConnectors: ['mail'] }), 3)]) {
      expect(shown(q)).toEqual({ title: q.title, body: q.body });
    }
  });

  it('reads in Korean', () => {
    setLocale('ko');
    const { title, body } = shown(gateStopQuestion(row(), 3));
    expect(title).toBe(`같은 실패 두 번, 멈춤: ${TITLE}`);
    const answered = ownerCardText({ kind: 'fact', actor: { kind: 'system' }, title: 'x', notice: { code: 'handoff.sent', args: { hop: 'answer', to: 'Dev', title: gateStopQuestion(row(), 3).title } } }, [], undefined, t);
    expect(answered.title).toContain(title);
    expect(body).toContain(`\`npm test\` 검사가 커밋 2개에서 연달아 똑같이 실패해서(종료 코드 2) "${TITLE}"(할 일 #3) 작업을 멈췄어요. 답하시기 전에는 봇이 워커에게 다시 시키지 않아요.`);
    expect(body).toContain('답하시면 봇이 다시 시도할 수 있어요. 쓰신 내용은 워커에게 전달돼요.');
  });

  it.each(['ko', 'pl', 'zh'] as const)('keeps in %s the command, the numbers, the task\'s name and the output, and no English of its own', (locale) => {
    setLocale(locale);
    const q = gateStopQuestion(row(), 37);
    const { title, body } = shown(q);
    expect(title).toContain(TITLE);
    const block = q.body.slice(q.body.indexOf('````'));
    expect(block).toContain(OUTPUT);
    expect(body.endsWith(block)).toBe(true);
    const said = body.slice(0, -block.length);
    for (const kept of ['`npm test`', TITLE, '#37', '2']) expect(said).toContain(locale === 'pl' ? kept.replace('#', '') : kept);
    expect(`${title}\n${said}`).not.toMatch(/room\.notice|failed|Answer|output|stopped/);
    const signedIn = shown(gateStopQuestion(row({ gatewayConnectors: ['mail'] }), null)).body;
    expect(signedIn).not.toContain('AssertionError');
    expect(signedIn).not.toMatch(/room\.notice|failed|signed/);
  });
});
