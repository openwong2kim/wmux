import { describe, expect, it } from 'vitest';
import { applyCustomAgentDraft, customAgentUsers, draftFromCustomAgent, PROCESS_NAMES_FIELD_MAX, extensionsForSave } from '../customAgentDraft';
import { CUSTOM_AGENT_PROCESS_NAMES_MAX, CUSTOM_AGENT_STEM_MAX, type CustomAgent } from '../../../../shared/customAgents';

// Made-up CLIs.
const agents: CustomAgent[] = [
  { name: 'Tern', command: 'tern' },
  { name: 'Gull', command: 'gull', unattendedFlags: '--auto' },
];
const unused = () => ({ roles: [], presets: [], modelPins: [], unattendedPins: [] });

describe('applyCustomAgentDraft', () => {
  it('the process names field holds every name validation allows, each at its longest', () => {
    const names = Array.from({ length: CUSTOM_AGENT_PROCESS_NAMES_MAX }, (_, i) => `${String.fromCharCode(97 + i)}`.repeat(CUSTOM_AGENT_STEM_MAX));
    const processNames = names.join(', ');
    expect(processNames.length).toBeLessThanOrEqual(PROCESS_NAMES_FIELD_MAX);
    const r = applyCustomAgentDraft([], { ...draftFromCustomAgent({ name: 'Tern', command: 'tern' }), processNames }, null, unused);
    expect(r).toMatchObject({ ok: true, next: [{ name: 'Tern', command: 'tern', processNames: names }] });
  });

  it('saves an edit in place, so the list keeps its order', () => {
    const r = applyCustomAgentDraft(agents, { ...draftFromCustomAgent(agents[0]), args: '--fast' }, 0, unused);
    expect(r).toEqual({ ok: true, next: [{ name: 'Tern', command: 'tern', args: '--fast' }, agents[1]] });
  });

  it('refuses a new command name for an agent a role or preset still launches', () => {
    const users = customAgentUsers('tern', { Builder: { agent: 'tern' }, Reviewer: { agent: 'codex' } }, [
      { name: 'Birds', items: [{ agent: 'tern' }], worktree: true },
    ]);
    expect(users).toEqual({ roles: ['Builder'], presets: ['Birds'], modelPins: [], unattendedPins: [] });
    const r = applyCustomAgentDraft(agents, { ...draftFromCustomAgent(agents[0]), command: 'tern2' }, 0, () => users);
    expect(r).toMatchObject({ ok: false, issue: { code: 'agent-in-use', params: { stem: 'tern', by: 'Builder, Birds' } } });
  });

  it('refuses a new model flag while a role or preset pins a model to the agent', () => {
    const llm: CustomAgent[] = [{ name: 'Tern', command: 'tern', modelFlag: '--llm' }];
    const users = customAgentUsers('tern', { Builder: { agent: 'Tern', model: 'm1' } }, []);
    expect(users).toEqual({ roles: ['Builder'], presets: [], modelPins: ['Builder'], unattendedPins: [] });
    const r = applyCustomAgentDraft(llm, { ...draftFromCustomAgent(llm[0]), modelFlag: '' }, 0, () => users);
    expect(r).toMatchObject({ ok: false, issue: { code: 'model-in-use', params: { stem: 'tern', by: 'Builder' } } });
  });
});

describe('extensionsForSave', () => {
  const tern = { name: 'Tern', command: 'tern' };
  const gull = { name: 'Gull', command: 'gull' };
  it('keeps every listed agent\'s extensions and sets the edited one\'s toggles from its draft', () => {
    const current = { tern: { resume: { picker: '--resume' }, showInPickers: true as const }, gull: { titleSpinner: true as const }, kite: { showInPickers: true as const } };
    const draft = { ...draftFromCustomAgent(tern, current.tern), showInPickers: false, titleSpinner: true };
    expect(draft.showInPickers).toBe(false);
    expect(extensionsForSave(current, [tern, gull], { previousStem: 'tern', draft })).toEqual({
      // The session picker Settings does not edit is kept.
      tern: { resume: { picker: '--resume' }, titleSpinner: true },
      gull: { titleSpinner: true },
    });
  });

  it('moves the toggles with a changed command, and drops a deleted agent\'s', () => {
    const current = { tern: { showInPickers: true as const } };
    const moved = { name: 'Tern', command: 'tern2' };
    const draft = { ...draftFromCustomAgent(moved, current.tern) };
    expect(extensionsForSave(current, [moved], { previousStem: 'tern', draft })).toEqual({ tern2: { showInPickers: true } });
    expect(extensionsForSave(current, [])).toEqual({});
  });
});

describe('the session picker field', () => {
  const tern = { name: 'Tern', command: 'tern' };
  it('reads the picker into the draft and saves it back as resume.picker, or drops it when emptied', () => {
    const current = { tern: { resume: { picker: '--resume' }, showInPickers: true as const } };
    const draft = draftFromCustomAgent(tern, current.tern);
    expect(draft.picker).toBe('--resume');
    expect(extensionsForSave(current, [tern], { previousStem: 'tern', draft: { ...draft, picker: '  --sessions   list ' } }))
      .toEqual({ tern: { resume: { picker: '--sessions list' }, showInPickers: true } });
    expect(extensionsForSave(current, [tern], { previousStem: 'tern', draft: { ...draft, picker: '' } }))
      .toEqual({ tern: { showInPickers: true } });
  });
});

