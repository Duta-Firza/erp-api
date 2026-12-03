import { z } from 'zod';
import { ATTENDANCE_CORRECTION_STATUSES } from '../../db/schema';

/** The status of an attendance correction (ATT-12), shared by the day details and the views. */
export const correctionStatusSchema = z.enum(ATTENDANCE_CORRECTION_STATUSES).meta({
  id: 'AttendanceCorrectionStatus',
  description: '`pending`, `approved` (applied), `rejected`, `cancelled`.',
});
