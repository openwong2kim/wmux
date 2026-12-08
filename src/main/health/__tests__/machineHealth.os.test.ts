import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  availableShareLevel,
  darwinPressureLevel,
  isUnderPressure,
  linuxPressureLevel,
} from '../../../shared/daemon/daemonProgress';
import { machineHealthFacts, NORMAL_MACHINE_HEALTH, type MachineHealthSnapshot } from '../../../shared/machineHealth';
import {
  fakeReadingPath,
  getMachineHealth,
  isSystemDaemonHog,
  machineHealthFrom,
  onMachineHealthChange,
  parseDarwinSwapUsage,
  parseLinuxSwap,
  parsePsMemory,
  refreshMachineHealth,
  resetMachineHealthForTests,
  sampleMachineHealth,
  SYSTEM_DAEMON_HOG_BYTES,
} from '../machineHealth';
import { loadMachineHealthAutoPause, loadMachineHealthSpawnPolicy, setMachineHealthAutoPause, setMachineHealthSpawnPolicy, spawnGateVerdict } from '../spawnGate';

const GB = 1024 ** 3;
const meminfo = (totalKb: number, availableKb: number, swapTotalKb = 0, swapFreeKb = 0) =>
  `MemTotal:       ${totalKb} kB\nMemFree:          1000 kB\nMemAvailable:   ${availableKb} kB\nSwapTotal:      ${swapTotalKb} kB\nSwapFree:       ${swapFreeKb} kB\n`;

describe('pressure level mapping', () => {
  it('darwin: 1 normal, 2 warning, 4 critical; nothing readable is unknown', () => {
    expect(darwinPressureLevel('1\n')).toBe('normal');
    expect(darwinPressureLevel('2\n')).toBe('warning');
    expect(darwinPressureLevel('4\n')).toBe('critical');
    expect(darwinPressureLevel(null)).toBe('unknown');
    expect(darwinPressureLevel('')).toBe('unknown');
  });

  it('linux: MemAvailable under 10% is warning, under 5% critical', () => {
    expect(linuxPressureLevel(meminfo(16_000_000, 4_000_000))).toBe('normal');
    expect(linuxPressureLevel(meminfo(16_000_000, 1_500_000))).toBe('warning');
    expect(linuxPressureLevel(meminfo(16_000_000, 700_000))).toBe('critical');
    expect(linuxPressureLevel('garbage')).toBe('unknown');
  });

  it('free share (win32 and the rest) uses the same thresholds', () => {
    expect(availableShareLevel(3, 10)).toBe('normal');
    expect(availableShareLevel(0.9, 10)).toBe('warning');
    expect(availableShareLevel(0.4, 10)).toBe('critical');
    expect(availableShareLevel(1, 0)).toBe('unknown');
  });

  it("pins the daemon watchdog's yes/no: the old `level >= 2` and `available < 10%`", () => {
    // darwin: the old check was Number(raw.trim()) >= 2, false when unreadable.
    for (const [raw, old] of [['1', false], ['2', true], ['3', true], ['4', true], ['0', false], ['', false]] as const) {
      expect(isUnderPressure(darwinPressureLevel(raw))).toBe(old);
    }
    expect(isUnderPressure(darwinPressureLevel(null))).toBe(false);
    // linux / fallback: the old check was total > 0 && available / total < 0.1.
    for (const [available, total, old] of [[2, 10, false], [1, 10, false], [0.99, 10, true], [0.1, 10, true], [5, 0, false]] as const) {
      expect(isUnderPressure(availableShareLevel(available, total))).toBe(old);
    }
  });
});

describe('swap parsing', () => {
  it('reads sysctl vm.swapusage', () => {
    expect(parseDarwinSwapUsage('total = 12288.00M  used = 9420.50M  free = 2867.50M  (encrypted)\n')).toEqual({
      totalBytes: 12288 * 1024 ** 2,
      usedBytes: Math.round(9420.5 * 1024 ** 2),
    });
    expect(parseDarwinSwapUsage('total = 0.00M  used = 0.00M  free = 0.00M')).toEqual({ totalBytes: 0, usedBytes: 0 });
    expect(parseDarwinSwapUsage('nonsense')).toBeNull();
  });

  it('reads /proc/meminfo swap', () => {
    expect(parseLinuxSwap(meminfo(1, 1, 8_000_000, 2_000_000))).toEqual({ usedBytes: 6_000_000 * 1024, totalBytes: 8_000_000 * 1024 });
    expect(parseLinuxSwap('MemTotal: 1 kB')).toBeNull();
  });
});

describe('top memory from one ps call', () => {
  const PS = [
    '  412000 /usr/libexec/logd',
    '25165824 /System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/FSEvents.framework/Versions/A/Support/fseventsd',
    ' 1048576 /Users/me/.local/bin/claude',
    ' 2097152 /Users/me/.local/bin/claude',
    ' 4194304 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer)',
    '     512 -zsh',
    '',
    'garbage line',
  ].join('\n');

  it('groups by name, sums RSS, largest first', () => {
    const top = parsePsMemory(PS).slice(0, 3);
    expect(top.map((p) => [p.name, p.rssBytes, p.count])).toEqual([
      ['fseventsd', 25165824 * 1024, 1],
      ['Google Chrome Helper (Renderer)', 4194304 * 1024, 1],
      ['claude', 3145728 * 1024, 2],
    ]);
  });

  it('flags a known system daemon far above a sane size, and only that', () => {
    const top = parsePsMemory(PS);
    expect(top[0].systemDaemonHog).toBe(true);
    expect(isSystemDaemonHog('systemd-journal', 9 * GB)).toBe(true); // Linux comm, cut to 15
    expect(isSystemDaemonHog('systemd-journ', 9 * GB)).toBe(false);
    expect(top.slice(1).every((p) => !p.systemDaemonHog)).toBe(true);
    expect(isSystemDaemonHog('fseventsd', SYSTEM_DAEMON_HOG_BYTES)).toBe(false);
    expect(isSystemDaemonHog('fseventsd', SYSTEM_DAEMON_HOG_BYTES + 1)).toBe(true);
    expect(isSystemDaemonHog('claude', 100 * GB)).toBe(false);
  });
});

describe('machine health state', () => {
  const hog = { name: 'fseventsd', rssBytes: 24 * GB, count: 1, systemDaemonHog: true };
  const claude = { name: 'claude', rssBytes: 18 * GB, count: 12, systemDaemonHog: false };

  it('takes the OS level, and a system-daemon hog raises normal to warning', () => {
    expect(machineHealthFrom({ pressure: 'normal', swap: null, processes: [claude], now: 1 }).state).toBe('normal');
    expect(machineHealthFrom({ pressure: 'critical', swap: null, processes: [claude], now: 1 }).state).toBe('critical');
    const raised = machineHealthFrom({ pressure: 'normal', swap: null, processes: [hog, claude], now: 1 });
    expect(raised).toMatchObject({ state: 'warning', pressure: 'normal', hog });
    expect(machineHealthFrom({ pressure: 'unknown', swap: null, processes: [hog], now: 1 }).state).toBe('warning');
  });

  it('flags a hog that ranks below the top three', () => {
    const big = (name: string, gb: number) => ({ name, rssBytes: gb * GB, count: 4, systemDaemonHog: false });
    const daemon = { name: 'fseventsd', rssBytes: 10 * GB, count: 1, systemDaemonHog: true };
    const s = machineHealthFrom({ pressure: 'normal', swap: null, processes: [big('claude', 30), big('node', 20), big('Chrome', 15), daemon], now: 1 });
    expect(s.top.map((p) => p.name)).toEqual(['claude', 'node', 'Chrome']);
    expect(s).toMatchObject({ state: 'warning', hog: daemon });
    expect(machineHealthFacts(s)).toBe('fseventsd 10 GB');
  });

  it('reads as "swap 9.2 GB · fseventsd 24 GB"', () => {
    const s = machineHealthFrom({ pressure: 'warning', swap: { usedBytes: 9.2 * GB, totalBytes: 12 * GB }, processes: [claude, hog], now: 1 });
    expect(machineHealthFacts(s)).toBe('swap 9.2 GB · fseventsd 24 GB');
    const noHog = machineHealthFrom({ pressure: 'warning', swap: null, processes: [claude], now: 1 });
    expect(machineHealthFacts(noHog)).toBe('claude ×12 18 GB');
  });
});

describe('change notices', () => {
  afterEach(() => resetMachineHealthForTests());

  it('tells listeners when a hog below the top three grows, not on a timestamp alone', async () => {
    const big = (name: string, gb: number) => ({ name, rssBytes: gb * GB, count: 4, systemDaemonHog: false });
    const at = (hogGb: number, now: number) => machineHealthFrom({
      pressure: 'normal', swap: null, now,
      processes: [big('claude', 30), big('node', 20), big('Chrome', 15), { name: 'fseventsd', rssBytes: hogGb * GB, count: 1, systemDaemonHog: true }],
    });
    const seen: number[] = [];
    onMachineHealthChange((s) => seen.push(s.hog?.rssBytes ?? 0));
    await refreshMachineHealth(async () => at(10, 1));
    await refreshMachineHealth(async () => at(10, 2));
    await refreshMachineHealth(async () => at(12, 3));
    expect(seen).toEqual([10 * GB, 12 * GB]);
  });
});

describe('the fake reading (captures)', () => {
  afterEach(() => {
    delete process.env.WMUX_MACHINE_HEALTH_FAKE;
    resetMachineHealthForTests();
  });

  it('is honoured only in an isolated instance or under tests', () => {
    expect(fakeReadingPath({ WMUX_MACHINE_HEALTH_FAKE: '/x' })).toBeNull();
    expect(fakeReadingPath({ WMUX_MACHINE_HEALTH_FAKE: '/x', WMUX_DATA_SUFFIX: 'mh' })).toBe('/x');
    expect(fakeReadingPath({ WMUX_DATA_SUFFIX: 'mh' })).toBeNull();
  });

  it('feeds the shared state', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-'));
    const file = path.join(dir, 'fake.json');
    fs.writeFileSync(file, JSON.stringify({ pressure: 'critical', swapUsedBytes: 9 * GB, top: [{ name: 'fseventsd', rssBytes: 24 * GB }] }));
    process.env.WMUX_MACHINE_HEALTH_FAKE = file;
    expect((await sampleMachineHealth()).state).toBe('critical');
    expect(getMachineHealth()).toBe(NORMAL_MACHINE_HEALTH);
    await refreshMachineHealth();
    expect(getMachineHealth()).toMatchObject({ state: 'critical', hog: { name: 'fseventsd' } });
  });
});

describe('spawn gate', () => {
  const critical: MachineHealthSnapshot = machineHealthFrom({
    pressure: 'critical', swap: { usedBytes: 9.2 * GB, totalBytes: 12 * GB },
    processes: [{ name: 'fseventsd', rssBytes: 24 * GB, count: 1, systemDaemonHog: true }], now: 1,
  });

  it('changes nothing short of critical, whatever the policy', () => {
    for (const state of ['normal', 'warning', 'unknown'] as const) {
      expect(spawnGateVerdict({ ...critical, state }, 'hold', 'Fan-out workers')).toEqual({ kind: 'clear' });
      expect(spawnGateVerdict({ ...critical, state }, 'warn', 'Fan-out workers')).toEqual({ kind: 'clear' });
    }
  });

  it('warn names the pressure and the top hog', () => {
    const v = spawnGateVerdict(critical, 'warn', 'Fan-out workers');
    expect(v.kind).toBe('warn');
    expect(v.kind === 'warn' && v.warning).toBe('Fan-out workers started while memory pressure is critical (swap 9.2 GB · fseventsd 24 GB) on this machine; more load may stall it.');
  });

  it('hold refuses with a retryable reason and the way out', () => {
    const v = spawnGateVerdict(critical, 'hold', 'Fan-out workers');
    expect(v.kind).toBe('hold');
    expect(v.kind === 'hold' && v.reason).toMatch(/^Not started: memory pressure is critical \(swap 9\.2 GB · fseventsd 24 GB\).*Retry once memory frees up.*Start with a warning"\.$/);
  });

  it('reads the .bak copy while a save has moved the file aside', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-bak-'));
    fs.writeFileSync(path.join(dir, 'machine-health.json.bak'), JSON.stringify({ spawnPolicy: 'hold' }));
    expect(loadMachineHealthSpawnPolicy(dir)).toBe('hold');
  });

  it('stores the policy main-side; missing or unknown is warn', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-policy-'));
    expect(loadMachineHealthSpawnPolicy(dir)).toBe('warn');
    expect(await setMachineHealthSpawnPolicy('hold', dir)).toBe('hold');
    expect(loadMachineHealthSpawnPolicy(dir)).toBe('hold');
    expect(await setMachineHealthSpawnPolicy('nope', dir)).toBe('hold');
    fs.writeFileSync(path.join(dir, 'machine-health.json'), '{broken');
    expect(loadMachineHealthSpawnPolicy(dir)).toBe('warn');
  });

  it('reads auto-pause off by default, from the file or its .bak, and keeps it through a policy save', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-auto-'));
    expect(loadMachineHealthAutoPause(dir)).toBe('off');
    fs.writeFileSync(path.join(dir, 'machine-health.json.bak'), JSON.stringify({ autoPause: 'pause-top' }));
    expect(loadMachineHealthAutoPause(dir)).toBe('pause-top');
    fs.writeFileSync(path.join(dir, 'machine-health.json'), JSON.stringify({ spawnPolicy: 'warn', autoPause: 'pause-top' }));
    await setMachineHealthSpawnPolicy('hold', dir);
    expect(loadMachineHealthAutoPause(dir)).toBe('pause-top');
    // A readable file without the key is off, whatever an older .bak said.
    fs.writeFileSync(path.join(dir, 'machine-health.json'), JSON.stringify({ spawnPolicy: 'warn' }));
    expect(loadMachineHealthAutoPause(dir)).toBe('off');
    fs.writeFileSync(path.join(dir, 'machine-health.json'), JSON.stringify({ autoPause: 'everything' }));
    fs.rmSync(path.join(dir, 'machine-health.json.bak'), { force: true });
    expect(loadMachineHealthAutoPause(dir)).toBe('off');
  });

  it('saves auto-pause from Settings, keeping the spawn policy; an unknown value writes nothing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-autoset-'));
    await setMachineHealthSpawnPolicy('hold', dir);
    expect(await setMachineHealthAutoPause('pause-top', dir)).toBe('pause-top');
    expect(loadMachineHealthAutoPause(dir)).toBe('pause-top');
    expect(loadMachineHealthSpawnPolicy(dir)).toBe('hold');
    expect(await setMachineHealthAutoPause('everything', dir)).toBe('pause-top');
    expect(await setMachineHealthAutoPause('off', dir)).toBe('off');
    expect(loadMachineHealthSpawnPolicy(dir)).toBe('hold');
  });

  it('keeps both fields when the two settings are saved at once', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-both-'));
    fs.writeFileSync(path.join(dir, 'machine-health.json'), JSON.stringify({ spawnPolicy: 'warn', autoPause: 'off' }));
    await Promise.all([setMachineHealthSpawnPolicy('hold', dir), setMachineHealthAutoPause('pause-top', dir)]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'machine-health.json'), 'utf8'))).toEqual({ spawnPolicy: 'hold', autoPause: 'pause-top' });
  });
});
