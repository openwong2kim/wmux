// Why main asks to save something (main/factory/approvals.ts), in the reader's
// language on the card: each sentence is still main's, and only the first line
// and wmux's own lines are worded, never the text to be saved.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MEMORY_CARD_WORDS } from '../../../../shared/botSkill';
import { loadLocale, setLocale, t } from '../../../i18n';
import { ASKED_WHY, ownerCardText } from '../roomFormat';

beforeAll(() => loadLocale('ko'));
afterEach(() => setLocale('en'));

const main = readFileSync(path.join(__dirname, '../../../../main/factory/approvals.ts'), 'utf8');

describe('a card that saves something', () => {
  it('every why is a sentence main still writes', () => {
    for (const why of [...ASKED_WHY.keys(), 'Save this routine?']) expect(main, why).toContain(`'${why}'`);
  });

  it('reads in Korean, but for what is saved', () => {
    setLocale('ko');
    const text = 'Dev asks: Keep this in my notes, as you asked.';
    const body = ['Dev asks: Keep this in my notes, as you asked.', '', `${MEMORY_CARD_WORDS.add} ${MEMORY_CARD_WORDS.notes}`, '', '```text', text, '```'].join('\n');
    const shown = ownerCardText({ kind: 'approval', title: MEMORY_CARD_WORDS.notesAdd, body, actor: { kind: 'bot', workspaceId: 'w1', botId: 'bot-0000000a' } }, [], undefined, t);
    expect(shown.title).toBe('봇의 메모에 추가할까요?');
    expect(shown.body.split('\n')[0]).toBe('Dev의 요청: 말씀하신 대로 메모에 적어 둘게요.');
    expect(shown.body).toContain(`\`\`\`text\n${text}\n`);
    // A why of the bot's own stays as it wrote it.
    const own = ownerCardText({ kind: 'approval', title: MEMORY_CARD_WORDS.notesAdd, body: body.replace('Keep this in my notes, as you asked.', 'Because.'), actor: { kind: 'bot', workspaceId: 'w1', botId: 'bot-0000000a' } }, [], undefined, t);
    expect(own.body.split('\n')[0]).toBe('Dev의 요청: Because.');
  });
});
