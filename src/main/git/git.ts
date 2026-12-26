// 공용 git 실행 헬퍼 — diff.handler(J2)의 git()을 승격 추출(동작 무변경).
// cwd 고정, 타임아웃·버퍼 캡. throw 대신 stdout/stderr/code 반환 계약:
// 호출부가 git 실패를 표시용 에러로 강등할 수 있어야 하므로(fail-soft 표면),
// execFile의 throw를 여기서 흡수한다.
import { execFile, type ExecFileOptions } from 'node:child_process';
import { promisify } from 'node:util';
import { gitSlots } from './gitSlots';
import { getExecEnv } from '../../shared/execEnv';
import { resolveExecutable } from '../../shared/exeSearch';
import { lookupExtras } from '../../shared/gitReads';

const start = promisify(execFile);
/** Counted with the git that runs, and never waiting (gitSlots.ts). */
const execFileAsync = (cmd: string, args: string[], opts: ExecFileOptions) =>
  gitSlots.runAsked(() => start(cmd, args, { ...opts, encoding: 'utf8', windowsHide: true }));

export interface GitResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}

export async function git(args: string[], cwd: string, extraEnv?: NodeJS.ProcessEnv, timeoutMs = 30000): Promise<GitResult> {
  try {
    const lookup = lookupExtras(args);
    const env = { ...getExecEnv(), ...extraEnv, ...lookup.env };
    // Absolute path found on PATH, so a git.exe inside `cwd` is never started (Windows).
    // Main's git never runs a configured fsmonitor: a worktree's config can
    // be written by the agent working in it.
    const { stdout, stderr } = await execFileAsync(resolveExecutable('git', { env }), ['-c', 'core.fsmonitor=false', ...lookup.args, ...args], {
      cwd,
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      env,
    });
    return { stdout, stderr, code: 0 };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? String(e),
      code: typeof err.code === 'number' ? err.code : 1,
    };
  }
}
