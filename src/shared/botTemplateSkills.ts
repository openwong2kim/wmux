// Adapted from stablyai/orca@0d01757c8 (src/main/bots/bot-template-skills/*.ts), MIT
// Adapted from stablyai/orca@a8436532 (src/main/bots/bot-template-skills/ci-failure-triage.ts), MIT
//
// ─── Template skills — SKILL.md text that comes with a recipe ──────────────
//
// Data only. A recipe (shared/botRecipes.ts) names the skills that suit its
// job; each is a procedure in the shape a bot's own skill has (shared/
// botSkill.ts: front matter of exactly name, description and version, then
// the procedure). Nothing here gives a skill to a bot. Whatever does must
// offer it as a proposal the owner approves on its card, like one the bot
// wrote.
//
// Every procedure keeps to the recipes' rule: read and report, and draft in
// the chat whatever would be written or sent anywhere else.

export const BOT_TEMPLATE_SKILL_NAMES = [
  'pr-review-checklist',
  'security-checklist',
  'release-readiness',
  'release-notes-style',
  'issue-triage',
  'feedback-themes',
  'incident-timeline',
  'spec-format',
  'status-brief',
  'ci-failure-triage',
] as const;

export type BotTemplateSkillName = (typeof BOT_TEMPLATE_SKILL_NAMES)[number];

export const BOT_TEMPLATE_SKILLS: Readonly<Record<BotTemplateSkillName, string>> = {
  'pr-review-checklist': `---
name: pr-review-checklist
description: How to review a pull request diff and report risky changes, each with file and line.
version: 1.0.0
---

# Reviewing a pull request

Read the whole diff before writing anything. Then read the code around each change that matters: callers, tests, and the files it touches indirectly.

## What to look for

1. **Behaviour changes.** Anything a user or another module would notice: a new default, a removed branch, a different error, changed ordering, a renamed setting.
2. **Edges.** Empty input, a missing value, a second call, a retry, a timeout, concurrent callers, a very large input.
3. **Missing tests.** A new branch or a fixed bug with no test that would fail without the change.
4. **Risky edits.** Migrations, deletes, permission checks, anything that runs on startup, shared state, public APIs and wire formats.
5. **Leftovers.** Debug logging, commented-out code, TODOs that hide a real gap.

## How to report

- One finding per bullet, most serious first.
- Each finding names the file and line (\`src/retry.ts:42\`) and says what goes wrong, for whom, and when.
- Say how sure you are when you are not sure. Three real findings beat ten guesses.
- Style and naming only when they hide a bug.
- End with one line: ready to merge, or what must change first.

## Limits

- Report in the chat. A review comment for the pull request is drafted there for your owner to post.
- Never push, approve or merge.
`,

  'security-checklist': `---
name: security-checklist
description: What to look for in a merged change for leaked secrets, injection, missing access checks and unsafe defaults.
version: 1.0.0
---

# Security check of a change

Read each merged change for the problems below. Report only what you can point to.

## Secrets

- Keys, tokens, passwords or private URLs in code, config, tests or fixtures.
- Logs or error messages that print headers, tokens, cookies or full request bodies.

## Injection

- Input reaching a shell command, SQL, a file path, HTML or a template without escaping or a fixed argument list.
- Paths built from input that could leave the intended folder (\`..\`).

## Access

- A new endpoint, command or route with no permission check, or a check that runs after the work.
- A check that trusts something the caller controls (a header, an id in the body).

## Unsafe defaults

- Features or debug modes on by default, wide CORS, disabled certificate checks, world-readable files.
- New dependencies from unknown publishers, or install scripts.

## Report

- One finding per bullet with file and line, what an attacker could do, and how likely it is.
- If a secret leaked, say so first: it needs rotating, not just deleting.
- Say "nothing found" when nothing is found.
`,

  'release-readiness': `---
name: release-readiness
description: What blocks a release and how to list it, from failing checks to open blockers.
version: 1.0.0
---

# Release readiness

A release is ready when nothing on this list is open. Keep the list short and current.

## What blocks a release

1. **Failing required checks** on the release branch or on pull requests marked for the release.
2. **Pull requests waiting for review** that the release needs.
3. **Open blocker issues:** labelled blocker, or on the release milestone and not closed.
4. **Unmerged fixes** for a regression found since the last release.

## How to list it

- Group by the four kinds above, with links.
- For each item: who owns it and how long it has been waiting.
- First line: blocked or looks ready, and the single biggest blocker.
- Leave out anything that does not block.

## Keep it honest

- Check each item again before reporting it: a merged pull request or a green re-run is no longer a blocker.
- Never call the release ready yourself. Say it looks ready and let your owner decide.
`,

  'release-notes-style': `---
name: release-notes-style
description: Draft release notes for users in three groups, new, fixed and changed, without internal detail.
version: 1.0.0
---

# Release notes

Notes are for the people who use the product, not for the people who built it.

## Gather

- Find the last release tag and list every pull request merged since then.
- Skip refactors, test-only changes, dependency bumps with no user effect, and internal tooling.

## Write

Three groups, in this order, each a short bulleted list:

- **New:** things users can do now that they could not before.
- **Fixed:** problems users could hit that are gone. Say what used to go wrong, not how it was fixed.
- **Changed:** things that work differently now, including anything removed.

Each bullet is one sentence in plain words. Lead with what the user sees. Leave out code names, file names and internal project names. Link the pull request only if your owner wants links.

## Before sharing

- Put the biggest change first in its group.
- Ask your owner about anything you could not tell was user-facing.
- Post the draft in the chat for editing; never publish it.
`,

  'issue-triage': `---
name: issue-triage
description: Triage an issue or report, labels, duplicates and missing details, drafting one request for what is missing.
version: 1.0.0
---

# Triaging an issue

## For each new issue or report

1. **Read it all**, including screenshots and logs.
2. **Kind:** bug, feature request, question, or support. Use the labels the project already has; never invent new ones.
3. **Area:** the part of the product it is about, if the project labels areas.
4. **Duplicates:** search open and recently closed issues for the same symptom. Link the best match and say why it matches.
5. **Missing details:** for a bug, check for version, platform, steps, expected and actual result. List what is missing.

## Asking for details

Draft one reply that asks for everything missing. Be specific ("Which version? The About page shows it.") and polite. Do not ask for what is already there.

## Report

One line per issue: link, proposed kind and labels, likely duplicate (if any), and what is missing, with the drafted reply under it. Labels, closing and replies are your owner's to apply.
`,

  'feedback-themes': `---
name: feedback-themes
description: Group feedback into themes with counts and short quotes, linking issues that already exist.
version: 1.0.0
---

# Feedback themes

## Collect

- Read every message in the period and places you were given. Count people, not messages: one person repeating themselves counts once.
- Skip thanks, chatter and messages you cannot tie to the product.

## Group

- A theme is one problem or wish, named in the user's words ("pasting drops the last line"), not a product area.
- Put each message in at most one theme. Leave out themes with a single person unless they are severe.

## For each theme

- How many people raised it.
- One or two short quotes, as written, with a link.
- The existing issue it matches, if there is one; otherwise say there is none.

## Report

Biggest theme first. If an earlier digest is in this chat, add a short line on themes that were not in it. Keep it to what fits on one screen.
`,

  'incident-timeline': `---
name: incident-timeline
description: Build a timestamped incident timeline from what was said, then draft a blameless write-up.
version: 1.0.0
---

# Incident timeline

## The timeline

- One entry for each event that matters: an alert fired, someone joined, a cause was suspected or ruled out, a change was made, impact started or ended.
- Each entry: time (with time zone), what happened, and a link to the message or graph.
- Facts, not judgements. Name who did something only when it matters for the timeline.

## When it is over

Draft the write-up:

1. **Summary:** what broke, for whom, and for how long.
2. **Timeline:** the entries above, trimmed.
3. **Cause:** what made it happen, and what let it reach users.
4. **What went well and what did not.**
5. **Follow-ups:** each with an owner to be agreed.

Blameless: describe systems and decisions, never fault people. Post the draft in the chat for your owner to edit.
`,

  'spec-format': `---
name: spec-format
description: Turn a discussion into a one-page spec, problem, decision, scope and open questions.
version: 1.0.0
---

# One-page spec

## Sections

1. **Problem:** who has it, when, and what it costs them. Two or three sentences.
2. **Decision:** what was agreed, stated plainly. If nothing was agreed, say so and list the options.
3. **Scope:** what is in, and what is explicitly out.
4. **Open questions:** each one with who can answer it.

## Rules

- One page. Cut background that does not change the decision.
- Use the discussion's own facts; mark anything you inferred.
- Link the source thread or document at the top.
- Draft it in the chat, and ask your owner about every open question before calling it done.
`,

  'status-brief': `---
name: status-brief
description: Write a short status brief, what changed, what is blocked and what needs a decision.
version: 1.0.0
---

# Status brief

A brief is read in a minute. Keep it short; list items one by one only where your job asks for each.

## Three parts

1. **Changed:** what moved in the period your job names. Merged pull requests, closed issues, finished work. Group small items ("6 issues closed") unless your job asks for each one.
2. **Blocked:** what cannot move, and on whom or what. Include how long it has been blocked.
3. **Needs a decision:** questions only a person can answer, with a link to where the question is.

## Rules

- Lead with the part that needs action, if there is one.
- Links instead of descriptions. Numbers instead of adjectives.
- Leave out anything that did not change in the period.
- If nothing changed, say so in one line.
`,

  'ci-failure-triage': `---
name: ci-failure-triage
description: Tell a flaky check from a real failure or broken infrastructure, and find the change that started it.
version: 1.0.0
---

# Triaging a failed check

## Sort it first

- **Real failure:** the same test fails the same way on retry, and the failure points at code in the change.
- **Flaky:** it passes on retry with no code change, or fails on unrelated changes too. Look at the last runs of the same check on other branches.
- **Infrastructure:** the runner, network, cache, package registry or a timeout before any test ran. The log ends early or names a service, not the code.

## For a real failure

1. Read the first error, not the last. Later errors are often its echo.
2. Find the commit that started it: the first failing run after a passing one on the same branch.
3. Name the file and line and say why the change broke it.

## For a flaky check

- Keep a list: check name, test name, how many of the last runs failed, the error line.
- Flag a test that fails more than about one run in ten.

## Report

One line per check: name, kind (real, flaky, infrastructure), the cause or the evidence, and the next step. Draft any fix or re-run request in the chat; do not push, re-run or comment anywhere yourself.
`,
};
