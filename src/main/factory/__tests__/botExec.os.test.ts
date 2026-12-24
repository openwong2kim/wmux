// A bot's commands: the parser and floor, the built-in list and the owner's
// rules, the bot-folder write check, the attended rule, the input a command
// runs with, the sandbox settings and the capability check.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { commandFloor, parseCommandLine } from '../botCommandFloor';
import { decideBotCommand, type BotCommandRule } from '../botCommandAllow';
import { checkBotFolderPath } from '../botFolderPath';
import { BOT_EXEC_TIMEOUT_MS, evaluateBotExecTool, sanitizeBashInput, type BotExecContext } from '../botExec';
import { BotCommandRulesStore, botCommandRulesPath, BOT_COMMAND_RULES_VERSION } from '../botCommandRules';
import {
  __clearBotExecSupportCacheForTesting,
  botExecUnsetEnv,
  markBotExecFailed,
  botSandboxDenyRead,
  botSandboxSettings,
  probeBotExecSupport,
} from '../botExecSandbox';
import { WakeTaint, runningWakeAttended, setWakeTaint } from '../wakeTaint';
import { __resetConversationMarksForTesting, holdSignedInForWake, markConversation, releaseWakeHold, startConversation, takeMarkRefusals } from '../conversationMarks';
import type { WakeItem, WakeReason } from '../../../shared/wake';
import { ALL_RPC_METHODS } from '../../../shared/rpc';

// Creating a symlink needs a privilege some Windows machines lack; those cases skip there.
const canSymlink = ((): boolean => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'botexec-symlink-probe-'));
  try {
    fs.writeFileSync(path.join(dir, 'target'), '');
    fs.symlinkSync(path.join(dir, 'target'), path.join(dir, 'link'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();

let botDir = '';
let outside = '';
beforeEach(() => {
  botDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'botexec-')));
  outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'botexec-out-')));
  fs.writeFileSync(path.join(botDir, 'notes.md'), 'hi\n');
  fs.writeFileSync(path.join(outside, 'target.txt'), 'x\n');
});
afterEach(() => {
  fs.rmSync(botDir, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

const decide = (line: string, rules: BotCommandRule[] = []) => decideBotCommand(line, { botDir, rules });

describe('the floor', () => {
  const FLOOR: Array<[string, string]> = [
    ['r\'\'m -rf /', 'quote-split rm -rf'],
    ['"rm" -fr x', 'quoted rm -fr'],
    ['\\rm -r x', 'escaped rm -r'],
    ['/bin/rm -R x', 'rm by path'],
    ['rm --force x', 'rm --force'],
    ['echo $(cat /etc/passwd)', 'command substitution'],
    ['echo `id`', 'backticks'],
    ['echo "$HOME"', 'variable in double quotes'],
    ['echo $HOME', 'variable'],
    ['eval ls', 'eval'],
    ['exec ls', 'exec'],
    ['source x.sh', 'source'],
    ['. x.sh', 'dot'],
    ['ls | xargs rm', 'xargs'],
    ['find . -exec cat {} ;', 'find -exec (braces)'],
    ['find . -exec cat \'{}\' \';\'', 'find -exec'],
    ['find . -execdir ls \';\'', 'find -execdir'],
    ['find . -delete', 'find -delete'],
    ['env X=1 ls', 'env'],
    ['X=1 ls', 'assignment'],
    ['GIT_DIR=/tmp git status', 'GIT_ assignment'],
    ['PATH=/tmp ls', 'PATH='],
    ['LD_PRELOAD=x ls', 'LD_'],
    ['DYLD_INSERT_LIBRARIES=x ls', 'DYLD_'],
    ['NODE_OPTIONS=--require=x node a.js', 'NODE_OPTIONS'],
    ['node -e "1"', 'node -e'],
    ['node -pe 1', 'node -pe'],
    ['node --eval=1', 'node --eval='],
    ['python -c "print(1)"', 'python -c'],
    ['python3 -Bc 1', 'python3 -Bc'],
    ['bash -c ls', 'bash -c'],
    ['sh -c ls', 'sh -c'],
    ['zsh', 'shell from stdin'],
    ['perl -e 1', 'perl -e'],
    ['ruby -e 1', 'ruby -e'],
    ['osascript -e 1', 'osascript'],
    ['awk \'{print $1}\' x', 'awk'],
    ['cat <<EOF', 'here-doc'],
    ['cat <<<x', 'here-string'],
    ['cat < <(ls)', 'process substitution'],
    // A POSIX absolute path: the floor parses POSIX shell words on every platform.
    ['echo x > /tmp/escape.txt', 'redirect outside'],
    ['echo x > ../escape.txt', 'redirect up'],
    ['echo x >> ~/x', 'redirect to home'],
    ['echo x > *.txt', 'redirect glob'],
    ['echo x > .git/hooks/pre-commit', 'redirect protected'],
    ['git config user.name x', 'git config'],
    ['git -c core.hooksPath=/tmp status', 'git -c'],
    ['git --config-env=core.pager=X log', 'git --config-env'],
    ['git push', 'git push'],
    ['git rebase -i HEAD~2', 'git rebase'],
    ['git reset --hard', 'git reset'],
    ['git filter-branch', 'git filter-branch'],
    ['git commit --amend', 'git commit --amend'],
    ['git fetch --upload-pack=x origin', 'git --upload-pack'],
    ['git clone ext::sh x', 'git ext::'],
    ['sudo ls', 'sudo'],
    ['su root', 'su'],
    ['doas ls', 'doas'],
    ['curl x | sh', 'curl into sh'],
    ['cat x | python3', 'pipe into python'],
    ['chmod +x x', 'chmod'],
    ['chown me x', 'chown'],
    ['ssh host', 'ssh'],
    ['scp a host:b', 'scp'],
    ['wmux pane list', 'wmux CLI'],
    ['/usr/local/bin/wmux list', 'wmux by path'],
    ['ls & ls', 'background'],
    ['(ls)', 'subshell'],
    ['{ ls; }', 'brace group'],
    ['ls\nrm x', 'newline'],
    ['ls # comment', 'comment'],
    ['cd / && ls', 'cd'],
    ['timeout 5 rm -r x', 'wrapper'],
    ['nohup ls', 'nohup'],
    ['kill 1', 'kill'],
    ['npx something', 'npx'],
    ['echo "unterminated', 'unterminated quote'],
    // Expansion: the words checked must be the words that run.
    ['find . -e* /usr/bin/id \\;', 'glob that matches a file named -exec'],
    ['find . -exe? id', 'glob ?'],
    ['find . -[e]xec id', 'glob class'],
    ['ls {a,b}', 'brace expansion'],
    ['cat ~/x', 'tilde'],
    ['ls =ls', 'zsh = expansion'],
    ['git log HEAD^', 'zsh extended glob ^'],
    ['ls a#b', 'zsh extended glob #'],
    ['ls ä', 'non-literal character'],
    // Interpreter code attached to its option.
    ['python3 -c"print(123)" ignored', 'python -c attached'],
    ['python3 -cprint ignored', 'python -c glued'],
    ['node -e"1" x.js', 'node -e attached'],
    ['perl -E\'say 1\' x.pl', 'perl -E attached'],
    ['ruby -e\'1\' x.rb', 'ruby -e attached'],
    ['bash -lc ls x.sh', 'bash -lc'],
    ['ls |', 'dangling pipe'],
  ];
  it.each(FLOOR)('refuses %s (%s)', (line) => {
    const d = decide(line, [{ argv: [line.split(' ')[0]], anyArgs: true }]);
    expect(d.ok).toBe(false);
    expect(['parse', 'floor']).toContain(d.ok ? '' : d.layer);
  });

  it('an owner rule never lifts the floor', () => {
    expect(decide('rm -rf x', [{ argv: ['rm'], anyArgs: true }])).toMatchObject({ ok: false, layer: 'floor' });
    expect(decide('python3 -c"print(123)" ignored', [{ argv: ['python3'], anyArgs: true }])).toMatchObject({ ok: false, layer: 'floor' });
    expect(decide('bash -c ls', [{ argv: ['bash', '-c', 'ls'] }])).toMatchObject({ ok: false, layer: 'floor' });
  });

  it.skipIf(!canSymlink)('a redirection through a symlink out of the folder is refused', () => {
    fs.symlinkSync(outside, path.join(botDir, 'link'));
    expect(decide('echo x > link/target.txt')).toMatchObject({ ok: false, layer: 'floor' });
    fs.symlinkSync(path.join(outside, 'target.txt'), path.join(botDir, 'file-link'));
    expect(decide('echo x > file-link')).toMatchObject({ ok: false, layer: 'floor' });
    // `link/..` is the link target's parent to the shell, not the bot folder.
    expect(decide('echo x > link/../escape.txt')).toMatchObject({ ok: false, layer: 'floor' });
  });

  it('parses quotes, escapes and descriptor copies into words', () => {
    const p = parseCommandLine('grep -n \'a b\' "c\\"d" e\\ f 2>&1 | head -5');
    expect(p.ok && p.pipelines[0].map((c) => c.argv)).toEqual([['grep', '-n', 'a b', 'c"d', 'e f'], ['head', '-5']]);
    expect(p.ok && p.pipelines[0][0].redirects).toEqual([{ op: '>&', fd: 2, target: '1' }]);
    expect(p.ok && commandFloor(p.pipelines, { botDir })).toBeNull();
  });
});

describe('the line as it runs', () => {
  it.each([
    ['ls -la', "\\command 'ls' '-la'"],
    ['cat notes.md | sort | head -5', "\\command 'cat' 'notes.md' | \\command 'sort' | \\command 'head' '-5'"],
    ['grep -n "a b" notes.md 2>&1', "\\command 'grep' '-n' 'a b' 'notes.md' 2>&1"],
    ['echo "it\'s" > out.txt && pwd', "\\command 'echo' 'it'\\''s' >'out.txt' && \\command 'pwd'"],
    ['ls 2>/dev/null; date -u', "\\command 'ls' 2>'/dev/null' ; \\command 'date' '-u'"],
  ])('%s runs as %s', (line, run) => {
    expect(decide(line)).toMatchObject({ ok: true, run });
  });

  it('an alias or function of an approved name cannot run in its place', () => {
    // `alias cat=bat` would make `cat --pager=...` run a shell; \command
    // skips aliases and functions, so `cat` is the real cat.
    const d = decide('cat notes.md');
    expect(d.ok && d.run.startsWith('\\command ')).toBe(true);
  });
});

describe('git as it runs', () => {
  const OVERRIDES = [
    '--no-pager', '--no-optional-locks',
    "'-c' 'core.fsmonitor='", "'-c' 'core.hooksPath=/dev/null'", "'-c' 'core.pager=cat'", "'-c' 'core.editor=false'",
    "'-c' 'log.showSignature=false'", "'-c' 'gpg.program=false'", "'-c' 'safe.bareRepository=explicit'",
  ];
  it.each(['git status', 'git diff', 'git log --oneline -5', 'git show HEAD', 'git branch -a'])('%s runs with no system or global config and every program off', (line) => {
    const d = decide(line);
    expect(d.ok).toBe(true);
    const run = d.ok ? d.run : '';
    expect(run.startsWith("GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_LAZY_FETCH=1 \\command 'git' ")).toBe(true);
    for (const o of OVERRIDES) expect(run, o).toContain(o);
  });

  it('a diffing subcommand gets the external diff and textconv drivers off, after its own options and before --', () => {
    expect(decide('git diff HEAD -- notes.md')).toMatchObject({ ok: true, run: expect.stringMatching(/'diff' 'HEAD' '--no-ext-diff' '--no-textconv' '--' 'notes\.md'$/) });
    expect(decide('git log --oneline')).toMatchObject({ ok: true, run: expect.stringMatching(/'log' '--oneline' '--no-ext-diff' '--no-textconv'$/) });
    expect(decide('git status')).toMatchObject({ ok: true, run: expect.not.stringMatching(/no-ext-diff/) });
    // An owner rule's git is hardened the same way.
    expect(decide('git commit -m x', [{ argv: ['git', 'commit'], anyArgs: true }])).toMatchObject({ ok: true, run: expect.stringContaining("'gpg.x509.program=false' 'commit'") });
  });

  // Bot commands are off on Windows, and its drive paths are not words the floor's charset takes.
  it.skipIf(process.platform === 'win32')('git -C names only the bot folder itself or its repository itself', () => {
    const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'botexec-repo-')));
    try {
      fs.mkdirSync(path.join(botDir, 'sub'));
      const withRepo = (line: string) => decideBotCommand(line, { botDir, repoRoot: repo, rules: [] });
      expect(withRepo(`git -C ${repo} status`)).toMatchObject({ ok: true });
      expect(withRepo(`git -C ${botDir} log`)).toMatchObject({ ok: true });
      expect(withRepo('git -C . log')).toMatchObject({ ok: true });
      // A folder inside either could be a repository the bot built itself.
      fs.mkdirSync(path.join(repo, 'src'));
      for (const line of ['git -C sub status', `git -C ${path.join(botDir, 'sub')} status`, `git -C ${path.join(repo, 'src')} status`, `git -C ${outside} status`, 'git -C /etc status', 'git -C ../ status', 'git -C sub/../.. status', `git -C ${repo}/missing status`]) {
        expect(withRepo(line), line).toMatchObject({ ok: false, layer: 'floor' });
      }
      // Without a repository only the bot folder.
      expect(decide(`git -C ${repo} status`)).toMatchObject({ ok: false, layer: 'floor' });
      // A symlink out of the folder is followed.
      fs.symlinkSync(outside, path.join(botDir, 'out-link'));
      expect(withRepo('git -C out-link status')).toMatchObject({ ok: false, layer: 'floor' });
      // Other ways to name a repository are refused outright.
      expect(decide('git --git-dir=/etc status', [{ argv: ['git'], anyArgs: true }])).toMatchObject({ ok: false, layer: 'floor' });
      expect(decide('git --work-tree=/etc status', [{ argv: ['git'], anyArgs: true }])).toMatchObject({ ok: false, layer: 'floor' });
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('the list', () => {
  it.each([
    'ls -la',
    'cat notes.md',
    'grep -rn "TODO" .',
    'rg foo',
    'find . -name "*.ts"',
    'wc -l notes.md',
    'git status',
    'git -C . log --oneline -5',
    'git diff \'HEAD~1\'',
    'git show HEAD',
    'git branch -a',
    'git log | head -20',
    'cat notes.md | sort | uniq -c | sort -rn | head',
    'echo hello > out.txt',
    'echo more >> out.txt',
    'ls 2>/dev/null',
    'ls && pwd; date',
    'date -u',
  ])('allows %s', (line) => {
    expect(decide(line)).toMatchObject({ ok: true, layer: 'allowlist', matched: 'builtin' });
  });

  it.each([
    ['make', 'not on the list'],
    ['./ls', 'a file named like a built-in'],
    ['/bin/ls', 'a built-in by path'],
    ['git checkout main', 'git write'],
    ['git branch new-feature', 'git branch create'],
    ['git branch -D old', 'git branch delete'],
    ['git diff --output=x', 'git --output'],
    ['sort -o x notes.md', 'sort -o'],
    ['sort -o/tmp/claude-1000/escape notes.md', 'sort -o attached'],
    ['sort -uo/tmp/x notes.md', 'sort -o in a cluster'],
    ['sort --output=/tmp/x notes.md', 'sort --output='],
    ['sort --out=/tmp/x notes.md', 'sort --output abbreviated'],
    ['sort -T /tmp notes.md', 'sort temp dir'],
    ['sort --temporary-directory=/tmp notes.md', 'sort --temporary-directory'],
    ['sort --compress-prog=x notes.md', 'sort compress program abbreviated'],
    ['git diff --out=/tmp/x', 'git --output abbreviated'],
    ['git log --output=/tmp/x', 'git log --output'],
    ['git diff --ext-diff', 'git --ext-diff'],
    ['file -C', 'file -C'],
    ['file --comp', 'file --compile abbreviated'],
    ['date --set=2020', 'date --set='],
    ['date -us 2020', 'date -s in a cluster'],
    ['tee x', 'tee is not on the list'],
    ['ls | tee x', 'tee is not a pipe filter'],
    ['sort --compress-program=x notes.md', 'sort compress program'],
    ['uniq notes.md out.txt', 'uniq output file'],
    ['rg --pre=x foo', 'rg --pre'],
    ['date -s 2020', 'date -s'],
    ['ls | make', 'unlisted filter'],
    ['ls | sort < notes.md', 'filter reading a file'],
    ['cp a b', 'cp'],
    ['git init', 'git init'],
    ['git commit -m x', 'git commit'],
    ['git apply p.diff', 'git apply'],
    ['tree && rg --pre=x foo', 'a refused built-in after an unlisted command'],
    ['tree | sort --compress-program=x', 'a refused filter after an unlisted command'],
  ])('refuses %s (%s)', (line) => {
    // Only a command that is not a built-in at all is `unlisted` (the
    // reviewer may take it up); a built-in its own check refuses is `floor`.
    const unlisted = ['make', './ls', '/bin/ls', 'tee x', 'ls | tee x', 'ls | make', 'cp a b'];
    expect(decide(line)).toMatchObject({ ok: false, layer: unlisted.includes(line) ? 'unlisted' : 'floor' });
  });

  it('an owner rule allows its exact words, or any arguments when it says so', () => {
    expect(decide('npm test', [{ argv: ['npm', 'test'] }])).toMatchObject({ ok: true, matched: 'rule' });
    expect(decide('npm test --watch', [{ argv: ['npm', 'test'] }])).toMatchObject({ ok: false, layer: 'unlisted' });
    expect(decide('make build', [{ argv: ['make'], anyArgs: true }])).toMatchObject({ ok: true, matched: 'rule' });
    expect(decide('npm install', [{ argv: ['npm', 'test'] }])).toMatchObject({ ok: false });
  });
});

describe('the bot folder write check', () => {
  it('allows a new or existing regular file inside the folder', () => {
    expect(checkBotFolderPath('notes.md', botDir)).toEqual({ ok: true, real: path.join(botDir, 'notes.md') });
    expect(checkBotFolderPath(path.join(botDir, 'new', 'deep', 'x.md'), botDir)).toEqual({ ok: true, real: path.join(botDir, 'new', 'deep', 'x.md') });
  });

  it.each([
    ['../escape.txt'],
    ['/etc/hosts'],
    ['.git/config'],
    ['.github/workflows/ci.yml'],
    ['package.json'],
    ['sub/Makefile'],
    ['.env'],
    ['.claude/settings.json'],
    ['.vscode/tasks.json'],
    ['.envrc'],
    ['.husky/pre-commit'],
    ['.githooks/pre-push'],
    [''],
  ])('refuses %s', (p) => {
    expect(checkBotFolderPath(p, botDir).ok).toBe(false);
  });

  it.skipIf(!canSymlink)('refuses a symlink, and a path through a symlink out of the folder', () => {
    fs.symlinkSync(path.join(outside, 'target.txt'), path.join(botDir, 'link.txt'));
    expect(checkBotFolderPath('link.txt', botDir)).toMatchObject({ ok: false });
    fs.symlinkSync(outside, path.join(botDir, 'dir-link'));
    expect(checkBotFolderPath('dir-link/new.txt', botDir)).toMatchObject({ ok: false, reason: expect.stringMatching(/outside/) });
    // A target that does not exist yet behind the escaping link is refused too.
    expect(checkBotFolderPath('dir-link/a/b/c.txt', botDir)).toMatchObject({ ok: false });
    expect(checkBotFolderPath('dir-link/../x.txt', botDir)).toMatchObject({ ok: false, reason: expect.stringMatching(/\.\./) });
    expect(checkBotFolderPath(`${botDir}/sub/../x.txt`, botDir)).toMatchObject({ ok: false });
  });
});

describe('the attended rule and the decision on each tool', () => {
  let running: WakeItem | null = null;
  const wake = (reason: WakeReason): WakeItem => ({ id: 'w', botId: 'bot-1', workspaceId: 'ws', reason, priority: 0, enqueuedAt: 1, attempts: 1, state: 'running' });
  beforeEach(() => {
    const runningWake = () => (running ? { item: running, startedAt: 1 } : null);
    setWakeTaint(new WakeTaint({ facts: () => [], handoff: () => null, taskRow: () => null, runningWake }), runningWake);
    startConversation('bot-1', { tainted: false, signedIn: false });
  });
  afterEach(() => {
    setWakeTaint(null);
    running = null;
    __resetConversationMarksForTesting();
  });

  it('only the owner\'s message or run button is attended', () => {
    running = wake({ kind: 'human', text: 'hi', source: 'desktop' });
    expect(runningWakeAttended('bot-1')).toBe(true);
    running = wake({ kind: 'manual', by: 'human' });
    expect(runningWakeAttended('bot-1')).toBe(true);
    for (const reason of [
      { kind: 'routine', routineId: 'r', dueAt: 1 },
      { kind: 'schedule', scheduleId: 's' },
      { kind: 'facts', factIds: [], trigger: { kind: 'pr.opened' } },
      { kind: 'held_fanout', heldId: 'h', heldAt: 1, titles: [], tainted: false },
      { kind: 'mention', cardId: 'c', handoffId: 'h', fromBotId: 'b' },
      { kind: 'handoff', handoffId: 'h' },
      { kind: 'intro' },
      { kind: 'guest', guestId: 'g', guestName: 'G', cardId: 'c', text: 't' },
    ] as WakeReason[]) {
      running = wake(reason);
      expect(runningWakeAttended('bot-1'), reason.kind).toBe(false);
    }
    running = null;
    expect(runningWakeAttended('bot-1')).toBe(false);
    setWakeTaint(null);
    expect(runningWakeAttended('bot-1')).toBe(false);
  });

  const ctx = (): BotExecContext => ({ botId: 'bot-1', botDir, attended: () => runningWakeAttended('bot-1'), rules: () => [] });

  it('the owner\'s own message is not attended in a conversation that took in outside text or a signed-in task\'s data, nor in none', () => {
    running = wake({ kind: 'human', text: 'save the notes', source: 'desktop' });
    expect(evaluateBotExecTool('Bash', { command: 'ls' }, ctx())).toMatchObject({ ok: true });
    markConversation('bot-1', 'signedIn');
    expect(runningWakeAttended('bot-1')).toBe(false);
    expect(evaluateBotExecTool('Bash', { command: 'ls' }, ctx())).toMatchObject({ ok: false, layer: 'attended', reason: expect.stringContaining('holds data from a signed-in task') });
    startConversation('bot-1', { tainted: true, signedIn: false });
    takeMarkRefusals('bot-1');
    expect(evaluateBotExecTool('Bash', { command: 'ls' }, ctx())).toMatchObject({ ok: false, layer: 'attended', reason: expect.stringContaining('outside text') });
    expect([...takeMarkRefusals('bot-1')]).toEqual(['tainted']);
    // Not noted for a call that is refused in any conversation.
    evaluateBotExecTool('Bash', { command: 'sudo rm -rf /' }, ctx());
    expect(takeMarkRefusals('bot-1').size).toBe(0);
    // A wake that cannot be told clean holds the signed-in mark: the refusal says so.
    startConversation('bot-1', { tainted: false, signedIn: false });
    holdSignedInForWake('bot-1');
    expect(evaluateBotExecTool('Bash', { command: 'ls' }, ctx())).toMatchObject({ ok: false, layer: 'attended', reason: expect.stringContaining('holds data from a signed-in task') });
    releaseWakeHold('bot-1');
    __resetConversationMarksForTesting();
    expect(runningWakeAttended('bot-1')).toBe(false);
  });

  it('Bash is refused unattended', () => {
    running = wake({ kind: 'routine', routineId: 'r', dueAt: 1 });
    expect(evaluateBotExecTool('Bash', { command: 'ls' }, ctx())).toMatchObject({ ok: false, layer: 'attended' });
    running = null;
    expect(evaluateBotExecTool('Bash', { command: 'ls' }, ctx())).toMatchObject({ ok: false, layer: 'attended' });
  });

  it('attended: an allowed command runs sandboxed, clamped and in the foreground', () => {
    running = wake({ kind: 'human', text: 'hi', source: 'phone' });
    const d = evaluateBotExecTool('Bash', { command: 'ls', timeout: 600_000, run_in_background: true, dangerouslyDisableSandbox: true, description: 'list' }, ctx());
    expect(d).toEqual({ ok: true, layer: 'allowlist', command: 'ls', input: { command: "\\command 'ls'", timeout: BOT_EXEC_TIMEOUT_MS, description: 'list' } });
    expect(evaluateBotExecTool('Bash', { command: 'make' }, ctx())).toMatchObject({ ok: false, layer: 'unlisted' });
  });

  it('sanitizeBashInput keeps a shorter timeout and drops a malformed one', () => {
    expect(sanitizeBashInput({ command: 'ls', timeout: 5000 })).toEqual({ command: 'ls', timeout: 5000 });
    expect(sanitizeBashInput({ command: 'ls', timeout: 'x' })).toEqual({ command: 'ls' });
  });
});

describe('an owner rule covers its command alone on its line', () => {
  const rules: BotCommandRule[] = [{ argv: ['./run.sh'] }, { argv: ['python3', 'tool.py'] }];

  it('a single command still matches, with nothing pinned', () => {
    expect(decide('./run.sh', rules)).toMatchObject({ ok: true, matched: 'rule' });
    // The file may change; the rule is the owner's grant for whatever it holds.
    fs.writeFileSync(path.join(botDir, 'run.sh'), 'echo changed\n');
    expect(decide('./run.sh', rules)).toMatchObject({ ok: true, matched: 'rule' });
    expect(JSON.stringify(rules)).not.toContain('sha256');
  });

  it.each([
    ['echo x > run.sh ; ./run.sh'],
    ['echo x > run.sh && ./run.sh'],
    ['ls || ./run.sh'],
    ['./run.sh | cat'],
    ['./run.sh > out.txt'],
    ['./run.sh 2> err.txt'],
    ['./run.sh < in.txt'],
  ])('does not match %s', (line) => {
    expect(decide(line, rules)).toMatchObject({ ok: false });
    expect(decide(line, rules)).not.toMatchObject({ layer: 'allowlist' });
  });

  it('a rule never covers a line with a redirect, input included', () => {
    fs.writeFileSync(path.join(botDir, 'q.sql'), '.shell id\n');
    const sqlite: BotCommandRule[] = [{ argv: ['sqlite3', 'notes.db'] }];
    expect(decide('sqlite3 notes.db', sqlite)).toMatchObject({ ok: true, matched: 'rule' });
    expect(decide('sqlite3 notes.db < q.sql', sqlite)).toMatchObject({ ok: false, layer: 'script', reason: expect.stringContaining('alone on its line, with no other command and no redirect') });
  });

  it('runs python from a rule isolated (-I)', () => {
    expect(decide('python3 tool.py', rules)).toMatchObject({ ok: true, matched: 'rule', run: "\\command 'python3' '-I' 'tool.py'" });
  });
});

describe('the owner\'s command rules file', () => {
  it('is empty when missing, versioned when written, and refuses malformed rules', async () => {
    const file = botCommandRulesPath(botDir);
    const store = new BotCommandRulesStore(file);
    expect(store.rulesFor('bot-1')).toEqual([]);
    await store.setRules('bot-1', [{ argv: ['npm', 'test'] }, { argv: ['make'], anyArgs: true }]);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(raw.version).toBe(BOT_COMMAND_RULES_VERSION);
    expect(new BotCommandRulesStore(file).rulesFor('bot-1')).toEqual([{ argv: ['npm', 'test'] }, { argv: ['make'], anyArgs: true }]);
    await expect(store.setRules('bot-1', [{ argv: [] }])).rejects.toThrow(/names no command/);
    await expect(store.setRules('bot-1', [{ argv: ['a\nb'] }])).rejects.toThrow(/multi-line word/);
  });

  it.each([
    [{ argv: ['python3'], anyArgs: true }],
    [{ argv: ['python3'] }],
    [{ argv: ['/usr/bin/python3', '-u'] }],
    [{ argv: ['bash', 'x.sh'], anyArgs: true }],
    [{ argv: ['python3', '-m', 'mod'] }],
    [{ argv: ['python3', '-W', 'x', 'a.py'] }],
    [{ argv: ['bash', '-o', 'posix', 'x.sh'] }],
    [{ argv: ['node', '-r', './a.js', 'b.js'] }],
    [{ argv: ['python3', 'a.py', 'arg'] }],
    [{ argv: ['node'], anyArgs: true }],
  ])('a shell or interpreter rule must name its script and take nothing else: %j', async (rule) => {
    const store = new BotCommandRulesStore(botCommandRulesPath(botDir));
    await expect(store.setRules('bot-1', [rule])).rejects.toThrow(/must name the script it runs/);
  });

  it.each([
    [{ argv: ['rg', '--pre=x', 'foo'] }, 'rg'],
    [{ argv: ['git', 'commit'], anyArgs: true }, 'git'],
    [{ argv: ['/usr/bin/sort', '-o', 'out'] }, 'sort'],
    [{ argv: ['find'], anyArgs: true }, 'find'],
  ])('no rule names a built-in command, whose blocked options stay blocked: %j', async (rule, name) => {
    const file = botCommandRulesPath(botDir);
    const store = new BotCommandRulesStore(file);
    await expect(store.setRules('bot-1', [rule])).rejects.toThrow(`${name} is a built-in command; its blocked options stay blocked`);
    expect(store.rulesFor('bot-1')).toEqual([]);
    // One already in the file is dropped when it loads.
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: BOT_COMMAND_RULES_VERSION, bots: { 'bot-1': [rule, { argv: ['make'] }] } }));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(new BotCommandRulesStore(file).rulesFor('bot-1')).toEqual([{ argv: ['make'] }]);
    vi.restoreAllMocks();
  });

  it('an interpreter rule naming its script is kept; an unsafe one in the file is dropped on load', async () => {
    const file = botCommandRulesPath(botDir);
    const store = new BotCommandRulesStore(file);
    await store.setRules('bot-1', [{ argv: ['python3', 'tool.py'] }, { argv: ['./run.sh'] }]);
    expect(store.rulesFor('bot-1')).toEqual([{ argv: ['python3', 'tool.py'] }, { argv: ['./run.sh'] }]);
    // Nothing is pinned: a stored hash is no part of a rule.
    await store.setRules('bot-1', [{ argv: ['./run.sh'], sha256: 'a'.repeat(64) } as BotCommandRule]);
    expect(store.rulesFor('bot-1')).toEqual([{ argv: ['./run.sh'] }]);
    fs.writeFileSync(file, JSON.stringify({ version: BOT_COMMAND_RULES_VERSION, bots: { 'bot-1': [{ argv: ['python3'], anyArgs: true }, { argv: ['make'] }] } }));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(new BotCommandRulesStore(file).rulesFor('bot-1')).toEqual([{ argv: ['make'] }]);
    vi.restoreAllMocks();
  });

  it('a removed bot\'s rules and switch are forgotten', async () => {
    const file = botCommandRulesPath(botDir);
    const store = new BotCommandRulesStore(file);
    await store.setRules('bot-1', [{ argv: ['make'] }]);
    await store.setCommandsEnabled('bot-1', false);
    await store.setRules('bot-2', [{ argv: ['make'] }]);
    await store.forgetBot('bot-1');
    const again = new BotCommandRulesStore(file);
    expect(again.rulesFor('bot-1')).toEqual([]);
    expect(again.commandsEnabled('bot-1')).toBe(true);
    expect(again.rulesFor('bot-2')).toEqual([{ argv: ['make'] }]);
  });

  it('a file of another version gives no rules and is never overwritten', async () => {
    const file = botCommandRulesPath(botDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 99, bots: { 'bot-1': [{ argv: ['rm'] }] } }));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new BotCommandRulesStore(file);
    expect(store.rulesFor('bot-1')).toEqual([]);
    await expect(store.setRules('bot-1', [{ argv: ['ls'] }])).rejects.toThrow(/another version/);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).version).toBe(99);
    vi.restoreAllMocks();
  });

  it('no RPC method can write it (the owner path is main-side only)', () => {
    expect(ALL_RPC_METHODS.filter((m) => /command.?rule|bot.?command/i.test(m))).toEqual([]);
  });
});

describe('the sandbox settings', () => {
  it('writes only in the bot folder, reads nothing secret, no network, and unsets the session env', () => {
    const home = '/Users/someone';
    const wmuxDir = path.join(home, '.wmux');
    const bot = path.join(wmuxDir, 'factory', 'bots', 'bot-1');
    const work = path.join(home, 'wmux', 'bots', 'Desk');
    const s = botSandboxSettings({
      botDir: work,
      hiddenDir: bot,
      wmuxDir,
      home,
      platform: 'darwin',
      env: { PATH: '/usr/bin', HOME: home, LANG: 'en_US.UTF-8', LC_ALL: 'C', ANTHROPIC_API_KEY: 'sk-ant-x', WMUX_AUTH_TOKEN: 't', GH_TOKEN: 'g', CLAUDE_CONFIG_DIR: path.join(wmuxDir, 'factory', 'claude-api-config'), FOO: 'bar' },
      accountConfigDirs: ['/Users/someone/claude-work'],
    }) as Record<string, unknown> & {
      filesystem: { allowWrite: string[]; denyRead: string[]; allowRead: string[] };
      network: Record<string, unknown>;
      credentials: { envVars: Array<{ name: string; mode: string }> };
    };
    expect(s).toMatchObject({ enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false });
    expect(s.filesystem.allowWrite).toEqual([work]);
    expect(s.filesystem.denyRead).toEqual(expect.arrayContaining([
      wmuxDir, path.join(home, '.claude'), path.join(home, '.ssh'), path.join(home, '.aws'), path.join(home, '.config', 'gh'),
      path.join(home, 'Library', 'Keychains'), '/Users/someone/claude-work', path.join(wmuxDir, 'factory', 'claude-api-config'),
    ]));
    expect(s.filesystem.allowRead).toEqual([work]);
    expect(s.filesystem.denyRead).toContain(bot);
    expect(s.filesystem.denyRead).toContain(path.join(wmuxDir, 'factory', 'claude-api-config', 'shell-snapshots'));
    // Every domain is denied by the proxy itself, never asked of the session.
    expect(s.network).toMatchObject({ allowedDomains: [], deniedDomains: ['*'], allowAllUnixSockets: false, allowLocalBinding: false });
    const unset = s.credentials.envVars;
    expect(unset.every((e) => e.mode === 'deny')).toBe(true);
    const names = unset.map((e) => e.name);
    expect(names).toEqual(expect.arrayContaining(['ANTHROPIC_API_KEY', 'WMUX_AUTH_TOKEN', 'GH_TOKEN', 'CLAUDE_CONFIG_DIR', 'FOO', 'CLAUDE_CODE_OAUTH_TOKEN']));
    expect(names).toEqual(expect.not.arrayContaining(['PATH', 'HOME', 'LANG', 'LC_ALL']));
  });

  it('always unsets the credential names even when the session lacks them', () => {
    expect(botExecUnsetEnv({ PATH: '/bin' })).toEqual(expect.arrayContaining(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'WMUX_AUTH_TOKEN']));
  });
});

describe('the bot\'s hidden folder', () => {
  it('its research tasks\' old place is not read; in the work folder that name is the owner\'s', () => {
    fs.mkdirSync(path.join(botDir, 'research', 'batch-1'), { recursive: true });
    fs.writeFileSync(path.join(botDir, 'research', 'batch-1', 'mail.md'), 'x');
    fs.symlinkSync(path.join(botDir, 'research'), path.join(botDir, 'to-research'));
    for (const p of ['research/batch-1/mail.md', './research/new.md', 'Research/batch-1/mail.md', 'to-research/batch-1/mail.md']) {
      expect(checkBotFolderPath(p, botDir, undefined, { hidden: true }), p).toMatchObject({ ok: false, reason: expect.stringContaining('research task') });
    }
    expect(checkBotFolderPath('notes.md', botDir, undefined, { hidden: true }).ok).toBe(true);
    expect(checkBotFolderPath('research/batch-1/mail.md', botDir).ok).toBe(true);
  });
});

describe('file names that mean another file', () => {
  it('a hard link is refused, and on Windows a stream, a trailing dot or space, a device', () => {
    fs.linkSync(path.join(outside, 'target.txt'), path.join(botDir, 'hard.txt'));
    expect(checkBotFolderPath('hard.txt', botDir)).toMatchObject({ ok: false, reason: 'it is a hard link' });
    const win = { platform: 'win32' as const, realpath: (p: string) => fs.realpathSync.native(p), lstat: (p: string) => fs.lstatSync(p, { throwIfNoEntry: false }) ?? null };
    for (const p of ['notes.md:x', 'notes.md::$DATA', 'notes.md.', 'notes.md ', 'sub./a.md', 'nul', 'con.md']) {
      expect(checkBotFolderPath(p, botDir, win), p).toMatchObject({ ok: false, reason: expect.stringContaining('Windows') });
    }
    expect(checkBotFolderPath('notes.md', botDir, win).ok).toBe(true);
  });
});

describe('home is denied by default', () => {
  it('denies all of home, re-opens only the bot folder and the shell snapshots, and names every wmux instance', () => {
    const home = '/home/someone';
    const listing: Record<string, string[]> = {
      [home]: ['.wmux', '.wmux-dev', '.wmux-dev-auth-token', '.wmux-auth-token', '.pypirc', 'projects'],
      [path.join(home, '.config')]: ['wmux', 'wmux-dev', 'other'],
      [path.join(home, '.local', 'share')]: ['wmux'],
    };
    const bot = path.join(home, '.wmux', 'factory', 'bots', 'bot-1');
    const work = path.join(home, 'wmux', 'bots', 'Desk');
    const s = botSandboxSettings({
      botDir: work,
      hiddenDir: bot,
      wmuxDir: path.join(home, '.wmux'),
      home,
      platform: 'linux',
      env: { PATH: '/usr/bin' },
      listDir: (d) => listing[d] ?? [],
    }) as { filesystem: { denyRead: string[]; allowRead: string[]; allowWrite: string[] } };
    expect(s.filesystem.denyRead[0]).toBe(home);
    expect(s.filesystem.denyRead).toEqual(expect.arrayContaining([
      path.join(home, '.wmux-dev'),
      path.join(home, '.wmux-dev-auth-token'),
      path.join(home, '.wmux-auth-token'),
      path.join(home, '.config', 'wmux'),
      path.join(home, '.config', 'wmux-dev'),
      path.join(home, '.local', 'share', 'wmux'),
    ]));
    expect(s.filesystem.denyRead).not.toContain(path.join(home, '.config', 'other'));
    // `.pypirc` and `projects` sit under the denied home: no list needed.
    // Claude's shell snapshots (every session's) stay denied too.
    expect(s.filesystem.allowRead).toEqual([work]);
    expect(s.filesystem.denyRead).toContain(bot);
    expect(s.filesystem.denyRead).toContain(path.join(home, '.claude', 'shell-snapshots'));
    expect(s.filesystem.allowWrite).toEqual([work]);
    // System folders are never denied.
    for (const sys of ['/usr', '/bin', '/opt/homebrew', '/etc']) expect(s.filesystem.denyRead.some((p) => sys === p || sys.startsWith(`${p}/`))).toBe(false);
  });

  it('on macOS the app\'s Application Support folders are named too', () => {
    const home = '/Users/someone';
    const s = botSandboxSettings({
      botDir: path.join(home, 'wmux', 'bots', 'B'),
      wmuxDir: path.join(home, '.wmux'),
      home,
      platform: 'darwin',
      env: {},
      listDir: (d) => (d === path.join(home, 'Library', 'Application Support') ? ['wmux', 'Other'] : []),
    }) as { filesystem: { denyRead: string[] } };
    expect(s.filesystem.denyRead).toEqual(expect.arrayContaining([home, path.join(home, 'Library', 'Application Support', 'wmux')]));
    expect(s.filesystem.denyRead).not.toContain(path.join(home, 'Library', 'Application Support', 'Other'));
  });
});

describe('other drives', () => {
  afterEach(() => vi.restoreAllMocks());
  const home = '/Users/someone';
  const rules = (work: string, repoRoot?: string) => (botSandboxSettings({ botDir: work, wmuxDir: path.join(home, '.wmux'), home, platform: 'darwin', env: {}, listDir: () => [], ...(repoRoot ? { repoRoot } : {}) }) as { filesystem: { denyRead: string[]; allowRead: string[]; allowWrite: string[] } }).filesystem;

  it.skipIf(process.platform === 'win32')('are not read, but for the work folder and the repository there', () => {
    vi.spyOn(fs.realpathSync, 'native').mockImplementation(((p: string) => (p === '/Volumes/Macintosh HD/Users/someone/proj' ? '/Users/someone/proj' : p === '/Users/someone/link' ? '/Volumes/Disk/real' : p)) as typeof fs.realpathSync.native);
    const work = '/Users/someone/wmux/bots/Desk';
    expect(rules(work).denyRead).toEqual(expect.arrayContaining(['/Volumes', '/mnt', '/media', '/run/media']));
    expect(rules('/Volumes/Disk/wmux-bots/Desk').allowRead).toEqual(['/Volumes/Disk/wmux-bots/Desk']);
    // A repository is read there, not written; by its real path.
    expect(rules(work, '/Volumes/Disk/repo')).toMatchObject({ allowRead: [work, '/Volumes/Disk/repo'], allowWrite: [work] });
    expect(rules(work, '/Users/someone/link').allowRead).toEqual([work, '/Volumes/Disk/real']);
    // One under the home folder stays closed to commands, whatever its spelling, and so does a whole mount root.
    for (const repo of ['/Users/someone/proj', '/Volumes/Macintosh HD/Users/someone/proj', '/Volumes', '/opt/proj']) expect(rules(work, repo).allowRead, repo).toEqual([work]);
  });

  it('are no part of the list the workers\' fences use', () => {
    const list = botSandboxDenyRead({ botDir: '/w', wmuxDir: path.join(home, '.wmux'), home, platform: 'darwin', env: {}, listDir: () => [] });
    for (const d of ['/Volumes', '/mnt', '/media', '/run/media']) expect(list).not.toContain(d);
  });
});

describe('the capability check', () => {
  beforeEach(() => __clearBotExecSupportCacheForTesting());
  const version = (v: string) => async () => ({ ok: true as const, version: v });

  it('runs on macOS with sandbox-exec and a new enough claude', async () => {
    expect(await probeBotExecSupport('/c', { platform: 'darwin', isFile: () => true, version: version('2.1.305 (Claude Code)') })).toEqual({ ok: true, version: '2.1.305 (Claude Code)' });
    expect(await probeBotExecSupport('/c', { platform: 'darwin', isFile: () => true, version: version('2.1.246 (Claude Code)') })).toMatchObject({ ok: true });
    // Older ones reopen denied folders through the owner's own settings.
    expect(await probeBotExecSupport('/c', { platform: 'darwin', isFile: () => true, version: version('2.1.245 (Claude Code)') })).toMatchObject({ ok: false });
    expect(await probeBotExecSupport('/c', { platform: 'darwin', isFile: () => true, version: version('2.1.206 (Claude Code)') })).toMatchObject({ ok: false });
  });

  it('is off on Windows, without the sandbox tools, on an older claude, or with no claude', async () => {
    expect(await probeBotExecSupport('/c', { platform: 'win32', version: version('9.9.9') })).toMatchObject({ ok: false });
    expect(await probeBotExecSupport('/c', { platform: 'darwin', isFile: () => false, version: version('2.1.305') })).toMatchObject({ ok: false });
    expect(await probeBotExecSupport('/c', { platform: 'linux', onPath: (c) => c === 'bwrap', version: version('2.1.305') })).toMatchObject({ ok: false, reason: expect.stringMatching(/socat/) });
    expect(await probeBotExecSupport('/old', { platform: 'darwin', isFile: () => true, version: version('2.1.205 (Claude Code)') })).toMatchObject({ ok: false, reason: expect.stringMatching(/older than 2\.1\.246/) });
    expect(await probeBotExecSupport('/c', { platform: 'darwin', isFile: () => true, version: async () => ({ ok: false as const, detail: 'boom' }) })).toMatchObject({ ok: false });
    expect(await probeBotExecSupport(null, { platform: 'darwin', isFile: () => true })).toMatchObject({ ok: false });
  });

  it('a claude that did not start with the sandbox is off until its version changes', async () => {
    const deps = { platform: 'darwin' as const, isFile: () => true, version: version('2.1.305 (Claude Code)') };
    expect(await probeBotExecSupport('/c', deps)).toMatchObject({ ok: true });
    markBotExecFailed('/c', '2.1.305 (Claude Code)');
    expect(await probeBotExecSupport('/c', deps)).toMatchObject({ ok: false, reason: expect.stringMatching(/did not start/) });
    expect(await probeBotExecSupport('/c', { ...deps, version: version('2.1.306 (Claude Code)') })).toMatchObject({ ok: true });
  });
});
