// Stand-in for a native computer-use helper, speaking the NDJSON protocol
// from src/shared/computer/protocol.ts. Behaviour is picked by argv[2]:
//   ok          normal helper
//   old         reports protocolVersion 0
//   silent      never says hello
//   hang        says hello, never answers `click`, `pressKey` or `hotkey`
//   garbage     answers the first request with a non-JSON line
//   wrong-id    answers with an id nobody asked for
//   split-utf8  answers listApps with a Korean name split mid-character
//               across two writes
//   exit        exits as soon as a request arrives, without answering
//   deaf        answers normally but ignores stdin EOF (a helper stuck in a
//               native call), so only a kill ends it
//   hang-norelease  like hang, and answers releaseInput with released:false
//   hang-releasehang  like hang, and never answers releaseInput either
//   eof-release hangs on click; on stdin EOF logs "eof-release" before exiting
//               (a helper releasing held input on EOF)
//   configurable  normal, but its hello also lists the optional `configure`
//               and `openApp`; configure params go to `<argv[3]>.configure`
//   deferring   normal, and its hello has `input.deferForeground: true`
//   deferring-hang-once  like deferring, and it answers resolveTarget and
//               getAppState for one app (pid 10); it never answers the first
//               pressKey in the log (the log persists across restarts), and
//               answers every later one
// Every request is appended to the file named by argv[3] (if given), so tests
// can see what the helper received, including across restarts; releaseInput
// params go to `<argv[3]>.params`, one JSON line each.
import fs from 'node:fs';
import readline from 'node:readline';

const mode = process.argv[2] || 'ok';
const logFile = process.argv[3];

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

if (mode !== 'silent') {
  send({
    type: 'hello',
    protocolVersion: mode === 'old' ? 0 : 2,
    os: 'win32',
    helperVersion: 'fake',
    capabilities: {
      actions: mode === 'configurable' ? ['click', 'configure', 'openApp'] : ['click'],
      modes: ['ax'],
      permissions: { accessibility: true, screenRecording: true },
      ...(mode.startsWith('deferring') && { input: { backgroundPointer: true, focusWithoutRaise: false, keyAuth: true, deferForeground: true } }),
    },
  });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (logFile) fs.appendFileSync(logFile, req.method + '\n');
  if (logFile && req.method === 'releaseInput') fs.appendFileSync(`${logFile}.params`, JSON.stringify(req.params) + '\n');
  if (logFile && req.method === 'configure') fs.appendFileSync(`${logFile}.configure`, JSON.stringify(req.params) + '\n');
  if (mode === 'garbage') return process.stdout.write('not json\n');
  if (mode === 'wrong-id') return send({ id: req.id + 100, ok: true, result: {} });
  if (mode.startsWith('hang') && ['click', 'pressKey', 'hotkey'].includes(req.method)) return;
  if (mode === 'eof-release' && req.method === 'click') return;
  if (mode === 'hang-releasehang' && req.method === 'releaseInput') return;
  if (req.method === 'releaseInput') return send({ id: req.id, ok: true, result: { released: mode !== 'hang-norelease', echo: req.method } });
  if (mode === 'deferring-hang-once') {
    const app = { id: 'c:\\fake\\app.exe', name: 'Fake', pid: 10, path: 'C:\\fake\\app.exe' };
    const window = { id: req.params?.window ?? 'w-10', appId: app.id, pid: 10, title: 'Fake window', bounds: { x: 0, y: 0, width: 800, height: 600 } };
    if (req.method === 'resolveTarget') return send({ id: req.id, ok: true, result: { app, window } });
    if (req.method === 'getAppState') {
      return send({ id: req.id, ok: true, result: { snapshotId: `s${req.id}-${process.pid}`, app, window, tree: '0 window', screenshotStatus: { status: 'skipped' } } });
    }
    if (req.method === 'pressKey') {
      const presses = fs.readFileSync(logFile, 'utf8').split('\n').filter((l) => l === 'pressKey').length;
      if (presses === 1) return;
    }
  }
  if (mode === 'exit') process.exit(3);
  if (mode === 'split-utf8' && req.method === 'listApps') {
    const bytes = Buffer.from(JSON.stringify({ id: req.id, ok: true, result: { apps: [{ name: '메모장' }] } }) + '\n');
    const cut = bytes.indexOf(Buffer.from('메')) + 1; // inside the first character
    process.stdout.write(bytes.subarray(0, cut));
    setTimeout(() => process.stdout.write(bytes.subarray(cut)), 50);
    return;
  }
  switch (req.method) {
    case 'capabilities':
      return send({ id: req.id, ok: true, result: { actions: ['click'], modes: ['ax'], permissions: { accessibility: true, screenRecording: true } } });
    case 'fail':
      return send({ id: req.id, ok: false, error: { code: 'element_stale', message: 'changed' } });
    case 'scroll':
      // An input error: amount 1 carries the helper's disposition, any other none.
      return send({ id: req.id, ok: false, error: { code: 'window_not_focused', message: 'covered', ...(req.params.amount === 1 && { disposition: 'not_delivered' }) } });
    default:
      return send({ id: req.id, ok: true, result: { method: 'synthetic', verification: 'unverified', echo: req.method } });
  }
});
rl.on('close', () => {
  if (mode === 'deaf') setInterval(() => undefined, 1_000);
  else if (mode === 'eof-release') {
    if (logFile) fs.appendFileSync(logFile, 'eof-release\n');
    process.exit(0);
  }
  else process.exit(0);
});
