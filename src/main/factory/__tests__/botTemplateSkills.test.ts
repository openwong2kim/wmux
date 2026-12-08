// @wmux-lane unit
// The template skills a recipe names: each one a skill the store would take
// as a proposal, small enough for the owner's card, and named by recipes only
// as data.
import { describe, expect, it } from 'vitest';
import { BOT_TEMPLATE_SKILL_NAMES, BOT_TEMPLATE_SKILLS } from '../../../shared/botTemplateSkills';
import { BOT_RECIPES } from '../../../shared/botRecipes';
import { SKILL_LIMITS } from '../../../shared/botSkill';
import { skillFilesDiff, validateSkillProposal } from '../botSkills';

describe('BOT_TEMPLATE_SKILLS', () => {
  it('holds one text per name, each a valid proposal at version 1.0.0 whose whole body fits the card', () => {
    expect(Object.keys(BOT_TEMPLATE_SKILLS).sort()).toEqual([...BOT_TEMPLATE_SKILL_NAMES].sort());
    for (const name of BOT_TEMPLATE_SKILL_NAMES) {
      const v = validateSkillProposal(name, BOT_TEMPLATE_SKILLS[name], undefined);
      expect(v.ok, name).toBe(true);
      if (!v.ok) continue;
      expect(v.version).toBe('1.0.0');
      expect(v.description.length).toBeLessThanOrEqual(SKILL_LIMITS.DESCRIPTION_MAX);
      // A new skill's card shows every line of it.
      expect(skillFilesDiff(null, v.files).length, name).toBeLessThanOrEqual(SKILL_LIMITS.DIFF_MAX);
    }
  });

  it('is named only by recipes, each skill at most once per recipe, and every name is used', () => {
    const used = new Set<string>();
    for (const r of BOT_RECIPES) {
      expect(new Set(r.skills).size, r.id).toBe(r.skills.length);
      for (const s of r.skills) {
        expect(BOT_TEMPLATE_SKILL_NAMES as readonly string[], r.id).toContain(s);
        used.add(s);
      }
    }
    expect([...used].sort()).toEqual([...BOT_TEMPLATE_SKILL_NAMES].sort());
  });
});
