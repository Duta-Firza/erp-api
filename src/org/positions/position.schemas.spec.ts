import { describe, expect, it } from 'vitest';
import {
  createJobLevelSchema,
  createPositionSchema,
  updateJobLevelSchema,
} from './position.schemas';

describe('job level validation (ORG-06)', () => {
  it.each([1, 2, 50, 99])('accepts rank %s', (rank) => {
    expect(createJobLevelSchema.safeParse({ name: 'Staff', rank }).success).toBe(true);
  });

  it.each([0, 100, -1, 2.5, '3'])('refuses rank %s', (rank) => {
    expect(createJobLevelSchema.safeParse({ name: 'Staff', rank }).success).toBe(false);
    expect(updateJobLevelSchema.safeParse({ rank }).success).toBe(false);
  });

  it('trims the name and needs 2 to 100 characters', () => {
    expect(createJobLevelSchema.parse({ name: '  Manager ', rank: 5 }).name).toBe('Manager');
    expect(createJobLevelSchema.safeParse({ name: 'M', rank: 5 }).success).toBe(false);
  });
});

describe('position validation (ORG-06)', () => {
  it('upper-cases the code and allows no department or level', () => {
    expect(createPositionSchema.parse({ title: 'Driver', code: 'drv-01' })).toEqual({
      title: 'Driver',
      code: 'DRV-01',
    });
  });

  it('refuses malformed links and unknown fields', () => {
    expect(
      createPositionSchema.safeParse({ title: 'Driver', code: 'DRV', departmentId: 'x' }).success,
    ).toBe(false);
    expect(
      createPositionSchema.safeParse({ title: 'Driver', code: 'DRV', headcount: 3 }).success,
    ).toBe(false);
  });
});
