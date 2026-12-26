// @ts-nocheck
// Goes into a test build only (the build job puts it in as the second import of
// the app and of the daemon): writes down every look at the disk and every
// process start at a folder on a network drive, with the code that asked. A
// direct call holds up the thread that makes it for as long as the drive's
// server is silent. Nothing is written unless ~/drive-check/calls is there.
const fs = process.getBuiltinModule('node:fs');
const path = process.getBuiltinModule('node:path');
const child = process.getBuiltinModule('node:child_process');
const Module = process.getBuiltinModule('node:module');
const { promisify } = process.getBuiltinModule('node:util');

const DIR = path.join(process.getBuiltinModule('node:os').homedir(), 'drive-check', 'calls');
const { appendFileSync, existsSync } = fs;
const FILE = path.join(DIR, `${process.versions.electron && process.type === 'browser' ? 'app' : 'daemon'}-${process.pid}.jsonl`);
const on = existsSync(DIR);
const write = (row) => { try { appendFileSync(FILE, `${JSON.stringify(row)}\n`); } catch { /* the check itself is over */ } };

/** The drives of the check, by letter or by address, and the link to one on C:. */
const ON_DRIVE = /^(?:\\\\\?\\)?(?:unc\\|\\\\)?(?:localhost|127\.0\.0\.1)\\|^(?:\\\\\?\\)?[yz]:|drive-check\\link/;
const onDrive = (v) => {
  const text = typeof v === 'string' ? v : v instanceof URL || Buffer.isBuffer(v) ? String(v) : '';
  return ON_DRIVE.test(text.replace(/^file:\/\/\/?/, '').replaceAll('/', '\\').toLowerCase()) ? text : null;
};

/** The functions that led here, innermost first, without Node's own and this file's. */
function by() {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 60;
  const { stack } = new Error();
  Error.stackTraceLimit = limit;
  return stack.split('\n').slice(2).map((l) => l.trim().replace(/^at /, '')).filter((l) => !/node:|traceCall|^new Promise|^Promise\./.test(l))
    .map((l) => l.replace(/\(?(?:file:\/\/\/)?[^()]*[\\/]([^\\/()]+:\d+):\d+\)?$/, '($1)')).slice(0, 14);
}

let count = 0;
/** `original`, written down when `where(args)` is on a drive: before it runs, and after it when it took long. */
function traced(kind, call, original, where) {
  const traceCall = function (...args) {
    const at = on ? where(args) : null;
    if (!at) return new.target ? Reflect.construct(original, args) : original.apply(this, args);
    const id = ++count;
    const t = Date.now();
    write({ t, id, kind, call, at: String(at).slice(0, 300), by: by() });
    try { return original.apply(this, args); } finally {
      const held = Date.now() - t;
      // Without its end a call counts as one its thread has not come back from.
      if (kind !== 'pool' || held >= 50) write({ t: Date.now(), id, held });
    }
  };
  for (const key of Reflect.ownKeys(original)) if (!['length', 'name', 'prototype', promisify.custom].includes(key)) traceCall[key] = original[key];
  return traceCall;
}

const PROMISE_TOO = ['access', 'appendFile', 'copyFile', 'cp', 'lstat', 'mkdir', 'open', 'opendir', 'readFile', 'readdir', 'readlink', 'realpath', 'rename', 'rm', 'rmdir', 'stat', 'statfs', 'symlink', 'unlink', 'utimes', 'writeFile'];
const first = ([p, q]) => onDrive(p) ?? onDrive(q);
for (const name of [...PROMISE_TOO, 'exists']) {
  if (fs[`${name}Sync`]) {
    const { native } = fs[`${name}Sync`];
    fs[`${name}Sync`] = traced('direct', `${name}Sync`, fs[`${name}Sync`], first);
    if (native) fs[`${name}Sync`].native = traced('direct', `${name}Sync.native`, native, first);
  }
  if (fs[name]) {
    const { native } = fs[name];
    const custom = fs[name][promisify.custom];
    fs[name] = traced('pool', name, fs[name], first);
    if (native) fs[name].native = traced('pool', `${name}.native`, native, first);
    if (custom) Object.defineProperty(fs[name], promisify.custom, { value: traced('pool', name, custom, first) });
  }
  if (fs.promises[name]) fs.promises[name] = traced('pool', `promises.${name}`, fs.promises[name], first);
}
for (const name of ['watch', 'watchFile']) fs[name] = traced('direct', name, fs[name], first);
for (const name of ['createReadStream', 'createWriteStream']) fs[name] = traced('pool', name, fs[name], first);

/** A process started in a folder on a drive, or told about one. */
const started = (args) => {
  const cwd = args.find((a) => a && typeof a === 'object' && !Array.isArray(a) && onDrive(a.cwd))?.cwd;
  const words = [args[0], ...(Array.isArray(args[1]) ? args[1] : [])].map(String).join(' ').slice(0, 160);
  if (cwd) return `in ${cwd}: ${words}`;
  return Array.isArray(args[1]) && args[1].some(onDrive) ? `about it: ${words}` : null;
};
for (const name of ['spawn', 'execFile', 'exec', 'fork', 'spawnSync', 'execFileSync', 'execSync']) {
  const custom = child[name][promisify.custom];
  child[name] = traced('start', name, child[name], started);
  if (custom) Object.defineProperty(child[name], promisify.custom, { value: traced('start', name, custom, started) });
}
// A pane's shell.
const load = Module._load;
Module._load = function (id, ...rest) {
  const loaded = load.call(this, id, ...rest);
  if (id === 'node-pty' && !loaded.traced) {
    loaded.traced = true;
    loaded.spawn = traced('start', 'pty.spawn', loaded.spawn, ([file, , options]) => (onDrive(options?.cwd) ? `in ${options.cwd}: ${file}` : null));
  }
  return loaded;
};
export {};
