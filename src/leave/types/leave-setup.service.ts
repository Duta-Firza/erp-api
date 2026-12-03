import { Injectable } from '@nestjs/common';
import { and, eq, or } from 'drizzle-orm';
import { localDateOf } from '../../attendance/time/local-time';
import { DbContext } from '../../db/db-context';
import { leavePolicies, leaveSettings, leaveTypes } from '../../db/schema';
import { CompaniesService } from '../../org/companies/companies.service';
import { AuditService } from '../../platform/audit/audit.service';
import type { LeavePolicy } from '../policies/policy-rules';
import { LEAVE_TYPE_TEMPLATES, type LeaveTypeTemplate } from './leave-type-templates';

/** The columns of a policy row from a policy. */
export function policyValues(policy: LeavePolicy) {
  return {
    counting: policy.counting,
    tracksBalance: policy.tracksBalance,
    accrualMethod: policy.accrualMethod,
    entitlementDays: policy.entitlementDays,
    eligibilityMonths: policy.eligibilityMonths,
    milestoneYears: policy.milestoneYears,
    firstYearProration: policy.firstYearProration,
    carryOverMaxDays: policy.carryOverMaxDays,
    carryOverExpiryMonths: policy.carryOverExpiryMonths,
    negativeLimitDays: policy.negativeLimitDays,
    allowHalfDay: policy.allowHalfDay,
    minNoticeDays: policy.minNoticeDays,
    maxBackdateDays: policy.maxBackdateDays,
    maxDaysPerRequest: policy.maxDaysPerRequest,
    periodLimitDays: policy.periodLimitDays,
    periodLimitUnit: policy.periodLimitUnit,
    attachmentMode: policy.attachmentMode,
    attachmentRequiredFromDays: policy.attachmentRequiredFromDays,
    eligibleEmploymentTypes: [...policy.eligibleEmploymentTypes],
    eligibleGender: policy.eligibleGender,
    selfService: policy.selfService,
  };
}

/**
 * Seeds a company's leave (LEV-01, LEV-02): its `leave_settings` row and one type and policy per
 * template, in the company's tenant transaction. New companies get it through `CompanyLifecycle`;
 * existing ones got it from the migration. Templates the company already has are skipped.
 */
@Injectable()
export class LeaveSetupService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly companies: CompaniesService,
  ) {}

  async seedCompany(companyId: string): Promise<number> {
    return this.db.withTenant(companyId, async (tx) => {
      const company = await this.companies.require(companyId);
      const inserted = await tx
        .insert(leaveSettings)
        .values({ companyId, leaveStartDate: localDateOf(company.defaultTimezone, new Date()) })
        .onConflictDoNothing()
        .returning({ companyId: leaveSettings.companyId });
      if (inserted.length > 0) {
        await this.audit.record({
          entityType: 'leave_settings',
          entityId: companyId,
          action: 'create',
          metadata: { source: 'company_created' },
        });
      }
      let created = 0;
      for (const [index, template] of LEAVE_TYPE_TEMPLATES.entries()) {
        if (await this.createFromTemplate(companyId, template, index + 1, 'company_created')) {
          created += 1;
        }
      }
      return created;
    });
  }

  /** Creates a type and its policy from a template, unless the company has it. Returns its ID. */
  async createFromTemplate(
    companyId: string,
    template: LeaveTypeTemplate,
    sortOrder: number,
    source: string,
    actor: string | null = null,
  ): Promise<string | null> {
    const tx = this.db.requireTransaction();
    const [existing] = await tx
      .select({ id: leaveTypes.id })
      .from(leaveTypes)
      .where(
        and(
          eq(leaveTypes.companyId, companyId),
          or(eq(leaveTypes.templateCode, template.code), eq(leaveTypes.code, template.code)),
        ),
      );
    if (existing !== undefined) {
      return null;
    }
    const [row] = await tx
      .insert(leaveTypes)
      .values({
        companyId,
        code: template.code,
        name: template.name,
        category: template.category,
        description: template.description,
        color: template.color,
        paid: template.paid,
        templateCode: template.code,
        sortOrder,
        createdBy: actor,
        updatedBy: actor,
      })
      .returning({ id: leaveTypes.id });
    if (row === undefined) {
      throw new Error('insert into leave_types returned nothing');
    }
    await tx
      .insert(leavePolicies)
      .values({ companyId, leaveTypeId: row.id, ...policyValues(template.policy) });
    await this.audit.record({
      entityType: 'leave_type',
      entityId: row.id,
      action: 'create',
      metadata: { templateCode: template.code, source },
    });
    return row.id;
  }
}
