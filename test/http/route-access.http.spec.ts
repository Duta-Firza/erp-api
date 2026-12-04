import { METHOD_METADATA } from '@nestjs/common/constants';
import { ModulesContainer, Reflector } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IS_PUBLIC } from '../../src/common/auth/public.decorator';
import { REQUIRED_PERMISSION } from '../../src/iam/access/require-permission.decorator';
import { createTestApp } from '../support/create-test-app';

/**
 * Routes that need only a session: they act on the signed-in user's own data, or their service
 * checks access that depends on the request: the upload purpose (files, PLT-02), or the data scope
 * of team attendance (ATT-09: a manager's reports, or the company with `attendance.record.read`),
 * the person's own notifications, settings and push devices (PLT-04), approvals, whose
 * visibility and decisions come from `approval_assignees` (APR-01), and attendance corrections
 * (ATT-12: the requester, the approvers of its instance, or `attendance.record.read`).
 */
const SESSION_ONLY = [
  'approveApproval',
  'bulkApproveApprovals',
  'changeMyPassword',
  'completeUpload',
  'createUpload',
  'deleteMyPushSubscription',
  'getApproval',
  'getApprovalsSummary',
  'getAttendanceCorrection',
  'getAttendanceCorrectionAttachment',
  'getEmployeeAttendanceDay',
  'getEmployeeAttendanceMonth',
  'getFileUrl',
  'getLeaveAttachment',
  'getLeaveCalendar',
  'getLeaveRequest',
  'getMe',
  'getMyApprovalsSummary',
  'getMyAttendanceDay',
  'getMyAttendanceMonth',
  'getMyAttendanceToday',
  'getMyEmployment',
  'getMyLeaveLedger',
  'getMyLeaveUsage',
  'getPushConfig',
  'getTeamAttendance',
  'getTeamAttendanceMap',
  'getUnreadNotificationCount',
  'listApprovalInbox',
  'listApprovalRequestTypes',
  'listMyApprovalRequests',
  'listMyAttendanceCorrections',
  'listMyAttendanceEvents',
  'listMyCompanies',
  'listMyLeaveBalances',
  'listMyLeaveRequests',
  'listMyLeaveTypes',
  'listMyNotificationPreferences',
  'listMyPushSubscriptions',
  'listMySessions',
  'listNotifications',
  'logout',
  'markAllNotificationsRead',
  'markNotificationRead',
  'registerMyPushSubscription',
  'rejectApproval',
  'revokeMyOtherSessions',
  'revokeMySession',
  'sendMyTestPush',
  'setMyDefaultCompany',
  'updateMe',
  'updateMyNotificationPreferences',
  'withdrawApproval',
];
/** Routes that need no session (IAM-01). */
const PUBLIC = [
  'activateAccount',
  'checkActivation',
  'confirmPasswordReset',
  'getBranding',
  'getHealth',
  'getHealthReady',
  'login',
  'requestPasswordReset',
];

interface RouteAccess {
  readonly name: string;
  readonly isPublic: boolean;
  readonly permission: string | undefined;
}

let app: NestFastifyApplication;
let routes: RouteAccess[];

beforeAll(async () => {
  app = await createTestApp();
  const reflector = app.get(Reflector);
  routes = [];
  for (const module of app.get(ModulesContainer).values()) {
    for (const wrapper of module.controllers.values()) {
      const controller = wrapper.metatype;
      if (typeof controller !== 'function') {
        continue;
      }
      for (const name of Object.getOwnPropertyNames(controller.prototype)) {
        const handler: unknown = Object.getOwnPropertyDescriptor(controller.prototype, name)?.value;
        if (
          typeof handler !== 'function' ||
          Reflect.getMetadata(METHOD_METADATA, handler) === undefined
        ) {
          continue;
        }
        const targets = [handler, controller];
        routes.push({
          name,
          isPublic: reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC, targets) === true,
          permission: reflector.getAllAndOverride<string | undefined>(REQUIRED_PERMISSION, targets),
        });
      }
    }
  }
});

afterAll(async () => {
  await app.close();
});

describe('route access declarations', () => {
  it('finds the routes', () => {
    expect(routes.length).toBeGreaterThan(5);
  });

  it('marks only the expected routes public, and none of them needs a permission', () => {
    const publicRoutes = routes.filter((route) => route.isPublic);
    expect(publicRoutes.map((route) => route.name).sort()).toEqual(
      PUBLIC.filter((name) => routes.some((route) => route.name === name)),
    );
    expect(publicRoutes.every((route) => route.permission === undefined)).toBe(true);
  });

  it('requires a permission on every other route, except the session-only ones', () => {
    const unguarded = routes
      .filter((route) => !route.isPublic && route.permission === undefined)
      .map((route) => route.name)
      .sort();
    expect(unguarded).toEqual(SESSION_ONLY);
  });
});
