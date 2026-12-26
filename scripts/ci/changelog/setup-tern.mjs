// A program of the person's own for row 23 (rows/setup.mjs copies it to a file
// named tern.mjs: a custom agent is found by the name of its process). It draws
// one line and then lives on. `wmux agent report` is run by it as a child on
// orders from files: nothing is typed into its pane meanwhile.
// SETUP_CTL: the folder of the files; SETUP_CLI: the packaged command line.
//   ask-<n>.json     { args: [...] } or { exit: true }
//   answer-<n>.json  { code, out, err }
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const CTL = process.env.SETUP_CTL;
console.log('tern is here');
for (let n = 1; ; n++) {
  let ask = null;
  while (!ask) {
    try { ask = JSON.parse(fs.readFileSync(path.join(CTL, `ask-${n}.json`), 'utf8')); } catch { await new Promise((r) => setTimeout(r, 150)); }
  }
  if (ask.exit) process.exit(0);
  const answer = await new Promise((resolve) => execFile(process.execPath, [process.env.SETUP_CLI, ...ask.args], { timeout: 20_000 }, (err, out, stderr) => resolve({ code: err ? err.code : 0, out, err: stderr })));
  const file = path.join(CTL, `answer-${n}.json`);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(answer));
  fs.renameSync(`${file}.tmp`, file);
}
