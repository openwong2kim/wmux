import { describe, it, expect } from 'vitest';
import { buildSubmitWrites } from '../inject';

describe('buildSubmitWrites', () => {
  it('returns the text then a lone CR when submit=true', () => {
    expect(buildSubmitWrites('hello', true)).toEqual(['hello', '\r']);
  });
  it('returns just the text when submit=false', () => {
    expect(buildSubmitWrites('hello', false)).toEqual(['hello']);
  });
});
