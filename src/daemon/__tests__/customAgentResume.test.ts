// @wmux-lane unit
import { describe, expect, it } from 'vitest';
import { customResumeOffer } from '../customAgentResume';

// "Tern" is a made-up CLI the operator defined.
describe('customResumeOffer', () => {
  it('offers the custom agent the pane ran last', () => {
    expect(customResumeOffer({ lastCustomAgent: { stem: 'tern', name: 'Tern', at: 100 } })).toEqual({ stem: 'tern', name: 'Tern' });
    expect(customResumeOffer({})).toBeUndefined();
  });

  it('leaves a registry agent seen later to its own pill, and wins over an older one', () => {
    const custom = { stem: 'tern', name: 'Tern', at: 100 };
    expect(customResumeOffer({ lastCustomAgent: custom, lastDetectedAgent: 'claude', lastDetectedAgentEvidence: { at: 200 } })).toBeUndefined();
    expect(customResumeOffer({ lastCustomAgent: custom, lastDetectedAgent: 'claude', lastDetectedAgentEvidence: { at: 50 } })).toEqual({ stem: 'tern', name: 'Tern' });
    // A registry name with no time on it predates the custom one.
    expect(customResumeOffer({ lastCustomAgent: custom, lastDetectedAgent: 'claude' })).toEqual({ stem: 'tern', name: 'Tern' });
  });

  it('ignores a malformed record', () => {
    expect(customResumeOffer({ lastCustomAgent: { stem: '', name: 'Tern', at: 1 } })).toBeUndefined();
    expect(customResumeOffer({ lastCustomAgent: { name: 'Tern', at: 1 } as never })).toBeUndefined();
  });
});
