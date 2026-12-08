/**
 * #1490 — the fan-out launch line against a REAL PowerShell.
 *
 * FanOutService.os.test.ts pins the shape of the win32 line; only a real shell
 * shows what the agent's argv actually receives. Windows PowerShell 5.1 split
 * a prompt at quoted text containing a space (it does not escape embedded `"`
 * for a native command line) and read the BOM-less UTF-8 prompt file in the
 * ANSI code page. The line built by buildInitialCommand is run as-is, with a
 * node stand-in for the agent that records its argv, and the prompt must come
 * through byte-for-byte as one argument with the appended worker flags intact.
 * The stand-in also splits its raw command line with shell32's
 * CommandLineToArgvW, the parser Go programs and other native agents use
 * (agy): it reads a `""` inside quotes differently from the C runtime node
 * follows, so a line only the C runtime reads intact still fails there.
 *
 * A batch-file agent (#3574) runs through cmd.exe, which reads no escape in
 * the prompt: it gets the prompt file's path instead, as its pane's line
 * comes out of launchLineForShell, and nothing in the prompt may run.
 *
 * Runs under powershell.exe (5.1), and under pwsh (7.x) in each
 * `$PSNativeCommandArgumentPassing` mode when pwsh is on PATH (the
 * windows-latest runner has it). Skipped everywhere but Windows.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildInitialCommand, WORKER_DELIVERY_PREAMBLE } from '../FanOutService';
import { workerLaunchFlags } from '../../../shared/workerLaunch';
import { launchLineForShell } from '../../../shared/promptFileArgument';

const onWindows = process.platform === 'win32';

// A cold PowerShell start on a loaded runner can take several seconds.
const SHELL_TIMEOUT_MS = 60_000;

function findPwsh(): string | null {
  if (!onWindows) return null;
  try {
    const out = execFileSync('where.exe', ['pwsh'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? null;
  } catch {
    return null;
  }
}

/** The prompts that broke, or could break, the argument. */
const PROMPTS: Record<string, string> = {
  'quoted text with a space, plus the wmux preamble':
    'Fix the "login page" bug.\nThen report back to the owner.\n' + WORKER_DELIVERY_PREAMBLE,
  'every character PowerShell or the C runtime treats specially':
    [
      `Fix the "login page" bug and the 'single' one.`,
      'Keep $var, $(Get-Date), ${env:PATH} and a `backtick` literal.',
      '한글 프롬프트 — em dash, “curly quotes”.',
      'A path C:\\a b\\ and C:\\x\\"quoted\\" and a "" pair and """ three.',
      '&|<>%PATH% ^caret; {braces} [brackets] @at',
      'line ending in a backslash \\',
      'last line ends with a quote "',
    ].join('\n') + '\n',
  // Whitespace only after an odd number of quotes: 5.1 never wraps this value
  // itself, which is where a `\"`-style escape falls apart.
  'an unbalanced leading quote': '"fix everything in one go\\',
  // One backslash-quote: 6+ does not count a quote after a backslash, so an
  // odd number of them is where a `""`-style escape falls apart there.
  'a single backslash before a quote': 'x" y ""z\\"w 한글 — end\\',
  // No whitespace: no binder wraps it, so nothing may be doubled for a wrap.
  'no whitespace at all': 'a"b\\"c\\',
};

/** Prompts whose `&`, `|` and `>` cmd.exe would run if the text reached it
 *  inline; each would leave a marker.txt. The first is the maintainer's repro. */
const BATCH_PROMPTS: Record<string, string> = {
  'quoted text with &': 'Fix "x & echo PROBE>marker.txt & rem x" bug',
  'quoted text with |': 'Fix "x | echo PROBE>marker.txt | rem x" bug',
  'an unbalanced quote before &': 'Fix "x & echo PROBE>marker.txt',
  'every character PowerShell or the C runtime treats specially': PROMPTS['every character PowerShell or the C runtime treats specially'],
};

/** Whitespace only after an odd count of quotes: 5.1 gets a `""` escape there,
 *  which CommandLineToArgvW does not read intact (see PS_LEGACY_ARGV_QUOTE). */
const KNOWN_COMMANDLINETOARGVW_GAP_51 = new Set(['an unbalanced leading quote']);

// Records the C runtime's argv (node's own) and the CommandLineToArgvW split of
// the same raw command line, read back by a PowerShell child from the process
// table. Both drop the program, the recorder path and the output path.
const SPLIT_PS = String.raw`Add-Type -Namespace WmuxTest -Name Argv -MemberDefinition @'
[DllImport("shell32.dll")] static extern IntPtr CommandLineToArgvW([MarshalAs(UnmanagedType.LPWStr)] string cmd, out int n);
[DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);
public static string[] Split(string cmd) {
  int n; IntPtr p = CommandLineToArgvW(cmd, out n); var r = new string[n];
  for (int i = 0; i < n; i++) r[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(p, i * IntPtr.Size));
  LocalFree(p); return r;
}
'@
$line = (Get-CimInstance Win32_Process -Filter "ProcessId=$env:WMUX_TEST_PID").CommandLine
[IO.File]::WriteAllText($env:WMUX_TEST_OUT, (ConvertTo-Json -Compress -InputObject ([WmuxTest.Argv]::Split($line))), (New-Object Text.UTF8Encoding $false))`;

const RECORDER = `const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const out = process.argv[2];
execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', ${JSON.stringify(Buffer.from(SPLIT_PS, 'utf16le').toString('base64'))}], {
  env: { ...process.env, WMUX_TEST_PID: String(process.pid), WMUX_TEST_OUT: out + '.win32' },
  stdio: 'ignore',
});
const win32 = JSON.parse(fs.readFileSync(out + '.win32', 'utf8')).slice(3);
fs.writeFileSync(out, JSON.stringify({ argv: process.argv.slice(3), win32 }), 'utf8');
`;

describe.skipIf(!onWindows)('fan-out launch line in a real PowerShell (#1490)', { timeout: SHELL_TIMEOUT_MS }, () => {
  let dir: string;
  let recorder: string;

  beforeAll(() => {
    // A space and a single quote in the path: the path quoting is part of the line.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wmux 1490 it's-"));
    recorder = path.join(dir, 'argv.js');
    fs.writeFileSync(recorder, RECORDER, 'utf8');
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Run the built line in `shell` with `prelude` in front, return both recorded splits. */
  function launch(shell: string, prelude: string, prompt: string): { argv: string[]; win32: string[] } {
    const promptPath = path.join(dir, 'prompt.md');
    const outPath = path.join(dir, 'argv.json');
    // Written exactly as FanOutService writes it: UTF-8, no BOM.
    fs.writeFileSync(promptPath, prompt, 'utf8');
    fs.rmSync(outPath, { force: true });
    const q = (s: string): string => `'${s.replace(/'/g, "''")}'`;
    const agentCmd = `& ${q(process.execPath)} ${q(recorder)} ${q(outPath)}`;
    // The worker flags go after the prompt argument, as applyWorkerPermissionFlags puts them.
    const line = `${buildInitialCommand(agentCmd, promptPath, 'win32')} ${workerLaunchFlags('auto')}`;
    // -EncodedCommand: the line reaches PowerShell as typed, with no second
    // quoting layer between node and the shell.
    const encoded = Buffer.from(prelude + line, 'utf16le').toString('base64');
    execFileSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return JSON.parse(fs.readFileSync(outPath, 'utf8')) as { argv: string[]; win32: string[] };
  }

  /** The same, with a `.cmd` agent that forwards `%*` to the recorder; the
   *  line as a PowerShell pane takes it. Returns the recorded C-runtime argv. */
  function launchBatch(shell: string, prelude: string, prompt: string): string[] {
    const promptPath = path.join(dir, 'prompt.md');
    const outPath = path.join(dir, 'argv.json');
    fs.writeFileSync(promptPath, prompt, 'utf8');
    fs.rmSync(outPath, { force: true });
    const agent = path.join(dir, 'agent.cmd');
    fs.writeFileSync(agent, `@"${process.execPath}" "${recorder}" "${outPath}" %*\r\n`, 'utf8');
    const q = (s: string): string => `'${s.replace(/'/g, "''")}'`;
    const built = `${buildInitialCommand(`& ${q(agent)}`, promptPath, 'win32')} ${workerLaunchFlags('auto')}`;
    const line = launchLineForShell(built, shell, 'win32');
    const encoded = Buffer.from(prelude + line, 'utf16le').toString('base64');
    execFileSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    return (JSON.parse(fs.readFileSync(outPath, 'utf8')) as { argv: string[] }).argv;
  }

  const expectedFlags = (workerLaunchFlags('auto').match(/"[^"]*"|\S+/g) ?? []).map((w) => w.replace(/^"|"$/g, ''));

  const shells: Array<[string, string, string]> = [
    ['powershell.exe (5.1)', 'powershell.exe', ''],
    // A profile's strict mode must not turn a garbled prompt into no launch at all.
    ['powershell.exe (5.1), strict mode', 'powershell.exe', 'Set-StrictMode -Version Latest; '],
  ];
  const pwsh = findPwsh();
  if (pwsh) {
    for (const mode of ['Windows', 'Standard', 'Legacy']) {
      shells.push([`pwsh, ${mode} argument passing`, pwsh, `$PSNativeCommandArgumentPassing = '${mode}'; `]);
    }
  }

  for (const [shellName, shell, prelude] of shells) {
    for (const [promptName, prompt] of Object.entries(PROMPTS)) {
      it(`${shellName}: ${promptName} arrives as one exact argument`, () => {
        const { argv, win32 } = launch(shell, prelude, prompt);
        expect(argv).toEqual([prompt, ...expectedFlags]);
        const knownGap = shell === 'powershell.exe' && KNOWN_COMMANDLINETOARGVW_GAP_51.has(promptName);
        if (!knownGap) expect(win32, 'CommandLineToArgvW split').toEqual([prompt, ...expectedFlags]);
      });
    }
    for (const [promptName, prompt] of Object.entries(BATCH_PROMPTS)) {
      it(`${shellName}: a .cmd agent gets the prompt file for ${promptName}, and nothing in it runs`, () => {
        const markers = [path.join(dir, 'marker.txt'), path.join(os.tmpdir(), 'marker.txt')];
        for (const m of markers) fs.rmSync(m, { force: true });
        const argv = launchBatch(shell, prelude, prompt);
        for (const m of markers) expect(fs.existsSync(m), m).toBe(false);
        expect(argv.slice(1)).toEqual(expectedFlags);
        const lead = 'Read your task from this file and follow it: ';
        expect(argv[0].startsWith(lead), argv[0]).toBe(true);
        expect(fs.readFileSync(argv[0].slice(lead.length)).equals(Buffer.from(prompt, 'utf8'))).toBe(true);
      });
    }
  }
});
