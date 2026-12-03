import { Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { LeaveLedgerViews } from '../ledger/leave-ledger-views';
import { LeaveRequestViews } from '../requests/leave-request-views';
import {
  LeaveRequestPageDto,
  MyLeaveBalancesDto,
  MyLeaveBalancesQueryDto,
  MyLeaveRequestsQueryDto,
  MyLeaveUsageDto,
  MyLeaveUsageQueryDto,
} from './balance.schemas';
import { LeaveBalancesService } from './leave-balances.service';

const TENANT = 'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id)';

/** My leave (LEV-06): balances, requests and untracked usage in the active company. Self only. */
@ApiTags('leave')
@TenantScoped()
@Controller({ path: 'me/leave', version: '1' })
export class MyLeaveController {
  constructor(
    private readonly balances: LeaveBalancesService,
    private readonly ledgerViews: LeaveLedgerViews,
    private readonly requestViews: LeaveRequestViews,
  ) {}

  @Get('balances')
  @ApiOperation({
    summary: 'My leave balances',
    description:
      'One entry per active tracked type my employment type is eligible for or with rows in the ' +
      'leave year: the numbers of the year, summed from the ledger.',
  })
  @ZodResponse({ status: 200, type: MyLeaveBalancesDto, description: 'The balances.' })
  @ApiProblems({ 403: `${TENANT}, or NOT_AN_EMPLOYEE.`, 422: 'VALIDATION_FAILED.' })
  async listMyLeaveBalances(@Query() query: MyLeaveBalancesQueryDto) {
    const companyId = activeCompanyId();
    const employee = await this.ledgerViews.ownEmployee(companyId);
    return this.balances.ofEmployee(companyId, employee, {
      ...(query.periodStart === undefined ? {} : { periodDate: query.periodStart }),
    });
  }

  @Get('requests')
  @ApiOperation({
    summary: 'My leave requests',
    description:
      'My requests in this company, newest first, with the approval summary while pending and ' +
      '`origin: hr` for leave HR recorded.',
  })
  @ZodResponse({ status: 200, type: LeaveRequestPageDto, description: 'A page of requests.' })
  @ApiProblems({
    403: `${TENANT}, or NOT_AN_EMPLOYEE.`,
    422: 'INVALID_CURSOR, VALIDATION_FAILED.',
  })
  async listMyLeaveRequests(@Query() query: MyLeaveRequestsQueryDto) {
    const companyId = activeCompanyId();
    const employee = await this.ledgerViews.ownEmployee(companyId);
    return this.requestViews.list(companyId, { ...query, employeeId: employee.id });
  }

  @Get('usage')
  @ApiOperation({
    summary: 'My untracked leave usage',
    description:
      'The days of approved leave per untracked type in a leave year, for "Jenis cuti lainnya".',
  })
  @ZodResponse({ status: 200, type: MyLeaveUsageDto, description: 'The usage.' })
  @ApiProblems({ 403: `${TENANT}, or NOT_AN_EMPLOYEE.`, 422: 'VALIDATION_FAILED.' })
  async getMyLeaveUsage(@Query() query: MyLeaveUsageQueryDto) {
    const companyId = activeCompanyId();
    const employee = await this.ledgerViews.ownEmployee(companyId);
    return this.balances.untrackedUsage(companyId, employee, query.year);
  }
}
