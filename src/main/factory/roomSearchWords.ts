// ─── The words of a bot's search, as they stand in a room ──────────────────
//
// A Korean word rarely stands in a text as it is asked for: a particle or an
// ending hangs on it (서버에, 서버는, 배포한). Those are cut from the words of
// the query alone, and what is left is looked for inside the text, so nothing
// has to be known about the text. A word is never cut to fewer than two
// syllables. What a cut finds too much (박지은 → 박지 finds 박지윤) does not keep
// out the cards that hold the word as it was typed (RoomWriter.searchFor).

const HANGUL = /^[가-힣]+$/;
const PARTICLE = /(?:에게서|에서|에게|한테|께서|까지|부터|보다|처럼|으로|이랑|이나|이라|라고|하고|마다|밖에|은|는|이|가|을|를|에|의|로|와|과|도|만|랑|께|들)$/;
/** Behind a digit these make an amount (3만, 5도). */
const AMOUNT = /^(?:만|도)$/;
const TITLE = /(?:씨|님)$/;
/** 하다 and 되다 behind a noun, in the forms a question has them. */
const VERB = /(?:했|할|한|해|하|합|됐|될|된|돼|되|됩)(?:습니다|습니까|니다|니까|려고|더라|을까|었|였|겠|셨|시|신|실|다|요|는|고|며|면|지|자|기|어|여|야|주|줘|서|던|게|까|나|네|죠|세|데|음){0,5}$/;

/** `word` without an ending, where enough of it is left. */
function cut(word: string, ending: RegExp): string {
  const at = word.search(ending);
  const left = word.slice(0, Math.max(at, 0));
  return at < 0 || left.length < 2 || (/\d$/.test(left) && AMOUNT.test(word.slice(at))) ? word : left;
}

/** Marks around a word of a question; not those a name has (.env, c++). */
const MARKS = /^["'“”‘’([]+|["'“”‘’)\],.?!;:…]+$/g;
/** A word that asks and stands in no answer, and a title that stands alone. Its
 *  endings are so few at most: 에서 is also 에 and 서, and without a bound the
 *  ways to read a long word double with each. */
const ASKS = /^(?:(?:누구|누가|언제|어디|무엇|무슨|뭐|뭘|얼마나|얼마|왜|어떻게|어떤|어느|몇)(?:시|번|개|명|월|일|분)?(?:에게서|에서|에게|한테|까지|부터|으로|이랑|랑|하고|이에요|예요|에요|이죠|죠|인가요|인가|인지|인데|입니까|였더라|더라|였나요|였나|였지|였어|쯤|에|서|로|가|를|을|이|의|은|는|도|야|지){0,4}|(?:who|when|where|what|which|why|how)(?:['’]?s)?|씨|님)$/;

/** What is left of a query's word, one ending less each time; the last is
 *  what it is looked for by. Each is a piece of it. Pure. */
function wordForms(word: string): string[] {
  const forms = [word];
  const add = (next: string): boolean => next !== forms[forms.length - 1] && !!forms.push(next);
  // Also behind other letters: API를, deploy했어, 1250000원에.
  if (/[가-힣]$/.test(word)) {
    // Particles come one behind another: 서버에서만.
    while (add(cut(forms[forms.length - 1], PARTICLE)));
    add(cut(forms[forms.length - 1], TITLE));
    add(cut(forms[forms.length - 1], VERB));
  } else if (/^[a-z]{3,}[^s\W]s$/.test(word)) add(word.slice(0, -1)); // releases finds release
  return forms;
}

export function wordStem(word: string): string {
  return wordForms(word).pop()!;
}

/** Where a word stands in a text in lower case, or -1. */
type Find = (text: string) => number;
/** `near`: what is left of it without its endings. `typed`: as it was typed, or
 *  with the last ending alone cut off: 김하늘이 and 김하늘, not 김하. */
export interface SearchWord { near: Find; typed: Find }

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** As it is, or as a Mac writes a file's name (each syllable in its parts). */
function either(word: string): Find {
  const parts = word.normalize('NFD');
  if (parts === word) return (text) => text.indexOf(word);
  return (text) => { const at = text.indexOf(word); return at >= 0 ? at : text.indexOf(parts); };
}

/** The distinct words of a query, in lower case; a mark that stands alone is
 *  none, where there are others. */
function wordsOf(query: string): string[] {
  const raw = query.normalize('NFC').toLowerCase().split(/\s+/).filter(Boolean);
  const words = raw.map((word) => word.replace(MARKS, '')).filter((word) => /[\p{L}\p{N}]/u.test(word));
  return [...new Set(words.length > 0 ? words : raw)];
}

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
    const forms = wordForms(word);
    const stem = forms[forms.length - 1];
    const asTyped = (forms.length > 1 ? forms.slice(0, -1) : forms).map(either);
    const typed: Find = (text) => Math.max(...asTyped.map((find) => find(text)));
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
