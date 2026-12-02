import { describe, expect, it } from 'vitest';
import { removesLastHolder } from './last-admin';

describe('removesLastHolder', () => {
  it('is true only when the assignment is the only holder', () => {
    expect(removesLastHolder(['a'], 'a')).toBe(true);
    expect(removesLastHolder(['a', 'b'], 'a')).toBe(false);
    expect(removesLastHolder(['b'], 'a')).toBe(false);
    expect(removesLastHolder([], 'a')).toBe(false);
  });
});
