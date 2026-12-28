// skill_propose / skill_read — a bot's own skills (shared/botSkill.ts),
// registered with registerToolModule (src/mcp/toolModules.ts). Every call
// carries the bot's token; main takes the bot from its binding and builds
// every path itself, so no tool names a bot or a path.

import { z } from 'zod';
import { BOT_SKILL_RPC, SKILL_LIMITS, SKILL_NAME_RE, SKILL_REFERENCE_NAME_RE } from '../shared/botSkill';
import { registerToolModule } from './toolModules';

const NAME = z.string().regex(SKILL_NAME_RE).describe('The skill\'s name: a lowercase slug (a-z, 0-9, -).');

registerToolModule({
  name: 'bot-skills',
  tools: ['skill_propose', 'skill_read'],
  register(host, deps) {
    // A fresh object literal: the SDK's result type has an index signature.
    const call = async (method: Parameters<typeof deps.callRpc>[0], params: Record<string, unknown>) => ({
      ...(await deps.callRpc(method, params)),
    });

    // Adapted from NousResearch/hermes-agent@146963666 (agent/background_review.py), MIT: the
    // update-before-add order and what a skill should not hold.
    host.tool(
      'skill_propose',
      'Write a skill: a reusable procedure or lesson for one kind of your work (steps, checks, pitfalls); never task progress, a one-off fact, a secret, or what the repository already says. '
        + 'Update before you add: the skill you just used, else a broader one it fits, else a reference file of one; a new name only when none fits. '
        + 'Proposing a name you already have updates that skill; an update takes a newer version. '
        + 'Nothing loads until the owner approves the card that shows the change; Deny archives the proposal. '
        + `Keep it short: a change over ${SKILL_LIMITS.DIFF_MAX} characters (a new skill counts in full) fits no card and waits for the owner in a window.`,
      {
        name: NAME,
        content: z.string().min(1).max(SKILL_LIMITS.BODY_MAX)
          .describe('The whole SKILL.md: a --- line, then exactly name, description (one line: when to use it) and version (1.0.0) as YAML, one key: value line each (no anchors, aliases or tags), then a --- line, then the procedure. The front matter ends at its first ---, so none goes in a value.'),
        references: z.array(z.object({
          name: z.string().regex(SKILL_REFERENCE_NAME_RE),
          content: z.string().max(SKILL_LIMITS.REFERENCE_MAX),
        })).max(SKILL_LIMITS.REFERENCES_MAX).optional().describe('Supporting files of this version (the whole set).'),
        reason: z.string().min(1).max(SKILL_LIMITS.REASON_MAX).describe('One line for the owner: what you learned, and from what.'),
      },
      async ({ name, content, references, reason }) =>
        call(BOT_SKILL_RPC.propose, { name, content, reason, ...(references ? { references } : {}) }),
    );

    host.tool(
      'skill_read',
      'Read one of your approved skills (its SKILL.md and reference names), or one of its references. With no name: the list of your approved skills.',
      {
        name: NAME.optional(),
        reference: z.string().min(1).max(80).optional().describe('A reference file name from the skill.'),
      },
      async ({ name, reference }) => call(BOT_SKILL_RPC.read, { ...(name ? { name } : {}), ...(reference ? { reference } : {}) }),
    );
  },
});
