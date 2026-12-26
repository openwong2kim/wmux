import { afterEach, describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import { FACTORY_DEFAULT_SCOPES, __setPolicyProbeForTests } from '../../shared/pwshExecutionPolicy';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { classifyShell, buildSpawnInjection, ZSH_RC, PWSH_INIT, BASH_INIT } from '../shell-integration';
import { PromptEventLog, parseOsc133Payload } from '../PromptEventLog';
import { parseOsc7Cwd } from '../../main/pty/cwdDetect';

// zsh 지원(macOS 기본 셸) — ZDOTDIR 가로채기 방식의 핵심 불변식 검증.
describe('classifyShell', () => {
  it('zsh를 분류한다 (경로/이름/로그인 셸 형태)', () => {
    expect(classifyShell('/bin/zsh')).toBe('zsh');
    expect(classifyShell('zsh')).toBe('zsh');
    expect(classifyShell('-zsh')).toBe('zsh'); // 로그인 셸은 argv[0]에 '-' 접두
  });

  it('기존 셸 분류는 그대로 유지한다', () => {
    expect(classifyShell('/bin/bash')).toBe('bash');
    expect(classifyShell('pwsh')).toBe('pwsh');
    expect(classifyShell('powershell.exe')).toBe('pwsh');
    expect(classifyShell('/usr/bin/fish')).toBeNull();
    expect(classifyShell('')).toBeNull();
  });
});

describe('buildSpawnInjection — zsh', () => {
  it('zsh는 ZDOTDIR을 wmux zsh 디렉토리로 설정한다', () => {
    const inj = buildSpawnInjection('/bin/zsh');
    expect(inj).not.toBeNull();
    // ZDOTDIR 가로채기: wmux 디렉토리를 가리켜야 OSC 133 stub이 로드된다.
    expect(inj?.env.ZDOTDIR).toMatch(/shell-integration[\\/]zsh$/);
    expect(inj?.env.WMUX_SHELL_INTEGRATION).toBe('1');
    expect(inj?.args).toContain('-i');
    // #519 — macOS builds its standard PATH in /etc/zprofile via path_helper,
    // and zprofile is a LOGIN file. Interactive-only left panes without
    // /opt/homebrew/bin, /usr/sbin, /sbin and every /etc/paths.d entry, so an
    // unqualified Homebrew command failed even though .zshrc had run.
    // Linux terminals default to non-login; adding -l there would newly source
    // /etc/profile for existing users with no bug behind it.
    if (process.platform === 'darwin') {
      expect(inj?.args).toContain('-l');
      expect(inj?.args).toEqual(['-l', '-i']);
    } else {
      expect(inj?.args).not.toContain('-l');
    }
  });

  it('알 수 없는 셸은 injection이 없다(일반 spawn)', () => {
    expect(buildSpawnInjection('/usr/bin/fish')).toBeNull();
    expect(buildSpawnInjection('cmd.exe')).toBeNull();
  });
});

// #1620: a Windows client that never set an execution policy runs Restricted,
// which refuses to dot-source the init script. Windows PowerShell 5.1 then gets
// a process-scoped RemoteSigned; pwsh 7 (ships RemoteSigned) and any machine
// with an explicit policy get nothing extra.
describe('buildSpawnInjection — PowerShell execution policy (#1620)', () => {
  // Bare names, like classifyShell's own tests: classifyShell uses
  // path.basename, which does not split a Windows path on POSIX CI runners.
  const PS51 = 'powershell.exe';
  const PS7 = 'pwsh.exe';
  afterEach(() => __setPolicyProbeForTests(null));

  function dotSource(args: string[] | undefined): string {
    return args?.[args.length - 1] ?? '';
  }

  it('5.1 on a factory-default machine: RemoteSigned, placed before -Command', () => {
    __setPolicyProbeForTests({ scopes: FACTORY_DEFAULT_SCOPES, platform: 'win32' });
    const inj = buildSpawnInjection(PS51);
    expect(inj?.args.slice(0, 5)).toEqual(['-NoLogo', '-NoExit', '-ExecutionPolicy', 'RemoteSigned', '-Command']);
    expect(dotSource(inj?.args)).toMatch(/^\. '.*wmux-shell-init\.ps1'$/);
    expect(inj?.env.WMUX_SHELL_INTEGRATION).toBe('1');
  });

  it('5.1 with an explicit policy: argv unchanged from before the fix', () => {
    __setPolicyProbeForTests({ scopes: { ...FACTORY_DEFAULT_SCOPES, currentUser: 'set' }, platform: 'win32' });
    const inj = buildSpawnInjection(PS51);
    expect(inj?.args.slice(0, 3)).toEqual(['-NoLogo', '-NoExit', '-Command']);
    expect(inj?.args).not.toContain('-ExecutionPolicy');
  });

  it('pwsh 7 never gets the flag, even on a factory-default machine', () => {
    __setPolicyProbeForTests({ scopes: FACTORY_DEFAULT_SCOPES, platform: 'win32' });
    const inj = buildSpawnInjection(PS7);
    expect(inj?.args.slice(0, 3)).toEqual(['-NoLogo', '-NoExit', '-Command']);
    expect(inj?.args).not.toContain('-ExecutionPolicy');
  });
});

// OSC 133 B 마커는 반드시 zsh의 %{...%} 제로폭 가드로 감싸야 한다.
// 가드 없이 raw escape를 PROMPT에 붙이면 zle가 8바이트를 표시 폭으로
// 오계산 → resize 스윕 중 zrefresh/resetvideo가 SIGBUS로 크래시한다 (RCA 2026-07-05).
describe('ZSH_RC — PROMPT B 마커 폭 가드', () => {
  it('133;B 마커를 %{ ... %} 안에 감싼다', () => {
    // %{ 와 그 다음 %} 사이에 133;B 가 있어야 한다 (사이에 다른 % 프롬프트 이스케이프 없음).
    expect(ZSH_RC).toMatch(/%\{[^%]*133;B[^%]*%\}/);
  });

  it('가드를 씌워도 마커 자체는 여전히 방출된다', () => {
    // 회귀 방지: 폭 가드 때문에 마커가 통째로 사라지면 OSC 133 인덱싱이 깨진다.
    expect(ZSH_RC).toContain('133;B');
    // 가드 없는 옛 형태(PROMPT="${PROMPT}"$'...133;B)가 남아있지 않아야 한다.
    expect(ZSH_RC).not.toMatch(/"\$\{PROMPT\}"\$'\\033\]133;B/);
  });
});

// v6: mac 기본 zsh가 cd를 보고하지 않아 사이드바 브랜치/git 컨텍스트가 생성
// 시점 cwd에 고정되던 문제 수정(owner-reported 2026-07-19).
describe('ZSH_RC — OSC 7 cwd 보고', () => {
  it('OSC 7을 방출하는 __wmux_osc7 함수를 정의한다', () => {
    expect(ZSH_RC).toContain('__wmux_osc7()');
    // ESC]7;file://<host><encoded PWD>BEL — parseOsc7Cwd와 맞춰 host 뒤 슬래시
    // 없이 절대경로를 붙인다. `%s/%s`(이중 슬래시)는 //Users/... 를 만들어 금지.
    // v9: $PWD는 __wmux_osc7_encode를 거쳐 percent-encode된 채 방출된다.
    expect(ZSH_RC).toContain("printf '\\033]7;file://%s%s\\a'");
    expect(ZSH_RC).not.toContain('file://%s/%s');
  });

  it('percent-encodes the payload so raw %, ESC and BEL bytes cannot corrupt or escape the sequence (#541 review follow-up)', () => {
    // parseOsc7Cwd decodeURIComponent()s the payload: a literal '%' in a
    // directory name must arrive as %25, and a raw ESC/BEL byte must never
    // reach the wire (it would terminate the OSC 7 early and inject terminal
    // escapes) — the encoder is the injection barrier.
    expect(ZSH_RC).toContain('__wmux_osc7_encode()');
    // emulate -L zsh: user rc options (KSH_ARRAYS!) must not shift the
    // 1-based string subscripts the byte loop depends on.
    expect(ZSH_RC).toContain('emulate -L zsh');
    // Byte-wise walk (LC_ALL=C), '/' passes through, unreserved passes,
    // everything else becomes %XX via zsh's fork-free [##16] arithmetic.
    expect(ZSH_RC).toContain('local LC_ALL=C LC_CTYPE=C');
    expect(ZSH_RC).toMatch(/\[a-zA-Z0-9.\/~_-\]\) out\+="\$c"/);
    expect(ZSH_RC).toContain('hex=$(( [##16] #c ))');
    // The emitter consumes the ENCODED path, not the raw one.
    expect(ZSH_RC).toContain('"$(__wmux_osc7_encode "$PWD")"');
    expect(ZSH_RC).not.toContain('"${HOST-localhost}" "$PWD"');
  });

  it('chpwd(cd 즉시)와 precmd(최초/매 프롬프트)에 모두 등록한다', () => {
    expect(ZSH_RC).toMatch(/add-zsh-hook chpwd __wmux_osc7/);
    expect(ZSH_RC).toMatch(/add-zsh-hook precmd __wmux_osc7/);
    // add-zsh-hook 미존재 폴백 경로도 chpwd_functions에 등록해야 한다.
    expect(ZSH_RC).toMatch(/chpwd_functions\+=\(__wmux_osc7\)/);
  });
});

// Issue #540: the daemon's OSC 7-sticky permanently disables prompt scraping
// on the FIRST OSC 7, assuming the integration hook re-emits it on every
// prompt. v6/v7 made that true only for zsh — on pwsh/bash a single stray
// OSC 7 from any child program killed the only cwd source, freezing the
// tracked cwd at the spawn value (usually home) so splits landed in home
// (regressed #515). v8 gives pwsh/bash the same authoritative emitter.
describe('PWSH_INIT — OSC 7 cwd report (#540)', () => {
  it('emits OSC 7 from the prompt function on every prompt', () => {
    expect(PWSH_INIT).toContain(']7;file://');
    // The emission must live INSIDE the prompt function (re-emitted every
    // prompt), not as a one-shot at init — the sticky depends on re-emission.
    const promptBody = PWSH_INIT.slice(PWSH_INIT.indexOf('function global:prompt'));
    expect(promptBody).toContain('$pre += & $global:__wmux_osc7');
  });

  it('emits only for the FileSystem provider (registry/cert locations have no directory)', () => {
    expect(PWSH_INIT).toMatch(/Provider\.Name -ne 'FileSystem'\) \{ return '' \}/);
  });

  it("splits on '\\' and joins with '/' to honor parseOsc7Cwd's /C:/Users/... contract", () => {
    // [char]92 is '\'. The host/path separator must produce file://HOST/C:/...
    // (single slash between host and the converted path).
    expect(PWSH_INIT).toContain('.ProviderPath.Split([char]92)');
    expect(PWSH_INIT).toContain("']7;file://' + $env:COMPUTERNAME + '/' + [string]::Join('/', [string[]]$segments)");
  });

  it('percent-encodes each path segment so parseOsc7Cwd decode round-trips (#541 review)', () => {
    // parseOsc7Cwd decodeURIComponent()s the payload — a raw literal '%' in a
    // directory name would be corrupted unless the emitter escapes it. The
    // encode must run per segment (after the '\' split), never on the whole
    // path — encoding the whole path would escape the '/' separators.
    expect(PWSH_INIT).toContain('foreach ($segment in $loc.ProviderPath.Split([char]92)) { [Uri]::EscapeDataString($segment) }');
  });
});

// Issue #1941: the cwd is also reported in the middle of a command line, so
// 'cd X; claude' moves the tracked cwd before claude starts. The behaviour is
// exercised end to end in shellIntegration.runtime.test.ts; these pin the
// wiring that a text edit could silently drop.
describe('PWSH_INIT — mid-line cwd report (#1941)', () => {
  it('arms the lookup hook from the Enter handler, and from the prompt only without PSReadLine', () => {
    const enter = PWSH_INIT.slice(PWSH_INIT.indexOf('Set-PSReadLineKeyHandler -Key Enter'));
    expect(enter).toContain('& $global:__wmux_arm_lookup');
    expect(enter).toContain('if ($?) { $global:__wmux_arm_at_prompt = $false }');
    const promptBody = PWSH_INIT.slice(PWSH_INIT.indexOf('function global:prompt'), PWSH_INIT.indexOf('Set-PSReadLineKeyHandler'));
    expect(promptBody).toContain('if ($global:__wmux_arm_at_prompt) { & $global:__wmux_arm_lookup }');
  });

  it('disarms at the prompt, after the $? and $LASTEXITCODE snapshots', () => {
    const promptBody = PWSH_INIT.slice(PWSH_INIT.indexOf('function global:prompt'));
    const snapshot = promptBody.indexOf('$__wmux_le = $LASTEXITCODE');
    const disarm = promptBody.indexOf('& $global:__wmux_disarm_lookup');
    expect(snapshot).toBeGreaterThan(0);
    expect(disarm).toBeGreaterThan(snapshot);
  });

  it('disarms itself on a program or script launch, on any non-top-level lookup, and after 64 lookups', () => {
    expect(PWSH_INIT).toContain("if ($__wmux_event.CommandOrigin -ne 'Runspace' -or $type -eq 'Application' -or $type -eq 'ExternalScript' -or $global:__wmux_lookup_n -ge 64) {");
    // The count restarts with every line.
    const arm = PWSH_INIT.slice(PWSH_INIT.indexOf('$global:__wmux_arm_lookup = {'), PWSH_INIT.indexOf('$global:__wmux_disarm_lookup = {'));
    expect(arm).toContain('$global:__wmux_lookup_n = 0');
  });

  it('chains and restores an action the user already set', () => {
    // The property returns a delegate; '&' cannot invoke one, .Invoke() can.
    expect(PWSH_INIT).toContain('$global:__wmux_prev_lookup.Invoke($__wmux_name, $__wmux_event)');
    expect(PWSH_INIT).not.toContain('& $global:__wmux_prev_lookup');
    expect(PWSH_INIT).toContain('$ExecutionContext.InvokeCommand.PostCommandLookupAction = $global:__wmux_prev_lookup');
  });

  it('calls no function or cmdlet from inside the action (each would be another lookup)', () => {
    const start = PWSH_INIT.indexOf('$global:__wmux_osc7 = {');
    const end = PWSH_INIT.indexOf('$global:__wmux_arm_at_prompt = $true');
    const hookCode = PWSH_INIT.slice(start, end).split('\n').filter((line) => !line.trim().startsWith('#')).join('\n');
    // The one exception runs only after a failed command, to hand $? back as
    // the command line left it; its own lookup is absorbed by
    // $global:__wmux_lookup_absorb.
    const restoreStatus = "Write-Error -Message 'wmux: last command failed' -ErrorAction Ignore";
    expect(hookCode.split(restoreStatus)).toHaveLength(2);
    expect(hookCode.replace(restoreStatus, '')).not.toMatch(/ForEach-Object|Where-Object|Get-|Set-|Write-|Out-/);
  });
});

describe('BASH_INIT — OSC 7 cwd report (#540)', () => {
  it('defines __wmux_osc7 and calls it from precmd (every prompt)', () => {
    expect(BASH_INIT).toContain('__wmux_osc7()');
    expect(BASH_INIT).toContain(']7;file://');
    // precmd body must invoke the OSC 7 hook so it re-emits on every prompt.
    expect(BASH_INIT).toMatch(/__wmux_precmd\(\) \{[^}]*__wmux_osc7[^}]*\}/);
  });

  it('keeps the same payload contract as zsh (no double slash after host)', () => {
    expect(BASH_INIT).toContain("printf '\\033]7;file://%s%s\\a'");
    expect(BASH_INIT).not.toContain('file://%s/%s');
  });

  it('rewrites /c/Users → /c:/Users only under Git Bash (MSYSTEM set)', () => {
    // The rewrite must be gated on MSYSTEM — on real Linux, /c/foo is a
    // legitimate directory and must pass through untouched.
    expect(BASH_INIT).toMatch(/if \[ -n "\$\{MSYSTEM:-\}" \]/);
    expect(BASH_INIT).toMatch(/\/\[A-Za-z\]\/\*\)/);
  });

  it('percent-encodes the path so raw %, ESC and BEL bytes cannot corrupt or escape the sequence (#541 review)', () => {
    // parseOsc7Cwd decodeURIComponent()s the payload: a literal '%' in a
    // directory name must arrive as %25. Worse, a raw ESC/BEL byte in a
    // directory name would TERMINATE the OSC 7 early and let the remaining
    // pathname bytes inject arbitrary terminal escape sequences — the encoder
    // is the injection barrier, so the emitter must never printf $PWD (or its
    // MSYSTEM rewrite) raw.
    expect(BASH_INIT).toContain('__wmux_osc7_encode()');
    // Byte-wise walk (LC_ALL=C), '/' passes through, everything outside the
    // unreserved set becomes %XX.
    expect(BASH_INIT).toContain('local LC_ALL=C LC_CTYPE=C');
    expect(BASH_INIT).toMatch(/\[a-zA-Z0-9.\/~_-\]\) out\+="\$c"/);
    expect(BASH_INIT).toMatch(/printf -v hex '%02X' "'\$c"/);
    // The emitter consumes the ENCODED path, not the raw one.
    expect(BASH_INIT).toContain('"$(__wmux_osc7_encode "$p")"');
    // And no emission path passes the raw $p to printf anymore.
    expect(BASH_INIT).not.toContain('"${HOSTNAME-localhost}" "$p"');
  });
});

// bash < 4.4 has no PS0, so the integration can never emit C (command start)
// there, while D/A/B still arrive every prompt. The prompt markers stay — exit
// codes, the shell-prompt settle and the Welcome sample task depend on them —
// but the daemon must not read "no C" as "at a prompt": a live agent in the
// pane would lose its identity every poll. PromptEventLog.commandRunningIfKnown
// stays unknown until the shell has proven it emits C.
function bashVersion(): { bin: string; major: number; minor: number } | undefined {
  if (process.platform === 'win32') return undefined;
  const bin = ['/bin/bash', '/usr/bin/bash'].find((b) => fs.existsSync(b));
  if (!bin) return undefined;
  const r = spawnSync(bin, ['-c', 'echo "${BASH_VERSINFO[0]}.${BASH_VERSINFO[1]}"'], {
    encoding: 'utf-8', timeout: 2_000, env: { PATH: '/usr/bin:/bin' },
  });
  const m = /^(\d+)\.(\d+)/.exec(r.stdout ?? '');
  return m ? { bin, major: Number(m[1]), minor: Number(m[2]) } : undefined;
}
const realBash = bashVersion();

// The encoders in the shells they run in: both, on whichever version is here.
describe.skipIf(process.platform === 'win32')('OSC 7 folder names in the real shell', () => {
  const NAMES = ['/x/한글 폴더/é', '/x/my docs', '/x/a%20b 100%', '/x/tab\there', '/'];
  const SHELLS = [
    ['bash', ['/bin/bash', '/usr/bin/bash'], ['--norc', '--noprofile'], BASH_INIT],
    ['zsh', ['/bin/zsh', '/usr/bin/zsh'], ['-f'], ZSH_RC],
  ] as const;
  for (const [name, bins, args, init] of SHELLS) {
    const bin = bins.find((b) => fs.existsSync(b));
    it.skipIf(!bin)(`${name}: what it reports reads back as the same folder`, () => {
      const encoder = /__wmux_osc7_encode\(\) \{\n[\s\S]*?\n\}\n/.exec(init)?.[0];
      const script = `${encoder}for p in "$@"; do __wmux_osc7_encode "$p"; echo; done`;
      for (const locale of ['en_US.UTF-8', 'C']) {
        const out = spawnSync(bin as string, [...args, '-c', script, name, ...NAMES], {
          encoding: 'utf-8', timeout: 5_000, env: { PATH: '/usr/bin:/bin', LC_ALL: locale },
        });
        const reported = out.stdout.trimEnd().split('\n');
        expect(reported.map((p) => parseOsc7Cwd(`file://localhost${p}`)), locale).toEqual(NAMES);
      }
    });
  }
});

describe('BASH_INIT — prompt markers on every bash, command state only once C is proven', () => {
  it.skipIf(!realBash)('real bash: D/A/B always arrive; command state is known only where PS0 emits C', () => {
    const bash = realBash;
    if (!bash) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-bash-init-'));
    try {
      const rc = path.join(dir, 'init.bash');
      fs.writeFileSync(rc, BASH_INIT);
      const out = spawnSync(bash.bin, ['--rcfile', rc, '-i'], {
        // End on EOF, not `exit`: PS0 fires for `exit` too and leaves a
        // trailing C with no D after it.
        input: 'true\n',
        encoding: 'utf-8',
        env: { HOME: dir, PATH: '/usr/bin:/bin', TERM: 'dumb' },
        timeout: 5_000,
      });
      const log = new PromptEventLog();
      const all = `${out.stdout}${out.stderr}`;
      let i = 0;
      const esc = String.fromCharCode(0x1b);
      const bel = String.fromCharCode(0x07);
      for (const m of all.matchAll(new RegExp(`${esc}\\]133;([^${bel}]*)${bel}`, 'g'))) {
        const ev = parseOsc133Payload(m[1], i, i);
        i += 1;
        if (ev) log.append(ev);
      }
      const types = new Set(log.snapshot().map((e) => e.type));
      expect(types.has('prompt_start')).toBe(true);
      expect(types.has('prompt_end')).toBe(true);
      expect(types.has('command_end')).toBe(true);
      const hasPs0 = bash.major > 4 || (bash.major === 4 && bash.minor >= 4);
      if (hasPs0) {
        expect(types.has('command_start')).toBe(true);
        expect(log.commandRunningIfKnown()).toBe(false);
      } else {
        expect(types.has('command_start')).toBe(false);
        // An agent launched here would be running now — and must not read as idle.
        expect(log.commandRunningIfKnown()).toBeUndefined();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('BASH_INIT — the login files in Git Bash', () => {
  /** What ran, in order, of the rc files in a home folder. */
  function run(files: Record<string, string>, env: Record<string, string>, input = ''): { ran: string[]; out: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-bash-login-'));
    try {
      const rc = path.join(dir, 'init.bash');
      fs.writeFileSync(rc, BASH_INIT);
      for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), `echo "RAN ${name}"\n${body}\n`);
      const out = spawnSync(realBash?.bin ?? '', ['--rcfile', rc, '-i'], {
        input: `echo "LEFT [\${CHERE_INVOKING-}\${MSYS2_PATH_TYPE-}\${!__wmux_@}]"\n${input}\n`,
        encoding: 'utf-8',
        env: { HOME: dir, PATH: '/usr/bin:/bin', TERM: 'dumb', ...env },
        cwd: '/',
        timeout: 5_000,
      });
      expect(out.stdout).toContain('LEFT [__wmux_last_exit]');
      return { ran: [...out.stdout.matchAll(/RAN (\S+)/g)].map((m) => m[1]), out: out.stdout };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  const ran = (files: Record<string, string>, env: Record<string, string>) => run(files, env).ran;
  const git = { MSYSTEM: 'MINGW64' };
  const loadsRc = 'test -f ~/.bashrc && . ~/.bashrc';

  it.skipIf(!realBash)('reads the first login file, and .bashrc once', () => {
    expect(ran({ '.bash_profile': loadsRc, '.profile': '', '.bashrc': '' }, git)).toEqual(['.bash_profile', '.bashrc']);
    expect(ran({ '.bash_profile': '. ~/.profile', '.profile': loadsRc, '.bashrc': '' }, git)).toEqual(['.bash_profile', '.profile', '.bashrc']);
    expect(ran({ '.bash_login': '', '.profile': '', '.bashrc': '' }, git)).toEqual(['.bash_login', '.bashrc']);
    expect(ran({ '.bash_profile': '# .bashrc is not read here', '.bashrc': '' }, git)).toEqual(['.bash_profile', '.bashrc']);
    expect(ran({ '.bashrc': '' }, git)).toEqual(['.bashrc']);
  });

  it.skipIf(!realBash)('goes by whether .bashrc ran, not by what the login file says', () => {
    // Named, but not loaded.
    for (const body of ["alias rc='vim ~/.bashrc'", 'shopt -q login_shell && . ~/.bashrc', '[ "$TERM_PROGRAM" = other ] && . ~/.bashrc']) {
      expect(ran({ '.bash_profile': body, '.bashrc': '' }, git), body).toEqual(['.bash_profile', '.bashrc']);
    }
    // Loaded, but not by name, or from a function, or left early.
    for (const body of ['. ~/.init', 'for f in ~/.bash*rc; do . "$f"; done', 'load() { . ~/.bashrc; }; load', 'cd ~ && . ./.bashrc']) {
      expect(ran({ '.bash_profile': body, '.init': loadsRc, '.bashrc': 'return 0' }, git).filter((f) => f === '.bashrc'), body).toHaveLength(1);
    }
  });

  it.skipIf(!realBash)('keeps the folder and the account the pane was given, and a trap of the login file', () => {
    const files = { '.bash_profile': 'cd ~; export CLAUDE_CONFIG_DIR=/theirs CODEX_HOME=/theirs OTHER=/theirs; trap \'last=1\' DEBUG' };
    const show = 'echo "NOW $PWD $CLAUDE_CONFIG_DIR $CODEX_HOME $OTHER"; trap -p DEBUG';
    expect(run(files, { ...git, CLAUDE_CONFIG_DIR: '/given' }, show).out).toMatch(/NOW \/ \/given \/theirs \/theirs\ntrap -- 'last=1' DEBUG/);
    expect(run({ '.bash_profile': '' }, git, 'trap -p DEBUG; echo "OPTS $-"').out).not.toMatch(/__wmux_rc|OPTS \S*T/);
  });

  it.skipIf(!realBash)('reads only .bashrc in any other bash', () => {
    expect(ran({ '.bash_profile': loadsRc, '.profile': '', '.bashrc': '' }, {})).toEqual(['.bashrc']);
    expect(ran({ '.bash_profile': '' }, {})).toEqual([]);
  });
});

// Issue #1267: the wrapper snapshots $? as its very first statement but used
// to delegate to the wrapped prompt ~10 statements later — and in PowerShell
// EVERY statement resets $? to true. So any prompt engine that reads $? to
// detect the last command's status (oh-my-posh `status`, Starship) saw
// "success" forever inside a wmux pane, while the same config in Windows
// Terminal coloured correctly. $? is not assignable and the snapshot cannot be
// deferred, so the wrapper re-creates the value immediately before delegating.
describe('PWSH_INIT — the wrapped prompt sees the real $? (#1267)', () => {
  const promptBody = PWSH_INIT.slice(PWSH_INIT.indexOf('function global:prompt'));

  it('re-asserts the status with nothing between it and the delegation', () => {
    // Placement IS the fix. A single cmdlet call in between — a Test-Path,
    // say — resets $? straight back to true and the restore silently becomes
    // a no-op, which looks identical in review and fails only at runtime.
    expect(promptBody).toMatch(
      /if \(-not \$__wmux_ok\) \{ Write-Error [^\n]*-ErrorAction Ignore \}\s*\r?\n\s*\$body = if \(\$global:__wmux_prev_prompt\)/,
    );
  });

  it('re-asserts AFTER the snapshot is taken, never before', () => {
    const snapshot = promptBody.indexOf('$__wmux_ok = $?');
    const restore = promptBody.indexOf('if (-not $__wmux_ok)');
    expect(snapshot).toBeGreaterThanOrEqual(0);
    expect(restore).toBeGreaterThan(snapshot);
  });

  it('uses -ErrorAction Ignore, never SilentlyContinue', () => {
    // Ignore sets $? false and records NOTHING in $Error. SilentlyContinue
    // also sets $? false, but pushes a synthetic ErrorRecord — and oh-my-posh
    // reads the newest record as exit code 1, so the swap would report 1 over
    // the real exit code instead of fixing anything.
    expect(promptBody).toMatch(/Write-Error [^\n]*-ErrorAction Ignore/);
    expect(promptBody).not.toMatch(/Write-Error [^\n]*-ErrorAction SilentlyContinue/);
  });
});

// #2771 — the daemon reads a D with no integer exit code, and a C while a
// command runs, as a running program's marks. The pwsh integration writes
// neither for its own prompt.
const POWERSHELL_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const hasPowerShellExe = process.platform === 'win32' && fs.existsSync(POWERSHELL_EXE);

/** Dot-sources PWSH_INIT (written as the installer writes it) in a fresh powershell.exe, then runs `script`. */
function runPwshInit(script: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-pwsh-init-'));
  try {
    const init = path.join(dir, 'init.ps1');
    fs.writeFileSync(init, PWSH_INIT, { encoding: 'utf-8' });
    const out = spawnSync(POWERSHELL_EXE, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-Command', `. '${init}'; ${script}`,
    ], { encoding: 'utf-8', timeout: 30_000, env: { ...process.env, WMUX_SHELL_INTEGRATION: '1' } });
    // The run itself first, so a failure names its cause (a spawn error, the
    // timeout's kill, an exit code) rather than showing as missing marks.
    expect(out.error, `powershell.exe did not run: ${String(out.error)}`).toBeUndefined();
    expect(out.status, `powershell.exe exited ${out.status} (signal ${out.signal}); stderr:\n${out.stderr}`).toBe(0);
    return out.stdout ?? '';
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('PWSH_INIT — its own marks always read as the shell\'s (#2771)', () => {
  it.runIf(hasPowerShellExe)('D carries an integer even when $LASTEXITCODE is $null, $true or a string', () => {
    const out = runPwshInit([
      '$global:LASTEXITCODE = 5; $a = prompt',
      '$global:LASTEXITCODE = $null; $b = prompt',
      '$global:LASTEXITCODE = $true; $c = prompt',
      '$global:LASTEXITCODE = \'x\'; $d = prompt',
      '[Console]::Out.Write($a + $b + $c + $d)',
    ].join('; '));
    const bel = String.fromCharCode(0x07);
    const codes = [...out.matchAll(new RegExp(`\\]133;D;([^${bel}]*)${bel}`, 'g'))].map((m) => m[1]);
    // A non-integer falls back to $?, which the assignment before the prompt left true.
    expect(codes).toEqual(['5', '0', '0', '0']);
  }, 40_000);

  it.runIf(hasPowerShellExe)('a line PSReadLine would continue (open brace or quote) is not complete', () => {
    const lines = ['echo hi', 'if ($true) {', '\'\'\'open', '}'];
    const out = runPwshInit(`[Console]::Out.Write((@(${lines.map((l) => `'${l.replace(/'/g, '\'\'')}'`).join(', ')}) | ForEach-Object { & $global:__wmux_line_complete $_ }) -join ',')`);
    // `}` alone is a syntax error, not incomplete input: PSReadLine runs it.
    expect(out).toBe('True,False,False,True');
  }, 40_000);

  it('the Enter handler writes C only for a line it completes, read before AcceptLine', () => {
    const handler = PWSH_INIT.slice(PWSH_INIT.indexOf('Set-PSReadLineKeyHandler -Key Enter'));
    const read = handler.indexOf('GetBufferState([ref]$line, [ref]$cursor)');
    const accept = handler.indexOf('::AcceptLine()');
    expect(read).toBeGreaterThan(0);
    expect(accept).toBeGreaterThan(read);
    expect(handler).toContain('if (& $global:__wmux_line_complete $line) { [Console]::Write([char]27 + \']133;C\' + [char]7) }');
  });
});
