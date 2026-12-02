import { describe, expect, it } from 'vitest';
import { wouldCreateCycle } from './would-create-cycle';

describe('wouldCreateCycle', () => {
  const parentOf = new Map<string, string | null>([
    ['A', null],
    ['B', 'A'],
    ['C', 'B'],
    ['D', null],
  ]);

  it('refuses a node as its own parent', () => {
    expect(wouldCreateCycle('A', 'A', parentOf)).toBe(true);
  });

  it('refuses A → B → A and longer cycles', () => {
    expect(wouldCreateCycle('A', 'B', parentOf)).toBe(true);
    expect(wouldCreateCycle('A', 'C', parentOf)).toBe(true);
  });

  it('accepts a parent outside the subtree', () => {
    expect(wouldCreateCycle('C', 'D', parentOf)).toBe(false);
    expect(wouldCreateCycle('D', 'C', parentOf)).toBe(false);
  });

  it('stops on a cycle that already exists elsewhere', () => {
    const broken = new Map<string, string | null>([
      ['X', 'Y'],
      ['Y', 'X'],
    ]);
    expect(wouldCreateCycle('Z', 'X', broken)).toBe(true);
  });
});
