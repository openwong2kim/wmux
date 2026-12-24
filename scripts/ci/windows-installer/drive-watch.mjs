// For the "drive-calls" case: does fs.watch see HEAD replaced in a folder on a
// network drive that answers? The folder is watched by its path on the
// server's own disk, by its drive letter, by its address and by what the app
// makes of it (realpath), and HEAD is replaced in it through each of the three.
//   node drive-watch.mjs <folder on the disk> <the same on the drive> <the same by its address>
import fs from 'node:fs';
import path from 'node:path';

const [disk, drive, address] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const seen = [];
const watch = (name, dir) => fs.watch(dir, (event, file) => seen.push({ t: Date.now(), name, event, file })).on('error', (err) => console.log(`${name}: ${err.message}`));
const real = fs.realpathSync.native(drive);
const ways = { disk, 'the drive': drive, 'the address': address, [`realpath (${real})`]: real };
const watchers = Object.entries(ways).map(([name, dir]) => watch(name, dir));
console.log(`Node ${process.versions.node}, libuv ${process.versions.uv}`);
await sleep(1000);
let n = 0;
for (const [how, dir] of [['on the server\'s disk', disk], ['through the drive', drive], ['through the address', address]]) {
  seen.length = 0;
  const t0 = Date.now();
  fs.writeFileSync(path.join(dir, 'HEAD.lock'), `ref: refs/heads/w${++n}\n`);
  fs.renameSync(path.join(dir, 'HEAD.lock'), path.join(dir, 'HEAD'));
  await sleep(5000);
  for (const name of Object.keys(ways)) console.log(`HEAD replaced ${how}, watched by ${name}: ${seen.filter((e) => e.name === name).map((e) => `${e.event} ${JSON.stringify(e.file)} +${e.t - t0} ms`).join(', ') || 'NOTHING'}`);
  console.log(`   HEAD read through the drive: ${fs.readFileSync(path.join(drive, 'HEAD'), 'utf8').trim()}`);
}
for (const w of watchers) w.close();
