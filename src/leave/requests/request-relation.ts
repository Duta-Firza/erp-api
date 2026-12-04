/** Who a viewer is to a leave request they may read (LEV-04, LEV-05). */
export type RequestRelation = 'requester' | 'approver' | 'admin';

/**
 * The viewer's relation to a leave request, the first that applies: its requester, a participant
 * of its approval instance or of one of its cancellations' (`ApprovalEngine.participantIn`), or a
 * holder of `leave.record.read`. Null when none applies: the request's detail answers `404`, and
 * the LEV-07 calendar entry has `canOpen: false`.
 */
export function requestRelation(viewer: {
  readonly requester: boolean;
  readonly participant: boolean;
  readonly readAll: boolean;
}): RequestRelation | null {
  if (viewer.requester) {
    return 'requester';
  }
  if (viewer.participant) {
    return 'approver';
  }
  return viewer.readAll ? 'admin' : null;
}
