#!/usr/bin/env node
// What is in a packaged app, app.asar included, and what differs from another.
//
//   node package-files.mjs list <packaged folder> <list.json>
//   node package-files.mjs compare <before.json> <after.json>
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const [, , what, a, b] = process.argv;
/** Vite names its chunks by their content. */
const plain = (f) => f.replaceAll('\\', '/').replace(/-[\w-]{8}(?=\.(js|css|woff2?|png|svg|wasm|ttf|map)$)/, '-HASH');

if (what === 'list') {
  const asar = createRequire(path.join(process.cwd(), 'package.json'))('@electron/asar');
  const files = {};
  const add = (f, size) => { const k = plain(f); files[k] = (files[k] ?? 0) + size; };
  const walk = (dir) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, d.name);
      if (d.isSymbolicLink()) add(`${path.relative(a, f)} (link)`, 0);
      else if (d.isDirectory()) walk(f);
      else {
        add(path.relative(a, f), fs.statSync(f).size);
        if (d.name === 'app.asar') for (const e of asar.listPackage(f, { isPack: false })) { const s = asar.statFile(f, e.replace(/^[\\/]/, ''), false); if (!s.files) add(`${path.relative(a, f)}!${e}`, s.size ?? 0); }
      }
    }
  };
  walk(a);
  fs.writeFileSync(b, JSON.stringify(files, null, 1));
  console.log(`${Object.keys(files).length} files, ${(Object.values(files).reduce((x, y) => x + y, 0) / 1e6).toFixed(1)} MB`);
} else {
  const [x, y] = [a, b].map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
  const gone = Object.keys(x).filter((f) => !(f in y));
  const added = Object.keys(y).filter((f) => !(f in x));
  const resized = Object.keys(x).filter((f) => f in y && Math.abs(y[f] - x[f]) > Math.max(20_000, x[f] * 0.05));
  const kb = (n) => `${(n / 1024).toFixed(0)} KB`;
  console.log(`before ${Object.keys(x).length} files, after ${Object.keys(y).length}`);
  console.log(`GONE ${gone.length}`); for (const f of gone) console.log(`  - ${f} ${kb(x[f])}`);
  console.log(`NEW ${added.length}`); for (const f of added) console.log(`  + ${f} ${kb(y[f])}`);
  console.log(`MUCH LARGER OR SMALLER ${resized.length}`); for (const f of resized) console.log(`  ~ ${f} ${kb(x[f])} → ${kb(y[f])}`);
}
