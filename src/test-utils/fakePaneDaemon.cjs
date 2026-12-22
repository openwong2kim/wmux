// A stand-in for the wmux daemon on Windows, for tests that end it abruptly
// (#3776). Like the daemon (src/daemon/paneJob.ts), it joins a job with
// KILL_ON_JOB_CLOSE | BREAKAWAY_OK before it spawns anything, starts the pane
// reaper when given one, then opens one pane through the built terminal core
// (WMUX_TERMINAL_CORE_MODULE): a real ConPTY, whose console host is this
// process's child.
//
// Usage: node fakePaneDaemon.cjs <selfExitMs> <reaperExe|-> <command> [args...]
// Prints one JSON line: { daemon, shell, shellInDaemonJob, job, hostAtSpawn, host, reaper }.
// job is "joined" or the error code that refused it; host is the pane's
// console host pid (hostAtSpawn read at once, host after up to 2 s); reaper
// is null or { pid, brokeAway, inDaemonJob, inAnyJob }.
// Commands on stdin, one per line, each answered "<command> <result>": disarm
// (a clean exit's disarm: the job's limit, then disarmPaneJobs), keep (the
// keep setting on), stall (suspend the reaper and flood its input; answers
// the ms the sends took), reaper (the running reaper's pid, 0 for none;
// read only). Exits by itself
// after selfExitMs.
// With FAKE_DAEMON_NO_BREAKAWAY=1 its job refuses breakaway, as an outer job
// without BREAKAWAY_OK would. With FAKE_DAEMON_PANE_FIRST=1 the pane opens
// before the reaper's start is asked, so it is handed over when the reaper is
// stored (as for a pane opened while a slow create runs).
'use strict';

const [selfExitMs, reaperExe, command, ...args] = process.argv.slice(2);

const KILL_ON_JOB_CLOSE = 0x2000;
const BREAKAWAY_OK = 0x800;
/** JobObjectExtendedLimitInformation; the struct size and LimitFlags offset on 64-bit Windows. */
const EXTENDED_LIMIT_INFORMATION = 9;
const EXTENDED_LIMIT_INFORMATION_SIZE = 144;
const LIMIT_FLAGS_OFFSET = 16;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
/** ProcessConsoleHostProcess: the console host's pid, flags in the low two bits. */
const PROCESS_CONSOLE_HOST_PROCESS = 49;

const koffi = require('koffi');
const k = koffi.load('kernel32.dll');
const nt = koffi.load('ntdll.dll');
const CreateJobObjectW = k.func('CreateJobObjectW', 'int64', ['void *', 'void *']);
const SetInformationJobObject = k.func('SetInformationJobObject', 'int', ['int64', 'int', 'void *', 'uint32']);
const AssignProcessToJobObject = k.func('AssignProcessToJobObject', 'int', ['int64', 'int64']);
const IsProcessInJob = k.func('IsProcessInJob', 'int', ['int64', 'int64', 'void *']);
const OpenProcess = k.func('OpenProcess', 'int64', ['uint32', 'int', 'uint32']);
const CloseHandle = k.func('CloseHandle', 'int', ['int64']);
const GetCurrentProcess = k.func('GetCurrentProcess', 'int64', []);
const GetLastError = k.func('GetLastError', 'uint32', []);
const NtQueryInformationProcess = nt.func('NtQueryInformationProcess', 'int32', ['int64', 'int', 'void *', 'uint32', 'void *']);

const breakaway = process.env.FAKE_DAEMON_NO_BREAKAWAY === '1' ? 0 : BREAKAWAY_OK;

function limits(job, kill) {
  const info = Buffer.alloc(EXTENDED_LIMIT_INFORMATION_SIZE);
  info.writeUInt32LE((kill ? KILL_ON_JOB_CLOSE : 0) | breakaway, LIMIT_FLAGS_OFFSET);
  return SetInformationJobObject(job, EXTENDED_LIMIT_INFORMATION, info, info.length) !== 0;
}

// Held until this process ends: the only handle, so the job closes with it.
const job = BigInt(CreateJobObjectW(null, null));
let joined = job === 0n ? GetLastError() || -1 : 'joined';
if (joined === 'joined' && !limits(job, true)) joined = GetLastError() || -1;
if (joined === 'joined' && !AssignProcessToJobObject(job, BigInt(GetCurrentProcess()))) joined = GetLastError() || -1;

/** Whether pid is in `inJob` (0n: in any job), or null when unreadable. */
function inJob(pid, inJobHandle) {
  const handle = BigInt(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid));
  if (handle === 0n) return null;
  try {
    const out = Buffer.alloc(4);
    return IsProcessInJob(handle, inJobHandle, out) ? out.readInt32LE(0) !== 0 : null;
  } finally {
    CloseHandle(handle);
  }
}

function consoleHost(pid) {
  const handle = BigInt(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid));
  if (handle === 0n) return null;
  try {
    const out = Buffer.alloc(8);
    if (NtQueryInformationProcess(handle, PROCESS_CONSOLE_HOST_PROCESS, out, out.length, null) !== 0) return null;
    return Number(out.readBigUInt64LE(0) & ~3n);
  } finally {
    CloseHandle(handle);
  }
}

const core = require(process.env.WMUX_TERMINAL_CORE_MODULE);
let reaper = null;
// The daemon does not wait for the reaper's create either: the pane below may
// spawn first, and is handed to the reaper once it is stored.
const startReaper = () => (reaperExe === '-' ? Promise.resolve() : core.startPaneReaper(reaperExe).then((started) => {
  reaper = { ...started, inDaemonJob: inJob(started.pid, job), inAnyJob: inJob(started.pid, 0n) };
}));
const paneFirst = process.env.FAKE_DAEMON_PANE_FIRST === '1';
let reaperStarted = paneFirst ? null : startReaper();
const env = { ...process.env, TERM: 'xterm-256color' };
let transport = null;
// Output is read and dropped, so the pane never blocks on a full pipe.
const wake = () => setImmediate(() => {
  try { while (transport?.read().more) { /* drain */ } } catch { /* ended */ }
});
transport = new core.NativeTransport(command, args, process.cwd(), env, 120, 30, wake);
if (paneFirst) reaperStarted = startReaper();
const hostAtSpawn = consoleHost(transport.pid);

(async () => {
  let host = hostAtSpawn;
  for (let waited = 0; !host && waited < 2000; waited += 100) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    host = consoleHost(transport.pid);
  }
  const shellInDaemonJob = inJob(transport.pid, job);
  await reaperStarted;
  process.stdout.write(`${JSON.stringify({ daemon: process.pid, shell: transport.pid, shellInDaemonJob, job: joined, hostAtSpawn, host, reaper })}\n`);
})();

const PROCESS_SUSPEND_RESUME = 0x0800;
const NtSuspendProcess = nt.func('NtSuspendProcess', 'int32', ['int64']);

/** Suspend the reaper, so it stops reading its input. */
function suspend(pid) {
  const handle = BigInt(OpenProcess(PROCESS_SUSPEND_RESUME, 0, pid));
  if (handle === 0n) return false;
  try { return NtSuspendProcess(handle) === 0; } finally { CloseHandle(handle); }
}

const commands = {
  // The daemon's order (shutdown() in src/daemon/index.ts): its job, then the core.
  disarm() {
    limits(job, false);
    core.disarmPaneJobs();
    return 'ok';
  },
  keep() {
    core.setPaneCloseKeep(true);
    return 'ok';
  },
  // Suspend the reaper, then send it far more than its pipe holds: no call
  // may wait on it. Answers how long the sends took.
  stall() {
    suspend(reaper.pid);
    const start = Date.now();
    for (let i = 0; i < 20000; i++) core.setPaneCloseKeep(i % 2 === 0);
    core.setPaneCloseKeep(false);
    return String(Date.now() - start);
  },
  // The reaper running now, or 0; never starts one.
  reaper() {
    return String(core.paneReaperPid() ?? 0);
  },
};

// One command per line on stdin; each answers "<command> <result>" on stdout.
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (text) => {
  input += text;
  let at;
  while ((at = input.indexOf('\n')) >= 0) {
    const name = input.slice(0, at).trim();
    input = input.slice(at + 1);
    const run = commands[name];
    if (run) process.stdout.write(`${name} ${run()}\n`);
  }
});
setTimeout(() => process.exit(0), Number(selfExitMs));
