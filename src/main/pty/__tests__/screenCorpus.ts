// The recorded screens the screen-rule corpus tests read (#1904): every
// approval, folder-trust and screen-reader capture, the detector's pty
// captures, and one synthetic agy trust screen (no agy capture exists).

import fs from 'node:fs';
import path from 'node:path';
import { generateTextSnapshot } from '../../../daemon/HeadlessSnapshot';
import type { AgentSlug } from '../AgentDetector';

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const APPROVAL_FIXTURES = path.join(REPO, 'src/daemon/approvals/__tests__/fixtures');
const PTY_FIXTURES = path.join(__dirname, 'fixtures');

/** Agents with a folder-trust prompt; each is tried on every capture. */
export const TRUST_SLUGS: readonly AgentSlug[] = ['claude', 'codex', 'qwen', 'gemini', 'agy', 'pi'];

export interface Capture { name: string; rows: readonly string[]; raw: string }

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));

export async function captures(): Promise<Capture[]> {
  const out: Capture[] = [];
  for (const dir of ['folder-trust', 'terminal-prompts', 'screen-reader']) {
    const files = (fs.readdirSync(path.join(APPROVAL_FIXTURES, dir), { recursive: true }) as string[])
      .map((f) => f.split(path.sep).join('/')).filter((f) => f.endsWith('.json')).sort();
    for (const file of files) {
      const rows = readJson(path.join(APPROVAL_FIXTURES, dir, file)).screen as string[];
      out.push({ name: `${dir}/${file}`, rows, raw: rows.join('\r\n') });
    }
  }
  // Key by key runs of a newer Claude Code: the dialog as it is drawn first.
  const dialogs = path.join(APPROVAL_FIXTURES, 'claude-dialogs');
  for (const file of (fs.readdirSync(dialogs, { recursive: true }) as string[]).map((f) => f.split(path.sep).join('/')).filter((f) => f.endsWith('.json')).sort()) {
    const rows = readJson(path.join(dialogs, file)).frames[0].screen as string[];
    out.push({ name: `claude-dialogs/${file}`, rows, raw: rows.join('\r\n') });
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

