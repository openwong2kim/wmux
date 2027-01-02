// ─── The words of a bot's search, as they stand in a room ──────────────────
//
// A Korean word rarely stands in a text as it is asked for: a particle or an
// ending hangs on it (서버에, 서버는, 배포한). Those are cut from the words of
// the query alone, and what is left is looked for inside the text, so nothing
// has to be known about the text. A word is never cut to fewer than two
// syllables. What a cut finds too much (박지은 → 박지 finds 박지윤) comes after
// the cards that hold the word as it was typed (RoomWriter.searchFor).

const HANGUL = /^[가-힣]+$/;
const PARTICLE = /(?:에서는|에서도|에게서|으로는|으로도|에게는|까지는|부터는|에서|에게|한테|께서|까지|부터|보다|처럼|으로|이랑|이나|이라|라고|에는|에도|은|는|이|가|을|를|에|의|로|와|과|도|만|랑)$/;
const TITLE = /(?:씨|님)$/;
/** 하다 and 되다 behind a noun, in the forms a question has them. */
const VERB = /(?:했|할|한|해|하|합|됐|될|된|돼|되)(?:습니다|니다|었어|었다|어요|려고|다|는|고|며|면|지|자|기|어|요|줘|서|던|게|까){0,3}$/;

/** A word that asks and stands in no answer. */
const ASKS = /^(?:(?:누구|누가|언제|어디|무엇|무슨|뭐|뭘|얼마|왜|어떻게|어느)(?:에서|에|서|로|야|지|였지|였어|인지|가|를|의)?|who|when|where|what|which|why|how)$/;

/** What a query's word is looked for by: always a piece of it. Pure. */
export function wordStem(word: string): string {
  if (HANGUL.test(word)) return [PARTICLE, TITLE, VERB].reduce((w, ending) => { const cut = w.replace(ending, ''); return cut.length >= 2 ? cut : w; }, word);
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

/** The distinct words of a query, in lower case, without those that only ask
 *  (디자이너 누구) where others are left. Pure. */
export function searchWords(query: string): SearchWord[] {
  const all = [...new Set(query.normalize('NFC').toLowerCase().split(/\s+/).filter(Boolean))];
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
