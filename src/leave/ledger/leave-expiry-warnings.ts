import { Injectable, type OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import { addDays, localDateOf, localHourOf } from '../../attendance/time/local-time';
import { DbContext } from '../../db/db-context';
import { leaveTypes } from '../../db/schema';
import { CompaniesService } from '../../org/companies/companies.service';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { PRODUCT_NAME } from '../../platform/branding/product';
import { NotificationService } from '../../platform/notifications/notification.service';
import { formatDate } from '../../platform/notifications/notification-links';
import {
  defineNotificationType,
  NotificationTypes,
} from '../../platform/notifications/notification-types';
import { LeaveFacts } from '../leave-facts';
import { LeaveSettingsService } from '../policies/leave-settings.service';
import { LeaveAccrualTick } from './leave-accrual-tick';
import { LeaveLedgerService } from './leave-ledger.service';
import { expiringAmount, round2 } from './ledger-rules';

export const EXPIRY_WARN_LOCAL_HOUR = 8;

const expiringPayload = z.strictObject({
  leaveTypeId: z.uuid(),
  leaveTypeName: z.string().max(80),
  days: z.number(),
  expiresOn: z.iso.date(),
});

/**
 * `leave.balance.expiring` (LEV-03): carried days that would expire. The app names the type and
 * the days; push and email do not (PLT-04 "Privacy").
 */
export const leaveBalanceExpiringType = defineNotificationType<z.infer<typeof expiringPayload>>({
  type: 'leave.balance.expiring',
  category: 'leave',
  inApp: true,
  email: true,
  push: false,
  schema: expiringPayload,
  render: (locale, payload, variant) => {
    const date = formatDate(payload.expiresOn, locale);
    const days = String(payload.days).replace('.', locale === 'id' ? ',' : '.');
    if (variant === 'full') {
      return locale === 'en'
        ? {
            title: 'Leave about to expire',
            body: `${days} days of your ${payload.leaveTypeName} will expire on ${date}.`,
            path: 'leave',
          }
        : {
            title: 'Sisa cuti akan hangus',
            body: `${days} hari sisa cutimu (${payload.leaveTypeName}) akan hangus pada ${date}.`,
            path: 'leave',
          };
    }
    return locale === 'en'
      ? {
          title: 'Leave about to expire',
          body: `Part of your remaining leave will expire on ${date}. Open ${PRODUCT_NAME} to see the details.`,
          path: 'leave',
        }
      : {
          title: 'Sisa cuti akan hangus',
          body: `Sebagian sisa cutimu akan hangus pada ${date}. Buka ${PRODUCT_NAME} untuk melihat rinciannya.`,
          path: 'leave',
        };
  },
});

/** The hourly `leave.expiry.warn` (LEV-03): companies at local 08:00 warn before carried days expire. */
@Injectable()
export class LeaveExpiryWarnings implements OnModuleInit {
  constructor(
    private readonly db: DbContext,
    private readonly companies: CompaniesService,
    private readonly employees: EmployeeReader,
    private readonly settings: LeaveSettingsService,
    private readonly ledger: LeaveLedgerService,
    private readonly facts: LeaveFacts,
    private readonly tick: LeaveAccrualTick,
    private readonly notifications: NotificationService,
    private readonly types: NotificationTypes,
  ) {}

  onModuleInit(): void {
    this.types.register(leaveBalanceExpiringType);
  }

  async dueCompanies(now: Date): Promise<string[]> {
    return (await this.companies.all({ activeOnly: true }))
      .filter((company) => localHourOf(company.defaultTimezone, now) === EXPIRY_WARN_LOCAL_HOUR)
      .map((company) => company.id);
  }

  async runCompany(companyId: string, now: Date = new Date()): Promise<number> {
    const company = await this.companies.require(companyId);
    const today = localDateOf(company.defaultTimezone, now);
    const settings = await this.settings.of(companyId);
    if (settings.expiryWarningDays === 0) {
      return 0;
    }
    const horizon = addDays(today, settings.expiryWarningDays);
    return this.db.withTenant(companyId, async (tx) => {
      const types = await this.tick.trackedTypes(companyId);
      const names = new Map(
        (await tx.select({ id: leaveTypes.id, name: leaveTypes.name }).from(leaveTypes)).map(
          (row) => [row.id, row.name],
        ),
      );
      const active = (await this.employees.employmentsOverlapping(companyId, today, today)).filter(
        (employee) => employee.status === 'active',
      );
      const rows = await this.ledger.rowsOfEmployees(
        companyId,
        active.map((employee) => employee.id),
      );
      let sent = 0;
      for (const employee of active) {
        for (const type of types) {
          const carried = rows.filter(
            (row) =>
              row.employeeId === employee.id &&
              row.leaveTypeId === type.id &&
              row.entryType === 'carry_over' &&
              row.days > 0 &&
              row.expiresOn !== null &&
              row.expiresOn >= today &&
              row.expiresOn <= horizon,
          );
          for (const expiresOn of new Set(carried.map((row) => row.expiresOn ?? ''))) {
            const group = carried.filter((row) => row.expiresOn === expiresOn);
            const periodStart = group[0]?.periodStart ?? '';
            const consumed =
              -round2(
                rows
                  .filter(
                    (row) =>
                      row.employeeId === employee.id &&
                      row.leaveTypeId === type.id &&
                      row.periodStart === periodStart &&
                      (row.entryType === 'usage' || row.entryType === 'reversal') &&
                      row.effectiveDate <= expiresOn,
                  )
                  .reduce((total, row) => total + row.days, 0),
              ) +
              (await this.facts.pendingDaysUpTo(
                companyId,
                employee.id,
                type.id,
                periodStart,
                expiresOn,
              ));
            const days = expiringAmount(
              group.reduce((total, row) => total + row.days, 0),
              consumed,
              0,
            );
            if (days <= 0) {
              continue;
            }
            const id = await this.notifications.notify({
              userId: employee.userId,
              companyId,
              type: 'leave.balance.expiring',
              payload: {
                leaveTypeId: type.id,
                leaveTypeName: names.get(type.id) ?? '',
                days,
                expiresOn,
              },
              dedupeKey: `${employee.id}:${type.id}:${expiresOn}`,
            });
            sent += id === null ? 0 : 1;
          }
        }
      }
      return sent;
    });
  }
}
