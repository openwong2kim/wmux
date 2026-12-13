// What every reader of a folder-trust prompt decides today, over every
// recorded screen: the corpus the trust-prompt patterns are moved under
// (#1904, screen detection as data). Recorded once from the patterns as they
// were, then compared byte for byte: a move that changes any reading of any
// capture, trust screen or not, fails here.
//
// Readers: the detector's line stream and its quiet trust recovery
// (approvalReady) per agent, the per-agent screen-approval readers, the input
// guard's folder-trust reader, the first-run classifiers, and the two shared
// trust headlines.

import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { AgentDetector, type AgentSlug } from '../AgentDetector';
import {
  agyScreenApproval, claudeScreenApproval, codexScreenApproval, folderTrustScreenApproval,
  openCodeScreenApproval, piScreenApproval, qwenScreenApproval,
} from '../approvalScreen';
import { readFolderTrustScreen } from '../../../daemon/approvals/approvalKeystrokes';
import { generateTextSnapshot } from '../../../daemon/HeadlessSnapshot';
import { classifyLaunchScreen, detectFirstRunPrompt } from '../../../shared/agentFirstRun';
import { CODEX_TRUST_HEADLINE, TRUST_HEADLINE } from '../../../shared/folderTrustWording';

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const APPROVAL_FIXTURES = path.join(REPO, 'src/daemon/approvals/__tests__/fixtures');
const PTY_FIXTURES = path.join(__dirname, 'fixtures');

/** Agents with a folder-trust prompt; each is tried on every capture. */
const TRUST_SLUGS: readonly AgentSlug[] = ['claude', 'codex', 'qwen', 'gemini', 'agy', 'pi'];

interface Capture { name: string; rows: readonly string[]; raw: string }

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));

async function captures(): Promise<Capture[]> {
  const out: Capture[] = [];
  for (const dir of ['folder-trust', 'terminal-prompts', 'screen-reader']) {
    const files = (fs.readdirSync(path.join(APPROVAL_FIXTURES, dir), { recursive: true }) as string[])
      .map((f) => f.split(path.sep).join('/')).filter((f) => f.endsWith('.json')).sort();
    for (const file of files) {
      const rows = readJson(path.join(APPROVAL_FIXTURES, dir, file)).screen as string[];
      out.push({ name: `${dir}/${file}`, rows, raw: rows.join('\r\n') });
    }
  }
  for (const file of fs.readdirSync(PTY_FIXTURES).filter((f) => f.endsWith('.json')).sort()) {
    const fixture = readJson(path.join(PTY_FIXTURES, file)) as {
      cols?: number | string; rows?: number | string;
      frames?: Record<string, string>; chunks?: Record<string, string>; screens?: Record<string, string[]>;
    };
    const raws = { ...(fixture.frames ?? {}), ...(fixture.chunks ?? {}) };
    for (const [key, raw] of Object.entries(raws)) {
      let rows = fixture.screens?.[key];
      if (!rows) {
        const rendered = await generateTextSnapshot({ cols: Number(fixture.cols ?? 120), rows: Number(fixture.rows ?? 40), scrollback: 0, initial: Buffer.from(raw) });
        if (!rendered.ok) throw new Error(`${file} ${key}: the capture did not render`);
        rows = rendered.rows.map((row) => row.text);
      }
      out.push({ name: `pty/${file}#${key}`, rows, raw });
    }
  }
  // No agy capture exists: the project-trust screen its own tests use.
  const agyTrust = ['Do you trust the contents of this project?', '❯ Yes, I trust this folder', '  No, exit', '↑/↓ Navigate · enter Confirm'];
  out.push({ name: 'synthetic/agy-project-trust', rows: agyTrust, raw: agyTrust.join('\r\n') });
  return out;
}

function streamEvents(raw: string) {
  const det = new AgentDetector();
  const events = vi.fn();
  det.onEvent(events);
  det.feed(raw);
  return { events: events.mock.calls.map(([event]) => event), lastAgent: det.getLastAgent() };
}

async function quietRecovery(slug: AgentSlug, rows: readonly string[]) {
  const det = new AgentDetector();
  const events = vi.fn();
  det.onEvent(events);
  det.feed(rows.join('\r\n'));
  det.seedTrustedIdentity(slug, det.getIdentityEpoch());
  const recovered = await det.revalidateApprovalScreen(async () => ({ rows, isCurrent: () => true }));
  return { recovered, events: events.mock.calls.map(([event]) => event) };
}

async function readings(capture: Capture) {
  const { rows } = capture;
  const joined = rows.join('\n');
  const quiet: Record<string, unknown> = {};
  for (const slug of TRUST_SLUGS) quiet[slug] = await quietRecovery(slug, rows);
  return {
    stream: streamEvents(capture.raw),
    quiet,
    screen: {
      claude: claudeScreenApproval(rows), codex: codexScreenApproval(rows), qwen: qwenScreenApproval(rows),
      agy: agyScreenApproval(rows), pi: piScreenApproval(rows), folderTrust: folderTrustScreenApproval(rows),
      openCode: openCodeScreenApproval(rows),
    },
    folderTrustReader: readFolderTrustScreen(rows),
    firstRun: detectFirstRunPrompt(joined),
    launch: classifyLaunchScreen(joined),
    headlines: { trust: TRUST_HEADLINE.test(joined), codexTrust: CODEX_TRUST_HEADLINE.test(joined) },
  };
}

describe('folder-trust prompt readings over every recorded screen', () => {
  it('match the recorded corpus', async () => {
    const all = await captures();
    expect(all.length).toBeGreaterThan(150);
    const result: Record<string, unknown> = {};
    for (const capture of all) result[capture.name] = await readings(capture);
    // At least one capture per trust agent must read as a trust prompt, or the
    // corpus proves nothing about that agent's patterns.
    const json = JSON.stringify(result);
    for (const message of ['Project trust prompt', 'Directory trust prompt', 'Folder trust prompt']) expect(json).toContain(message);
    await expect(`${JSON.stringify(result, null, 1)}\n`).toMatchFileSnapshot('./__snapshots__/trustPromptCorpus.json');
  }, 120_000);
});
