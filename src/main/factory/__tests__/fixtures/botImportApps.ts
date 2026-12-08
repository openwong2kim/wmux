// Fixture OpenClaw and Hermes folders under a test home, with canary
// strings in files that must never be read. Written with Node so it is
// the same on every platform (no shell, no line-ending conversion).
import fs from 'node:fs';
import path from 'node:path';

const DIRS: readonly string[] = [
  ".openclaw/agents/main",
  ".openclaw/agents/research-desk",
  ".openclaw/workspace/skills/weekly-digest",
  ".openclaw/workspace-research-desk/skills/paper-notes",
  ".openclaw/workspace/memory",
  ".openclaw/credentials",
  ".hermes/skills/research/arxiv-scan",
  ".hermes/skills/bundled-tool",
  ".hermes/memories",
  ".hermes/cron",
  ".hermes/profiles/writer/skills/style-check",
];

const FILES: Readonly<Record<string, string>> = {
  ".openclaw/workspace/SOUL.md": "# Soul\n\nYou are Molty, a calm assistant for a small hardware team. You keep answers short and say when you are unsure.\n\nYou never send anything outside the team without asking first.\n",
  ".openclaw/workspace/IDENTITY.md": "- **Name:** Molty\n- **Vibe:** calm, precise\n",
  ".openclaw/workspace/AGENTS.md": "## How I work\nRead the open issues each morning and sort them by area.\n",
  ".openclaw/workspace/skills/weekly-digest/SKILL.md": "---\nname: Weekly Digest\ndescription: Sum up the week's merged pull requests for the team\nmetadata: {\"openclaw\": {\"emoji\": \"📰\"}}\ntags: [reports]\n---\n\n# Weekly digest\n\nList the pull requests merged this week, grouped by area, one line each.\n",
  ".openclaw/workspace/skills/weekly-digest/format.md": "Use a heading per area and a bullet per pull request.\n",
  ".openclaw/workspace-research-desk/SOUL.md": "You help the research desk keep paper notes tidy.\n",
  ".openclaw/workspace-research-desk/IDENTITY.md": "Name: Research desk\n",
  ".openclaw/workspace-research-desk/skills/paper-notes/SKILL.md": "---\nname: paper-notes\ndescription: Turn a paper into five bullet notes\n---\nRead the abstract and conclusion, then write five bullets.\n",
  ".hermes/SOUL.md": "You are Hermes, a research helper. You find sources and quote them exactly.\n",
  ".hermes/skills/research/arxiv-scan/SKILL.md": "---\nname: arxiv-scan\ndescription: Scan new arXiv listings for a topic\nversion: 0.3\nplatforms: [macos, linux]\n---\nSearch the listing for the topic and list titles with links.\n",
  ".hermes/skills/bundled-tool/SKILL.md": "---\nname: bundled-tool\ndescription: Shipped with Hermes\n---\nShipped.\n",
  ".hermes/profiles/writer/SOUL.md": "You edit drafts for clarity and keep the author's voice.\n",
  ".hermes/profiles/writer/skills/style-check/SKILL.md": "---\nname: style-check\ndescription: Check a draft against the house style\n---\nFlag passive voice and long sentences.\n",
  ".openclaw/openclaw.json": "CANARY-OPENCLAW-CONFIG\n",
  ".openclaw/workspace/memory/2026-12-01.md": "CANARY-OPENCLAW-MEMORY\n",
  ".openclaw/credentials/telegram.json": "CANARY-OPENCLAW-CRED\n",
  ".openclaw/workspace/.env": "OPENAI_API_KEY=CANARY-ENV\n",
  ".hermes/skills/.bundled_manifest": "bundled-tool:abc123\n",
  ".hermes/config.yaml": "model: CANARY-HERMES-CONFIG\n",
  ".hermes/memories/MEMORY.md": "CANARY-HERMES-MEMORY\n",
  ".hermes/cron/jobs.json": "[{\"name\":\"CANARY-HERMES-CRON\"}]\n",
};

/** Fill `home` with the fixture folders. */
export function makeImportFixtures(home: string): void {
  for (const d of DIRS) fs.mkdirSync(path.join(home, ...d.split('/')), { recursive: true });
  for (const [rel, text] of Object.entries(FILES)) fs.writeFileSync(path.join(home, ...rel.split('/')), text);
}
