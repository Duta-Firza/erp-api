import { Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { ApprovalViewers } from '../../approvals/instances/approval-viewers';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import { LeaveJobs } from '../jobs/leave-jobs';
import { LeaveLedgerViews } from './leave-ledger-views';
import { LeaveReconciliationService } from './leave-reconciliation.service';
import {
  EmployeeIdParamDto,
  LeaveLedgerDto,
  LeaveLedgerQueryDto,
  ReconciliationRunDto,
  ReconciliationStartedDto,
} from './ledger.schemas';

const TENANT = 'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id)';

/** My leave ledger (LEV-03, LEV-06): self only. */
@ApiTags('leave')
@TenantScoped()
@Controller({ path: 'me/leave', version: '1' })
export class MyLeaveLedgerController {
  constructor(
    private readonly views: LeaveLedgerViews,
    private readonly viewers: ApprovalViewers,
  ) {}

  @Get('ledger')
  @ApiOperation({
    summary: 'My leave ledger',
    description: 'My rows of one type and leave year, with labels and a running balance.',
  })
  @ZodResponse({ status: 200, type: LeaveLedgerDto, description: 'The rows.' })
  @ApiProblems({ 403: `${TENANT}, or NOT_AN_EMPLOYEE.`, 404: 'NOT_FOUND: no such leave type.' })
  async getMyLeaveLedger(@Query() query: LeaveLedgerQueryDto) {
    const companyId = activeCompanyId();
    const employee = await this.views.ownEmployee(companyId);
    const viewer = await this.viewers.current();
    return this.views.entries(
      companyId,
      employee,
      query.leaveTypeId,
      query.periodStart,
      viewer.locale,
    );
  }
}

/** Anyone's ledger and the reconciliation, for HR (LEV-03, LEV-08). */
@ApiTags('leave')
@TenantScoped()
@Controller({ path: 'leave', version: '1' })
export class LeaveLedgerController {
  constructor(
    private readonly views: LeaveLedgerViews,
    private readonly viewers: ApprovalViewers,
    private readonly reconciliation: LeaveReconciliationService,
    private readonly jobs: LeaveJobs,
  ) {}

  @Get('employees/:id/ledger')
  @RequirePermission('leave.balance.read')
  @ApiOperation({ summary: 'An employee’s leave ledger', description: 'As `/me/leave/ledger`.' })
  @ZodResponse({ status: 200, type: LeaveLedgerDto, description: 'The rows.' })
  @ApiProblems({ 403: `${TENANT}, or FORBIDDEN.`, 404: 'NOT_FOUND.' })
  async getEmployeeLeaveLedger(
    @Param() params: EmployeeIdParamDto,
    @Query() query: LeaveLedgerQueryDto,
  ) {
    const companyId = activeCompanyId();
    const employee = await this.views.employee(companyId, params.id);
    const viewer = await this.viewers.current();
    return this.views.entries(
      companyId,
      employee,
      query.leaveTypeId,
      query.periodStart,
      viewer.locale,
    );
  }

  @Get('reconciliation')
  @RequirePermission('leave.balance.read')
  @ApiOperation({
    summary: 'The latest leave reconciliation',
    description: 'With up to 500 issues.',
  })
  @ZodResponse({ status: 200, type: ReconciliationRunDto, description: 'The run, or null.' })
  @ApiProblems({ 403: `${TENANT}, or FORBIDDEN.` })
  async getLeaveReconciliation() {
    const row = await this.reconciliation.latest(activeCompanyId());
    if (row === undefined) {
      return { latest: null };
    }
    return {
      latest: {
        id: row.id,
        trigger: row.trigger,
        status: row.status,
        startedAt: row.startedAt.toISOString(),
        finishedAt: row.finishedAt?.toISOString() ?? null,
        checkedCount: row.checkedCount,
        issueCount: row.issueCount,
        errorCount: row.errorCount,
        issues: row.issues,
      },
    };
  }

  @Post('reconciliation/run')
  @HttpCode(202)
  @RequirePermission('leave.balance.adjust')
  @ApiOperation({
    summary: 'Run the leave reconciliation now',
    description: '"Jalankan sekarang".',
  })
  @ZodResponse({ status: 202, type: ReconciliationStartedDto, description: 'Queued.' })
  @ApiProblems({ 403: `${TENANT}, or FORBIDDEN.` })
  async runLeaveReconciliation() {
    const companyId = activeCompanyId();
    const runId = await this.reconciliation.start(companyId, 'manual');
    await this.jobs.reconcile({ companyId, runId });
    return { runId };
  }
}
