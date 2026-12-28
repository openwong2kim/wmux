import { describe, expect, it } from 'vitest';
import {
  CLAUDE_MODEL_OPTIONS,
  claudeModelLabel,
  sanitizeClaudeEffort,
} from '../claudeModels';

describe('claudeModels', () => {
  it('offers the current models by full id, and each by its short name', () => {
    const ids = CLAUDE_MODEL_OPTIONS.map((o) => o.value);
    expect(ids).toEqual(['', 'claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'fable', 'opus', 'sonnet', 'haiku']);
  });

  it('names a stored model that is no longer offered', () => {
    expect(claudeModelLabel('claude-opus-5-5')).toBe('Opus 5.5');
    expect(claudeModelLabel('claude-haiku-4-5-20251001')).toBe('Haiku 4.5');
  });

  it('labels a known id and echoes an unknown one', () => {
    expect(claudeModelLabel('claude-sonnet-5-5')).toBe('Sonnet 5.5');
    expect(claudeModelLabel('claude-future-9')).toBe('claude-future-9');
  });

  it('keeps only known effort levels', () => {
    expect(sanitizeClaudeEffort('max')).toBe('max');
    expect(sanitizeClaudeEffort('ultra')).toBe('');
    expect(sanitizeClaudeEffort(undefined)).toBe('');
    expect(sanitizeClaudeEffort(3)).toBe('');
  });
});
