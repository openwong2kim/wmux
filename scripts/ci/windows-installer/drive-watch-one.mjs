// For the "drive-watch" case: one watch and nothing else in the process, on a
// folder that is given by a path of its own, while HEAD in it is replaced
// through another path every 3 s. Says when what comes.
//   node drive-watch-one.mjs <folder to watch> <the same folder, to change it by>
import fs from 'node:fs';
import path from 'node:path';

const [watched, changed] = process.argv.slice(2);
const t0 = Date.now();
const said = [];
const say = (what) => said.push(`+${Date.now() - t0} ms ${what}`);
let watcher = fs.watch(watched, (event, file) => say(`${event} ${JSON.stringify(file)}`));
watcher.on('error', (err) => { say(`ERROR ${err.code} ${err.message}`); watcher = null; });
for (let n = 1; n <= 3; n++) {
  await new Promise((r) => setTimeout(r, 3000));
  say(`-> HEAD is replaced (${n})`);
  fs.writeFileSync(path.join(changed, 'HEAD.lock'), `ref: refs/heads/one${n}\n`);
  fs.renameSync(path.join(changed, 'HEAD.lock'), path.join(changed, 'HEAD'));
}
await new Promise((r) => setTimeout(r, 3000));
console.log(said.join('; '));
process.exit(0);
