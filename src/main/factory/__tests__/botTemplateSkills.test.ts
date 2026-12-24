// @wmux-lane unit
// The template skills a recipe names: each one a skill the store would take
// as a proposal, small enough for the owner's card, and named by recipes only
// as data.
import { describe, expect, it } from 'vitest';
import { BOT_TEMPLATE_SKILL_NAMES, BOT_TEMPLATE_SKILLS } from '../../../shared/botTemplateSkills';
import { BOT_EVERYDAY_SKILL_NAMES, BOT_EVERYDAY_SKILLS, everydaySkillText } from '../../../shared/botEverydaySkills';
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

describe('BOT_EVERYDAY_SKILLS', () => {
  it('holds each skill in English and Korean: valid, whole on the card, under 900 tokens, with the same sections', () => {
    expect(Object.keys(BOT_EVERYDAY_SKILLS).sort()).toEqual([...BOT_EVERYDAY_SKILL_NAMES].sort());
    for (const name of BOT_EVERYDAY_SKILL_NAMES) {
      expect(BOT_TEMPLATE_SKILL_NAMES as readonly string[]).not.toContain(name);
      const shape = (['en', 'ko'] as const).map((lang) => {
        const text = BOT_EVERYDAY_SKILLS[name][lang];
        const v = validateSkillProposal(name, text, undefined);
        expect(v.ok, `${name} ${lang}`).toBe(true);
        if (v.ok) {
          expect(v.version).toBe('1.0.0');
          expect(skillFilesDiff(null, v.files).length).toBeLessThanOrEqual(SKILL_LIMITS.DIFF_MAX);
        }
        // Counted high: a Hangul syllable as one token, other text by four characters.
        const hangul = (text.match(/\p{Script=Hangul}/gu) ?? []).length;
        expect(hangul + (text.length - hangul) / 4, `${name} ${lang}`).toBeLessThan(900);
        expect(/\p{Script=Hangul}/u.test(text)).toBe(lang === 'ko');
        return text.split('\n').flatMap((l) => /^(#+ |\d\. |- )/.exec(l)?.[1] ?? []);
      });
      expect(shape[1], name).toEqual(shape[0]);
    }
  });

  it('gives Korean to a Korean app and English to any other', () => {
    expect(everydaySkillText('reply-draft', 'ko')).toBe(BOT_EVERYDAY_SKILLS['reply-draft'].ko);
    for (const l of ['en', 'zh', 'pl', 'kok']) expect(everydaySkillText('reply-draft', l)).toBe(BOT_EVERYDAY_SKILLS['reply-draft'].en);
  });
});
