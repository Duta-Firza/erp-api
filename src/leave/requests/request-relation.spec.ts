import { describe, expect, it } from 'vitest';
import { requestRelation } from './request-relation';

describe('the viewer of a leave request (LEV-04, LEV-07)', () => {
  it('takes the requester first, then a participant, then leave.record.read', () => {
    const cases = [
      [{ requester: true, participant: true, readAll: true }, 'requester'],
      [{ requester: true, participant: false, readAll: false }, 'requester'],
      [{ requester: false, participant: true, readAll: true }, 'approver'],
      [{ requester: false, participant: true, readAll: false }, 'approver'],
      [{ requester: false, participant: false, readAll: true }, 'admin'],
      [{ requester: false, participant: false, readAll: false }, null],
    ] as const;
    for (const [viewer, relation] of cases) {
      expect(requestRelation(viewer), JSON.stringify(viewer)).toBe(relation);
    }
  });
});
