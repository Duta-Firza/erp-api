import { describe, expect, it } from 'vitest';
import {
  disablesLastActiveSuperAdmin,
  removesLastActiveSuperAdmin,
  removesLastHolder,
  type SuperAdminHolder,
} from './last-admin';

describe('removesLastHolder', () => {
  it('is true only when the assignment is the only holder', () => {
    expect(removesLastHolder(['a'], 'a')).toBe(true);
    expect(removesLastHolder(['a', 'b'], 'a')).toBe(false);
    expect(removesLastHolder(['b'], 'a')).toBe(false);
    expect(removesLastHolder([], 'a')).toBe(false);
  });
});

const holder = (id: string, active = true): SuperAdminHolder => ({
  assignmentId: `assignment-${id}`,
  userId: `user-${id}`,
  active,
});

describe('the last active Group Super Admin (IAM-04)', () => {
  it('refuses to remove the last active holder, counting only active accounts', () => {
    expect(removesLastActiveSuperAdmin([holder('a'), holder('b')], 'assignment-a')).toBe(false);
    expect(removesLastActiveSuperAdmin([holder('a'), holder('b', false)], 'assignment-a')).toBe(
      true,
    );
    // A disabled holder's assignment can always go.
    expect(removesLastActiveSuperAdmin([holder('a'), holder('b', false)], 'assignment-b')).toBe(
      false,
    );
  });

  it('refuses to disable the last active holder', () => {
    expect(disablesLastActiveSuperAdmin([holder('a')], 'user-a')).toBe(true);
    expect(disablesLastActiveSuperAdmin([holder('a'), holder('b', false)], 'user-a')).toBe(true);
    expect(disablesLastActiveSuperAdmin([holder('a'), holder('b')], 'user-a')).toBe(false);
    // Not a super admin, or already disabled: nothing to protect.
    expect(disablesLastActiveSuperAdmin([holder('a')], 'user-c')).toBe(false);
    expect(disablesLastActiveSuperAdmin([holder('a'), holder('b', false)], 'user-b')).toBe(false);
  });
});
