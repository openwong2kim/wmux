// Measurement branch only (Rust migration review). Writes a fixed amount of
// terminal output as fast as the reader accepts it, then an end marker.
//   node measure-tp-producer.cjs <MiB> <log|redraw|plain>
// log:    coloured log lines with Korean text (an agent's diff/log stream)
// redraw: cursor-home full-screen repaints (an agent TUI redrawing)
// plain:  80-column ASCII lines
'use strict';
const mib = Number(process.argv[2]) || 16;
const kind = process.argv[3] || 'log';
const target = mib * 1024 * 1024;
const ESC = '\x1b';
let block;
if (kind === 'redraw') {
  const rows = [];
  for (let r = 0; r < 40; r++) {
    rows.push(`${ESC}[${r + 1};1H${ESC}[2K${ESC}[3${r % 8}m${String(r).padStart(2, '0')}${ESC}[0m ` +
      `${'█'.repeat(r % 20)}${'░'.repeat(20 - (r % 20))} 상태 갱신 중 ${ESC}[1m${r * 3}%${ESC}[22m ` + 'status line text '.repeat(3));
  }
  block = `${ESC}[?2026h${ESC}[H${rows.join('')}${ESC}[?2026l`;
  block = block.repeat(4);
} else if (kind === 'plain') {
  block = (`${'x'.repeat(80)}\r\n`).repeat(256);
} else {
  const lines = [];
  for (let i = 0; i < 256; i++) {
    lines.push(`${ESC}[3${i % 8}m${String(i).padStart(4, '0')}${ESC}[0m src/main/module-${i}.ts:${i * 7} ` +
      `한글 출력 테스트 ${ESC}[1mbold${ESC}[22m ${'abcdefghij'.repeat(3)}`);
  }
  block = lines.join('\r\n') + '\r\n';
}
const buf = Buffer.from(block, 'utf8');
let written = 0;
const t0 = process.hrtime.bigint();
function pump() {
  while (written < target) {
    written += buf.length;
    if (!process.stdout.write(buf)) { process.stdout.once('drain', pump); return; }
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  // The marker is built at run time so the echoed command line never contains it.
  process.stdout.write(`\r\n${ESC}[0m__WMUX_` + `TP_END__ ${written} ${ms.toFixed(1)}\r\n`);
}
pump();
