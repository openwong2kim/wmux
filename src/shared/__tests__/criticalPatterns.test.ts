import { describe, it, expect } from 'vitest';
import { CRITICAL_PATTERNS, hasCriticalRisk, hasCriticalRiskIn, hasElevatedRisk, matchesCriticalPattern } from '../criticalPatterns';

describe('hasCriticalRisk', () => {
  it('matches the destructive actions the PTY scanner already knows', () => {
    expect(hasCriticalRisk('sudo rm -rf /var/tmp/build')).toBe(true);
    expect(hasCriticalRisk('git push --force origin main')).toBe(true);
    expect(hasCriticalRisk('DROP TABLE sessions;')).toBe(true);
    expect(hasCriticalRisk('terraform destroy -auto-approve')).toBe(true);
  });

  it('scans every argument, so a danger can live in an option label', () => {
    expect(hasCriticalRisk('How should I clean up?', 'Leave it', 'rm -rf node_modules/')).toBe(true);
  });

  it('ignores the softer review tier — this answers one yes/no question', () => {
    // `kubectl delete` and `DELETE FROM` are riskLevel 'review', not 'critical'.
    expect(hasCriticalRisk('kubectl delete pod web-1')).toBe(false);
    expect(hasCriticalRisk('DELETE FROM users WHERE id = 1')).toBe(false);
  });

  it('is quiet on ordinary text and on nothing at all', () => {
    expect(hasCriticalRisk('Which approach should I take?')).toBe(false);
    expect(hasCriticalRisk(undefined, null, '')).toBe(false);
  });

  it('carries no `g` flag, so repeated calls cannot desync on lastIndex', () => {
    expect(CRITICAL_PATTERNS.every((p) => !p.regex?.global)).toBe(true);
    expect(hasCriticalRisk('npm publish')).toBe(true);
    expect(hasCriticalRisk('npm publish')).toBe(true);
  });
});

describe('hasElevatedRisk — the lock-screen question', () => {
  it('counts the review tier, which hasCriticalRisk deliberately does not', () => {
    for (const text of ['DELETE FROM users', 'kubectl delete pod api-7']) {
      expect(hasCriticalRisk(text)).toBe(false);
      expect(hasElevatedRisk(text)).toBe(true);
    }
  });

  it('still counts the critical tier', () => {
    expect(hasElevatedRisk('rm -rf ./build')).toBe(true);
    expect(hasElevatedRisk('terraform destroy')).toBe(true);
  });

  it('says no to ordinary text, and to nothing at all', () => {
    expect(hasElevatedRisk('write src/a.ts')).toBe(false);
    expect(hasElevatedRisk(undefined, null, '')).toBe(false);
  });

  it('scans every argument, not only the first', () => {
    expect(hasElevatedRisk('Proceed?', 'yes', 'DROP TABLE users')).toBe(true);
  });
});

describe('Windows tree deletes (#1939)', () => {
  it('flags Remove-Item -Recurse, in full, abbreviated, or by alias, with or without -Force', () => {
    for (const cmd of [
      'Remove-Item -Recurse -Force C:\\work\\build',
      'Remove-Item -Path .\\dist -Force -Recurse',
      'Remove-Item -Recurse .\\build',
      'remove-item .\\out -recurse',
      'ri -r .\\tmp',
      'rmdir build -Recurse',
      'rd -re .\\cache',
      'del -Recurse .\\logs',
      'erase -Recurse -Force .\\logs',
      'Remove-Item -Recurse:$true .\\x',
      'Get-ChildItem .\\a | Remove-Item -Recurse -Force',
      'if (Test-Path x) { Remove-Item x -Recurse -Force }',
      'Remove-Item .\\big `\n  -Recurse `\n  -Force',
      // `rm` needs a PowerShell -Force too.
      'rm -r -fo node_modules',
      'rm -Recurse -Force .\\dist',
    ]) {
      expect(hasCriticalRisk(cmd), cmd).toBe(true);
    }
  });

  it("flags cmd's rd /s and del /s, wherever the switch sits, in any case", () => {
    for (const cmd of [
      'cmd /c rd /s /q build',
      'cmd /c rd /q /s build',
      'RMDIR /S/Q C:\\x',
      'rmdir build /s /q',
      'del /s /q *.*',
      'erase /q /s *.tmp',
    ]) {
      expect(hasCriticalRisk(cmd), cmd).toBe(true);
    }
  });

  it('leaves non-recursive deletes and lookalikes alone', () => {
    for (const cmd of [
      'Remove-Item -Force .\\a.txt',
      'Get-ChildItem -Recurse -Force',
      // `rm -r` without -f stays unflagged, as on Unix.
      'rm -r build',
      'rm -r .\\build',
      // The flag belongs to another statement or pipeline segment.
      'Remove-Item a.txt; Get-ChildItem -Recurse -Force',
      'rm .\\a.txt && Get-ChildItem -Recurse -Force',
      'Get-ChildItem -Recurse -Force | Select-Object Name',
      // The verb is part of another word or flag.
      'Remove-ItemProperty -Path HKCU:\\x -Name y -Recurse',
      'docker run --rm -it image -r -format json',
      'Set-Content -Path a.txt -Value key-test',
      // A `/s` glued to a word is not a switch.
      'la velocidad del cohete es 3 km/s',
      'rd C:\\tools /q',
      'del /q a.txt',
    ]) {
      expect(hasCriticalRisk(cmd), cmd).toBe(false);
    }
  });

  it('stays linear on a long line full of verb-like words', () => {
    // 100 KB: one pass over the text; a lookahead from every `del` to the end
    // of the line would take seconds.
    for (const text of ['del '.repeat(25_000), 'rd '.repeat(25_000) + '/q', '('.repeat(100_000)]) {
      const started = Date.now();
      expect(hasCriticalRisk(text)).toBe(false);
      expect(Date.now() - started).toBeLessThan(1_000);
    }
  });

  it('finds -Recurse however far past the verb it is: a long path does not hide it', () => {
    const paths = Array.from({ length: 4 }, (_, i) => `'C:\\Users\\me\\AppData\\Local\\Temp\\build-cache-${i}\\${'x'.repeat(50)}'`);
    const cmd = `Remove-Item -Path ${paths.join(',')} -Recurse -Force`;
    expect(cmd.indexOf('-Recurse')).toBeGreaterThan(260);
    expect(hasCriticalRisk(cmd)).toBe(true);
  });

  it('accepts the en dash, em dash and horizontal bar PowerShell takes as parameter prefixes', () => {
    for (const dash of ['\u2013', '\u2014', '\u2015']) {
      expect(hasCriticalRisk(`Remove-Item ${dash}Recurse C:\\x`), dash).toBe(true);
      expect(hasCriticalRisk(`rm ${dash}r ${dash}fo C:\\x`), dash).toBe(true);
    }
  });

  it("flags cmd's switch glued to the verb", () => {
    for (const cmd of ['cmd /c rd/s/q build', 'rd/s build', 'del/s/q *.bak', 'RMDIR/Q/S x']) {
      expect(hasCriticalRisk(cmd), cmd).toBe(true);
    }
  });

  it('reads the command line of cmd /c and powershell -Command, quoted or not', () => {
    for (const cmd of [
      'cmd /c "rd /s /q build"',
      'cmd.exe /C "if exist build rd /s /q build"',
      'powershell -Command "Remove-Item .\\dist -Recurse -Force"',
      "pwsh -c 'ri .\\tmp -r'",
      // Inside PowerShell, `rm -r` is Remove-Item -Recurse.
      'powershell -NoProfile -Command "rm -r .\\dist"',
    ]) {
      expect(hasCriticalRisk(cmd), cmd).toBe(true);
    }
    expect(hasCriticalRisk('cmd /c "dir /s"')).toBe(false);
  });

  it('finds the delete inside brackets, but not a -Recurse that belongs to a nested command', () => {
    expect(hasCriticalRisk('Get-ChildItem | ForEach-Object { ri $_.FullName -r }')).toBe(true);
    expect(hasCriticalRisk('Remove-Item (Join-Path $root dist) -Recurse')).toBe(true);
    expect(hasCriticalRisk('Remove-Item (Get-ChildItem -Recurse -Filter *.tmp)')).toBe(false);
  });

  it('is not fooled by a separator inside quotes', () => {
    expect(hasCriticalRisk("Remove-Item 'a;b' -Recurse")).toBe(true);
    expect(hasCriticalRisk("Write-Output 'del x; ri y -r'")).toBe(false);
  });

  it('only flags a PowerShell delete in command position, so prose is not a tree delete', () => {
    for (const line of [
      'Uso del comando: grep -r foo .',
      'Elimina las entradas del cache con rsync -r --delete',
      'Run rd later; make -r is fine',
      'Please remove-item this from the list -r',
    ]) {
      expect(hasCriticalRisk(line), line).toBe(false);
    }
  });

  it('treats `rm -r` as a tree delete when the caller knows the text is PowerShell', () => {
    expect(hasCriticalRiskIn('powershell', 'rm -r .\\src')).toBe(true);
    expect(hasCriticalRiskIn('powershell', 'rm .\\a.txt')).toBe(false);
    expect(hasCriticalRiskIn('any', 'rm -r .\\src')).toBe(false);
    expect(hasCriticalRisk('rm -r .\\src')).toBe(false);
  });
});

describe('git push -f, git branch -D, git clean and writes to a disk', () => {
  it('count as destructive', () => {
    for (const cmd of [
      'git push -f', 'git push origin main -f', 'git push -u origin HEAD -f && echo ok', 'cd app && git push origin main -f', 'git push origin main 2>&1 -f',
      'git branch -D old', 'git  branch -D a b',
      'git clean -f', 'git clean -fd', 'git clean -fdx', 'git clean -xfd', 'git clean -d -x -f', 'git clean --force', 'git clean -d --force src/', 'git clean -fde "*.log"',
      'mkfs /dev/sdb1', 'sudo mkfs.ext4 -F /dev/sdb1', 'mkfs.btrfs "$DISK"', "mkfs.vfat '/dev/sdc'",
      'dd if=image.iso of=/dev/sdb bs=4M', 'dd of=/dev/rdisk2 if=image.iso', 'sudo dd if=/dev/zero of="/dev/nvme0n1"',
      'cat image.img > /dev/sda', 'echo x >/dev/disk2', 'zcat a.gz >| /dev/mmcblk0', "printf x >> '/dev/vda'",
    ]) {
      expect(hasCriticalRisk(cmd), cmd).toBe(true);
    }
  });

  it('leave the harmless neighbours alone', () => {
    for (const cmd of [
      // The flag belongs to another command.
      'git push origin main; tail -f log', 'git push origin main && tail -f log', 'git push origin main | grep -f words', 'git push origin main\ntail -f log', 'git push origin main & tail -f log',
      'git push origin feature-f', 'git push origin main',
      'git branch -d old', 'git branch --list', 'git branch -Dx',
      'git clean -d', 'git clean -n', 'git clean -nfd', 'git clean -fdn', 'git clean -xfd --dry-run', 'git clean -n -f', 'git clean -d; tail -f log', 'git clean -e foo', 'git clean -xd src/a-f',
      'man mkfs', 'mkfs - build a Linux filesystem', 'mkfs.ext4 disk.img', 'which mkfs.ext4',
      'dd if=a.img of=b.img', 'dd if=/dev/sda of=backup.img', 'dd if=/dev/zero of=/dev/null count=1', 'dd if=x of=/dev/shm/x', 'dd if=a of=b; ls of=/dev/sda',
      'echo x > /dev/null', 'make 2>/dev/null', 'lrwxrwxrwx 1 root root 4 root -> /dev/sda1', 'cat /dev/sda', 'ls > dev/sda',
    ]) {
      expect(hasCriticalRisk(cmd), cmd).toBe(false);
    }
  });
});

describe('deletes in cloud storage, and a grouped -f of git push', () => {
  it('count as destructive', () => {
    for (const cmd of [
      'aws s3 sync build/ s3://shop-releases/ --delete', 'aws s3 sync --delete . s3://b', 'aws --profile prod --region=eu-west-1 s3 sync a s3://b --delete', 'aws s3 sync a s3://b \\\n  --exclude "*.map" \\\r\n  --delete',
      'aws s3 rm s3://b/old --recursive', 'aws s3 rm --recursive s3://b', 'aws s3 rm s3://b --recursive # not a --dryrun',
      'gsutil -m rm -r gs://b/old', 'gsutil rm -rf gs://b', 'gsutil -m rm -af -R gs://b', 'gsutil -o "a=b" -m rm -r gs://b', 'cd x && gsutil rm gs://b/** -r',
      'rclone sync ./build r:site', 'rclone delete r:old', 'rclone purge "r:old"', 'rclone --config x.conf -v sync /a /b', 'rclone purge $REMOTE', 'rclone purge r:old --dry-run=false', 'rclone purge r:old # --dry-run',
      'git push -uf origin main', 'git push origin main -fu', 'git push -qfu', 'git clean -fdx # no -n',
    ]) {
      expect(hasCriticalRisk(cmd), cmd).toBe(true);
    }
  });

  it('leave the harmless neighbours alone', () => {
    for (const cmd of [
      'aws s3 sync build/ s3://b', 'aws s3 sync a s3://b --delete --dryrun', 'aws s3 cp a s3://b --recursive', 'aws s3 rm s3://b/one.txt', 'aws s3 ls s3://b --recursive', 'aws s3 sync a s3://b; git branch --delete x', 'aws s3 rm s3://b/a && ls --recursive', 'aws s3 sync a s3://b --delete-marker', 'aws s3 rm s3://b --recursive --dryrun',
      'gsutil rm gs://b/one', 'gsutil cp -r a gs://b', 'gsutil ls -r gs://b', 'gsutil rm gs://b/one | grep -r x',
      'rclone copy a r:b', 'rclone ls r:b', 'rclone sync a r:b --dry-run', 'rclone sync a r:b -n', 'rclone purge r:b -vn', 'rclone deletefile r:a', 'rclone sync makes two places the same', 'rclone bisync a r:b', 'rclone sync --help',
      'git push -u origin main', 'git push -of origin main', 'git push -uq origin main', 'git push -u origin x-uf',
    ]) {
      expect(hasCriticalRisk(cmd), cmd).toBe(false);
    }
  });
});

describe('the rows that look for flags later on the line', () => {
  const COMMAND_END = '(?:[;|\\u2028\\u2029]|(?<!\\\\\\r?)[\\n\\r]|(?<!>)&(?!>))';
  // Each row as one regex: the same matches are the contract.
  const AS_REGEX: Record<string, RegExp> = {
    'git push --force': /git\s+push\s+(?:.*--force|-f)\b/i,
    // Up to where the command ends: a separator or a line end, not the `&` of `2>&1`.
    'git push -f': new RegExp('git(?:(?!END)\\s)+push(?=\\s)(?:(?!END)[^])*(?!END)\\s-[dnquv46]*f[dnquv46]*\\b'.replaceAll('END', COMMAND_END), 'i'),
    'git clean -f': new RegExp('git(?:(?!END)\\s)+clean(?=\\s)(?:(?!END)[^])*(?!END)\\s(?:-[a-dg-z]*f|--force\\b)'.replaceAll('END', COMMAND_END), 'i'),
    'rm -rf': /\brm\s+(?:.*-r.*-f|-f.*-r|-rf|-fr)\s+/i,
  };
  const rows = Object.entries(AS_REGEX).map(([label, regex]) => {
    const row = CRITICAL_PATTERNS.find((p) => p.label === label);
    if (!row) throw new Error(`no row ${label}`);
    return { label, regex, row };
  });
  /** Texts one row and its regex judge differently, and how many texts matched at all. */
  const compare = (texts: Iterable<string>) => {
    const different: string[] = [];
    const matched: Record<string, number> = {};
    for (const text of texts) {
      for (const { label, regex, row } of rows) {
        const want = regex.test(text);
        if (want) matched[label] = (matched[label] ?? 0) + 1;
        if (matchesCriticalPattern(row, text) !== want) different.push(`${label}: ${JSON.stringify(text)}`);
      }
    }
    return { different: different.slice(0, 10), matched };
  };
  /** Every sequence of up to `length` parts, after `prefix`. */
  function* sequences(prefix: string, parts: string[], length: number): Generator<string> {
    yield prefix;
    if (length > 0) for (const part of parts) yield* sequences(prefix + part, parts, length - 1);
  }

  it('match what the regex matched, for every short text of the parts that matter', () => {
    const rm = compare(sequences('rm', [' ', '\n', '-r', '-f', '-rf', '-fr', 'rm', 'x'], 6));
    expect(rm.different).toEqual([]);
    expect(rm.matched['rm -rf']).toBeGreaterThan(1_000);
    for (const [verb, label] of [['push', 'git push --force'], ['clean', 'git clean -f']]) {
      const git = compare(sequences(`git ${verb}`, [' ', '\n', '-f', '--force', `git ${verb}`, ';'], 6));
      expect(git.different).toEqual([]);
      expect(git.matched[label]).toBeGreaterThan(1_000);
    }
  }, 60_000);

  it('match what the regex matched, for long mixed texts', () => {
    const parts = ['rm ', 'RM\t', 'arm ', 'git push ', 'Git  clean ', 'rm', 'git', 'push', 'clean', '-r', '-R', '-f', '-F', '-rf', '-fr', '-uf', '-fu', '-of', '\\', '--force', '--forced', '--force-with-lease',
      '-', 'r', 'f', 'x', '_', 'é', ' ', ' ', ' ', ' ', '\t', '\u00a0', '\n', '\r', '\r\n', '\u2028', '\u2029', ';', '&', '|', '>&1', '"', '/'];
    // A fixed sequence, so a failure repeats.
    let seed = 20_270_101;
    const next = (below: number) => { seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0; return (seed >>> 8) % below; };
    const texts = Array.from({ length: 100_000 }, () => Array.from({ length: 4 + next(24) }, () => parts[next(parts.length)]).join(''));
    const { different, matched } = compare(texts);
    expect(different).toEqual([]);
    for (const { label } of rows) expect(matched[label], label).toBeGreaterThan(100);
  }, 60_000);

  it('match what the regex matched, for ordinary commands', () => {
    expect(compare([
      '', 'rm', 'rm ', 'rm -rf', 'rm -rf ', 'rm -rf x', 'rm -fr x', 'rm -r -f x', 'rm -f -r x', 'rm -r x', 'rm x -r -f\n', 'rm\n-rf x', 'rm -r\n-f x',
      'sudo rm -rf /var/tmp/build', 'rm -rf node_modules/', 'docker run --rm -it image -r -format json', 'rm a; ls -r | grep -f y', 'rm a\nls -r -f y',
      'git push -f', 'git push --force', 'git push origin main --force', 'git push --force-with-lease', 'git push -forced', 'git push x -f', 'git push\n--force',
      'git clean -f', 'git clean -fd', 'git clean -d -f', 'git clean -n', 'git clean x\n-f', 'git push a; git push b --force', 'git push a\ngit push b --force',
    ]).different).toEqual([]);
  });

  it('take time in step with the length of the line', () => {
    // A regex that starts over for each command or flag needs from ten seconds
    // to hours for each of these; one pass needs milliseconds, so the bound
    // holds on a slow machine too.
    const long = [
      'rm -r '.repeat(4_000), 'rm -f'.repeat(4_000), `rm ${'-r'.repeat(10_000)}`, `rm${' '.repeat(3_000)}${'-r'.repeat(3_000)}`,
      'git push '.repeat(100_000), 'git clean '.repeat(100_000), `git push ${'--forced '.repeat(100_000)}`, `git clean ${'-dx '.repeat(200_000)}`, `git clean -${'d'.repeat(400_000)}`, `git clean ${'-nf '.repeat(200_000)}`, 'git clean x;'.repeat(50_000),
      'git '.repeat(100_000), `git${' '.repeat(400_000)}`, 'DROP '.repeat(100_000), 'DELETE '.repeat(50_000), 'TRUNCATE '.repeat(50_000),
      'npm '.repeat(100_000), 'terraform '.repeat(40_000), 'kubectl '.repeat(50_000), 'remove-item '.repeat(30_000), `ri ${'-'.repeat(400_000)}`, 'cmd /c '.repeat(1_000),
      `git push ${'x '.repeat(300_000)}`, 'git push x;'.repeat(50_000), 'git branch '.repeat(50_000), 'mkfs '.repeat(100_000), `mkfs${' '.repeat(400_000)}`, `mkfs.${'mkfs-'.repeat(100_000)}`,
      'aws '.repeat(100_000), 'aws --a '.repeat(50_000), 'aws --a x-aws '.repeat(50_000), `aws --a=${'x-aws'.repeat(80_000)}`, `aws${' '.repeat(400_000)}`, 'aws s3 sync '.repeat(40_000), `aws s3 sync ${'--deleted '.repeat(50_000)}`, `aws s3 rm ${'# '.repeat(200_000)}--recursive --dryrun`,
      'gsutil -m '.repeat(50_000), `gsutil rm ${'-af '.repeat(100_000)}`, `gsutil rm -${'a'.repeat(400_000)}`, 'rclone -v x '.repeat(40_000), 'rclone sync '.repeat(40_000), `rclone sync ${'x-'.repeat(200_000)}`, `rclone sync a: -${'v'.repeat(400_000)}`, `git push -${'u'.repeat(400_000)}`, '\\\n'.repeat(200_000),
      'dd '.repeat(200_000), `dd ${'of=/dev/null '.repeat(50_000)}`, '> '.repeat(300_000), `>${' '.repeat(400_000)}`, '&'.repeat(400_000),
    ];
    for (const text of long) {
      for (const row of CRITICAL_PATTERNS) {
        const started = Date.now();
        matchesCriticalPattern(row, text);
        expect(Date.now() - started, `${row.label} on ${JSON.stringify(text.slice(0, 24))}`).toBeLessThan(5_000);
      }
    }
  }, 120_000);
});
