// Runs INSIDE a pane for rows/load.mjs (throwaway):
//   node load-pane.mjs keys <log>     takes keys and writes down when each came
//   node load-pane.mjs frames <log>   draws a few rows as Qwen Code does
//   node load-pane.mjs lines <log>    prints the long lines first, one at a time
import fs from 'node:fs';
import { SLOW_LINES, longLine } from './load-tools.mjs';

const [mode, file] = process.argv.slice(2);
const log = (event, more = {}) => fs.appendFileSync(file, `${JSON.stringify({ t: Date.now(), event, ...more })}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const print = (text) => new Promise((r) => process.stdout.write(text, r));

if (mode === 'keys') {
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (s) => {
    log('keys', { s });
    process.stdout.write(s.replace(/[^a-z]/g, ''));
    if (s.includes('\x03')) process.exit(0);
  });
  log('ready');
} else {
  const banner = () => print('│ >_ Qwen Code (v0.26.1) │\n');
  if (mode === 'lines') {
    for (const line of SLOW_LINES.filter((l) => !l.qwen)) { log('line', { name: line.name }); await print(`${longLine(line)}\n`); await sleep(2500); }
    await banner();
    await sleep(300);
    for (const line of SLOW_LINES.filter((l) => l.qwen)) { log('line', { name: line.name }); await print(`${longLine(line)}\n`); await sleep(2500); }
  } else await banner();
  log('frames');
  await sleep(500);
  await print('⏸ Ask permissions (shift + tab to cycle)\n');
  await sleep(4500);
  for (let i = 1; i <= 4; i++) { await print(`⠸ Thinking about it... (${i}s · ↓ 8 tokens · esc to cancel)\n`); await sleep(1000); }
  log('end');
}
