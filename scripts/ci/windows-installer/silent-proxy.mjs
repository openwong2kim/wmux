// A TCP proxy that can go silent: while <file> exists it keeps every connection
// open and passes nothing on, as a server does that has hung.
//   node silent-proxy.mjs <listen port> <target port> <file>
// It writes what it does now ("on" or "silent") to <file>.state.
import fs from 'node:fs';
import net from 'node:net';

const [listen, target, file] = process.argv.slice(2);
const sockets = new Set();
let silent = false;

const server = net.createServer((client) => {
  const upstream = net.connect(Number(target), '127.0.0.1');
  for (const [from, to] of [[client, upstream], [upstream, client]]) {
    sockets.add(from);
    from.setNoDelay(true);
    from.on('data', (bytes) => to.write(bytes));
    from.on('error', () => to.destroy());
    from.on('close', () => { sockets.delete(from); to.destroy(); });
    if (silent) from.pause();
  }
});
server.listen(Number(listen), '127.0.0.1', () => fs.writeFileSync(`${file}.state`, 'on'));

setInterval(() => {
  const now = fs.existsSync(file);
  if (now === silent) return;
  silent = now;
  for (const socket of sockets) { if (silent) socket.pause(); else socket.resume(); }
  fs.writeFileSync(`${file}.state`, silent ? 'silent' : 'on');
}, 50);
