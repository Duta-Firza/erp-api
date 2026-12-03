import { Injectable, type OnModuleInit } from '@nestjs/common';
import { and, asc, eq, gte, inArray, lte } from 'drizzle-orm';
import {
  type LeaveDayEntry,
  LeaveDays,
  type LeaveDaysQuery,
  type LeaveDaysSource,
} from '../../attendance/leave/leave-days';
import { DbContext } from '../../db/db-context';
import { leaveRequestDays, leaveRequests, leaveTypes } from '../../db/schema';

/**
 * Leave's side of attendance's `LeaveDays` port (ATT-13): the active days of approved requests,
 * with the leave type's name and colour, registered at startup. Pending requests, freed days and
 * rejected or cancelled requests never reach attendance.
 */
@Injectable()
export class LeaveAttendanceDays implements LeaveDaysSource, OnModuleInit {
  constructor(
    private readonly db: DbContext,
    private readonly leaveDays: LeaveDays,
  ) {}

  onModuleInit(): void {
    this.leaveDays.register(this);
  }

  async approvedDays(query: LeaveDaysQuery): Promise<LeaveDayEntry[]> {
    const { companyId } = query;
    return this.db.withTenant(companyId, (tx) =>
      tx
        .select({
          employeeId: leaveRequestDays.employeeId,
          date: leaveRequestDays.date,
          portion: leaveRequestDays.portion,
          leaveRequestId: leaveRequestDays.leaveRequestId,
          leaveTypeName: leaveTypes.name,
          leaveTypeColor: leaveTypes.color,
        })
        .from(leaveRequestDays)
        .innerJoin(
          leaveRequests,
          and(
            eq(leaveRequests.companyId, leaveRequestDays.companyId),
            eq(leaveRequests.id, leaveRequestDays.leaveRequestId),
          ),
        )
        .innerJoin(
          leaveTypes,
          and(
            eq(leaveTypes.companyId, leaveRequests.companyId),
            eq(leaveTypes.id, leaveRequests.leaveTypeId),
          ),
        )
        .where(
          and(
            eq(leaveRequestDays.companyId, companyId),
            inArray(leaveRequestDays.employeeId, [...query.employeeIds]),
            gte(leaveRequestDays.date, query.from),
            lte(leaveRequestDays.date, query.to),
            eq(leaveRequestDays.active, true),
            eq(leaveRequests.status, 'approved'),
          ),
        )
        .orderBy(
          asc(leaveRequestDays.employeeId),
          asc(leaveRequestDays.date),
          asc(leaveRequestDays.portion),
        ),
    );
  }
}
