// Measurement branch only: counters in the output scheduler, and variants of it.
import fs from 'node:fs';
const [, , ...what] = process.argv;
const f = 'src/renderer/terminal/terminalOutputScheduler.ts';
let s = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
const r = (a, b) => { if (s.split(a).length !== 2) throw new Error(`not once: ${a}`); s = s.replace(a, () => b); };
if (s.includes('function writeParsed(')) {
  r("  if (onParsed) terminal.write(data, () => onParsed(data.length));\n  else terminal.write(data);\n", "  floodWrite(terminal, data, onParsed ? () => onParsed(data.length) : undefined);\n");
} else r('      entry.terminal.write(chunk.data);\n', '      floodWrite(entry.terminal, chunk.data);\n');
r('  } catch {\n    // terminal.dispose() raced a queued late chunk.', '  } catch (err) {\n    flood.throws += 1; flood.lost += chunk.data.length + entry.queuedChars; flood.why = String(err);\n    // terminal.dispose() raced a queued late chunk.');
s += `
const flood = ((globalThis as Record<string, unknown>).__flood = { handed: 0, parsed: 0, lost: 0, throws: 0, why: '', last: 0 });
function floodWrite(terminal: SchedulableTerminal, data: string, done?: () => void): void {
  terminal.write(data, () => { flood.parsed += data.length; flood.last = Date.now(); done?.(); });
  flood.handed += data.length;
}
`;
if (what.includes('nodelay')) {
  r('    scheduleDrain(hasPriorityBacklog() ? PRIORITY_DRAIN_INTERVAL_MS : DRAIN_INTERVAL_MS);\n', '    if (hasPriorityBacklog()) postDrain();\n    else scheduleDrain(DRAIN_INTERVAL_MS);\n');
  s += `
let drainChannel: MessageChannel | null = null;
let drainPosted = false;
function postDrain(): void {
  if (drainPosted) return;
  drainPosted = true;
  if (!drainChannel) {
    drainChannel = new MessageChannel();
    drainChannel.port1.onmessage = () => { drainPosted = false; drainQueuedOutput(); };
  }
  drainChannel.port2.postMessage(null);
}
`;
}
fs.writeFileSync(f, s);
