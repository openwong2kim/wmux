#!/usr/bin/env node
// Tries the changelog entries nobody has seen in the packaged app, on a
// disposable machine (throwaway, see changelog-to-try.md).
//   node run.mjs --app </Applications/wmux.app | /usr/lib/wmux> --out <dir> [--rows 16,git]
// One start of the app. Every rows/<name>.mjs runs by itself: one that throws or
// hangs is written down and the next one goes on. Exit 1 with any UNEXPECTED.
import fs from 'node:fs';
import path from 'node:path';
import { DATA, USER_DATA, checks, expect, lines, log, openApp, setRow } from './app.mjs';

const flag = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : null; };
const out = path.resolve(flag('out'));
fs.mkdirSync(out, { recursive: true });
const h = openApp({ app: path.resolve(flag('app')), out });
// 'web' first: its page opens the pane in front, and that has to be a plain shell.
const ORDER = ['web', '16', 'git', 'agents', 'setup', 'load', 'chat'];
const rows = (flag('rows') || ORDER.join()).split(',').filter((r) => fs.existsSync(path.join(import.meta.dirname, 'rows', `${r}.mjs`))).sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
const save = () => { fs.writeFileSync(path.join(out, 'log.txt'), `${lines.join('\n')}\n`); fs.writeFileSync(path.join(out, 'checks.json'), JSON.stringify(checks, null, 2)); };
process.on('unhandledRejection', (err) => log(`           unhandled: ${err?.stack ?? err}`));

const loaded = [];
for (const r of rows) { try { loaded.push([r, await import(`./rows/${r}.mjs`)]); } catch (err) { expect(`${r}: its script loads`, false, String(err.stack)); } }
// What must be there before the app starts (stand-ins, settings of the home).
for (const [r, m] of loaded) { try { await m.before?.(h); } catch (err) { expect(`${r}: could be prepared`, false, String(err.stack)); } }
if (!await h.start()) { expect('the app starts', false); await h.shot('no-start'); } else {
  log(`daemon: ${JSON.stringify(await h.json('daemon', 'status'))}`);
  for (const [r, m] of loaded) {
    setRow(r);
    log(`===== ${m.title}`);
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`not done in ${m.minutes ?? 5} minutes`)), (m.minutes ?? 5) * 60_000); });
    const dir = path.join(out, r);
    fs.mkdirSync(dir, { recursive: true });
    try { await Promise.race([m.default({ ...h, dir }), late]); } catch (err) { expect(`${r}: went to its end`, false, String(err.stack)); await h.shot(`${r}-stopped-here`); }
    clearTimeout(timer);
    save();
  }
}
await h.quit().catch(() => {});
await h.cli('daemon', 'stop');
for (const [name, dir] of [['daemon', path.join(DATA, 'logs')], ['main', path.join(USER_DATA, 'logs')]]) for (const n of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (/\.log/.test(n)) { fs.mkdirSync(path.join(out, 'logs', name), { recursive: true }); fs.copyFileSync(path.join(dir, n), path.join(out, 'logs', name, n)); }
const bad = checks.filter((c) => !c.ok);
log(`===== ${checks.length - bad.length} of ${checks.length} as expected${bad.length ? `; UNEXPECTED: ${bad.map((c) => c.what).join('; ')}` : ''}`);
save();
process.exit(bad.length ? 1 : 0);
