// ─── The words of a bot's search, as they stand in a room ──────────────────
//
// A Korean word rarely stands in a text as it is asked for: a particle or an
// ending hangs on it (서버에, 서버는, 배포한). Those are cut from the words of
// the query alone, and what is left is looked for inside the text, so nothing
// has to be known about the text. A word is never cut to fewer than two
// syllables. What a cut finds too much (박지은 → 박지 finds 박지윤) does not keep
// out the cards that hold the word as it was typed (RoomWriter.searchFor).

const HANGUL = /^[가-힣]+$/;
const PARTICLE = /(?:에게서|에서|에게|한테|께서|까지|부터|보다|처럼|으로|이랑|이나|이라|라고|은|는|이|가|을|를|에|의|로|와|과|도|만|랑)$/;
/** Those that are cut right behind a digit: 3만 and 5도 are amounts. */
const AFTER_DIGIT = /^(?:에서|까지|부터|보다|으로|은|는|을|를|에)$/;
const TITLE = /(?:씨|님)$/;
/** 하다 and 되다 behind a noun, in the forms a question has them. */
const VERB = /(?:했|할|한|해|하|합|됐|될|된|돼|되|됩)(?:습니다|습니까|니다|니까|려고|었|였|겠|다|요|는|고|며|면|지|자|기|어|여|주|줘|서|던|게|까|나|네|죠|세|데|음){0,5}$/;

/** `word` without an ending, where enough of it is left; particles come one
 *  behind another (서버에서만). */
function cut(word: string, ending: RegExp, again = false): string {
  const at = word.search(ending);
  const left = word.slice(0, Math.max(at, 0));
  if (at < 0 || left.length < 2 || (/\d$/.test(left) && !AFTER_DIGIT.test(word.slice(at)))) return word;
  return again ? cut(left, ending, true) : left;
}

/** Marks around a word of a question; not those a name has (.env, c++). */
const MARKS = /^["'“”‘’([]+|["'“”‘’)\],.?!;:…]+$/g;
/** A word that asks and stands in no answer. */
const ASKS = /^(?:(?:누구|누가|언제|어디|무엇|무슨|뭐|뭘|얼마|왜|어떻게|어느)(?:에서|에|서|로|야|지|였지|였어|인지|가|를|의)?|who|when|where|what|which|why|how)$/;

/** What a query's word is looked for by: always a piece of it. Pure. */
export function wordStem(word: string): string {
  // Also behind other letters: API를, deploy했어, 1250000원에.
  if (/[가-힣]$/.test(word)) return cut(cut(cut(word, PARTICLE, true), TITLE), VERB);
  // releases finds release.
  return /^[a-z]{4,}[^s\W]s$/.test(word) ? word.slice(0, -1) : word;
}

/** Where a word stands in a text in lower case, or -1. */
type Find = (text: string) => number;
export interface SearchWord { near: Find; typed: Find }

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** As it is, or as a Mac writes a file's name (each syllable in its parts). */
function either(word: string): Find {
  const parts = word.normalize('NFD');
  if (parts === word) return (text) => text.indexOf(word);
  return (text) => { const at = text.indexOf(word); return at >= 0 ? at : text.indexOf(parts); };
}

/** The distinct words of a query as they stand, in lower case. */
const wordsOf = (query: string): string[] => [...new Set(query.normalize('NFC').toLowerCase().split(/\s+/).map((word) => word.replace(MARKS, '') || word).filter(Boolean))];

/** Whether a query has no word that an answer would hold (누가 언제). Pure. */
export function onlyAsks(query: string): boolean {
  return wordsOf(query).every((word) => ASKS.test(word));
}

/** The distinct words of a query, without those that only ask (디자이너 누구)
 *  where others are left. Pure. */
export function searchWords(query: string): SearchWord[] {
  const all = wordsOf(query);
  const said = all.filter((word) => !ASKS.test(word));
  return (said.length > 0 ? said : all).map((word) => {
    const typed = either(word);
    const stem = wordStem(word);
    // 서버이전 finds 서버 이전.
    if (HANGUL.test(stem) && stem.length >= 4) {
      const spaced = new RegExp([...stem].join('\\s?'));
      const whole = either(stem);
      return { typed, near: (text) => { const at = text.search(spaced); return at >= 0 ? at : whole(text); } };
    }
    // 1250000원 finds 1,250,000원, and 340000 no part of 2,340,000.
    const number = /^(\d{4,})(\D*)$/.exec(stem);
    if (number) {
      const grouped = new RegExp(`(?<!\\d,?)${number[1].split('').join(',?')}${escape(number[2])}(?!,?\\d)`);
      return { typed, near: (text) => { const at = text.search(grouped); return at >= 0 ? at : typed(text); } };
    }
    return { typed, near: either(stem) };
  });
}
