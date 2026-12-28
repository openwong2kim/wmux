#!/usr/bin/env node
/**
 * Golden-wire probe for the bundled MCP server.
 *
 * This intentionally combines the public MCP Client with a raw stdio frame
 * pass instead of importing wmux internals. It protects the contract a real
 * host sees: handshake metadata, server instructions, tool names, schemas,
 * ordering, profile boundaries, payload budgets, and stdout framing.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { BASELINE_HINT, createBaselineGuard, writeBaseline } from './mcpBaseline.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const BUNDLE_PATH = path.join(REPO_ROOT, 'dist', 'mcp-bundle', 'index.js');
const UNBUNDLED_PATH = path.join(REPO_ROOT, 'dist', 'mcp', 'mcp', 'entry.js');
const PACKAGE_PATH = path.join(REPO_ROOT, 'package.json');
const BASELINE_PATH = path.join(SCRIPT_DIR, 'mcp-protocol-baseline.json');
const REQUEST_TIMEOUT_MS = 20_000;
const RAW_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-03-26',
  '2024-11-05',
];

const packageJson = JSON.parse(readFileSync(PACKAGE_PATH, 'utf8'));
// `maxListBytes` per profile lives in the baseline file (JSON, so it cannot
// carry this note itself). It is a HOST budget, not a hard protocol limit: a
// tools/list result has to stay small enough that a client's context is not
// dominated by the schema dump before any work starts. Raising it is a
// deliberate act, recorded here so the next raise has to argue with a number
// that already had a reason.
//
//   full: 75000 -> 78000 (browser_replay, PR-C). The full profile measured
//   74,652 bytes with 92 tools, i.e. 348 bytes of headroom — less than a
//   single tool's schema. One more tool could not be added at all without a
//   raise, and a 3 KB cushion buys roughly one more tool after this one
//   before the question has to be re-argued. core (49000) is untouched;
//   browser_replay is full-only.
//   full: 80000 -> 81000 (fanout_bring_back, #3368). The full profile measured
//   about 79,930 bytes before it, under one tool of headroom, and 80,576 with
//   it. fanout_bring_back is the one way an agent brings a task's work back
//   from another PC: about +650 bytes, some 160 tokens per full-profile
//   client.
//   full: 81000 -> 82000 (remote_answer, #3403). The full profile measured
//   80,594 bytes before it, 406 bytes of headroom, and 81,016 with it.
//   remote_answer is how an agent answers the single-choice menu a worker it
//   started on another PC shows: +422 bytes, some 105 tokens per full or
//   core client. Core stays at 50000: it measures 49,859 with remote_answer,
//   141 bytes of headroom, so the next core tool needs a raise.
//   core: 50000 -> 51000 (remote_approve, remote permission approvals). Core
//   measured 49,859 bytes before it and about 50,415 (wire) with it: +556
//   bytes, some 140 tokens per full or core client. remote_approve sits with
//   remote_answer, so an agent that sends work to another PC can answer both
//   kinds of question its worker shows there. Full stays at 82000: it
//   measures about 81,572 with it, 428 bytes of headroom, so the next full
//   tool needs a raise.
//   core: 51000 -> 52000 (surface_move, #3547, 2026-11-29). Core measured
//   50,998 bytes before it, 2 bytes of headroom, and 51,587 with it: +589
//   bytes, some 150 tokens per full or core client, with the schema already
//   flat and the description one line. surface_move is how an agent moves a
//   tab to another pane or splits it off, next to the other layout tools.
//   Full stays at 83000: 82,155 before, 82,744 with it, 256 bytes of
//   headroom, so the next full tool needs a raise.
//   full: 82000 -> 83000 (a2a_task_cancel bulk fields, #3068). The full
//   profile measured 82,139 bytes with them, 139 over, with the field
//   descriptions already cut to a few words. task_ids, state,
//   older_than_days and dry_run are how an agent clears its own stale tasks
//   in one call instead of one call per task. Core and commander stay as
//   they are.
//   full: 83000 -> 84000 and core: 52000 -> 53000 (lease, named resource
//   leases, 2026-12-05). Full measured 82,741 bytes before it (259 of
//   headroom) and 83,314 with it; core 51,584 (416 of headroom) and 52,157:
//   +573 bytes, some 145 tokens per full or core client. One tool with an
//   action enum instead of claim / release / list tools, which would have
//   cost about twice that. lease is how parallel agents hold a simulator,
//   a port or a test DB without hand-rolled flock files. Commander stays.
//   full: 84000 -> 85000 and core: 53000 -> 54000 (task supervisor fields
//   on a2a_task_query / a2a_task_cancel, #3068). Full measured about 83,910
//   bytes before them (90 of headroom) and 84,444 with them; core about
//   52,750 and 53,287: +534 bytes, some 135 tokens per full or core client,
//   with each description cut to a few words. as_supervisor, workspace_ids
//   and all_workspaces are how the one workspace a person picks in Settings
//   lists and cancels other workspaces' tasks. Commander stays.
//   full: 85000 -> 86000 and core: 54000 -> 55000 (task_adopt / task_close
//   for a fan-out task's own tasks, #3021, 2026-12-13). Full measured 85,223
//   bytes with them and core 54,066, each over by less than the two tools
//   (about +560 bytes, some 140 tokens per full or core client), with one
//   line of description each and a flat task_id schema. They are how a task
//   that fanned out takes its tasks' work onto its own branch and closes
//   them; without them its children could only be harvested by a human.
//   Commander and the bot surfaces do not list them and stay as they are.
//   core: 49000 -> 50000 (fanout_bring_back, #3368). Core measured about
//   48,790 bytes before it and 49,311 with it (the shortened tool, ~520
//   bytes). fanout_start's remote shape and remote_spawn are already in core,
//   so starting work on another PC and bringing it back stay symmetric there.
//   commander: 45000 -> 60000 (orchestrator track, 2026-09). The commander
//   profile measured ~43,000 bytes against 45,000 — under one tool of
//   headroom. The task-ledger / gate / adopt tools (ledger_*, task_*,
//   git_*) add about nine schemas, roughly 7-8 KB, so a 15 KB raise lands
//   them with one more small tool of cushion before this is re-argued.
//   Note the budget now exceeds core (49000): today the subset invariant
//   (commander ⊆ core ⊆ full, below) makes the gap unreachable, on purpose —
//   the brain tools land as commander-ONLY registrations that relax that
//   invariant to "commander ⊆ core ∪ COMMANDER_ONLY_TOOLS", at which point
//   this number is the one that binds.
//   bot profiles (`botProfiles`, agent factory, 2026-10): one per role tag,
//   launched `--bot=<role>`. Every bot lists the same shared surface
//   (2026-10-13), measured ~27,500 bytes with the routine / approval /
//   secret tools still placeholders; 40,000 leaves room for their real
//   schemas plus about a quarter before the number is re-argued, and stays
//   well below commander's.
//   bot profiles: 43200 -> 43600 (web_read, 2026-12-25). 43,459 bytes with it
//   and folder_move (42300 -> 43200, #3972), 141 of headroom, with one line of
//   description and a flat url. web_read is how a bot reads a page its owner
//   named or a search found.
const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
// `--update` (npm run mcp:baseline:update): adopt the measured hashes and tool
// names instead of failing on them, then rewrite the baseline file.
const guard = createBaselineGuard({ update: process.argv.includes('--update') });
// The commander-only SSOT (src/shared/commanderSurface.ts), read from the tsc
// output the bundle is built from — the same list the MCP entry registers
// against, never a copy typed into this script.
const { COMMANDER_ONLY_TOOLS, COMMANDER_ONLY_RESERVED_TOOLS, COMMANDER_VARIANT_TOOLS } = createRequire(import.meta.url)(
  path.join(REPO_ROOT, 'dist', 'mcp', 'shared', 'commanderSurface.js'),
);
// The bot role surfaces (src/shared/botSurface.ts), from the same tsc output.
const { ROLE_SURFACES } = createRequire(import.meta.url)(
  path.join(REPO_ROOT, 'dist', 'mcp', 'shared', 'botSurface.js'),
);

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

// Profile → launch argv. The ONLY thing that selects a surface: no env var
// widens or narrows it, so the probe reproduces exactly what a host config
// can express (see src/shared/coreSurface.ts and commanderSurface.ts).
const PROFILE_ARGS = {
  full: [],
  core: ['--core'],
  commander: ['--commander'],
};

// Bot profiles are keyed `bot:<role>` and launch `--bot=<role>` with no
// token file: tools/list is the role surface whatever the token is (main
// refuses an untokened bot's calls, which the probe never makes).
const BOT_PROFILE_PREFIX = 'bot:';

function profileArgs(profile) {
  if (profile.startsWith(BOT_PROFILE_PREFIX)) {
    const role = profile.slice(BOT_PROFILE_PREFIX.length);
    assert.ok(Object.hasOwn(ROLE_SURFACES, role), `unknown probe bot role: ${role}`);
    return [BUNDLE_PATH, `--bot=${role}`];
  }
  // hasOwn, not truthiness: a baseline key of `constructor` or `toString`
  // would otherwise pass the guard and blow up in the spread below.
  assert.ok(Object.hasOwn(PROFILE_ARGS, profile), `unknown probe profile: ${profile}`);
  return [BUNDLE_PATH, ...PROFILE_ARGS[profile]];
}

// An empty home for every server the probe starts. The MCP entry reads opt-in
// switches from ~/.wmux (computer-use.json registers the `computer` tool), so
// a developer who turned one on would otherwise see a surface the baseline
// never ships, and the probe would fail locally while CI passes.
const PROBE_HOME = mkdtempSync(path.join(os.tmpdir(), 'wmux-mcp-probe-home-'));

function childEnvironment(profile) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([, value]) => typeof value === 'string'),
  );

  // A developer's ambient token must not affect this deterministic probe.
  // Only commander gets one: core is an optimization profile that claims no
  // role, so injecting a token there would probe a topology that never ships.
  delete env.WMUX_COMMANDER_TOKEN;
  // Same for the developer's wmux data dir: HOME (USERPROFILE on Windows) is
  // where os.homedir() looks, and the suffix would only pick a sibling of it.
  env.HOME = PROBE_HOME;
  env.USERPROFILE = PROBE_HOME;
  delete env.WMUX_DATA_SUFFIX;
  if (profile === 'commander') env.WMUX_COMMANDER_TOKEN = 'wmux-protocol-probe';
  return env;
}

async function readSdkProfile(profile, config) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: profileArgs(profile),
    cwd: REPO_ROOT,
    env: childEnvironment(profile),
    stderr: 'pipe',
  });
  transport.stderr?.resume();

  const client = new Client(
    { name: 'wmux-protocol-probe', version: '1.0.0' },
    { capabilities: {} },
  );

  try {
    await client.connect(transport, { timeout: REQUEST_TIMEOUT_MS });
    const first = await client.listTools(undefined, { timeout: REQUEST_TIMEOUT_MS });
    const second = await client.listTools(undefined, { timeout: REQUEST_TIMEOUT_MS });
    const firstJson = JSON.stringify(first);
    const secondJson = JSON.stringify(second);
    const names = first.tools.map((tool) => tool.name);
    const uniqueNames = new Set(names);
    const sdkViewBytes = Buffer.byteLength(firstJson, 'utf8');
    const sdkViewSha256 = sha256(firstJson);
    const instructions = client.getInstructions();

    assert.deepEqual(
      client.getServerVersion(),
      { name: 'wmux', version: packageJson.version },
      `${profile}: handshake serverInfo must match package.json`,
    );
    assert.equal(
      typeof instructions,
      'string',
      `${profile}: initialize result must include server instructions`,
    );
    assert.ok(instructions.length > 0, `${profile}: server instructions must not be empty`);
    assert.ok(
      Buffer.byteLength(instructions, 'utf8') <= 2 * 1024,
      `${profile}: server instructions exceed the 2 KiB host budget`,
    );
    guard.expect(config, 'instructionSha256', sha256(instructions), `${profile}: server instructions changed`);
    assert.equal(first.nextCursor, undefined, `${profile}: tool pagination is not supported yet`);
    assert.equal(
      uniqueNames.size,
      names.length,
      `${profile}: tools/list contains duplicate tool names`,
    );
    guard.expect(config, 'toolNames', names, `${profile}: tool surface changed`);
    assert.ok(
      sdkViewBytes <= config.maxListBytes,
      `${profile}: SDK tools/list view is ${sdkViewBytes} bytes ` +
        `(budget ${config.maxListBytes})`,
    );
    assert.equal(
      firstJson,
      secondJson,
      `${profile}: repeated tools/list responses are not deterministic`,
    );

    return {
      profile,
      toolCount: names.length,
      sdkViewBytes,
      sdkViewSha256,
      instructionSha256: sha256(instructions),
      instructionBytes: Buffer.byteLength(instructions, 'utf8'),
      names,
    };
  } finally {
    await client.close();
  }
}

async function readHandshake(entryPath, label, config) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entryPath],
    cwd: REPO_ROOT,
    env: childEnvironment('full'),
    stderr: 'pipe',
  });
  transport.stderr?.resume();
  const client = new Client(
    { name: 'wmux-layout-probe', version: '1.0.0' },
    { capabilities: {} },
  );

  try {
    await client.connect(transport, { timeout: REQUEST_TIMEOUT_MS });
    assert.deepEqual(
      client.getServerVersion(),
      { name: 'wmux', version: packageJson.version },
      `${label}: handshake serverInfo must match package.json`,
    );
    guard.expect(config, 'instructionSha256', sha256(client.getInstructions() ?? ''), `${label}: server instructions changed`);
  } finally {
    await client.close();
  }
}

function extractRawResult(line, id) {
  // The SDK's stdio transport writes this stable JSON-RPC envelope. Extract
  // only the result value so sequential requests with different IDs can be
  // compared byte-for-byte without parsing and re-serializing tool fields.
  const prefix = '{"result":';
  const suffix = `,"jsonrpc":"2.0","id":${id}}`;
  assert.ok(line.startsWith(prefix), `unexpected tools/list response prefix`);
  assert.ok(line.endsWith(suffix), `unexpected tools/list response suffix`);
  return line.slice(prefix.length, -suffix.length);
}

function writeFrame(child, message) {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

async function readRawProfile(profile, config, protocolVersion) {
  const label = `${profile}/${protocolVersion}`;

  return await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      profileArgs(profile),
      {
        cwd: REPO_ROOT,
        env: childEnvironment(profile),
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stdoutBuffer = '';
    let stderr = '';
    let initialized;
    let firstResult;
    let firstResultRaw;
    let secondResultRaw;
    let frameCount = 0;
    let settled = false;
    let timeout;

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    const fail = (error) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      if (child.exitCode === null) child.kill();
      reject(error);
    };

    const handleLine = (line) => {
      if (settled) return;
      if (line.length === 0) {
        fail(new Error(`${label}: blank non-protocol frame appeared on MCP stdout`));
        return;
      }
      frameCount += 1;

      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        fail(new Error(
          `${label}: non-JSON data appeared on MCP stdout: ${line.slice(0, 120)}`,
          { cause: error },
        ));
        return;
      }

      try {
        if (message.id === 1) {
          initialized = message.result;
          writeFrame(child, {
            jsonrpc: '2.0',
            method: 'notifications/initialized',
          });
          writeFrame(child, {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/list',
          });
        } else if (message.id === 2) {
          firstResult = message.result;
          firstResultRaw = extractRawResult(line, 2);
          writeFrame(child, {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/list',
          });
        } else if (message.id === 3) {
          secondResultRaw = extractRawResult(line, 3);
          child.stdin.end();
        } else {
          throw new Error(`${label}: unexpected JSON-RPC response id ${message.id}`);
        }
      } catch (error) {
        fail(error);
      }
    };

    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk;
      let newline;
      while ((newline = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, newline).replace(/\r$/, '');
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        handleLine(line);
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.on('close', (code) => {
      if (settled) return;

      try {
        assert.equal(
          stdoutBuffer,
          '',
          `${label}: MCP stdout ended with an incomplete or unframed value`,
        );
        assert.equal(
          code,
          0,
          `${label}: raw MCP child exited ${code}; stderr: ${stderr.trim()}`,
        );
        assert.equal(frameCount, 3, `${label}: expected exactly three response frames`);
        assert.deepEqual(
          initialized?.serverInfo,
          { name: 'wmux', version: packageJson.version },
          `${label}: raw initialize serverInfo must match package.json`,
        );
        assert.equal(
          initialized?.protocolVersion,
          protocolVersion,
          `${label}: raw probe must negotiate the requested protocol`,
        );
        guard.expect(config, 'instructionSha256', sha256(initialized?.instructions ?? ''), `${label}: raw server instructions changed`);
        assert.equal(
          firstResultRaw,
          secondResultRaw,
          `${label}: raw tools/list result values are not byte-identical`,
        );

        const names = firstResult.tools.map((tool) => tool.name);
        guard.expect(config, 'toolNames', names, `${label}: raw tool surface changed`);
        const wireResultBytes = Buffer.byteLength(firstResultRaw, 'utf8');
        const wireResultSha256 = sha256(firstResultRaw);
        assert.ok(
          wireResultBytes <= config.maxListBytes,
          `${label}: raw tools/list result is ${wireResultBytes} bytes ` +
            `(budget ${config.maxListBytes})`,
        );
        guard.expect(config, 'wireResultSha256', wireResultSha256, `${label}: raw tool schemas, descriptions, or ordering changed`);

        settled = true;
        if (timeout) clearTimeout(timeout);
        resolve({ wireResultBytes, wireResultSha256 });
      } catch (error) {
        fail(error);
      }
    });

    timeout = setTimeout(() => {
      fail(new Error(
        `${label}: raw MCP probe timed out; stderr: ${stderr.trim()}`,
      ));
    }, REQUEST_TIMEOUT_MS);

    writeFrame(child, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: 'wmux-raw-protocol-probe', version: '1.0.0' },
      },
    });
  });
}

async function main() {
  assert.equal(
    baseline.schemaVersion,
    2,
    `unsupported MCP protocol baseline schema: ${baseline.schemaVersion}`,
  );
  // Order matters as well as membership: `full` must stay first because the
  // handshake-layout passes below and the subset invariants read results[0]
  // as the canonical full surface.
  assert.deepEqual(
    Object.keys(baseline.profiles),
    ['full', 'core', 'commander'],
    'baseline must define exactly the full, core and commander profiles, full first',
  );

  const results = [];
  for (const [profile, config] of Object.entries(baseline.profiles)) {
    const sdk = await readSdkProfile(profile, config);
    const wire = await readRawProfile(profile, config, RAW_PROTOCOL_VERSIONS[0]);
    for (const protocolVersion of RAW_PROTOCOL_VERSIONS.slice(1)) {
      await readRawProfile(profile, config, protocolVersion);
    }
    results.push({ ...sdk, ...wire });
  }

  // The bundle probe above covers the packaged path. Exercise the actual
  // tsc output as well, then relocate the self-contained bundle to prove its
  // build-injected metadata does not depend on the repository layout.
  await readHandshake(
    UNBUNDLED_PATH,
    'unbundled dist',
    baseline.profiles.full,
  );
  const stableProbeDir = mkdtempSync(path.join(os.tmpdir(), 'wmux-mcp-stable-probe-'));
  try {
    // index.js is the compile-cache entry; it loads server.js beside it.
    const relocatedBundle = path.join(stableProbeDir, 'index.js');
    copyFileSync(BUNDLE_PATH, relocatedBundle);
    copyFileSync(path.join(path.dirname(BUNDLE_PATH), 'server.js'), path.join(stableProbeDir, 'server.js'));
    await readHandshake(
      relocatedBundle,
      'relocated stable bundle',
      baseline.profiles.full,
    );
  } finally {
    rmSync(stableProbeDir, { recursive: true, force: true });
  }

  // Bot profiles: each lists exactly its role surface (names compared as a
  // set; order and bytes are pinned by the hashes), within its own budget.
  assert.deepEqual(
    Object.keys(baseline.botProfiles ?? {}).sort(),
    Object.keys(ROLE_SURFACES).sort(),
    'baseline must define one bot profile per role',
  );
  const botResults = [];
  for (const [role, config] of Object.entries(baseline.botProfiles)) {
    const profile = `${BOT_PROFILE_PREFIX}${role}`;
    const sdk = await readSdkProfile(profile, config);
    const wire = await readRawProfile(profile, config, RAW_PROTOCOL_VERSIONS[0]);
    assert.deepEqual(
      [...sdk.names].sort(),
      [...ROLE_SURFACES[role].tools].sort(),
      `${profile}: tools/list must be exactly the role surface`,
    );
    botResults.push({ ...sdk, ...wire });
  }

  const byProfile = new Map(results.map((result) => [result.profile, result.names]));
  const fullOrder = byProfile.get('full');
  const fullNames = new Set(fullOrder);

  // core is a strict, order-preserving subset of full: a host that cached the
  // full ordering must never see a tool move. commander is the same for the
  // part of it that comes from full; its commander-ONLY tools (see below) are
  // appended after that part.
  const commanderOnly = new Set(COMMANDER_ONLY_TOOLS);
  for (const profile of ['core', 'commander']) {
    const names = byProfile.get(profile).filter((name) => !(profile === 'commander' && commanderOnly.has(name)));
    assert.ok(
      names.every((name) => fullNames.has(name)),
      `${profile} surface must be a strict subset of the full surface`,
    );
    assert.ok(
      names.length < fullNames.size,
      `${profile} surface must omit at least one full-profile tool`,
    );
    const set = new Set(names);
    assert.deepEqual(
      names,
      fullOrder.filter((name) => set.has(name)),
      `${profile} must preserve the canonical full-profile registration order`,
    );
  }

  // commander ⊆ core ∪ COMMANDER_ONLY_TOOLS: commander drops browser_/company_
  // too, so the security role can never name a full-profile tool the
  // optimization profile already removed; what it ADDS is exactly the
  // commander-only SSOT, appended after the full-derived part.
  const coreNames = new Set(byProfile.get('core'));
  const commanderNames = byProfile.get('commander');
  assert.ok(
    commanderNames.every((name) => coreNames.has(name) || commanderOnly.has(name)),
    'commander surface must be contained in core ∪ COMMANDER_ONLY_TOOLS',
  );
  const fromFull = commanderNames.filter((name) => !commanderOnly.has(name));
  assert.deepEqual(
    commanderNames.slice(fromFull.length),
    [...COMMANDER_ONLY_TOOLS],
    'commander-only tools must be exactly COMMANDER_ONLY_TOOLS, appended after the full-derived part',
  );
  // No commander-only name may leak into full or core — except a declared
  // VARIANT, which re-registers a full/core name under the brain's schema and
  // must therefore exist in both — and no reserved (not yet wired) name may
  // appear anywhere.
  const variants = new Set(COMMANDER_VARIANT_TOOLS);
  for (const profile of ['full', 'core']) {
    assert.deepEqual(
      byProfile.get(profile).filter((name) => commanderOnly.has(name) && !variants.has(name)),
      [],
      `${profile} surface must not contain a commander-only tool`,
    );
    assert.deepEqual(
      [...variants].filter((name) => !byProfile.get(profile).includes(name)),
      [],
      `${profile} surface must contain every commander variant's base tool`,
    );
  }
  assert.equal(
    new Set(commanderNames).size,
    commanderNames.length,
    'commander surface must list each name once (a variant replaces the base registration)',
  );
  const reserved = new Set(COMMANDER_ONLY_RESERVED_TOOLS);
  for (const [profile, names] of byProfile) {
    assert.deepEqual(
      names.filter((name) => reserved.has(name)),
      [],
      `${profile} surface must not contain a reserved commander-only name before it is wired`,
    );
  }

  // The point of the core profile: no browser tools at all.
  assert.deepEqual(
    byProfile.get('core').filter((name) => name.startsWith('browser_')),
    [],
    'core surface must contain no browser_* tool',
  );
  assert.deepEqual(
    byProfile.get('core').filter((name) => name.startsWith('company_')),
    [],
    'core surface must contain no company_* tool',
  );

  console.log(JSON.stringify({
    server: { name: 'wmux', version: packageJson.version },
    baseline: path.relative(REPO_ROOT, BASELINE_PATH).replaceAll('\\', '/'),
    rawProtocolVersions: RAW_PROTOCOL_VERSIONS,
    handshakeLayouts: ['bundle', 'unbundled-dist', 'relocated-bundle'],
    profiles: Object.fromEntries([...results, ...botResults].map((result) => [
      result.profile,
      {
        toolCount: result.toolCount,
        wireResultBytes: result.wireResultBytes,
        wireResultSha256: result.wireResultSha256,
        sdkViewSha256: result.sdkViewSha256,
        instructionBytes: result.instructionBytes,
        instructionSha256: result.instructionSha256,
      },
    ])),
  }, null, 2));
}

main().then(() => {
  if (!guard.update) return;
  if (guard.changes.length === 0) {
    console.error('[wmux-mcp-probe] baseline already up to date');
    return;
  }
  writeBaseline(BASELINE_PATH, baseline);
  console.error(`[wmux-mcp-probe] baseline updated (${guard.changes.length} value(s)): ${path.relative(REPO_ROOT, BASELINE_PATH)}`);
  for (const c of guard.changes) console.error(`  - ${c.key}: ${c.label}`);
}).catch((error) => {
  console.error('[wmux-mcp-probe] failed:', error);
  // Every surface-hash mismatch carries the fix; repeat it as the last line so
  // it is the first thing a CI log reader sees.
  if (!guard.update && /changed/.test(String(error?.message ?? error))) console.error(`\n[wmux-mcp-probe] ${BASELINE_HINT}`);
  process.exitCode = 1;
}).finally(() => {
  rmSync(PROBE_HOME, { recursive: true, force: true });
});
