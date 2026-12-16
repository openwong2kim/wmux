// Measurement branch only (Rust migration review). Control: the same producer
// run (1) straight to a pipe and (2) under a bare ConPTY via node-pty, with no
// wmux in between. This bounds what the OS layer alone costs, so the in-app
// throughput can be split into "ConPTY" and "everything wmux adds".
//   node scripts/measure-conpty-control.mjs --json out/control.json
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const producer = path.join(here, 'measure-tp-producer.cjs');
const out = process.argv[process.argv.indexOf('--json') + 1];
const MARK = '__WMUX_' + 'TP_END__';
const cases = [['log', 32], ['redraw', 32], ['plain', 32]];
const results = { pipe: {}, conpty: {} };

function runPipe(kind, mib) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    let bytes = 0;
    const p = spawn(process.execPath, [producer, String(mib), kind]);
    p.stdout.on('data', (d) => { bytes += d.length; });
    p.on('close', () => resolve({ ms: Math.round(performance.now() - t0), bytes }));
  });
}

function runConpty(pty, kind, mib) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    let chars = 0; let tail = ''; let done = false;
    const term = pty.spawn(process.execPath, [producer, String(mib), kind], { cols: 120, rows: 40, useConpty: true });
    const timer = setTimeout(() => { if (!done) { done = true; try { term.kill(); } catch {} resolve({ ms: null, chars, timedOut: true }); } }, 180000);
    term.onData((d) => {
      if (done) return;
      chars += d.length;
      const s = tail + d;
      if (s.includes(MARK)) {
        done = true; clearTimeout(timer);
        const ms = Math.round(performance.now() - t0);
        setTimeout(() => { try { term.kill(); } catch {} resolve({ ms, chars }); }, 200);
      }
      tail = s.slice(-64);
    });
  });
}

let pty = null;
try { pty = require('node-pty'); } catch (e) { results.conptyError = String(e.message || e); }
for (const [kind, mib] of cases) {
  results.pipe[kind] = await runPipe(kind, mib);
  console.log(`[control pipe ${kind} ${mib}MiB] ${JSON.stringify(results.pipe[kind])}`);
  if (pty) {
    try {
      results.conpty[kind] = await runConpty(pty, kind, mib);
    } catch (e) { results.conpty[kind] = { error: String(e.message || e) }; }
    console.log(`[control conpty ${kind} ${mib}MiB] ${JSON.stringify(results.conpty[kind])}`);
  }
}
results.platform = `${process.platform}-${process.arch}`;
results.node = process.version;
if (out) { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, JSON.stringify(results, null, 2)); }
process.exit(0);
