import { Injectable, Logger } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { earlierDate, localDateOf, localHourOf } from '../../attendance/time/local-time';
import { DbContext } from '../../db/db-context';
import {
  type EmployeeRow,
  type LeaveLedgerRow,
  type LeaveSettingsRow,
  leavePolicies,
  leaveTypes,
} from '../../db/schema';
import { CompaniesService } from '../../org/companies/companies.service';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { AuditService } from '../../platform/audit/audit.service';
import { LeaveFacts } from '../leave-facts';
import { LeaveSettingsService } from '../policies/leave-settings.service';
import { type LeavePolicy, type LeaveYear, nextLeaveYear } from '../policies/policy-rules';
import { toPolicy } from '../types/leave-types.service';
import { LeaveLedgerService, type NewLedgerEntry } from './leave-ledger.service';
import {
  closeEntries,
  expiringAmount,
  type PlannedEntry,
  round2,
  scheduledGrants,
} from './ledger-rules';

/** The local hour of the tick (LEV-03): companies at local midnight. */
export const TICK_LOCAL_HOUR = 0;
/** Employees per company and transaction. */
export const TICK_BATCH = 200;

export interface TrackedType {
  readonly id: string;
  readonly policy: LeavePolicy;
}

/**
 * The hourly `leave.accrual.tick` (LEV-03): for the companies at local midnight, each active
 * employment and active tracked type closes ended leave years, expires carried days past their
 * expiry and grants what is due up to today. Every entry has an idempotency key, so a missed run is
 * caught up and a second run writes nothing.
 */
@Injectable()
export class LeaveAccrualTick {
  private readonly logger = new Logger(LeaveAccrualTick.name);

  constructor(
    private readonly db: DbContext,
    private readonly companies: CompaniesService,
    private readonly employees: EmployeeReader,
    private readonly ledger: LeaveLedgerService,
    private readonly settings: LeaveSettingsService,
    private readonly facts: LeaveFacts,
    private readonly audit: AuditService,
  ) {}

  /** The companies whose local hour is midnight now. */
  async dueCompanies(now: Date): Promise<string[]> {
    return (await this.companies.all({ activeOnly: true }))
      .filter((company) => localHourOf(company.defaultTimezone, now) === TICK_LOCAL_HOUR)
      .map((company) => company.id);
  }

  /** One company's run, up to its local today. Returns the counts per entry type. */
  async runCompany(companyId: string, now: Date = new Date()): Promise<Record<string, number>> {
    const company = await this.companies.require(companyId);
    const today = localDateOf(company.defaultTimezone, now);
    const settings = await this.settings.of(companyId);
    const types = await this.db.withTenant(companyId, () => this.trackedTypes(companyId));
    const counts: Record<string, number> = {};
    if (types.length === 0) {
      return counts;
    }
    const active = (await this.employees.employmentsOverlapping(companyId, today, today)).filter(
      (employee) => employee.status === 'active',
    );
    for (let index = 0; index < active.length; index += TICK_BATCH) {
      const batch = active.slice(index, index + TICK_BATCH);
      await this.db.withTenant(companyId, async () => {
        const locked = await this.employees.lockForUpdate(
          companyId,
          batch.map((employee) => employee.id),
        );
        for (const employee of locked.filter((row) => row.status === 'active')) {
          for (const type of types) {
            const written = await this.processOne(companyId, employee, type, settings, today);
            for (const row of written) {
              counts[row.entryType] = (counts[row.entryType] ?? 0) + 1;
            }
          }
        }
      });
    }
    if (Object.keys(counts).length > 0) {
      await this.db.withTenant(companyId, () =>
        this.audit.record({
          entityType: 'leave_ledger',
          action: 'accrue',
          asSystem: true,
          metadata: { date: today, counts },
        }),
      );
      this.logger.log(`Leave tick wrote ${JSON.stringify(counts)} for company ${companyId}`);
    }
    return counts;
  }

  /** The active types with a balance and their policies. */
  async trackedTypes(companyId: string): Promise<TrackedType[]> {
    const rows = await this.db
      .requireTransaction()
      .select({ id: leaveTypes.id, policy: leavePolicies })
      .from(leaveTypes)
      .innerJoin(
        leavePolicies,
        and(
          eq(leavePolicies.companyId, leaveTypes.companyId),
          eq(leavePolicies.leaveTypeId, leaveTypes.id),
        ),
      )
      .where(
        and(
          eq(leaveTypes.companyId, companyId),
          isNull(leaveTypes.archivedAt),
          eq(leavePolicies.tracksBalance, true),
        ),
      );
    return rows.map((row) => ({ id: row.id, policy: toPolicy(row.policy) }));
  }

  /**
   * Close, expire and grant for one employment and type, in the caller's transaction. A catch-up
   * pass may grant an ended year, so passes repeat until one writes nothing.
   */
  async processOne(
    companyId: string,
    employee: EmployeeRow,
    type: TrackedType,
    settings: LeaveSettingsRow,
    today: string,
  ): Promise<LeaveLedgerRow[]> {
    const written: LeaveLedgerRow[] = [];
    for (let pass = 0; pass < 5; pass++) {
      const rows = await this.pass(companyId, employee, type, settings, today);
      if (rows.length === 0) {
        break;
      }
      written.push(...rows);
    }
    return written;
  }

  private async pass(
    companyId: string,
    employee: EmployeeRow,
    type: TrackedType,
    settings: LeaveSettingsRow,
    today: string,
  ): Promise<LeaveLedgerRow[]> {
    const rows = await this.ledger.rowsOf(companyId, employee.id, type.id);
    const written: LeaveLedgerRow[] = [];
    const write = async (entries: readonly PlannedEntry[]) => {
      const inserted = await this.ledger.append(
        companyId,
        entries.map(
          (entry): NewLedgerEntry => ({
            employeeId: employee.id,
            leaveTypeId: type.id,
            period: entry.period,
            entryType: entry.entryType,
            days: entry.days,
            effectiveDate: entry.effectiveDate,
            expiresOn: entry.expiresOn ?? null,
            key: entry.key,
          }),
        ),
      );
      rows.push(...inserted);
      written.push(...inserted);
    };
    const basis = settings.leaveYearBasis;
    const pending = await this.facts.pendingDays(companyId, employee.id, type.id);

    // 1. Close each leave year that has ended, oldest first (a close may add a later year).
    const closed = new Set<string>();
    for (;;) {
      const period = periodsOf(rows)
        .filter((item) => item.end < today && !closed.has(item.start))
        .sort((a, b) => a.start.localeCompare(b.start))[0];
      if (period === undefined) {
        break;
      }
      closed.add(period.start);
      const inPeriod = rows.filter((row) => row.periodStart === period.start);
      const remaining = round2(sum(inPeriod) - (pending.get(period.start) ?? 0));
      if (remaining === 0) {
        continue;
      }
      const prefix = `close:${employee.id}:${type.id}:${period.start}`;
      const n =
        Math.max(
          0,
          ...inPeriod
            .filter((row) => row.idempotencyKey.startsWith(`${prefix}:`))
            .map((row) => Number(row.idempotencyKey.split(':')[4] ?? 0)),
        ) + 1;
      await write(
        closeEntries({
          remaining,
          alreadyCarried: -sum(
            inPeriod.filter((row) => row.entryType === 'carry_over' && row.days < 0),
          ),
          carryOverMaxDays: type.policy.carryOverMaxDays,
          carryOverExpiryMonths: type.policy.carryOverExpiryMonths,
          period,
          next: nextLeaveYear(period, basis, employee.joinDate),
          keyPrefix: `${prefix}:${n}`,
        }),
      );
    }

    // 2. Expire carried days whose `expires_on` has passed (carried days are used first).
    const expiring = rows.filter(
      (row) =>
        row.entryType === 'carry_over' &&
        row.days > 0 &&
        row.expiresOn !== null &&
        row.expiresOn < today,
    );
    const groups = new Map<string, LeaveLedgerRow[]>();
    for (const row of expiring) {
      const key = `${row.periodStart}|${row.expiresOn}`;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    for (const group of groups.values()) {
      const first = group[0];
      if (first === undefined || first.expiresOn === null) {
        continue;
      }
      const expiresOn = first.expiresOn;
      const key = `expiry:${employee.id}:${type.id}:${first.periodStart}:${expiresOn}`;
      if (rows.some((row) => row.idempotencyKey === key)) {
        continue;
      }
      const inPeriod = rows.filter((row) => row.periodStart === first.periodStart);
      const consumed =
        -sum(
          inPeriod.filter(
            (row) =>
              (row.entryType === 'usage' || row.entryType === 'reversal') &&
              row.effectiveDate <= expiresOn,
          ),
        ) +
        (await this.facts.pendingDaysUpTo(
          companyId,
          employee.id,
          type.id,
          first.periodStart,
          expiresOn,
        ));
      const amount = expiringAmount(sum(group), consumed, 0);
      if (amount > 0) {
        await write([
          {
            entryType: 'expiry',
            days: -amount,
            effectiveDate: earlierDate(expiresOn, first.periodEnd),
            period: { start: first.periodStart, end: first.periodEnd },
            key,
          },
        ]);
      }
    }

    // 3. Grant what is due up to today, unless a grant of an overlapping leave year exists.
    if (!type.policy.eligibleEmploymentTypes.includes(employee.employmentType)) {
      return written;
    }
    const due = scheduledGrants(
      {
        employeeId: employee.id,
        leaveTypeId: type.id,
        policy: type.policy,
        basis,
        joinDate: employee.joinDate,
        endDate: employee.endDate,
        startDate: settings.leaveStartDate,
      },
      settings.leaveStartDate,
      today,
    ).filter(
      (entry) =>
        !rows.some(
          (row) =>
            (row.entryType === 'grant' || row.entryType === 'accrual') &&
            row.idempotencyKey !== entry.key &&
            overlaps({ start: row.periodStart, end: row.periodEnd }, entry.period) &&
            // A shifted leave year (the join date changed), or another grant of the same year.
            (row.periodStart !== entry.period.start ||
              (entry.entryType === 'grant' &&
                row.entryType === 'grant' &&
                !entry.key.startsWith('milestone:'))),
        ),
    );
    await write(due);
    return written;
  }
}

function sum(rows: readonly LeaveLedgerRow[]): number {
  return round2(rows.reduce((total, row) => total + row.days, 0));
}

function periodsOf(rows: readonly LeaveLedgerRow[]): LeaveYear[] {
  const byStart = new Map<string, LeaveYear>();
  for (const row of rows) {
    byStart.set(row.periodStart, { start: row.periodStart, end: row.periodEnd });
  }
  return [...byStart.values()];
}

function overlaps(a: LeaveYear, b: LeaveYear): boolean {
  return a.start <= b.end && b.start <= a.end;
}
