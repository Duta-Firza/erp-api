import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { APPROVAL_NOTIFICATION_TYPES } from '../../approvals/engine/approval-notifications';
import {
  clockOutReminderType,
  correctionAppliedType,
} from '../../attendance/notifications/attendance-notification-types';
import type { Locale } from '../../db/schema';
import { accountSecurityType } from '../../iam/mfa/mfa-notifications';
import { LEAVE_ADMIN_NOTIFICATION_TYPES } from '../../leave/admin/leave-admin-notifications';
import { leaveBalanceExpiringType } from '../../leave/ledger/leave-expiry-warnings';
import { LEAVE_REQUEST_NOTIFICATION_TYPES } from '../../leave/requests/leave-notifications';
import { renderEmail } from '../email/email-renderer';
import { EMAIL_TEMPLATE_NAMES, type EmailTemplateName } from '../email/templates';
import { FEEDBACK_NOTIFICATION_TYPES } from '../feedback/feedback-notifications';
import type { AnyNotificationType } from '../notifications/notification-types';
import { PRODUCT_FULL_NAME, PRODUCT_NAME } from './product';

/** Formal or stiff words the friendly professional voice leaves out (BRD-02). */
const FORMAL = /\b(Anda|anda|Silakan|silakan|Mohon|mohon)\b/;
/** The old product name. */
const OLD_NAME = /\bERP\b/;
/** Markers in the sample payloads that only the app may show (PLT-04 "Privacy"). */
const PRIVATE = /Sakit|Rahasia/;

const LOCALES: readonly Locale[] = ['id', 'en'];

const TYPES: readonly AnyNotificationType[] = [
  ...APPROVAL_NOTIFICATION_TYPES,
  clockOutReminderType,
  correctionAppliedType,
  ...LEAVE_REQUEST_NOTIFICATION_TYPES,
  ...LEAVE_ADMIN_NOTIFICATION_TYPES,
  leaveBalanceExpiringType,
  accountSecurityType,
  ...FEEDBACK_NOTIFICATION_TYPES,
];

const ID = '0193d7a0-0000-7000-8000-000000000001';
const instance = {
  instanceId: ID,
  requestType: 'leave_request',
  requesterName: 'Andi Pratama',
  title: 'Cuti Sakit',
  period: { from: '2026-12-10', to: '2026-12-12' },
  step: 1,
  totalSteps: 2,
};
const leave = {
  requestId: ID,
  startDate: '2026-12-10',
  endDate: '2026-12-12',
  leaveTypeName: 'Cuti Sakit',
};

/** A sample payload per type, carrying the private markers wherever the type has such a field. */
const PAYLOADS: Readonly<Record<string, readonly unknown[]>> = {
  'approval.requested': [instance],
  'approval.decided': [
    { ...instance, outcome: 'approved' },
    { ...instance, outcome: 'rejected' },
  ],
  'approval.cancelled': [instance],
  'approval.unassigned': [{ ...instance, companyCode: 'DF' }],
  'approval.reminder': [
    { count: 1, date: '2026-12-08' },
    { count: 3, date: '2026-12-08' },
  ],
  'attendance.clock_out_reminder': [
    { date: '2026-12-08', clockInTime: '08:02', timezone: 'Asia/Jakarta', place: 'Jl. Rahasia 1' },
  ],
  'attendance.correction.applied': [{ correctionId: ID, date: '2026-12-01' }],
  'leave.handover.assigned': [
    {
      requestId: ID,
      startDate: '2026-12-10',
      endDate: '2026-12-12',
      requesterName: 'Andi Pratama',
    },
  ],
  'leave.request.recounted': [{ ...leave, before: 3, after: 2 }],
  'leave.balance.adjusted': [
    { leaveTypeId: ID, leaveTypeName: 'Cuti Sakit', days: 2.5, periodStart: '2026-01-01' },
  ],
  'leave.request.recorded': [leave],
  'leave.request.cancelled_by_hr': [leave],
  'leave.balance.expiring': [
    { leaveTypeId: ID, leaveTypeName: 'Cuti Sakit', days: 2, expiresOn: '2026-12-31' },
  ],
  'feedback.received': [
    { feedbackId: ID, category: 'bug', reporterName: 'Andi Pratama' },
    { feedbackId: ID, category: 'suggestion', reporterName: 'Andi Pratama' },
    { feedbackId: ID, category: 'question', reporterName: 'Andi Pratama' },
  ],
  'feedback.resolved': [{ feedbackId: ID, category: 'bug' }],
  'account.security': [
    { event: 'mfa_enabled' },
    { event: 'mfa_disabled' },
    { event: 'mfa_reset' },
    { event: 'recovery_codes_regenerated' },
    { event: 'recovery_code_used', remaining: 7 },
    { event: 'recovery_code_used', remaining: 1 },
    { event: 'mfa_locked' },
  ],
};

const EMAIL_DATA: Readonly<Record<EmailTemplateName, Record<string, unknown>>> = {
  email_test: {},
  password_reset: { fullName: 'Ayu Lestari', token: 'tok', expiresInMinutes: 30 },
  invitation_activate: {
    fullName: 'Ayu Lestari',
    companyName: 'DF18',
    token: 'tok',
    expiresInDays: 7,
  },
  invitation_added: { fullName: 'Ayu Lestari', companyName: 'DF18' },
  attendance_clock_out_reminder: {
    fullName: 'Ayu Lestari',
    companyCode: 'DF',
    date: '2026-12-08',
    clockInTime: '08:02',
    timezone: 'Asia/Jakarta',
    place: 'Kantor Pusat',
  },
  notification: { title: 'Perlu persetujuanmu', body: 'Teks.', path: '/df/approvals/1' },
};

/** Every non-test TypeScript file under `src/`. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(path);
    }
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [path] : [];
  });
}

describe('the product name (BRD-01)', () => {
  it('lives in one place', () => {
    expect(PRODUCT_NAME).toBe('BILO');
    expect(PRODUCT_FULL_NAME).toBe('BILO by Duta Firza');
  });
});

describe('the friendly professional voice (BRD-02)', () => {
  it('has a sample payload for every notification type', () => {
    expect(TYPES.map((type) => type.type).sort()).toEqual(Object.keys(PAYLOADS).sort());
  });

  it.each(TYPES.map((type) => [type.type, type] as const))(
    '%s: no formal words or old product name, and the public variant stays private',
    (_name, type) => {
      for (const payload of PAYLOADS[type.type] ?? []) {
        const parsed = type.schema.parse(payload);
        for (const locale of LOCALES) {
          for (const variant of ['full', 'public'] as const) {
            const { title, body } = type.render(locale, parsed, variant);
            expect(`${title} ${body}`).not.toMatch(FORMAL);
            expect(`${title} ${body}`).not.toMatch(OLD_NAME);
            expect(title.length).toBeGreaterThan(0);
          }
          const pub = type.render(locale, parsed, 'public');
          expect(`${pub.title} ${pub.body}`).not.toMatch(PRIVATE);
        }
      }
    },
  );

  it.each(EMAIL_TEMPLATE_NAMES.map((name) => [name] as const))(
    '%s email: no formal words or old product name, and the full name in the footer',
    (name) => {
      for (const locale of LOCALES) {
        const email = renderEmail(name, EMAIL_DATA[name], {
          locale,
          appOrigin: 'https://bilo.example.com',
          groupName: 'Duta Firza Group',
          logoCid: null,
        });
        expect(`${email.subject}\n${email.text}`).not.toMatch(FORMAL);
        expect(`${email.subject}\n${email.text}`).not.toMatch(OLD_NAME);
        expect(email.text).toContain(PRODUCT_FULL_NAME);
      }
    },
  );

  it('leaves "Anda", "Silakan" and "Mohon" out of every source file', () => {
    const files = sourceFiles(join(__dirname, '../..'));
    expect(files.length).toBeGreaterThan(100);
    expect(files.filter((file) => FORMAL.test(readFileSync(file, 'utf8')))).toEqual([]);
  });
});
