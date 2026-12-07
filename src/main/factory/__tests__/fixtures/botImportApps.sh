#!/bin/bash
# Fixture OpenClaw and Hermes folders under the given HOME, with canaries
# in files that must never be read.
set -e
H="$1"
mkdir -p "$H/.openclaw/agents/main" "$H/.openclaw/agents/research-desk" "$H/.openclaw/workspace/skills/weekly-digest" "$H/.openclaw/workspace-research-desk/skills/paper-notes" "$H/.openclaw/workspace/memory" "$H/.openclaw/credentials"
cat > "$H/.openclaw/workspace/SOUL.md" <<'S'
# Soul

You are Molty, a calm assistant for a small hardware team. You keep answers short and say when you are unsure.

You never send anything outside the team without asking first.
S
cat > "$H/.openclaw/workspace/IDENTITY.md" <<'S'
- **Name:** Molty
- **Vibe:** calm, precise
S
cat > "$H/.openclaw/workspace/AGENTS.md" <<'S'
## How I work
Read the open issues each morning and sort them by area.
S
cat > "$H/.openclaw/workspace/skills/weekly-digest/SKILL.md" <<'S'
---
name: Weekly Digest
description: Sum up the week's merged pull requests for the team
metadata: {"openclaw": {"emoji": "📰"}}
tags: [reports]
---

# Weekly digest

List the pull requests merged this week, grouped by area, one line each.
S
cat > "$H/.openclaw/workspace/skills/weekly-digest/format.md" <<'S'
Use a heading per area and a bullet per pull request.
S
cat > "$H/.openclaw/workspace-research-desk/SOUL.md" <<'S'
You help the research desk keep paper notes tidy.
S
cat > "$H/.openclaw/workspace-research-desk/IDENTITY.md" <<'S'
Name: Research desk
S
cat > "$H/.openclaw/workspace-research-desk/skills/paper-notes/SKILL.md" <<'S'
---
name: paper-notes
description: Turn a paper into five bullet notes
---
Read the abstract and conclusion, then write five bullets.
S
echo "CANARY-OPENCLAW-CONFIG" > "$H/.openclaw/openclaw.json"
echo "CANARY-OPENCLAW-MEMORY" > "$H/.openclaw/workspace/memory/2026-12-01.md"
echo "CANARY-OPENCLAW-CRED" > "$H/.openclaw/credentials/telegram.json"
echo "OPENAI_API_KEY=CANARY-ENV" > "$H/.openclaw/workspace/.env"

mkdir -p "$H/.hermes/skills/research/arxiv-scan" "$H/.hermes/skills/bundled-tool" "$H/.hermes/memories" "$H/.hermes/cron" "$H/.hermes/profiles/writer/skills/style-check"
cat > "$H/.hermes/SOUL.md" <<'S'
You are Hermes, a research helper. You find sources and quote them exactly.
S
cat > "$H/.hermes/skills/research/arxiv-scan/SKILL.md" <<'S'
---
name: arxiv-scan
description: Scan new arXiv listings for a topic
version: 0.3
platforms: [macos, linux]
---
Search the listing for the topic and list titles with links.
S
cat > "$H/.hermes/skills/bundled-tool/SKILL.md" <<'S'
---
name: bundled-tool
description: Shipped with Hermes
---
Shipped.
S
echo "bundled-tool:abc123" > "$H/.hermes/skills/.bundled_manifest"
echo "model: CANARY-HERMES-CONFIG" > "$H/.hermes/config.yaml"
echo "CANARY-HERMES-MEMORY" > "$H/.hermes/memories/MEMORY.md"
echo '[{"name":"CANARY-HERMES-CRON"}]' > "$H/.hermes/cron/jobs.json"
cat > "$H/.hermes/profiles/writer/SOUL.md" <<'S'
You edit drafts for clarity and keep the author's voice.
S
cat > "$H/.hermes/profiles/writer/skills/style-check/SKILL.md" <<'S'
---
name: style-check
description: Check a draft against the house style
---
Flag passive voice and long sentences.
S
