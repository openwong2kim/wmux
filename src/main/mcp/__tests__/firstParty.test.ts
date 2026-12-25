// Source-invariant guard for FIRST_PARTY_METHODS.
//
// The first-party allowlist (firstParty.ts) must stay a superset of every RPC
// method the bundled MCP server actually calls — otherwise a tool silently
// breaks under enforce mode. Rather than trust a hand-maintained list, this
// test parses the real bundled-server source (src/mcp/**) for every
// callRpc/sendRpc method literal and fails if any valid RpcMethod is missing
// from the allowlist. Add a tool that calls a new RPC → this test tells you to
// allowlist it.

import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { FIRST_PARTY_CLIENT_NAMES, FIRST_PARTY_METHODS, isFirstPartyClient } from '../firstParty';
import { METHOD_CAPABILITY, resolveRequiredCapability } from '../methodCapabilityMap';
import type { RpcMethod } from '../../../shared/rpc';
import { BOT_TOOL_RPC } from '../../../shared/botSurface';

// src/main/mcp/__tests__ -> src/mcp
const MCP_DIR = path.resolve(__dirname, '..', '..', '..', 'mcp');

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      out.push(...collectTsFiles(full));
    } else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.d.ts')
    ) {
      out.push(full);
    }
  }
  return out;
}

function extractCalledMethods(): Set<string> {
  const called = new Set<string>();
  // Every wrapper that ends in an RPC send has to be listed here. The regex
  // knew only callRpc/sendRpc, so browser_replay — which sends through
  // sendScopedBrowserRpc — was invisible to this invariant and shipped with
  // none of its eight methods allowlisted: the tool was refused outright in a
  // packaged build while every dev build looked fine. A new send helper must
  // be added here, or it takes its methods out of this guard's sight.
  const re =
    /\b(?:callRpc|sendRpc|sendScopedBrowserRpc)(?:<[^>]*>)?\(\s*\n?\s*'([a-zA-Z0-9_.]+)'/g;
  for (const file of collectTsFiles(MCP_DIR)) {
    const src = fs.readFileSync(file, 'utf8');
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
      called.add(m[1]);
    }
  }
  // The bot placeholder lane (src/mcp/toolModules.ts) forwards every bot
  // surface tool that no module registers to that tool's primary method — a
  // call through a variable the regex above cannot see.
  expect(fs.readFileSync(path.join(MCP_DIR, 'toolModules.ts'), 'utf8')).toContain('BOT_TOOL_RPC');
  for (const methods of Object.values(BOT_TOOL_RPC)) called.add(methods[0]);
  return called;
}

const VALID_METHODS = new Set<string>(Object.keys(METHOD_CAPABILITY));

describe('FIRST_PARTY_METHODS source invariant', () => {
  it('found a non-trivial set of bundled-server RPC calls (parser sanity)', () => {
    const called = extractCalledMethods();
    // If this drops near zero the regex/path broke and the invariant is vacuous.
    expect(called.size).toBeGreaterThan(20);
  });

  it('covers every valid RpcMethod the bundled MCP server calls', () => {
    const called = extractCalledMethods();
    const missing = [...called]
      .filter((m) => VALID_METHODS.has(m)) // drop event-topic strings (pane.closed, ...)
      .filter((m) => !FIRST_PARTY_METHODS.has(m as RpcMethod))
      .sort();
    expect(
      missing,
      `These methods are called by src/mcp/** but missing from FIRST_PARTY_METHODS — ` +
        `add them to firstParty.ts or the tool will break under enforce mode:\n  ${missing.join(
          '\n  ',
        )}`,
    ).toEqual([]);
  });

  it('every entry in FIRST_PARTY_METHODS is a real RpcMethod (no typos / dead entries)', () => {
    const bogus = [...FIRST_PARTY_METHODS].filter((m) => !VALID_METHODS.has(m)).sort();
    expect(bogus, `FIRST_PARTY_METHODS contains non-RpcMethod entries`).toEqual([]);
  });

  it('does not allowlist reserved/destructive surface (least privilege)', () => {
    // These must NEVER be first-party-granted; the bundled server does not call
    // them and a clientName impersonator must not reach them.
    for (const m of [
      'daemon.shutdown',
      'daemon.compact',
      'workspace.new',
      'workspace.close',
      // operator-join (§2.3 / Codex #7): registered in RpcMethod + METHOD_CAPABILITY
      // for completeness, but MUST NOT be first-party-granted — that would leak an
      // agent-reachable path to the humans-only operator surface.
      'a2a.channel.operatorJoin',
      'a2a.channel.operatorList',
    ] as const) {
      expect(FIRST_PARTY_METHODS.has(m)).toBe(false);
    }
  });

  // Belt regression for the #113 first-party residual-risk follow-up.
  //
  // The first-party bypass's ONLY incremental power over the normal
  // declare/approve flow is the set of `wmux.internal` methods: permissionGrammar
  // reserves the `wmux.*` prefix, so a reserved method can NEVER appear in a
  // plugin declaration, which means name-recognition is the only code path that
  // can ever reach one. So the security-relevant invariant is precisely: which
  // RESERVED methods may the bypass touch? Pin that to the curated read/observe +
  // company-scoped agent-messaging set, plus surface lifecycle (new/close) for
  // the issue #285 supervisor use case. Everything else reserved — daemon
  // control, WORKSPACE lifecycle, company mutation, hooks.signal, notify — must
  // stay unreachable through the bypass. The reserved set is DERIVED from
  // METHOD_CAPABILITY (not hand-listed), so a newly-added `wmux.internal` method
  // that someone also drops into FIRST_PARTY_METHODS trips this test unless it is
  // consciously added to the exception set below.
  it('first-party never reaches a reserved (wmux.internal) method outside the curated read/messaging exceptions', () => {
    const reserved = (Object.keys(METHOD_CAPABILITY) as RpcMethod[]).filter(
      (m) => resolveRequiredCapability(METHOD_CAPABILITY[m], {}) === 'wmux.internal',
    );

    // The reserved methods the bundled first-party server legitimately calls:
    // a workspace/window read, workspace-exact browser tab lifecycle, and
    // — per issue #285 (security review:
    // plans/issue-285-pane-lifecycle-mcp-tools.md §6) — surface lifecycle
    // (new/close), so a supervisor agent can spawn/reap its own terminals
    // through MCP. The bypass still never reaches WORKSPACE lifecycle, daemon
    // control, or company mutation (asserted by the "reserved/destructive
    // surface" test above).
    const ALLOWED_RESERVED_FIRST_PARTY = new Set<RpcMethod>([
      'surface.list',
      // issue #565 — workspace-exact browser tab lifecycle. Multiplexes list,
      // create, focus and close; ownership is rechecked renderer-side and the
      // whole RPC is commander-teardown-denied because it can close a surface.
      'browser.tabs',
      // Browser-surface OWNERSHIP bookkeeping: the bundled server claims a
      // surface nobody owns so an unsaid browser call stays on the calling
      // agent's own tab. Reviewed as a grant: it claims only an UNCLAIMED
      // surface and never transfers one, it has no lifecycle effect (nothing
      // opens, closes, navigates or is disclosed), and the same claim is
      // already available to any caller through browser.open / browser.tabs
      // new — so the name-recognition bypass buys an impersonator nothing it
      // could not do by opening a tab.
      'browser.surface.adopt',
      // issue #285 — supervisor pane/surface lifecycle (reserved wmux.internal)
      'surface.new',
      'surface.close',
      // pr_verdict (the verifier bot's tool): reserved so no plugin can
      // declare it. It records one verdict for the verified caller, after main
      // re-reads the PR head and the caller's own checkout; it merges nothing
      // by itself.
      'verify.recordVerdict',
      // Agent factory bot tools (registered only in `--bot=<role>` mode).
      // Reserved so no plugin can declare them; each handler scopes the call
      // on the caller's validated bot binding. The operator-only factory
      // methods (bot.create/update/remove/wake/..., room.resolve,
      // handoff.answer/list, fact.emit) stay out of this set.
      'fact.poll',
      'room.post',
      'room.read',
      'room.search',
          'handoff.send',
      'ask.person',
      'pr.read',
      'issue.read',
      'ci.read',
      'verdict.read',
      'trustMetrics.read',
      'plan.propose',
      'bot.list',
      'bot.park',
      // The shared bot surface: each handler acts only for
      // the calling bot's binding; none grants an approval or reads a value.
      'bot.setJob',
      'bot.stopMyWork',
      'bot.resumeWorker',
      'bot.workerMessage',
      'bot.webRead',
      'bot.paneSend',
      'bot.questionClose',
      'routine.set',
      'routine.list',
      'routine.pause',
      'workflow.create',
      'workflow.read',
      'workflow.advance',
      'workItem.call',
      'botApproval.request',
      'botApproval.list',
      'botSecret.request',
      'botSecret.list',
      'botLogin.request',
      'botApp.ask',
      // A bot's own skills: a proposal only waits for the owner's card.
      'skill.propose',
      'skill.read',
      // A bot's own notes and the owner's profile: gated by the wake.
      'memory.update',
      // Moves in a bot's work folder: gated by the wake.
      'folder.move',
      // Proposed changes in connected folders: gated by the wake, applied by the owner.
      'folder.propose',
      // A look around's suggestion: a look turn only (lookGate).
      'look.suggest',
      // `company.a2a.*` was here for the six company_a2a_* tools; both the
      // tools and the grants are gone (the least-privilege assertion below is
      // what would have caught them lingering).
    ]);

    const leaked = reserved
      .filter((m) => FIRST_PARTY_METHODS.has(m))
      .filter((m) => !ALLOWED_RESERVED_FIRST_PARTY.has(m))
      .sort();
    expect(
      leaked,
      `FIRST_PARTY_METHODS grants reserved wmux.internal lifecycle/mutation ` +
        `methods the name-recognition bypass must never reach. Either the bundled ` +
        `server should not call these, or — if one is genuinely required — widen ` +
        `ALLOWED_RESERVED_FIRST_PARTY here with explicit security review:\n  ${leaked.join(
          '\n  ',
        )}`,
    ).toEqual([]);

    // Keep the exception set honest: every curated entry must still be a reserved
    // method AND still be in the allowlist, or it is stale and should be pruned.
    for (const m of ALLOWED_RESERVED_FIRST_PARTY) {
      expect(
        reserved.includes(m),
        `${m} is no longer wmux.internal in methodCapabilityMap — re-review whether it still belongs in the first-party reserved exception`,
      ).toBe(true);
      expect(
        FIRST_PARTY_METHODS.has(m),
        `${m} was dropped from FIRST_PARTY_METHODS — remove it from ALLOWED_RESERVED_FIRST_PARTY`,
      ).toBe(true);
    }

    // Least-privilege direction: a reserved grant is only justified while the
    // bundled server actually CALLS the method. If a tool is removed from
    // src/mcp/**, its undeclarable wmux.internal grant must not linger as
    // stale attack surface for a clientName impersonator.
    const called = extractCalledMethods();
    const stale = [...ALLOWED_RESERVED_FIRST_PARTY].filter((m) => !called.has(m)).sort();
    expect(
      stale,
      `These reserved methods are first-party-granted but no longer called by ` +
        `src/mcp/** — prune them from FIRST_PARTY_METHODS and from ` +
        `ALLOWED_RESERVED_FIRST_PARTY (least privilege):\n  ${stale.join('\n  ')}`,
    ).toEqual([]);
  });
});

describe('isFirstPartyClient', () => {
  it('recognizes the verified agent hosts, rejects everything else', () => {
    // Empirically-captured agent MCP clientInfo.name values (see firstParty.ts).
    expect(isFirstPartyClient('claude-code')).toBe(true);
    expect(isFirstPartyClient('codex-mcp-client')).toBe(true);
    expect(isFirstPartyClient('opencode')).toBe(true);
    expect(FIRST_PARTY_CLIENT_NAMES.has('claude-code')).toBe(true);
    expect(FIRST_PARTY_CLIENT_NAMES.has('codex-mcp-client')).toBe(true);
    expect(FIRST_PARTY_CLIENT_NAMES.has('opencode')).toBe(true);
    // Near-misses and impersonation attempts must NOT be first-party (exact match).
    for (const name of [undefined, '', 'claude', 'Claude-Code', 'codex', 'Codex', 'OpenCode', 'open-code', 'evil', 'wmux-orchestrator-e2e']) {
      expect(isFirstPartyClient(name as string | undefined)).toBe(false);
    }
  });
});
