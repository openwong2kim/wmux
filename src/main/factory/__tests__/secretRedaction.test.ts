import { afterEach, describe, expect, it } from 'vitest';
import { __resetRedactedSecretsForTesting, holdsSecret, redactStoredSecretEdges, redactStoredSecrets, redactStoredSecretsDeep, respelledForms, secretForms, setRedactedAccountVault, setRedactedSecrets } from '../secretRedaction';

interface Entry { name: string; value: string }

/** The masking as it was first written, every form looked for in every text:
 *  what redactStoredSecrets must answer, however it gets there. */
function plainly(text: string, entries: readonly Entry[]): string {
  const needles = entries.flatMap((e) => [...secretForms(e.value), ...respelledForms(e.value)].map((form) => ({ form, marker: `[secret:${e.name}]` })))
    .sort((a, b) => b.form.length - a.form.length);
  let out = text;
  for (const n of needles) out = out.split(n.form).join(n.marker);
  if (!/[\r\n]/.test(out)) return out;
  for (const n of needles) {
    const at = [...out.split('').keys()].filter((i) => out[i] !== '\r' && out[i] !== '\n');
    const flat = at.map((i) => out[i]).join('');
    const spans: Array<[number, number]> = [];
    for (let from = flat.indexOf(n.form); from >= 0; from = flat.indexOf(n.form, from + n.form.length)) spans.push([at[from], at[from + n.form.length - 1] + 1]);
    for (const [s, e] of spans.reverse()) out = out.slice(0, s) + n.marker + out.slice(e);
  }
  return out;
}

function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ENTRIES: Entry[] = [
  { name: 'PLAIN', value: 'walnut-garden-58' },
  // One holds another, and two overlap.
  { name: 'OUTER', value: 'xx-walnut-garden-58-yy' },
  { name: 'OVERLAP', value: 'garden-58-yy-tail' },
  { name: 'REPEAT', value: 'abababab' },
  // The same start, longer than the one look takes.
  { name: 'START_A', value: 'same-start-of-twenty-A' },
  { name: 'START_B', value: 'same-start-of-twenty-B' },
  // Characters a pattern reads as its own.
  { name: 'PATTERN', value: 'a.b*c+(d|e)[f]{2}^$\\?' },
  // A value with line breaks of its own, and one in Korean.
  { name: 'LINES', value: 'first line\nsecond line\r\nthird' },
  { name: 'KOREAN', value: '봄날의비밀번호!' },
  // Text that another value's marker brings in.
  { name: 'NAMED', value: 'secret:PLAIN' },
  { name: 'NAMED_LONGER', value: '[secret:REPEAT]' },
];

describe('holdsSecret', () => {
  it('finds a stored secret in an address however it is written there, a form with + for a space too', () => {
    setRedactedSecrets([{ name: 'KEY', value: 'example+pass phrase123' }]);
    const form = new URLSearchParams({ q: 'example+pass phrase123' }).toString();
    expect(form).toBe('q=example%2Bpass+phrase123');
    for (const q of [form, 'q=example%2Bpass%20phrase123', 'q=example+pass%20phrase123', `q=${encodeURIComponent('example+pass phrase123')}&bad=%zz`]) expect(holdsSecret(`https://example.com/?${q}`), q).toBe(true);
    expect(holdsSecret('https://example.com/?q=example+phrase')).toBe(false);
  });
});

describe('redactStoredSecrets', () => {
  afterEach(() => __resetRedactedSecretsForTesting());

  it.each([
    ['nothing stored in it', 'an ordinary line\nand another', 'an ordinary line\nand another'],
    ['a value at both ends', 'walnut-garden-58 and walnut-garden-58', '[secret:PLAIN] and [secret:PLAIN]'],
    ['a value a line break cut', 'key walnut-gar\r\nden-58 end', 'key [secret:PLAIN] end'],
    ['a value with a break after every character', [...'same-start-of-twenty-B'].join('\n'), '[secret:START_B]'],
    ['only the start two values share', 'same-start-of-twenty-C', 'same-start-of-twenty-C'],
    ['a value that holds line breaks', 'pem: first line\nsecond line\r\nthird.', 'pem: [secret:LINES].'],
    ['the outer one of two', 'xx-walnut-garden-58-yy', '[secret:OUTER]'],
  ])('%s', (_name, text, want) => {
    setRedactedSecrets(ENTRIES.filter((e) => !e.name.startsWith('NAMED')));
    expect(redactStoredSecrets(text)).toBe(want);
  });

  it('answers as the first way did for every text, with values that hold, overlap and follow each other, whole and cut by line breaks', () => {
    setRedactedSecrets(ENTRIES);
    const r = random(7);
    const forms = ENTRIES.flatMap((e) => [...secretForms(e.value), ...respelledForms(e.value)]);
    const pick = (): string => forms[Math.floor(r() * forms.length)];
    let changed = 0;
    for (let i = 0; i < 6000; i += 1) {
      let text = '';
      for (let k = 0; k <= r() * 6; k += 1) {
        const form = pick();
        const cut = Math.floor(r() * form.length);
        text += [
          form, form.slice(cut), form.slice(0, cut), `${form.slice(0, cut)}\n${form.slice(cut)}`, `${form.slice(0, cut)}\r\n\n${form.slice(cut)}`,
          ' words 단어 ', '\n', `[secret:${ENTRIES[i % ENTRIES.length].name}]`,
        ][Math.floor(r() * 8)];
      }
      const want = plainly(text, ENTRIES);
      if (want !== text) changed += 1;
      expect(redactStoredSecrets(text)).toBe(want);
    }
    expect(changed).toBeGreaterThan(3000);
  });

  describe('a value with line breaks of its own, in a text that shows others', () => {
    const lines = ['-----BEGIN MADE UP-----', 'd2FsbnV0LWdhcmRlbi01OA', 'Y29wcGVyLWxhbnRlcm4tNw', '-----END MADE UP-----'];
    const breaks: Array<[string, string]> = [['\\n', '\n'], ['\\r\\n', '\r\n']];
    for (const [stored, own] of breaks) for (const end of ['', own]) {
      for (const [shown, br] of breaks) {
        it(`stored with ${stored}${end && ' and one at its end'}, shown with ${shown}`, () => {
          setRedactedSecrets([{ name: 'KEY', value: lines.join(own) + end }]);
          const text = lines.join(br);
          expect(redactStoredSecrets(`key: ${text}.`)).toBe('key: [secret:KEY].');
          expect(redactStoredSecrets(JSON.stringify({ key: text }))).toBe('{"key":"[secret:KEY]"}');
          expect(redactStoredSecrets(`b64 ${Buffer.from(text).toString('base64')}`)).toBe('b64 [secret:KEY]');
        });
      }
      it(`stored with ${stored}${end && ' and one at its end'}, shown with none; a part of it is left`, () => {
        setRedactedSecrets([{ name: 'KEY', value: lines.join(own) + end }]);
        expect(redactStoredSecrets(`key: ${lines.join('')}.`)).toBe('key: [secret:KEY].');
        const other = lines.slice(1).join('\n');
        expect(redactStoredSecrets(other)).toBe(other);
      });
    }
  });

  it('masks a key file stored with its breaks written out also as a tool reads it, and no other value', () => {
    const lines = ['-----BEGIN MADE UP-----', 'd2FsbnV0LWdhcmRlbi01OA', '-----END MADE UP-----'];
    for (const written of ['\\n', '\\r\\n']) {
      setRedactedSecrets([{ name: 'PEM', value: lines.join(written) }]);
      for (const br of [written, '\n', '\r\n', '']) expect(redactStoredSecrets(`a ${lines.join(br)} z`)).toBe('a [secret:PEM] z');
    }
    expect(respelledForms('walnut\\ngarden\\n58')).toEqual([]);
  });

  it('masks a stored key file as a one-line field holds it, with spaces for its breaks', () => {
    const lines = ['-----BEGIN MADE UP-----', 'd2FsbnV0LWdhcmRlbi01OA', '-----END MADE UP-----'];
    for (const br of ['\n', '\r\n', '\\n']) {
      setRedactedSecrets([{ name: 'PEM', value: `${lines.join(br)}${br}` }]);
      expect(redactStoredSecrets(`a ${lines.join(' ')} z`), JSON.stringify(br)).toBe('a [secret:PEM] z');
    }
  });

  it('gives a value of one line, and short lines, no other spelling', () => {
    expect(respelledForms('walnut-garden-58')).toEqual([]);
    // Breaks only at its ends: one line.
    expect(respelledForms('walnut-garden-58\n')).toEqual([]);
    // Too short without its breaks: its hex is an ordinary number.
    setRedactedSecrets([{ name: 'SHORT', value: '12\n\n\n\n\n34' }]);
    for (const text of ['1234', '31323334', '12     34']) expect(redactStoredSecrets(text)).toBe(text);
  });

  it('takes values with long runs of line breaks inside in no time', () => {
    const entries = Array.from({ length: 16 }, (_, i) => ({ name: `K${i}`, value: `prefix${i}${'\n'.repeat(16_000)}x` }));
    const began = performance.now();
    setRedactedSecrets(entries);
    expect(performance.now() - began).toBeLessThan(1_500);
    expect(redactStoredSecrets('prefix3x')).toBe('[secret:K3]');
  });

  it('past the depth cap a value that is JSON itself is masked, though what is left is none', () => {
    setRedactedSecrets([{ name: 'DEPLOY_KEY', value: '{\n"token":"walnut-garden-58"\n}' }, { name: 'API_TOKEN', value: 'walnut-garden-58' }]);
    let deep: unknown = { token: 'walnut-garden-58' };
    for (let i = 0; i < 14; i += 1) deep = { nested: deep };
    const red = JSON.stringify(redactStoredSecretsDeep(deep));
    expect(red).not.toContain('walnut-garden-58');
    expect(red).toContain('[secret:DEPLOY_KEY]');
  });

  it('leaves the end of another file that closes as a stored key file does', () => {
    setRedactedSecrets([{ name: 'KEY', value: '{\n  "a": {\n    "b": {\n      "c": "walnut-garden-58"\n    }\n  }\n}' }]);
    const window = '    }\n  }\n}\nthe next line';
    expect(redactStoredSecretEdges(window)).toBe(window);
  });

  it('follows the values: one added, one taken away, two sources', () => {
    const text = 'walnut-garden-58 and copper-lantern-7';
    setRedactedSecrets([{ name: 'A', value: 'walnut-garden-58' }]);
    expect(redactStoredSecrets(text)).toBe('[secret:A] and copper-lantern-7');
    setRedactedAccountVault([{ name: 'V', value: 'copper-lantern-7' }]);
    expect(redactStoredSecrets(text)).toBe('[secret:A] and [secret:V]');
    setRedactedSecrets([]);
    expect(redactStoredSecrets(text)).toBe('walnut-garden-58 and [secret:V]');
    setRedactedAccountVault([]);
    expect(redactStoredSecrets(text)).toBe(text);
  });
});
