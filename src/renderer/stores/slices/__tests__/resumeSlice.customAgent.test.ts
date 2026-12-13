// @wmux-lane unit
import { beforeEach, describe, expect, it } from 'vitest';
import { useStore } from '../../index';

// "Tern" is a made-up CLI the operator defined.
describe('the custom agent resume hint', () => {
  beforeEach(() => {
    useStore.setState({ resumeCustomHintByPtyId: {}, resumeConsumedByPtyId: {}, resumeHintByPtyId: {} });
  });

  it('follows the daemon\'s list, and a dismissed one never comes back from a later list', () => {
    const tern = { stem: 'tern', name: 'Tern' };
    useStore.getState().hydrateResumeCustom({ 'pty-1': tern, 'pty-2': tern });
    expect(Object.keys(useStore.getState().resumeCustomHintByPtyId)).toEqual(['pty-1', 'pty-2']);
    useStore.getState().clearResumeHint('pty-1');
    useStore.getState().hydrateResumeCustom({ 'pty-1': tern, 'pty-2': tern });
    expect(useStore.getState().resumeCustomHintByPtyId).toEqual({ 'pty-2': tern });
    // The agent runs again: the daemon stops listing it.
    useStore.getState().hydrateResumeCustom({});
    expect(useStore.getState().resumeCustomHintByPtyId).toEqual({});
  });
});
