import { describe, expect, it } from 'vitest';
import { createWorkLocationSchema, updateWorkLocationSchema } from './work-location.schemas';

const valid = { name: 'Head office', code: 'hq-jkt', latitude: -6.2088, longitude: 106.8456 };

function issuePaths(input: unknown): string[] {
  const result = createWorkLocationSchema.safeParse(input);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
}

describe('work location validation (ORG-04)', () => {
  it('accepts a valid location and upper-cases the code', () => {
    expect(createWorkLocationSchema.parse(valid)).toMatchObject({ code: 'HQ-JKT' });
  });

  it('checks the coordinate ranges', () => {
    expect(issuePaths({ ...valid, latitude: -90, longitude: 180 })).toEqual([]);
    expect(issuePaths({ ...valid, latitude: 90.0001 })).toEqual(['latitude']);
    expect(issuePaths({ ...valid, latitude: -91 })).toEqual(['latitude']);
    expect(issuePaths({ ...valid, longitude: 180.5 })).toEqual(['longitude']);
    expect(issuePaths({ ...valid, longitude: -181 })).toEqual(['longitude']);
    expect(issuePaths({ ...valid, latitude: '6.2' })).toEqual(['latitude']);
  });

  it('checks the radius: an integer from 25 to 2000 metres', () => {
    expect(issuePaths({ ...valid, radiusM: 25 })).toEqual([]);
    expect(issuePaths({ ...valid, radiusM: 2000 })).toEqual([]);
    expect(issuePaths({ ...valid, radiusM: 24 })).toEqual(['radiusM']);
    expect(issuePaths({ ...valid, radiusM: 2001 })).toEqual(['radiusM']);
    expect(issuePaths({ ...valid, radiusM: 100.5 })).toEqual(['radiusM']);
  });

  it('checks the code format and refuses unknown fields', () => {
    expect(issuePaths({ ...valid, code: 'A' })).toEqual(['code']);
    expect(issuePaths({ ...valid, code: 'HQ JKT' })).toEqual(['code']);
    expect(issuePaths({ ...valid, code: 'X'.repeat(21) })).toEqual(['code']);
    expect(issuePaths({ ...valid, companyId: 'x' })).toEqual(['']);
    expect(updateWorkLocationSchema.safeParse({ radiusM: 10 }).success).toBe(false);
  });
});
